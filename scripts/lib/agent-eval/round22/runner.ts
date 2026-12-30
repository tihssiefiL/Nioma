/**
 * 第二十二轮评测执行器：复用现有 e2e-harness / mock-model / recording-proxy /
 * agent 事件解析，不新建模型调用框架。
 *
 * - offline / mock-provider：真实 Electron + 真实 Agent utilityProcess + 真实工具 +
 *   本地 Mock Provider；不读取真实凭据、不产生费用。
 * - real-provider：只有外部显式授权与预算确认后由 CLI 进入；复制隔离凭据后走真实渠道，
 *   通过录制代理记录请求并在转发前执行预算闸门（未授权时永不执行）。
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import type { MockResponder, MockStep } from '../types'
import { prepareHarness, type Harness, type HarnessOptions } from '../../e2e-harness'
import { applyMockChannel, applyProxyChannel, bindEvalSessions, readAllSessions, readSessionEvents } from '../fixtures'
import { createMockModel, type MockModelServer } from '../mock-model'
import { createRecordingProxy, type RecordingProxy, type ProxySettlementOutcome } from '../recording-proxy'
import { collectEvidenceFromHome } from '../real-eval'
import { setSessionAutoMode } from '../runner'
import { evaluateTask } from './evaluator'
import {
  TaskExecutionLedger,
  captureWorkspaceChangeEvidence,
  persistTaskArtifact,
  readTaskArtifact,
  sanitizeEvidenceForPersistence,
} from '../round23/round23.9-runtime'
import { assessTermination } from './termination-evidence'
import { BudgetController, estimateCostCny, type PriceTable } from './budget'
import { createBudgetGate, type BudgetGate } from './budget-gate'
import { buildTurnBudgetEnv } from './runtime-budget-env'
import type { MockModelOptions } from '../mock-model'
import { isAllowedPath } from './catalog'
import { ResourceScope, type CleanupReport } from '../resource-lifecycle'
import { EvalRunRegistry } from './residual-registry'
import { classifyExecutionError, isStartupFailureStage, redactErrorSummary, type ErrorCategory, type FailureStage } from './diagnostics'
import { resolveEvalBunExecutable } from './runtime-env'
import { resolveEvalEndpointBaseUrl, type EvalTarget } from './target'
import {
  STRICT_RETRY_ENV,
  configureAndVerifyEvalRetryPolicy,
  describeStrictRetryPolicy,
  readRuntimeRetryDiagnostics,
  type LoadedRetryPolicy,
  type RuntimeRetryDiagnostics,
} from './runtime-retry'
import { analyzeContextComposition } from './context-composition'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'
import {
  mergeRequestDiagnosticsWithSteps,
  renderRequestDiagnosticsJsonl,
  type DiagnosticJsonlEntry,
} from './diagnostic-merge'
import {
  createDiagnosticsBatch,
  getSharedDiagnosticsBatch,
  type DiagnosticsBatchSink,
} from './diagnostics-store'
import type {
  ChildDeliveryView,
  ContextEvidenceView,
  EvalMode,
  ModelUsageRecord,
  RequestDiagnostic,
  TaskDef,
  TaskEvaluation,
  TaskRunEvidence,
} from './types'

export type LiveMode = 'offline' | 'mock-provider' | 'real-provider' | 'offline-launch-check'

const MOCK_USAGE = (index: number): Record<string, unknown> => {
  const prompt = 1200 + index * 300
  const completion = 80 + index * 40
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: 100 },
  }
}

function withUsage(step: MockStep, index: number): MockStep {
  if (step.type === 'error') return step
  return { ...step, usage: MOCK_USAGE(index) }
}

/** 为任务生成离线 mock 模型脚本（写文件通过真实 write 工具完成，不直接改盘）。 */
export function createTaskMockResponder(task: TaskDef): MockResponder {
  return (ctx): MockStep => {
    const index = ctx.index
    if (task.id === 'E1') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [{ name: 'memory_add', arguments: { text: '本项目使用 Bun 运行测试和脚本' } }],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已记住：本项目使用 Bun。' }, index)
    }
    if (task.id === 'E2') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'memory_update',
                arguments: { id: 'm-npm', text: '本项目使用 Bun 安装依赖和运行脚本' },
              },
            ],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已更正长期记忆：使用 Bun。' }, index)
    }
    if (task.id === 'E3') {
      if (index === 0) {
        return withUsage(
          {
            type: 'tool_calls',
            calls: [{ name: 'task_list', arguments: { mode: 'resumeFrom:source' } }],
          },
          index,
        )
      }
      return withUsage({ type: 'text', text: '已从会话 source 接入未完成任务计划。' }, index)
    }
    if (index === 0) {
      const files = Object.entries(task.referenceFiles ?? {}).filter(([path]) =>
        isAllowedPath(path, task.allowedPaths),
      )
      if (files.length === 0) {
        return withUsage({ type: 'text', text: '已分析完成。' }, index)
      }
      return withUsage(
        {
          type: 'tool_calls',
          calls: files.map(([path, content]) => ({
            name: 'write',
            arguments: { path, content },
          })),
        },
        index,
      )
    }
    return withUsage(
      { type: 'text', text: task.followUpPrompts?.length ? '已完成当前需求与追加/变更需求。' : '已完成。' },
      index,
    )
  }
}

/**
 * 离线启动验证的 A1 脚本：先 read 项目文件，再 write 目标文件，最后文本收尾。
 * 用来证明完整闭环包含「工具读取项目 → 修改目标文件 → 独立验收」。
 */
export function createLaunchCheckMockResponder(task: TaskDef): MockResponder {
  if (task.id !== 'A1') return createTaskMockResponder(task)
  const reference = task.referenceFiles?.['src/discount.ts']
  const withOpencodeUsage = (step: MockStep, index: number): MockStep => {
    if (step.type === 'error') return step
    // 第一次响应严格模拟真实 A1 脱敏字段结构（10340/88/512/8 + opencode 扩展 + cost=0）；
    // 后续请求同样携带 OpenCode Go 扩展字段，验证多轮工具循环不再误判 unknown billing。
    const usage =
      index === 0
        ? opencodeGoA1SyntheticUsage()
        : opencodeGoA1SyntheticUsage({
            promptTokens: 10340 + index * 240,
            completionTokens: 72 + index * 12,
            cacheReadTokens: 512,
            reasoningTokens: 6,
          })
    return { ...step, usage }
  }
  return (ctx): MockStep => {
    const index = ctx.index
    if (index === 0) {
      return withOpencodeUsage(
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }] },
        index,
      )
    }
    if (index === 1 && reference) {
      return withOpencodeUsage(
        {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/discount.ts', content: reference } }],
        },
        index,
      )
    }
    return withOpencodeUsage({ type: 'text', text: '已完成 A1 离线启动验证任务。' }, index)
  }
}

export function taskTurns(task: TaskDef): string[] {
  const turns = task.contextSpec?.turns ?? [task.prompt, ...(task.followUpPrompts ?? [])]
  return turns.length > 0 ? turns : [task.prompt]
}

function projectIdFor(task: TaskDef): string {
  return `r22-${task.id.toLowerCase()}-project`
}

function seedTaskHome(task: TaskDef, home: string, projectId: string): void {
  const seed = task.contextSpec?.seed
  if (!seed) return
  if (seed.homeFiles) {
    for (const [rel, raw] of Object.entries(seed.homeFiles)) {
      const target = join(home, rel)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, raw.replaceAll('__PROJECT__', projectId), 'utf8')
    }
  }
  if (seed.memoryItems && !seed.homeFiles?.['memory.json']) {
    writeFileSync(
      join(home, 'memory.json'),
      JSON.stringify({
        version: 2,
        items: seed.memoryItems.map((item) =>
          JSON.parse(JSON.stringify(item).replaceAll('__PROJECT__', projectId)) as Record<string, unknown>,
        ),
      }),
      'utf8',
    )
  }
  if (seed.sessionTasks) {
    for (const [sessionId, doc] of Object.entries(seed.sessionTasks)) {
      const dir = join(home, 'sessions', sessionId)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'tasks.json'), JSON.stringify(doc), 'utf8')
    }
    const projectsPath = join(home, 'projects.json')
    if (existsSync(projectsPath)) {
      try {
        const parsed = JSON.parse(readFileSync(projectsPath, 'utf8')) as {
          sessions?: Array<Record<string, unknown>>
        }
        const sessions = parsed.sessions ?? []
        for (const sessionId of Object.keys(seed.sessionTasks)) {
          if (sessions.some((item) => item.id === sessionId)) continue
          sessions.push({
            id: sessionId,
            projectId,
            mode: 'agent',
            title: `历史任务 ${sessionId}`,
            channelId: '',
            modelId: '',
            status: 'idle',
            createdAt: Date.now(),
            updatedAt: Date.now(),
          })
        }
        writeFileSync(projectsPath, JSON.stringify({ ...parsed, sessions }), 'utf8')
      } catch {
        // 保持原文件，后续验收会失败并暴露问题。
      }
    }
  }
}

