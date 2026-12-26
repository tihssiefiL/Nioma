import { describe, expect, it } from 'vitest'
import type { Usage } from '@nioma/protocol'
import {
  aggregateUsage,
  buildDelegationBatchSummary,
  reconcileBatchWithLedger,
  summarizeUsage,
  type BatchMeta,
} from './delegation-batch'

const usage = (overrides: Partial<Usage> = {}): Usage => ({
  input: 100,
  output: 50,
  cacheRead: 20,
  cacheWrite: 5,
  total: 175,
  billing: { source: 'reported', currency: 'CNY', amount: 0.01 },
  ...overrides,
})

function meta(): BatchMeta {
  return {
    batchId: 'parent-run',
    parentSessionId: 'parent-session',
    parentRunId: 'parent-run',
    startedAt: 1000,
    children: [
      {
        childSessionId: 'child-1',
        childRunId: 'run-1',
        title: '任务1',
        role: 'explore',
        status: 'done',
        startedAt: 1100,
        finishedAt: 1600,
        durationMs: 500,
        delivery: {
          status: 'verified',
          role: 'explore',
          runStatus: 'done',
          changedFiles: [],
          acceptance: {
            configured: true,
            passed: true,
            checkedFiles: [],
            missingExpectedFiles: [],
            unchangedExpectedFiles: [],
            readOnlyViolations: [],
            verification: 'not-run',
          },
          failures: [],
          truncated: false,
          note: 'ok',
        },
        usage: summarizeUsage(usage()),
      },
      {
        childSessionId: 'child-2',
        childRunId: 'run-2',
        title: '任务2',
        role: 'implement',
        status: 'timeout',
        startedAt: 1200,
        finishedAt: 1700,
        durationMs: 500,
        delivery: {
          status: 'timeout',
          role: 'implement',
          runStatus: 'done',
          changedFiles: ['src/a.ts'],
          acceptance: {
            configured: false,
            passed: null,
            checkedFiles: [],
            missingExpectedFiles: [],
            unchangedExpectedFiles: [],
            readOnlyViolations: [],
            verification: 'not-run',
          },
          failures: ['超时'],
          truncated: false,
          note: 'timeout',
        },
        usage: summarizeUsage(
          usage({
            input: 200,
            output: 100,
            cacheRead: 0,
            cacheWrite: 0,
            total: 300,
            billing: { source: 'official', currency: 'CNY', amount: 0.04 },
          }),
        ),
      },
    ],
  }
}

