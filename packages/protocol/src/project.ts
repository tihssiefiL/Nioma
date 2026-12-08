import type { McpSessionChoice } from './mcp'

export interface ProjectInfo {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
  /** Project-level persistent reference files (relative paths within root). */
  contextFiles?: string[]
  /**
   * 项目引用的库技能名（激活层，不复制实体）。进入该项目所有 Agent 会话的
   * 技能目录；悬空名（技能已删/改名）运行时跳过、UI 标缺失。
   */
  skillRefs?: string[]
  /**
   * Manual archive flag: `true` means the row lives in the sidebar's collapsed
   * archive group. There is deliberately no automatic rule and no third state
   * (`false`) — unlike sessions, a project has no reliable "last activity"
   * stamp to race against, so the user's click is the only thing that moves it.
   * Archiving never unbinds the directory: grants, file watching and session
   * history all stay exactly as they were.
   */
  archived?: boolean
}

/** Agent sessions are bound to a project and get file/command tools;
 *  Chat sessions are pure conversation with no tools and no project binding. */
export type SessionMode = 'agent' | 'chat'

/**
 * Where a conversation came from.
 *
 * `root` — created by the user (or by the legacy migration).
 * `fork` — copied out of another conversation up to a chosen turn; the source
 *          keeps evolving on its own and knows nothing about the copy.
 * `child` — spawned by another session's `delegate_agent` tool to run one
 *          sub-task in its own context, then report a summary back.
 */
export type SessionOrigin = 'root' | 'fork' | 'child'

export interface SessionCreateInput {
  mode: SessionMode
  /** Required for agent mode; ignored (stored empty) for chat mode. */
  projectId?: string
  /** Model channel chosen before the first message; falls back to the first one. */
  channelId?: string
  /** Model inside that channel; falls back to the channel's first model. */
  modelId?: string
  /** MCP usage chosen before the first message; defaults to `auto` for agent
   *  sessions and `off` for chat sessions. */
  mcp?: McpSessionChoice
  /** 首轮前在输入框指定的技能；仅 agent 会话有意义，chat 忽略。 */
  skillPins?: string[]
}

export interface SessionInfo {
  id: string
  projectId: string
  mode: SessionMode
  title: string
  channelId: string
  modelId: string
  /** Turn state only; archiving is separate, see `archived`. */
  status: 'idle' | 'running'
  createdAt: number
  updatedAt: number
  /**
   * Three-state archive flag:
   * - `true` — the user archived it by hand, so it stays in the archive group
   *   even after new messages bump `updatedAt`;
   * - `false` — the user unarchived it, which pins the row to the recent list
   *   for good instead of letting the 30-day rule snap it straight back;
   * - absent — nothing was decided, so the 30-day rule applies.
   */
  archived?: boolean
  /**
   * 星标：纯标记，不影响顺序也不影响归档——用户自己贴的一个「这条重要」的记号。
   * 缺省 / `false` 都是未星标。侧栏顺序始终按最近活动（`updatedAt`）。
   */
  starred?: boolean
  /** How this session uses MCP; absent means the mode default. */
  mcp?: McpSessionChoice
  /**
   * 对话显式指定的库技能名（强信号）：注入目录时排前并提示模型优先采纳，
   * 不是白名单。指定未全局启用/未被项目引用的技能等于本会话临时激活。
   * 仅 Agent 会话；缺省无指定。
   */
  skillPins?: string[]
  /**
   * Session this one was forked from. Absent on ordinary conversations and on
   * records written before forking existed, which readers must treat the same
   * way (a root session).
   */
  parentSessionId?: string
  /** `root` when absent, so older records need no rewrite. */
  origin?: SessionOrigin
  /** Fork point: history was copied up to and including this turn. */
  forkedFromTurnId?: string
}

export const PROJECT_IPC = {
  LIST: 'projects:list',
  ADD: 'projects:add',
  REMOVE: 'projects:remove',
  SET_CONTEXT_FILES: 'projects:setContextFiles',
  /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
  SET_SKILL_REFS: 'projects:setSkillRefs',
  /** 手动归档 / 取消归档；不碰 updatedAt，侧栏顺序不是用户操作顺序。 */
  SET_ARCHIVED: 'projects:setArchived',
} as const