function collectHomeFiles(home: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of ['memory.json', 'projects.json']) {
    const file = join(home, name)
    if (existsSync(file)) out[name] = readFileSync(file, 'utf8')
  }
  const sessionsDir = join(home, 'sessions')
  if (existsSync(sessionsDir)) {
    for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(sessionsDir, entry.name, 'tasks.json')
      if (existsSync(file)) out[`sessions/${entry.name}/tasks.json`] = readFileSync(file, 'utf8')
    }
  }
  return out
}

function parseMemoryItems(homeFiles: Record<string, string>): Array<Record<string, unknown>> {
  const raw = homeFiles['memory.json']
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Array.isArray(parsed.items)
      ? parsed.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : []
  } catch {
    return []
  }
}

function buildUsageRecords(
  turns: Array<{ id: string; usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null; startedAt: number | null; sessionId?: string; ownership?: ModelUsageRecord['ownership'] }>,
  taskId: string,
  pricing: PriceTable,
  runId?: string,
): ModelUsageRecord[] {
  const records: ModelUsageRecord[] = []
  for (const [index, turn] of turns.entries()) {
    if (!turn.usage) continue
    const uniqueTurnId = turn.id || String(index)
    const base: ModelUsageRecord = {
      id: `${taskId}-${runId ? `${runId}-` : ''}${turn.sessionId && turn.sessionId !== 'default' ? `${turn.sessionId}-` : ''}turn-${uniqueTurnId}`,
      taskId,
      ...(runId ? { runId } : {}),
      agentId: turn.sessionId && turn.sessionId !== 'default' ? turn.sessionId : 'main',
      ownership: turn.ownership ?? 'main',
      source: 'runtime-usage',
      inputTokens: turn.usage.input,
      outputTokens: turn.usage.output,
      cacheReadTokens: turn.usage.cacheRead,
      cacheWriteTokens: turn.usage.cacheWrite,
      providerCostCny: null,
      timestamp: turn.startedAt ?? Date.now(),
    }
    base.estimatedCostCny = estimateCostCny(base, pricing)
    records.push(base)
  }
  return records
}

function deriveLastAssistantEvidence(input: {
  diagnostics: readonly RequestDiagnostic[]
  finalText: string
  runtimeStatus: string
  userStopped: boolean
}): TaskRunEvidence['lastAssistant'] {
  const diagnostics = input.diagnostics
  if (diagnostics.length === 0) return undefined
  const normalized = (value: string | undefined): string => (value ?? '').toLowerCase()
  const normalFinish = (reason: string | undefined): boolean => {
    const value = normalized(reason)
    return value === 'stop' || value === 'end_turn' || value === 'stop_sequence'
  }
  const toolFinish = (reason: string | undefined): boolean => {
    const value = normalized(reason)
    return value === 'tool_calls' || value === 'tool_use' || value === 'function_call'
  }
  const hasText = input.finalText.trim().length > 0
  const reversed = [...diagnostics].reverse()
  const upstream = reversed.find(
    (item) => item.finishReason !== undefined || item.outcome === 'completed' || item.upstreamStatus === 200,
  )
  const last = diagnostics[diagnostics.length - 1]
  const finishReason = upstream?.finishReason ?? last?.finishReason
  const toolCalls = upstream?.toolCallNames?.length ?? 0
  const hasToolCalls = toolCalls > 0 || toolFinish(finishReason)
  const assessment = assessTermination({
    requestDiagnostics: diagnostics,
    finalText: input.finalText,
    runtimeStatus: input.runtimeStatus,
    userStopped: input.userStopped,
  })
  return {
    ...(finishReason ? { finishReason } : {}),
    hasToolCalls,
    hasText,
    outcome: last?.outcome ?? upstream?.outcome ?? 'unknown',
    isFinalAnswer: assessment.finalAnswerCompleted,
    terminationClassification: assessment.classification,
    conflictResolved: assessment.conflictResolved,
    terminationBasis: assessment.basis,
  }
}

function mapChildDeliveries(task: TaskDef, home: string, projectDir: string, prompt: string): ChildDeliveryView[] {
  const real = collectEvidenceFromHome(home, projectDir, { prompt })
  return real.delegations.map((item, index) => {
    const changed = [...(item.changedFiles ?? [])]
    const delivery = item.deliveryStatus
    let status: ChildDeliveryView['status']
    if (
      delivery === 'failed' ||
      delivery === 'cancelled' ||
      delivery === 'timeout' ||
      delivery === 'blocked' ||
      delivery === 'conflict'
    ) {
      status = 'failed'
    } else if (delivery === 'partial') {
      status = 'partial'
    } else if (changed.length > 0) {
      status = 'completed'
    } else if (item.status === 'failed' || item.status === 'cancelled' || item.status === 'timeout') {
      status = 'failed'
    } else {
      status = 'completed'
    }
    return {
      agentId: item.childSessionId ?? `child-${index + 1}`,
      status,
      changedFiles: changed,
      ...(delivery === 'verified' ? { verified: true } : delivery === 'unverified' ? { verified: false } : {}),
      ...(typeof item.startedAt === 'number' ? { startedAt: item.startedAt } : {}),
      ...(typeof item.finishedAt === 'number' ? { finishedAt: item.finishedAt } : {}),
      ...(item.output ? { outputPreview: item.output.slice(0, 200) } : {}),
      ...(status === 'failed' ? { error: item.output?.slice(0, 200) ?? '子任务失败' } : {}),
    }
  })
}

export interface TaskExecutionOptions {
  mode: LiveMode
  pricing: PriceTable
  budget?: BudgetController
  model?: string
  /** 同一任务的运行标识，用于隔离重复运行的记录 id。 */
  runId?: string
  /** 预算账本中的任务键（多次重复运行使用 `taskId#rN`）。 */
  budgetTaskId?: string
  /** 单次请求输出上限（缺省取预算 limits 或 4096）。 */
  maxOutputTokensPerRequest?: number
  /** 仅特殊演练使用：自定义 responder（接收预算闸门回调）。 */
  responderFactory?: (budget: BudgetController, taskId: string) => MockResponder
  terminalTimeoutMs?: number
  /** 异常退出演练使用：启动后注入自定义钩子。 */
  onReady?: (ctx: {
    harness: Harness
    page: Page
    app: Awaited<ReturnType<Harness['launch']>>['app']
    mock: MockModelServer | null
    proxy: RecordingProxy | null
  }) => Promise<void>
  /** 不发送任何提示（由 onReady 自行控制）。 */
  skipPrompts?: boolean
  /** 跳过评估器（特殊场景只收集证据时使用）。 */
  skipEvaluation?: boolean
  /** 跳过验收命令（端口监听失败等快速失败场景使用）。 */
  skipCommands?: boolean
  /** 测试注入 mock server 监听实现以模拟本机端口失败。 */
  mockServe?: MockModelOptions['serve']
  /** 统一的渠道 + 模型解析结果（真实模式必传；mock 模式用于显式绑定目标模型）。 */
  target?: EvalTarget
  /** 离线启动验证/合成凭据来源 home（绝不指向真实用户 home 的复制）。 */
  credentialsSourceHome?: string
  /** 合成凭据模式：本地 Mock 上游，不要求系统真实钥匙串。 */
  syntheticCredentials?: boolean
  /** 测试注入 Electron 启动器，用于故障注入。 */
  electronLauncher?: HarnessOptions['electronLauncher']
  /** 测试注入独立验收器实现（用于验收器异常/清理回归）。 */
  evaluateImpl?: typeof evaluateTask
  /** 脱敏诊断落盘目录（request-diagnostics.jsonl / request-diagnostics.json）。 */
  diagnosticsDir?: string
  /** 批次级诊断 sink（runTaskBatch 共享；未提供时按目录复用隐式批次）。 */
  diagnosticsBatch?: DiagnosticsBatchSink
  /** 清理隔离项目之前持久化脱敏变更证据与验收结果的目录。 */
  evidenceDir?: string
  /** 批次标识（写入持久化证据与执行台账）。 */
  batchId?: string
}

