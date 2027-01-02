/**
 * 长会话历史窗口的纯逻辑（第十四轮）。
 *
 * 历史数据完整保留在 reducer 状态里，渲染层只挂载一个滑动的有界窗口：
 * - 最多挂载 HISTORY_MAX_MOUNTED 条消息；
 * - 滚到窗口边缘时按 chunk 滑动窗口，移出视口的旧消息回收 DOM；
 * - 上下用占位高度（已测量高度缓存 + 默认估值）撑住滚动条比例；
 * - 窗口变化时由视口锚点消息（id + 相对偏移）校正 scrollTop，避免错位。
 */

export const HISTORY_MAX_MOUNTED = 40
/** 触发滑窗的视口距窗口边缘的消息数。 */
export const HISTORY_EDGE_MARGIN = 12
/** 完全没有测量数据时的单条消息高度估值（px）。 */
export const DEFAULT_MESSAGE_HEIGHT = 128

export interface WindowRange {
  /** 起始消息下标（含）。 */
  start: number
  /** 结束消息下标（不含）。 */
  end: number
}

export function clampWindow(
  start: number,
  total: number,
  maxMounted: number = HISTORY_MAX_MOUNTED,
): WindowRange {
  if (total <= 0) return { start: 0, end: 0 }
  const max = Math.max(1, Math.min(maxMounted, total))
  const maxStart = Math.max(0, total - max)
  const clamped = Number.isFinite(start) ? Math.min(Math.max(0, Math.floor(start)), maxStart) : maxStart
  return { start: clamped, end: Math.min(total, clamped + max) }
}

export function tailWindow(total: number, maxMounted: number = HISTORY_MAX_MOUNTED): WindowRange {
  if (total <= 0) return { start: 0, end: 0 }
  return clampWindow(Math.max(0, total - Math.max(1, Math.min(maxMounted, total))), total, maxMounted)
}

/** 让目标下标位于窗口前 1/3 附近（上方留出阅读余量）。 */
export function windowAroundIndex(
  index: number,
  total: number,
  maxMounted: number = HISTORY_MAX_MOUNTED,
): WindowRange {
  if (total <= 0) return { start: 0, end: 0 }
  const max = Math.max(1, Math.min(maxMounted, total))
  const lead = Math.max(0, Math.floor(max * 0.3))
  return clampWindow(index - lead, total, maxMounted)
}

/**
 * 判断是否需要滑动窗口。返回新窗口；不需要变化时返回 null。
 *
 * `index` 是当前视口顶部/锚点消息下标。窗口内有边缘余量，避免每次滚动都重建 DOM。
 */
export function slideWindowForAnchor(
  current: WindowRange,
  index: number,
  total: number,
  maxMounted: number = HISTORY_MAX_MOUNTED,
): WindowRange | null {
  if (total <= 0) return current.start === 0 && current.end === 0 ? null : { start: 0, end: 0 }
  const max = Math.max(1, Math.min(maxMounted, total))
  if (total <= max) {
    return current.start === 0 && current.end === total ? null : { start: 0, end: total }
  }
  const safeIndex = Math.min(Math.max(0, index), total - 1)
  // 已在窗口外：直接移到新位置附近。
  if (safeIndex < current.start || safeIndex >= current.end) {
    return windowAroundIndex(safeIndex, total, max)
  }
  const length = current.end - current.start
  const margin = Math.min(HISTORY_EDGE_MARGIN, Math.max(1, Math.floor(length / 4)))
  if (safeIndex < current.start + margin) {
    return clampWindow(safeIndex - Math.floor(max / 4), total, max)
  }
  if (safeIndex >= current.end - margin) {
    return clampWindow(safeIndex - Math.floor((max * 3) / 4), total, max)
  }
  return null
}

export function sumHeights(
  from: number,
  to: number,
  heightOf: (index: number) => number,
): number {
  let total = 0
  const start = Math.max(0, Math.floor(from))
  const end = Math.max(start, Math.floor(to))
  for (let i = start; i < end; i += 1) total += Math.max(1, heightOf(i))
  return total
}

/**
 * 上下占位高度：隐藏消息的已测量高度或统一估值。
 * 占位只影响滚动条长度，不渲染任何隐藏消息 DOM。
 */
export function spacerHeights(
  total: number,
  range: WindowRange,
  heightOf: (index: number) => number,
): { top: number; bottom: number } {
  if (total <= 0) return { top: 0, bottom: 0 }
  const start = Math.min(Math.max(0, range.start), total)
  const end = Math.min(Math.max(start, range.end), total)
  return {
    top: start > 0 ? sumHeights(0, start, heightOf) : 0,
    bottom: end < total ? sumHeights(end, total, heightOf) : 0,
  }
}

/** 根据上次锚点消息下标估算当前应显示哪条消息（锚点丢失时的回退）。 */
export function approximateIndexForScrollTop(
  scrollTop: number,
  averageHeight: number,
  total: number,
): number {
  if (total <= 0) return 0
  const avg = Math.max(24, averageHeight)
  return Math.min(total - 1, Math.max(0, Math.floor(Math.max(0, scrollTop) / avg)))
}

export interface ScrollRestorePlan {
  mode: 'bottom' | 'anchor' | 'legacy-fallback'
  /** 诊断/基准记录的方法名。 */
  method: string
  window: WindowRange
  messageId: string | null
  offset: number
}

/**
 * 决定重新进入会话时的恢复方案（纯函数，便于测试锚点缺失/旧像素回退等场景）：
 * 1. 无记录或记录为贴底 → 回到底部；
 * 2. 锚点消息仍在 → 挂载其附近窗口并按相对偏移还原；
 * 3. 锚点消息已被删除/撤销，但有旧像素记录 → 按平均高度近似到某条消息再定位；
 * 4. 锚点缺失且无旧像素 → 明确回退到最新消息（底部）。
 */
export function planScrollRestore(input: {
  anchor?: {
    messageId: string
    offset: number
    nearBottom: boolean
    layoutVersion: string
    scrollTop: number
  }
  legacyTop?: number
  messageIds: string[]
  averageHeight: number
  currentLayoutVersion: string
}): ScrollRestorePlan {
  const total = input.messageIds.length
  const bottom = (method: string): ScrollRestorePlan => ({
    mode: 'bottom',
    method,
    window: tailWindow(total),
    messageId: null,
    offset: 0,
  })
  const anchor = input.anchor
  if (!anchor || anchor.nearBottom) return bottom(anchor ? 'near-bottom' : 'no-record')
  const directIndex = input.messageIds.indexOf(anchor.messageId)
  if (directIndex >= 0) {
    return {
      mode: 'anchor',
      method: anchor.layoutVersion !== input.currentLayoutVersion ? 'anchor-layout-changed' : 'anchor',
      window: windowAroundIndex(directIndex, total),
      messageId: anchor.messageId,
      offset: anchor.offset,
    }
  }
  if (input.legacyTop !== undefined && total > 0) {
    const fallbackIndex = approximateIndexForScrollTop(input.legacyTop, input.averageHeight, total)
    const messageId = input.messageIds[fallbackIndex] ?? null
    return {
      mode: messageId ? 'anchor' : 'bottom',
      method: 'legacy-pixel-fallback',
      window: windowAroundIndex(fallbackIndex, total),
      messageId,
      offset: 0,
    }
  }
  // 锚点消息已删除/撤销且没有旧像素回退：明确回退到最新消息。
  return bottom('missing-anchor-bottom-fallback')
}
