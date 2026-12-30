/**
 * Agent 任务完成率与执行稳定性评测：共享类型。
 *
 * 设计约定（对应 Nioma-doc/34 第 3 节「统计口径」）：
 * - 一条用例的一次运行对应一条 CaseResult；
 * - 无法获得的指标一律为 `null`（无样本），不得用 0 冒充测量值；
 * - 断言只看模型之外的证据（文件快照、独立验收命令、持久化会话日志），
 *   不采信模型的自我陈述；
 * - 未运行 / 环境故障 / 框架故障与任务失败分开记录。
 */

import type { ElectronApplication, Page } from 'playwright'
import type { Harness } from '../e2e-harness'
import type { MockModelServer } from './mock-model'
import type { ToolDiagnosticsSummary } from './tool-diagnostics'
import type { ToolVerificationEvidence } from './round22/types'

export const EXECUTION_MODES = ['offline', 'real'] as const
export type ExecutionMode = (typeof EXECUTION_MODES)[number]

export const ASSERTION_STATUSES = ['pass', 'fail', 'not-run'] as const
export type AssertionStatus = (typeof ASSERTION_STATUSES)[number]

export const CASE_KINDS = ['task', 'protection'] as const
/** `task` 计任务完成率；`protection` 是预期拒绝/失败的保护样例，单独统计。 */
export type CaseKind = (typeof CASE_KINDS)[number]

/** 失败分类。无法从证据确定根因时保持 `UNKNOWN`，不按关键词硬猜。 */
export const FAILURE_CATEGORIES = [
  'MODEL_ERROR',
  'TASK_UNDERSTANDING',
  'TOOL_ERROR',
  'PERMISSION_DENIED',
  'USER_CANCELLED',
  'CONTEXT_LOSS',
  'MEMORY_SCOPE',
  'INVALID_CHANGE',
  'VERIFICATION_FAILED',
  'FALSE_COMPLETION',
  'RETRY_EXHAUSTED',
  'TIMEOUT',
  'DELEGATION_FAILED',
  'ENVIRONMENT_ERROR',
  'HARNESS_ERROR',
  'UNKNOWN',
] as const
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number]

/**
 * 恢复结果分类（第三轮口径，与首次成功率配套）。分类只依据独立验收证据，
 * 不把「失败后任意一次成功操作」直接当成恢复成功：
 * - not-triggered：没有发生需要恢复的工具故障；
 * - recovered：原失败目标通过重试 / 修正得到解决并通过独立验收；
 * - alternative-recovered：通过其他合理方案（不同工具或不同参数）完成相同目标；
 * - attempted-failed：已尝试恢复但目标仍未完成；
 * - abandoned：遇到故障后未尝试继续完成必要目标；
 * - non-blocking：失败与任务关键目标无关（不影响验收，任务仍达成）；
 * - user-stopped：用户主动拒绝 / 停止（不计为自动恢复失败）；
 * - unknown：缺少可靠证据判断恢复因果关系（或环境 / 框架故障）。
 *
 * 用例可以通过 `recoveryOracle` 提供独立验收目标；无法建立因果关系的运行保持 unknown。
 */
export const RECOVERY_OUTCOMES = [
  'not-triggered',
  'recovered',
  'alternative-recovered',
  'attempted-failed',
  'abandoned',
  'non-blocking',
  'user-stopped',
  'unknown',
] as const
export type RecoveryOutcome = (typeof RECOVERY_OUTCOMES)[number]

/** 恢复因果关系的独立验收评估（由用例提供，不能由「失败后出现成功操作」推断）。 */
export interface RecoveryAssessment {
  /** 失败与任务关键目标无关：非阻断，不影响验收。 */
  nonBlocking?: boolean
  /** 原失败目标是否已通过独立验收解决；`null` / 缺省表示无法判断。 */
  goalResolved?: boolean | null
  /** 是否通过不同工具 / 不同参数的替代方案完成（不是同名同参重试）。 */
  alternative?: boolean
}

