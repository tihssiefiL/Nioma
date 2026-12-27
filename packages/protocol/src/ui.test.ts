import { describe, expect, it } from 'vitest'
import { clampUiScale, DEFAULT_UI_SCALE, isUiScale, MAX_UI_SCALE, MIN_UI_SCALE } from './ui'

describe('ui scale', () => {
  it('ships a default above 100 so the stock UI is slightly larger', () => {
    expect(DEFAULT_UI_SCALE).toBeGreaterThan(100)
    expect(isUiScale(DEFAULT_UI_SCALE)).toBe(true)
  })

  it('accepts whole percentages inside the allowed range only', () => {
    expect(isUiScale(MIN_UI_SCALE)).toBe(true)
    expect(isUiScale(MAX_UI_SCALE)).toBe(true)
    expect(isUiScale(MIN_UI_SCALE - 5)).toBe(false)
    expect(isUiScale(MAX_UI_SCALE + 5)).toBe(false)
    expect(isUiScale(110.5)).toBe(false)
    expect(isUiScale('110')).toBe(false)
    expect(isUiScale(Number.NaN)).toBe(false)
  })

  it('clamps into range and falls back to the default for garbage', () => {
    expect(clampUiScale(10)).toBe(MIN_UI_SCALE)
    expect(clampUiScale(500)).toBe(MAX_UI_SCALE)
    expect(clampUiScale(112.4)).toBe(112)
    expect(clampUiScale(Number.NaN)).toBe(DEFAULT_UI_SCALE)
  })
})

describe('composer drafts', () => {
  it('accepts session ids and the two new-conversation buckets', async () => {
    const { isComposerDraftKey } = await import('./ui')
    expect(isComposerDraftKey('3f2b8c1e-9d47-4a52-8f0d-1c2b3a4d5e6f')).toBe(true)
    expect(isComposerDraftKey('new:agent')).toBe(true)
    expect(isComposerDraftKey('new:chat')).toBe(true)
    expect(isComposerDraftKey('new:general')).toBe(true)
    expect(isComposerDraftKey('new:project:p-1')).toBe(true)
    expect(isComposerDraftKey('new:project:')).toBe(false)
    expect(isComposerDraftKey('new:other')).toBe(false)
    expect(isComposerDraftKey('../../etc/passwd')).toBe(false)
    expect(isComposerDraftKey('')).toBe(false)
    expect(isComposerDraftKey(42)).toBe(false)
  })

  it('drops junk keys, non-string values and empty text', async () => {
    const { sanitizeComposerDrafts } = await import('./ui')
    expect(sanitizeComposerDrafts(null)).toEqual({})
    expect(sanitizeComposerDrafts(['new:agent'])).toEqual({})
    expect(
      sanitizeComposerDrafts({
        'new:agent': '还没发出去',
        'bad key': 'x',
        'sess-1': 42,
        'sess-2': '',
      }),
    ).toEqual({ 'new:agent': '还没发出去' })
  })

  it('truncates over-long drafts instead of dropping them', async () => {
    const { sanitizeComposerDrafts, MAX_DRAFT_CHARS } = await import('./ui')
    const drafts = sanitizeComposerDrafts({ 'sess-1': 'x'.repeat(MAX_DRAFT_CHARS + 20) })
    expect(drafts['sess-1']?.length).toBe(MAX_DRAFT_CHARS)
  })

  it('caps how many buckets one workspace keeps', async () => {
    const { sanitizeComposerDrafts, MAX_DRAFT_BUCKETS } = await import('./ui')
    const input: Record<string, string> = {}
    for (let index = 0; index < MAX_DRAFT_BUCKETS + 5; index += 1) input[`sess-${index}`] = 'x'
    expect(Object.keys(sanitizeComposerDrafts(input)).length).toBe(MAX_DRAFT_BUCKETS)
  })
})
