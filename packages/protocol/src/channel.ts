/**
 * Wire protocols Nioma can speak. A "vendor" below is a named endpoint that
 * speaks one of these; the two `*-compatible` vendors are the escape hatch for
 * anything else. Everything else (base URL, model id, key) is per channel.
 */
export const PROVIDER_APIS = ['openai-completions', 'anthropic-messages'] as const

export type ProviderApi = (typeof PROVIDER_APIS)[number]

export type ProviderType =
  // Built-in vendors: picking one prefills Base URL + a default model.
  | 'openai'
  | 'anthropic'
  | 'deepseek'
  | 'zhipu'
  | 'moonshot'
  | 'qwen'
  | 'siliconflow'
  | 'openrouter'
  | 'groq'
  | 'xai'
  | 'google'
  | 'doubao'
  | 'ollama'
  | 'opencode-go'
  // Compatibility modes: the user supplies Base URL and model id.
  | 'openai-compatible'
  | 'anthropic-compatible'

export interface ChannelVendor {
  label: string
  api: ProviderApi
  /** Prefilled Base URL; empty for the compatibility modes. */
  baseUrl: string
  /** Prefilled model id; empty when the vendor needs a user-specific id. */
  modelId: string
  /** Built-in vendors appear first; compatibility modes last. */
  kind: 'builtin' | 'compatible'
  /** Whether a saved API key is required before the channel can be used. */
  requiresKey: boolean
  /**
   * A gateway serves each model on its own endpoint and transport (OpenCode Go
   * routes Anthropic / OpenAI / Google models differently), so the per-model
   * catalog entry wins over `api` + `baseUrl` here.
   */
  gateway?: boolean
  /**
   * Header a gateway uses to route one conversation; set per vendor because
   * the name is vendor-specific (OpenCode uses `x-opencode-session`).
   */
  sessionHeader?: string
  /**
   * Pi catalog provider id when it differs from Nioma's vendor id (智谱 is
   * `zai`, Kimi is `moonshotai`, …). Only used to read real metadata.
   */
  catalogProvider?: string
  /** Suggested model ids for the form's datalist; free text stays allowed. */
  modelSuggestions?: string[]
  /** Form hint under the Base URL / model inputs. */
  hint?: string
}

/**
 * Single source of truth for vendors: the main process validates saved
 * channels against it, the runtime picks the transport from `api`, and the
 * renderer builds the picker from the same rows.
 */
