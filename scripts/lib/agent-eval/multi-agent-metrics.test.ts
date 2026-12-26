import { describe, expect, it } from 'vitest'
import { concurrencyStats, speedupVs } from './multi-agent-metrics'

describe('concurrencyStats', () => {
  it('无样本返回 null 而不是 0 冒充', () => {
    expect(concurrencyStats([])).toMatchObject({ count: 0, wallClockMs: null, maxConcurrency: 0 })
  })

  it('串行区间：最大并发 1、无重叠', () => {
    const stats = concurrencyStats([
      { id: 'a', startedAt: 0, finishedAt: 100 },
      { id: 'b', startedAt: 100, finishedAt: 200 },
    ])
    expect(stats.maxConcurrency).toBe(1)
    expect(stats.wallClockMs).toBe(200)
    expect(stats.sumDurationMs).toBe(200)
    expect(stats.overlapRatio).toBe(0)
  })

  it('交错重叠区间：真实扫描线算最大并发', () => {
    const stats = concurrencyStats([
      { id: 'a', startedAt: 0, finishedAt: 100 },
      { id: 'b', startedAt: 50, finishedAt: 150 },
      { id: 'c', startedAt: 60, finishedAt: 120 },
    ])
    expect(stats.maxConcurrency).toBe(3)
    expect(stats.wallClockMs).toBe(150)
    expect(stats.busyMs).toBe(150)
    expect(stats.overlapRatio).toBeCloseTo(1 - 150 / 260, 5)
  })

  it('加速比缺失数据返回 null', () => {
    expect(speedupVs(100, 50)).toBe(2)
    expect(speedupVs(null, 50)).toBeNull()
    expect(speedupVs(100, null)).toBeNull()
  })
})