describe('父子 Agent 批次 Token 与费用汇总', () => {
  it('汇总父自身 + 子任务，不重复累计，并区分并行墙钟', () => {
    const summary = buildDelegationBatchSummary({
      meta: meta(),
      parentUsage: summarizeUsage(usage({ input: 300, output: 100, cacheRead: 0, cacheWrite: 0, total: 400, billing: { source: 'reported', currency: 'CNY', amount: 0.05 } })),
    })
    expect(summary.counts).toMatchObject({
      total: 2,
      done: 1,
      timeout: 1,
      verified: 1,
      conflictOrPartial: 0,
    })
    // 两个子任务各 500ms 并行重叠（1100→1700）：墙钟 600ms，不是 1000ms。
    expect(summary.parallelWallClockMs).toBe(600)
    expect(summary.parentUsage).toMatchObject({ available: true, totalTokens: 400, cost: 0.05 })
    expect(summary.childUsage).toMatchObject({
      available: true,
      incomplete: false,
      input: 300,
      output: 150,
      cacheRead: 20,
      cacheWrite: 5,
      totalTokens: 475,
      cost: 0.05,
    })
    // 总消耗 = 父 400 + 子 475 = 875（不把子任务再算一次）
    expect(summary.totalUsage.totalTokens).toBe(875)
    expect(summary.totalUsage.cost).toBeCloseTo(0.1)
    expect(summary.complete).toBe(true)
  })

  it('子任务缺失 usage 标记 unavailable/incomplete，绝不用 0 冒充', () => {
    const m = meta()
    m.children[1]!.usage = { available: false, incomplete: true }
    const summary = buildDelegationBatchSummary({
      meta: m,
      parentUsage: summarizeUsage(usage({ billing: { source: 'catalog', currency: 'USD', amount: 0.02 } })),
    })
    expect(summary.children[1]!.usage).toEqual({ available: false, incomplete: true })
    expect(summary.childUsage.incomplete).toBe(true)
    expect(summary.complete).toBe(false)
    // 缺失子任务不贡献 token（也不会发生 cover-up 0 被当真实），且混币种标记不完整。
    expect(summary.childUsage.totalTokens).toBe(175)
    expect(summary.childUsage.cost).toBe(0.01)
    expect(summary.totalUsage.incomplete).toBe(true)
    expect(summary.totalUsage.cost).toBeUndefined()
  })

  it('完全没有任何 usage 数据时汇总标记 unavailable 且无 tokens 字段', () => {
    const totals = aggregateUsage([{ available: false, incomplete: true }])
    expect(totals).toMatchObject({ available: false, incomplete: true })
    expect(totals.totalTokens).toBeUndefined()
    expect(totals.cost).toBeUndefined()
    const summary = buildDelegationBatchSummary({
      meta: { ...meta(), children: [] },
      parentUsage: { available: false, incomplete: true },
    })
    expect(summary.totalUsage.available).toBe(false)
    expect(summary.complete).toBe(false)
  })

  it('失败/取消/超时任务已发生的消耗仍计入批次', () => {
    const m = meta()
    m.children.push({
      childSessionId: 'child-3',
      title: '取消任务',
      role: 'verify',
      status: 'stopped',
      startedAt: 1300,
      finishedAt: 1400,
      durationMs: 100,
      usage: summarizeUsage(usage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15, billing: { source: 'reported', currency: 'CNY', amount: 0.01 } })),
    })
    const summary = buildDelegationBatchSummary({
      meta: m,
      parentUsage: summarizeUsage(usage({ input: 300, output: 100, cacheRead: 0, cacheWrite: 0, total: 400, billing: { source: 'reported', currency: 'CNY', amount: 0.05 } })),
    })
    expect(summary.counts.cancelled).toBe(1)
    expect(summary.childUsage.totalTokens).toBe(490)
    expect(summary.totalUsage.totalTokens).toBe(890)
  })

  it('批次汇总可与原始 usage 账本对账（不重复、缺失可定位）', () => {
    const summary = buildDelegationBatchSummary({
      meta: meta(),
      parentUsage: summarizeUsage(usage({ input: 300, output: 100, cacheRead: 0, cacheWrite: 0, total: 400, billing: { source: 'reported', currency: 'CNY', amount: 0.05 } })),
    })
    const entries = [
      { turnId: 'parent-run', source: 'user', sessionId: 'parent-session', input: 300, output: 100, cacheRead: 0, cacheWrite: 0 },
      { turnId: 'run-1', source: 'child', sessionId: 'child-1', parentRunId: 'parent-run', input: 100, output: 50, cacheRead: 20, cacheWrite: 5 },
      { turnId: 'run-2', source: 'child', sessionId: 'child-2', parentRunId: 'parent-run', input: 200, output: 100, cacheRead: 0, cacheWrite: 0 },
    ]
    const reconciliation = reconcileBatchWithLedger(summary, entries)
    expect(reconciliation.matches).toBe(true)
    expect(reconciliation.totalTokensDelta).toBe(0)
    expect(reconciliation.childEntryCount).toBe(2)
    expect(reconciliation.duplicateTurnIds).toEqual([])

    const duplicated = reconcileBatchWithLedger(summary, [...entries, entries[1]!])
    expect(duplicated.matches).toBe(false)
    expect(duplicated.duplicateTurnIds).toEqual(['run-1'])

    const missing = reconcileBatchWithLedger(summary, [entries[0]!])
    expect(missing.matches).toBe(false)
    expect(missing.childrenMissingUsage).toEqual(['child-1', 'child-2'])
  })

  it('JSON 持久化后可恢复并保持统计一致', () => {
    const summary = buildDelegationBatchSummary({
      meta: meta(),
      parentUsage: summarizeUsage(usage()),
    })
    const restored = JSON.parse(JSON.stringify(summary))
    expect(restored).toEqual(summary)
    expect(restored.counts.total).toBe(2)
    expect(restored.childUsage.totalTokens).toBe(summary.childUsage.totalTokens)
  })
})