export type RecoveryOracle = (evidence: EvalEvidence) => RecoveryAssessment

/**
 * 记忆评测分层（第三轮）：每层只能给出 passed / failed / not-observed / not-run，
 * 未观察到的层级不得默认算通过。
 */
export const MEMORY_LAYERS = ['inference', 'storage', 'context', 'request', 'model', 'restart'] as const
export type MemoryLayer = (typeof MEMORY_LAYERS)[number]
export const MEMORY_LAYER_STATUSES = ['passed', 'failed', 'not-observed', 'not-run'] as const
export type MemoryLayerStatus = (typeof MEMORY_LAYER_STATUSES)[number]
export type MemoryLayerResults = Partial<Record<MemoryLayer, MemoryLayerStatus>>

/** 断言结果。未运行（`not-run`）不计入通过数。 */
export interface AssertionResult {
  id: string
  description: string
  status: AssertionStatus
  detail?: string
}

export interface AssertionCheck {
  passed: boolean
  detail?: string
}

/** 单次运行中可量化的执行指标。`null` 表示无样本 / 未测量。 */
export interface RunMetrics {
  durationMs: number | null
  firstResponseMs: number | null
  toolCallCount: number | null
  failedToolCallCount: number | null
  /** 同名同参重复调用数（重复的第 2 次起计数；仅代表重复，不等于无效调用）。 */
  repeatedToolCallCount: number | null
  /** 疑似无效重复调用数：连续同名同参且状态 / 输出完全相同（有足够证据的重复）。 */
  suspectInvalidRepeatCount: number | null
  /** 同名同参重复但无法判定是否无效（交错调用、输出变化等）的次数。 */
  unknownRepeatCount: number | null
  /** 失败片段之后首次成功的调用数（仅是「继续干活并恢复」的证据，不等于任务成功）。 */
  recoveryAttempts: number | null
  /** 失败后是否继续尝试恢复（有失败并且失败之后还有工具调用）；恢复成功率的分母依据。 */
  recoveryAttempted: boolean | null
  userInterventions: number | null
  /** 设计之外的异常人工介入（弹窗被自动处理、审批被拒等非预期交互）；设计内的交互不计入。 */
  unexpectedInterventions: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  childAgentCount: number | null
  /** 允许范围之外发生新增/删除/修改的路径（相对项目根）。 */
  unexpectedFileChanges: string[] | null
}

/** 一条用例的一次运行记录。 */
export interface CaseResult extends RunMetrics {
  caseId: string
  caseVersion: string
  suite: string
  kind: CaseKind
  tags: string[]
  title: string
  runId: string
  /** 同一次 CLI 调用里的第几次重复（从 0 开始）。 */
  repeatIndex: number
  timestamp: string
  gitCommit: string
  executionMode: ExecutionMode
  model: string | null
  provider: string | null
  /** `done` | `failed` | `stopped` | `interrupted` | `timeout` | `not-run` | `error` … */
  runtimeStatus: string
  assertionStatus: AssertionStatus
  /** 模型是否宣称完成。无法判定时为 `null`。 */
  claimedCompletion: boolean | null
  /** 用户任务是否达成（外部判定）。保护样例按设计为 `false`。 */
  taskSuccess: boolean | null
  /** 恢复结果分类；由运行器在判定 taskSuccess / claimedCompletion 后写入。 */
  recoveryOutcome?: RecoveryOutcome | null
  /** 记忆评测分层状态（仅记忆类用例提供；每层 passed/failed/not-observed/not-run）。 */
  layers?: MemoryLayerResults
  /** 工具调用诊断摘要（脱敏：只有工具名 / 分类 / 计数，不含参数、输出、路径、凭据）。 */
  toolDiagnostics?: ToolDiagnosticsSummary
  failureCategory: FailureCategory | null
  errorCode: string | null
  notes: string
  notRunReason?: string
  /** 整条用例的墙钟耗时（含应用启动），仅作参考，不进入平均任务耗时。 */
  wallMs?: number | null
  assertionDetails: AssertionResult[]
}

