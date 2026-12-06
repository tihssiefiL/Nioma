import { describe, expect, it } from 'vitest'
import {
  CHANNEL_VENDORS,
  isProviderType,
  pickChannelModel,
  PROVIDER_TYPES,
  providerApi,
  providerLabel,
  providerRequiresKey,
  type ProviderType,
} from './channel'

describe('channel vendor table', () => {
  it('gives every vendor a label and a transport protocol', () => {
    for (const vendor of Object.values(CHANNEL_VENDORS)) {
      expect(vendor.label.trim().length).toBeGreaterThan(0)
      expect(['openai-completions', 'anthropic-messages']).toContain(vendor.api)
    }
  })

  it('prefills an endpoint for built-in vendors and leaves compatible ones blank', () => {
    for (const [key, vendor] of Object.entries(CHANNEL_VENDORS) as Array<
      [ProviderType, (typeof CHANNEL_VENDORS)[ProviderType]]
    >) {
      if (vendor.kind === 'builtin') {
        expect(vendor.baseUrl, `${key} 缺少默认 Base URL`).not.toBe('')
      } else {
        expect(vendor.baseUrl, `${key} 不应预填 Base URL`).toBe('')
        expect(vendor.modelId, `${key} 不应预填模型`).toBe('')
      }
    }
  })

  it('lists built-in vendors before the compatibility modes', () => {
    const kinds = PROVIDER_TYPES.map((provider) => CHANNEL_VENDORS[provider].kind)
    expect(kinds.indexOf('compatible')).toBeGreaterThan(0)
    expect(kinds.slice(kinds.indexOf('compatible')).every((kind) => kind === 'compatible')).toBe(
      true,
    )
    expect(new Set(PROVIDER_TYPES).size).toBe(PROVIDER_TYPES.length)
  })

  it('maps both protocol families to their transport', () => {
    expect(providerApi('anthropic')).toBe('anthropic-messages')
    expect(providerApi('anthropic-compatible')).toBe('anthropic-messages')
    expect(providerApi('deepseek')).toBe('openai-completions')
    expect(providerApi('openai-compatible')).toBe('openai-completions')
    // Unknown values must stay runnable instead of throwing mid-run.
    expect(providerApi('retired-vendor')).toBe('openai-completions')
  })

  it('only demands a key from vendors that need one', () => {
    expect(providerRequiresKey('deepseek')).toBe(true)
    expect(providerRequiresKey('ollama')).toBe(false)
    expect(providerRequiresKey('openai-compatible')).toBe(false)
    expect(providerRequiresKey('anthropic-compatible')).toBe(false)
    expect(providerRequiresKey('retired-vendor')).toBe(true)
  })

  it('marks gateway vendors and keeps their fallback transport runnable', () => {
    const gateways = PROVIDER_TYPES.filter((provider) => CHANNEL_VENDORS[provider].gateway)
    expect(gateways).toContain('opencode-go')
    for (const provider of gateways) {
      // The fallback pair must still be a transport Nioma can speak, so an
      // unknown gateway model degrades instead of crashing.
      expect(['openai-completions', 'anthropic-messages']).toContain(
        CHANNEL_VENDORS[provider].api,
      )
    }
    expect(CHANNEL_VENDORS['deepseek'].gateway).toBeUndefined()
  })

  it('offers OpenCode Go model suggestions that include its default model', () => {
    const vendor = CHANNEL_VENDORS['opencode-go']
    expect(vendor.label).toBe('OpenCode Go')
    expect(vendor.kind).toBe('builtin')
    expect(vendor.requiresKey).toBe(true)
    expect(vendor.sessionHeader).toBe('x-opencode-session')
    expect(vendor.modelSuggestions?.length).toBeGreaterThan(0)
    expect(vendor.modelSuggestions).toContain(vendor.modelId)
  })

  it('recognises saved values and falls back to the raw id for labels', () => {
    expect(isProviderType('openai-compatible')).toBe(true)
    expect(isProviderType('custom')).toBe(false)
    expect(providerLabel('zhipu')).toBe('智谱 GLM')
    expect(providerLabel('custom')).toBe('custom')
  })

  it('picks the requested model, or the channel default when it is gone', () => {
    expect(pickChannelModel(['a', 'b'], 'b')).toBe('b')
    // A model removed from the channel must not leave a dangling selection.
    expect(pickChannelModel(['a', 'b'], 'gone')).toBe('a')
    expect(pickChannelModel(['a'], undefined)).toBe('a')
    expect(pickChannelModel([], 'a')).toBe('')
  })
})
