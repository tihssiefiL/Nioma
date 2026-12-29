import {
  CHANNEL_VENDORS,
  isProviderApi,
  isProviderType,
  providerApi,
  providerRequiresKey,
  type ProviderApi,
} from '@nioma/protocol'

/**
 * One saved channel becomes one model inside Pi's runtime. This module is the
 * pure mapping between the two: it decides the transport protocol, reuses Pi's
 * catalog metadata when the vendor+model is known, and shapes the provider
 * registration. No I/O, so the mapping is unit-testable.
 */

export type ChannelInputModality = 'text' | 'image'

/**
 * Subset of Pi's catalog model that Nioma reads or forwards. The trailing
 * `unknown` fields are Pi's own per-model quirk flags (adaptive thinking,
 * temperature support, image resize limits…): Nioma never interprets them, it
 * only passes them through so a catalogued model behaves exactly as Pi's own
 * provider would serve it.
 */
/** Volume-priced tier: applies once the prompt passes `inputTokensAbove`. */
export interface ChannelCostTier {
  inputTokensAbove: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Per-million-token prices; `tiers` carry volume discounts from the catalog. */
export interface ChannelCost {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  tiers?: ChannelCostTier[]
}

export interface CatalogModelLike {
  name?: string
  input?: readonly ChannelInputModality[]
  cost?: ChannelCost
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  /** Per-model transport/endpoint, set by gateway vendors (Pi's full Api union). */
  api?: string
  baseUrl?: string
  compat?: unknown
  thinkingLevelMap?: unknown
  samplingParams?: unknown
  samplingParamsByThinkingLevel?: unknown
  inputLimits?: unknown
  promptCache?: unknown
}

export interface ChannelLike {
  provider: string
  baseUrl: string
  modelId: string
}

export interface ChannelRunModel {
  id: string
  name: string
  api: ProviderApi
  provider: string
  baseUrl: string
  input: ChannelInputModality[]
  cost: ChannelCost
  reasoning: boolean
  contextWindow: number
  maxTokens: number
}

export interface ChannelProviderModel {
  id: string
  name: string
  api: ProviderApi
  input: ChannelInputModality[]
  cost: ChannelCost
  reasoning: boolean
  contextWindow: number
  maxTokens: number
  /** Forwarded verbatim from the catalog; see CatalogModelLike. */
  compat?: unknown
  thinkingLevelMap?: unknown
  samplingParams?: unknown
  samplingParamsByThinkingLevel?: unknown
  inputLimits?: unknown
  promptCache?: unknown
}

export interface ChannelProviderRegistration {
  name: string
  api: ProviderApi
  baseUrl: string
  apiKey?: string
  headers?: Record<string, string>
  models: ChannelProviderModel[]
}

/**
 * Pi refuses to run a provider it considers unauthenticated, and it decides
 * that from the provider registration rather than from the request. Keyless
 * endpoints (Ollama, local gateways) therefore get a placeholder key: Ollama
 * ignores an Authorization header, and this keeps one code path for all
 * channels instead of a branch that Pi would reject anyway.
 */
export const KEYLESS_API_KEY = 'nioma-local'

/** The key to register: the saved one, or the placeholder for keyless vendors. */
export function registrationApiKey(channel: { provider: string; apiKey?: string }): string {
  if (channel.apiKey && channel.apiKey.trim()) return channel.apiKey.trim()
  return providerRequiresKey(channel.provider) ? '' : KEYLESS_API_KEY
}

/** Fallbacks for models Pi has never heard of (compatible endpoints, new ids). */
export const UNKNOWN_MODEL_DEFAULTS = {
  contextWindow: 128_000,
  maxTokens: 8_192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as const

/**
 * Build the model Pi runs for this channel.
 *
 * `known` is Pi's catalog entry when it has one: real context window, cost and
 * modality keep the composer's ring and the usage numbers honest. The endpoint
 * and transport always come from the channel, so a built-in vendor pointed at a
 * proxy behaves exactly like the same protocol on any other base URL.
 */
export function buildChannelRunModel(args: {
  channel: ChannelLike
  providerId: string
  known?: CatalogModelLike
  /** Whether this run actually carries images (only matters for unknown models). */
  hasImages: boolean
}): ChannelRunModel {
  const { channel, providerId, known, hasImages } = args
  const vendor = isProviderType(channel.provider) ? CHANNEL_VENDORS[channel.provider] : undefined
  // A gateway (OpenCode Go) serves each model on its own endpoint and
  // transport, so its catalog entry wins over the vendor's fallback pair.
  const gateway = vendor?.gateway === true
  // 网关默认按模型目录里的 per-model 端点路由；但渠道 baseUrl 被显式改成
  // 非厂商默认值（例如本地录制代理 / 企业镜像）时必须尊重渠道端点，
  // 否则网关流量会绕过用户配置的代理直接连到上游。
  const channelBase = channel.baseUrl.trim().replace(/\/+$/, '')
  const vendorDefaultBase = vendor?.baseUrl.trim().replace(/\/+$/, '') ?? ''
  const gatewayEndpointOverride =
    gateway && channelBase.length > 0 && (vendorDefaultBase === '' || channelBase !== vendorDefaultBase)
  let api = providerApi(channel.provider)
  if (gateway && known?.api) {
    // Gateways mix transports; refuse the ones Nioma cannot speak instead of
    // posting an OpenAI-shaped body at a Google endpoint.
    if (!isProviderApi(known.api)) {
      throw new Error(
        `模型 ${channel.modelId} 走 ${known.api} 协议，Nioma 暂不支持；请改选 OpenAI 或 Anthropic 协议的模型`,
      )
    }
    api = known.api
  }
  const baseUrl = gateway && !gatewayEndpointOverride && known?.baseUrl ? known.baseUrl : channel.baseUrl

  return {
    id: channel.modelId,
    name: known?.name ?? channel.modelId,
    api,
    provider: providerId,
    baseUrl,
    // Unknown models advertise images only when the turn has some; the vendor
    // stays the final authority on support either way.
    input: known?.input ? [...known.input] : hasImages ? ['text', 'image'] : ['text'],
    cost: known?.cost ? { ...known.cost } : { ...UNKNOWN_MODEL_DEFAULTS.cost },
    reasoning: known?.reasoning ?? false,
    contextWindow: known?.contextWindow ?? UNKNOWN_MODEL_DEFAULTS.contextWindow,
    maxTokens: known?.maxTokens ?? UNKNOWN_MODEL_DEFAULTS.maxTokens,
  }
}

/**
 * Provider registration for the run's ModelRuntime. Registering the channel as
 * Nioma's own provider is what lets arbitrary OpenAI/Anthropic-compatible
 * endpoints authenticate: Pi resolves credentials per provider id.
 */
export function buildProviderRegistration(
  model: ChannelRunModel,
  apiKey?: string,
  options: { headers?: Record<string, string>; known?: CatalogModelLike } = {},
): ChannelProviderRegistration {
  const known = options.known
  return {
    name: 'Nioma',
    api: model.api,
    baseUrl: model.baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(options.headers && Object.keys(options.headers).length > 0
      ? { headers: options.headers }
      : {}),
    models: [
      {
        id: model.id,
        name: model.name,
        api: model.api,
        input: model.input,
        cost: model.cost,
        reasoning: model.reasoning,
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        // Per-model quirk flags travel with the model they belong to.
        ...(known?.compat !== undefined ? { compat: known.compat } : {}),
        ...(known?.thinkingLevelMap !== undefined
          ? { thinkingLevelMap: known.thinkingLevelMap }
          : {}),
        ...(known?.samplingParams !== undefined ? { samplingParams: known.samplingParams } : {}),
        ...(known?.samplingParamsByThinkingLevel !== undefined
          ? { samplingParamsByThinkingLevel: known.samplingParamsByThinkingLevel }
          : {}),
        ...(known?.inputLimits !== undefined ? { inputLimits: known.inputLimits } : {}),
        ...(known?.promptCache !== undefined ? { promptCache: known.promptCache } : {}),
      },
    ],
  }
}