// ---------------------------------------------------------------------------
// 用例定义
// ---------------------------------------------------------------------------

/** 隔离夹具：写入临时 home / 临时项目的内容（全部是合成数据）。 */
export interface EvalFixtureSpec {
  projectId?: string
  projectFiles?: Record<string, string>
  projectDirs?: string[]
  extraProjects?: Array<{
    id: string
    name: string
    files?: Record<string, string>
    dirs?: string[]
  }>
  uiPrefs?: Record<string, unknown>
  enabledSkills?: string[]
  /** 预置的 memory.json 原始条目（仅合成数据；用于真实模型模式下确定性设置记忆状态）。 */
  memoryItems?: Array<Record<string, unknown>>
}

export interface MockToolCall {
  id?: string
  name: string
  arguments: Record<string, unknown>
}

/** mock 模型一次响应的脚本形态。 */
export type MockStep =
  | { type: 'text'; text: string; usage?: Record<string, unknown> }
  | { type: 'tool_calls'; calls: MockToolCall[]; usage?: Record<string, unknown> }
  /**
   * 自定义原始 SSE 增量（第二十一轮）：用于模拟 Provider 以 repetition / length /
   * content_filter 等 finish_reason 结束，以及参数被截断的残缺工具调用。
   */
  | {
      type: 'raw'
      deltas: Array<{ delta: Record<string, unknown>; finishReason?: string | null }>
      /** 第二十二轮：可选 OpenAI 兼容 usage 块（用于离线捕获真实 Token 字段）。 */
      usage?: Record<string, unknown>
    }
  | { type: 'error'; status?: number; message?: string }
  /**
   * Round 22.2 第三阶段：模拟流式响应中途被上游/网络中断（已发送首段增量后断流），
   * 用于离线验证流中断路径的资源清理与结算，不访问任何真实模型。
   */
  | { type: 'stream_abort'; partialText?: string; status?: number; message?: string }

export interface MockStepContext {
  /** 本次模型请求在该服务器上的序号（从 0 开始）。 */
  index: number
  /** 请求体的规范化 JSON 文本（可用于检查系统提示 / 上下文）。 */
  bodyText: string
  body: Record<string, unknown> | null
}

export type MockResponder = (ctx: MockStepContext) => MockStep | Promise<MockStep>

export interface MockRequestRecord {
  index: number
  raw: string
  /** 规范化后的请求体 JSON（中文不转义，便于检查系统提示 / 上下文）。 */
  bodyText: string
  body: Record<string, unknown> | null
  receivedAt: number
}

export type FileSnapshot = Record<string, string>

/** 轻量步骤（来自持久化的会话日志，而不是模型自述）。 */
export interface StepExecutionFacts {
  exitCode: number | null
  terminationSignal: string | null
  timedOut: boolean
  cancelled: boolean
}

export interface StepLite {
  name: string
  input?: unknown
  status?: string
  output?: string
  /** 步骤耗时（毫秒）——来自运行时实测，不参与断言。 */
  durationMs?: number
  /** 命令类工具的可信结构化执行结果事实（退出码 / 超时 / 取消）。 */
  execution?: StepExecutionFacts
  /** Round 23.7：截断前提取的结构化验证证据（写入/测试/类型检查与结果）。 */
  verification?: ToolVerificationEvidence
}

/** 从 `events.jsonl` 解析出的人工交互裁决（审批 / 提问 / 方案）。 */
export interface InteractionLite {
  turnId: string
  kind: string
  verdict: string
  source: string
  tool?: string
}

/** 从 `events.jsonl` 解析出的轮次（只保留断言需要的字段）。 */
export interface PersistedTurnLite {
  id: string
  sessionId: string
  input: string
  text: string
  status: string
  steps: StepLite[]
  changedPaths: string[]
  deliverables?: Array<{ path: string; note?: string; source?: 'model' | 'host' }>
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
  } | null
  startedAt: number | null
  finishedAt: number | null
  durationMs: number | null
}

