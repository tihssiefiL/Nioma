import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MESSAGE_HEIGHT,
  HISTORY_MAX_MOUNTED,
  approximateIndexForScrollTop,
  clampWindow,
  planScrollRestore,
  slideWindowForAnchor,
  spacerHeights,
  tailWindow,
  windowAroundIndex,
} from './history-window'
import { MessageHeightCache } from './message-height-cache'

describe('history-window 有界窗口', () => {
  it('3000 条消息首次打开只挂载最近 HISTORY_MAX_MOUNTED 条', () => {
    const total = 3000
    const range = tailWindow(total)
    expect(range).toEqual({ start: total - HISTORY_MAX_MOUNTED, end: total })
    expect(range.end - range.start).toBe(HISTORY_MAX_MOUNTED)
    expect(clampWindow(99999, total)).toEqual(range)
  })

  it('空会话/少量消息不产生负窗口', () => {
    expect(clampWindow(5, 0)).toEqual({ start: 0, end: 0 })
    expect(tailWindow(12)).toEqual({ start: 0, end: 12 })
    expect(windowAroundIndex(3, 12)).toEqual({ start: 0, end: 12 })
  })

  it('从顶部浏览到底部窗口一直不超过上限，快速拖动后仍落在目标附近', () => {
    const total = 3000
    let range = clampWindow(0, total)
    let steps = 0
    for (let index = 0; index < total; index += 7) {
      const next = slideWindowForAnchor(range, index, total)
      if (next) {
        range = next
        steps += 1
      }
      expect(range.end - range.start).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
      expect(index).toBeGreaterThanOrEqual(range.start)
      expect(index).toBeLessThan(range.end)
    }
    // 快速拖动（直接到末尾）
    const jumped = slideWindowForAnchor(range, total - 1, total)
    expect(jumped).not.toBeNull()
    expect(jumped!.end).toBe(total)
    expect(jumped!.end - jumped!.start).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
    expect(steps).toBeGreaterThan(10)
  })

  it('窗口内小幅滚动不触发滑窗（避免每帧重建 DOM）', () => {
    const range = { start: 100, end: 130 }
    expect(slideWindowForAnchor(range, 115, 3000)).toBeNull()
  })

  it('向上滚动越过窗口顶部时把窗口移上去；消息数量少时全量挂载', () => {
    const range = { start: 1000, end: 1040 }
    const next = slideWindowForAnchor(range, 990, 3000)
    expect(next).not.toBeNull()
    expect(next!.start).toBeLessThanOrEqual(990)
    expect(next!.end - next!.start).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
    expect(slideWindowForAnchor({ start: 0, end: 40 }, 20, 40)).toBeNull()
  })

  it('占位高度只计算隐藏消息，窗口内消息由真实 DOM 撑开', () => {
    const total = 300
    const range = { start: 100, end: 180 }
    const heights = spacerHeights(total, range, () => 100)
    expect(heights.top).toBe(100 * 100)
    expect(heights.bottom).toBe(120 * 100)
    expect(spacerHeights(total, { start: 0, end: total }, () => 100)).toEqual({ top: 0, bottom: 0 })
  })

  it('高度缓存按会话+布局版本隔离、有界并回收', () => {
    const cache = new MessageHeightCache(2, 3)
    cache.set('s1', 'v1', 'm1', 200)
    cache.set('s1', 'v1', 'm2', 300)
    expect(cache.get('s1', 'v1', 'm1')).toBe(200)
    expect(cache.get('s1', 'v1', 'm2')).toBe(300)
    // 不同会话不复用
    expect(cache.get('s2', 'v1', 'm1')).toBeUndefined()
    // 布局版本变化后清空
    expect(cache.get('s1', 'v2', 'm1')).toBeUndefined()
    cache.set('s1', 'v2', 'm1', 111)
    expect(cache.get('s1', 'v2', 'm1')).toBe(111)
    // 单会话条目上限
    cache.set('s1', 'v2', 'm2', 120)
    cache.set('s1', 'v2', 'm3', 130)
    cache.set('s1', 'v2', 'm4', 140)
    expect(cache.size().heights).toBeLessThanOrEqual(3)
    // 会话 LRU 上限
    cache.set('s3', 'v1', 'm1', 50)
    cache.set('s4', 'v1', 'm1', 60)
    expect(cache.size().sessions).toBeLessThanOrEqual(2)
  })

  it('旧像素位置在锚点缺失时用平均高度近似定位', () => {
    const index = approximateIndexForScrollTop(1280, DEFAULT_MESSAGE_HEIGHT, 100)
    expect(index).toBe(10)
    expect(approximateIndexForScrollTop(99_999, 100, 20)).toBe(19)
  })
})

