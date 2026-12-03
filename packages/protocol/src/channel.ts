export type ProviderType = 'deepseek' | 'openai' | 'anthropic' | 'custom'

export interface ChannelInput {
  id?: string
  provider: ProviderType
  label: string
  baseUrl: string
  modelId: string
  /** 留空表示不修改已保存的 Key */
  apiKey?: string
}

export interface ChannelPublic {
  id: string
  provider: ProviderType
  label: string
  baseUrl: string
  modelId: string
  hasApiKey: boolean
  createdAt: number
  updatedAt: number
}

export interface ChannelTestResult {
  ok: boolean
  message: string
  latencyMs?: number
}

export const CHANNEL_IPC = {
  LIST: 'channels:list',
  SAVE: 'channels:save',
  DELETE: 'channels:delete',
  TEST: 'channels:test',
} as const

export type ChannelIpcChannel = (typeof CHANNEL_IPC)[keyof typeof CHANNEL_IPC]
