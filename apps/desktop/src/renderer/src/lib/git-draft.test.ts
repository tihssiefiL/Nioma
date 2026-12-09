import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  GIT_DRAFT_STORAGE_KEY,
  MAX_GIT_DRAFT_CHARS,
  clearGitCommitDraft,
  flushGitCommitDrafts,
  readGitCommitDraft,
  resetGitCommitDraftCacheForTests,
  sanitizeGitCommitDrafts,
  writeGitCommitDraft,
} from './git-draft'

/** 最小 Storage 实现：node 测试环境没有 localStorage。 */
class MemoryStorage {
  private readonly map = new Map<string, string>()

  get length(): number {
    return this.map.size
  }

  clear(): void {
    this.map.clear()
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }

  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }

  removeItem(key: string): void {
    this.map.delete(key)
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
}

let store: MemoryStorage

beforeEach(() => {
  store = new MemoryStorage()
  Object.defineProperty(globalThis, 'localStorage', { value: store, configurable: true })
  resetGitCommitDraftCacheForTests()
})

afterEach(() => {
  resetGitCommitDraftCacheForTests()
  delete (globalThis as { localStorage?: unknown }).localStorage
})

describe('sanitizeGitCommitDrafts', () => {
  it('drops malformed entries and truncates long messages', () => {
    const cleaned = sanitizeGitCommitDrafts({
      a: { message: 'feat: x', stageAll: false, amend: false },
      b: { message: 42, stageAll: false, amend: false },
      c: { message: 'x'.repeat(MAX_GIT_DRAFT_CHARS + 10), stageAll: true, amend: false },
      d: { message: '', stageAll: false, amend: false },
      e: null,
    })
    expect(Object.keys(cleaned)).toEqual(['a', 'c'])
    expect(cleaned.a?.message).toBe('feat: x')
    expect(cleaned.c?.message).toHaveLength(MAX_GIT_DRAFT_CHARS)
    // 只有勾选没有文字的草稿仍有意义（记住「提交全部改动」）。
    expect(cleaned.c?.stageAll).toBe(true)
  })

  it('returns an empty map for junk', () => {
    expect(sanitizeGitCommitDrafts(null)).toEqual({})
    expect(sanitizeGitCommitDrafts('nope')).toEqual({})
  })
})

describe('git commit drafts', () => {
  it('round-trips one draft per project', () => {
    writeGitCommitDraft('p1', { message: 'feat: 一', stageAll: true, amend: false })
    writeGitCommitDraft('p2', { message: 'fix: 二', stageAll: false, amend: true })
    flushGitCommitDrafts()

    expect(readGitCommitDraft('p1')).toEqual({ message: 'feat: 一', stageAll: true, amend: false })
    expect(readGitCommitDraft('p2')).toEqual({ message: 'fix: 二', stageAll: false, amend: true })
    expect(readGitCommitDraft('missing')).toBeNull()
    expect(JSON.parse(store.getItem(GIT_DRAFT_STORAGE_KEY) ?? '{}')).toHaveProperty('p1')
  })

  it('keeps drafts on disk so a remount can restore them', () => {
    writeGitCommitDraft('p1', { message: 'feat: 保留', stageAll: false, amend: false })
    flushGitCommitDrafts()

    // 模拟组件卸载：清掉内存缓存，下一次读取只能来自存储。
    resetGitCommitDraftCacheForTests()
    expect(readGitCommitDraft('p1')?.message).toBe('feat: 保留')
  })

  it('deletes the bucket when nothing is left to remember', () => {
    writeGitCommitDraft('p1', { message: 'feat: x', stageAll: false, amend: false })
    flushGitCommitDrafts()
    writeGitCommitDraft('p1', { message: '', stageAll: false, amend: false })
    flushGitCommitDrafts()

    expect(readGitCommitDraft('p1')).toBeNull()
    expect(store.getItem(GIT_DRAFT_STORAGE_KEY)).toBeNull()
  })

  it('clears a draft explicitly after a successful commit', () => {
    writeGitCommitDraft('p1', { message: 'feat: x', stageAll: true, amend: false })
    clearGitCommitDraft('p1')
    flushGitCommitDrafts()

    expect(readGitCommitDraft('p1')).toBeNull()
  })
})