export interface TaskExecutionResult {
  evaluation: TaskEvaluation | null
  evidence: TaskRunEvidence
  metadata: {
    taskId: string
    mode: LiveMode
    projectId: string
    home: string
    projectDir: string
    requestCount: number
    modelCallsBlocked: number
    finalState: string
    durationMs: number
    notes: string[]
    channelId?: string
    modelId?: string
    /** 失败诊断摘要（Round 22.2 第三阶段）。 */
    failure?: {
      stage: FailureStage
      category: ErrorCategory
      summary: string
      modelRequestStarted: boolean | 'UNKNOWN'
      upstreamRequests: number | 'UNKNOWN'
      realModelRequests: number | 'UNKNOWN'
      stopCode?: string
      stopReason?: string
      unknownBillingCount?: number
    }
    /** 资源清理结果与残留（Round 22.2 第三阶段）。 */
    lifecycle?: {
      cleanup: CleanupReport
      residualResources: string[]
      residualContainsCredentials: boolean | 'UNKNOWN'
    }
    /** 运行时零重试策略与实际请求统计（Round 22.2 第二阶段诊断）。 */
    requestStats?: {
      runtimeRetryPolicy: {
        enabled: boolean
        maxRetries: number
        providerMaxRetries: number | null
        verified: boolean
      } | null
      runtimeLoaded: RuntimeRetryDiagnostics['loaded'] | null
      runtimeVerified: boolean
      autoRetryEvents: { start: number; end: number }
      actualRetries: number
      retryBlocked: number
      receivedRequests: number
      upstreamRequests: number
      budgetRejections: number
      requestKinds: Record<string, number>
      retryKinds: Record<string, number>
      unknownRequests: number
    }
  }
}

function terminalFromState(state: string): 'done' | 'failed' | 'stopped' | null {
  const match = /:(done|failed|stopped)$/.exec(state)
  return match ? (match[1] as 'done' | 'failed' | 'stopped') : null
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`等待超时：${label}（${timeoutMs}ms）`)
}

function mergeCleanupReports(scopeName: string, reports: CleanupReport[]): CleanupReport {
  const list = reports.filter((report) => report && report.scope)
  const steps = list.flatMap((report) => report.steps)
  const failures = list.flatMap((report) => report.failures)
  return {
    scope: scopeName,
    ok: list.length > 0 && list.every((report) => report.ok),
    disposed: true,
    startedAt: list.length > 0 ? Math.min(...list.map((item) => item.startedAt)) : Date.now(),
    finishedAt: list.length > 0 ? Math.max(...list.map((item) => item.finishedAt)) : Date.now(),
    steps,
    failures,
  }
}

