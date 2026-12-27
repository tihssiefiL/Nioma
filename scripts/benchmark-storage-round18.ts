/**
 * M9 第十八轮存储性能基线：A 明文 vs B 追加式加密原型 vs C 有限生产加密适配。
 *
 * 运行：
 *   bun run scripts/benchmark-storage-round18.ts --out <result.json>
 *
 * 数据集（仅隔离临时目录中的合成数据）：
 * - 单会话规模：100 / 1000 / 10000 / 100000 轮（每轮 turn/start + turn/end，
 *   含用户问题、助手回答、工具步骤/输出；B 以等量 2N 条记录直接追加）
 * - 1000 个会话（每会话 2 轮）：创建、切换读取、跨会话搜索
 * - 大型 Markdown/代码/工具混合会话
 *
 * 指标：首次写入、首次全量读取、重开读取、单条/批量追加、最近 80 完整轮、
 * 历史中间区间、按 turnId 定位、完整索引重建/全量搜索、文件描述符峰值、
 * 写锁峰值、磁盘占用、RSS/Heap。每项记录中位数/最小/最大/样本数。
 *
 * 说明：Bun 直接执行；不含 Electron 主进程/渲染进程/Agent 进程 UI 开销；
 * 不清理页缓存；大样本（100000）只跑 1 次采样以控制时长。
 */
import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EncryptedAppendLog } from '../apps/desktop/src/main/storage/prototype/encrypted-append-store.ts'
import { EncryptedSessionLogStorage } from '../apps/desktop/src/main/storage/prototype/encrypted-session-log-storage.ts'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider.ts'
import { SessionLog } from '../apps/desktop/src/main/services/session-log.ts'

interface Args {
  out: string | null
  scales: number[]
  sessions: number
  reps: number
}
function parseArgs(argv: string[]): Args {
  const args: Args = { out: null, scales: [100, 1000, 10000, 100000], sessions: 1000, reps: 3 }
  for (let i = 0; i < argv.length; i += 1) {
    const v = argv[i]
    if (v === '--out') args.out = argv[++i] ?? null
    else if (v === '--scales') args.scales = (argv[++i] ?? '').split(',').map(Number).filter((n) => n > 0)
    else if (v === '--sessions') args.sessions = Number(argv[++i] ?? '1000')
    else if (v === '--reps') args.reps = Number(argv[++i] ?? '3')
  }
  return args
}

interface Stat {
  samples: number
  median: number
  min: number
  max: number
}
function stats(samples: number[]): Stat {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median =
    sorted.length % 2 === 0 ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2 : (sorted[mid] ?? 0)
  const r = (n: number) => Number(n.toFixed(3))
  return { samples: sorted.length, median: r(median), min: r(sorted[0] ?? 0), max: r(sorted[sorted.length - 1] ?? 0) }
}
function measure(fn: () => void, reps: number): Stat {
  const samples: number[] = []
  for (let i = 0; i < reps; i += 1) {
    const start = process.hrtime.bigint()
    fn()
    samples.push(Number(process.hrtime.bigint() - start) / 1e6)
  }
  return stats(samples)
}
function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
function lockCountUnder(root: string): number {
  let count = 0
  try {
    for (const name of readdirSync(root)) {
      if (name.startsWith('.')) continue
      try {
        count += readdirSync(join(root, name)).filter((f) => f.endsWith('.lock')).length
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return count
}
function directorySize(root: string): number {
  let total = 0
  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      try {
        const st = statSync(full)
        if (st.isDirectory()) walk(full)
        else total += st.size
      } catch {
        /* ignore */
      }
    }
  }
  walk(root)
  return total
}

const RICH = `# 合成技术文档\n\n${'```ts\nexport function compute(v: number) { return v * 2 }\n```\n\n'.repeat(40)}`
interface TurnData {
  id: string
  input: string
  text: string
  steps: Array<{ id: string; name: string; input: Record<string, unknown>; status: 'ok'; output: string }>
  thinking: string
}
function makeTurns(count: number, richEvery = 0): TurnData[] {
  const turns: TurnData[] = []
  for (let i = 0; i < count; i += 1) {
    const rich = richEvery > 0 && i % richEvery === 0
    turns.push({
      id: `turn-${i}`,
      input: `用户问题 ${i} ${i % 42 === 0 ? 'NEEDLE_ROUND18' : ''} ${rich ? RICH : ''}`,
      text: `助手回答 ${i}：合成内容 <>&"' 中文 ${i % 50 === 0 ? 'NEEDLE_ROUND18' : ''} ${rich ? RICH : ''}`,
      steps: [
        {
          id: `step-${i}-a`,
          name: 'read',
          input: { path: `src/module-${i}.ts` },
          status: 'ok',
          output: `读取文件输出 ${i} ${'x'.repeat(120)}`,
        },
        {
          id: `step-${i}-b`,
          name: 'bash',
          input: { command: `bun test --filter ${i}` },
          status: 'ok',
          output: `测试输出 ${i} ${'y'.repeat(200)}`,
        },
      ],
      thinking: `推理旁路内容 ${i}：${'thinking '.repeat(20)}`,
    })
  }
  return turns
}

function keyProvider(dir: string): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: dir,
    keyring: new MockSystemKeyring('bench-round18', randomBytes(32)),
  })
}

