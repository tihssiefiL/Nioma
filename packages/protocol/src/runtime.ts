import type { AgentChannel, AgentContext, AgentGrant, AgentToolPolicy, ChangedFile } from './agent'
import type { AttachmentInfo, RuntimeAttachment } from './attachment'
import type { InteractionRequest } from './interaction'
import type { McpRunPlan } from './mcp'
import type { PickedElementRef } from './page'
import type { SelectionQuote } from './quote'
import type { SessionMode, SessionScope, SessionToolMode } from './project'
import type { ShellCommandEndStatus, ShellCommandSource } from './shell'
import type { RunErrorInfo } from './run-error'

export const RUNTIME_PROTOCOL_VERSION = 1

export type RuntimeMethod =
  | 'handshake'
  | 'startRun'
  | 'steerRun'
  | 'cancelRun'
  | 'respondTool'
  | 'getState'
  | 'inspectPrompt'
  | 'getExecutionTimeline'
  | 'getTimelineEvent'
  | 'getTimelineRequest'
  | 'getTimelineDiff'
  /** 设置变化后立即更新运行中的采集策略（关闭时停止详细采集）。 */
  | 'setExecutionPolicy'
  /**
   * 运行时进程内的资源计数（后台作业、持久 shell）。
   *
   * 这些状态只活在 utilityProcess 里，主进程看不见；诊断需要数字时必须问它，
   * 而不是在主进程里猜一个 0。
   */
  | 'listJobs'
  | 'cancelJob'
  | 'getResources'
  /** Live context occupancy of a session, restored from its persisted Pi transcript. */
  | 'getContext'
  /** Summarize older turns into one compaction entry (Pi's own `/compact` path). */
  | 'compactContext'
  /**
   * Split this session's transcript at a leaf into a new session's transcript.
   * Lives in the runtime because Pi's SessionManager is not loaded by the main
   * process; the main process only does the surrounding bookkeeping.
   */
  | 'forkSession'
  /**
   * 撤销临时目录授权：主进程在用户撤销或关闭工具时立刻把 grantId 推给运行时，
   * 让正在执行的旧工具调用也无法继续访问（`assertInsideGrant` 会跳过已撤销项）。
   */
  | 'revokeGrants'
  /** 会话删除：释放该会话在运行时内的持久 shell、进程登记表与后台作业。 */
  | 'releaseSession'
  | 'shutdown'

import type { TurnDeliverable } from './deliverable'

export type TurnStatus = 'running' | 'done' | 'stopped' | 'failed'
export type ToolStatus = 'running' | 'ok' | 'error'

export interface ToolCall {
  id: string
  name: string
  input: unknown
}

/**
 * 命令类工具的可信结构化结果事实（第五轮 P1）。
 *
 * 只来自工具自身返回的退出码 / 状态行，**不含命令原文、输出正文、路径或凭据**。
 * 无法可靠确定的字段必须用 null / 不写，不能猜。
 */
export interface ToolExecutionFacts {
  /** 进程退出码；null 表示无可靠退出码（超时 / 被中止 / 信号终止 / 未执行）。 */
  exitCode: number | null
  /** 终止进程的信号名（如 SIGKILL）；无法确定时为 null。 */
  terminationSignal: string | null
  /** 是否因超时结束（true = 超时；false = 未超时；不确定时不写 execution）。 */
  timedOut: boolean
  /** 是否被用户 / 上游取消。 */
  cancelled: boolean
}

export type VerificationCommandCategory =
  | 'file-write'
  | 'test'
  | 'typecheck'
  | 'build'
  | 'lint'
  | 'other'

export interface VerificationSegmentEvidence {
  category: VerificationCommandCategory
  outcome: 'passed' | 'failed' | 'unknown'
  basis: 'tool-exit-code' | 'shell-status-marker' | 'and-chain' | 'test-runner-summary' | 'unknown'
}

