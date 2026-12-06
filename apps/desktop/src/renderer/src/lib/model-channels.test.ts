import { describe, expect, it } from 'vitest'
import type { ChannelPublic } from '@nioma/protocol'
import {
  expandModelOptions,
  filterGroups,
  findSelectedOption,
  flattenGroups,
  groupModelOptions,
  matchesModelQuery,
  modelOptionKey,
  providerInitial,
} from './model-channels'

function channel(overrides: Partial<ChannelPublic>): ChannelPublic {
  return {
    id: 'c1',
    provider: 'deepseek',
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-flash'],
    hasApiKey: true,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

describe('model options', () => {
  it('expands one row per model, keeping channels addressable', () => {
    const options = expandModelOptions([
      channel({ id: 'a', models: ['deepseek-flash', 'deepseek-v4-pro'] }),
      channel({ id: 'b', label: '备用', models: ['deepseek-flash'] }),
    ])

    expect(options).toHaveLength(3)
    expect(options.map((option) => option.modelId)).toEqual([
      'deepseek-flash',
      'deepseek-v4-pro',
      'deepseek-flash',
    ])
    // Same model id on two channels must stay two distinct rows.
    expect(new Set(options.map((option) => option.key)).size).toBe(3)
    expect(options[1]?.channel.id).toBe('a')
    expect(options[2]?.channel.id).toBe('b')
  })

  it('builds a stable key from channel and model', () => {
    expect(modelOptionKey('c1', 'm1')).toBe('c1::m1')
  })

  it('skips channels that expose no models instead of rendering a blank row', () => {
    expect(expandModelOptions([channel({ models: [] })])).toHaveLength(0)
  })
})

describe('grouping and search', () => {
  const options = expandModelOptions([
    channel({ id: 'a', provider: 'openai', label: 'OpenAI 主号', models: ['gpt-4.1', 'gpt-4.1-mini'] }),
    channel({ id: 'b', provider: 'deepseek', label: 'DeepSeek', models: ['deepseek-flash'] }),
    channel({ id: 'c', provider: 'openai', label: 'OpenAI 备用', models: ['o4-mini'] }),
  ])

  it('groups rows by provider in first-appearance order', () => {
    const groups = groupModelOptions(options)
    expect(groups.map((group) => group.provider)).toEqual(['openai', 'deepseek'])
    expect(groups[0]?.label).toBe('OpenAI')
    expect(groups[0]?.options.map((option) => option.channel.id)).toEqual(['a', 'a', 'c'])
  })

  it('matches model id, channel label and provider name case-insensitively', () => {
    const option = options[1]! // gpt-4.1-mini on OpenAI 主号
    expect(matchesModelQuery(option, 'MINI')).toBe(true)
    expect(matchesModelQuery(option, '主号')).toBe(true)
    expect(matchesModelQuery(option, 'openai')).toBe(true)
    expect(matchesModelQuery(option, 'claude')).toBe(false)
    expect(matchesModelQuery(option, '   ')).toBe(true)
  })

  it('drops empty groups while searching and keeps keyboard order stable', () => {
    const groups = groupModelOptions(options)
    const filtered = filterGroups(groups, 'mini')

    // Both matches live in the same provider group; the deepseek row is gone.
    expect(filtered).toHaveLength(1)
    expect(filtered[0]?.provider).toBe('openai')
    expect(flattenGroups(filtered).map((option) => option.modelId)).toEqual([
      'gpt-4.1-mini',
      'o4-mini',
    ])
    expect(filterGroups(groups, '')).toEqual(groups)
    expect(filterGroups(groups, 'nothing')).toEqual([])
  })

  it('finds the selected row and tolerates a missing model', () => {
    expect(findSelectedOption(options, 'a', 'gpt-4.1-mini')?.modelId).toBe('gpt-4.1-mini')
    // Unknown model: fall back to the channel's first row so the trigger still
    // shows something sane.
    expect(findSelectedOption(options, 'a', 'gone-model')?.modelId).toBe('gpt-4.1')
    expect(findSelectedOption(options, null, null)).toBeNull()
    expect(findSelectedOption(options, 'missing', 'x')).toBeNull()
  })
})

describe('provider badges', () => {
  it('uses a short badge instead of external logo assets', () => {
    expect(providerInitial('deepseek')).toBe('D')
    expect(providerInitial('openai')).toBe('O')
    expect(providerInitial('anthropic')).toBe('A')
    expect(providerInitial('zhipu')).toBe('智')
    expect(providerInitial('openai-compatible')).toBe('＋')
    expect(providerInitial('opencode-go')).toBe('G')
  })
})
