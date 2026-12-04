export interface AgentGrant {
  root: string
  mode: 'read' | 'write'
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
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

export const AGENT_IPC = {
  SEND: 'agent:send',
  STOP: 'agent:stop',
  EVENT: 'agent:event',
  POLL: 'agent:poll',
} as const