/**
 * 工具调用在脱敏/截断前提取的结构化验证证据（不含原始命令、脚本正文、凭据）。
 * 文件写入 / 测试执行 / 类型检查与结果分别记录，供自主验证判定使用。
 */
export interface ToolVerificationEvidence {
  source: 'write' | 'edit' | 'bash' | 'shell_run'
  hasFileWrite: boolean
  fileWriteTargets: string[]
  hasTestExecution: boolean
  hasTypecheck: boolean
  testOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
  typecheckOutcome: 'passed' | 'failed' | 'unknown' | 'not-run'
  overallOutcome: 'passed' | 'failed' | 'unknown'
  verificationAfterLastWrite: boolean
  segments: VerificationSegmentEvidence[]
  truncatedSummary?: boolean
}

/** A single tool invocation shown in the run's step timeline. */
export interface ToolStep {
  id: string
  name: string
  input: unknown
  status: ToolStatus
  output?: string
  durationMs?: number
  /**
   * 该步骤产出的会话生成文件（相对生成目录）。
   * 目前由 `page_screenshot` 提供；渲染层用 `nioma-media://` 直接显示，
   * 避免把 base64 写进对话正文（那会永久占上下文并每轮重发）。
   */
  file?: string
  /** bash / shell_run 等命令类工具的可信执行结果事实（脱敏）。 */
  execution?: ToolExecutionFacts
  /** 脱敏前提取的结构化验证证据（写入/测试/类型检查及结果）。 */
  verification?: ToolVerificationEvidence
}

export interface ContextUsage {
  /** Current context tokens; null immediately after compaction when unknown. */
  tokens: number | null
  contextWindow: number
  /** Percentage of the model context window; null when tokens is unknown. */
  percent: number | null
}

/** Token/cost totals for one Nioma run, plus the latest context snapshot. */
export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  /** Pi 的美元累计差值，保留旧日志兼容性。 */
  cost?: number
  /** 仅流式快照使用。拆分项描述既有输入输出，不额外计入 total。 */
  live?: boolean
  estimated?: boolean
  reasoning?: number
  reasoningEstimated?: boolean
  toolCallEstimate?: number
  toolResultEstimate?: number
  /** 面板展示的本轮费用。多次请求全部有渠道回报才标为 reported。 */
  billing?: {
    source: 'reported' | 'official' | 'catalog'
    currency: 'CNY' | 'USD'
    amount: number
    upperBound?: number
  } | null
  context?: ContextUsage
}

/** 仅供本地开发窗口按轮次读取，不进入 RuntimeEvent 和会话日志。 */
export interface PromptInspection {
  requests: { index: number; at: number; bytes: number }[]
  selected?: number
  json?: string
}

