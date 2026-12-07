import type { ChangedFile } from './agent'
import type { AttachmentInfo } from './attachment'
import type { InteractionSource } from './interaction'
import type { ToolStep, Usage } from './runtime'

/**
 * How a persisted turn ended.
 *
 * `interrupted` is never written by a finished run: it is synthesized when the
 * log holds a `turn/start` with no matching `turn/end`, which only happens when
 * the process died mid-turn. It exists so a crash does not silently erase the
 * user's message from history.
 */
export type PersistedTurnStatus = 'done' | 'stopped' | 'failed' | 'interrupted'

/**
 * Reasoning is stored beside the event log, not inside it: one heavy turn can
 * emit tens of thousands of characters, and `events.jsonl` is read whole on
 * every session open. The sidecar keeps history lossless while leaving that
 * hot path untouched. This is only a sanity bound against pathological output.
 */
export const THINKING_CHAR_LIMIT = 200_000

export interface TurnRecord {
  id: string
  input: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  /** Explicit session attachments selected for this turn (without file data). */
  attachments?: AttachmentInfo[]
  steps: ToolStep[]
  /** Token/cache totals and context snapshot for this finished turn. */
  usage?: Usage
  startedAt: number
  finishedAt: number
  /**
   * How long the turn actually ran, as measured by the runtime. Absent for
   * turns logged before the runtime reported it; readers fall back to
   * `finishedAt - startedAt` (which also counts IPC time).
   */
  durationMs?: number
  /** Persisted reasoning character count; the text lives in a sidecar file. */
  thinkingChars?: number
  /** True when the sidecar hit {@link THINKING_CHAR_LIMIT} and was cut. */
  thinkingTruncated?: boolean
  /** True when the provider returned redacted reasoning and no text survived. */
  thinkingRedacted?: boolean
  /**
   * Pi's leaf entry id at the end of this turn. Absent on turns logged before
   * the runtime reported it. Forking anchors on this id: the copy keeps exactly
   * the transcript path that ends here.
   */
  piLeafId?: string
  /** Pi's leaf entry id before this turn was sent; used to rewind into a turn. */
  piLeafIdBefore?: string
  /**
   * Interactions settled during this turn: approvals and `ask_user` questions.
   *
   * Recorded because "why was this rejected" must be answerable from the
   * conversation itself, not from a per-day side file that a fork, an export or
   * a rewind would not carry.
   */
  interactions?: TurnInteraction[]
}

/** How one human-in-the-loop interaction ended. */
export type InteractionVerdict = 'approved' | 'denied' | 'answered' | 'unanswered'

/**
 * One settled interaction, as observed from the conversation.
 *
 * `source` says who decided: the user, a session allowlist, the clock, or a
 * cancellation. It is the difference between "the user said no" and "nobody was
 * there", which is exactly what an audit trail has to preserve.
 */
export interface TurnInteraction {
  id: string
  kind: 'approval' | 'ask_user'
  verdict: InteractionVerdict
  source: InteractionSource
  /** Tool the approval gated (`approval` only). */
  tool?: string
  /** Risk rule that raised the prompt (`approval` only). */
  ruleId?: string
  ruleTitle?: string
  /** How long the dialog was open before it settled. */
  waitedMs?: number
  at: number
}

/** One restored reasoning body, fetched on demand when a block is expanded. */
export interface TurnThinking {
  text: string
}

export const SESSION_IPC = {
  LIST: 'session:list',
  CREATE: 'session:create',
  REMOVE: 'session:remove',
  HISTORY: 'session:history',
  /** Copy this conversation up to a turn into a new session (source unchanged). */
  FORK: 'session:fork',
  /**
   * 回退到这个轮次之前：同一会话内把当前分支的点移回去，后面的轮次进
   * 隐藏分支（不删记录）。下一轮输入从此处开出新分支。
   */
  REWIND: 'session:rewind',
  /** Reasoning body of one turn; loaded only when the user expands it. */
  THINKING: 'session:thinking',
  SET_CHANNEL: 'session:setChannel',
  /** Bind this session's MCP usage (off / auto / picked servers). */
  SET_MCP: 'session:setMcp',
  /** 手动归档 / 取消归档；不碰 updatedAt，活跃时间不是用户操作时间。 */
  SET_ARCHIVED: 'session:setArchived',
  /** 星标 / 取消星标；纯标记，不影响顺序与归档。 */
  SET_STARRED: 'session:setStarred',
  REVERT: 'session:revert',
  TODO_LIST: 'session:todoList',
  TODO_ADD: 'session:todoAdd',
  TODO_TOGGLE: 'session:todoToggle',
  TODO_REMOVE: 'session:todoRemove',
  TASK_LIST: 'session:taskList',
  TASK_PLAN: 'session:taskPlan',
  TASK_SET_STATUS: 'session:taskSetStatus',
  TASK_CLEAR: 'session:taskClear',
} as const