interface EnvResult {
  write: Stat
  openFirst: Stat
  reopen: Stat
  appendOne: Stat
  append10: Stat
  readRecent80: Stat
  readMiddle: Stat
  locateTurn: Stat
  searchFull: Stat
  rebuildIndex: Stat
  diskBytes: number
  fdPeak: number
  lockPeak: number
  evictions?: number
  heapUsedBytes: number
  rssBytes: number
}

function rowsOfTurn(turn: TurnData): Array<Record<string, unknown>> {
  return [
    {
      type: 'turn/start',
      turnId: turn.id,
      input: turn.input,
      at: 1_700_000_000_000,
    },
    {
      type: 'turn/end',
      turnId: turn.id,
      text: turn.text,
      status: 'done',
      changes: [],
      steps: turn.steps,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
      thinking: turn.thinking,
      at: 1_700_000_000_100,
    },
  ]
}

function benchPlaintext(root: string, turns: TurnData[], reps: number): EnvResult {
  const sessions = join(root, 'sessions')
  const log = new SessionLog(sessions)
  let fdPeak = fdCount()
  const lockPeak = 0
  const write = measure(() => {
    const fresh = new SessionLog(join(root, `sessions-w-${Math.random().toString(36).slice(2)}`))
    for (const turn of turns) {
      fresh.appendTurnStart('s1', turn.id, turn.input)
      fresh.appendTurnEnd('s1', {
        id: turn.id,
        text: turn.text,
        status: 'done',
        changes: [],
        steps: turn.steps as never,
        thinking: turn.thinking,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
      })
    }
  }, Math.min(1, reps))
  // 写入基准只用一次（足够大的数据）；评测读取使用正式写入的这份日志。
  for (const turn of turns) {
    log.appendTurnStart('s1', turn.id, turn.input)
    log.appendTurnEnd('s1', {
      id: turn.id,
      text: turn.text,
      status: 'done',
      changes: [],
      steps: turn.steps as never,
      thinking: turn.thinking,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
    })
  }
  fdPeak = Math.max(fdPeak, fdCount())
  const freshLog = new SessionLog(sessions)
  const openFirst = measure(() => {
    const view = freshLog.readSession('s1')
    if (view.turns.length !== turns.length) throw new Error('plaintext read mismatch')
  }, Math.min(1, reps))
  const reopen = measure(() => {
    const view = new SessionLog(sessions).readSession('s1')
    if (view.turns.length !== turns.length) throw new Error('plaintext reopen mismatch')
  }, Math.min(1, reps))
  let counter = 0
  const appendOne = measure(() => {
    const id = `extra-${counter++}`
    freshLog.appendTurnStart('s1', id, '追加问题')
    freshLog.appendTurnEnd('s1', { id, text: '追加回答', status: 'done', changes: [], steps: [] })
  }, Math.min(reps, 5))
  const append10 = measure(() => {
    for (let i = 0; i < 10; i += 1) {
      const id = `batch-${counter++}`
      freshLog.appendTurnStart('s1', id, '批量问题')
      freshLog.appendTurnEnd('s1', { id, text: '批量回答', status: 'done', changes: [], steps: [] })
    }
  }, Math.min(reps, 3))
  const readRecent80 = measure(() => {
    const view = freshLog.readRecentTurns('s1', 80)
    if (view.turns.length !== 80) throw new Error('plaintext recent mismatch')
  }, Math.min(reps, 5))
  const middleId = turns[Math.floor(turns.length / 2)]!.id
  const readMiddle = measure(() => {
    const view = freshLog.readSession('s1')
    const idx = view.turns.findIndex((t) => t.id === middleId)
    if (idx < 0) throw new Error('plaintext middle missing')
  }, Math.min(1, reps))
  const locateTurn = measure(() => {
    const turn = freshLog.getTurn('s1', middleId)
    if (!turn) throw new Error('plaintext locate missing')
  }, Math.min(1, reps))
  const searchFull = measure(() => {
    const view = freshLog.readSession('s1')
    const hits = view.turns.filter((t) => t.text.includes('NEEDLE_ROUND18') || t.input.includes('NEEDLE_ROUND18'))
    if (hits.length === 0) throw new Error('plaintext search no hit')
  }, Math.min(1, reps))
  const rebuildIndex = measure(() => {
    const view = freshLog.readSession('s1')
    let docs = 0
    for (const turn of view.turns) {
      docs += 1 + turn.steps.length
      for (const step of turn.steps) docs += step.output ? 1 : 0
    }
    if (docs === 0) throw new Error('plaintext docs zero')
  }, Math.min(1, reps))
  return {
    write,
    openFirst,
    reopen,
    appendOne,
    append10,
    readRecent80,
    readMiddle,
    locateTurn,
    searchFull,
    rebuildIndex,
    diskBytes: directorySize(sessions),
    fdPeak,
    lockPeak,
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBytes: process.memoryUsage().rss,
  }
}