export interface RuntimePayloadMap {
  inspectPrompt: { sessionId: string; runId: string; index?: number }
  getExecutionTimeline: { sessionId: string; runId?: string }
  getTimelineEvent: { sessionId: string; runId: string; eventId: string }
  getTimelineRequest: {
    sessionId: string
    runId: string
    requestId: number
    view?: import('./timeline').TimelineRequestView
  }
  getTimelineDiff: {
    sessionId: string
    runId: string
    fromRequestId: number
    toRequestId: number
  }
  setExecutionPolicy: { policy: import('./timeline').ExecutionCapturePolicy }
  handshake: { protocolVersion: number; clientId: string }
  startRun: {
    interactive?: boolean
    verification?: string[]
    sessionId: string
    input: string
    /** 定时任务回显用户原文，不展示插件展开后的提示词。 */
    scheduledInput?: string
    channel: AgentChannel
    grants: AgentGrant[]
    attachments?: RuntimeAttachment[]
    context?: AgentContext
    /** Chat runs get an empty tool allowlist; agent runs get the granted tools. */
    mode?: SessionMode
    /** 会话范围：general 时运行时只注册可限制权限的工具，不注册任意命令入口。 */
    scope?: SessionScope
    /** 通用会话的工具开关；off 等同于零工具（纯对话）。 */
    tools?: SessionToolMode
    /** MCP servers this run may use; absent or `off` means none. */
    mcp?: McpRunPlan
    /**
     * 本轮的额外角色指令，追加进系统提示；用于专家数字员工等角色化会话。
     *
     * 必须走系统提示而不是拼进用户消息：用户消息里的措辞会盖掉角色约束，
     * 而角色边界（尤其是「不要做什么」）不该被一轮提问改写。
     */
    rolePrompt?: string
    /**
     * 本轮工具策略。只做收窄，不能扩权：与 mode 派生的默认集合取交集。
     */
    toolPolicy?: AgentToolPolicy
    /**
     * 系统提示档位：'child' 时使用子 Agent 精简提示（去除父会话交互/未暴露
     * 工具的说明段，保留安全规则、完成真实性规则、角色、项目规则与记忆）。
     * 缺省保持普通会话提示，不影响主 Agent。
     */
    promptProfile?: 'default' | 'child'
    /**
     * 本轮 bash 命令白名单（规范化文本精确匹配）。缺省不限。
     *
     * 启用时运行时同时拿掉持久 shell 工具：那条路径不经过 bash 的校验，
     * 留着就等于给模型一条绕过白名单的通道。
     */
    commandAllowlist?: string[]
    /**
     * 本轮是否要求先提交执行方案：为 true 时 write/edit 在 propose_plan
     * 获批前不可用。用户选择“本会话不用再问”后由宿主传 false。
     */
    planApproval?: boolean
    /**
     * 本轮执行记录的采集策略（来自主进程设置）。
     *
     * 未开启的详细正文在这里就不会被采集/保留，而不是采集后再隐藏。
     */
    executionRecord?: import('./timeline').ExecutionCapturePolicy
    /**
     * 这一轮是用户点击“继续任务”发起的恢复轮次（第二十一轮）。
     * 只用于记录来源与界面标注，不授予任何新权限，也不改变系统提示档位。
     */
    recovery?: { fromTurnId: string; auto?: boolean }
    /**
     * 面向用户显示的本轮输入（与 `input` 不同时才传：例如“继续任务”时
     * `input` 是给模型的有界恢复上下文，界面/日志只显示这句简短指令）。
     */
    visibleInput?: string
    source?: 'worker'
    /** `source: 'worker'` 时外部控制端自报的名字或缩写；缺省回退「外部」。 */
    sourceLabel?: string
    /**
     * Where this run continues from, when the conversation is on a rewound
     * branch:
     * - a string: continue after that Pi entry;
     * - `null`: start from an empty transcript (`resetLeaf`);
     * - absent: continue at the transcript's current leaf (the normal case).
     */
    piStartLeafId?: string | null
    /**
     * Legacy fallback for turns logged before leaf ids existed: continue before
     * the user message at this 0-based index (Pi keeps one per turn).
     */
    piStartBeforeIndex?: number
  }
  steerRun: { sessionId: string; runId: string; text: string }
  revokeGrants: { sessionId: string; grantIds: string[] }
  releaseSession: { sessionId: string }
  cancelRun: { runId: string }
  respondTool: { runId: string; callId: string; approved: boolean }
  getState: { sessionId?: string }
  listJobs: { sessionIds: string[] }
  cancelJob: { sessionId: string; id: string }
  getResources: Record<string, never>
  /**
   * Reading context occupancy needs the model (context window) but never
   * calls it; compaction does summarize, so it is reported back as an event
   * instead of blocking the request for the length of an LLM call.
   */
  getContext: { sessionId: string; channel: AgentChannel; cwd?: string }
  compactContext: { sessionId: string; channel: AgentChannel; cwd?: string }
  /**
   * `leafId` is the Pi entry the copy ends at (a fork point taken from a logged
   * turn). Omitted means "the transcript's current leaf", i.e. a clone.
   * `beforeIndex` is the legacy fallback for turns logged before leaf ids
   * existed: copy everything before the user message at that 0-based index
   * (one user message per turn). `targetSessionId` decides which session
   * directory receives the new file.
   */
  forkSession: {
    sessionId: string
    targetSessionId: string
    leafId?: string
    beforeIndex?: number
    cwd?: string
  }
  shutdown: Record<string, never>
}

