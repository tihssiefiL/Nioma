import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  UsageLedger,
  backfillEntries,
  parseUsageLedgerLine,
  type BackfillSession,
} from './usage-ledger'

let tempDir: string | null = null

function createLedger(): UsageLedger {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-usage-ledger-'))
  return new UsageLedger({
    ledgerPath: join(tempDir, 'usage-ledger.jsonl'),
    metaPath: join(tempDir, 'usage-ledger.meta.json'),
  })
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

const baseEntry = {
  turnId: 't1',
  sessionId: 's1',
  source: 'user' as const,
  status: 'done' as const,
  at: 1000,
  input: 100,
  output: 20,
  cacheRead: 60,
  cacheWrite: 5,
}

describe('parseUsageLedgerLine', () => {
  it('parses a valid entry and recomputes total', () => {
    expect(parseUsageLedgerLine(JSON.stringify({ version: 1, ...baseEntry }))).toMatchObject({
      turnId: 't1',
      sessionId: 's1',
      input: 100,
      output: 20,
      cacheRead: 60,
      cacheWrite: 5,
      total: 185,
    })
  })

  it('skips damaged lines and entries without any tokens', () => {
    expect(parseUsageLedgerLine('not-json')).toBeNull()
    expect(
      parseUsageLedgerLine(
        JSON.stringify({ ...baseEntry, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      ),
    ).toBeNull()
  })
})

describe('UsageLedger', () => {
  it('appends, reads back, and keeps meta state', () => {
    const ledger = createLedger()
    expect(ledger.exists()).toBe(false)
    expect(ledger.readAll()).toEqual([])
    expect(ledger.append(baseEntry)).toBe(true)
    expect(ledger.append({ ...baseEntry, turnId: 't2' })).toBe(true)
    expect(ledger.readAll().map((entry) => entry.turnId)).toEqual(['t1', 't2'])
    ledger.markBackfilled(123)
    expect(ledger.readMeta()).toEqual({ version: 1, backfilledAt: 123 })
  })

  it('skips damaged lines already on disk', () => {
    const ledger = createLedger()
    mkdirSync(tempDir!, { recursive: true })
    writeFileSync(
      join(tempDir!, 'usage-ledger.jsonl'),
      `${JSON.stringify({ version: 1, ...baseEntry })}\nnot-json\n{"turnId":"broken"}\n`,
      'utf8',
    )
    expect(ledger.readAll()).toHaveLength(1)
  })
})

describe('backfillEntries', () => {
  const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  })

  it('takes the first cumulative snapshot and differences later ones', () => {
    const session: BackfillSession = {
      sessionId: 's1',
      projectId: 'p1',
      mode: 'agent',
      channelId: 'c1',
      source: 'user',
      turns: [
        { id: 't1', modelId: 'm1', usage: usage(100, 20), startedAt: 1, status: 'done', steps: [], changes: [] },
        { id: 't2', modelId: 'm1', usage: usage(260, 70), startedAt: 2, status: 'done', steps: [{}, {}], changes: [{}] },
      ],
    }
    const entries = backfillEntries([session])
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ turnId: 't1', input: 100, output: 20, total: 120, estimated: true })
    expect(entries[1]).toMatchObject({
      turnId: 't2',
      input: 160,
      output: 50,
      total: 210,
      toolCalls: 2,
      changedFiles: 1,
      estimated: true,
      channelId: 'c1',
    })
  })

  it('restarts from the full snapshot when a rewind shrinks the total', () => {
    const session: BackfillSession = {
      sessionId: 's1',
      source: 'user',
      turns: [
        { id: 't1', usage: usage(500, 100), startedAt: 1, status: 'done' },
        { id: 't2', usage: usage(80, 30), startedAt: 2, status: 'done' },
      ],
    }
    const entries = backfillEntries([session])
    expect(entries[1]).toMatchObject({ turnId: 't2', input: 80, output: 30, total: 110 })
  })

  it('skips turns without usage and already-backfilled turn ids', () => {
    const session: BackfillSession = {
      sessionId: 's1',
      source: 'user',
      turns: [
        { id: 't1', startedAt: 1, status: 'failed' },
        { id: 't2', usage: usage(50, 10), startedAt: 2, status: 'done' },
      ],
    }
    expect(backfillEntries([session], new Set(['t2']))).toEqual([])
  })
})

it('drops malformed timings without losing valid usage', () => {
  const valid = { firstTokenMs: 50, durationMs: 150, output: 3 }
  const line = JSON.stringify({
    turnId: 't', sessionId: 's', source: 'user', status: 'done', at: 1, output: 3,
    timings: [null, {}, { ...valid, durationMs: 40 }, valid],
  })
  expect(parseUsageLedgerLine(line)?.timings).toEqual([valid])
})