function benchPrototype(root: string, turns: TurnData[], reps: number): EnvResult {
  const provider = keyProvider(join(root, 'keys'))
  const filePath = join(root, 'prototype', 's1', 'events.append.enc')
  let fdPeak = fdCount()
  let lockPeak = 0
  const write = measure(() => {
    const freshPath = join(root, `prototype-w-${Math.random().toString(36).slice(2)}`, 'events.append.enc')
    const log = EncryptedAppendLog.open({ filePath: freshPath, sessionId: 's1', provider })
    for (const turn of turns) for (const row of rowsOfTurn(turn)) log.append(row)
    log.close()
  }, Math.min(1, reps))
  const log = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider })
  for (const turn of turns) for (const row of rowsOfTurn(turn)) log.append(row)
  log.close()
  fdPeak = Math.max(fdPeak, fdCount())
  lockPeak = Math.max(lockPeak, existsSync(`${filePath}.lock`) ? 1 : 0)
  const openLog = () => EncryptedAppendLog.open({ filePath, sessionId: 's1', provider, access: 'read' })
  const openFirst = measure(() => {
    const reader = openLog()
    let count = 0
    for (const _ of reader.iterateAll()) count += 1
    if (count !== turns.length * 2) throw new Error('prototype count mismatch')
    reader.close()
  }, Math.min(1, reps))
  const reopen = measure(() => {
    const reader = openLog()
    if (reader.info.recordCount !== turns.length * 2) throw new Error('prototype reopen mismatch')
    reader.close()
  }, Math.min(reps, 5))
  let counter = 0
  const appendOne = measure(() => {
    const writer = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider })
    writer.append({ type: 'turn/start', turnId: `extra-${counter++}`, input: '追加问题', at: 1 })
    writer.close()
  }, Math.min(reps, 5))
  const append10 = measure(() => {
    const writer = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider })
    for (let i = 0; i < 10; i += 1) {
      writer.append({ type: 'turn/start', turnId: `batch-${counter++}`, input: '批量', at: 1 })
      writer.append({ type: 'turn/end', turnId: `batch-${counter++}`, text: '批量回答', status: 'done', changes: [], steps: [], at: 2 })
    }
    writer.close()
  }, Math.min(reps, 3))
  const readRecent80 = measure(() => {
    const reader = openLog()
    const latest = reader.readLatest(160)
    if (latest.length !== 160) throw new Error('prototype recent mismatch')
    reader.close()
  }, Math.min(reps, 5))
  const middleIndex = Math.floor(turns.length / 2) * 2
  const readMiddle = measure(() => {
    const reader = openLog()
    const chunk = reader.readRange(Math.max(0, middleIndex - 50), 100)
    if (chunk.length !== 100) throw new Error('prototype middle mismatch')
    reader.close()
  }, Math.min(reps, 5))
  const locateTurn = measure(() => {
    const reader = openLog()
    const rec = reader.readRecord(middleIndex)
    if (!(rec as { turnId?: string }).turnId) throw new Error('prototype locate missing')
    reader.close()
  }, Math.min(reps, 5))
  const searchFull = measure(() => {
    const reader = openLog()
    let hits = 0
    for (const { record } of reader.iterateAll()) {
      const text = JSON.stringify(record)
      if (text.includes('NEEDLE_ROUND18')) hits += 1
    }
    if (hits === 0) throw new Error('prototype search no hit')
    reader.close()
  }, Math.min(1, reps))
  const rebuildIndex = measure(() => {
    const reader = openLog()
    let docs = 0
    for (const { record } of reader.iterateAll()) {
      docs += 1
      const steps = (record as { steps?: unknown[] }).steps
      if (Array.isArray(steps)) docs += steps.length
    }
    if (docs === 0) throw new Error('prototype docs zero')
    reader.close()
  }, Math.min(1, reps))
  return {
    write,
    openFirst,
    reopen,
    appendOne,
    append10,
    readRecent80,
    readMiddle,
    locateTurn,
    searchFull,
    rebuildIndex,
    diskBytes: directorySize(join(root, 'prototype')),
    fdPeak,
    lockPeak,
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBytes: process.memoryUsage().rss,
  }
}

