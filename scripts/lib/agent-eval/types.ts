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
  repeatedToolCallCount: number | null
  recoveryAttempts: number | null
  userInterventions: number | null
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
}

export interface MockToolCall {
  id?: string
  name: string
  arguments: Record<string, unknown>
}

/** mock 模型一次响应的脚本形态。 */
export type MockStep =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: MockToolCall[] }
  | { type: 'error'; status?: number; message?: string }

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
export interface StepLite {
  name: string
  input?: unknown
  status?: string
  output?: string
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
  /** 在一次失败调用之后出现、且最终成功的工具调用数。 */
  recoveryAttempts: number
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
  /** offline：每次模型请求的正文（index 对齐 mock 服务器请求序号）。 */
  requestBodies: string[]
  requestCount: number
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
  noteIntervention(): void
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
  /** 真实模型模式使用的用户提示词（不依赖 mock 脚本）。 */
  prompt: string
  allowedChanges?: string[]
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