export async function executeTask(task: TaskDef, options: TaskExecutionOptions): Promise<TaskExecutionResult> {
  const projectId = projectIdFor(task)
  const startedAt = Date.now()
  const notes: string[] = []
  const taskId = task.id
  const runId = options.runId
  const budgetTaskId = options.budgetTaskId ?? taskId
  const outerScope = new ResourceScope(`round22-task:${taskId}`)
  const runtimeScope = new ResourceScope(`round22-task-runtime:${taskId}`)
  const registry = new EvalRunRegistry({ runId: `task-${taskId}-${Date.now()}` })

  let harness: Harness | null = null
  let mock: MockModelServer | null = null
  let proxy: RecordingProxy | null = null
  let app: ElectronApplication | null = null
  let page: Page | null = null
  let requestCount = 0
  let modelCallsBlocked = 0
  let finalState = 'no-turn'
  let runtimeStatus: TaskRunEvidence['runtimeStatus'] = 'completed'
  let environmentError: string | undefined
  let caughtExecutionError = false
  let failureStage: FailureStage | undefined
  let errorCategory: ErrorCategory | undefined
  let failureSummary: string | undefined
  let originalFailure: unknown
  let currentStage: FailureStage = 'isolation-init'
  let budgetGate: BudgetGate | null = null
  let outputTokenCap = options.budget?.limits.maxOutputTokensPerRequest ?? options.maxOutputTokensPerRequest ?? 4096
  let activeChannelId: string | undefined
  let activeModelId: string | undefined
  let runtimeRetryPolicy: LoadedRetryPolicy | undefined
  let harnessHadCredentials = false
  const extraCleanupReports: CleanupReport[] = []
  const extraResidualPaths = new Set<string>()
  const requestDiagnostics: RequestDiagnostic[] = []
  const diagnosticEventLog: DiagnosticJsonlEntry[] = []
  const diagnosticsDir = options.diagnosticsDir
  const diagnosticsSink =
    options.diagnosticsBatch ??
    (diagnosticsDir ? getSharedDiagnosticsBatch(diagnosticsDir) : undefined)
  const diagnosticsTaskKey = diagnosticsSink
    ? diagnosticsSink.registerTask(taskId, runId ?? taskId)
    : null
  if (diagnosticsSink) {
    try {
      mkdirSync(diagnosticsSink.dir, { recursive: true })
    } catch {
      // 诊断目录创建失败不阻断任务。
    }
  }
  const recordDiagnostic = (diagnostic: RequestDiagnostic, event: string): void => {
    const existingIndex = requestDiagnostics.findIndex(
      (item) => item.localRequestId === diagnostic.localRequestId,
    )
    if (existingIndex >= 0) requestDiagnostics[existingIndex] = diagnostic
    else requestDiagnostics.push(diagnostic)
    const safe: RequestDiagnostic = {
      ...diagnostic,
      taskId: diagnostic.taskId ?? taskId,
      runId: diagnostic.runId ?? runId ?? taskId,
      ...(diagnostic.error ? { error: redactErrorSummary(diagnostic.error) } : {}),
      ...(diagnostic.rejectionReason ? { rejectionReason: redactErrorSummary(diagnostic.rejectionReason) } : {}),
      notes: (diagnostic.notes ?? []).map((note) => redactErrorSummary(note)),
    }
    const loggedAt = Date.now()
    const normalizedEvent = event === 'started' || event === 'completed' || event === 'rejected'
      ? event
      : 'completed'
    diagnosticEventLog.push({
      event: normalizedEvent,
      taskId,
      runId: runId ?? taskId,
      loggedAt,
      record: safe,
    })
    if (!diagnosticsSink || !diagnosticsTaskKey) return
    try {
      diagnosticsSink.record({
        taskKey: diagnosticsTaskKey,
        taskId,
        runId: runId ?? taskId,
        diagnostic: safe,
        event: normalizedEvent,
        loggedAt,
      })
    } catch {
      // 诊断落盘失败不阻断执行。
    }
  }

  const beforeModelRequest = (
    info: { bodyText: string; body: Record<string, unknown> | null; path?: string },
  ): { allowed: boolean; reason?: string; reservationId?: string } =>
    budgetGate ? budgetGate.beforeRequest(info) : { allowed: true }

  const completeModelRequest = (
    info: Parameters<BudgetGate['onRequestComplete']>[0],
  ): ProxySettlementOutcome | undefined => budgetGate?.onRequestComplete(info)

  const registerRuntimeStop = (id: string, kind: string, stop: () => void): void => {
    runtimeScope.register(id, kind, stop)
  }

  const closeElectron = async (): Promise<void> => {
    const current = app
    if (!current) return
    app = null
    try {
      await proxy?.waitForIdle?.(3000)
      await mock?.waitForIdle?.(1000)
    } catch {
      // 等待结算超时/失败不阻止关闭；后续 stop 仍会触发取消结算。
    }
    const proc = current.process()
    const exited = (): boolean => Boolean(proc && (proc.exitCode !== null || proc.signalCode !== null))
    if (!exited()) {
      try {
        await current.close()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (!exited()) {
          try {
            proc?.kill('SIGKILL')
          } catch {
            // 进程可能已经退出。
          }
          throw new Error(`关闭 Electron 失败：${message}`)
        }
      }
    }
    try {
      await proxy?.waitForIdle?.(2000)
      await mock?.waitForIdle?.(1000)
    } catch {
      // 关闭应用后等待取消结算完成。
    }
  }

  const classifyAndRecordFailure = (error: unknown, stageHint: FailureStage): void => {
    caughtExecutionError = true
    originalFailure = error
    if (error && typeof error === 'object') {
      const record = error as { cleanupReport?: CleanupReport; ownedPaths?: unknown }
      if (record.cleanupReport && !record.cleanupReport.ok) {
        extraCleanupReports.push(record.cleanupReport)
        notes.push(`初始化阶段清理失败：${record.cleanupReport.failures.join('；')}`)
      }
      if (Array.isArray(record.ownedPaths)) {
        for (const path of record.ownedPaths) {
          if (typeof path === 'string' && existsSync(path)) extraResidualPaths.add(path)
        }
      }
    }
    const classification = classifyExecutionError(error, stageHint)
    failureStage = classification.stage
    errorCategory = classification.category
    failureSummary = classification.summary
    const message = classification.summary
    notes.push(`执行异常：${message}`)
    if (message.includes('端口监听失败') || message.includes('不支持 Bun.serve')) {
      environmentError = `本机端口监听失败：${message}`
      runtimeStatus = 'failed'
    } else if (
      message.includes('EVAL_RETRY_POLICY_MISMATCH') ||
      message.includes('隔离评测零重试策略校验失败')
    ) {
      environmentError = message
      runtimeStatus = 'blocked'
    } else if (options.budget?.stopped && !options.budget.userStopped) {
      runtimeStatus = 'budget-exhausted'
    } else if (classification.stage === 'task-timeout') {
      runtimeStatus = 'timeout'
    } else if (classification.stage === 'task-cancelled' || finalState === 'stopped') {
      runtimeStatus = 'cancelled'
    } else if (isStartupFailureStage(classification.stage)) {
      environmentError = `启动环境失败（${classification.stage}/${classification.category}）：${message}`
      runtimeStatus = 'blocked'
    } else {
      runtimeStatus = 'interrupted'
    }
  }

  try {
    currentStage = 'isolation-init'
    const needsCredentials = options.mode === 'real-provider' || options.mode === 'offline-launch-check'
    harness = prepareHarness({
      prefix: `r22-${task.id.toLowerCase()}-`,
      noCredentials: !needsCredentials,
      deferCredentials: needsCredentials,
      ...(needsCredentials && options.credentialsSourceHome
        ? { credentialsSourceHome: options.credentialsSourceHome }
        : {}),
      ...(options.mode === 'offline-launch-check' || options.syntheticCredentials ? { syntheticCredentials: true } : {}),
      projectFiles: task.initialFiles,
      projectId,
      ...(options.electronLauncher ? { electronLauncher: options.electronLauncher } : {}),
    })
    const harnessRef = harness
    outerScope.register('harness.cleanup', 'isolated-tempdirs', () => {
      const report = harnessRef.cleanup()
      if (!report.ok) throw new Error(report.failures.join('；'))
    })

    seedTaskHome(task, harness.home, projectId)

    // Round 22.2：在启动 Electron / Pi SettingsManager 创建之前写入隔离 home 的
    // Pi settings.json，并用真实 SettingsManager 按「全局 + 项目级」合并结果校验。
    const retrySetup = configureAndVerifyEvalRetryPolicy(harness.home, harness.project)
    runtimeRetryPolicy = retrySetup.policy
    if (!retrySetup.verification.ok) {
      throw new Error(
        `隔离评测零重试策略校验失败（运行时与预检策略不一致，拒绝启动）：${retrySetup.verification.issues.join('；')}（${describeStrictRetryPolicy(retrySetup.policy)}）`,
      )
    }
    harness.env[STRICT_RETRY_ENV] = '1'
    // 严格评测隔离环境中不继承宿主的提前结束自动续跑开关，避免隐式额外模型请求。
    delete harness.env.NIOMA_R18_PREMATURE_CONTINUE

    if (options.mode === 'real-provider') {
      // 真实渠道：只复制到隔离 home，不读取/打印凭据；转发前可被预算闸门阻断。
      const target = options.target
      if (!target) throw new Error('真实模式缺少统一的渠道/模型解析结果（拒绝执行，避免回退到其他渠道）')
      const resolved = resolveEvalEndpointBaseUrl(target)
      if (!resolved.endpointBaseUrl) {
        throw new Error(`无法解析上游端点：${resolved.issue ?? '未知原因'}（无法保证请求经过录制代理，拒绝执行）`)
      }
      budgetGate = options.budget
        ? createBudgetGate(options.budget, {
            taskId: budgetTaskId,
            expectedModelId: target.modelId,
            requireRequestTrace: true,
            ...(options.maxOutputTokensPerRequest
              ? { maxOutputTokensPerRequest: options.maxOutputTokensPerRequest }
              : {}),
          })
        : null
      outputTokenCap = budgetGate?.outputTokenCap ?? options.maxOutputTokensPerRequest ?? 4096
      proxy = createRecordingProxy(resolved.endpointBaseUrl, {
        beforeRequest: (info) => beforeModelRequest(info),
        onRequestComplete: completeModelRequest,
        outputTokenCap,
        usageContext: {
          provider: target.provider,
          ...(options.budget?.limits.billing?.mode
            ? { billingMode: options.budget.limits.billing.mode }
            : {}),
          ...(options.budget?.limits.billing?.fxUsdToCny !== undefined
            ? { fxUsdToCny: options.budget.limits.billing.fxUsdToCny }
            : {}),
        },
        taskId,
        runId: runId ?? taskId,
        requestIdPrefix: runId ? `${taskId}-${runId}` : taskId,
        onDiagnostic: recordDiagnostic,
      })
      const proxyRef = proxy
      registerRuntimeStop('proxy.stop', 'recording-proxy', () => proxyRef.stop())
      // 尽量延迟真实凭据进入隔离 home：网络资源与策略校验完成后再复制。
      currentStage = 'credential-copy'
      harness.installCredentials()
      currentStage = 'isolation-init'
      // 隔离 home 只保留目标渠道，baseUrl 指向录制代理，models 只保留目标模型。
      const applied = applyProxyChannel(harness.home, proxy.baseUrl, {
        channelId: target.channelId,
        modelId: target.modelId,
      })
      if (applied.channelId !== target.channelId || applied.modelId !== target.modelId) {
        throw new Error('隔离 home 渠道/模型与统一解析结果不一致，拒绝执行')
      }
      const bound = bindEvalSessions(harness.home, { channelId: target.channelId, modelId: target.modelId })
      if (bound === 0) throw new Error('隔离 home 会话绑定失败：未找到可绑定的会话')
      activeChannelId = target.channelId
      activeModelId = target.modelId
    } else if (options.mode === 'offline-launch-check') {
      // 离线启动验证：与真实链路相同的隔离 home / 渠道解析 / 录制代理 / Pi SDK /
      // 零重试策略 / Agent 执行 / 独立验收，仅把最终上游替换成本机 Mock Provider。
      const target = options.target
      if (!target) throw new Error('离线启动验证缺少统一的渠道/模型解析结果，拒绝执行')
      budgetGate = options.budget
        ? createBudgetGate(options.budget, {
            taskId: budgetTaskId,
            expectedModelId: target.modelId,
            requireRequestTrace: true,
            ...(options.maxOutputTokensPerRequest
              ? { maxOutputTokensPerRequest: options.maxOutputTokensPerRequest }
              : {}),
          })
        : null
      outputTokenCap = budgetGate?.outputTokenCap ?? options.maxOutputTokensPerRequest ?? 4096
      const responder =
        (options.budget
          ? options.responderFactory?.(options.budget, taskId)
          : options.responderFactory?.(undefined as unknown as BudgetController, taskId)) ??
        createLaunchCheckMockResponder(task)
      mock = createMockModel(responder, {
        usageContext: { provider: target.provider },
      })
      const mockRef = mock
      registerRuntimeStop('mock.stop', 'mock-provider', () => mockRef.stop())
      proxy = createRecordingProxy(`${mock.url.replace(/\/+$/, '')}/v1`, {
        beforeRequest: (info) => beforeModelRequest(info),
        onRequestComplete: completeModelRequest,
        outputTokenCap,
        usageContext: { provider: target.provider },
        taskId,
        runId: runId ?? taskId,
        requestIdPrefix: runId ? `${taskId}-${runId}` : taskId,
        onDiagnostic: recordDiagnostic,
      })
      const proxyRef = proxy
      registerRuntimeStop('proxy.stop', 'recording-proxy', () => proxyRef.stop())
      currentStage = 'credential-copy'
      harness.installCredentials()
      currentStage = 'isolation-init'
      const applied = applyProxyChannel(harness.home, proxy.baseUrl, {
        channelId: target.channelId,
        modelId: target.modelId,
      })
      if (applied.channelId !== target.channelId || applied.modelId !== target.modelId) {
        throw new Error('隔离 home 渠道/模型与统一解析结果不一致，拒绝执行')
      }
      const bound = bindEvalSessions(harness.home, { channelId: target.channelId, modelId: target.modelId })
      if (bound === 0) throw new Error('隔离 home 会话绑定失败：未找到可绑定的会话')
      activeChannelId = target.channelId
      activeModelId = target.modelId
    } else {
      budgetGate = options.budget
        ? createBudgetGate(options.budget, {
            taskId: budgetTaskId,
            requireRequestTrace: true,
            ...(options.model ? { expectedModelId: options.model } : {}),
            ...(options.maxOutputTokensPerRequest
              ? { maxOutputTokensPerRequest: options.maxOutputTokensPerRequest }
              : {}),
          })
        : null
      outputTokenCap = budgetGate?.outputTokenCap ?? options.maxOutputTokensPerRequest ?? 4096
      const responder =
        (options.budget
          ? options.responderFactory?.(options.budget, taskId)
          : options.responderFactory?.(undefined as unknown as BudgetController, taskId)) ??
        createTaskMockResponder(task)
      mock = createMockModel(responder, {
        beforeRequest: (info) => beforeModelRequest(info),
        onRequestComplete: completeModelRequest,
        ...(options.target ? { usageContext: { provider: options.target.provider } } : {}),
        ...(options.mockServe ? { serve: options.mockServe } : {}),
      })
      const mockRef = mock
      registerRuntimeStop('mock.stop', 'mock-provider', () => mockRef.stop())
      const applied = applyMockChannel(harness.home, mock.url, options.model, {
        ...(options.target ? { channelId: options.target.channelId } : {}),
      })
      activeChannelId = applied.channelId
      activeModelId = options.model ?? applied.model
      bindEvalSessions(harness.home, { channelId: applied.channelId, modelId: activeModelId })
    }
    harnessHadCredentials = harness.credentialsInstalled()
    // 执行预算感知：把当前任务剩余请求/Token 额度告诉运行时（只读快照，
    // 不修改真实预算；实际请求仍由代理侧预算闸门硬拦截）。
    for (const [key, value] of Object.entries(
      buildTurnBudgetEnv({ budget: options.budget, taskId: budgetTaskId }),
    )) {
      harness.env[key] = value
    }

    currentStage = 'electron-launch'
    const launched = await harness.launch()
    app = launched.app
    page = launched.page
    runtimeScope.register('electron.close', 'electron', closeElectron)
    currentStage = 'page-load'
    page.setDefaultTimeout(20_000)
    await setSessionAutoMode(page, 'default')

    if (options.onReady) {
      currentStage = 'task-setup'
      await options.onReady({ harness, page, app, mock, proxy })
    }

    if (!options.skipPrompts) {
      currentStage = 'model-request'
      const turns = taskTurns(task)
      for (let index = 0; index < turns.length; index += 1) {
        const turn = turns[index]!
        const before = await page.evaluate(
          () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
        )
        const input = page.locator('.composer-input textarea')
        await input.fill(turn)
        await input.press('Enter')
        await waitUntil(
          async () => {
            const current = await page!.evaluate(
              () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
            )
            return current !== before && (terminalFromState(current) !== null || current.includes(':streaming'))
          },
          20_000,
          `回合 ${index + 1} 启动`,
        )
        await waitUntil(
          async () => {
            const current = await page!.evaluate(
              () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
            )
            const terminal = terminalFromState(current)
            if (terminal) {
              finalState = terminal
              return true
            }
            return false
          },
          options.terminalTimeoutMs ?? 60_000,
          `回合 ${index + 1} 终态`,
        )
        if (finalState === 'failed' || finalState === 'stopped') break
      }
    }
  } catch (error) {
    classifyAndRecordFailure(error, currentStage)
  }

  // 先释放 Electron / 本地代理 / Mock 端口，保证取消结算完成；隔离目录保留到独立验收之后。
  const runtimeCleanup = await runtimeScope.dispose()
  if (harness) harnessHadCredentials = harness.credentialsInstalled()

  let gateStats = budgetGate?.stats() ?? null
  if (gateStats) {
    requestCount = gateStats.requestCount
    modelCallsBlocked = gateStats.blockedCount
  }
  const mockRequests = mock?.requests ?? []
  const proxyRequests = proxy?.requests ?? []
  const receivedRequests = gateStats?.receivedCount ?? (mockRequests.length > 0 ? mockRequests.length : 'UNKNOWN')
  const upstreamRequests = gateStats?.upstreamRequestCount ?? (mockRequests.length > 0 ? mockRequests.length : 'UNKNOWN')
  const modelRequestStarted: boolean | 'UNKNOWN' =
    typeof receivedRequests === 'number' ? receivedRequests > 0 : 'UNKNOWN'

  const runtimeDiag = harness ? readRuntimeRetryDiagnostics(harness.home) : null
  const runtimeVerified =
    Boolean(runtimeDiag) &&
    runtimeDiag?.strict === true &&
    runtimeDiag?.ok === true &&
    runtimeDiag?.loaded?.enabled === false &&
    runtimeDiag?.loaded?.maxRetries === 0 &&
    runtimeDiag?.loaded?.providerMaxRetries === 0 &&
    runtimeDiag?.cacheWarmingMode === 'off'
  if (!options.skipPrompts && !environmentError && !runtimeVerified && runtimeRetryPolicy) {
    const detail = runtimeDiag
      ? `运行时实际加载策略与预检不一致：enabled=${String(runtimeDiag.loaded?.enabled)} maxRetries=${String(runtimeDiag.loaded?.maxRetries)} provider.maxRetries=${String(runtimeDiag.loaded?.providerMaxRetries)}${runtimeDiag.refusal ? `（${runtimeDiag.refusal}）` : ''}`
      : '运行时未写入 Pi SettingsManager 实际加载策略诊断（无法确认零重试已生效）'
    notes.push(`运行时零重试校验失败：${detail}`)
    environmentError = `运行时零重试校验失败：${detail}`
    runtimeStatus = 'blocked'
    if (!failureStage) {
      failureStage = 'isolation-init'
      errorCategory = 'isolation-init'
      failureSummary = detail
    }
  }
  if (
    !caughtExecutionError &&
    runtimeStatus !== 'interrupted' &&
    runtimeStatus !== 'budget-exhausted' &&
    runtimeStatus !== 'timeout'
  ) {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
    else runtimeStatus = 'interrupted'
  }

  const session = harness ? readSessionEvents(harness.home, 'default') : { turns: [], interactions: [] }
  const allSessions = harness ? readAllSessions(harness.home) : { turns: [] }
  const turns = session.turns.length > 0 ? session.turns : allSessions.turns
  const primaryTurns = turns.filter((turn) => turn.sessionId === 'default')
  const relevantTurns = primaryTurns.length > 0 ? primaryTurns : turns
  const lastTurn = relevantTurns[relevantTurns.length - 1] ?? null
  const finalText = lastTurn?.text ?? ''
  if (finalState === 'no-turn' && lastTurn) {
    if (lastTurn.status === 'done') finalState = 'done'
    else if (lastTurn.status === 'stopped' || lastTurn.status === 'cancelled') finalState = 'stopped'
    else if (lastTurn.status === 'failed') finalState = 'failed'
  }
  if (!caughtExecutionError && !options.budget?.stopped) {
    if (finalState === 'done') runtimeStatus = 'completed'
    else if (finalState === 'stopped') runtimeStatus = 'cancelled'
    else if (finalState === 'failed') runtimeStatus = 'failed'
  }
  if (options.budget?.stopped && !options.budget.userStopped) {
    if (
      runtimeStatus === 'completed' ||
      runtimeStatus === 'failed' ||
      runtimeStatus === 'interrupted' ||
      runtimeStatus === 'cancelled'
    ) {
      runtimeStatus = 'budget-exhausted'
      if (!failureStage) {
        failureStage = 'model-request'
        errorCategory = 'model-provider'
        failureSummary = options.budget.stopReason ?? '预算耗尽停止'
      }
    }
  }
  if (options.budget?.userStopped && runtimeStatus === 'completed') {
    runtimeStatus = 'cancelled'
    if (!failureStage) {
      failureStage = 'task-cancelled'
      errorCategory = 'cancelled'
      failureSummary = '用户取消任务'
    }
  }
  let homeFiles: Record<string, string> = {}
  try {
    homeFiles = harness ? collectHomeFiles(harness.home) : {}
  } catch (error) {
    notes.push(`隔离 home 证据收集异常：${redactErrorSummary(error)}`)
  }
  let usageRecords: ModelUsageRecord[] = []
  try {
    if (options.budget) {
      const settledRecords = options.budget.recordsForTask(budgetTaskId)
      if (settledRecords.length > 0) {
        usageRecords = settledRecords
      } else {
        usageRecords = buildUsageRecords(
          relevantTurns.map((turn) => ({ id: turn.id, usage: turn.usage, startedAt: turn.startedAt, sessionId: turn.sessionId })),
          taskId,
          options.pricing,
          runId,
        )
        for (const record of usageRecords) options.budget.recordUsage(record)
      }
    } else {
      usageRecords = buildUsageRecords(
        relevantTurns.map((turn) => ({ id: turn.id, usage: turn.usage, startedAt: turn.startedAt, sessionId: turn.sessionId })),
        taskId,
        options.pricing,
        runId,
      )
    }
  } catch (error) {
    notes.push(`用量记录组装异常：${redactErrorSummary(error)}`)
  }
  if (options.budget?.stopped && !options.budget.userStopped && runtimeStatus === 'completed') {
    runtimeStatus = 'budget-exhausted'
    notes.push(`预算在任务结束后触发停止：${options.budget.stopReason ?? ''}`)
  }
  const allSteps = relevantTurns.flatMap((turn) => turn.steps)
  let childDeliveries: ChildDeliveryView[] = []
  try {
    childDeliveries = harness
      ? mapChildDeliveries(task, harness.home, harness.project, task.prompt)
      : []
  } catch (error) {
    notes.push(`子交付证据收集异常：${redactErrorSummary(error)}`)
  }
  const workspaceDir = harness?.project ?? ''
  // 把工具执行结果/耗时合并进逐请求诊断（按工具名顺序匹配；缺失记录保持 UNKNOWN）。
  let mergedDiagnostics: RequestDiagnostic[] = requestDiagnostics.map((item) => ({
    ...item,
    taskId: item.taskId ?? taskId,
    runId: item.runId ?? runId ?? taskId,
    scopedRequestId:
      item.scopedRequestId ?? `${taskId}#${runId ?? taskId}#${item.localRequestId}${item.sequence ? `#${item.sequence}` : ''}`,
  }))
  try {
    mergedDiagnostics = mergeRequestDiagnosticsWithSteps(requestDiagnostics, allSteps).map((item) => ({
      ...item,
      taskId: item.taskId ?? taskId,
      runId: item.runId ?? runId ?? taskId,
      scopedRequestId:
        item.scopedRequestId ?? `${taskId}#${runId ?? taskId}#${item.localRequestId}${item.sequence ? `#${item.sequence}` : ''}`,
    }))
  } catch (error) {
    notes.push(`请求诊断合并异常：${redactErrorSummary(error)}`)
  }
  if (diagnosticsSink && diagnosticsTaskKey) {
    try {
      diagnosticsSink.finalizeTask({
        taskKey: diagnosticsTaskKey,
        taskId,
        runId: runId ?? taskId,
        diagnostics: mergedDiagnostics,
        events: diagnosticEventLog,
      })
    } catch {
      // 诊断汇总写入失败不阻断任务。
    }
  }
  const firstRequestRecord = (proxyRequests.length > 0 ? proxyRequests : mockRequests)[0]
  const firstInputTokens =
    usageRecords.find((record) => record.inputTokens > 0)?.inputTokens ?? null
  const contextComposition = firstRequestRecord
    ? analyzeContextComposition(firstRequestRecord.bodyText, {
        requestIndex: 1,
        providerReportedInputTokens: firstInputTokens,
        source: proxyRequests.length > 0 ? 'recording-proxy-request-body' : 'mock-request-body',
      })
    : undefined
  let toolExecutionEvidence: TaskRunEvidence['toolExecutionEvidence']
  if (allSteps.length > 0) toolExecutionEvidence = 'complete'
  else if (
    mergedDiagnostics.some((item) => (item.toolCallNames?.length ?? 0) > 0) ||
    runtimeStatus === 'budget-exhausted' ||
    runtimeStatus === 'blocked' ||
    runtimeStatus === 'interrupted' ||
    mergedDiagnostics.some((item) => item.outcome === 'rejected-before-upstream')
  ) {
    toolExecutionEvidence = 'incomplete'
  } else {
    toolExecutionEvidence = 'missing'
  }
  const budgetSnapshot = options.budget?.snapshot()
  let lastAssistant: TaskRunEvidence['lastAssistant']
  try {
    lastAssistant = deriveLastAssistantEvidence({
      diagnostics: mergedDiagnostics,
      finalText,
      runtimeStatus,
      userStopped: finalState === 'stopped',
    })
  } catch (error) {
    // 运行后处理异常属于评测运行时问题（基础设施），不得吞掉已完成请求证据或误归模型失败。
    const summary = redactErrorSummary(error)
    notes.push(`运行后处理异常（保留已完成证据）：${summary}`)
    environmentError = environmentError ?? `运行后处理异常：${summary}`
    runtimeStatus = runtimeStatus === 'completed' ? 'blocked' : runtimeStatus
    if (!failureStage) {
      failureStage = 'evaluation'
      errorCategory = 'evaluator'
      failureSummary = summary
    }
  }
  const evidence: TaskRunEvidence = {
    taskId,
    mode: options.mode as EvalMode,
    runtimeStatus,
    finalText,
    ...(finalText.trim().length > 0 && lastTurn ? { finalMessagePersisted: true } : {}),
    ...(lastTurn?.deliverables ? { deliverables: lastTurn.deliverables } : {}),
    ...(lastAssistant ? { lastAssistant } : {}),
    toolCalls: allSteps.map((step) => ({
      name: step.name,
      ...(step.status ? { status: step.status } : {}),
      ...(step.input !== undefined ? { input: step.input } : {}),
      ...(step.output !== undefined ? { output: step.output } : {}),
      ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      ...(step.status === 'error' ? { error: true } : {}),
      ...(step.execution ? { execution: step.execution } : {}),
      ...(step.verification ? { verification: step.verification } : {}),
    })),
    requestBodies: (mockRequests.length > 0 ? mockRequests : proxyRequests).map((item) => item.bodyText),
    usage: usageRecords,
    childDeliveries,
    memoryItems: parseMemoryItems(homeFiles),
    homeFiles,
    ...(runtimeStatus === 'budget-exhausted' || options.budget?.stopped ? { budgetStopped: true } : {}),
    ...(finalState === 'stopped' ? { userStopped: true } : {}),
    ...(environmentError ? { environmentError } : {}),
    ...(failureStage ? { failureStage } : {}),
    ...(errorCategory ? { errorCategory } : {}),
    ...(mergedDiagnostics.length > 0 ? { requestDiagnostics: mergedDiagnostics } : {}),
    ...(contextComposition ? { contextComposition } : {}),
    toolExecutionEvidence,
    ...(budgetSnapshot?.stopCode ? { budgetStopCode: budgetSnapshot.stopCode } : {}),
    ...(budgetSnapshot?.stopReason ? { budgetStopReason: budgetSnapshot.stopReason } : {}),
    modelRequestStarted,
    startedAt,
    finishedAt: Date.now(),
    notes,
  }

  let evaluation: TaskEvaluation | null = null
  if (!options.skipEvaluation) {
    try {
      const evaluator = options.evaluateImpl ?? evaluateTask
      evaluation = await evaluator(task, {
        workspaceDir,
        evidence,
        mode: options.mode,
        ...(options.skipCommands ? { skipCommands: true } : {}),
        bunExecutable: resolveEvalBunExecutable(),
        tempDirHooks: {
          onCreated: (path) => {
            try {
              registry.track(path, { kind: 'evaluation-temp-dir' })
            } catch (error) {
              notes.push(`验收临时目录登记失败：${error instanceof Error ? error.message : String(error)}`)
            }
          },
          onRemoved: (path) => {
            try {
              registry.untrack(path)
            } catch {
              // 残留登记会在运行结束时检查/保留。
            }
          },
        },
      })
    } catch (error) {
      caughtExecutionError = true
      originalFailure = error
      const classification = classifyExecutionError(error, 'evaluation')
      failureStage = 'evaluation'
      errorCategory = 'evaluator'
      failureSummary = classification.summary
      environmentError = `独立验收器异常：${classification.summary}`
      runtimeStatus = runtimeStatus === 'completed' ? 'blocked' : runtimeStatus
      notes.push(`验收器异常：${classification.summary}`)
      try {
        evaluation = await evaluateTask(task, {
          workspaceDir,
          initialFiles: task.initialFiles,
          mode: options.mode,
          skipCommands: true,
          evidence: {
            ...evidence,
            runtimeStatus: 'not-run',
            environmentError,
            failureStage: 'evaluation',
            errorCategory: 'evaluator',
            modelRequestStarted,
          },
        })
        if (evaluation && failureStage === 'evaluation') {
          evaluation = {
            ...evaluation,
            failureStage: 'evaluation',
            errorCategory: 'evaluator',
            failureClassification:
              evaluation.failureClassification ?? 'eval-infrastructure-failure',
            countsAsValidCapabilitySample: false,
          }
        }
      } catch (fallbackError) {
        notes.push(`验收回退失败：${redactErrorSummary(fallbackError)}`)
        evaluation = null
      }
    }
  }

  // Round 23.9：在清理隔离项目之前捕获最小脱敏变更证据，并持久化验收结果。
  let changeEvidence: ReturnType<typeof captureWorkspaceChangeEvidence> | undefined
  try {
    if (workspaceDir) changeEvidence = captureWorkspaceChangeEvidence(workspaceDir, task.initialFiles)
  } catch (error) {
    notes.push(`变更证据捕获异常：${redactErrorSummary(error)}`)
  }
  let preCleanupArtifactPath: string | undefined
  if (options.evidenceDir) {
    const persisted = persistTaskArtifact({
      dir: options.evidenceDir,
      taskId,
      ...(options.batchId ? { batchId: options.batchId } : {}),
      evaluation,
      metadata: {
        taskId,
        mode: options.mode,
        requestCount,
        modelCallsBlocked,
        finalState,
        durationMs: Date.now() - startedAt,
        notes,
        ...(failureStage ? { failure: { stage: failureStage, category: errorCategory ?? 'unknown', summary: failureSummary ?? environmentError ?? '未知错误' } } : {}),
      },
      evidenceSummary: {
        ...sanitizeEvidenceForPersistence(evidence, [harness?.home ?? '', harness?.project ?? '']),
        status: evaluation?.status ?? null,
        score: evaluation?.score ?? null,
        completed: evaluation?.completed ?? false,
      },
      ...(changeEvidence ? { changeEvidence } : {}),
      persistedAt: Date.now(),
      extra: { persistencePoint: 'before-cleanup', evaluationPresent: evaluation !== null },
    })
    if (persisted.ok) preCleanupArtifactPath = persisted.path
    else notes.push(`清理前证据持久化失败：${persisted.error ?? 'unknown'}`)
  }

  const harnessOwnedPaths = harness ? [harness.home, harness.project] : []
  const harnessCleanup = await outerScope.dispose()
  registry.finish()
  const cleanupReport = mergeCleanupReports(`round22-task:${taskId}`, [
    runtimeCleanup,
    harnessCleanup,
    ...extraCleanupReports,
  ])
  if (!cleanupReport.ok) {
    for (const failure of cleanupReport.failures) {
      notes.push(`清理失败：${failure}`)
      console.error(`[round22] 任务 ${taskId} 清理失败：${failure}`)
    }
  }
  const registryEntries = registry.list()
  const residualCandidates = [
    ...new Set([...harnessOwnedPaths, ...extraResidualPaths, ...registryEntries.map((entry) => entry.path)]),
  ]
  const residualResources = residualCandidates.filter((path) => existsSync(path))
  const credentialEntryResidual =
    (harness && harnessHadCredentials && residualResources.includes(harness.home)) ||
    registryEntries.some(
      (entry) => entry.containsCredentials && residualResources.includes(entry.path),
    )
  const residualContainsCredentials: boolean | 'UNKNOWN' =
    residualResources.length === 0 ? false : credentialEntryResidual ? true : 'UNKNOWN'

  const metadata = {
    taskId,
    mode: options.mode,
    projectId,
    home: harness?.home ?? '',
    projectDir: harness?.project ?? '',
    requestCount,
    modelCallsBlocked,
    finalState,
    durationMs: Date.now() - startedAt,
    notes,
    ...(activeChannelId ? { channelId: activeChannelId } : {}),
    ...(activeModelId ? { modelId: activeModelId } : {}),
    ...(failureStage
      ? {
          failure: {
            stage: failureStage,
            category: errorCategory ?? 'unknown',
            summary: failureSummary ?? environmentError ?? '未知错误',
            modelRequestStarted,
            upstreamRequests,
            realModelRequests: options.mode === 'real-provider' ? receivedRequests : 0,
            ...(options.budget?.stopCode ? { stopCode: options.budget.stopCode } : {}),
            ...(options.budget?.stopReason ? { stopReason: options.budget.stopReason } : {}),
            unknownBillingCount: options.budget?.snapshot().usage.unknownBillingRecordIds.length ?? 0,
          },
        }
      : {}),
    lifecycle: {
      cleanup: cleanupReport,
      residualResources,
      residualContainsCredentials,
    },
    requestStats: {
      runtimeRetryPolicy: runtimeRetryPolicy
        ? {
            enabled: runtimeRetryPolicy.enabled,
            maxRetries: runtimeRetryPolicy.maxRetries,
            providerMaxRetries: runtimeRetryPolicy.providerMaxRetries ?? null,
            verified: runtimeVerified,
          }
        : null,
      runtimeLoaded: runtimeDiag?.loaded ?? null,
      runtimeVerified,
      autoRetryEvents: {
        start: runtimeDiag?.autoRetryStartEvents ?? 0,
        end: runtimeDiag?.autoRetryEndEvents ?? 0,
      },
      actualRetries: gateStats?.retryRequestCount ?? 0,
      retryBlocked: gateStats?.retryBlockedCount ?? 0,
      receivedRequests: gateStats?.receivedCount ?? 0,
      upstreamRequests: gateStats?.upstreamRequestCount ?? 0,
      budgetRejections: gateStats?.blockedCount ?? 0,
      requestKinds: gateStats?.byRequestKind ?? {},
      retryKinds: gateStats?.byRetryKind ?? {},
      unknownRequests: gateStats?.unknownRequestCount ?? 0,
    },
  }

  if (options.evidenceDir) {
    const persisted = persistTaskArtifact({
      dir: options.evidenceDir,
      taskId,
      ...(options.batchId ? { batchId: options.batchId } : {}),
      evaluation,
      metadata: {
        ...metadata,
        ...(preCleanupArtifactPath ? { preCleanupEvidencePath: preCleanupArtifactPath.split('/').pop() } : {}),
      },
      evidenceSummary: {
        ...sanitizeEvidenceForPersistence(evidence, [harness?.home ?? '', harness?.project ?? '', harness?.home ?? '', harness?.project ?? '']),
        status: evaluation?.status ?? null,
        score: evaluation?.score ?? null,
        completed: evaluation?.completed ?? false,
      },
      ...(changeEvidence ? { changeEvidence } : {}),
      persistedAt: Date.now(),
      extra: { persistencePoint: 'after-cleanup', evaluationPresent: evaluation !== null },
    })
    if (!persisted.ok) notes.push(`清理后证据持久化失败：${persisted.error ?? 'unknown'}`)
  }

  return { evaluation, evidence, metadata }
}