function benchProduction(root: string, turns: TurnData[], reps: number): EnvResult {
  const provider = keyProvider(join(root, 'keys-prod'))
  const rootDir = join(root, 'production', 'sessions')
  const storage = new EncryptedSessionLogStorage({ rootDir, provider, maxOpenWriteLogs: 8 })
  const log = new SessionLog(rootDir, storage)
  let fdPeak = fdCount()
  let lockPeak = 0
  const write = measure(() => {
    const freshRoot = join(root, `production-w-${Math.random().toString(36).slice(2)}`, 'sessions')
    const freshStorage = new EncryptedSessionLogStorage({ rootDir: freshRoot, provider })
    const freshLog = new SessionLog(freshRoot, freshStorage)
    for (const turn of turns) {
      freshLog.appendTurnStart('s1', turn.id, turn.input)
      freshLog.appendTurnEnd('s1', {
        id: turn.id,
        text: turn.text,
        status: 'done',
        changes: [],
        steps: turn.steps as never,
        thinking: turn.thinking,
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
      })
    }
    freshStorage.close()
  }, Math.min(1, reps))
  for (const turn of turns) {
    log.appendTurnStart('s1', turn.id, turn.input)
    log.appendTurnEnd('s1', {
      id: turn.id,
      text: turn.text,
      status: 'done',
      changes: [],
      steps: turn.steps as never,
      thinking: turn.thinking,
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, cost: 0.001 },
    })
  }
  fdPeak = Math.max(fdPeak, fdCount())
  lockPeak = Math.max(lockPeak, lockCountUnder(rootDir))
  const freshStorage = new EncryptedSessionLogStorage({ rootDir, provider, maxOpenWriteLogs: 8 })
  const freshLog = new SessionLog(rootDir, freshStorage)
  const openFirst = measure(() => {
    const view = freshLog.readSession('s1')
    if (view.turns.length !== turns.length) throw new Error('production read mismatch')
  }, Math.min(1, reps))
  const reopen = measure(() => {
    const storage2 = new EncryptedSessionLogStorage({ rootDir, provider, maxOpenWriteLogs: 8 })
    const view = new SessionLog(rootDir, storage2).readSession('s1')
    storage2.close()
    if (view.turns.length !== turns.length) throw new Error('production reopen mismatch')
  }, Math.min(1, reps))
  let counter = 0
  const appendOne = measure(() => {
    const id = `extra-${counter++}`
    log.appendTurnStart('s1', id, '追加问题')
    log.appendTurnEnd('s1', { id, text: '追加回答', status: 'done', changes: [], steps: [] })
  }, Math.min(reps, 5))
  const append10 = measure(() => {
    for (let i = 0; i < 10; i += 1) {
      const id = `batch-${counter++}`
      log.appendTurnStart('s1', id, '批量问题')
      log.appendTurnEnd('s1', { id, text: '批量回答', status: 'done', changes: [], steps: [] })
    }
  }, Math.min(reps, 3))
  const readRecent80 = measure(() => {
    const page = freshLog.readRecentTurns('s1', 80)
    if (page.turns.length !== 80) throw new Error('production recent mismatch')
  }, Math.min(reps, 5))
  const middleId = turns[Math.floor(turns.length / 2)]!.id
  const readMiddle = measure(() => {
    const page = freshLog.readTurnsBefore('s1', middleId, 50)
    if (!page || page.turns.length === 0) throw new Error('production middle mismatch')
  }, Math.min(reps, 5))
  const locateTurn = measure(() => {
    const turn = freshLog.readTurnById('s1', middleId)
    if (!turn) throw new Error('production locate missing')
  }, Math.min(reps, 5))
  const searchFull = measure(() => {
    const view = freshLog.readSession('s1')
    const hits = view.turns.filter((t) => t.text.includes('NEEDLE_ROUND18') || t.input.includes('NEEDLE_ROUND18'))
    if (hits.length === 0) throw new Error('production search no hit')
  }, Math.min(1, reps))
  const rebuildIndex = measure(() => {
    const view = freshLog.readSession('s1')
    let docs = 0
    for (const turn of view.turns) {
      docs += 1 + turn.steps.length
      for (const step of turn.steps) docs += step.output ? 1 : 0
    }
    if (docs === 0) throw new Error('production docs zero')
  }, Math.min(1, reps))
  const evictions = freshStorage.getDiagnostics().evictions
  storage.close()
  freshStorage.close()
  return {
    write,
    openFirst,
    reopen,
    appendOne,
    append10,
    readRecent80,
    readMiddle,
    locateTurn,
    searchFull,
    rebuildIndex,
    diskBytes: directorySize(join(root, 'production')),
    fdPeak,
    lockPeak,
    evictions,
    heapUsedBytes: process.memoryUsage().heapUsed,
    rssBytes: process.memoryUsage().rss,
  }
}