/**
 * V 系列场景的窗口策略级验证（真实 DOM/滚动见 Electron 基准）：
 * V1-V3 首次打开、V4/V5 重新进入、V6 反复顶部到底部、V8 多次切换会话等
 * 在窗口状态机层面不累积挂载数量。
 */
describe('长会话浏览场景（窗口状态机）', () => {
  function browse(total: number, ids: string[]): { mountedPeak: number; finalMounted: number } {
    let range = tailWindow(total)
    let peak = range.end - range.start
    for (const id of ids) {
      const index = Math.max(0, Math.min(total - 1, Number(id)))
      const next = slideWindowForAnchor(range, index, total)
      if (next) range = next
      peak = Math.max(peak, range.end - range.start)
    }
    return { mountedPeak: peak, finalMounted: range.end - range.start }
  }

  it('V1/V2/V3 1000/3000/10000 条首次打开挂载上限都是 HISTORY_MAX_MOUNTED', () => {
    for (const total of [1000, 3000, 10000]) {
      expect(browse(total, []).mountedPeak).toBe(HISTORY_MAX_MOUNTED)
    }
  })

  it('V6 反复从顶部滚动到底部并回到顶部：DOM 窗口不累积', () => {
    const total = 3000
    const indices = Array.from({ length: 3000 }, (_, i) => String(i))
    const result = browse(total, [...indices, ...indices.reverse(), ...indices])
    expect(result.mountedPeak).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
    expect(result.finalMounted).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
  })

  it('V8 切换多个长会话 100 次：每个会话独立窗口，不跨会话叠加', () => {
    const sessions = [1000, 3000, 10000, 500]
    for (let i = 0; i < 100; i += 1) {
      const total = sessions[i % sessions.length]!
      expect(browse(total, []).mountedPeak).toBe(Math.min(HISTORY_MAX_MOUNTED, total))
    }
  })
})

describe('planScrollRestore 恢复策略（V16/旧数据兼容）', () => {
  const messageIds = Array.from({ length: 300 }, (_, i) => `m${i}`)
  const base = { messageIds, averageHeight: 100, currentLayoutVersion: 'v2' }

  it('无记录与贴底记录直接回到底部窗口', () => {
    expect(planScrollRestore(base).mode).toBe('bottom')
    expect(planScrollRestore(base).method).toBe('no-record')
    const near = planScrollRestore({
      ...base,
      anchor: { messageId: 'm10', offset: 0, nearBottom: true, layoutVersion: 'v2', scrollTop: 1000 },
    })
    expect(near).toMatchObject({ mode: 'bottom', method: 'near-bottom' })
    expect(near.window).toEqual({ start: 260, end: 300 })
  })

  it('锚点存在时挂载锚点附近窗口并按相对偏移恢复', () => {
    const plan = planScrollRestore({
      ...base,
      anchor: { messageId: 'm150', offset: -37, nearBottom: false, layoutVersion: 'v2', scrollTop: 15000 },
    })
    expect(plan.mode).toBe('anchor')
    expect(plan.method).toBe('anchor')
    expect(plan.offset).toBe(-37)
    expect(plan.messageId).toBe('m150')
    expect(plan.window.start).toBeLessThanOrEqual(150)
    expect(plan.window.end).toBeGreaterThan(150)
    expect(plan.window.end - plan.window.start).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
  })

  it('布局版本变化时仍按锚点恢复但标记 anchor-layout-changed', () => {
    const plan = planScrollRestore({
      ...base,
      anchor: { messageId: 'm40', offset: 12, nearBottom: false, layoutVersion: 'v1', scrollTop: 4000 },
    })
    expect(plan.method).toBe('anchor-layout-changed')
  })

  it('V16 锚点消息被删除：有旧像素时按平均高度回退，不回到顶部也不全量挂载', () => {
    const plan = planScrollRestore({
      ...base,
      anchor: { messageId: 'deleted-message', offset: -20, nearBottom: false, layoutVersion: 'v2', scrollTop: 12000 },
      legacyTop: 12000,
    })
    expect(plan.mode).toBe('anchor')
    expect(plan.method).toBe('legacy-pixel-fallback')
    expect(plan.messageId).toBe('m120')
    expect(plan.window.end - plan.window.start).toBeLessThanOrEqual(HISTORY_MAX_MOUNTED)
  })

  it('V16 锚点消息被删除且无旧像素：明确回退到底部最新消息', () => {
    const plan = planScrollRestore({
      ...base,
      anchor: { messageId: 'deleted', offset: 0, nearBottom: false, layoutVersion: 'v2', scrollTop: 0 },
    })
    expect(plan).toMatchObject({ mode: 'bottom', method: 'missing-anchor-bottom-fallback' })
    expect(plan.window).toEqual({ start: 260, end: 300 })
  })

  it('空会话恢复到底部空窗口', () => {
    expect(planScrollRestore({ ...base, messageIds: [] }).window).toEqual({ start: 0, end: 0 })
  })
})
