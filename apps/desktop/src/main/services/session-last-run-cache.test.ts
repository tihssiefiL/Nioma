import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LAST_RUN_CACHE_VERSION,
  applyLastRunEvent,
  cacheFromTurns,
  lastRunCacheMatches,
  lastRunOfVisible,
  readLastRunCache,
  writeLastRunCache,
  type LastRunCacheEntry,
} from './session-last-run-cache'

const stat = { size: 100, mtimeMs: 1234.5, ino: 9 }

function entry(turns: Array<{ id: string; status: 'done' | 'failed' | 'interrupted' }> = []): LastRunCacheEntry {
  return cacheFromTurns(turns, stat)
}

describe('session-last-run-cache', () => {
  it('writes and reads the cache atomically', () => {
    let dir: string | null = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'nioma-lr-cache-'))
      mkdirSync(join(dir, 's'), { recursive: true })
      const path = join(dir, 's', 'last-run-cache.json')
      const value = entry([
        { id: 't1', status: 'done' },
        { id: 't2', status: 'failed' },
      ])
      writeLastRunCache(path, value)
      expect(readLastRunCache(path)).toEqual(value)
      expect(JSON.parse(readFileSync(path, 'utf8')).version).toBe(LAST_RUN_CACHE_VERSION)
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects corrupt, truncated, wrong-version and malformed caches', () => {
    let dir: string | null = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'nioma-lr-cache-'))
      const path = join(dir, 'cache.json')
      const good = JSON.stringify(entry([{ id: 't1', status: 'done' }]))

      writeFileSync(path, 'not-json')
      expect(readLastRunCache(path)).toBeUndefined()

      writeFileSync(path, good.slice(0, 20))
      expect(readLastRunCache(path)).toBeUndefined()

      writeFileSync(path, JSON.stringify({ ...JSON.parse(good), version: 99 }))
      expect(readLastRunCache(path)).toBeUndefined()

      writeFileSync(path, JSON.stringify({ ...JSON.parse(good), visible: [{ id: 't1', status: 'running' }] }))
      expect(readLastRunCache(path)).toBeUndefined()

      writeFileSync(path, JSON.stringify({ ...JSON.parse(good), seen: [1] }))
      expect(readLastRunCache(path)).toBeUndefined()

      expect(readLastRunCache(join(dir, 'missing.json'))).toBeUndefined()
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects log rewrites by size, mtime or inode', () => {
    const cache = entry([{ id: 't1', status: 'done' }])
    expect(lastRunCacheMatches(cache, stat)).toBe(true)
    expect(lastRunCacheMatches(cache, { ...stat, size: 101 })).toBe(false)
    expect(lastRunCacheMatches(cache, { ...stat, mtimeMs: 1234.6 })).toBe(false)
    expect(lastRunCacheMatches(cache, { ...stat, ino: 10 })).toBe(false)
    // inode 在老文件系统上可能为 0，此时只比较大小与 mtime。
    expect(lastRunCacheMatches(cache, { ...stat, ino: 0 })).toBe(true)
  })

  it('folds start/end/branch events like foldSessionEvents', () => {
    const cache = entry()
    expect(applyLastRunEvent(cache, { type: 'turn/start', turnId: 'a' })).toBe('updated')
    expect(lastRunOfVisible(cache.visible)).toEqual({ id: 'a', status: 'interrupted' })

    expect(applyLastRunEvent(cache, { type: 'turn/end', turnId: 'a', status: 'done' })).toBe('updated')
    expect(lastRunOfVisible(cache.visible)).toEqual({ id: 'a', status: 'done' })

    expect(applyLastRunEvent(cache, { type: 'turn/start', turnId: 'b' })).toBe('updated')
    expect(applyLastRunEvent(cache, { type: 'turn/end', turnId: 'b', status: 'failed' })).toBe('updated')
    expect(lastRunOfVisible(cache.visible)).toEqual({ id: 'b', status: 'failed' })

    expect(applyLastRunEvent(cache, { type: 'turn/start', turnId: 'c' })).toBe('updated')
    // 分支回 a：可见轮次只剩 a，状态保持 done。
    expect(applyLastRunEvent(cache, { type: 'turn/branch', fromTurnId: 'a' })).toBe('updated')
    expect(cache.visible).toEqual([{ id: 'a', status: 'done' }])

    // 重复 start 同 id 不再追加（与 fold 的 seen 一致）。
    expect(applyLastRunEvent(cache, { type: 'turn/start', turnId: 'a' })).toBe('unchanged')
    expect(cache.visible).toEqual([{ id: 'a', status: 'done' }])

    // 隐藏分支上的轮次结束不影响当前分支。
    expect(applyLastRunEvent(cache, { type: 'turn/end', turnId: 'b', status: 'done' })).toBe('unchanged')
    expect(cache.visible).toEqual([{ id: 'a', status: 'done' }])

    // 无关事件不改动状态。
    expect(applyLastRunEvent(cache, { type: 'interaction/settled', turnId: 'a' })).toBe('unchanged')
    expect(applyLastRunEvent(cache, { type: 'turn/revert', turnId: 'a' })).toBe('unchanged')

    // 从头回退清空可见轮次。
    expect(applyLastRunEvent(cache, { type: 'turn/branch', fromTurnId: null })).toBe('updated')
    expect(cache.visible).toEqual([])
    expect(lastRunOfVisible(cache.visible)).toBeUndefined()

    // 分支基准不可见时忽略。
    expect(applyLastRunEvent(cache, { type: 'turn/branch', fromTurnId: 'missing' })).toBe('unchanged')
  })

  it('marks unknown or out-of-order events dirty so the cache is rebuilt', () => {
    const cache = entry([{ id: 'a', status: 'done' }])
    expect(applyLastRunEvent(cache, { type: 'turn/end', turnId: 'unknown', status: 'done' })).toBe('dirty')
    expect(applyLastRunEvent(cache, { type: 'turn/start', turnId: '' })).toBe('dirty')
    expect(applyLastRunEvent(cache, { type: 'turn/end', turnId: 'a', status: 'running' })).toBe('dirty')
    expect(applyLastRunEvent(cache, { type: 'turn/branch', fromTurnId: 7 })).toBe('dirty')
  })
})