function benchSessions(root: string, sessionCount: number, reps: number): Record<string, unknown> {
  const perSessionTurns = makeTurns(2)
  const results: Record<string, unknown> = {}
  // A plaintext
  {
    const sessionsRoot = join(root, 'multi-plain', 'sessions')
    let fdPeak = fdCount()
    const writeStart = process.hrtime.bigint()
    for (let s = 0; s < sessionCount; s += 1) {
      const log = new SessionLog(sessionsRoot)
      const id = `m-${s}`
      for (const turn of perSessionTurns) {
        log.appendTurnStart(id, turn.id, turn.input)
        log.appendTurnEnd(id, { id: turn.id, text: turn.text, status: 'done', changes: [], steps: turn.steps as never })
      }
    }
    const writeMs = Number(process.hrtime.bigint() - writeStart) / 1e6
    const readStart = process.hrtime.bigint()
    let available = 0
    for (let s = 0; s < sessionCount; s += 1) {
      const log = new SessionLog(sessionsRoot)
      if (log.readSession(`m-${s}`).turns.length === 2) available += 1
      if (s % 100 === 0) fdPeak = Math.max(fdPeak, fdCount())
    }
    const readMs = Number(process.hrtime.bigint() - readStart) / 1e6
    const searchStart = process.hrtime.bigint()
    let hits = 0
    for (let s = 0; s < sessionCount; s += 1) {
      const log = new SessionLog(sessionsRoot)
      for (const turn of log.readTurns(`m-${s}`)) {
        if (turn.text.includes('NEEDLE_ROUND18') || turn.input.includes('NEEDLE_ROUND18')) hits += 1
      }
    }
    const searchMs = Number(process.hrtime.bigint() - searchStart) / 1e6
    results.plaintext = { writeMs, readMs, searchMs, available, hits, fdPeak, diskBytes: directorySize(join(root, 'multi-plain')) }
  }
  // B prototype raw
  {
    const provider = keyProvider(join(root, 'multi-keys-proto'))
    const sessionsRoot = join(root, 'multi-proto')
    let fdPeak = fdCount()
    let lockPeak = 0
    const writeStart = process.hrtime.bigint()
    for (let s = 0; s < sessionCount; s += 1) {
      const filePath = join(sessionsRoot, `m-${s}`, 'events.append.enc')
      const log = EncryptedAppendLog.open({ filePath, sessionId: `m-${s}`, provider })
      for (const turn of perSessionTurns) for (const row of rowsOfTurn(turn)) log.append(row)
      log.close()
    }
    const writeMs = Number(process.hrtime.bigint() - writeStart) / 1e6
    const readStart = process.hrtime.bigint()
    let available = 0
    for (let s = 0; s < sessionCount; s += 1) {
      const filePath = join(sessionsRoot, `m-${s}`, 'events.append.enc')
      const log = EncryptedAppendLog.open({ filePath, sessionId: `m-${s}`, provider, access: 'read' })
      if (log.info.recordCount === 4) available += 1
      log.close()
      if (s % 100 === 0) {
        fdPeak = Math.max(fdPeak, fdCount())
        lockPeak = Math.max(lockPeak, lockCountUnder(sessionsRoot))
      }
    }
    const readMs = Number(process.hrtime.bigint() - readStart) / 1e6
    const searchStart = process.hrtime.bigint()
    let hits = 0
    for (let s = 0; s < sessionCount; s += 1) {
      const filePath = join(sessionsRoot, `m-${s}`, 'events.append.enc')
      const log = EncryptedAppendLog.open({ filePath, sessionId: `m-${s}`, provider, access: 'read' })
      for (const { record } of log.iterateAll()) {
        const row = record as { input?: string; text?: string; steps?: unknown[] }
        if (String(row.input ?? '').includes('NEEDLE') || String(row.text ?? '').includes('NEEDLE')) hits += 1
      }
      log.close()
    }
    const searchMs = Number(process.hrtime.bigint() - searchStart) / 1e6
    results.prototype = { writeMs, readMs, searchMs, available, hits, fdPeak, lockPeak, diskBytes: directorySize(sessionsRoot) }
  }
  // C production adapter
  {
    const provider = keyProvider(join(root, 'multi-keys-prod'))
    const sessionsRoot = join(root, 'multi-prod', 'sessions')
    const storage = new EncryptedSessionLogStorage({ rootDir: sessionsRoot, provider, maxOpenWriteLogs: 8 })
    const log = new SessionLog(sessionsRoot, storage)
    let fdPeak = fdCount()
    let lockPeak = 0
    const writeStart = process.hrtime.bigint()
    for (let s = 0; s < sessionCount; s += 1) {
      const id = `m-${s}`
      for (const turn of perSessionTurns) {
        log.appendTurnStart(id, turn.id, turn.input)
        log.appendTurnEnd(id, { id: turn.id, text: turn.text, status: 'done', changes: [], steps: turn.steps as never })
      }
      if (s % 100 === 0) {
        fdPeak = Math.max(fdPeak, fdCount())
        lockPeak = Math.max(lockPeak, lockCountUnder(sessionsRoot))
      }
    }
    const writeMs = Number(process.hrtime.bigint() - writeStart) / 1e6
    const writeDiagnostics = storage.getDiagnostics()
    const readStorage = new EncryptedSessionLogStorage({ rootDir: sessionsRoot, provider, maxOpenWriteLogs: 8 })
    const readLog = new SessionLog(sessionsRoot, readStorage)
    const readStart = process.hrtime.bigint()
    let available = 0
    for (let s = 0; s < sessionCount; s += 1) {
      if (readLog.readRecentTurns(`m-${s}`, 10).turns.length === 2) available += 1
      if (s % 100 === 0) fdPeak = Math.max(fdPeak, fdCount())
    }
    const readMs = Number(process.hrtime.bigint() - readStart) / 1e6
    const searchStart = process.hrtime.bigint()
    let hits = 0
    for (let s = 0; s < sessionCount; s += 1) {
      for (const turn of readLog.readTurns(`m-${s}`)) {
        if (turn.text.includes('NEEDLE') || turn.input.includes('NEEDLE')) hits += 1
      }
    }
    const searchMs = Number(process.hrtime.bigint() - searchStart) / 1e6
    storage.close()
    const readDiag = readStorage.getDiagnostics()
    readStorage.close()
    results.production = {
      writeMs,
      readMs,
      searchMs,
      available,
      hits,
      fdPeak,
      lockPeak: Math.max(lockPeak, lockCountUnder(sessionsRoot)),
      evictions: writeDiagnostics.evictions + readDiag.evictions,
      readPeakHandles: readDiag.peakReadHandles,
      diskBytes: directorySize(join(root, 'multi-prod')),
    }
  }
  return results
}