export const CHANNEL_VENDORS: Record<ProviderType, ChannelVendor> = {
  openai: {
    label: 'OpenAI',
    api: 'openai-completions',
    baseUrl: 'https://api.openai.com/v1',
    modelId: 'gpt-5.4',
    kind: 'builtin',
    requiresKey: true,
    // Model ids live in Pi's catalog; keep these in sync with the shipped list.
    modelSuggestions: ['gpt-5.4', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-5.1', 'gpt-4.1', 'o3'],
  },
  anthropic: {
    label: 'Anthropic',
    api: 'anthropic-messages',
    baseUrl: 'https://api.anthropic.com',
    modelId: 'claude-sonnet-4-6',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: [
      'claude-sonnet-4-6',
      'claude-sonnet-5',
      'claude-opus-5',
      'claude-haiku-5-5',
      'claude-fable-5-2',
    ],
  },
  deepseek: {
    label: 'DeepSeek',
    api: 'openai-completions',
    baseUrl: 'https://api.deepseek.com/v1',
    modelId: 'deepseek-flash',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  zhipu: {
    label: '智谱 GLM',
    api: 'openai-completions',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelId: 'glm-5.3',
    kind: 'builtin',
    requiresKey: true,
    // Z.ai is the catalog entry for the same model family.
    catalogProvider: 'zai',
    modelSuggestions: ['glm-5.3', 'glm-5.2', 'glm-5.1', 'glm-5'],
  },
  moonshot: {
    label: 'Moonshot Kimi',
    api: 'openai-completions',
    baseUrl: 'https://api.moonshot.cn/v1',
    modelId: 'kimi-k3.1-pro',
    kind: 'builtin',
    requiresKey: true,
    catalogProvider: 'moonshotai',
    modelSuggestions: [
      'kimi-k3.1-pro',
      'kimi-k3',
      'kimi-k2.7-code',
      'kimi-k2.7-code-highspeed',
      'kimi-k2.6',
    ],
  },
  qwen: {
    label: '阿里通义千问',
    api: 'openai-completions',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelId: 'qwen4-max',
    kind: 'builtin',
    requiresKey: true,
    // The token-plan catalog lists the same DashScope model ids.
    catalogProvider: 'qwen-token-plan',
    modelSuggestions: [
      'qwen4-max',
      'qwen3.8-max',
      'qwen3.8-flash',
      'qwen3.7-max',
      'qwen3.7-plus',
      'qwen3.6-flash',
    ],
  },
  siliconflow: {
    label: '硅基流动',
    api: 'openai-completions',
    baseUrl: 'https://api.siliconflow.cn/v1',
    // No bundled catalog: list the account's models with 从接口获取模型.
    modelId: '',
    kind: 'builtin',
    requiresKey: true,
    hint: '硅基流动的模型 id 随账号与上架情况变化，点「从接口获取模型」列出当前可用项。',
  },
  openrouter: {
    label: 'OpenRouter',
    api: 'openai-completions',
    baseUrl: 'https://openrouter.ai/api/v1',
    modelId: 'openrouter/auto',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: [
      'openrouter/auto',
      'anthropic/claude-sonnet-4.6',
      'openai/gpt-5.1',
      'google/gemini-3.5-flash',
      'deepseek/deepseek-flash-latest',
    ],
  },
  groq: {
    label: 'Groq',
    api: 'openai-completions',
    baseUrl: 'https://api.groq.com/openai/v1',
    modelId: 'openai/gpt-oss-120b',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: [
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'openai/gpt-oss-safeguard-20b',
      'qwen/qwen3.8-27b',
    ],
  },
  xai: {
    label: 'xAI Grok',
    api: 'openai-completions',
    baseUrl: 'https://api.x.ai/v1',
    modelId: 'grok-4.7',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-4.3'],
  },
  google: {
    label: 'Google Gemini',
    api: 'openai-completions',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelId: 'gemini-3.5-flash',
    kind: 'builtin',
    requiresKey: true,
    modelSuggestions: [
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
      'gemini-4-argon',
      'gemini-3.1-pro-preview',
      'gemini-2.5-pro',
    ],
  },
  doubao: {
    label: '火山方舟豆包',
    api: 'openai-completions',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelId: '',
    kind: 'builtin',
    requiresKey: true,
    hint: '模型 ID 填豆包模型名或推理接入点（ep-…）；也可点「从接口获取模型」。',
  },
  ollama: {
    label: 'Ollama（本地）',
    api: 'openai-completions',
    baseUrl: 'http://127.0.0.1:11434/v1',
    modelId: '',
    kind: 'builtin',
    requiresKey: false,
    hint: '模型 ID 填本地已拉取的模型（ollama list），API Key 可留空。',
  },
  'opencode-go': {
    label: 'OpenCode Go',
    // Fallback only: a gateway resolves protocol and endpoint per model.
    api: 'openai-completions',
    baseUrl: 'https://opencode.ai/inference/go',
    modelId: 'deepseek-v4.1-flash',
    kind: 'builtin',
    requiresKey: true,
    gateway: true,
    sessionHeader: 'x-opencode-session',
    hint: '端点与协议按所选模型自动匹配；模型 ID 取自 OpenCode Go 的模型列表，可在控制台查看当前可用项。',
    modelSuggestions: [
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'kimi-k2.7-code',
      'kimi-k3.1-pro',
      'glm-5.3',
      'glm-5.3-flash',
      'qwen4-max',
      'qwen3.8-max',
      'qwen3.8-flash',
      'minimax-m3',
      'minimax-m3.1-flash',
      'claude-haiku-5-5',
      'gpt-6-luna',
      'gpt-5.6-luna',
      'grok-4.7',
      'gemini-4-argon',
      'longcat-2.5',
      'step-5-preview',
      'mimo-v2.6-pro',
      'mimo-v2.6-flash',
      'hy4',
      'hy3',
    ],
  },
  'openai-compatible': {
    label: 'OpenAI 兼容',
    api: 'openai-completions',
    baseUrl: '',
    modelId: '',
    kind: 'compatible',
    requiresKey: false,
    hint: 'Base URL 填到 /v1 为止；本地或免鉴权服务可不填 API Key。',
  },
  'anthropic-compatible': {
    label: 'Anthropic 兼容',
    api: 'anthropic-messages',
    baseUrl: '',
    modelId: '',
    kind: 'compatible',
    requiresKey: false,
    hint: 'Base URL 不带 /v1（如 https://api.anthropic.com）；会按 /v1/messages 协议调用。',
  },
}

/** Vendor order for pickers: built-ins first, compatibility modes last. */
export const PROVIDER_TYPES = Object.keys(CHANNEL_VENDORS) as ProviderType[]

export function isProviderType(value: unknown): value is ProviderType {
  return typeof value === 'string' && value in CHANNEL_VENDORS
}

/** Whether Nioma knows how to speak this transport. */
export function isProviderApi(value: unknown): value is ProviderApi {
  return value === 'openai-completions' || value === 'anthropic-messages'
}

/** Transport protocol for a saved channel; unknown values fall back to OpenAI. */
export function providerApi(provider: string): ProviderApi {
  return isProviderType(provider) ? CHANNEL_VENDORS[provider].api : 'openai-completions'
}

/** Whether this channel is unusable until the user saves a key. */
export function providerRequiresKey(provider: string): boolean {
  return isProviderType(provider) ? CHANNEL_VENDORS[provider].requiresKey : true
}

export function providerLabel(provider: string): string {
  return isProviderType(provider) ? CHANNEL_VENDORS[provider].label : provider
}

/**
 * Resolve one model out of a channel's list. A stale preference (the model was
 * removed from the channel) falls back to the first model instead of failing
 * the next send.
 */
export function pickChannelModel(models: readonly string[], preferred?: string): string {
  const wanted = preferred?.trim()
  if (wanted && models.includes(wanted)) return wanted
  return models[0] ?? ''
}

export interface ChannelInput {
  id?: string
  provider: ProviderType
  label: string
  baseUrl: string
  /** Models this channel exposes; the first one is the default. */
  models: string[]
  /** 留空表示不修改已保存的 Key */
  apiKey?: string
}

export interface ChannelPublic {
  id: string
  provider: ProviderType
  label: string
  baseUrl: string
  models: string[]
  hasApiKey: boolean
  createdAt: number
  updatedAt: number
}

/** Ask the vendor (or the built-in presets) for the models this channel can run. */
export interface ChannelModelsRequest {
  provider: ProviderType
  baseUrl: string
  /** Saved channel whose key should be reused when `apiKey` is omitted. */
  channelId?: string
  apiKey?: string
}

export interface ChannelModelsResult {
  models: string[]
  /** 'api' = listed by the endpoint, 'preset' = built-in suggestions. */
  source: 'api' | 'preset'
  /** Why the endpoint could not be asked (shown under the picker). */
  message?: string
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
  /** List the models the configured endpoint offers (GET /models). */
  MODELS: 'channels:models',
} as const

export type ChannelIpcChannel = (typeof CHANNEL_IPC)[keyof typeof CHANNEL_IPC]
