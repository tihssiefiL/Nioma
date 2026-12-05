import type { ChangedFile } from './agent'
import type { AttachmentInfo } from './attachment'
import type { ToolStep, Usage } from './runtime'

export type PersistedTurnStatus = 'done' | 'stopped' | 'failed'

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
}

export const SESSION_IPC = {
  LIST: 'session:list',
  CREATE: 'session:create',
  REMOVE: 'session:remove',
  HISTORY: 'session:history',
  SET_CHANNEL: 'session:setChannel',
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
