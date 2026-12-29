import { describe, expect, it } from 'vitest'
import {
  buildChannelRunModel,
  buildProviderRegistration,
  KEYLESS_API_KEY,
  registrationApiKey,
  UNKNOWN_MODEL_DEFAULTS,
} from './channel-model'

const channel = {
  provider: 'deepseek',
  baseUrl: 'https://api.deepseek.com/v1',
  modelId: 'deepseek-chat',
}

describe('buildChannelRunModel', () => {
  it('uses the channel endpoint and the vendor transport', () => {
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    expect(model.provider).toBe('nioma')
    expect(model.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(model.id).toBe('deepseek-chat')
    expect(model.api).toBe('openai-completions')
  })

  it('follows the protocol of the compatibility vendor, not the vendor name', () => {
    const anthropic = buildChannelRunModel({
      channel: { provider: 'anthropic-compatible', baseUrl: 'https://proxy.test', modelId: 'my-claude' },
      providerId: 'nioma',
      hasImages: false,
    })
    expect(anthropic.api).toBe('anthropic-messages')
    expect(anthropic.baseUrl).toBe('https://proxy.test')
  })

  it('falls back to conservative limits for models Pi does not know', () => {
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    expect(model.contextWindow).toBe(UNKNOWN_MODEL_DEFAULTS.contextWindow)
    expect(model.maxTokens).toBe(UNKNOWN_MODEL_DEFAULTS.maxTokens)
    expect(model.cost).toEqual(UNKNOWN_MODEL_DEFAULTS.cost)
    expect(model.reasoning).toBe(false)
    expect(model.name).toBe('deepseek-chat')
  })

  it('reuses catalog metadata (window, cost, modality) when available', () => {
    const model = buildChannelRunModel({
      channel: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', modelId: 'claude-sonnet-4-5' },
      providerId: 'nioma',
      hasImages: false,
      known: {
        name: 'Claude Sonnet 4.5',
        input: ['text', 'image'],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        contextWindow: 200_000,
        maxTokens: 64_000,
        reasoning: true,
      },
    })
    expect(model.name).toBe('Claude Sonnet 4.5')
    expect(model.contextWindow).toBe(200_000)
    expect(model.maxTokens).toBe(64_000)
    expect(model.input).toEqual(['text', 'image'])
    expect(model.cost.input).toBe(3)
    expect(model.reasoning).toBe(true)
    // The endpoint still comes from the channel, never from the catalog.
    expect(model.baseUrl).toBe('https://api.anthropic.com')
  })

  it('advertises image input for unknown models only when the turn has images', () => {
    const without = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    const withImage = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: true })
    expect(without.input).toEqual(['text'])
    expect(withImage.input).toEqual(['text', 'image'])
  })

  it('does not mutate the catalog entry it copies from', () => {
    const known = { input: ['text'] as Array<'text' | 'image'>, contextWindow: 1000 }
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: true, known })
    expect(known.input).toEqual(['text'])
    expect(model.input).toEqual(['text'])
  })
})

