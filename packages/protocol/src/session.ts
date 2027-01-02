import type { ChangedFile } from './agent'
import type { TurnDeliverable } from './deliverable'
import type { AttachmentInfo } from './attachment'
import type { PickedElementRef } from './page'
import type { SelectionQuote } from './quote'
import type { InteractionSource, RemoteApprovalDevice } from './interaction'
import type { SessionMode, SessionScope } from './project'
import type { ToolStep, TurnOutcomeSummary, Usage } from './runtime'
import type { RunErrorInfo } from './run-error'

/**
 * 会话日志（`events.jsonl`）的当前格式版本。
 *
 * 每条新会话的第一行是 `session/header`，声明它按哪一版写入。没有 header 的
 * 老日志按 v0 读取，由读取侧迁移链升级，磁盘上不回溯改写。
 * 新增或改变持久化事件形状时递增此常量，并在 `session-log.ts` 补一步迁移。
 */
export const SESSION_FORMAT_VERSION = 1

/**
 * 会话日志第一行的版本声明。
 *
 * 只允许出现在文件开头：中段出现的 header 被视为损坏行，不能据此改变读取
 * 所采用的版本，否则一条拼接进来的行就能伪装成另一种格式。
 */
export interface SessionLogHeader {
  type: 'session/header'
  formatVersion: number
  createdAt: number
}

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
  /**
   * 这一轮实际使用的模型 id。
   *
   * 一个会话可以在中途换模型，所以模型属于轮次而不是会话：会话级的单一模型
   * 标注迟早会和历史里某条回答对不上。缺省表示该轮写入时还没记录（旧日志），
   * 界面据此不显示，而不是猜一个当前模型填上。
   */
  modelId?: string
  /**
   * 这一轮的发起方可选标记：缺省是用户本人发言；`worker` 表示由外部接管
   * 任务（MCP 下发）自动发起，`schedule` 表示定时任务触发，界面据此与用户消息区分。
   */
  source?: 'worker' | 'schedule'
  /** `source: 'worker'` 时外部控制端自报的名字或缩写；缺省回退「外部」。 */
  sourceLabel?: string
  /**
   * 本轮由 `#专家` 触发的顾问建议。
   *
   * 随轮次落盘：刷新后仍能看到「这一轮参考了谁的意见」。专家只给建议，
   * 实施仍由主 Agent 完成。
   */
  advisor?: { expertName: string; advice: string }
  changes: ChangedFile[]
  /** Explicit session attachments selected for this turn (without file data). */
  attachments?: AttachmentInfo[]
  /** 用户点选的页面元素（含批注）；随 turn/start 落盘，刷新后历史仍可回答「当时指的是哪个元素」。 */
  pickedElements?: PickedElementRef[]
  /** 用户从对话中划选的引用原文；随 turn/start 落盘，刷新后仍能看出这一轮引用了哪段。 */
  quotes?: SelectionQuote[]
  steps: ToolStep[]
  /**
   * 模型用 `present` 声明的交付物。与 `changes` 分开：声明是意图，改动是事实，
   * 两者对账交给 `checkDeliverables`，不在写入时强行合并。
   */
  deliverables?: TurnDeliverable[]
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
  /** 本轮运行的结构化真实性摘要（M6.5）；旧日志缺省，界面按「未知」处理而非宣称已验证。 */
  outcome?: TurnOutcomeSummary
  /** 本轮为父任务且发生子会话委派时的批次成本与交付汇总（第十一轮）；旧记录缺省。 */
  delegation?: import('./agent').DelegationBatchSummary
  /**
   * 本轮中断的结构化错误（第二十一轮）：Provider 终止原因分类、原始码、
   * 可恢复标记与未完成工具调用。旧日志缺省，读取侧从 RUN_FAILED 文本兼容推导。
   */
  error?: RunErrorInfo
  /** 本轮是“继续任务”的恢复轮次：记录来源轮次与是否自动恢复。 */
  recovery?: { fromTurnId: string; auto?: boolean }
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

/** 已批准/已拒绝的那份方案，跟着交互事实一起入库，供事后回答“按什么方案做的”。 */
export interface TurnPlan {
  goal: string
  steps: string[]
  scope?: string[]
  verification?: string[]
  risks?: string[]
}

/**
 * 一次提问里“问了什么、答了什么”的配对事实（`kind: 'ask_user'`）。
 *
 * 只存问题原文与用户选中的标签/自定义文本：导出和事后复盘要能读出
 * 「用户到底选了哪个」，而不只是一句“已回答”。
 */
