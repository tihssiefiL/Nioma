export interface AgentGrant {
  root: string
  mode: 'read' | 'write'
}

export interface ChangedFile {
  path: string
  added: number
  removed: number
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
