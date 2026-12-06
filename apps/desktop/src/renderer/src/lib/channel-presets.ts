import {
  CHANNEL_VENDORS,
  PROVIDER_TYPES,
  type ProviderType,
} from '@nioma/protocol'

/**
 * Picker groups: the vendors Nioma ships a usable endpoint for first, then the
 * two compatibility modes for everything else. Order inside each group follows
 * the protocol table, so adding a vendor there is enough to surface it here.
 */
export interface ProviderOption {
  value: ProviderType
  label: string
  hint?: string
}

export const PROVIDER_GROUPS: Array<{ label: string; options: ProviderOption[] }> = [
  {
    label: '内置供应商',
    options: PROVIDER_TYPES.filter((value) => CHANNEL_VENDORS[value].kind === 'builtin').map(
      (value) => ({
        value,
        label: CHANNEL_VENDORS[value].label,
        ...(CHANNEL_VENDORS[value].hint ? { hint: CHANNEL_VENDORS[value].hint } : {}),
      }),
    ),
  },
  {
    label: '兼容端点',
    options: PROVIDER_TYPES.filter((value) => CHANNEL_VENDORS[value].kind === 'compatible').map(
      (value) => ({
        value,
        label: CHANNEL_VENDORS[value].label,
        ...(CHANNEL_VENDORS[value].hint ? { hint: CHANNEL_VENDORS[value].hint } : {}),
      }),
    ),
  },
]

export const DEFAULT_PROVIDER: ProviderType = 'deepseek'

export interface ChannelFormState {
  id?: string
  provider: ProviderType
  label: string
  baseUrl: string
  /** Models exposed by this channel; the first one is the default. */
  models: string[]
  apiKey: string
}

/** Prefill data for one vendor, straight from the shared protocol table. */
export function presetOf(provider: ProviderType): { label: string; baseUrl: string; modelId: string; hint?: string } {
  const vendor = CHANNEL_VENDORS[provider]
  return {
    label: vendor.label,
    baseUrl: vendor.baseUrl,
    modelId: vendor.modelId,
    ...(vendor.hint ? { hint: vendor.hint } : {}),
  }
}

export function createEmptyForm(): ChannelFormState {
  const preset = presetOf(DEFAULT_PROVIDER)
  return {
    provider: DEFAULT_PROVIDER,
    label: preset.label,
    baseUrl: preset.baseUrl,
    models: preset.modelId ? [preset.modelId] : [],
    apiKey: '',
  }
}