export interface TurnAskAnswer {
  /** 问题上方的短标签，用户看到的第一行。 */
  header: string
  question: string
  /** 用户的选择：选项标签与自定义文本，按用户提交顺序。 */
  picks: string[]
}

/**
 * One settled interaction, as observed from the conversation.
 *
 * `source` says who decided: the user, a session allowlist, the clock, or a
 * cancellation. It is the difference between "the user said no" and "nobody was
 * there", which is exactly what an audit trail has to preserve.
 */
export interface TurnInteraction {
  id: string
  kind: 'approval' | 'ask_user' | 'plan'
  verdict: InteractionVerdict
  source: InteractionSource
  /** Tool the approval gated (`approval` only). */
  tool?: string
  /** Risk rule that raised the prompt (`approval` only). */
  ruleId?: string
  ruleTitle?: string
  /** How long the dialog was open before it settled. */
  waitedMs?: number
  /** 方案事实（`kind: 'plan'`）：留住用户当时看到的版本，而不只是“批准了一次”。 */
  plan?: TurnPlan
  /** 提问事实（`kind: 'ask_user'`）：留住问题与用户的选择。 */
  answers?: TurnAskAnswer[]
  /** 远程审批来源设备（`source: 'remote'`）。 */
  remoteDevice?: RemoteApprovalDevice
  at: number
}

/** One restored reasoning body, fetched on demand when a block is expanded. */
export interface TurnThinking {
  text: string
}

/** 分页历史读取结果；与 SessionLog.SessionTurnsPage 同形。 */
export interface SessionHistoryPage {
  turns: TurnRecord[]
  hasMore: boolean
  branched: boolean
  formatVersion: number
  damagedLines: number
}

export interface SessionHistoryPageQuery {
  sessionId: string
  /** 每页轮次数（1–200，缺省 80）。 */
  limit?: number
  /** 取该轮次之前的更早一页；缺省取最近一页。不可见/缺失时由服务返回 null。 */
  beforeTurnId?: string
}

export const SESSION_IPC = {
  LIST: 'session:list',
  CREATE: 'session:create',
  REMOVE: 'session:remove',
  HISTORY: 'session:history',
  /** 分页读取当前分支历史（最近 N 轮 / 游标之前 N 轮），避免首载整份 turns 克隆。 */
  HISTORY_PAGE: 'session:historyPage',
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
  /** 改会话显示名：只改标签，不影响顺序、归档与相对时间。 */
  RENAME: 'session:rename',
  /** Bind this session's MCP usage (off / auto / picked servers). */
  SET_MCP: 'session:setMcp',
  /** 绑定对话显式指定的技能（强信号，非白名单）；仅 Agent 会话，下一轮生效。 */
  SET_SKILL_PINS: 'session:setSkillPins',
  /** 打开通用会话的工作目录（主进程解析路径，不接受渲染层传路径）。 */
  OPEN_WORKSPACE: 'session:openWorkspace',
  /** 读取通用会话工作目录内的文本文件（报告预览用，只读、限大小、限目录内）。 */
  READ_WORKSPACE_FILE: 'session:readWorkspaceFile',
  /** 列出通用会话工作目录内的文件（报告等产物入口）。 */
  LIST_WORKSPACE_FILES: 'session:listWorkspaceFiles',
  /**
   * 通用会话的工具开关（auto / off）：仅 `general` + agent 会话，空闲时切换，
   * 持久化后下一轮生效。关闭时同步撤销临时目录授权。
   */
  SET_TOOLS: 'session:setTools',
  /** 绑定对话显式指定的插件 id（本会话生效）；仅 Agent 会话，下一轮生效。 */
  SET_PLUGINS: 'session:setPlugins',
  /** 会话级顾问：每轮先由这位专家给建议；null 表示清除。 */
  SET_EXPERT: 'session:setExpert',
  /** 手动归档 / 取消归档；不碰 updatedAt，活跃时间不是用户操作时间。 */
  SET_ARCHIVED: 'session:setArchived',
  /** 星标 / 取消星标；纯标记，不影响顺序与归档。 */
  SET_STARRED: 'session:setStarred',
  REVERT: 'session:revert',
  /** 撤销前预览：当前文件是否仍等于 Agent 写出的版本、差异与可合并结果。 */
  REVERT_PREVIEW: 'session:revertPreview',
  /** 按轮次整体撤销：先校验该轮全部改动，再逐项还原。 */
  REVERT_TURN: 'session:revertTurn',
  TODO_LIST: 'session:todoList',
  TODO_ADD: 'session:todoAdd',
  TODO_TOGGLE: 'session:todoToggle',
  TODO_REMOVE: 'session:todoRemove',
  TASK_LIST: 'session:taskList',
  TASK_PLAN: 'session:taskPlan',
  TASK_SET_STATUS: 'session:taskSetStatus',
  TASK_CLEAR: 'session:taskClear',
  /** 在当前分支里检索会话（不搜思维链与 diff 正文）。 */
  SEARCH: 'session:search',
  /** 导出会话为 Markdown / JSON（本地生成，走系统保存对话框）。 */
  EXPORT: 'session:export',
  /** 改动历史（含已回退到隐藏分支的轮次），供改动列表找回并撤销。 */
  CHANGE_HISTORY: 'session:changeHistory',
  /** 工作区检查点：恢复到某一轮执行之前（整体还原该轮及之后的所有改动）。 */
  RESTORE_CHECKPOINT: 'session:restoreCheckpoint',
} as const

