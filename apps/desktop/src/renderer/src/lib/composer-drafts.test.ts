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
    expect(composerDraftKey('sess-1', 'general')).toBe('sess-1')
    expect(composerDraftKey('sess-1', 'project', 'p1')).toBe('sess-1')
  })

  it('keys a not-yet-created conversation by scope; project drafts are per project', () => {
    expect(composerDraftKey(null, 'general')).toBe(newDraftKey('general'))
    expect(newDraftKey('general')).not.toBe(newDraftKey('project', 'p1'))
    expect(newDraftKey('project', 'p1')).not.toBe(newDraftKey('project', 'p2'))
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
    // 旧键 `new:agent` 的内容并入了新的通用桶（旧记录仍保留）。
    expect(drafts).toEqual({
      'new:agent': '先写后建会话',
      'new:general': '先写后建会话',
      'sess-1': '半截草稿',
    })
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

  it('preserves a 500k paste without silent truncation (limit is 1M)', () => {
    const saved: Array<[string, string]> = []
    const writer = createDraftWriter((key, text) => saved.push([key, text]))
    const huge = '长'.repeat(500_000)
    writer.write('new:project:p1', huge)
    writer.write('sess-other', '另一个会话草稿')
    writer.flush()
    expect(saved).toEqual([
      ['new:project:p1', huge],
      ['sess-other', '另一个会话草稿'],
    ])
    expect(saved[0]?.[1].length).toBe(500_000)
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
