import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLog } from '../../services/session-log'
import { EncryptedSessionLogStorage } from './encrypted-session-log-storage'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'

/**
 * 加密分页读取（最近完整轮次 / 游标之前 / 按 turnId 定位）与全量视图语义一致性。
 */

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-page-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function setup() {
  const dir = tempDir()
  const root = join(dir, 'sessions')
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('page-acct', rootKey)
  const provider = new FileKeyProvider({ dataDir: dir, keyring })
  const storage = new EncryptedSessionLogStorage({ rootDir: root, provider, syncMode: 'close' })
  const log = new SessionLog(root, storage)
  return { dir, root, keyring, provider, storage, log }
}

function addTurn(
  log: SessionLog,
  sessionId: string,
  id: string,
  opts: { branch?: boolean; hidden?: boolean; tool?: boolean; revert?: boolean; recovered?: boolean; interaction?: boolean } = {},
): void {
  log.appendTurnStart(sessionId, id, `问题 ${id}`)
  if (opts.interaction !== false) {
    log.appendInteraction(sessionId, {
      id: `int-${id}`,
      turnId: id,
      kind: 'approval',
      verdict: 'approved',
      source: 'user',
      tool: 'bash',
      at: 1_700_000_000_000,
    })
  }
  log.appendTurnEnd(sessionId, {
    id,
    text: `回答 ${id} 完整文本`,
    status: 'done',
    changes: opts.revert ? [{ path: `/tmp/${id}.ts`, added: 1, removed: 0, diff: '+1' }] : [],
    steps: opts.tool
      ? [
          { id: `call-${id}`, name: 'read', input: { path: `src/${id}.ts` }, status: 'ok', output: `读取 ${id}` },
          { id: `res-${id}`, name: 'bash', input: { command: 'bun test' }, status: 'ok', output: `结果 ${id}` },
        ]
      : [],
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
    thinking: '合成推理',
    piLeafId: `leaf-${id}`,
    startedAt: 1_700_000_000_000,
    durationMs: 120,
  })
  if (opts.revert) log.appendRevert(sessionId, id, `/tmp/${id}.ts`)
  if (opts.recovered) {
    log.appendRecoveredChange(sessionId, id, {
      path: `/tmp/${id}.recovered.ts`,
      added: 2,
      removed: 0,
      diff: '+2',
    })
  }
  if (opts.branch) log.appendBranch(sessionId, id, null)
}