describe('buildProviderRegistration', () => {
  it('registers the channel under the given provider id with its model', () => {
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    const registration = buildProviderRegistration(model, 'sk-test')
    expect(registration.apiKey).toBe('sk-test')
    expect(registration.api).toBe('openai-completions')
    expect(registration.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(registration.models).toHaveLength(1)
    expect(registration.models[0]?.id).toBe('deepseek-chat')
    expect(registration.models[0]?.contextWindow).toBe(UNKNOWN_MODEL_DEFAULTS.contextWindow)
  })

  it('always carries a key, because Pi rejects providers it sees as unauthenticated', () => {
    const model = buildChannelRunModel({
      channel: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', modelId: 'qwen2.5:7b' },
      providerId: 'nioma',
      hasImages: false,
    })
    const registration = buildProviderRegistration(model, registrationApiKey({ provider: 'ollama' }))
    expect(registration.apiKey).toBe(KEYLESS_API_KEY)
  })
})

describe('gateway vendors (OpenCode Go)', () => {
  const gatewayChannel = {
    provider: 'opencode-go',
    baseUrl: 'https://opencode.ai/inference/go',
    modelId: 'claude-haiku-5-5',
  }

  it('takes protocol and endpoint from the catalog entry, not the vendor', () => {
    const model = buildChannelRunModel({
      channel: gatewayChannel,
      providerId: 'nioma',
      hasImages: false,
      known: {
        name: 'Claude Haiku 5.5',
        api: 'anthropic-messages',
        baseUrl: 'https://opencode.ai/inference/go/anthropic',
        contextWindow: 1_000_000,
        maxTokens: 128_000,
      },
    })
    expect(model.api).toBe('anthropic-messages')
    expect(model.baseUrl).toBe('https://opencode.ai/inference/go/anthropic')
    expect(model.contextWindow).toBe(1_000_000)
  })

  it('refuses a transport Nioma cannot speak instead of posting the wrong body', () => {
    expect(() =>
      buildChannelRunModel({
        channel: { ...gatewayChannel, modelId: 'gemini-4-argon' },
        providerId: 'nioma',
        hasImages: false,
        known: { api: 'google-generative-ai', baseUrl: 'https://opencode.ai/inference/go/google/v1beta' },
      }),
    ).toThrow(/google-generative-ai/)
  })

  it('falls back to the vendor pair when the catalog has no such model', () => {
    const model = buildChannelRunModel({
      channel: { ...gatewayChannel, modelId: 'made-up' },
      providerId: 'nioma',
      hasImages: false,
    })
    expect(model.api).toBe('openai-completions')
    expect(model.baseUrl).toBe('https://opencode.ai/inference/go')
  })

  it('honors an explicit non-default channel baseUrl override (local proxy / mirror)', () => {
    const model = buildChannelRunModel({
      channel: {
        ...gatewayChannel,
        baseUrl: 'http://127.0.0.1:4567/inference/go/openai/v1',
        modelId: 'deepseek-v4.1-flash',
      },
      providerId: 'nioma',
      hasImages: false,
      known: {
        name: 'DeepSeek V4.1 Flash',
        api: 'openai-completions',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        contextWindow: 1_000_000,
        maxTokens: 384_000,
      },
    })
    expect(model.baseUrl).toBe('http://127.0.0.1:4567/inference/go/openai/v1')
    expect(model.api).toBe('openai-completions')
    expect(model.contextWindow).toBe(1_000_000)
  })

  it('never overrides the endpoint for non-gateway vendors', () => {
    const model = buildChannelRunModel({
      channel: { provider: 'deepseek', baseUrl: 'https://proxy.test/v1', modelId: 'deepseek-chat' },
      providerId: 'nioma',
      hasImages: false,
      // A catalog hit still must not move traffic away from the saved endpoint.
      known: { api: 'openai-completions', baseUrl: 'https://api.deepseek.com/v1' },
    })
    expect(model.baseUrl).toBe('https://proxy.test/v1')
  })
})

describe('gateway headers and catalog passthrough', () => {
  it('carries the per-conversation routing header', () => {
    const model = buildChannelRunModel({
      channel: { provider: 'opencode-go', baseUrl: 'https://opencode.ai/inference/go', modelId: 'kimi-k3.1-pro' },
      providerId: 'nioma',
      hasImages: false,
    })
    const registration = buildProviderRegistration(model, 'sk-oc', {
      headers: { 'x-opencode-session': 'sess-7' },
    })
    expect(registration.headers).toEqual({ 'x-opencode-session': 'sess-7' })
  })

  it('omits headers entirely when there are none', () => {
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    expect(buildProviderRegistration(model, 'sk-x', { headers: {} })).not.toHaveProperty('headers')
  })

  it('forwards Pi per-model quirk flags verbatim', () => {
    const model = buildChannelRunModel({ channel, providerId: 'nioma', hasImages: false })
    const compat = { supportsTemperature: false, forceAdaptiveThinking: true }
    const registration = buildProviderRegistration(model, 'sk-x', {
      known: { compat, thinkingLevelMap: { max: 'max' }, inputLimits: { images: {} } },
    })
    expect(registration.models[0]?.compat).toEqual(compat)
    expect(registration.models[0]?.thinkingLevelMap).toEqual({ max: 'max' })
    expect(registration.models[0]?.inputLimits).toEqual({ images: {} })
  })
})

describe('registrationApiKey', () => {
  it('uses the saved key and trims stray whitespace', () => {
    expect(registrationApiKey({ provider: 'deepseek', apiKey: '  sk-live  ' })).toBe('sk-live')
  })

  it('falls back to the placeholder only for vendors that need no key', () => {
    expect(registrationApiKey({ provider: 'ollama' })).toBe(KEYLESS_API_KEY)
    expect(registrationApiKey({ provider: 'openai-compatible' })).toBe(KEYLESS_API_KEY)
    // A cloud vendor with no key stays empty: the send path reports a clear
    // "尚未配置 API Key" instead of silently calling with a placeholder.
    expect(registrationApiKey({ provider: 'deepseek' })).toBe('')
  })
})