function benchCrashRecovery(root: string, turns: TurnData[]): Record<string, unknown> {
  const provider = keyProvider(join(root, 'recovery-keys'))
  const filePath = join(root, 'recovery-proto', 'events.append.enc')
  const log = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider })
  for (const turn of turns) for (const row of rowsOfTurn(turn)) log.append(row)
  log.close()
  appendFileSync(filePath, Buffer.from([0x00, 0x00, 0x20, 0x00, 0x7b, 0x7b, 0x7b]))
  const start = process.hrtime.bigint()
  const reopened = EncryptedAppendLog.open({ filePath, sessionId: 's1', provider })
  const incomplete = reopened.info.incompleteTail
  if (!incomplete) throw new Error('expected incomplete tail')
  const repaired = reopened.repairIncompleteTail()
  reopened.append({ type: 'turn/start', turnId: 'after-recovery', input: 'recovered', at: 1 })
  reopened.close()
  const protoMs = Number(process.hrtime.bigint() - start) / 1e6

  // C adapter: incomplete tail must be explicitly refused, then repaired via raw log.
  const rootDir = join(root, 'recovery-prod', 'sessions')
  const storage = new EncryptedSessionLogStorage({ rootDir, provider })
  const log2 = new SessionLog(rootDir, storage)
  for (const turn of turns) {
    log2.appendTurnStart('s1', turn.id, turn.input)
    log2.appendTurnEnd('s1', { id: turn.id, text: turn.text, status: 'done', changes: [], steps: [] })
  }
  storage.close()
  const encFile = join(rootDir, 's1', 'events.append.enc')
  appendFileSync(encFile, Buffer.from([0x00, 0x00, 0x20, 0x00, 0x7b, 0x7b, 0x7b]))
  const cStart = process.hrtime.bigint()
  const refused = (() => {
    try {
      log2.readSession('s1')
      return false
    } catch {
      return true
    }
  })()
  const repairLog = EncryptedAppendLog.open({ filePath: encFile, sessionId: 's1', provider, create: false })
  repairLog.repairIncompleteTail()
  repairLog.close()
  const after = log2.readSession('s1')
  const prodMs = Number(process.hrtime.bigint() - cStart) / 1e6
  return {
    prototype: { recoverMs: Number(protoMs.toFixed(3)), repairedBytes: repaired.truncatedBytes },
    production: {
      recoverMs: Number(prodMs.toFixed(3)),
      refusedIncomplete: refused,
      recoveredTurns: after.turns.length,
    },
  }
}