/** main → renderer pushes for session-adjacent state the Agent can also change. */
export const SESSION_PUSH = {
  /** A todo list changed outside the panel (Agent tool or another window). */
  TODOS_CHANGED: 'session:todosChanged',
  /** 本会话的步骤进度变了（Agent 工具或另一个窗口）；只推聚合值，展开时再拉全量。 */
  TASK_PROGRESS: 'session:taskProgress',
  /** 会话记录变了（改名 / 星标 / 归档，桌面窗口或已配对手机）：带更新后的完整会话。 */
  UPDATED: 'session:updated',
  /** 会话被移除（桌面窗口或已配对手机）；带被移除的会话 id（含级联子会话）。 */
  REMOVED: 'session:removed',
} as const

export type RevertConflictReason =
  | 'modified'
  | 'missing'
  | 'unverified'
  | 'backup-missing'
  | 'backup-unavailable'
  | 'target-changed'

/** 单个文件撤销前的判定结果。 */
export interface RevertFilePlan {
  path: string
  /** 无冲突时会执行的动作：还原到备份内容或删除新建文件。 */
  action: 'restore' | 'delete'
  status: 'clean' | 'conflict' | 'unverified'
  reason?: RevertConflictReason
  /** 当前磁盘内容与目标内容的 unified diff。 */
  diff?: string
  /** 当前磁盘内容；文件已不存在时为 null。 */
  currentText?: string | null
  /** 还原后的目标内容；新建文件为 null。 */
  targetText?: string | null
  /** 无冲突的三方合并结果（base=Agent 写入前，ours=当前磁盘，theirs=Agent 写入后）。 */
  mergeText?: string | null
  canMerge?: boolean
}

export interface RevertPreview {
  turnId: string
  files: RevertFilePlan[]
}

/** abort 只报告冲突；overwrite 强制还原；merge 在可合并时写入三方合并结果。 */
export type RevertStrategy = 'abort' | 'overwrite' | 'merge'

export interface RevertOptions {
  strategy?: RevertStrategy
}

export interface RevertResult {
  turnId: string
  changes: ChangedFile[]
  status: 'reverted' | 'conflict' | 'unverified'
  /** 冲突或无法校验时返回的单个文件判定；成功时无。 */
  conflict?: RevertFilePlan
  /** 撤销前保存当前内容的快照路径（供事后找回）。 */
  snapshotPath?: string
}

export interface CheckpointRestoreResult {
  status: 'restored' | 'conflict' | 'unverified' | 'nothing'
  fromTurnId: string
  /** 实际被还原的轮次（按逆序执行的顺序）。 */
  restoredTurnIds: string[]
  /** 冲突或无法校验时的文件判定，供确认弹窗展示。 */
  files: RevertFilePlan[]
}

/** 改动历史条目：隐藏分支上的轮次也保留，避免回退后无法撤销文件改动。 */
export interface ChangeHistoryEntry {
  /** 改动历史只包含渲染需要的字段（不含正文/步骤/附件/思维链等大对象）。 */
  turn: Pick<TurnRecord, 'id' | 'input' | 'status' | 'startedAt' | 'finishedAt' | 'changes'>
  /** 该轮不在当前对话分支上（已被回退隐藏）。 */
  hidden: boolean
}

