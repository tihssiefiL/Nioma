export type MemorySource = 'user' | 'inferred'

/** A single, versioned memory entry (never a whole-file rewrite). */
export interface MemoryItem {
  id: string
  text: string
  source: MemorySource
  /** 0..1; user-stated facts default to 1, inferred ones lower. */
  confidence: number
  /** 项目与会话范围互斥，两者均缺省时为全局。 */
  projectId?: string
  sessionId?: string
  /**
   * 1.x 版本由自动推断写入、却没有作用域的历史全局条目。
   * 缺少可靠出处，不能猜归属；在用户确认前不进入模型上下文与记忆工具。
   */
  legacyInferred?: boolean
  createdAt: number
  updatedAt: number
  version: number
}

/** 记忆写入方向。项目范围必须由主进程按会话绑定推导，不能由调用方指定。 */
export type MemoryScopeChoice = 'global' | 'project' | 'session'

export interface MemoryInput {
  text: string
  source?: MemorySource
  confidence?: number
  projectId?: string
  sessionId?: string
  /** 记忆面板显式选择的范围；缺省时沿用旧的 projectId / sessionId 推导。 */
  scope?: MemoryScopeChoice
  /** 面板确认历史无作用域条目时清除待确认标记。 */
  legacyInferred?: boolean
}

export const MEMORY_IPC = {
  LIST: 'memory:list',
  ADD: 'memory:add',
  UPDATE: 'memory:update',
  REMOVE: 'memory:remove',
} as const

/** main → renderer push: the Agent changed memory through its own tools. */
export const MEMORY_PUSH = {
  CHANGED: 'memory:changed',
} as const