export type RuntimeRequest = {
  [M in RuntimeMethod]: {
    kind: 'request'
    id: string
    method: M
    payload: RuntimePayloadMap[M]
  }
}[RuntimeMethod]

export interface RuntimeResponse {
  kind: 'response'
  id: string
  ok: boolean
  result?: unknown
  error?: {
    code: string
    message: string
    retryable?: boolean
  }
}

/** Every runtime event carries the sessionId it belongs to, so the renderer
 * can route updates to the right conversation pane even while runs are
 * mid-flight and the user is switching sessions/projects. */
export type RuntimeEvent =
  | {
      kind: 'event'
      type: 'run.started'
      source?: 'worker'
      sourceLabel?: string
      scheduledInput?: string
      /** “继续任务”等由宿主生成的可见输入；与模型实际提示词分离。 */
      visibleInput?: string
      /** 本轮是恢复轮次：来源轮次与是否自动恢复。 */
      recovery?: { fromTurnId: string; auto?: boolean }
      runId: string
      sessionId: string
      /** Epoch ms the runtime accepted the turn; basis for the live clock. */
      startedAt: number
      /**
       * 本轮实际使用的模型 id。
       *
       * 会话中途可以换模型，界面要按轮次标注而不是按会话标注；这里从 runtime
       * 实际传入的 channel 回显，避免渲染层另存一份可能已过期的“当前模型”。
       */
      modelId?: string
    }
  | {
      /**
       * 顾问开始给出建议。
       *
       * 建议要在主 run 起跑前进系统提示词，所以咨询发生在 run 之前：这一刻还没有
       * runId，也没有任何流式输出。事件是不带 runId 的，渲染层按会话挂一条「正在
       * 咨询」的状态，否则这一段等待在界面上就是彻底的空白。
       */
      kind: 'event'
      type: 'expert.consulting'
      sessionId: string
      expertName: string
    }
  | {
      kind: 'event'
      type: 'expert.advice'
      runId: string
      sessionId: string
      expertName: string
      advice: string
    }
  | {
      kind: 'event'
      type: 'interaction.requested'
      runId: string
      sessionId: string
      interaction: InteractionRequest
    }
  | {
      kind: 'event'
      type: 'interaction.resolved'
      runId: string
      sessionId: string
      interactionId: string
    }
  | {
      kind: 'event'
      type: 'run.delta'
      runId: string
      sessionId: string
      seq: number
      /** Assistant text and reasoning share one sequence, so the renderer can
       *  order them even though only text is rendered inline today. */
      delta: { type: 'text'; text: string } | { type: 'thinking'; text: string }
    }
  | { kind: 'event'; type: 'run.tool'; runId: string; sessionId: string; step: ToolStep }
  | {
      kind: 'event'
      /**
       * 进行中轮次的改动增量：一次写入/编辑工具调用结束后，刚刚变化的文件
       * （含真实增删行数与 diff）。流式阶段的改动面板靠它显示实际内容，
       * 不必等 `run.finished` 才有一份总账。
       *
       * 只走事件，不进会话日志：轮次结束的权威记录仍在 `turn/end` 的
       * `changes` 里，两边重复落盘只会让日志成倍膨胀。
       */
      type: 'run.change'
      runId: string
      sessionId: string
      changes: ChangedFile[]
    }
  | {
      kind: 'event'
      type: 'run.usage'
      runId: string
      sessionId: string
      usage: Usage
    }
  | {
      kind: 'event'
      /**
       * 宿主生成的恢复事件（运行时进程不发）：渲染层刷新后请求恢复时，主进程
       * 把进行中轮次的累计快照推进同一条轮询队列。走同一队列保证它与前后
       * 增量事件的顺序一致：快照之前的增量已被它覆盖，之后的增量照常追加。
       * 状态机据此重建 live 轮次，而不是追加——重复应用必须幂等。
       */
      type: 'run.snapshot'
      source?: 'worker'
      sourceLabel?: string
      usage?: Usage
      runId: string
      sessionId: string
      /** 本轮用户输入与附件，来自会话日志的 turn/start。 */
      input: string
      attachments: AttachmentInfo[]
      /** 用户点选的页面元素（含批注）；来自 turn/start，刷新后重建用户消息用。 */
      pickedElements?: PickedElementRef[]
      /** 用户从对话中划选的引用原文；来自 turn/start，刷新后重建用户消息用。 */
      quotes?: SelectionQuote[]
      startedAt: number
      /** 本轮实际使用的模型 id；同样取自 turn/start，刷新后气泡仍能标注。 */
      modelId?: string
      /** 截至快照时刻已流式输出的回答与思考全文。 */
      text: string
      thinking?: string
      steps: ToolStep[]
      /** 截止快照时刻已发生的改动（流式阶段的实时列表）；没有则为空。 */
      changes?: ChangedFile[]
      /** 快照时该轮正处于上下文压缩中，composer 需要继续锁定。 */
      compacting?: boolean
    }
  | {
      kind: 'event'
      /**
       * 一条命令开始执行（前台 bash 或持久 shell）。
       *
       * 主进程据此开一条执行记录并分配序号；`commandId` 把随后的输出与结束
       * 事件归到同一条记录上。只用于展示，不进会话日志、不参与模型上下文。
       */
      type: 'shell.command.start'
      runId: string
      sessionId: string
      commandId: string
      command: string
      source: ShellCommandSource
      startedAt: number
    }
  | {
      kind: 'event'
      /** 命令输出增量；`commandId` 缺省表示没有正在执行的命令能归属。 */
      type: 'shell.output'
      runId: string
      sessionId: string
      chunk: string
      commandId?: string
    }
  | {
      kind: 'event'
      /** 一条命令结束：主进程结算记录的状态、退出码、结束时间与工作目录。 */
      type: 'shell.command.end'
      runId: string
      sessionId: string
      commandId: string
      exitCode: number | null
      status: ShellCommandEndStatus
      endedAt: number
      cwd?: string
    }
  | {
      kind: 'event'
      /**
       * 模型请求的自动重试（由 Pi SDK 的 auto_retry_start / auto_retry_end 桥接）。
       * 只用于运行进度诊断，不引入第二套重试，也不自动重放已执行的工具。
       */
      type: 'run.retry'
      runId: string
      sessionId: string
      phase: 'start' | 'end'
      attempt: number
      maxAttempts?: number
      delayMs?: number
      success?: boolean
      errorMessage?: string
      finalError?: string
    }
  | {
      kind: 'event'
      type: 'context.compacting'
      runId: string
      sessionId: string
      /**
       * Pi's trigger: `threshold`/`overflow` are automatic (they happen inside
       * a run, between turns), `manual` is the composer button. The renderer
       * uses it to tell the user a run is paused for summarization.
       */
      reason: 'manual' | 'threshold' | 'overflow'
    }
  | {
      kind: 'event'
      type: 'context.compacted'
      runId: string
      sessionId: string
      ok: boolean
      /** Why compaction failed; only present when ok is false. */
      error?: string
      /** Context tokens before summarization, as counted by Pi. */
      tokensBefore?: number
      /** Pi's estimate of the context size after summarization. */
      tokensAfter?: number
      contextWindow?: number
      /** Usage snapshot taken right after compaction (totals for the summary call). */
      usage?: Usage
      /**
       * Automatic compaction (Pi's threshold/overflow windows) rather than the
       * composer button. Automatic ones happen mid-run, so the UI reports them
       * as "已自动压缩上下文" instead of the manual notice.
       */
      auto?: boolean
      reason?: 'manual' | 'threshold' | 'overflow'
      /** Cancelled (the run was stopped) rather than failed: no error to show. */
      aborted?: boolean
    }
  | {
      kind: 'event'
      type: 'run.finished'
      /** 主进程交回父会话的子任务终态，供提示音与子任务显示保持一致。 */
      childStatus?: 'done' | 'failed' | 'stopped'
      runId: string
      sessionId: string
      status: TurnStatus
      text?: string
      changes?: ChangedFile[]
      steps?: ToolStep[]
      /** 本轮模型声明的交付物；对账由宿主/界面完成。 */
      deliverables?: TurnDeliverable[]
      timings?: import("./usage").ModelTiming[]
      usage?: Usage
      /**
       * Turn timing, measured by the runtime. Optional so events persisted or
       * produced before this field existed still parse, and so a renderer can
       * fall back to `finishedAt - startedAt` when only the stamps are known.
       */
      startedAt?: number
      finishedAt?: number
      durationMs?: number
      /**
       * The turn's reasoning, joined across tool-call segments. Present only
       * when the model actually produced visible thinking; `thinkingRedacted`
       * says the provider returned filtered reasoning instead, so the UI can
       * explain the empty block rather than hide it.
       */
      thinking?: string
      thinkingRedacted?: boolean
      /**
       * Pi's leaf entry id when the turn ended, and the one it started from.
       * A fork anchors on the former: copying "up to turn N" is exactly the
       * transcript path that ends at this entry. Absent when nothing was
       * persisted (a run that failed before its first message).
       */
      piLeafId?: string
      piLeafIdBefore?: string
      /** 本轮失败/验证的结构化摘要，供宿主与评测核对完成真实性。 */
      outcome?: TurnOutcomeSummary
      /**
       * 结构化运行错误（第二十一轮）：Provider 终止原因分类、原始码与可恢复标记。
       * 与助手正文分离：`text` 只保留已经生成的有效回答片段，技术错误不再塞进正文。
       */
      error?: RunErrorInfo
      /** 本轮为父任务且发生子会话委派时的批次成本/交付汇总（第十一轮）。 */
      delegation?: import('./agent').DelegationBatchSummary
    }

