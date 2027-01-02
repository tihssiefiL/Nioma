import { afterEach, describe, expect, it } from 'vitest'
import { getRendererStats, recordRendererStats, resetRendererStats, sanitizeRendererStats } from './renderer-stats'

afterEach(() => {
  resetRendererStats()
})

describe('renderer-stats（D1 渲染层纯数字统计）', () => {
  const valid = {
    chatCacheSize: 3,
    chatCacheWeight: 1200,
    highlightEntries: 5,
    heightCacheEntries: 100,
    heightCacheSessions: 2,
    domNodes: 5000,
    visibleMessages: 40,
  }

  it('校验并裁剪合法统计，保留最近一次快照副本', () => {
    expect(recordRendererStats(valid, () => 1234)).toBe(true)
    const stats = getRendererStats()
    expect(stats).toEqual({ ...valid, updatedAt: 1234 })
    // 返回副本，修改不影响内部状态。
    stats!.domNodes = 0
    expect(getRendererStats()?.domNodes).toBe(5000)

    expect(recordRendererStats({ ...valid, domNodes: 1.9e15 }, () => 5)).toBe(true)
    expect(getRendererStats()?.domNodes).toBe(1_000_000_000_000)
  })

  it('拒绝缺字段、负数、非数字或非对象输入', () => {
    expect(sanitizeRendererStats(undefined)).toBeUndefined()
    expect(sanitizeRendererStats([])).toBeUndefined()
    expect(sanitizeRendererStats({ ...valid, chatCacheSize: -1 })).toBeUndefined()
    expect(sanitizeRendererStats({ ...valid, chatCacheWeight: '10' })).toBeUndefined()
    const { visibleMessages: _drop, ...missing } = valid
    expect(sanitizeRendererStats(missing)).toBeUndefined()
    expect(recordRendererStats({ bad: true })).toBe(false)
    expect(getRendererStats()).toBeUndefined()
  })
})
