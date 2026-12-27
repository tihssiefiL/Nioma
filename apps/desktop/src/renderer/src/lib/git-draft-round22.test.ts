import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  GIT_DRAFT_STORAGE_KEY,
  clearGitCommitDraft,
  flushGitCommitDrafts,
  readGitCommitDraft,
  resetGitCommitDraftCacheForTests,
  writeGitCommitDraft,
} from './git-draft'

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
  delete (globalThis as { window?: unknown }).window
})

describe('git drafts main-process bridge (round22)', () => {
  it('migrates legacy localStorage drafts to controlled storage and clears plaintext key', () => {
    store.setItem(
      GIT_DRAFT_STORAGE_KEY,
      JSON.stringify({ p1: { message: 'legacy draft', stageAll: true, amend: false } }),
    )
    const drafts = new Map<string, unknown>()
    const api = {
      getAll: vi.fn(() => Object.fromEntries(drafts)),
      set: vi.fn((projectId: string, draft: unknown) => {
        if (draft === null) drafts.delete(projectId)
        else drafts.set(projectId, draft)
      }),
    }
    ;(globalThis as { window?: unknown }).window = { nioma: { gitDrafts: api } }
    expect(readGitCommitDraft('p1')).toEqual({ message: 'legacy draft', stageAll: true, amend: false })
    expect(api.set).toHaveBeenCalledWith('p1', { message: 'legacy draft', stageAll: true, amend: false })
    expect(store.getItem(GIT_DRAFT_STORAGE_KEY)).toBeNull()

    writeGitCommitDraft('p2', { message: 'new draft', stageAll: false, amend: true })
    flushGitCommitDrafts()
    expect(api.set).toHaveBeenCalledWith('p2', { message: 'new draft', stageAll: false, amend: true })
    expect(store.getItem(GIT_DRAFT_STORAGE_KEY)).toBeNull()

    clearGitCommitDraft('p1')
    flushGitCommitDrafts()
    expect(api.set).toHaveBeenCalledWith('p1', null)
  })
})
