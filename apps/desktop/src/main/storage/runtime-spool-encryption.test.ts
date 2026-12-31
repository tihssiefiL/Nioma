import { setFixtureMode } from '../test-permissions'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeEvent } from '@nioma/protocol'
import { RuntimeEventQueue } from '../services/runtime-event-queue'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createRuntimeEventSpoolCipher } from './runtime-spool-encryption'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-spool-enc-'))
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

function scanFiles(dir: string, needle: Buffer): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) found.push(...scanFiles(path, needle))
    else if (st.isFile() && readFileSync(path).includes(needle)) found.push(path)
  }
  return found
}

function tool(sessionId: string, id: string, text: string): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    sessionId,
    runId: 'r1',
    step: { id, name: 'read', input: { path: `/x/${text}` }, status: 'ok' },
  }
}

function label(event: RuntimeEvent): string {
  return event.type === 'run.tool' ? event.step.id : event.type
}

function setup(options: { mode?: 'sync' | 'async' } = {}) {
  const dir = tempDir()
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('spool-acct', rootKey)
  const provider = new FileKeyProvider({
    dataDir: join(dir, 'keys'),
    keyring,
    namespace: 'spool-test',
  })
  const spoolPath = join(dir, 'spool', 'events.spool.enc')
  const cipher = createRuntimeEventSpoolCipher(provider)
  const makeQueue = (extra: Partial<ConstructorParameters<typeof RuntimeEventQueue>[0]> = {}) =>
    new RuntimeEventQueue({
      limit: 8,
      byteLimit: 1024 * 1024,
      spoolPath,
      spoolCipher: cipher,
      writeMode: options.mode ?? 'sync',
      bootId: 'boot-A',
      ...extra,
    })
  return { dir, keyring, provider, spoolPath, cipher, makeQueue }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe('运行时事件队列加密 spool（第二十一轮）', () => {
  it('暂停消费 → 确定性溢出 → 密文落盘且无明文 → 恢复消费顺序/数量/业务内容完整', async () => {
    const { dir, spoolPath, makeQueue } = setup({ mode: 'async' })
    const queue = makeQueue({ limit: 8 })
    const total = 120
    const marker = 'R21_SPOOL_SECRET_'
    for (let i = 0; i < total; i += 1) {
      queue.push(tool('s1', `e${i}`, `${marker}${i}`))
    }
    const statsDuring = queue.statsSnapshot()
    expect(statsDuring.spilledEvents).toBeGreaterThan(0)
    expect(statsDuring.criticalSpilled).toBeGreaterThan(0)
    await waitFor(() => existsSync(spoolPath) && readFileSync(spoolPath, 'utf8').trim().length > 0)
    expect(queue.statsSnapshot().spoolWriteFailures).toBe(0)

    // 文件仍在时逐字节扫描明文：事件正文标记绝不出现在磁盘
    const raw = readFileSync(spoolPath, 'utf8')
    expect(raw.length).toBeGreaterThan(0)
    expect(scanFiles(dir, Buffer.from(marker))).toEqual([])
    for (const line of raw.split('\n').filter(Boolean)) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      expect(parsed.t).toBe(2)
      expect(typeof parsed.b).toBe('string')
      expect(typeof parsed.o).toBe('number')
      expect(parsed.env && typeof parsed.env === 'object').toBe(true)
      expect('e' in parsed).toBe(false)
    }

    // 恢复消费：顺序、数量与内容完整，无重复
    const drained = await queue.drainAsync()
    expect(drained).toHaveLength(total)
    expect(drained.map(label)).toEqual(Array.from({ length: total }, (_, i) => `e${i}`))
    expect(new Set(drained.map(label)).size).toBe(total)
    expect(JSON.stringify(drained)).toContain(`${marker}${total - 1}`)
    expect(existsSync(spoolPath)).toBe(false)
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
    expect(queue.statsSnapshot().criticalDropped).toBe(0)
  })

  it('同步溢出路径也写加密行，明文扫描在文件存在时通过', () => {
    const { dir, spoolPath, makeQueue } = setup({ mode: 'sync' })
    const queue = makeQueue({ limit: 4 })
    for (let i = 0; i < 30; i += 1) queue.push(tool('s1', `sync${i}`, 'R21_SYNC_SECRET'))
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    expect(existsSync(spoolPath)).toBe(true)
    expect(scanFiles(dir, Buffer.from('R21_SYNC_SECRET'))).toEqual([])
    const events = queue.drain()
    expect(events.map(label)).toEqual(Array.from({ length: 30 }, (_, i) => `sync${i}`))
    expect(existsSync(spoolPath)).toBe(false)
  })

  it('异常退出后新 bootId 下次启动安全清理旧 spool，不误投递；同 bootId 重建可读回', () => {
    const { dir, spoolPath, makeQueue } = setup({ mode: 'sync' })
    const crashed = makeQueue({ bootId: 'boot-crashed', limit: 4 })
    for (let i = 0; i < 20; i += 1) crashed.push(tool('s1', `crash${i}`, 'CRASH_SECRET'))
    expect(existsSync(spoolPath)).toBe(true)
    expect(scanFiles(dir, Buffer.from('CRASH_SECRET'))).toEqual([])

    // 新进程（新 bootId）：旧进程遗留被清理并计数，不误投递
    const next = makeQueue({ bootId: 'boot-next', limit: 4 })
    next.purgeStaleSpool()
    expect(next.statsSnapshot().staleSpoolEvents).toBeGreaterThan(0)
    expect(next.drain()).toEqual([])
    expect(existsSync(spoolPath)).toBe(false)

    // 同进程重建（同 bootId，窗口重开）：遗留事件仍可读回且顺序正确
    const crashed2 = makeQueue({ bootId: 'boot-same', limit: 4 })
    for (let i = 0; i < 12; i += 1) crashed2.push(tool('s1', `same${i}`, 'SAME_SECRET'))
    const spilledSame = crashed2.statsSnapshot().spilledEvents
    expect(spilledSame).toBeGreaterThan(0)
    const rebuilt = makeQueue({ bootId: 'boot-same', limit: 4 })
    rebuilt.purgeStaleSpool()
    const events = rebuilt.drain()
    expect(events.map(label)).toEqual(Array.from({ length: spilledSame }, (_, i) => `same${i}`))
  })

  it('密钥锁定/不可用：首次写入退回有界内存不落明文，已写密文读取被阻塞且不丢数据', () => {
    const { dir, keyring, spoolPath, makeQueue } = setup({ mode: 'sync' })
    const queue = makeQueue({ limit: 4 })
    // 首次写入前钥匙串锁定：不能创建密钥，也不能降级写明文
    keyring.setMode('locked')
    for (let i = 0; i < 10; i += 1) queue.push(tool('s1', `locked${i}`, 'LOCKED_SECRET'))
    expect(queue.statsSnapshot().spilledEvents).toBeGreaterThan(0)
    expect(queue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    expect(existsSync(spoolPath)).toBe(false)
    expect(scanFiles(dir, Buffer.from('LOCKED_SECRET'))).toEqual([])
    expect(queue.drain().map(label)).toEqual(Array.from({ length: 10 }, (_, i) => `locked${i}`))

    // 解锁后写入加密 spool，再锁定读取：阻塞但文件偏移/数据保留
    keyring.setMode('available')
    for (let i = 0; i < 20; i += 1) queue.push(tool('s1', `enc${i}`, 'ENC_SECRET'))
    expect(existsSync(spoolPath)).toBe(true)
    const before = readFileSync(spoolPath)
    keyring.setMode('locked')
    const blocked = queue.poll()
    expect(blocked.events).toEqual([])
    expect(blocked.blocked).toBe(true)
    expect(queue.statsSnapshot().spoolReadFailures).toBeGreaterThan(0)
    expect(readFileSync(spoolPath).equals(before)).toBe(true)
    // 解锁恢复：全部事件按顺序交付，无重复无丢失
    keyring.setMode('available')
    const after = queue.drain()
    expect(after.map(label)).toEqual(Array.from({ length: 20 }, (_, i) => `enc${i}`))
    expect(queue.statsSnapshot().droppedEvents).toBe(0)
  })

  it('密文损坏与明文行注入：fail-closed 不交付、不消费，统计显式记录', () => {
    const { spoolPath, makeQueue } = setup({ mode: 'sync' })
    const writer = makeQueue({ limit: 4 })
    for (let i = 0; i < 12; i += 1) writer.push(tool('s1', `d${i}`, 'TAMPER_SECRET'))
    const original = readFileSync(spoolPath, 'utf8')

    // 篡改第一条密文信封的 ct
    const lines = original.split('\n').filter(Boolean)
    const first = JSON.parse(lines[0]!) as { env: { ct: string } }
    const ct = Buffer.from(first.env.ct, 'base64')
    ct[0] = (ct[0] ?? 0) ^ 0xff
    first.env.ct = ct.toString('base64')
    lines[0] = JSON.stringify(first)
    writeFileSync(spoolPath, `${lines.join('\n')}\n`, 'utf8')

    const reader = makeQueue({ limit: 4 })
    const result = reader.poll()
    expect(result.events).toEqual([])
    expect(result.blocked).toBe(true)
    expect(reader.statsSnapshot().corruptSpoolLines).toBeGreaterThan(0)
    expect(readFileSync(spoolPath, 'utf8')).not.toBe('')
    // 仍保留在文件中（未被消费/删除）
    expect(existsSync(spoolPath)).toBe(true)

    // 明文行注入（旧 t=1 格式）同样不被交付/消费
    writeFileSync(
      spoolPath,
      `${JSON.stringify({ t: 1, b: 'boot-A', o: 1, e: { kind: 'event', type: 'run.finished', sessionId: 's1', runId: 'r1', status: 'done', marker: 'PLAIN_INJECT' } })}\n`,
      'utf8',
    )
    const reader2 = makeQueue({ limit: 4 })
    const result2 = reader2.poll()
    expect(result2.events).toEqual([])
    expect(result2.blocked).toBe(true)
    expect(JSON.stringify(result2)).not.toContain('PLAIN_INJECT')
  })

  it('尾部截断不消费残缺行，补齐后恢复交付且不重复', () => {
    const { spoolPath, makeQueue } = setup({ mode: 'sync' })
    const writer = makeQueue({ limit: 4 })
    const total = 15
    for (let i = 0; i < total; i += 1) writer.push(tool('s1', `t${i}`, 'TRUNC_SECRET'))
    const full = readFileSync(spoolPath, 'utf8')
    const spilledTotal = writer.statsSnapshot().spilledEvents
    expect(spilledTotal).toBeGreaterThan(0)
    // 截断最后 12 个字节（最后一行残缺且无换行）
    const cut = 12
    const truncated = full.slice(0, full.length - cut)
    writeFileSync(spoolPath, truncated, 'utf8')

    const reader = makeQueue({ limit: 4 })
    const first = reader.drain()
    expect(reader.statsSnapshot().incompleteSpoolLines).toBeGreaterThan(0)
    expect(first.length).toBeGreaterThan(0)
    expect(first.length).toBeLessThan(spilledTotal)
    // 补齐残缺尾部
    const rest = full.slice(full.length - cut)
    const current = readFileSync(spoolPath, 'utf8')
    writeFileSync(spoolPath, `${current}${rest}`, 'utf8')
    const second = reader.drain()
    const all = [...first, ...second].map(label)
    expect(all).toEqual(Array.from({ length: spilledTotal }, (_, i) => `t${i}`))
    expect(new Set(all).size).toBe(spilledTotal)
  })

  it('spool 读取失败显式阻塞且不推进偏移，恢复权限后可读', async () => {
    const { spoolPath, makeQueue } = setup({ mode: 'sync' })
    const writer = makeQueue({ limit: 4 })
    for (let i = 0; i < 10; i += 1) writer.push(tool('s1', `p${i}`, 'PERM_SECRET'))
    const spilled = writer.statsSnapshot().spilledEvents
    expect(spilled).toBeGreaterThan(0)
    setFixtureMode(spoolPath, 0o000)
    const reader = makeQueue({ limit: 4 })
    const blocked = reader.poll()
    expect(blocked.blocked).toBe(true)
    expect(blocked.events).toEqual([])
    expect(reader.statsSnapshot().spoolReadFailures).toBeGreaterThan(0)
    setFixtureMode(spoolPath, 0o600)
    expect(reader.drain().map(label)).toEqual(Array.from({ length: spilled }, (_, i) => `p${i}`))
  })

  it('spool 写入失败退回有界内存并按序号保持顺序，恢复写权限后继续加密落盘', () => {
    const { dir, spoolPath, makeQueue } = setup({ mode: 'sync' })
    const spoolDir = join(dir, 'spool')
    mkdirSync(spoolDir, { recursive: true })
    setFixtureMode(spoolDir, 0o500)
    const queue = makeQueue({ limit: 4 })
    for (let i = 0; i < 10; i += 1) queue.push(tool('s1', `w${i}`, 'WRITEFAIL_SECRET'))
    expect(queue.statsSnapshot().spoolWriteFailures).toBeGreaterThan(0)
    expect(scanFiles(dir, Buffer.from('WRITEFAIL_SECRET'))).toEqual([])

    setFixtureMode(spoolDir, 0o700)
    for (let i = 10; i < 20; i += 1) queue.push(tool('s1', `w${i}`, 'WRITEFAIL_SECRET'))
    expect(existsSync(spoolPath)).toBe(true)
    expect(scanFiles(dir, Buffer.from('WRITEFAIL_SECRET'))).toEqual([])
    expect(queue.drain().map(label)).toEqual(Array.from({ length: 20 }, (_, i) => `w${i}`))
  })

  it('磁盘硬上限与内存硬上限：达到上限显式降级计数，不无限增长也不写明文', () => {
    const { dir, spoolPath, makeQueue } = setup({ mode: 'sync' })
    const queue = makeQueue({ limit: 4, maxSpoolBytes: 1200, maxMemorySpillBytes: 16 * 1024 })
    for (let i = 0; i < 80; i += 1) queue.push(tool('s1', `cap${i}`, `CAP_SECRET_${i}`))
    const stats = queue.statsSnapshot()
    expect(stats.spilledEvents).toBeGreaterThan(0)
    expect(stats.diskCapReached).toBe(true)
    expect(stats.memorySpillBytes).toBeLessThanOrEqual(16 * 1024 * 2)
    const size = existsSync(spoolPath) ? statSync(spoolPath).size : 0
    expect(size).toBeLessThanOrEqual(1200 + 2048)
    expect(scanFiles(dir, Buffer.from('CAP_SECRET_'))).toEqual([])

    // 纯内存上限：极端关键事件超硬上限时显式 dropped/degraded，不静默
    const memOnly = makeQueue({ spoolPath: null, limit: 4, maxMemorySpillBytes: 16 * 1024 })
    for (let i = 0; i < 120; i += 1) {
      memOnly.push({
        kind: 'event',
        type: 'run.tool',
        sessionId: 's2',
        runId: 'r2',
        step: { id: `m${i}`, name: 'read', input: { pad: 'M'.repeat(600) }, status: 'ok' },
      })
    }
    const memStats = memOnly.statsSnapshot()
    expect(memStats.degraded).toBe(true)
    expect(memStats.droppedEvents).toBeGreaterThan(0)
    expect(memStats.memorySpillBytes).toBeLessThanOrEqual(16 * 1024 * 2)
  })
})
