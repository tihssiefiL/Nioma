export type MemorySource = 'user' | 'inferred'

/** A single, versioned memory entry (never a whole-file rewrite). */
export interface MemoryItem {
  id: string
  text: string
  source: MemorySource
  /** 0..1; user-stated facts default to 1, inferred ones lower. */
  confidence: number
  createdAt: number
  updatedAt: number
  version: number
}

export interface MemoryInput {
  text: string
  source?: MemorySource
  confidence?: number
}

export const MEMORY_IPC = {
  LIST: 'memory:list',
  ADD: 'memory:add',
  UPDATE: 'memory:update',
  REMOVE: 'memory:remove',
} as const