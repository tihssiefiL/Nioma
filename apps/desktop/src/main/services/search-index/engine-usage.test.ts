import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { UsageQuery } from '@nioma/protocol'
import { aggregateUsage } from '../usage-aggregate'
import type { UsageLedgerEntry } from '../usage-ledger'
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
})
