import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'
import { hydrateLastRuns } from './remote/last-run'
import { SessionLog, type SessionLogStorage } from './session-log'

let tempDir: string | null = null

function createLog(): { log: SessionLog; dir: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-log-last-run-'))
  return { log: new SessionLog(tempDir), dir: tempDir }
}

afterEach(() => {
  delete process.env.NIOMA_LAST_RUN_CACHE
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function finish(log: SessionLog, sessionId: string, turnId: string, status: 'done' | 'failed' | 'stopped') {
  log.appendTurnEnd(sessionId, { id: turnId, text: `${turnId} text`, status, changes: [] })
}

/** 缓存快速路径必须与完整折叠（readTurns 最后一轮）逐项一致。 */
function expectMatchesFullRead(log: SessionLog, sessionId: string) {
  const turns = log.readTurns(sessionId)
  const last = turns[turns.length - 1]
  const expected = last && last.id ? { id: last.id, status: last.status } : undefined
  expect(log.readLastRun(sessionId)).toEqual(expected)
}

describe('SessionLog.readLastRun（启动最后轮次缓存）', () => {
  it('matches full fold for plain, interrupted, branched and hidden sequences', () => {
    const { log } = createLog()
    const s = 's1'
    expectMatchesFullRead(log, s)

    log.appendTurnStart(s, 't1', 'one')
    expectMatchesFullRead(log, s)
    expect(log.readLastRun(s)).toEqual({ id: 't1', status: 'interrupted' })

    finish(log, s, 't1', 'done')
    log.appendTurnStart(s, 't2', 'two')
    finish(log, s, 't2', 'failed')
    expectMatchesFullRead(log, s)
    expect(log.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })

    // 分支回 t1：末轮回到 t1，隐藏分支上的 t2 不再可见。
    log.appendBranch(s, 't1', 't2')
    expectMatchesFullRead(log, s)
    expect(log.readLastRun(s)).toEqual({ id: 't1', status: 'done' })

    // 隐藏分支上的轮次结束不影响当前分支。
    finish(log, s, 't2', 'done')
    expectMatchesFullRead(log, s)

    // 新轮次基于 t1 继续，未结束即为中断。
    log.appendTurnStart(s, 't3', 'three')
    expectMatchesFullRead(log, s)
    expect(log.readLastRun(s)).toEqual({ id: 't3', status: 'interrupted' })
    finish(log, s, 't3', 'done')
    expectMatchesFullRead(log, s)

    // 从头回退后没有可见轮次。
    log.appendBranch(s, null, 't3')
    expectMatchesFullRead(log, s)
    expect(log.readLastRun(s)).toBeUndefined()
  })

  it('serves cache without re-reading the session log after restart and stays correct on new appends', () => {
    const { log, dir } = createLog()
    const s = 's2'
    log.appendTurnStart(s, 't1', 'one')
    finish(log, s, 't1', 'done')
    log.appendTurnStart(s, 't2', 'two')
    finish(log, s, 't2', 'failed')
    expect(log.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })
    // 首次计算先留在内存，flush 后才落盘（避免启动期同步写大量文件）。
    expect(existsSync(join(dir, s, 'last-run-cache.json'))).toBe(false)
    expect(log.flushLastRunCaches()).toBe(1)
    expect(existsSync(join(dir, s, 'last-run-cache.json'))).toBe(true)

    // 重启：新实例读取缓存不应触发整份日志解析。
    const restarted = new SessionLog(dir)
    const readSession = vi.spyOn(restarted, 'readSession')
    expect(restarted.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })
    expect(readSession).not.toHaveBeenCalled()

    // 重启后继续追加与分支，缓存保持增量更新且与完整折叠一致。
    restarted.appendTurnStart(s, 't3', 'three')
    finish(restarted, s, 't3', 'done')
    restarted.appendBranch(s, 't1', 't3')
    expect(restarted.readLastRun(s)).toEqual({ id: 't1', status: 'done' })
    expect(readSession).not.toHaveBeenCalled()
    // 再与完整折叠逐项核对（这一步才触发 readSession）。
    expectMatchesFullRead(restarted, s)
  })

  it('hydrates multiple sessions through readLastRun and keeps unreadable sessions isolated', () => {
    const { log, dir } = createLog()
    log.appendTurnStart('a', 't1', 'one')
    finish(log, 'a', 't1', 'done')
    log.appendTurnStart('b', 't2', 'two')
    // 不支持版本的日志应被跳过，不影响其他会话。
    mkdirSync(join(dir, 'bad'), { recursive: true })
    writeFileSync(
      join(dir, 'bad', 'events.jsonl'),
      `${JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION + 1, createdAt: 1 })}\n`,
    )

    const restored = hydrateLastRuns({
      sessionIds: ['a', 'b', 'bad', 'missing'],
      readTurns: (id) => log.readTurns(id),
      readLastRun: (id) => log.readLastRun(id),
    })
    expect(restored.get('a')).toEqual({ id: 't1', status: 'done' })
    expect(restored.get('b')).toEqual({ id: 't2', status: 'interrupted' })
    expect(restored.has('bad')).toBe(false)
    expect(restored.has('missing')).toBe(false)
  })

  it('falls back to full parse and rebuilds when the cache is missing, corrupt or stale', () => {
    const { log, dir } = createLog()
    const s = 's3'
    log.appendTurnStart(s, 't1', 'one')
    finish(log, s, 't1', 'done')
    log.appendTurnStart(s, 't2', 'two')
    finish(log, s, 't2', 'failed')
    const cachePath = join(dir, s, 'last-run-cache.json')
    expect(log.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })
    expect(log.flushLastRunCaches()).toBe(1)
    expect(existsSync(cachePath)).toBe(true)

    // 缓存丢失 → 完整解析并在内存重建，flush 后落盘。
    unlinkSync(cachePath)
    const restarted = new SessionLog(dir)
    expect(restarted.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })
    expect(restarted.flushLastRunCaches()).toBe(1)
    expect(existsSync(cachePath)).toBe(true)

    // 缓存损坏 → 完整解析并在内存重建，flush 后落盘。
    writeFileSync(cachePath, '{broken')
    const afterCorrupt = new SessionLog(dir)
    expect(afterCorrupt.readLastRun(s)).toEqual({ id: 't2', status: 'failed' })
    expect(afterCorrupt.flushLastRunCaches()).toBe(1)
    expect(JSON.parse(readFileSync(cachePath, 'utf8')).visible).toHaveLength(2)

    // 日志被外部改写（带损坏行）→ 大小变化使缓存失效，完整解析忽略损坏行后重建。
    const logPath = join(dir, s, 'events.jsonl')
    writeFileSync(
      logPath,
      `${readFileSync(logPath, 'utf8')}{not-json}\n${JSON.stringify({
        type: 'turn/start',
        turnId: 't3',
        input: 'three',
        at: Date.now(),
      })}\n`,
    )
    const afterAppend = new SessionLog(dir)
    expectMatchesFullRead(afterAppend, s)
    expect(afterAppend.readLastRun(s)).toEqual({ id: 't3', status: 'interrupted' })
    expect(afterAppend.flushLastRunCaches()).toBe(1)
    expect(JSON.parse(readFileSync(cachePath, 'utf8')).visible).toHaveLength(3)
  })

  it('deletes a dirty cache when an end event arrives without its start', () => {
    const { log, dir } = createLog()
    const s = 's4'
    log.appendTurnStart(s, 't1', 'one')
    finish(log, s, 't1', 'done')
    log.readLastRun(s)
    log.flushLastRunCaches()
    const cachePath = join(dir, s, 'last-run-cache.json')
    expect(existsSync(cachePath)).toBe(true)

    log.appendTurnEnd(s, { id: 'ghost', text: 'x', status: 'done', changes: [] })
    expect(existsSync(cachePath)).toBe(false)
    // 回退完整解析仍得到与旧实现一致的结果（孤立终点不成轮次）。
    expect(log.readLastRun(s)).toEqual({ id: 't1', status: 'done' })
  })

  it('supports the rollback switch and leaves encrypted storage on the full-read path', () => {
    const { log, dir } = createLog()
    const s = 's5'
    log.appendTurnStart(s, 't1', 'one')
    finish(log, s, 't1', 'done')

    process.env.NIOMA_LAST_RUN_CACHE = 'off'
    expect(log.readLastRun(s)).toEqual({ id: 't1', status: 'done' })
    expect(existsSync(join(dir, s, 'last-run-cache.json'))).toBe(false)
    delete process.env.NIOMA_LAST_RUN_CACHE

    // 加密/自定义存储后端：走 readText 全量读取，不写明文缓存文件。
    const text = readFileSync(join(dir, s, 'events.jsonl'), 'utf8')
    const storage: SessionLogStorage = {
      readText: (id) => (id === s ? text : null),
      appendEvent: () => {},
      readThinking: () => null,
      writeThinking: () => {},
      dirFor: (id) => join(dir, id),
    }
    const encrypted = new SessionLog(dir, storage)
    expect(encrypted.readLastRun(s)).toEqual({ id: 't1', status: 'done' })
    expect(existsSync(join(dir, s, 'last-run-cache.json'))).toBe(false)
  })
})
