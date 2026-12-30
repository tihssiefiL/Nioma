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
import type { FailureClassification } from './types'

export type FailureStage =
  | 'runtime-incompatible'
  | 'preflight'
  | 'tool-preflight'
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
  | 'tool-capability'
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
  'tool-preflight',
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
  if (/工具能力预检|tool-preflight/i.test(message)) {
    return { stage: 'tool-preflight', category: 'tool-capability', summary }
  }
  if (/验收器|独立验收|evaluateTask|评估.*异常/i.test(message)) {
    return { stage: 'evaluation', category: 'evaluator', summary }
  }
  if (
    error instanceof ReferenceError ||
    error instanceof TypeError ||
    error instanceof SyntaxError ||
    /\bis not defined\b|\bis not a function\b|Cannot read propert(?:y|ies)/i.test(message)
  ) {
    // 评测器/运行器自身的 JavaScript 运行时错误属于评测基础设施异常，不是模型能力失败。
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
      'tool-preflight': 'tool-capability',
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
  cacheWrite5mTokens?: Unknownable<number>
  cacheWrite1hTokens?: Unknownable<number>
  reasoningTokens: Unknownable<number>
  /** 预算预占/结算状态；未知时 UNKNOWN。 */
  settlementStatus: string
  reservedCny: Unknownable<number>
  settledCny: Unknownable<number>
  providerMeteredCostCny: Unknownable<number>
  localEstimatedCostCny: Unknownable<number>
  providerListCostCny?: Unknownable<number>
  subscriptionAllowanceConsumedCount?: Unknownable<number>
  providerZeroCostCount?: Unknownable<number>
  unknownBillingCount?: Unknownable<number>
  /** 明确区分是否存在未知费用（YES/NO/UNKNOWN）；费用未知时不得展示为 0 成本。 */
  unknownCost?: 'YES' | 'NO' | 'UNKNOWN'
  budgetRejections: Unknownable<number>
}

export interface FailureCleanupStatus {
  ok: boolean | 'UNKNOWN'
  steps: CleanupStepResult[]
  failures: string[]
  residualResources: string[]
  residualContainsCredentials: boolean | 'UNKNOWN'
}

export type FailureResponsibility =
  | 'host-environment'
  | 'provider'
  | 'model'
  | 'product'
  | 'eval-infrastructure'
  | 'user'
  | 'none'
  | 'unknown'