export interface RevertTurnResult {
  turnId: string
  changes: ChangedFile[]
  status: 'reverted' | 'conflict' | 'unverified' | 'nothing'
  /** 每个文件（或前几个冲突文件）的判定结果。 */
  files: RevertFilePlan[]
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
 * 删除会话的结果。
 *
 * 删除是级联的：需求分析的主对话被删时，它名下的专家评估与任务执行子会话
 * 一并移除（否则只剩一堆挂在不存在的父会话下的孤儿会话）。返回真实移除的 id
 * 而不是让渲染层自己算，是为了两边不可能不一致：渲染层按它清缓存、切会话。
 */
export interface SessionRemoveResult {
  /** 实际移除的会话 id，第一个是请求删除的那个；会话本就不存在时为空。 */
  removed: string[]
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
  /**
   * 任务库扩展字段（全部可选，旧记录没有也能读）：
   * 详情内容、标题、置顶与顺序、写入版本、最近一次执行记录、软删除时间。
   * `text` 始终保留为一句话摘要，供旧的待办工具与列表读取。
   */
  title?: string
  content?: import('./library').SavedContent
  pinned?: boolean
  rank?: number
  revision?: number
  run?: import('./library').TaskRun
  /** 历次显式执行记录（最新在前），保留有限条数。 */
  runs?: import('./library').TaskRun[]
  deletedAt?: number
}

/**
 * 会话内步骤状态。四态而不是布尔：`in_progress` 让「现在做到第几步」可读，
 * `blocked` 记录卡住的原因，`completed` 才计入进度分子。
 */
export const SESSION_TASK_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'blocked',
  'cancelled',
  'skipped',
  'not_applicable',
] as const
export type SessionTaskStatus = (typeof SESSION_TASK_STATUSES)[number]
/** 非阻塞的终态步骤：用户取消 / 条件变化跳过 / 不再适用，不参与「未完成」判定。 */
export const SESSION_TASK_TERMINAL_STATUSES = ['completed', 'cancelled', 'skipped', 'not_applicable'] as const
export function isSessionTaskTerminalStatus(status: SessionTaskStatus): boolean {
  return (SESSION_TASK_TERMINAL_STATUSES as readonly string[]).includes(status)
}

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
  /** 本计划绑定的用户需求原文（第十八轮）：压缩后仍随计划注入，保留原始目标。 */
  goal?: string
  /** 建立本计划的运行 id：用于区分当前任务与上一轮遗留计划。 */
  originRunId?: string
  /** 最近一次在当前运行中被模型访问/更新的运行 id：仅被「接管」的计划参与本轮交付判定。 */
  lastAccessedRunId?: string
  /**
   * 跨会话恢复来源（第二十轮）：本步骤由哪个会话的计划复制而来。
   * 只记录来源关联，不授予源会话的工作区 / 目录 / 记忆权限；原计划保持不动。
   */
  resumedFromSessionId?: string
  /** 跨会话恢复发生的时间（毫秒）。 */
  resumedAt?: number
  /** 源计划中对应步骤的 id（用于识别「同一来源的重复恢复」与源计划变化）。 */
  sourceTaskId?: string
}

/** 推给渲染层的聚合值：chip 只需要 N/M 和当前步骤，展开再走 TASK_LIST。 */
export interface SessionTaskProgress {
  sessionId: string
  total: number
  completed: number
  currentId?: string
  currentText?: string
}

/** 命中来自哪一段：用户输入、最终回答，还是某一步工具输出。 */
export type SearchField = 'user' | 'assistant' | 'tool'

export interface SessionSearchHit {
  sessionId: string
  sessionTitle: string
  projectId: string
  /** 会话所属模式：跨模式点击结果时同步切换。 */
  mode: SessionMode
  /** 会话所属范围：跨范围跳转时同步切换。 */
  scope?: SessionScope
  turnId: string
  field: SearchField
  /** 前后各留一段上下文的片段，换行已折叠成空格。 */
  snippet: string
  /** 片段内匹配起点，供界面高亮。 */
  matchStart: number
  matchLength: number
  /** 该轮在会话里的序号（从 1 开始）。 */
  turnNumber: number
}

export interface SessionSearchResult {
  hits: SessionSearchHit[]
  /** 实际扫过的会话数。 */
  scanned: number
  /** 读不动的会话数（格式不支持、目录损坏）。 */
  skipped: number
  /** 命中超过上限被截断。 */
  truncated: boolean
}

export interface SessionSearchQuery {
  query: string
  /** 只搜这个项目；省略表示全部。 */
  projectId?: string
  mode?: SessionMode
  /** 只搜这个范围；省略表示全部。 */
  scope?: SessionScope
  /** 总命中上限，省略用默认值。 */
  limit?: number
  /** 每个会话的命中上限，省略用默认值；界面“显示更多”会调大。 */
  perSessionLimit?: number
}

export type SessionExportFormat = 'markdown' | 'json'

export interface SessionExportResult {
  /** false 表示用户在保存对话框里取消了。 */
  saved: boolean
  path?: string
}