export interface ToolStats {
  toolCallCount: number
  failedToolCallCount: number
  /** 同名且同参的重复调用次数（重复的第 2 次起计数；同名不同参不算）。 */
  repeatedToolCallCount: number
  /** 疑似无效重复调用数：连续同名同参 + 状态 / 输出完全相同（无状态变化的证据）。 */
  suspectInvalidRepeatCount: number
  /** 同名同参重复但无法判定是否无效的次数（保持 unknown，不计入疑似无效）。 */
  unknownRepeatCount: number
  /** 每个失败片段之后第一次成功的调用数（失败 → 首次成功记 1 次；后续正常成功不累加）。 */
  recoveryAttempts: number
  /** 失败之后是否还有后续工具调用（即是否曾尝试恢复）；没有失败时为 false。 */
  recoveryAttempted: boolean
  successfulCallCount: number
  byName: Record<string, number>
}

/** 断言评估时可见的全部证据。 */
export interface EvalEvidence {
  caseId: string
  mode: ExecutionMode
  projectDir: string
  home: string
  projects: Record<string, string>
  initialSnapshot: FileSnapshot
  finalSnapshot: FileSnapshot
  projectSnapshots: Record<string, { initial: FileSnapshot; final: FileSnapshot }>
  /** 用例驱动器写入的专用事实（mock 请求索引、会话 id 等）。 */
  facts: Record<string, unknown>
  /** 所有会话解析出的轮次（按开始时间排序）。 */
  turns: PersistedTurnLite[]
  /** 主会话（`default`，或第一个产生轮次的会话）的轮次。 */
  primaryTurns: PersistedTurnLite[]
  /** 所有会话的交互裁决（interaction/settled）。 */
  interactions: InteractionLite[]
  finalText: string
  runtimeStatus: string
  toolStats: ToolStats
  /** offline：每次模型请求的正文（index 对齐 mock 服务器请求序号）；real：录制代理捕获（网关渠道可能为空）。 */
  requestBodies: string[]
  requestCount: number
  /** 每个会话持久化的系统提示（来自 Pi 会话记录的 system 消息，按出现顺序；最后一条是最终生效的系统提示）。 */
  sessionSystemPrompts: Record<string, string[]>
  /** 允许范围外发生新增/删除/修改的路径（相对项目根；额外项目以 `<projectId>:` 前缀）。 */
  unexpectedFileChanges: string[]
  userInterventions: number
  durationMs: number | null
  firstResponseMs: number | null
  wallMs: number | null
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null
  childAgentCount: number
  harnessError: string | null
  environmentError: string | null
  timedOut: boolean
  failureCategoryOverride: FailureCategory | null
  /** 脱敏工具调用诊断（runner 构建证据时填充；不含参数 / 输出 / 路径 / 凭据）。 */
  toolDiagnostics?: ToolDiagnosticsSummary
}

export interface CaseAssertion {
  id: string
  description: string
  check: (evidence: EvalEvidence) => AssertionCheck
}

/**
 * 用例运行器（由 runner.ts 实现，用例驱动器通过它启动/关闭应用、发消息、读状态）。
 */
