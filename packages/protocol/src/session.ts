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
} as const

export interface RevertResult {
  turnId: string
  changes: ChangedFile[]
}
