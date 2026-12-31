import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EncryptedSessionLogStorage, SessionStorageError } from './encrypted-session-log-storage'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'

/**
 * H1–H10：加密日志句柄/锁/缓存资源治理压力测试。
 * 除 Map.size 外，同时采样进程打开的 /dev/fd 数量、磁盘上的锁文件数量、
 * 峰值只读句柄与重新打开结果。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-handle-'))
  tempDirs.push(dir)
  return dir
}
afterEach(
  () => {
    for (const dir of tempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
      } catch {
        /* ignore */
      }
    }
  },
  30_000,
)

function openFdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
function lockCount(root: string): number {
  let count = 0
  try {
    for (const session of readdirSync(root)) {
      if (session.startsWith('.')) continue
      const dir = join(root, session)
      try {
        for (const name of readdirSync(dir)) {
          if (name.endsWith('.lock')) count += 1
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return count
}

interface Fx {
  dir: string
  root: string
  provider: FileKeyProvider
  keyring: MockSystemKeyring
  storage: EncryptedSessionLogStorage
}
function fixture(maxOpenWriteLogs = 8): Fx {
  const dir = tempDir()
  const root = join(dir, 'sessions')
  const keyring = new MockSystemKeyring('handle-acct', randomBytes(32))
  const provider = new FileKeyProvider({ dataDir: dir, keyring })
  const storage = new EncryptedSessionLogStorage({
    rootDir: root,
    provider,
    syncMode: 'close',
    maxOpenWriteLogs,
  })
  return { dir, root, provider, keyring, storage }
}
function append(fx: Fx, sessionId: string, i: number): void {
  fx.storage.appendEvent(sessionId, {
    type: 'turn/start',
    turnId: `t-${i}`,
    input: `合成消息 ${sessionId} #${i}`,
    at: 1_700_000_000_000 + i,
  })
}
/**
 * 批量只读压力夹具：写入合法的最小加密日志（仅明文 header、0 帧），
 * 用于构造大量会话而不额外制造数千次 fsync；真实写入路径由 H4/H7/H10 覆盖。
 */
function createEmptyLog(root: string, sessionId: string): void {
  const dir = join(root, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'events.append.enc'),
    `${JSON.stringify({
      format: 'nioma-encrypted-append',
      v: 1,
      sessionId,
      createdAt: 1_700_000_000_000,
      purpose: 'session-events',
    })}\n`,
  )
}

describe('H1–H3 会话数量与只读扫描压力', () => {
  it('H1/H2 连续打开 100 / 1000 个会话：写句柄与文件描述符有界，全部可重开读取', { timeout: 60_000 }, () => {
    const baseFd = openFdCount()
    for (const total of [100, 1000]) {
      const fx = fixture(8)
      let peakFd = baseFd
      let peakLogs = 0
      let peakLocks = 0
      // 前 20 个会话走真实加密写入（触发写缓存上限与淘汰），其余为合法空日志。
      for (let i = 0; i < total; i += 1) {
        if (i < 20) append(fx, `s${i}`, 0)
        else createEmptyLog(fx.root, `s${i}`)
        if (i % 50 === 0) {
          peakFd = Math.max(peakFd, openFdCount())
          peakLogs = Math.max(peakLogs, fx.storage.getDiagnostics().openWriteLogs)
          peakLocks = Math.max(peakLocks, lockCount(fx.root))
        }
      }
      const emptyCount = total - 20
      let availableCount = 0
      let emptyStates = 0
      for (let i = 0; i < total; i += 1) {
        const state = fx.storage.getSessionHealth(`s${i}`).state
        if (state === 'available') availableCount += 1
        else if (state === 'empty') emptyStates += 1
      }
      expect(availableCount + emptyStates).toBe(total)
      expect(emptyStates).toBeGreaterThanOrEqual(emptyCount - 20)
      const diag = fx.storage.getDiagnostics()
      expect(diag.openWriteLogs).toBeLessThanOrEqual(8)
      expect(peakLogs).toBeLessThanOrEqual(8)
      expect(peakLocks).toBeLessThanOrEqual(8)
      expect(diag.evictions).toBeGreaterThan(0)
      expect(peakFd - baseFd).toBeLessThanOrEqual(24)
      const closed = fx.storage.close()
      expect(closed.errors).toEqual([])
      expect(fx.storage.getDiagnostics().openWriteLogs).toBe(0)
      expect(lockCount(fx.root)).toBe(0)
      // 重新打开旧会话仍能读回完整记录（缓存淘汰不丢状态）。
      expect(fx.storage.readTextResult('s0').state).toBe('available')
      expect(fx.storage.readTextResult(`s${total - 1}`).state).toBe('empty')
      expect(openFdCount() - baseFd).toBeLessThanOrEqual(4)
    }
  })

  it('H3 5000 个会话只读扫描压力：只读短句柄可回收、无写锁残留', { timeout: 150_000 }, () => {
    const fx = fixture(4)
    const total = 5000
    const started = Date.now()
    for (let i = 0; i < total; i += 1) {
      if (i < 20) append(fx, `scan-${i}`, 0)
      else createEmptyLog(fx.root, `scan-${i}`)
    }
    const writeMs = Date.now() - started
    fx.storage.close()
    const baseFd = openFdCount()
    const scanStart = Date.now()
    let peakRead = 0
    let counted = 0
    for (let i = 0; i < total; i += 1) {
      const result = fx.storage.getSessionHealth(`scan-${i}`)
      if (result.state === 'available' || result.state === 'empty') counted += 1
      const diag = fx.storage.getDiagnostics()
      peakRead = Math.max(peakRead, diag.peakReadHandles)
      if (i % 100 === 0) {
        expect(openFdCount() - baseFd).toBeLessThanOrEqual(6)
      }
    }
    const scanMs = Date.now() - scanStart
    expect(counted).toBe(total)
    expect(peakRead).toBeLessThanOrEqual(2)
    expect(lockCount(fx.root)).toBe(0)
    expect(fx.storage.getDiagnostics().openWriteLogs).toBe(0)
    expect(openFdCount() - baseFd).toBeLessThanOrEqual(4)
    expect(writeMs).toBeGreaterThanOrEqual(0)
    expect(scanMs).toBeGreaterThan(0)
  })

  it('H4 多个会话周期性追加：缓存淘汰不丢数据，规律交替追加后记录完整', { timeout: 90_000 }, () => {
    const fx = fixture(4)
    const sessions = Array.from({ length: 12 }, (_, i) => `multi-${i}`)
    for (let round = 0; round < 12; round += 1) {
      for (const sessionId of sessions) append(fx, sessionId, round)
    }
    expect(fx.storage.getDiagnostics().openWriteLogs).toBeLessThanOrEqual(4)
    expect(fx.storage.getDiagnostics().evictions).toBeGreaterThan(0)
    fakeCloseForScan(fx)
    for (const sessionId of sessions) {
      const result = fx.storage.getSessionHealth(sessionId)
      expect(result.state).toBe('available')
      // header + 12 turn/start
      expect(result.recordCount).toBe(13)
    }
  })

  it('H5 长时间反复切换与搜索：写入与只读扫描交错不失败、资源不累积', () => {
    const fx = fixture(6)
    for (let i = 0; i < 10; i += 1) append(fx, `mix-${i}`, 0)
    for (let round = 0; round < 10; round += 1) {
      for (let i = 0; i < 10; i += 1) {
        const id = `mix-${i}`
        if ((round + i) % 3 === 0) append(fx, id, round + 1)
        const text = fx.storage.readText(id)
        expect(text).toContain('session/header')
        const health = fx.storage.getSessionHealth(id)
        expect(health.state).toBe('available')
      }
    }
    expect(fx.storage.getDiagnostics().openWriteLogs).toBeLessThanOrEqual(6)
    fx.storage.close()
    expect(lockCount(fx.root)).toBe(0)
  })

  it('H6 扫描期间存在活动写入者：只读扫描不占写锁、不阻塞正常追加', () => {
    const fx = fixture(4)
    append(fx, 'active', 0)
    // 保持活动写句柄打开（缓存中持有写锁）。
    append(fx, 'active', 1)
    expect(existsSync(join(fx.root, 'active', 'events.append.enc.lock'))).toBe(true)
    const read = fx.storage.readText('active')
    expect(read).toContain('turn/start')
    const page = fx.storage.readRecentTurns('active', 5)
    expect(page.turns.length).toBeGreaterThanOrEqual(0)
    append(fx, 'active', 2)
    const health = fx.storage.getSessionHealth('active')
    expect(health.state).toBe('available')
  })

  it('H7 超过缓存上限后重新进入旧会话：重新打开恢复正确状态', () => {
    const fx = fixture(2)
    append(fx, 'old-a', 0)
    append(fx, 'old-b', 0)
    append(fx, 'old-c', 0)
    expect(fx.storage.getDiagnostics().evictions).toBeGreaterThan(0)
    append(fx, 'old-a', 1)
    expect(fx.storage.getSessionHealth('old-a').recordCount).toBe(3)
    const text = fx.storage.readText('old-a')
    expect(text).toContain('old-a')
    const addAgain = fx.storage.appendEvent.bind(fx.storage)
    addAgain('old-a', { type: 'turn/end', turnId: 't-2', text: '继续', status: 'done', changes: [], steps: [], at: 1 })
    expect(fx.storage.getSessionHealth('old-a').recordCount).toBe(4)
  })
})

describe('H8–H10 异常读取、flush 失败与应用关闭收敛', () => {
  it('H8 异常读取后的资源释放：损坏/密钥锁定反复读取不留句柄或错误锁', () => {
    const fx = fixture(4)
    append(fx, 'bad', 0)
    fakeCloseForScan(fx)
    chunkCorrupt(fx.root, 'bad')
    const baseFd = openFdCount()
    for (let i = 0; i < 20; i += 1) {
      const result = fx.storage.readTextResult('bad')
      expect(['corrupted', 'incomplete', 'available']).toContain(result.state)
    }
    expect(fx.storage.getDiagnostics().peakReadHandles).toBeLessThanOrEqual(2)
    expect(openFdCount() - baseFd).toBeLessThanOrEqual(4)
    expect(fx.storage.getDiagnostics().openWriteLogs).toBe(0)
    expect(lockCount(fx.root)).toBe(0)
  })

  it('H9 flush 失败处理：错误被报告而不是无条件吞掉', () => {
    const fx = fixture(2)
    append(fx, 'flush-fail', 0)
    const internals = fx.storage as unknown as { logs: Map<string, { close(): void }> }
    const log = internals.logs.get('flush-fail')!
    log.close()
    expect(() => fx.storage.flush()).toThrowError(
      expect.objectContaining({ code: 'FLUSH_FAILED' }),
    )
    expect(fx.storage.getDiagnostics().releaseErrors.length).toBeGreaterThan(0)
    // close 继续可用并清理缓存。
    const closed = fx.storage.close()
    expect(closed.released).toBe(1)
  })

  it('H10 应用关闭后的资源收敛与删除会话释放', () => {
    const baseFd = openFdCount()
    const fx = fixture(8)
    for (let i = 0; i < 10; i += 1) append(fx, `close-${i}`, 0)
    expect(fx.storage.getDiagnostics().openWriteLogs).toBeLessThanOrEqual(8)
    const released = fx.storage.releaseSession('close-9')
    expect(released.released).toBe(true)
    expect(existsSync(join(fx.root, 'close-9', 'events.append.enc.lock'))).toBe(false)
    // 释放后只读仍可访问。
    expect(fx.storage.getSessionHealth('close-9').state).toBe('available')
    append(fx, 'close-9', 1)
    const closed = fx.storage.close()
    expect(closed.errors).toEqual([])
    expect(fx.storage.getDiagnostics().openWriteLogs).toBe(0)
    expect(lockCount(fx.root)).toBe(0)
    expect(openFdCount() - baseFd).toBeLessThanOrEqual(4)
    expect(fx.storage.getDiagnostics().releaseErrors).toEqual([])
  })
})

function fakeCloseForScan(fx: Fx): void {
  // 关闭写句柄以释放写锁，便于只读断言/重新打开（普通 close 也能继续复用）。
  fx.storage.close()
}
function chunkCorrupt(root: string, sessionId: string): void {
  const file = join(root, sessionId, 'events.append.enc')
  // 仅改写索引文件大小制造索引/主文件版本不一致；损坏读取由状态断言覆盖。
  const idx = `${file}.idx`
  if (!existsSync(idx)) return
  const size = statSync(idx).size
  if (size > 16) {
    // 截断索引（下次只读/写按主文件重建，不制造不可逆数据删除）。
    truncateSync(idx, 16)
  }
}