/** 第九轮：本轮运行结果的结构化真实性摘要（不依赖模型自述文本）。 */
export interface TurnOutcomeSummary {
  /** 本轮失败工具调用总数（含已恢复的）。 */
  toolFailureCount: number
  /** 失败后没有被后续成功操作解决的调用数。 */
  unresolvedFailures: number
  /** 未解决失败的工具名（去重）。 */
  unresolvedTools: string[]
  /** 未解决失败的简短摘要（最多 3 条）。 */
  unresolvedDetails: string[]
  /** 本轮验收 / 测试是否实际运行及结果。 */
  verification: 'passed' | 'failed' | 'not-run' | 'cancelled' | 'incomplete' | 'unavailable'
  /**
   * 本轮是否配置了自动验收命令。用于区分「未配置验收」与「配置了但没有执行」；
   * 缺省表示旧数据/未配置，不能据此声称已验收。
   */
  verificationConfigured?: boolean
  /**
   * 本轮任务计划闭环摘要（第十八轮）：与 resolveTaskResult 共用同一份判定依据，
   * 随 run.finished 进入 SessionLog 与渲染层，保证界面与主进程口径一致。
   */
  taskPlan?: import('./task-result').TaskPlanSummary
  /** 子任务中未完成/未验证交付/冲突/失败/停止的数量（第十八轮父任务闭环）。 */
  childUndelivered?: number
}

