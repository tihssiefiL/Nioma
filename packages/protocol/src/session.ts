import type { ChangedFile } from './agent'
import type { ToolStep } from './runtime'

export type PersistedTurnStatus = 'done' | 'stopped' | 'failed'

export interface TurnRecord {
  id: string
  input: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  steps: ToolStep[]
  startedAt: number
  finishedAt: number
}

export const SESSION_IPC = {
  LIST: 'session:list',
  CREATE: 'session:create',
  REMOVE: 'session:remove',
  HISTORY: 'session:history',
  REVERT: 'session:revert',
  TODO_LIST: 'session:todoList',
  TODO_ADD: 'session:todoAdd',
  TODO_TOGGLE: 'session:todoToggle',
  TODO_REMOVE: 'session:todoRemove',
} as const

export interface RevertResult {
  turnId: string
  changes: ChangedFile[]
}

/** Session-scoped checklist entry shown (and editable) in the side panel. */
export interface TodoItem {
  id: string
  text: string
  done: boolean
  createdAt: number
  updatedAt: number
}