export interface FailureToolEvidence {
  taskId?: string
  toolName: string
  errorCode?: string
  exitCode?: number | null
  errorSummary?: string
  failureAttribution?: string
  commandCategory?: string
  commandExecutable?: string
  stderrSummary?: string
  durationMs?: number | null
  timedOut?: boolean
  cancelled?: boolean
  outputTruncated?: boolean
  evidenceCompleteness?: 'complete' | 'partial' | 'insufficient'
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
  /** 责任归属：宿主环境 / Provider / 模型 / 产品 / 评测基础设施 / 用户 / 无。 */
  responsibility: FailureResponsibility
  /** 当前阻断环节（阶段/分类/归类/责任/是否访问付费 Provider）。 */
  blocker: {
    stage: FailureStage
    category: ErrorCategory
    classification: FailureClassification
    responsibility: FailureResponsibility
    summary: string
    paidProviderAccessed: boolean | 'UNKNOWN'
  }
  /** 工具执行失败证据（工具名/错误码/退出码/脱敏摘要/归因）。 */
  toolFailures: FailureToolEvidence[]
  /** 失败分类：区分模型/产品/基础设施/Provider 协议/预算中止。 */
  failureClassification: FailureClassification
  budgetAborted: boolean
  countsAsValidCapabilitySample: boolean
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
  failureClassification?: FailureClassification
  budgetAborted?: boolean
  countsAsValidCapabilitySample?: boolean
  error: unknown
  modelRequestStarted?: boolean | 'UNKNOWN'
  realModelRequests?: Unknownable<number>
  upstreamRequests?: Unknownable<number>
  tokenAndBudget?: Partial<FailureTokenBudgetStatus>
  toolFailures?: FailureToolEvidence[]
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

/** 统一失败归因：预算中止/Provider 协议/基础设施/产品/模型失败分开，不把评测中止算成模型能力失败。 */
export function classifyFailureAttribution(input: {
  failureStage: FailureStage
  errorCategory: ErrorCategory
  summary: string
  modelRequestStarted?: boolean | 'UNKNOWN'
  tokenAndBudget?: Partial<FailureTokenBudgetStatus>
}): FailureClassification {
  const summary = input.summary
  const unknownBilling =
    typeof input.tokenAndBudget?.unknownBillingCount === 'number' &&
    input.tokenAndBudget.unknownBillingCount > 0
  const budgetAborted =
    (input.failureStage === 'model-request' && input.errorCategory === 'model-provider') &&
    /严格费用上限|费用未知|预算|BUDGET_STOP|COST_UNKNOWN|上限/.test(summary)
  if (budgetAborted || /严格费用上限|COST_UNKNOWN|BUDGET_STOP/.test(summary)) {
    const protocol =
      unknownBilling ||
      /未知计费|未分类|unknown-currency|conflict|unclassified-usage|费用未知/.test(summary)
    return protocol ? 'provider-protocol-incompatible' : 'budget-aborted'
  }
  if (isStartupFailureStage(input.failureStage)) return 'eval-infrastructure-failure'
  if (
    input.failureStage === 'evaluation' ||
    input.failureStage === 'report-write' ||
    input.failureStage === 'cleanup' ||
    input.errorCategory === 'evaluator' ||
    input.errorCategory === 'report-write' ||
    input.errorCategory === 'cleanup'
  ) {
    return 'eval-infrastructure-failure'
  }
  if (input.errorCategory === 'cancelled' || input.failureStage === 'task-cancelled') return 'user-cancelled'
  if (input.errorCategory === 'model-provider' || input.errorCategory === 'stream-interrupted') {
    return 'provider-transport-failure'
  }
  if (input.errorCategory === 'timeout') return 'eval-infrastructure-failure'
  return 'model-failure'
}

function classifyResponsibility(input: {
  failureStage: FailureStage
  classification: FailureClassification
  summary: string
}): FailureResponsibility {
  if (input.classification === 'none') return 'none'
  if (input.classification === 'user-cancelled') return 'user'
  if (input.classification === 'product-failure') return 'product'
  if (input.classification === 'model-failure') return 'model'
  if (
    input.classification === 'provider-protocol-incompatible' ||
    input.classification === 'provider-transport-failure'
  ) {
    return 'provider'
  }
  if (
    /sandbox_apply|sandbox-exec|嵌套.*沙箱|Operation not permitted|宿主.*沙箱/.test(input.summary) ||
    input.failureStage === 'tool-preflight'
  ) {
    return 'host-environment'
  }
  if (input.classification === 'eval-infrastructure-failure' || input.classification === 'budget-aborted') {
    return 'eval-infrastructure'
  }
  return 'unknown'
}

export function buildExecutionFailureReport(input: ExecutionFailureReportInput): ExecutionFailureReport {
  const classification = classifyExecutionError(input.error, input.failureStage)
  const failureStage = input.failureStage ?? classification.stage
  const errorCategory = input.errorCategory ?? classification.category
  const runtime = input.runtimeDiagnostics
  const modelRequestStarted = input.modelRequestStarted ?? 'UNKNOWN'
  const startupFailure = isStartupFailureStage(failureStage)
  const summaryText = redactErrorSummary(input.error)
  const failureClassification =
    input.failureClassification ??
    classifyFailureAttribution({
      failureStage,
      errorCategory,
      summary: summaryText,
      modelRequestStarted,
      ...(input.tokenAndBudget ? { tokenAndBudget: input.tokenAndBudget } : {}),
    })
  const validCapability =
    input.countsAsValidCapabilitySample ??
    (failureClassification === 'model-failure' && !startupFailure)
  const countsAsModelTask = validCapability
  const countsAsModelCompletionRate = validCapability
  const budgetAborted =
    input.budgetAborted ??
    (failureClassification === 'budget-aborted' ||
      failureClassification === 'provider-protocol-incompatible')
  const reason = startupFailure
    ? `失败发生在启动/隔离阶段（${failureStage}），${modelRequestStarted === true ? '但已开始模型请求' : '尚未发起任何模型请求'}，不计入模型能力/任务完成率`
    : budgetAborted
      ? `失败被严格预算闸门中止（${failureClassification}），保留原始独立验收证据，但不属于有效模型能力样本；全量执行完成率仍计入该执行`
      : failureClassification === 'eval-infrastructure-failure'
        ? `评测基础设施失败（${failureClassification}），不计入模型能力/有效能力样本`
        : `失败发生在任务执行阶段（${failureStage}），${countsAsModelTask ? '已发生模型请求，按任务结果统计' : '未确认模型请求'}`
  const cleanup = aggregateCleanup(input.cleanupReports, input.residualResources, input.residualContainsCredentials)
  const unknown = 'UNKNOWN' as const
  const responsibility = classifyResponsibility({
    failureStage,
    classification: failureClassification,
    summary: summaryText,
  })
  const realRequests = input.realModelRequests ?? unknown
  const paidProviderAccessed: boolean | 'UNKNOWN' =
    typeof realRequests === 'number'
      ? realRequests > 0
      : modelRequestStarted === true
        ? true
        : modelRequestStarted === false
          ? false
          : 'UNKNOWN'
  // 兼容旧调用传 `name`（工具诊断字段）与 `toolName`（失败证据字段），避免报告里
  // 出现 undefined；两种来源统一归一到 FailureToolEvidence.toolName。
  const toolFailures = (input.toolFailures ?? []).map((item) => {
    const raw = item as FailureToolEvidence & { name?: unknown; tool?: unknown }
    const toolName =
      typeof raw.toolName === 'string' && raw.toolName.trim()
        ? raw.toolName
        : typeof raw.name === 'string' && raw.name.trim()
          ? raw.name
          : typeof raw.tool === 'string' && raw.tool.trim()
            ? raw.tool
            : 'UNKNOWN'
    return { ...item, toolName }
  })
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
    responsibility,
    blocker: {
      stage: failureStage,
      category: errorCategory,
      classification: failureClassification,
      responsibility,
      summary: summaryText,
      paidProviderAccessed,
    },
    toolFailures,
    failureClassification,
    budgetAborted,
    countsAsValidCapabilitySample: validCapability,
    originalErrorSummary: summaryText,
    modelRequestStarted,
    realModelRequests: input.realModelRequests ?? unknown,
    upstreamRequests: input.upstreamRequests ?? unknown,
    tokenAndBudget: {
      inputTokens: input.tokenAndBudget?.inputTokens ?? unknown,
      outputTokens: input.tokenAndBudget?.outputTokens ?? unknown,
      cacheReadTokens: input.tokenAndBudget?.cacheReadTokens ?? unknown,
      cacheWriteTokens: input.tokenAndBudget?.cacheWriteTokens ?? unknown,
      ...(input.tokenAndBudget?.cacheWrite5mTokens !== undefined
        ? { cacheWrite5mTokens: input.tokenAndBudget.cacheWrite5mTokens }
        : {}),
      ...(input.tokenAndBudget?.cacheWrite1hTokens !== undefined
        ? { cacheWrite1hTokens: input.tokenAndBudget.cacheWrite1hTokens }
        : {}),
      reasoningTokens: input.tokenAndBudget?.reasoningTokens ?? unknown,
      settlementStatus: input.tokenAndBudget?.settlementStatus ?? unknown,
      reservedCny: input.tokenAndBudget?.reservedCny ?? unknown,
      settledCny: input.tokenAndBudget?.settledCny ?? unknown,
      providerMeteredCostCny: input.tokenAndBudget?.providerMeteredCostCny ?? unknown,
      localEstimatedCostCny: input.tokenAndBudget?.localEstimatedCostCny ?? unknown,
      ...(input.tokenAndBudget?.providerListCostCny !== undefined
        ? { providerListCostCny: input.tokenAndBudget.providerListCostCny }
        : {}),
      ...(input.tokenAndBudget?.subscriptionAllowanceConsumedCount !== undefined
        ? { subscriptionAllowanceConsumedCount: input.tokenAndBudget.subscriptionAllowanceConsumedCount }
        : {}),
      ...(input.tokenAndBudget?.providerZeroCostCount !== undefined
        ? { providerZeroCostCount: input.tokenAndBudget.providerZeroCostCount }
        : {}),
      ...(input.tokenAndBudget?.unknownBillingCount !== undefined
        ? { unknownBillingCount: input.tokenAndBudget.unknownBillingCount }
        : {}),
      ...(input.tokenAndBudget?.unknownCost !== undefined
        ? { unknownCost: input.tokenAndBudget.unknownCost }
        : {}),
      budgetRejections: input.tokenAndBudget?.budgetRejections ?? unknown,
    },
    cleanup,
    attribution: {
      countsAsModelTaskFailure: countsAsModelTask,
      countsAsModelCompletionRate,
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
  lines.push(`- 失败归类：${report.failureClassification}（预算中止=${report.budgetAborted}；有效能力样本=${report.countsAsValidCapabilitySample}）`)
  lines.push(`- 责任归属：${report.responsibility}`)
  lines.push(
    `- 当前阻断环节：${report.blocker.stage}/${report.blocker.category}/${report.blocker.classification}（责任=${report.blocker.responsibility}；付费 Provider 是否已访问=${String(report.blocker.paidProviderAccessed)}）`,
  )
  if (report.toolFailures.length > 0) {
    lines.push('')
    lines.push('### 工具执行失败证据（脱敏）')
    lines.push('')
    lines.push('| 任务 | 工具 | 命令类别 | 错误码 | 退出码 | 时长ms | 超时 | 归因 | 证据完整度 | stderr摘要 | 脱敏错误摘要 |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
    for (const item of report.toolFailures) {
      lines.push(
        `| ${item.taskId ?? '-'} | ${item.toolName} | ${item.commandCategory ?? 'UNKNOWN'} | ${item.errorCode ?? 'UNKNOWN'} | ${String(item.exitCode ?? 'UNKNOWN')} | ${String(item.durationMs ?? 'UNKNOWN')} | ${String(item.timedOut ?? 'UNKNOWN')} | ${item.failureAttribution ?? 'UNKNOWN'} | ${item.evidenceCompleteness ?? 'UNKNOWN'} | ${(item.stderrSummary ?? 'UNKNOWN').replace(/\|/g, '\\|')} | ${(item.errorSummary ?? '').replace(/\|/g, '\\|')} |`,
      )
    }
    lines.push('')
  }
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
  const formatCny = (value: number | 'UNKNOWN'): string =>
    typeof value === 'number' ? `¥${value}` : 'UNKNOWN'
  lines.push(
    `- 预算结算：${report.tokenAndBudget.settlementStatus}；预占=${formatCny(report.tokenAndBudget.reservedCny)}；已结算=${formatCny(report.tokenAndBudget.settledCny)}；Provider 计量=${formatCny(report.tokenAndBudget.providerMeteredCostCny)}；本地估算=${formatCny(report.tokenAndBudget.localEstimatedCostCny)}；Provider 标价=${formatCny(report.tokenAndBudget.providerListCostCny ?? 'UNKNOWN')}；订阅额度消耗=${String(report.tokenAndBudget.subscriptionAllowanceConsumedCount ?? 'UNKNOWN')}；未知费用=${report.tokenAndBudget.unknownCost ?? (Number(report.tokenAndBudget.unknownBillingCount ?? 0) > 0 ? 'YES' : 'UNKNOWN')}；预算拒绝=${String(report.tokenAndBudget.budgetRejections)}`,
  )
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
