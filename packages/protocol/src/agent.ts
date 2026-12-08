import type { MemoryItem } from './memory'
import type { ReferencePathInfo } from './reference'
import type { SkillMeta } from './skill'
import type { SessionTaskItem, TodoItem } from './session'

export type AgentGrantSource = 'project' | 'session-attachment' | 'session-reference'

export interface AgentGrant {
  root: string
  mode: 'read' | 'write'
  /** Attachment roots stay separate from project roots in the runtime sandbox. */
  source?: AgentGrantSource
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
  /** Unified diff captured at turn completion; absent in legacy history. */
  diff?: string
  /** True when the persisted diff was capped to keep session logs bounded. */
  diffTruncated?: boolean
  /** True when the file did not exist before this turn (revert = delete). */
  isNew?: boolean
  /** Absolute path of the pre-turn backup; null/undefined for new files. */
  backupPath?: string | null
  /** True once the user has reverted this change. */
  reverted?: boolean
}

export interface AgentChannel {
  provider: string
  baseUrl: string
  modelId: string
  apiKey: string
}

/** A file or directory whose content is injected into the turn prompt.
 *  Directories carry a rendered tree listing instead of file content. */
export interface ContextFile {
  path: string
  kind: 'file' | 'dir'
  content: string
  truncated: boolean
}

/** Context assembled by the main process and injected ahead of each run. */
export interface AgentContext {
  projectInstructions?: string
  memory?: MemoryItem[]
  skills?: SkillMeta[]
  /**
   * The bound project's checklist. Injected so the model can answer "what is
   * left" without a tool round-trip; the tools stay authoritative for writes.
   */
  todos?: TodoItem[]
  /**
   * 本会话的步骤计划。注入后模型不用先调 task_list 就知道自己做到哪一步，
   * 但写入仍以工具为准。
   */
  tasks?: SessionTaskItem[]
  /** Per-turn @-mentioned files (session-level context). */
  sessionFiles?: ContextFile[]
  /** Project-level persistent reference files, shown on every agent turn. */
  projectFiles?: ContextFile[]
  /** 本会话显式引用的外部路径；仅声明路径，不内联内容。 */
  referencePaths?: ReferencePathInfo[]
}

export const AGENT_IPC = {
  SEND: 'agent:send',
  STOP: 'agent:stop',
  EVENT: 'agent:event',
  POLL: 'agent:poll',
  /**
   * 渲染层刷新后的进行中轮次恢复：主进程把该会话当前 run 的累计快照作为
   * `run.snapshot` 事件推进轮询队列；没有进行中的 run 则什么都不发。
   */
  RECOVER: 'agent:recover',
  /** Outstanding approval / ask-user interactions (renderer reload recovery). */
  PENDING: 'agent:pending',
  /** Answer one interaction: approval decision or ask-user answers. */
  RESPOND: 'agent:respond',
  /** Current context occupancy of one session (ring under the composer). */
  CONTEXT: 'agent:context',
  /** Manually compact one session's history; the result arrives as an event. */
  COMPACT: 'agent:compact',
  /** 本会话仍然有效的授权（“本会话”审批与方案跳过），供撤回列表读取。 */
  GRANTS: 'agent:grants',
  /** 撤回一条会话授权：只影响后续询问，已执行的命令不会回滚。 */
  REVOKE_GRANT: 'agent:revoke-grant',
} as const

/**
 * One sub-task handed to a delegated child session.
 *
 * The child gets a fresh transcript and only this text as its task, so the task
 * must be self-contained: goal, scope, prohibitions and expected output.
 */
export interface DelegationTask {
  task: string
  /** Sidebar title for the child; derived from `task` when absent. */
  title?: string
  /** What the parent needs back; appended to the child's prompt. */
  expectedOutput?: string
}

export type DelegationStatus = 'done' | 'failed' | 'stopped' | 'timeout'

/**
 * Default whole-batch deadline. Shared so the runtime's host-call timeout and
 * the host's own cancellation deadline cannot drift apart.
 */
export const DELEGATION_DEFAULT_TIMEOUT_MS = 10 * 60_000

/**
 * What the parent's tool call receives for one child.
 *
 * The contract is deliberately narrow: a *conclusion*, an optional host-side
 * *reason* it did not finish, and which of the four stop states it ended in
 * (`status`). The child's transcript never crosses this boundary — that is what
 * makes delegation cheaper than doing the work inline.
 */
export interface DelegationOutcome {
  childSessionId: string
  title: string
  /** How the child ended. This is the stop reason; there is no second field for it. */
  status: DelegationStatus
  /**
   * The child's conclusion: what it decided or produced, truncated.
   * Empty when it ended without saying anything.
   */
  output: string
  /**
   * Why the host gave up on this child (start failure, runtime error, deadline).
   * Bounded and stripped of absolute paths, because it is usually a raw error
   * string and the parent should not inherit local filesystem details.
   * Absent when the child finished on its own, with or without output.
   */
  diagnostic?: string
  durationMs: number
}

/** Diagnostic detail is a hint for the parent, never a transcript. */
export const DELEGATION_DIAGNOSTIC_CHAR_LIMIT = 4096

/** The parent only ever sees this much of a child's answer. */
export const DELEGATION_OUTPUT_CHAR_LIMIT = 4000
