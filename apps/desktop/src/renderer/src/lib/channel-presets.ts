import type { ProviderType } from '@nioma/protocol'

export const PRESETS: Record<ProviderType, { label: string; baseUrl: string; modelId: string }> = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-chat',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-4.1',
  },
  anthropic: {
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-sonnet-4-5',
  },
  custom: {
    label: '自定义',
    baseUrl: '',
    modelId: '',
  },
}

export const PROVIDER_OPTIONS: Array<{ value: ProviderType; label: string }> = [
  { value: 'deepseek', label: 'DeepSeek' },
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'custom', label: '自定义（OpenAI 兼容）' },
]

export interface ChannelFormState {
  id?: string
  provider: ProviderType
  label: string
  baseUrl: string
  modelId: string
  apiKey: string
}

export function createEmptyForm(): ChannelFormState {
  return {
    provider: 'deepseek',
    label: PRESETS.deepseek.label,
    baseUrl: PRESETS.deepseek.baseUrl,
    modelId: PRESETS.deepseek.modelId,
    apiKey: '',
  }
}