const args = parseArgs(process.argv.slice(2))
const root = mkdtempSync(join(tmpdir(), 'nioma-bench-r18-'))
const report: Record<string, unknown> = {
  generatedAt: new Date().toISOString(),
  runtime: {
    bun: (process.versions as { bun?: string }).bun ?? null,
    node: process.versions.node,
    platform: process.platform,
    arch: process.arch,
  },
  methodology: {
    unit: 'N = 完整轮次（2 条事件：turn/start + turn/end；B 以等量 2N 条加密记录）',
    syncMode: 'each（生产实验默认每次追加 fsync）',
    reps: args.reps,
    cache: '不清理 OS 页缓存；同进程内测量',
    limitation: 'Bun 直跑存储层，不含 Electron 主进程/渲染/utilityProcess 与 UI 开销',
  },
  scales: [],
}
try {
  for (const scale of args.scales) {
    const turns = makeTurns(scale)
    const reps = scale >= 100_000 ? 1 : scale >= 10_000 ? Math.min(2, args.reps) : args.reps
    const scaleRoot = join(root, `scale-${scale}`)
    const result = {
      scale,
      reps,
      plaintext: benchPlaintext(join(scaleRoot, 'plain'), turns, reps),
      prototype: benchPrototype(join(scaleRoot, 'proto'), turns, reps),
      production: benchProduction(join(scaleRoot, 'prod'), turns, reps),
    }
    ;(report.scales as unknown[]).push(result)
    process.stderr.write(`scale ${scale} done\n`)
  }
  report.sessions = benchSessions(root, args.sessions, args.reps)
  process.stderr.write('sessions done\n')
  report.largeMixed = {
    turns: 100,
    richEvery: 2,
    plaintext: benchPlaintext(join(root, 'rich', 'plain'), makeTurns(100, 2), args.reps),
    prototype: benchPrototype(join(root, 'rich', 'proto'), makeTurns(100, 2), args.reps),
    production: benchProduction(join(root, 'rich', 'prod'), makeTurns(100, 2), args.reps),
  }
  process.stderr.write('rich done\n')
  report.crashRecovery = benchCrashRecovery(join(root, 'recovery'), makeTurns(100))
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

const text = JSON.stringify(report, null, 2)
if (args.out) writeFileSync(args.out, `${text}\n`)
process.stdout.write(`${text}\n`)