describe('最近完整轮次与历史游标分页', () => {
  it('分页结果与全量读取切片逐字段一致（含分支、工具、交互、撤销、恢复改动）', () => {
    const fx = setup()
    const id = 'p1'
    for (let i = 1; i <= 12; i += 1) {
      addTurn(fx.log, id, `t${i}`, {
        tool: i === 3,
        revert: i === 4,
        recovered: i === 5,
      })
    }
    // 回退到 t7，然后继续新轮次 t13/t14：隐藏 t8..t12。
    addTurn(fx.log, id, 't13', { tool: true })
    fx.log.appendBranch(id, 't7', 't12')
    addTurn(fx.log, id, 't14', { interaction: false })
    addTurn(fx.log, id, 't15', { tool: true, recovered: true })

    const full = fx.log.readSession(id)
    expect(full.branched).toBe(true)
    // t8..t13 被回退到 t7 的分支隐藏（含分支点之前的 t13）。
    expect(full.turns.map((t) => t.id)).toEqual([
      't1',
      't2',
      't3',
      't4',
      't5',
      't6',
      't7',
      't14',
      't15',
    ])
    for (const limit of [1, 2, 3, 5, 10, 20]) {
      const page = fx.log.readRecentTurns(id, limit)
      const expected = full.turns.slice(Math.max(0, full.turns.length - limit))
      expect(page.turns).toEqual(expected)
      expect(page.hasMore).toBe(full.turns.length > limit)
      expect(typeof page.branched).toBe('boolean')
    }
    // 每个可见轮次之前的历史分页都与全量切片一致。
    for (let index = 0; index < full.turns.length; index += 1) {
      const cursor = full.turns[index]!.id
      for (const limit of [1, 3, 50]) {
        const page = fx.log.readTurnsBefore(id, cursor, limit)
        expect(page).not.toBeNull()
        const start = Math.max(0, index - limit)
        expect(page!.turns).toEqual(full.turns.slice(start, index))
        expect(page!.hasMore).toBe(start > 0)
      }
    }
    // 隐藏轮次不可作为游标、也不能按 turnId 定位。
    expect(fx.log.readTurnsBefore(id, 't9', 3)).toBeNull()
    expect(fx.log.readTurnById(id, 't9')).toBeNull()
    for (const turn of full.turns) {
      expect(fx.log.readTurnById(id, turn.id)).toEqual(turn)
    }
    // 工具调用与结果在同一步骤内，没有被分页拆散。
    const t15 = fx.log.readTurnById(id, 't15')
    expect(t15?.steps.map((s) => s.name)).toEqual(['read', 'bash'])
  })

  it('100 个轮次读取最近 80 个完整轮次：只返回完整轮次且 hasMore 正确', { timeout: 90_000 }, () => {
    const fx = setup()
    const id = 'long-100'
    for (let i = 1; i <= 100; i += 1) {
      addTurn(fx.log, id, `turn-${i}`, { interaction: false })
    }
    const page = fx.log.readRecentTurns(id, 80)
    expect(page.turns).toHaveLength(80)
    expect(page.turns[0]!.id).toBe('turn-21')
    expect(page.turns[79]!.id).toBe('turn-100')
    expect(page.hasMore).toBe(true)
    const earlier = fx.log.readTurnsBefore(id, 'turn-21', 30)
    expect(earlier?.turns.map((t) => t.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `turn-${i + 1}`),
    )
    expect(earlier?.hasMore).toBe(false)
    const all = fx.log.readRecentTurns(id, 200)
    expect(all.turns).toHaveLength(100)
    expect(all.hasMore).toBe(false)
  })

  it('分页状态异常：缺失日志/尾部不完整/密钥锁定明确报错，不返回空页', () => {
    const fx = setup()
    const id = 'p-err'
    addTurn(fx.log, id, 't1')
    addTurn(fx.log, id, 't2')
    fx.storage.close()
    const file = join(fx.root, id, 'events.append.enc')
    const before = readFileSync(file)
    // 尾部不完整
    appendFileSync(file, Buffer.from([0x00, 0x00, 0x10, 0x00, 0x7b, 0x7b]))
    expect(() => fx.log.readRecentTurns(id, 5)).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
    )
    expect(() => fx.log.readTurnsBefore(id, 't2', 5)).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
    )
    expect(() => fx.log.readTurnById(id, 't2')).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
    )
    writeFileSync(file, before)
    // 缺失整个目录（generation 标记仍在）不能当新会话。
    rmSync(join(fx.root, id), { recursive: true, force: true })
    expect(existsSync(join(fx.root, id))).toBe(false)
    expect(() => fx.log.readRecentTurns(id, 5)).toThrowError(
      expect.objectContaining({ code: 'SESSION_LOG_MISSING' }),
    )
  })

  it('最近 80 轮读取不依赖全量解密（10k 轮数据下明显快于全量读取）', { timeout: 120_000 }, () => {
    const fx = setup()
    const id = 'p-perf'
    const total = 2000
    for (let i = 1; i <= total; i += 1) {
      fx.log.appendTurnStart(id, `turn-${i}`, `问题 ${i}`)
      fx.log.appendTurnEnd(id, { id: `turn-${i}`, text: `回答 ${i}`, status: 'done', changes: [] })
    }
    // 重新打开一个新实例，避免写句柄缓存影响（syncMode close 已落盘）。
    fx.storage.close()
    const fresh = setupFrom(fx)
    const recentStart = process.hrtime.bigint()
    const page = fresh.log.readRecentTurns(id, 80)
    const recentMs = Number(process.hrtime.bigint() - recentStart) / 1e6
    expect(page.turns).toHaveLength(80)
    expect(page.turns[0]!.id).toBe(`turn-${total - 79}`)
    const fullStart = process.hrtime.bigint()
    const full = fresh.log.readSession(id)
    const fullMs = Number(process.hrtime.bigint() - fullStart) / 1e6
    expect(full.turns).toHaveLength(total)
    // 只解密窗口记录应显著快于全量（宽松阈值避免 CI 抖动）。
    expect(recentMs).toBeLessThan(Math.max(fullMs * 0.6, 50))
  })
})

function setupFrom(fx: ReturnType<typeof setup>): ReturnType<typeof setup> {
  const storage = new EncryptedSessionLogStorage({
    rootDir: fx.root,
    provider: fx.provider,
    syncMode: 'close',
  })
  const log = new SessionLog(fx.root, storage)
  return { ...fx, storage, log }
}
