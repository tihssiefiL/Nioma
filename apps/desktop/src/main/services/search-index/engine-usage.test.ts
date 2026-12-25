import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, describe, expect, it } from 'vitest'
import type { UsageQuery } from '@nioma/protocol'
import { aggregateUsage } from '../usage-aggregate'
import {
  parseUsageLedgerLine,
  type UsageLedgerEntry,
} from '../usage-ledger'
import {
  TEST_KEY,
  TEST_KEY_ID,
  cleanupHarnesses,
  createHarness,
  type TestHarness,
} from './test-fixtures'
import { SearchIndexEngine, type SearchIndexEngineOptions } from './engine'
import type { UsageLabels } from './messages'

afterEach(() => {
  cleanupHarnesses()
})

const FIXED_NOW = new Date(2026, 5, 15, 12, 0, 0).getTime()
const LABELS: UsageLabels = {
  channels: [{ id: 'ch-1', label: '渠道一' }],
  projects: [{ id: 'p-1', name: '项目一' }],
}

function makeEngine(
  h: TestHarness,
  options: Partial<SearchIndexEngineOptions> = {},
): SearchIndexEngine {
  return new SearchIndexEngine({
    dbPath: h.dbPath,
    sessionsDir: h.sessionsDir,
    ledgerPath: h.ledgerPath,
    key: TEST_KEY,
    keyId: TEST_KEY_ID,
    ...options,
  })
}

function seedEntry(index: number): Omit<UsageLedgerEntry, 'version'> {
  const variants: Array<Partial<UsageLedgerEntry>> = [
    {},
    { projectId: 'p-1', mode: 'agent', channelId: 'ch-1', provider: 'prov-a', modelId: 'model-a' },
    {
      source: 'schedule',
      projectId: 'p-2',
      mode: 'chat',
      channelId: 'ch-2',
      provider: 'prov-b',
      modelId: 'model-b',
      timings: [
        { firstTokenMs: 100, durationMs: 1200, output: 50 },
        { firstTokenMs: 80, durationMs: 600, output: 20 },
      ],
      durationMs: 1800,
      toolCalls: 2,
      changedFiles: 1,
    },
    { estimated: true, source: 'child', status: 'interrupted', timings: [] },
    { status: 'failed', source: 'worker', toolCalls: 1 },
  ]
  return {
    turnId: `t${index}`,
    sessionId: `s${index % 3}`,
    source: 'user',
    status: 'done',
    at: FIXED_NOW - index * 3_600_000,
    input: 100 + index,
    output: 20 + index,
    cacheRead: 5,
    cacheWrite: 1,
    ...(variants[index % variants.length] ?? {}),
  }
}

function lineOf(entry: Omit<UsageLedgerEntry, 'version'>): string {
  return `${JSON.stringify({ version: 1, ...entry })}\n`
}

/** 行内带上较长 provider，便于把账本推到需要多个锚点窗口的大小。 */
function paddedEntry(index: number): Omit<UsageLedgerEntry, 'version'> {
  return {
    ...seedEntry(index),
    provider: `prov-${index % 3}-${'x'.repeat(160)}`,
  }
}

/** 大型合成账本行（约 700+ 字节）：真实超过 64/128 MiB 阈值但控制行数。 */
function bulkEntry(index: number): Omit<UsageLedgerEntry, 'version'> {
  return {
    turnId: `bulk-${index}`,
    sessionId: `sess-${index % 61}`,
    projectId: `proj-${index % 9}`,
    mode: index % 2 === 0 ? 'agent' : 'chat',
    source: index % 5 === 0 ? 'schedule' : 'user',
    channelId: `ch-${index % 4}`,
    provider: `prov-${index % 3}-${'p'.repeat(420)}`,
    modelId: `model-${index % 6}`,
    status: index % 23 === 0 ? 'failed' : 'done',
    at: FIXED_NOW - (index % 200_000) * 60_000,
    timings: [
      {
        firstTokenMs: 60 + (index % 500),
        durationMs: 900 + (index % 2000),
        output: 10 + (index % 90),
      },
      {
        firstTokenMs: 40 + (index % 400),
        durationMs: 700 + (index % 1500),
        output: 5 + (index % 50),
      },
    ],
    durationMs: 5000 + (index % 2000),
    input: 50 + (index % 700),
    output: 10 + (index % 150),
    cacheRead: index % 17,
    cacheWrite: index % 5,
    toolCalls: 1 + (index % 6),
    changedFiles: index % 4,
    ...(index % 40 === 0 ? { estimated: true as const } : {}),
  }
}

/**
 * 按行流式写合成账本（每 1 MiB 一批，避免构造巨型字符串）；同时按
 * `parseUsageLedgerLine` 收集期望条目，等价于 `UsageLedger.readAll()`。
 */
