import type { ChangedFile } from './agent'

export type PersistedTurnStatus = 'done' | 'stopped' | 'failed'

export interface TurnRecord {
  id: string
  input: string
  text: string
  status: PersistedTurnStatus
  changes: ChangedFile[]
  startedAt: number
  finishedAt: number
}

export const SESSION_IPC = {
  HISTORY: 'session:history',
  REVERT: 'session:revert',
} as const

export interface RevertResult {
  turnId: string
  changes: ChangedFile[]
}
