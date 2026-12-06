import {
  CHANNEL_VENDORS,
  providerLabel,
  type ChannelPublic,
  type ProviderType,
} from '@nioma/protocol'

/** Provider display names come from the shared vendor table, one row each. */
export const PROVIDER_LABELS = Object.fromEntries(
  Object.entries(CHANNEL_VENDORS).map(([value, vendor]) => [value, vendor.label]),
) as Record<ProviderType, string>

/** One selectable model: a channel that exposes it plus its id. */
export interface ModelOption {
  key: string
  channel: ChannelPublic
  modelId: string
}

export interface ModelGroup {
  provider: ProviderType
  label: string
  options: ModelOption[]
}

export function modelOptionKey(channelId: string, modelId: string): string {
  return `${channelId}::${modelId}`
}

/**
 * A channel is a credential + endpoint exposing several models, so the picker
 * lists channel×model pairs. One channel with five models is five rows.
 */
export function expandModelOptions(channels: ChannelPublic[]): ModelOption[] {
  return channels.flatMap((channel) =>
    channel.models.map((modelId) => ({
      key: modelOptionKey(channel.id, modelId),
      channel,
      modelId,
    })),
  )
}

/**
 * Rows are grouped by provider in first-appearance order — the order the user
 * configured them — so one vendor's channels and models stay together.
 */
export function groupModelOptions(options: ModelOption[]): ModelGroup[] {
  const groups = new Map<ProviderType, ModelOption[]>()

  for (const option of options) {
    const bucket = groups.get(option.channel.provider)
    if (bucket) bucket.push(option)
    else groups.set(option.channel.provider, [option])
  }

  return [...groups.entries()].map(([provider, items]) => ({
    provider,
    label: PROVIDER_LABELS[provider] ?? providerLabel(provider),
    options: items,
  }))
}

/** Case-insensitive match on model id, channel label and provider name. */
export function matchesModelQuery(option: ModelOption, query: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true

  return (
    option.modelId.toLowerCase().includes(needle) ||
    option.channel.label.toLowerCase().includes(needle) ||
    (PROVIDER_LABELS[option.channel.provider] ?? option.channel.provider)
      .toLowerCase()
      .includes(needle)
  )
}

/** Groups with empty buckets removed, so search never renders a bare heading. */
export function filterGroups(groups: ModelGroup[], query: string): ModelGroup[] {
  if (!query.trim()) return groups

  return groups
    .map((group) => ({
      ...group,
      options: group.options.filter((option) => matchesModelQuery(option, query)),
    }))
    .filter((group) => group.options.length > 0)
}

/** Flat order used by keyboard navigation; mirrors the rendered list. */
export function flattenGroups(groups: ModelGroup[]): ModelOption[] {
  return groups.flatMap((group) => group.options)
}

/** Which row should show as selected, if the session's pair still exists. */
export function findSelectedOption(
  options: ModelOption[],
  channelId: string | null,
  modelId: string | null,
): ModelOption | null {
  if (!channelId) return null
  const onChannel = options.filter((option) => option.channel.id === channelId)
  if (onChannel.length === 0) return null
  // A model that is no longer part of the channel falls back to its first
  // row — the same model a send would pick.
  return onChannel.find((option) => option.modelId === modelId) ?? onChannel[0] ?? null
}

/** Providers get a short badge instead of an external logo asset. */
export function providerInitial(provider: ProviderType): string {
  switch (provider) {
    case 'deepseek':
      return 'D'
    case 'openai':
      return 'O'
    case 'anthropic':
      return 'A'
    case 'zhipu':
      return '智'
    case 'moonshot':
      return 'K'
    case 'qwen':
      return '通'
    case 'siliconflow':
      return '硅'
    case 'openrouter':
      return 'R'
    case 'groq':
      return 'G'
    case 'xai':
      return 'X'
    case 'google':
      return 'G'
    case 'doubao':
      return '豆'
    case 'ollama':
      return 'O'
    case 'opencode-go':
      return 'G'
    case 'openai-compatible':
      return '＋'
    case 'anthropic-compatible':
      return '＋'
    default:
      return providerLabel(provider).slice(0, 1) || '·'
  }
}