function writeSyntheticLedger(
  path: string,
  targetBytes: number,
  entryFor: (index: number) => Omit<UsageLedgerEntry, 'version'>,
): { entries: UsageLedgerEntry[]; size: number; lines: number } {
  const fd = openSync(path, 'w')
  const entries: UsageLedgerEntry[] = []
  let bytes = 0
  let batch = ''
  let batchBytes = 0
  let index = 0
  try {
    while (bytes < targetBytes) {
      const line = lineOf(entryFor(index))
      const lineBytes = Buffer.byteLength(line)
      const parsed = parseUsageLedgerLine(line)
      if (parsed) entries.push(parsed)
      batch += line
      batchBytes += lineBytes
      bytes += lineBytes
      index += 1
      if (batchBytes >= 1024 * 1024) {
        writeSync(fd, batch)
        batch = ''
        batchBytes = 0
      }
    }
    if (batch) writeSync(fd, batch)
  } finally {
    closeSync(fd)
  }
  return { entries, size: statSync(path).size, lines: index }
}

function expectedSummary(
  entries: UsageLedgerEntry[],
  query: UsageQuery,
  labels: UsageLabels,
): ReturnType<typeof aggregateUsage> {
  const channels = new Map(labels.channels.map((channel) => [channel.id, channel.label]))
  const projects = new Map(labels.projects.map((project) => [project.id, project.name]))
  return aggregateUsage(entries, query, {
    labelFor: (kind, key) => {
      if (kind === 'channel') return channels.get(key)
      if (kind === 'project') return projects.get(key)
      return undefined
    },
  })
}

function assertMatchesLedger(
  engine: SearchIndexEngine,
  h: TestHarness,
  query: Partial<UsageQuery> = {},
): void {
  const fullQuery: UsageQuery = { range: 'all', now: FIXED_NOW, ...query }
  const expectedEntries = h.ledger.readAll()
  expect(engine.usageEntries()).toEqual(expectedEntries)
  expect(engine.usageSummary(fullQuery, LABELS)).toEqual(
    expectedSummary(expectedEntries, fullQuery, LABELS),
  )
}

