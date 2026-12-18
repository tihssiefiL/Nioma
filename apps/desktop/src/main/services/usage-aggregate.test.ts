import { describe, expect, it } from 'vitest'
import type { UsageLedgerEntry } from './usage-ledger'
import { aggregateUsage, localDateKey } from './usage-aggregate'

const DAY = 24 * 60 * 60 * 1000

function entry(overrides: Partial<UsageLedgerEntry>): UsageLedgerEntry {
  return {
    version: 1,
    turnId: 't',
    sessionId: 's',
    source: 'user',
    status: 'done',
    at: Date.UTC(2026, 0, 10, 4, 0, 0),
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    ...overrides,
  }
}

describe('localDateKey', () => {
  it('uses the local calendar date rather than UTC', () => {
    // 本地时间 1 月 10 日 23:30 仍是 1 月 10 日，不能因为 UTC 已跨日而写成 11 日。
    const local = new Date(2026, 0, 10, 23, 30, 0).getTime()
    expect(localDateKey(local)).toBe('2026-01-10')
  })
})

describe('aggregateUsage', () => {
  const now = new Date(2026, 0, 10, 12, 0, 0).getTime()
  const today = new Date(2026, 0, 10, 9, 0, 0).getTime()
  const yesterday = new Date(2026, 0, 9, 9, 0, 0).getTime()

  it('fills zero buckets and summarizes 7 days up to today', () => {
    const summary = aggregateUsage(
      [
        entry({ turnId: 'a', sessionId: 's1', at: today, input: 100, output: 20, cacheRead: 40 }),
        entry({ turnId: 'b', sessionId: 's1', at: yesterday, input: 10, output: 5 }),
      ],
      { range: '7d', now },
    )
    expect(summary.days).toHaveLength(7)
    expect(summary.days[6]?.date).toBe('2026-01-10')
    expect(summary.days[6]).toMatchObject({ input: 100, output: 20, cacheRead: 40, turns: 1 })
    expect(summary.days[5]).toMatchObject({ input: 10, output: 5, turns: 1 })
    expect(summary.days[0]).toMatchObject({ total: 0, turns: 0 })
    expect(summary.totals).toMatchObject({
      turns: 2,
      sessions: 1,
      input: 110,
      output: 25,
      cacheRead: 40,
      activeDays: 2,
    })
    expect(summary.totals.cacheHitRate).toBeCloseTo(40 / 150)
  })

  it('filters by project, channel, model and source', () => {
    const entries = [
      entry({ turnId: 'a', projectId: 'p1', channelId: 'c1', modelId: 'm1', source: 'user', at: today }),
      entry({ turnId: 'b', projectId: 'p2', channelId: 'c2', modelId: 'm2', source: 'child', at: today }),
    ]
    expect(aggregateUsage(entries, { range: '30d', now, projectId: 'p1' }).totals.turns).toBe(1)
    expect(aggregateUsage(entries, { range: '30d', now, source: 'child' }).totals.turns).toBe(1)
    expect(aggregateUsage(entries, { range: '30d', now, modelId: 'm2' }).models[0]).toMatchObject({
      key: 'm2',
      turns: 1,
    })
  })

  it('breaks down models, sources, hours and weekday-hours', () => {
    const summary = aggregateUsage(
      [
        entry({ turnId: 'a', sessionId: 's1', modelId: 'm1', at: today }),
        entry({ turnId: 'b', sessionId: 's2', modelId: 'm2', at: today }),
        entry({ turnId: 'c', sessionId: 's2', modelId: 'm1', source: 'git', at: today }),
      ],
      { range: '30d', now },
    )
    expect(summary.models.map((row) => row.key)).toEqual(['m1', 'm2'])
    expect(summary.models[0]).toMatchObject({ turns: 2, sessions: 2, total: 30 })
    expect(summary.sources.find((row) => row.key === 'git')).toMatchObject({ label: 'Git 辅助', turns: 1 })
    expect(summary.hours).toHaveLength(24)
    expect(summary.hours[9]).toMatchObject({ hour: 9, turns: 3, total: 45 })
    expect(summary.weekdayHours).toHaveLength(168)
    const weekday = new Date(today).getDay()
    expect(summary.weekdayHours.find((row) => row.weekday === weekday && row.hour === 9)).toMatchObject({
      turns: 3,
    })
  })

  it('uses labels, handles empty data and counts estimated entries', () => {
    const empty = aggregateUsage([], { range: '7d', now })
    expect(empty.totals).toMatchObject({ turns: 0, sessions: 0, cacheHitRate: null, activeDays: 0 })
    expect(empty.firstAt).toBeNull()
    expect(empty.days).toHaveLength(7)

    const summary = aggregateUsage(
      [
        entry({ turnId: 'a', projectId: 'p1', channelId: 'c1', modelId: 'm1', at: today, estimated: true }),
        entry({ turnId: 'b', projectId: 'p2', channelId: 'c1', modelId: 'm1', at: today }),
      ],
      { range: '30d', now },
      {
        labelFor: (kind, key) => (kind === 'project' ? (key === 'p1' ? '项目一' : '项目二') : kind === 'channel' ? '渠道一' : undefined),
      },
    )
    expect(summary.projects.map((row) => row.label)).toEqual(['项目一', '项目二'])
    expect(summary.channels[0]?.label).toBe('渠道一')
    expect(summary.estimatedEntries).toBe(1)
  })
})

it('separates channels and weights speed by generation time across calls', () => {
  const a = entry({ channelId: 'a', modelId: 'm', timings: [
    { firstTokenMs: 100, durationMs: 1100, output: 11 },
    { firstTokenMs: 300, durationMs: 3300, output: 61 },
  ] })
  const b = entry({ channelId: 'b', modelId: 'm', timings: [
    { firstTokenMs: 80, durationMs: 90, output: 1 },
  ] })
  const query = { range: '7d' as const, now: a.at }
  const rows = aggregateUsage([entry({}), a, b], query).performance
  expect(rows).toMatchObject([
    { channel: 'a', samples: 2, medianMs: 200, p95Ms: 300, meanDurationMs: 2200, tokensPerSecond: 17.5 },
    { channel: 'b', samples: 1, tokensPerSecond: null },
  ])
  expect(aggregateUsage([a, b], { ...query, channelId: 'b' }).performance).toHaveLength(1)
})