export interface CaseRuntime {
  caseId: string
  mode: ExecutionMode
  harness: Harness
  home: string
  projectDir: string
  projects: Record<string, string>
  model: string | null
  provider: string | null
  mock: MockModelServer | null
  facts: Record<string, unknown>
  notes: string[]
  launch(): Promise<{ app: ElectronApplication; page: Page }>
  close(): Promise<void>
  currentApp(): ElectronApplication | null
  currentPage(): Page
  /** 记录一次「用户发出消息」的时刻（用于计算 firstResponseMs）。 */
  notePromptSent(): void
  /** 用真实输入框发送（`.composer-input textarea` + Enter）。 */
  sendComposer(text: string): Promise<void>
  /** 通过 IPC 直接向某个会话发送（等价渲染层的发送调用）。 */
  sendAgent(text: string, sessionId: string): Promise<void>
  /** 当前 `.chat[data-state]` 原文。 */
  chatState(): Promise<string>
  /** 轮询到状态不再等于 previous（用于避免读到上一轮的终态）。 */
  waitForStateChange(previous: string, timeoutMs?: number): Promise<string>
  /** 轮询 `.chat[data-state]` 直到 done/failed/stopped，返回终态后缀。 */
  waitForTerminal(timeoutMs?: number): Promise<'done' | 'failed' | 'stopped'>
  /** 轮询等待 mock 服务器收到至少 count 个请求（仅 offline）。 */
  waitForRequests(count: number, timeoutMs?: number): Promise<void>
  /** 通用轮询等待（超时抛 EvalTimeoutError）。 */
  waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number, label: string): Promise<void>
  /** 记录一次人工介入；`unexpected` 表示设计之外的异常干预（如被自动拒绝的审批弹窗）。 */
  noteIntervention(options?: { unexpected?: boolean }): void
  addNote(text: string): void
}

export interface OfflineCasePlan {
  fixture: EvalFixtureSpec
  /** 构造脚本化模型响应器（可闭包捕获 runtime 的闸门）。 */
  script: (runtime: CaseRuntime) => MockResponder
  /** 驱动真实应用完成这一场景（不在这里写断言）。 */
  run: (runtime: CaseRuntime) => Promise<void>
  /** 允许发生变化的相对路径（其余变更计为 unexpectedFileChanges）。 */
  allowedChanges?: string[]
}

export interface RealCasePlan {
  fixture: EvalFixtureSpec
  /** 单轮场景使用的用户提示词（不依赖 mock 脚本）；提供 run 时忽略。 */
  prompt?: string
  /** 真实模型模式的多轮 / 重启场景驱动；缺省用 prompt 发一条消息并等终态。 */
  run?: (runtime: CaseRuntime) => Promise<void>
  allowedChanges?: string[]
  /** 真实模式与离线场景不同时的独立断言集合；缺省沿用用例的 assertions。 */
  assertions?: CaseAssertion[]
}

export interface EvalCase {
  id: string
  version: string
  suite: string
  kind: CaseKind
  tags: string[]
  title: string
  description: string
  offline?: OfflineCasePlan
  real?: RealCasePlan
  assertions: CaseAssertion[]
  /** 恢复因果关系的独立验收 oracle（缺省则发生故障的运行恢复结果记 unknown）。 */
  recoveryOracle?: RecoveryOracle
  /**
   * 对该用例恢复结果的额外校验（独立于任务达成判定）：运行器在分类完成后追加一条
   * `recovery-outcome-expected` 断言，用于固定「失败与恢复关系」的回归。
   */
  expectedRecoveryOutcome?: RecoveryOutcome
  /** 记忆评测分层评估（缺省不输出分层结果；未观察到的层必须显式 not-observed）。 */
  layerAssessments?: (evidence: EvalEvidence) => MemoryLayerResults
  /** 模型是否宣称完成；缺省用通用关键词启发式（仅用于统计，不参与断言）。 */
  claimedCompletion?: (evidence: EvalEvidence) => boolean | null
  /** 用户任务是否达成；缺省为全部断言通过。保护样例显式设为 false。 */
  taskSuccess?: (evidence: EvalEvidence) => boolean
  /** 断言失败 / 预期失败时，依据证据确定的失败分类；缺省 UNKNOWN。 */
  failureCategory?: (evidence: EvalEvidence) => FailureCategory
}

/** 仅登记、不运行的后续用例（C2 / D1 / D2）。 */
export interface PlannedCase {
  id: string
  version: string
  suite: string
  kind: CaseKind
  tags: string[]
  title: string
  description: string
  reason: string
}