/** main → renderer pushes for session-adjacent state the Agent can also change. */
export const SESSION_PUSH = {
  /** A todo list changed outside the panel (Agent tool or another window). */
  TODOS_CHANGED: 'session:todosChanged',
  /** 本会话的步骤进度变了（Agent 工具或另一个窗口）；只推聚合值，展开时再拉全量。 */
  TASK_PROGRESS: 'session:taskProgress',
} as const

export interface RevertResult {
  turnId: string
  changes: ChangedFile[]
}

/**
 * Fork request. Without `fromTurnId` the whole conversation is copied as it is
 * now; with it, only turns up to and including that one travel to the copy.
 */
export interface SessionForkInput {
  sessionId: string
  fromTurnId?: string
}

/** 回退请求：把 `turnId` 这一轮及其之后的轮次移出当前分支。 */
export interface SessionRewindInput {
  sessionId: string
  turnId: string
}

export interface SessionRewindResult {
  /** 回退后的历史（当前分支）；被回退的轮次不在里面。 */
  turns: TurnRecord[]
  /** 本次从当前分支移走的轮数，用于提示文案。 */
  dropped: number
}

/**
 * Checklist entry shown (and editable) in the side panel. Todos are scoped to
 * the bound project so they survive across sessions; chat sessions have no
 * project and therefore use the unscoped bucket (`projectId` absent).
 */
export interface TodoItem {
  id: string
  text: string
  done: boolean
  /** Owning project; absent for chat sessions that are not bound to one. */
  projectId?: string
  createdAt: number
  updatedAt: number
}

/**
 * 会话内步骤状态。四态而不是布尔：`in_progress` 让「现在做到第几步」可读，
 * `blocked` 记录卡住的原因，`completed` 才计入进度分子。
 */
export const SESSION_TASK_STATUSES = ['pending', 'in_progress', 'completed', 'blocked'] as const
export type SessionTaskStatus = (typeof SESSION_TASK_STATUSES)[number]

export function isSessionTaskStatus(value: unknown): value is SessionTaskStatus {
  return typeof value === 'string' && (SESSION_TASK_STATUSES as readonly string[]).includes(value)
}

/**
 * One step of THIS conversation's plan. Session-scoped on purpose: the project
 * checklist answers「还有哪些事要跟进」, this answers「这次需求做到第几步」,
 * and merging them would push one-off execution steps into the project list.
 */
export interface SessionTaskItem {
  id: string
  sessionId: string
  /** 一句话步骤描述。 */
  text: string
  status: SessionTaskStatus
  /** 展示顺序，建计划时定死，不随状态变化重排。 */
  order: number
  createdAt: number
  updatedAt: number
  /** 该步骤在哪个 turn 里完成；`turn/revert` 时用来回退。 */
  completedInTurnId?: string
  /** 只有 `blocked` 时有值。 */
  blockReason?: string
  /**
   * 最终改这个状态的人。Agent 写入时不记（视为默认），用户手动纠正时标 user：
   * 下一轮注入会把它标成「用户手动标记」，模型据此调整而不是默默改回去。
   */
  editedBy?: 'agent' | 'user'
}

/** 推给渲染层的聚合值：chip 只需要 N/M 和当前步骤，展开再走 TASK_LIST。 */
export interface SessionTaskProgress {
  sessionId: string
  total: number
  completed: number
  currentId?: string
  currentText?: string
}