describe('SearchIndexEngine · 用量增量镜像', () => {
  it('mirrors the ledger on first sync and is idempotent across repeated queries', () => {
    const h = createHarness()
    for (let index = 0; index < 24; index += 1) h.ledger.append(seedEntry(index))
    const engine = makeEngine(h)

    engine.syncUsage()
    const entries = engine.usageEntries()
    expect(entries).toEqual(h.ledger.readAll())
    expect(entries).toHaveLength(24)
    expect(engine.stats().usage).toMatchObject({
      processedOffset: statSync(h.ledgerPath).size,
      entries: 24,
    })
    expect(typeof engine.stats().usage?.lastSyncAt).toBe('number')

    for (const query of [
      { range: 'all' as const },
      { range: '7d' as const },
      { range: '30d' as const },
      { range: 'all' as const, projectId: 'p-1' },
      { range: 'all' as const, channelId: 'ch-1' },
      { range: 'all' as const, modelId: 'model-a' },
      { range: 'all' as const, source: 'schedule' as const },
    ]) {
      assertMatchesLedger(engine, h, query)
    }

    // 重复同步/查询不改变结果。
    for (let repeat = 0; repeat < 3; repeat += 1) {
      engine.syncUsage()
      assertMatchesLedger(engine, h)
    }
    expect(engine.stats().usage?.entries).toBe(24)
    engine.close()
  })

  it('only consumes appended bytes on incremental sync', () => {
    const h = createHarness()
    // 先把账本写到 4 KiB 以上，后续追加不会触发前缀哈希重建。
    for (let index = 0; index < 40; index += 1) h.ledger.append(seedEntry(index))
    expect(statSync(h.ledgerPath).size).toBeGreaterThan(4096)
    const engine = makeEngine(h)
    engine.syncUsage()
    const firstOffset = engine.stats().usage?.processedOffset
    const firstEntries = engine.usageEntries()
    expect(firstEntries).toHaveLength(40)

    for (let index = 40; index < 45; index += 1) h.ledger.append(seedEntry(index))
    engine.syncUsage()
    const nextEntries = engine.usageEntries()
    expect(nextEntries).toHaveLength(45)
    expect(nextEntries.slice(0, 40)).toEqual(firstEntries)
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)
    expect(engine.stats().usage?.processedOffset).toBeGreaterThan(firstOffset!)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('keeps duplicate turnId lines counted separately (no dedupe)', () => {
    const h = createHarness()
    const repeated = seedEntry(1)
    h.ledger.append(repeated)
    h.ledger.append(repeated)
    h.ledger.append(seedEntry(2))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(3)
    assertMatchesLedger(engine, h)
    expect(engine.usageSummary({ range: 'all', now: FIXED_NOW }, LABELS).totals.turns).toBe(3)
    engine.close()
  })

  it('ignores a half-written tail and completes it once appended fully', () => {
    const h = createHarness()
    const first = seedEntry(1)
    writeFileSync(h.ledgerPath, lineOf(first), 'utf8')
    const engine = makeEngine(h)

    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    const offsetAfterFirst = engine.stats().usage?.processedOffset
    expect(offsetAfterFirst).toBe(lineOf(first).length)

    // 半行（无换行）：不插入，偏移停在上一换行之后。
    const halfTarget = seedEntry(2)
    const fullLine = lineOf(halfTarget)
    const half = fullLine.slice(0, Math.floor(fullLine.length / 2))
    appendFileSync(h.ledgerPath, half, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    expect(engine.stats().usage?.processedOffset).toBe(offsetAfterFirst)
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())

    // 补齐半行 + 换行：整行被插入一次。
    appendFileSync(h.ledgerPath, `${fullLine.slice(Math.floor(fullLine.length / 2))}`, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(2)
    expect(engine.usageEntries()[1]).toEqual(h.ledger.readAll()[1])
    assertMatchesLedger(engine, h)

    // 再追加新行：各一次。
    appendFileSync(h.ledgerPath, lineOf(seedEntry(3)), 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(3)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('skips a corrupted combined line and still reads the good line after it', () => {
    const h = createHarness()
    writeFileSync(h.ledgerPath, lineOf(seedEntry(1)), 'utf8')
    const engine = makeEngine(h)
    engine.syncUsage()

    // 半行后续写：拼成坏行 + 好行。
    appendFileSync(h.ledgerPath, '{"turnId":"broken"', 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    appendFileSync(h.ledgerPath, `xxxx\n${lineOf(seedEntry(2))}`, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(2)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('counts a valid tail without trailing newline once, without duplicating later', () => {
    const h = createHarness()
    const first = seedEntry(1)
    const second = seedEntry(2)
    // 合法尾行（无换行）。
    writeFileSync(h.ledgerPath, lineOf(first).trimEnd(), 'utf8')
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)
    assertMatchesLedger(engine, h)

    // 追加换行 + 新行：不重复计入第一行。
    appendFileSync(h.ledgerPath, `\n${lineOf(second)}`, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(2)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('rebuilds on same-inode head rewrite, truncation, inode replacement and deletion', () => {
    const h = createHarness()
    for (let index = 0; index < 10; index += 1) h.ledger.append(seedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    const baseline = engine.usageEntries()
    expect(baseline).toHaveLength(10)

    // 1) 原地改头（同 inode / 同长度，前缀 4 KiB 内变化）：prefix_hash 变 → 重建。
    const original = readFileSync(h.ledgerPath, 'utf8')
    const rewritten = original.replace('"turnId":"t1"', '"turnId":"t9"')
    expect(rewritten.length).toBe(original.length)
    expect(rewritten).not.toBe(original)
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    engine.syncUsage()
    assertMatchesLedger(engine, h)
    expect(engine.usageEntries().some((entry) => entry.turnId === 't9')).toBe(true)
    expect(engine.usageEntries().some((entry) => entry.turnId === 't1')).toBe(false)

    // 2) 截断（size < processed_offset）：重建。
    const truncated = rewritten.split('\n').slice(0, 4).join('\n') + '\n'
    writeFileSync(h.ledgerPath, truncated, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(4)
    assertMatchesLedger(engine, h)

    // 3) 文件被替换（新 inode，通过 rename 覆盖）：file_id 变 → 重建。
    const replacement = `${lineOf(seedEntry(20))}${lineOf(seedEntry(21))}`
    const tempPath = join(h.dir, 'usage-ledger.replacement.jsonl')
    writeFileSync(tempPath, replacement, 'utf8')
    renameSync(tempPath, h.ledgerPath)
    engine.syncUsage()
    expect(engine.usageEntries().map((entry) => entry.turnId)).toEqual(['t20', 't21'])
    assertMatchesLedger(engine, h)

    // 4) 文件被删除：清空。
    rmSync(h.ledgerPath, { force: true })
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual([])
    expect(engine.stats().usage).toBeUndefined()
    assertMatchesLedger(engine, h)

    // 重新出现后再次增量读取。
    writeFileSync(h.ledgerPath, lineOf(seedEntry(30)), 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('handles an empty ledger file and a missing ledger file', () => {
    const h = createHarness()
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual([])
    expect(engine.stats().usage).toBeUndefined()

    writeFileSync(h.ledgerPath, '', 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual([])
    expect(engine.stats().usage).toMatchObject({ processedOffset: 0, entries: 0 })
    assertMatchesLedger(engine, h)

    appendFileSync(h.ledgerPath, lineOf(seedEntry(1)), 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('rolls back on commit failure and stays idempotent after reopening (crash after commit)', () => {
    const h = createHarness()
    for (let index = 0; index < 5; index += 1) h.ledger.append(seedEntry(index))
    let armFailure = false
    const engine = makeEngine(h, {
      hooks: {
        beforeUsageCommit: () => {
          if (armFailure) {
            armFailure = false
            throw new Error('injected usage commit failure')
          }
        },
      },
    })
    engine.syncUsage()
    const entriesBefore = engine.usageEntries()
    const offsetBefore = engine.stats().usage?.processedOffset

    for (let index = 5; index < 8; index += 1) h.ledger.append(seedEntry(index))
    armFailure = true
    expect(() => engine.syncUsage()).toThrow('injected usage commit failure')
    // 事务回滚：行与偏移保持旧状态，下次从旧偏移重读。
    expect(engine.usageEntries()).toEqual(entriesBefore)
    expect(engine.stats().usage?.processedOffset).toBe(offsetBefore)

    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(8)
    assertMatchesLedger(engine, h)
    engine.close()

    // 提交后「崩溃」（直接关闭重开）：再次同步不重复插入。
    const reopened = makeEngine(h)
    reopened.syncUsage()
    expect(reopened.usageEntries()).toHaveLength(8)
    assertMatchesLedger(reopened, h)
    reopened.close()
  })

  it('stores boundary anchors and skips transactions when the ledger is unchanged', () => {
    const h = createHarness()
    h.ledger.append(seedEntry(0))
    const engine = makeEngine(h)
    engine.syncUsage()
    const size = statSync(h.ledgerPath).size
    const first = engine.usageSourceRecord()
    expect(first).toBeDefined()
    expect(first).toMatchObject({ processedOffset: size, size })
    expect(first!.prefixHash).toMatch(/^[0-9a-f]{64}$/)
    expect(first!.tailHash).toMatch(/^[0-9a-f]{64}$/)
    expect(typeof first!.mtimeMs).toBe('number')
    expect(typeof first!.ctimeMs).toBe('number')
    expect(typeof first!.updatedAt).toBe('number')
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.counters.usageChunkCommits).toBe(1)

    // 未变化：不写事务、不重建（mtime/ctime 快照需精确往返）。
    engine.syncUsage()
    engine.usageSummary({ range: 'all', now: FIXED_NOW }, LABELS)
    expect(engine.counters.usageChunkCommits).toBe(1)
    expect(engine.counters.usageRebuilds).toBe(1)

    // 小于 4 KiB 的文件追加：边界相对的前缀锚点保持稳定，增量续读而不是重建。
    h.ledger.append(seedEntry(1))
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.counters.usageChunkCommits).toBeGreaterThan(1)
    const second = engine.usageSourceRecord()!
    expect(second.processedOffset).toBe(statSync(h.ledgerPath).size)
    expect(second.size).toBe(statSync(h.ledgerPath).size)
    expect(engine.usageEntries()).toHaveLength(2)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('splits JSONL on raw newline bytes across chunks: UTF-8, emoji, escapes and CRLF', () => {
    const h = createHarness()
    const tricky: Omit<UsageLedgerEntry, 'version'> = {
      turnId: 't-中文🚀-"quoted"',
      sessionId: '会话-αβγ-é',
      projectId: '项目-一',
      mode: 'agent',
      source: 'user',
      channelId: '渠道😀',
      provider: '提供者\\反斜杠\t制表"引号"',
      modelId: `模型-🚀-${'深'.repeat(30)}`,
      status: 'done',
      at: FIXED_NOW,
      timings: [{ firstTokenMs: 12, durationMs: 345, output: 6 }],
      durationMs: 400,
      input: 10,
      output: 20,
      cacheRead: 3,
      cacheWrite: 4,
      toolCalls: 2,
      changedFiles: 1,
    }
    writeFileSync(h.ledgerPath, `${lineOf(tricky)}${lineOf(seedEntry(2))}`, 'utf8')
    expect(Buffer.byteLength(lineOf(tricky))).toBeGreaterThan(200)
    // 11 字节块必然把多字节 UTF-8 字符/emoji 切在块边界上。
    const engine = makeEngine(h, { usageChunkBytes: 11 })
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)
    assertMatchesLedger(engine, h)

    // CRLF：\r 与 \n 分属相邻块时也按同一行语义解析。
    appendFileSync(h.ledgerPath, lineOf(seedEntry(3)).replace('\n', '\r\n'), 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('reads an overlong line spanning many chunks and skips an overlong corrupt line', () => {
    const h = createHarness()
    const long: Omit<UsageLedgerEntry, 'version'> = {
      ...seedEntry(1),
      provider: `长${'文'.repeat(600)}`,
      modelId: `🚀${'emoji'.repeat(80)}`,
    }
    writeFileSync(h.ledgerPath, `${lineOf(long)}${lineOf(seedEntry(2))}`, 'utf8')
    expect(Buffer.byteLength(lineOf(long))).toBeGreaterThan(1500)
    const engine = makeEngine(h, { usageChunkBytes: 37 })
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)

    // 跨多块的坏行（无换行直到块后）被整行跳过，后续好行照常索引。
    const broken = `{"turnId":${'x'.repeat(1600)}\n${lineOf(seedEntry(4))}`
    writeFileSync(h.ledgerPath, broken, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.usageEntries()).toHaveLength(1)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('handles a chunk-spanning half line, later completion and a valid tail without newline', () => {
    const h = createHarness()
    const first = seedEntry(1)
    const second: Omit<UsageLedgerEntry, 'version'> = {
      ...seedEntry(2),
      provider: `中文🚀${'尾'.repeat(120)}`,
    }
    const line1 = Buffer.from(lineOf(first), 'utf8')
    const line2 = Buffer.from(lineOf(second), 'utf8')
    const cut = Math.floor(line2.length / 2)
    writeFileSync(h.ledgerPath, Buffer.concat([line1, line2.subarray(0, cut)]))
    const engine = makeEngine(h, { usageChunkBytes: 17 })
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(1)
    expect(engine.stats().usage?.processedOffset).toBe(line1.length)
    expect(engine.counters.usageRebuilds).toBe(1)

    // 补齐半行（含换行）：只插入一次。
    appendFileSync(h.ledgerPath, line2.subarray(cut))
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)
    expect(engine.counters.usageRebuilds).toBe(1)

    // 追加跨多块的合法尾行（无换行）：计入一次，偏移到文件尾。
    const third: Omit<UsageLedgerEntry, 'version'> = {
      ...seedEntry(3),
      provider: `尾行${'长'.repeat(300)}`,
    }
    const tailLine = lineOf(third).trimEnd()
    expect(Buffer.byteLength(tailLine)).toBeGreaterThan(300)
    appendFileSync(h.ledgerPath, tailLine, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(3)
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.stats().usage?.processedOffset).toBe(statSync(h.ledgerPath).size)

    // 再追加换行 + 新行：不重复计入第三行。
    appendFileSync(h.ledgerPath, `\n${lineOf(seedEntry(5))}`, 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(4)
    expect(engine.usageEntries()).toEqual(h.ledger.readAll())
    expect(engine.counters.usageRebuilds).toBe(1)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('commits per chunk and resumes after an interrupted sync without gaps or duplicates', () => {
    const h = createHarness()
    const count = 48
    const lines = Array.from({ length: count }, (_, index) => lineOf(seedEntry(index)))
    writeFileSync(h.ledgerPath, lines.join(''), 'utf8')
    const all = h.ledger.readAll()
    let commitCalls = 0
    const engine = makeEngine(h, {
      usageChunkBytes: 128,
      hooks: {
        beforeUsageCommit: () => {
          commitCalls += 1
          if (commitCalls === 3) throw new Error('injected chunk failure')
        },
      },
    })
    expect(() => engine.syncUsage()).toThrow('injected chunk failure')
    // 前两个块事务已提交，第三个块回滚：偏移与已提交行严格对应。
    expect(engine.counters.usageChunkCommits).toBe(2)
    expect(engine.counters.usageRebuilds).toBe(1)
    const partial = engine.usageEntries()
    expect(partial.length).toBeGreaterThan(0)
    expect(partial.length).toBeLessThan(all.length)
    expect(isDeepStrictEqual(partial, all.slice(0, partial.length))).toBe(true)
    const expectedOffset = Buffer.byteLength(lines.slice(0, partial.length).join(''), 'utf8')
    expect(engine.stats().usage?.processedOffset).toBe(expectedOffset)
    expect(engine.usageSourceRecord()?.processedOffset).toBe(expectedOffset)
    const fullSize = statSync(h.ledgerPath).size
    expect(expectedOffset).toBeLessThan(fullSize)
    engine.close()

    // 重启（新引擎、无失败注入）从持久化偏移续读，不是重建。
    const resumed = makeEngine(h, { usageChunkBytes: 128 })
    resumed.syncUsage()
    expect(resumed.counters.usageRebuilds).toBe(0)
    expect(resumed.usageEntries()).toHaveLength(all.length)
    expect(isDeepStrictEqual(resumed.usageEntries(), all)).toBe(true)
    expect(resumed.stats().usage?.processedOffset).toBe(fullSize)
    assertMatchesLedger(resumed, h)
    resumed.close()
  })

  it('rolls back a full rebuild atomically when its first chunk commit fails', () => {
    const h = createHarness()
    for (let index = 0; index < 12; index += 1) h.ledger.append(paddedEntry(index))
    let fail = false
    const engine = makeEngine(h, {
      usageChunkBytes: 512,
      hooks: {
        beforeUsageCommit: () => {
          if (fail) throw new Error('injected rebuild failure')
        },
      },
    })
    engine.syncUsage()
    const baselineEntries = engine.usageEntries()
    const baselineRecord = engine.usageSourceRecord()
    const baselineCommits = engine.counters.usageChunkCommits
    expect(baselineEntries).toHaveLength(12)

    // 头部改写（同长度）触发重建；第一块提交前失败 → 旧索引与旧元数据保持。
    const original = readFileSync(h.ledgerPath, 'utf8')
    const rewritten = original.replace('"turnId":"t1"', '"turnId":"t9"')
    expect(rewritten.length).toBe(original.length)
    expect(rewritten).not.toBe(original)
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    fail = true
    expect(() => engine.syncUsage()).toThrow('injected rebuild failure')
    expect(isDeepStrictEqual(engine.usageEntries(), baselineEntries)).toBe(true)
    expect(engine.usageSourceRecord()).toEqual(baselineRecord)
    expect(engine.counters.usageChunkCommits).toBe(baselineCommits)
    expect(engine.counters.usageRebuilds).toBe(1)

    fail = false
    engine.syncUsage()
    expect(isDeepStrictEqual(engine.usageEntries(), h.ledger.readAll())).toBe(true)
    expect(engine.counters.usageRebuilds).toBe(2)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('rebuilds on same-inode same-size in-place edits outside both anchor windows', () => {
    const h = createHarness()
    for (let index = 0; index < 60; index += 1) h.ledger.append(paddedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    const original = readFileSync(h.ledgerPath, 'utf8')
    const size = statSync(h.ledgerPath).size
    expect(size).toBeGreaterThan(16 * 1024)
    let position = -1
    let searchFrom = 0
    while (searchFrom < original.length) {
      const at = original.indexOf('"turnId":"t', searchFrom)
      if (at < 0) break
      if (at > 4096 && at + 32 < size - 4096) {
        position = at
        break
      }
      searchFrom = at + 1
    }
    expect(position).toBeGreaterThan(4096)
    const valuePos = position + '"turnId":"'.length
    const replacement = original[valuePos] === 'z' ? 'y' : 'z'
    const rewritten = original.slice(0, valuePos) + replacement + original.slice(valuePos + 1)
    expect(rewritten.length).toBe(original.length)
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    // 部分文件系统时间戳粒度较粗时显式推进 mtime，确保快照变化。
    const future = new Date(Date.now() + 10_000)
    utimesSync(h.ledgerPath, future, future)

    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(2)
    expect(isDeepStrictEqual(engine.usageEntries(), h.ledger.readAll())).toBe(true)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('uses the boundary tail anchor on growth: clean append continues, tail change rebuilds', () => {
    const h = createHarness()
    for (let index = 0; index < 60; index += 1) h.ledger.append(paddedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    const before = engine.usageSourceRecord()!
    expect(before.processedOffset).toBe(statSync(h.ledgerPath).size)

    // 正常追加：前缀/边界尾锚点匹配，增量读取而非重建。
    h.ledger.append(paddedEntry(100))
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.usageEntries()).toHaveLength(61)
    const afterAppend = engine.usageSourceRecord()!
    expect(afterAppend.prefixHash).toBe(before.prefixHash)
    expect(afterAppend.tailHash).not.toBe(before.tailHash)
    expect(afterAppend.processedOffset).toBe(statSync(h.ledgerPath).size)
    assertMatchesLedger(engine, h)

    // 修改已提交区间尾部 4 KiB 窗口内的字节，再追加一行（走增长路径）→ 尾锚点不符重建。
    const storedOffset = afterAppend.processedOffset
    const original = readFileSync(h.ledgerPath, 'utf8')
    const lastTurnId = original.lastIndexOf('"turnId":"t')
    expect(lastTurnId).toBeGreaterThan(storedOffset - 4096)
    const valuePos = lastTurnId + '"turnId":"'.length
    const replacement = original[valuePos] === 'q' ? 'w' : 'q'
    const rewritten = original.slice(0, valuePos) + replacement + original.slice(valuePos + 1)
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original))
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    h.ledger.append(paddedEntry(101))
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(2)
    expect(isDeepStrictEqual(engine.usageEntries(), h.ledger.readAll())).toBe(true)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('uses the prefix anchor on growth: prefix change before append rebuilds', () => {
    const h = createHarness()
    for (let index = 0; index < 40; index += 1) h.ledger.append(paddedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    const original = readFileSync(h.ledgerPath, 'utf8')
    const turnIdPos = original.indexOf('"turnId":"t')
    expect(turnIdPos).toBeGreaterThan(-1)
    expect(turnIdPos).toBeLessThan(4096)
    const valuePos = turnIdPos + '"turnId":"'.length
    const replacement = original[valuePos] === 'r' ? 'k' : 'r'
    const rewritten = original.slice(0, valuePos) + replacement + original.slice(valuePos + 1)
    expect(Buffer.byteLength(rewritten)).toBe(Buffer.byteLength(original))
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    h.ledger.append(paddedEntry(200))
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(2)
    expect(isDeepStrictEqual(engine.usageEntries(), h.ledger.readAll())).toBe(true)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('documents the residual limitation: interior rewrite + append is invisible to boundary anchors', () => {
    const h = createHarness()
    for (let index = 0; index < 80; index += 1) h.ledger.append(paddedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    const storedOffset = engine.usageSourceRecord()!.processedOffset
    const size = statSync(h.ledgerPath).size
    const original = readFileSync(h.ledgerPath, 'utf8')
    let position = -1
    let from = 0
    while (from < original.length) {
      const at = original.indexOf('"turnId":"t', from)
      if (at < 0) break
      if (at > 4096 && at + 32 < storedOffset - 4096) {
        position = at
        break
      }
      from = at + 1
    }
    expect(position).toBeGreaterThan(0)
    const valuePos = position + '"turnId":"'.length
    const replacement = original[valuePos] === 'm' ? 'n' : 'm'
    const rewritten = original.slice(0, valuePos) + replacement + original.slice(valuePos + 1)
    expect(Buffer.byteLength(rewritten)).toBe(size)
    writeFileSync(h.ledgerPath, rewritten, 'utf8')
    h.ledger.append(paddedEntry(300))
    engine.syncUsage()
    // 已知残余限制：位于 [4 KiB, storedOffset-4 KiB) 中间区间的原地改写再加
    // 追加增长时，前缀/尾锚点均不变，mtime/ctime 变化与正常追加无法区分；
    // 本测试显式记录此时增量续读会保留旧行（不崩溃、不重复，但内容陈旧）。
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.usageEntries()).toHaveLength(81)
    expect(isDeepStrictEqual(engine.usageEntries(), h.ledger.readAll())).toBe(false)
    engine.close()
  })

  it('rebuilds when the ledger is truncated to empty after being indexed', () => {
    const h = createHarness()
    for (let index = 0; index < 5; index += 1) h.ledger.append(seedEntry(index))
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.usageEntries()).toHaveLength(5)
    writeFileSync(h.ledgerPath, '', 'utf8')
    engine.syncUsage()
    expect(engine.usageEntries()).toEqual([])
    expect(engine.stats().usage).toMatchObject({ processedOffset: 0, entries: 0 })
    expect(engine.counters.usageRebuilds).toBe(2)
    assertMatchesLedger(engine, h)
    engine.close()
  })

  it('drops and recreates a legacy schema v1 database on open', () => {
    const h = createHarness()
    for (let index = 0; index < 6; index += 1) h.ledger.append(seedEntry(index))
    const seedEngine = makeEngine(h)
    seedEngine.syncUsage()
    expect(seedEngine.usageEntries()).toHaveLength(6)
    seedEngine.close()

    // 模拟第一版 schema：usage_sources 无 tail_hash/mtime_ms/ctime_ms，user_version=1。
    const raw = new Database(h.dbPath)
    try {
      raw.pragma('temp_store = MEMORY')
      raw.pragma("cipher='sqlcipher'")
      raw.pragma('legacy=4')
      raw.pragma(`key='${TEST_KEY.toString('base64').replaceAll("'", "''")}'`)
      raw.exec('DROP TABLE usage_entries')
      raw.exec('DROP TABLE usage_sources')
      raw.exec(`CREATE TABLE usage_sources (
        source_key TEXT PRIMARY KEY, file_id TEXT NOT NULL, size INTEGER NOT NULL,
        processed_offset INTEGER NOT NULL, prefix_hash TEXT NOT NULL, updated_at INTEGER NOT NULL
      )`)
      raw.exec(`CREATE TABLE usage_entries (
        row_id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT NOT NULL,
        byte_offset INTEGER NOT NULL, turn_id TEXT NOT NULL, session_id TEXT NOT NULL,
        project_id TEXT, mode TEXT, source TEXT NOT NULL, channel_id TEXT, provider TEXT,
        model_id TEXT, status TEXT NOT NULL, at INTEGER NOT NULL, timings TEXT,
        duration_ms INTEGER, input INTEGER NOT NULL, output INTEGER NOT NULL,
        cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, tool_calls INTEGER,
        changed_files INTEGER, estimated INTEGER NOT NULL DEFAULT 0,
        UNIQUE(source_key, byte_offset)
      )`)
      raw.pragma('user_version = 1')
      raw.prepare("UPDATE index_meta SET value = '1' WHERE key = 'schema_version'").run()
    } finally {
      raw.close()
    }

    const upgraded = makeEngine(h)
    expect(upgraded.describe().userVersion).toBe(2)
    // 派生库整库重建：旧用量镜像清空，按账本重新同步后恢复一致。
    expect(upgraded.usageEntries()).toEqual([])
    upgraded.syncUsage()
    expect(upgraded.counters.usageRebuilds).toBe(1)
    expect(upgraded.usageEntries()).toHaveLength(6)
    expect(isDeepStrictEqual(upgraded.usageEntries(), h.ledger.readAll())).toBe(true)
    assertMatchesLedger(upgraded, h)
    upgraded.close()
  })

  it('advances usage sync one chunk per step: begin/step is re-entrant, idempotent and cancel closes cleanly', () => {
    const h = createHarness()
    const { entries: expected, size } = writeSyntheticLedger(h.ledgerPath, 21 * 1024, bulkEntry)
    const engine = makeEngine(h, { usageChunkBytes: 4096 })
    engine.beginUsageSync()
    expect(engine.usageSyncPending()).toBe(true)
    // 第一次 step 只完成第一个分块，尚未整本同步完。
    expect(engine.stepUsageSync()).toBe(false)
    expect(engine.counters.usageChunkCommits).toBeGreaterThanOrEqual(1)
    expect(engine.stats().usage?.processedOffset).toBeLessThan(size)
    let steps = 1
    while (!engine.stepUsageSync()) {
      steps += 1
      if (steps > 1000) throw new Error('usage sync did not finish')
    }
    expect(steps).toBeGreaterThan(1)
    expect(engine.usageSyncPending()).toBe(false)
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.stats().usage).toMatchObject({ processedOffset: size, entries: expected.length })
    // 完成后再次 begin/step：固定大小锚点判定未变化，不发生新提交。
    const commitsBefore = engine.counters.usageChunkCommits
    engine.beginUsageSync()
    expect(engine.stepUsageSync()).toBe(true)
    expect(engine.counters.usageChunkCommits).toBe(commitsBefore)
    expect(engine.usageSyncPending()).toBe(false)
    engine.close()

    // 中途取消：关闭 fd、清除进行中状态；重新打开后可从头恢复且结果一致。
    const h2 = createHarness()
    writeSyntheticLedger(h2.ledgerPath, 21 * 1024, bulkEntry)
    const cancelled = makeEngine(h2, { usageChunkBytes: 4096 })
    cancelled.beginUsageSync()
    expect(cancelled.stepUsageSync()).toBe(false)
    cancelled.cancelUsageSync()
    expect(cancelled.usageSyncPending()).toBe(false)
    cancelled.cancelUsageSync()
    cancelled.close()
  })

  it('mirrors and aggregates a ledger larger than 64 MiB without a single-read limit', () => {
    const h = createHarness()
    const targetBytes = 65 * 1024 * 1024
    const { entries: expected, size } = writeSyntheticLedger(h.ledgerPath, targetBytes, bulkEntry)
    expect(size).toBeGreaterThan(64 * 1024 * 1024)
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.counters.usageChunkCommits).toBeGreaterThan(1)
    expect(engine.stats().usage).toMatchObject({ processedOffset: size, entries: expected.length })
    const actual = engine.usageEntries()
    expect(actual).toHaveLength(expected.length)
    expect(isDeepStrictEqual(actual, expected)).toBe(true)

    // 直接对 UsageLedger.readAll() 的原始聚合核对（65 MiB 规模可承受一次原读取）。
    const rawEntries = h.ledger.readAll()
    expect(isDeepStrictEqual(rawEntries, expected)).toBe(true)
    const query: UsageQuery = { range: 'all', now: FIXED_NOW }
    expect(engine.usageSummary(query, LABELS)).toEqual(expectedSummary(rawEntries, query, LABELS))

    // 再次查询只做固定大小锚点读：不重建、不重复提交。
    const commitsBefore = engine.counters.usageChunkCommits
    const query30: UsageQuery = { range: '30d', now: FIXED_NOW }
    expect(engine.usageSummary(query30, LABELS)).toEqual(expectedSummary(expected, query30, LABELS))
    expect(engine.counters.usageChunkCommits).toBe(commitsBefore)
    expect(engine.counters.usageRebuilds).toBe(1)
    engine.close()
  }, 180_000)

  it('mirrors and aggregates a ledger larger than 128 MiB', () => {
    const h = createHarness()
    const targetBytes = 129 * 1024 * 1024
    const { entries: expected, size } = writeSyntheticLedger(h.ledgerPath, targetBytes, bulkEntry)
    expect(size).toBeGreaterThan(128 * 1024 * 1024)
    const engine = makeEngine(h)
    engine.syncUsage()
    expect(engine.counters.usageRebuilds).toBe(1)
    expect(engine.counters.usageChunkCommits).toBeGreaterThan(1)
    expect(engine.stats().usage?.processedOffset).toBe(size)
    const actual = engine.usageEntries()
    expect(actual).toHaveLength(expected.length)
    expect(isDeepStrictEqual(actual, expected)).toBe(true)
    const query: UsageQuery = { range: 'all', now: FIXED_NOW }
    expect(engine.usageSummary(query, LABELS)).toEqual(expectedSummary(expected, query, LABELS))
    engine.close()
  }, 300_000)
})