export interface BatchOptions {
  mode: LiveMode
  tasks: TaskDef[]
  repeats: number
  pricing: PriceTable
  budget: BudgetController
  model?: string
  target?: EvalTarget
  credentialsSourceHome?: string
  syntheticCredentials?: boolean
  electronLauncher?: HarnessOptions['electronLauncher']
  evaluateImpl?: typeof evaluateTask
  responderFactory?: TaskExecutionOptions['responderFactory']
  logger?: (line: string) => void
  diagnosticsDir?: string
  /** 可选的批次标识（不提供时每次 runTaskBatch 自动生成，保证不混用批次）。 */
  diagnosticsBatchId?: string
  /** 清理前持久化证据与执行台账目录（缺省与 diagnosticsDir 相同）。 */
  evidenceDir?: string
  /** 显式复用执行台账（测试/续跑）；缺省位于 evidenceDir/execution-ledger.json。 */
  ledger?: TaskExecutionLedger
}

export async function runTaskBatch(options: BatchOptions): Promise<TaskExecutionResult[]> {
  if ((options.mode === 'real-provider' || options.mode === 'offline-launch-check') && !options.target) {
    throw new Error(`${options.mode === 'real-provider' ? '真实模式' : '离线启动验证'}批任务缺少统一的渠道/模型解析结果，拒绝执行`)
  }
  const results: TaskExecutionResult[] = []
  const evidenceDir = options.evidenceDir ?? options.diagnosticsDir
  const batchId = options.diagnosticsBatchId ?? `batch-${Date.now()}`
  const ledger =
    options.ledger ??
    (evidenceDir ? new TaskExecutionLedger(join(evidenceDir, 'execution-ledger.json')) : undefined)
  const diagnosticsSink = options.diagnosticsDir
    ? createDiagnosticsBatch(options.diagnosticsDir, {
        ...(options.diagnosticsBatchId ? { batchId: options.diagnosticsBatchId } : {}),
      })
    : undefined
  try {
  for (let repeat = 0; repeat < options.repeats; repeat += 1) {
    for (const task of options.tasks) {
      const runKey = options.repeats > 1 ? `${task.id}#r${repeat + 1}` : task.id
      const runId = options.repeats > 1 ? `r${repeat + 1}` : undefined
      const ledgerCheck = ledger?.shouldSkip(runKey)
      if (ledgerCheck?.skip) {
        const artifact = evidenceDir ? readTaskArtifact(evidenceDir, task.id) : null
        const priorEvaluation =
          artifact && typeof artifact === 'object' && artifact.evaluation
            ? (artifact.evaluation as TaskEvaluation)
            : null
        const reason = ledgerCheck.reason ?? '任务已执行，禁止恢复时重复发起付费调用'
        options.logger?.(`[round22] 跳过已执行任务 ${task.id}：${reason}`)
        results.push({
          evaluation: priorEvaluation,
          evidence: {
            taskId: task.id,
            mode: options.mode as EvalMode,
            runtimeStatus: 'not-run',
            finalText: '',
            toolCalls: [],
            requestBodies: [],
            usage: [],
            childDeliveries: [],
            notes: [reason],
          },
          metadata: {
            taskId: task.id,
            mode: options.mode,
            projectId: projectIdFor(task),
            home: '',
            projectDir: '',
            requestCount:
              typeof ledgerCheck.entry?.modelRequests === 'number' ? ledgerCheck.entry.modelRequests : 0,
            modelCallsBlocked: 0,
            finalState: 'skipped-already-executed',
            durationMs: 0,
            notes: [reason],
          },
        })
        continue
      }
      const slot = options.budget.acquireTaskSlot(runKey)
      if (!slot.allowed) {
        const reason = slot.reason ?? slot.code ?? '预算限制'
        const evidence: TaskRunEvidence = {
          taskId: task.id,
          mode: options.mode as EvalMode,
          runtimeStatus: 'not-run',
          finalText: '',
          toolCalls: [],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          notes: [reason],
        }
        const evaluation = await evaluateTask(task, {
          workspaceDir: '',
          initialFiles: task.initialFiles,
          evidence,
          mode: options.mode,
          skipCommands: true,
        })
        options.logger?.(`[round22] 跳过 ${task.id}：${reason}`)
        results.push({
          evaluation,
          evidence,
          metadata: {
            taskId: task.id,
            mode: options.mode,
            projectId: projectIdFor(task),
            home: '',
            projectDir: '',
            requestCount: 0,
            modelCallsBlocked: 0,
            finalState: 'skipped',
            durationMs: 0,
            notes: [reason],
          },
        })
        continue
      }
      ledger?.markStarted(runKey, { taskId: task.id, batchId, notes: ['任务开始执行；恢复时禁止重复发起付费调用'] })
      try {
        // 探针型上下文任务（E4/E5）不启动 Electron，直接在独立临时项目运行产品夹具探针。
        if (task.contextSpec?.probe) {
          const probeRegistry = new EvalRunRegistry({ runId: `probe-${task.id}-${Date.now()}` })
          const root = mkdtempSync(join(tmpdir(), `nioma-r22-probe-${task.id.toLowerCase()}-`))
          let probeCleanupError: string | undefined
          let evidence!: TaskRunEvidence
          let evaluation!: TaskEvaluation
          try {
            probeRegistry.track(root, { kind: 'probe-temp-dir' })
            const workspaceDir = join(root, 'workspace')
            mkdirSync(workspaceDir, { recursive: true })
            for (const [rel, content] of Object.entries(task.initialFiles)) {
              const target = join(workspaceDir, rel)
              mkdirSync(join(target, '..'), { recursive: true })
              writeFileSync(target, content, 'utf8')
            }
            evidence = {
              taskId: task.id,
              mode: options.mode as EvalMode,
              runtimeStatus: 'completed',
              finalText: '',
              toolCalls: [],
              requestBodies: [],
              usage: [],
              childDeliveries: [],
            }
            evaluation = await evaluateTask(task, {
              workspaceDir,
              evidence,
              mode: options.mode,
              bunExecutable: resolveEvalBunExecutable(),
              tempDirHooks: {
                onCreated: (path) => probeRegistry.track(path, { kind: 'evaluation-temp-dir' }),
                onRemoved: (path) => probeRegistry.untrack(path),
              },
            })
          } finally {
            try {
              rmSync(root, { recursive: true, force: true })
              probeRegistry.untrack(root)
            } catch (error) {
              probeCleanupError = error instanceof Error ? error.message : String(error)
              console.error(`[round22] 探针临时目录清理失败：${probeCleanupError}`)
            }
            probeRegistry.finish()
          }
          if (probeCleanupError) {
            throw new Error(`探针临时目录清理失败：${probeCleanupError}`)
          }
          options.logger?.(`[round22] ${task.id}（确定性探针）→ ${evaluation.status} / ${evaluation.score}`)
          results.push({
            evaluation,
            evidence,
            metadata: {
              taskId: task.id,
              mode: options.mode,
              projectId: projectIdFor(task),
              home: '',
              projectDir: '',
              requestCount: 0,
              modelCallsBlocked: 0,
              finalState: 'done',
              durationMs: 0,
              notes: ['确定性产品夹具探针，不调用模型'],
            },
          })
          continue
        }
        options.logger?.(`[round22] 运行 ${task.id}（${task.title}）…`)
        const result = await executeTask(task, {
          mode: options.mode,
          pricing: options.pricing,
          budget: options.budget,
          budgetTaskId: runKey,
          ...(runId ? { runId } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(options.target ? { target: options.target } : {}),
          ...(options.credentialsSourceHome ? { credentialsSourceHome: options.credentialsSourceHome } : {}),
          ...(options.syntheticCredentials ? { syntheticCredentials: true } : {}),
          ...(options.electronLauncher ? { electronLauncher: options.electronLauncher } : {}),
          ...(options.evaluateImpl ? { evaluateImpl: options.evaluateImpl } : {}),
          ...(options.responderFactory ? { responderFactory: options.responderFactory } : {}),
          ...(options.diagnosticsDir ? { diagnosticsDir: options.diagnosticsDir } : {}),
          ...(diagnosticsSink ? { diagnosticsBatch: diagnosticsSink } : {}),
          ...(evidenceDir ? { evidenceDir } : {}),
          batchId,
        })
        options.logger?.(
          `[round22] ${task.id} → ${result.evaluation?.status ?? 'no-eval'} / 得分 ${result.evaluation?.score ?? '-'} / 请求 ${result.metadata.requestCount}`,
        )
        ledger?.update(runKey, {
          taskId: task.id,
          status: result.metadata.failure ? 'failed-after-model' : 'completed',
          modelRequests: result.metadata.requestCount,
          paidProviderAccessed:
            options.mode === 'real-provider' ? result.metadata.requestCount > 0 : false,
          ...(result.metadata.failure
            ? {
                failure: {
                  stage: result.metadata.failure.stage,
                  category: result.metadata.failure.category,
                  summary: result.metadata.failure.summary,
                },
              }
            : {}),
        })
        results.push(result)
      } catch (error) {
        // 单题异常隔离：保留已完成任务的证据，不让整批中断。
        const summary = redactErrorSummary(error)
        options.logger?.(`[round22] 任务 ${task.id} 异常隔离：${summary}`)
        const failedEvidence: TaskRunEvidence = {
          taskId: task.id,
          mode: options.mode as EvalMode,
          runtimeStatus: 'blocked',
          finalText: '',
          toolCalls: [],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          notes: [`任务执行异常隔离：${summary}`],
        }
        if (evidenceDir) {
          ledger?.update(runKey, {
            taskId: task.id,
            status: 'failed-after-model',
            modelRequests: 'UNKNOWN',
            paidProviderAccessed: options.mode === 'real-provider' ? 'UNKNOWN' : false,
            failure: { stage: 'evaluation', category: 'evaluator', summary },
          })
          persistTaskArtifact({
            dir: evidenceDir,
            taskId: task.id,
            batchId,
            evaluation: null,
            metadata: {
              taskId: task.id,
              mode: options.mode,
              requestCount: 0,
              finalState: 'failed',
              failure: { stage: 'evaluation', category: 'evaluator', summary },
            },
            evidenceSummary: sanitizeEvidenceForPersistence(failedEvidence),
            persistedAt: Date.now(),
            extra: { persistencePoint: 'batch-error-isolation', evaluationPresent: false },
          })
        }
        results.push({
          evaluation: null,
          evidence: failedEvidence,
          metadata: {
            taskId: task.id,
            mode: options.mode,
            projectId: projectIdFor(task),
            home: '',
            projectDir: '',
            requestCount: 0,
            modelCallsBlocked: 0,
            finalState: 'failed',
            durationMs: 0,
            notes: [`单题异常隔离：${summary}`],
            failure: {
              stage: 'evaluation',
              category: 'evaluator',
              summary,
              modelRequestStarted: options.mode === 'real-provider' ? 'UNKNOWN' : false,
              upstreamRequests: 'UNKNOWN',
              realModelRequests: options.mode === 'real-provider' ? 'UNKNOWN' : 0,
            },
          },
        })
      } finally {
        options.budget.releaseTaskSlot(runKey)
      }
    }
  }
  } finally {
    diagnosticsSink?.finish()
  }
  diagnosticsSink?.finish()
  return results
}

export type { ContextEvidenceView }