export function createRuntimeRequest<M extends RuntimeMethod>(
  id: string,
  method: M,
  payload: RuntimePayloadMap[M],
): RuntimeRequest {
  return { kind: 'request', id, method, payload } as RuntimeRequest
}

export function createRuntimeResponse(
  id: string,
  ok: boolean,
  result?: unknown,
  error?: RuntimeResponse['error'],
): RuntimeResponse {
  return { kind: 'response', id, ok, result, error }
}

export function isRuntimeRequest(value: unknown): value is RuntimeRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'request' && typeof record.id === 'string' && typeof record.method === 'string'
}

export function isRuntimeResponse(value: unknown): value is RuntimeResponse {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'response' && typeof record.id === 'string' && typeof record.ok === 'boolean'
}

/**
 * 运行时 → 主进程的执行记录增量消息。
 *
 * 独立于 `RuntimeEvent`：不进渲染轮询队列、不写会话日志，只交给执行记录服务。
 */
export interface RuntimeExecutionRecordMessage {
  kind: 'execution-record'
  delta: import('./timeline').TimelineRunDelta
}

export function isRuntimeExecutionRecordMessage(
  value: unknown,
): value is RuntimeExecutionRecordMessage {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.kind !== 'execution-record') return false
  const delta = record.delta
  if (typeof delta !== 'object' || delta === null) return false
  const d = delta as Record<string, unknown>
  return typeof d.sessionId === 'string' && typeof d.runId === 'string'
}

