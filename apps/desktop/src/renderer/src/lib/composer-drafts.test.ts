import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_DRAFT_CHARS, type UiBootstrap } from '@nioma/protocol'
import {
  DRAFT_FLUSH_DELAY_MS,
  composerDraftKey,
  createDraftWriter,
  flushDrafts,
  initialDrafts,
  newDraftKey,
  persistDraft,
} from './composer-drafts'

describe('composerDraftKey', () => {
  it('keys an existing conversation by its session id', () => {
    expect(composerDraftKey('sess-1', 'agent')).toBe('sess-1')
    expect(composerDraftKey('sess-1', 'chat')).toBe('sess-1')
  })

  it('keeps a not-yet-created conversation per mode', () => {
    expect(composerDraftKey(null, 'agent')).toBe(newDraftKey('agent'))
    expect(composerDraftKey(null, 'chat')).toBe(newDraftKey('chat'))
    expect(newDraftKey('agent')).not.toBe(newDraftKey('chat'))
  })
})

describe('initialDrafts', () => {
  it('copies what the preload bootstrap brought down', () => {
    const boot: UiBootstrap = {
      theme: 'dark',
      resolved: 'dark',
      composerDrafts: { 'new:agent': '先写后建会话', 'sess-1': '半截草稿' },
    }
    const drafts = initialDrafts(boot)
    expect(drafts).toEqual({ 'new:agent': '先写后建会话', 'sess-1': '半截草稿' })
    // 拿到的是副本：渲染层改动不该回写 bootstrap 对象。
    drafts['sess-1'] = 'changed'
    expect(boot.composerDrafts?.['sess-1']).toBe('半截草稿')
  })

  it('is empty when there is no bootstrap (tests, plain browser)', () => {
    expect(initialDrafts(undefined)).toEqual({})
    expect(initialDrafts({ theme: 'dark', resolved: 'dark' })).toEqual({})
  })
})

describe('createDraftWriter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces continuous typing into one write per bucket', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    writer.write('sess-1', 'h')
    writer.write('sess-1', 'he')
    writer.write('sess-1', 'hello')
    expect(saved).toEqual([])
    vi.advanceTimersByTime(DRAFT_FLUSH_DELAY_MS)
    expect(saved).toEqual([['sess-1', 'hello']])
  })

  it('keeps buckets separate and writes the latest value of each', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    writer.write('new:agent', 'agent 草稿')
    writer.write('sess-9', 'chat 草稿')
    writer.write('sess-9', 'chat 草稿改')
    vi.advanceTimersByTime(DRAFT_FLUSH_DELAY_MS)
    expect(saved).toEqual([
      ['new:agent', 'agent 草稿'],
      ['sess-9', 'chat 草稿改'],
    ])
  })

  it('passes an empty string through so main can delete the bucket', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    writer.write('sess-1', '')
    vi.advanceTimersByTime(DRAFT_FLUSH_DELAY_MS)
    expect(saved).toEqual([['sess-1', '']])
  })

  it('flushes immediately on demand and does not write twice', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    writer.write('sess-1', 'closed right away')
    writer.flush()
    expect(saved).toEqual([['sess-1', 'closed right away']])
    vi.advanceTimersByTime(DRAFT_FLUSH_DELAY_MS * 4)
    expect(saved).toHaveLength(1)
  })

  it('truncates a paste that exceeds the stored limit', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    writer.write('sess-1', 'x'.repeat(MAX_DRAFT_CHARS + 500))
    writer.flush()
    expect(saved[0]?.[1].length).toBe(MAX_DRAFT_CHARS)
  })
})

describe('persistDraft without a preload bridge', () => {
  it('is a silent no-op instead of throwing', () => {
    expect(() => {
      persistDraft('new:agent', '没有主进程也要能打字')
      flushDrafts()
    }).not.toThrow()
  })
})
