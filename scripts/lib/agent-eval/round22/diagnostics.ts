/**
 * 失败阶段/错误分类与脱敏结构化失败报告（Round 22.2 第三阶段）。
 *
 * 关键口径：
 * - Electron / inspector / 运行时环境失败不得归因于模型能力失败，
 *   也不得计入模型任务完成率分母；
 * - 原始错误摘要必须脱敏（凭据、Token、Authorization 等一律不落盘）；
 * - 未知计量值使用字符串 `UNKNOWN`，不要无证据推断为 0；
 * - 清理步骤逐项记录成功/失败与残留资源。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CleanupReport, CleanupStepResult } from '../resource-lifecycle'
import type { EvalRuntimeDiagnostics } from './runtime-env'

export type FailureStage =
  | 'runtime-incompatible'
  | 'preflight'
  | 'isolation-init'
  | 'credential-copy'
  | 'network-listen'
  | 'electron-launch'
  | 'inspector-handshake'
  | 'page-load'
  | 'task-setup'
  | 'model-request'
  | 'stream-interrupted'
  | 'task-cancelled'
  | 'task-timeout'
  | 'evaluation'
  | 'report-write'
  | 'cleanup'
  | 'unknown'

export type ErrorCategory =
  | 'runtime-incompatible'
  | 'config'
  | 'config-copy'
  | 'isolation-init'
  | 'local-network'
  | 'electron-launch'
  | 'inspector-handshake'
  | 'page-load'
  | 'model-provider'
  | 'stream-interrupted'
  | 'cancelled'
  | 'timeout'
  | 'evaluator'
  | 'report-write'
  | 'cleanup'
  | 'unknown'

export const STARTUP_FAILURE_STAGES: readonly FailureStage[] = [
  'runtime-incompatible',
  'preflight',
  'isolation-init',
  'credential-copy',
  'network-listen',
  'electron-launch',
  'inspector-handshake',
  'page-load',
]

export function isStartupFailureStage(stage: FailureStage): boolean {
  return STARTUP_FAILURE_STAGES.includes(stage)
}

export interface ErrorClassification {
  stage: FailureStage
  category: ErrorCategory
  summary: string
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/** 脱敏错误摘要：不输出凭据、Token、Authorization 值。 */
export function redactErrorSummary(error: unknown, maxLength = 1600): string {
  let text = errorMessage(error)
  text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
  text = text.replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
  text = text.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/g, '$1[REDACTED]:[REDACTED]@')
  text = text.replace(
    /\b(api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|secret|password|passwd)(\s*[:=]\s*|"\s*:\s*")([^"\s,}]+)/gi,
    '$1$2[REDACTED]',
  )
  text = text.replace(/\b(token)(\s*[:=]\s*)([^"\s,}]+)/gi, '$1$2[REDACTED]')
  if (text.length > maxLength) text = `${text.slice(0, maxLength)}…[truncated]`
  return text
}

/** 根据真实错误文本/阶段线索分类（不依赖日志推断）。 */
export function classifyExecutionError(error: unknown, stageHint?: FailureStage): ErrorClassification {
  const message = errorMessage(error)
  const summary = redactErrorSummary(message)
  if (
    /WebSockets request was expected/i.test(message) ||
    /ws unexpected response/i.test(message) ||
    /ws connect error/i.test(message) ||
    /Debugger listening on ws:\/\//i.test(message) ||
    (/400 Bad Request/i.test(message) && /ws:\/\/|inspector|websocket/i.test(message))
  ) {
    return { stage: 'inspector-handshake', category: 'inspector-handshake', summary }
  }
  if (/Process failed to launch/i.test(message) || /\bENOENT\b.*electron|electron.*\bENOENT\b/i.test(message)) {
    return { stage: 'electron-launch', category: 'electron-launch', summary }
  }
  if (/本机端口监听失败|EADDRINUSE|端口监听失败/i.test(message)) {
    return { stage: 'network-listen', category: 'local-network', summary }
  }
  if (/凭据|credential/i.test(message) && /复制|copy|缺少|缺少可用的渠道/i.test(message)) {
    return { stage: 'credential-copy', category: 'config-copy', summary }
  }
  if (/隔离 home|隔离评测|SettingsManager|settings\.json/i.test(message) && /失败|不一致|无法/i.test(message)) {
    return { stage: 'isolation-init', category: 'isolation-init', summary }
  }
  if (/firstWindow|page\.locator|waitFor.*timeout|did-fail-load|页面.*加载/i.test(message)) {
    return { stage: 'page-load', category: 'page-load', summary }
  }
  if (/等待超时|TimeoutError|timeout/i.test(message) && !/ws|WebSocket/i.test(message)) {
    return { stage: 'task-timeout', category: 'timeout', summary }
  }
  if (/验收器|独立验收|evaluateTask|评估.*异常/i.test(message)) {
    return { stage: 'evaluation', category: 'evaluator', summary }
  }
  if (/报告.*写入|write.*report|写入.*report/i.test(message)) {
    return { stage: 'report-write', category: 'report-write', summary }
  }
  if (/清理失败|cleanup/i.test(message)) {
    return { stage: 'cleanup', category: 'cleanup', summary }
  }
  if (/用户取消|用户中止|stopped|aborted|cancelled/i.test(message)) {
    return { stage: 'task-cancelled', category: 'cancelled', summary }
  }
  if (stageHint) {
    const categoryByStage: Partial<Record<FailureStage, ErrorCategory>> = {
      'runtime-incompatible': 'runtime-incompatible',
      preflight: 'config',
      'isolation-init': 'isolation-init',
      'credential-copy': 'config-copy',
      'network-listen': 'local-network',
      'electron-launch': 'electron-launch',
      'inspector-handshake': 'inspector-handshake',
      'page-load': 'page-load',
      'task-setup': 'isolation-init',
      'model-request': 'model-provider',
      'stream-interrupted': 'stream-interrupted',
      'task-cancelled': 'cancelled',
      'task-timeout': 'timeout',
      evaluation: 'evaluator',
      'report-write': 'report-write',
      cleanup: 'cleanup',
    }
    return { stage: stageHint, category: categoryByStage[stageHint] ?? 'unknown', summary }
  }
  return { stage: 'unknown', category: 'unknown', summary }
}

export type Unknownable<T extends number | boolean | string> = T | 'UNKNOWN'

export interface FailureTokenBudgetStatus {
  inputTokens: Unknownable<number>
  outputTokens: Unknownable<number>
  cacheReadTokens: Unknownable<number>
  cacheWriteTokens: Unknownable<number>
  reasoningTokens: Unknownable<number>
  /** 预算预占/结算状态；未知时 UNKNOWN。 */
  settlementStatus: string
  reservedCny: Unknownable<number>
  settledCny: Unknownable<number>
  providerMeteredCostCny: Unknownable<number>
  localEstimatedCostCny: Unknownable<number>
  budgetRejections: Unknownable<number>
}

export interface FailureCleanupStatus {
  ok: boolean | 'UNKNOWN'
  steps: CleanupStepResult[]
  failures: string[]
  residualResources: string[]
  residualContainsCredentials: boolean | 'UNKNOWN'
}

export interface ExecutionFailureReport {
  round: string
  generatedAt: string
  mode: string
  taskIds: string[]
  runtime: {
    runtime: EvalRuntimeDiagnostics['runtime']
    electron: EvalRuntimeDiagnostics['electron']
    playwright: EvalRuntimeDiagnostics['playwright']
    proxyEnv: EvalRuntimeDiagnostics['proxyEnv']
    pathCandidates: EvalRuntimeDiagnostics['path']['candidates']
    startupMethod: string
  }
  failureStage: FailureStage
  errorCategory: ErrorCategory
  originalErrorSummary: string
  modelRequestStarted: boolean | 'UNKNOWN'
  realModelRequests: Unknownable<number>
  upstreamRequests: Unknownable<number>
  tokenAndBudget: FailureTokenBudgetStatus
  cleanup: FailureCleanupStatus
  attribution: {
    countsAsModelTaskFailure: boolean
    countsAsModelCompletionRate: boolean
    reason: string
  }
  residualResources: string[]
  notes: string[]
  redactionApplied: true
}

export interface ExecutionFailureReportInput {
  round?: string
  mode: string
  taskIds: readonly string[]
  runtimeDiagnostics: EvalRuntimeDiagnostics
  failureStage?: FailureStage
  errorCategory?: ErrorCategory
  error: unknown
  modelRequestStarted?: boolean | 'UNKNOWN'
  realModelRequests?: Unknownable<number>
  upstreamRequests?: Unknownable<number>
  tokenAndBudget?: Partial<FailureTokenBudgetStatus>
  cleanupReports?: Array<CleanupReport | null | undefined>
  residualResources?: string[]
  residualContainsCredentials?: boolean | 'UNKNOWN'
  notes?: string[]
}

function aggregateCleanup(
  reports: Array<CleanupReport | null | undefined> | undefined,
  residualResources: string[] | undefined,
  residualContainsCredentials: boolean | 'UNKNOWN' | undefined,
): FailureCleanupStatus {
  const list = (reports ?? []).filter((report): report is CleanupReport => Boolean(report))
  if (list.length === 0) {
    return {
      ok: 'UNKNOWN',
      steps: [],
      failures: [],
      residualResources: residualResources ?? [],
      residualContainsCredentials:
        residualContainsCredentials ?? (residualResources && residualResources.length > 0 ? 'UNKNOWN' : false),
    }
  }
  const steps = list.flatMap((report) => report.steps)
  const failures = list.flatMap((report) => report.failures)
  return {
    ok: list.every((report) => report.ok),
    steps,
    failures,
    residualResources: residualResources ?? [],
    residualContainsCredentials:
      residualContainsCredentials ?? (residualResources && residualResources.length > 0 ? 'UNKNOWN' : false),
  }
}

export function buildExecutionFailureReport(input: ExecutionFailureReportInput): ExecutionFailureReport {
  const classification = classifyExecutionError(input.error, input.failureStage)
  const failureStage = input.failureStage ?? classification.stage
  const errorCategory = input.errorCategory ?? classification.category
  const runtime = input.runtimeDiagnostics
  const modelRequestStarted = input.modelRequestStarted ?? 'UNKNOWN'
  const startupFailure = isStartupFailureStage(failureStage)
  const countsAsModelTask =
    !startupFailure &&
    (modelRequestStarted === true || (typeof input.realModelRequests === 'number' && input.realModelRequests > 0))
  const reason = startupFailure
    ? `失败发生在启动/隔离阶段（${failureStage}），${modelRequestStarted === true ? '但已开始模型请求' : '尚未发起任何模型请求'}，不计入模型能力/任务完成率`
    : `失败发生在任务执行阶段（${failureStage}），${countsAsModelTask ? '已发生模型请求，按任务结果统计' : '未确认模型请求'}`
  const cleanup = aggregateCleanup(input.cleanupReports, input.residualResources, input.residualContainsCredentials)
  const unknown = 'UNKNOWN' as const
  return {
    round: input.round ?? 'Round 22.2 第三阶段',
    generatedAt: new Date().toISOString(),
    mode: input.mode,
    taskIds: [...input.taskIds],
    runtime: {
      runtime: runtime.runtime,
      electron: runtime.electron,
      playwright: runtime.playwright,
      proxyEnv: runtime.proxyEnv,
      pathCandidates: runtime.path.candidates,
      startupMethod: `${runtime.electron.launchMethod} → ${runtime.electron.launchEntry}`,
    },
    failureStage,
    errorCategory,
    originalErrorSummary: redactErrorSummary(input.error),
    modelRequestStarted,
    realModelRequests: input.realModelRequests ?? unknown,
    upstreamRequests: input.upstreamRequests ?? unknown,
    tokenAndBudget: {
      inputTokens: input.tokenAndBudget?.inputTokens ?? unknown,
      outputTokens: input.tokenAndBudget?.outputTokens ?? unknown,
      cacheReadTokens: input.tokenAndBudget?.cacheReadTokens ?? unknown,
      cacheWriteTokens: input.tokenAndBudget?.cacheWriteTokens ?? unknown,
      reasoningTokens: input.tokenAndBudget?.reasoningTokens ?? unknown,
      settlementStatus: input.tokenAndBudget?.settlementStatus ?? unknown,
      reservedCny: input.tokenAndBudget?.reservedCny ?? unknown,
      settledCny: input.tokenAndBudget?.settledCny ?? unknown,
      providerMeteredCostCny: input.tokenAndBudget?.providerMeteredCostCny ?? unknown,
      localEstimatedCostCny: input.tokenAndBudget?.localEstimatedCostCny ?? unknown,
      budgetRejections: input.tokenAndBudget?.budgetRejections ?? unknown,
    },
    cleanup,
    attribution: {
      countsAsModelTaskFailure: countsAsModelTask,
      countsAsModelCompletionRate: countsAsModelTask,
      reason,
    },
    residualResources: cleanup.residualResources,
    notes: [...(input.notes ?? [])],
    redactionApplied: true,
  }
}

export function renderFailureReportMarkdown(report: ExecutionFailureReport): string {
  const lines: string[] = []
  lines.push('# Round 22.2 评测失败报告（脱敏）')
  lines.push('')
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push(`- 模式：${report.mode}`)
  lines.push(`- 任务：${report.taskIds.join(',') || '无'}`)
  lines.push(`- 失败阶段：${report.failureStage}`)
  lines.push(`- 错误分类：${report.errorCategory}`)
  lines.push(`- 原始错误摘要（脱敏）：${report.originalErrorSummary.replace(/\n/g, ' ')}`)
  lines.push('')
  lines.push('## 运行时与启动方式')
  lines.push('')
  const rt = report.runtime.runtime
  lines.push(`- 运行时：${rt.name} ${rt.version || 'UNKNOWN'}（要求 Bun >= ${rt.requirement.minVersion}）`)
  lines.push(`- 可执行文件：${rt.execPath}`)
  lines.push(`- 兼容：${rt.compatible}${rt.reason ? `（${rt.reason}）` : ''}`)
  if (rt.reexecutedFrom) {
    lines.push(`- 自动切换自：${rt.reexecutedFrom.name} ${rt.reexecutedFrom.version}（${rt.reexecutedFrom.execPath}）`)
  }
  lines.push(`- Electron：${report.runtime.electron.version ?? 'UNKNOWN'}（${report.runtime.electron.executablePath ?? 'UNKNOWN'}）`)
  lines.push(`- Playwright：${report.runtime.playwright.version ?? 'UNKNOWN'}`)
  lines.push(`- 启动方式：${report.runtime.startupMethod}`)
  const pe = report.runtime.proxyEnv
  lines.push(
    `- 代理环境变量：HTTP_PROXY=${pe.httpProxySet} HTTPS_PROXY=${pe.httpsProxySet} ALL_PROXY=${pe.allProxySet} NO_PROXY=${pe.noProxySet}；本机旁路=${pe.localhostBypassConfigured}${pe.localhostHostsMissing.length > 0 ? `（缺失 ${pe.localhostHostsMissing.join(',')}）` : ''}`,
  )
  lines.push('')
  lines.push('## 模型请求与计量')
  lines.push('')
  lines.push(`- 是否启动模型请求：${String(report.modelRequestStarted)}`)
  lines.push(`- 真实模型请求次数：${String(report.realModelRequests)}`)
  lines.push(`- 上游实际请求次数：${String(report.upstreamRequests)}`)
  lines.push(`- Token（输入/输出/缓存读/缓存写/推理）：${String(report.tokenAndBudget.inputTokens)} / ${String(report.tokenAndBudget.outputTokens)} / ${String(report.tokenAndBudget.cacheReadTokens)} / ${String(report.tokenAndBudget.cacheWriteTokens)} / ${String(report.tokenAndBudget.reasoningTokens)}`)
  lines.push(`- 预算结算：${report.tokenAndBudget.settlementStatus}；预占=¥${String(report.tokenAndBudget.reservedCny)}；已结算=¥${String(report.tokenAndBudget.settledCny)}；Provider 计量=¥${String(report.tokenAndBudget.providerMeteredCostCny)}；本地估算=¥${String(report.tokenAndBudget.localEstimatedCostCny)}；预算拒绝=${String(report.tokenAndBudget.budgetRejections)}`)
  lines.push(`- 归因：${report.attribution.reason}`)
  lines.push(`- 是否计入模型任务失败/完成率：${report.attribution.countsAsModelTaskFailure}/${report.attribution.countsAsModelCompletionRate}`)
  lines.push('')
  lines.push('## 资源清理')
  lines.push('')
  lines.push(`- 清理结果：${String(report.cleanup.ok)}`)
  if (report.cleanup.steps.length === 0) {
    lines.push('- 清理步骤：UNKNOWN（未执行资源清理或失败发生在资源创建前）')
  } else {
    for (const step of report.cleanup.steps) {
      lines.push(`  - [${step.ok ? 'OK' : 'FAIL'}] ${step.id} (${step.kind})${step.error ? `：${step.error}` : ''}`)
    }
  }
  lines.push(`- 残留资源：${report.residualResources.length > 0 ? report.residualResources.join(', ') : '无'}`)
  lines.push(`- 残留是否可能包含凭据：${String(report.cleanup.residualContainsCredentials)}`)
  if (report.notes.length > 0) {
    lines.push('')
    lines.push('## 备注')
    lines.push('')
    for (const note of report.notes) lines.push(`- ${note}`)
  }
  lines.push('')
  return lines.join('\n')
}

export interface WriteFailureArtifactsResult {
  ok: boolean
  written: string[]
  errors: string[]
}

/** 写入脱敏失败报告；写入失败本身也会被记录，不静默忽略。 */
export function writeFailureReportArtifacts(
  outDir: string,
  report: ExecutionFailureReport,
  writers: { writeFile?: (path: string, content: string) => void } = {},
): WriteFailureArtifactsResult {
  const write = writers.writeFile ?? ((path: string, content: string) => writeFileSync(path, content, 'utf8'))
  const result: WriteFailureArtifactsResult = { ok: true, written: [], errors: [] }
  try {
    mkdirSync(outDir, { recursive: true })
  } catch (error) {
    result.ok = false
    result.errors.push(`创建报告目录失败：${error instanceof Error ? error.message : String(error)}`)
    return result
  }
  const files: Array<[string, string]> = [
    ['failure-diagnosis.json', `${JSON.stringify(report, null, 2)}\n`],
    ['failure-diagnosis.md', renderFailureReportMarkdown(report)],
  ]
  for (const [name, content] of files) {
    const fullPath = join(outDir, name)
    try {
      write(fullPath, content)
      result.written.push(name)
    } catch (error) {
      result.ok = false
      result.errors.push(`写入 ${name} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return result
}