/**
 * 主进程运行时事件队列的运行统计（诊断/基准用）。
 *
 * `droppedEvents` / `criticalDropped` 只在磁盘 spool 文件损坏等异常时增加；
 * 队列正常路径保证不静默丢事件。
 */
export interface RuntimeEventQueueStats {
  inputEvents: number
  /** 进入队列的运行时事件估算字节数（含合并前输入，仅用于诊断/基准）。 */
  inputBytes: number
  outputEvents: number
  /** 已交付给渲染层的事件估算字节数（仅用于诊断/基准）。 */
  deliveredBytes: number
  mergedEvents: number
  replacedSnapshots: number
  spilledEvents: number
  droppedEvents: number
  criticalInput: number
  criticalOutput: number
  criticalSpilled: number
  criticalDropped: number
  peakEntries: number
  peakBytes: number
  pendingEntries: number
  pendingBytes: number
  spoolEvents: number
  drainCalls: number
  totalDrained: number
  maxDrainBatch: number
  /** 已交付未确认的事件数（ack/cursor 协议）。 */
  inflightEvents: number
  /** 已确认消费的事件数。 */
  ackedEvents: number
  /** 未确认而重放同一批次的次数。 */
  replayedBatches: number
  /** 页面生命周期切换作废的旧 inflight 事件数。 */
  staleInflightDiscarded: number
  spoolReadFailures: number
  spoolWriteFailures: number
  corruptSpoolLines: number
  incompleteSpoolLines: number
  staleSpoolEvents: number
  diskCapReached: boolean
  degradedDroppedEvents: number
  memorySpillBytes: number
  degraded: boolean
  degradedReason: string
}

/** poll 批次的交付信封：batchId 用于确认已收到并应用。 */
export interface RuntimeEventPollResult {
  batchId: number
  events: RuntimeEvent[]
  replay?: boolean
  blocked?: boolean
  /** 旧渲染生命周期的迟到请求：已忽略，不影响新生命周期 inflight。 */
  staleClient?: boolean
}

/**
 * Agent utilityProcess 的资源与堆内存快照（诊断/基准用）。
 * 只包含计数与内存字节数，不包含命令、文件或提示词内容。
 */
export interface RuntimeResourceSnapshot {
  backgroundJobs: { total: number; running: number }
  shells: number
  activeRuns?: number
  pendingHostRequests?: number
  processRegistries?: number
  memory?: {
    rss: number
    heapTotal: number
    heapUsed: number
    external: number
    arrayBuffers: number
  }
}

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'event' && typeof record.type === 'string' && typeof record.runId === 'string'
}
