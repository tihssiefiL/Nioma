/**
 * 多 Agent 效率指标计算（M7 基线）。
 *
 * 全部基于真实时间区间（startedAt / finishedAt，毫秒时间戳），不根据
 * Promise.all 或代码结构推断并行。所有公式在 metrics-definition.md 中给出。
 */

export interface TimeInterval {
  id: string
  startedAt: number
  finishedAt: number
}

export interface ConcurrencyStats {
  /** 样本数。 */
  count: number
  /** 墙钟跨度：最晚结束 - 最早开始；无样本为 null。 */
  wallClockMs: number | null
  /** 各区间时长之和（允许重叠，不等于墙钟）。 */
  sumDurationMs: number | null
  /** 实际最大并发数（扫描线）。 */
  maxConcurrency: number
  /** 至少一个任务在执行的墙钟时长（区间并集）。 */
  busyMs: number | null
  /** 并行线程度：1 - 并集/时长和；0 表示完全串行，越接近 1 越重叠。 */
  overlapRatio: number | null
}

export function concurrencyStats(intervals: readonly TimeInterval[]): ConcurrencyStats {
  if (intervals.length === 0) {
    return { count: 0, wallClockMs: null, sumDurationMs: null, maxConcurrency: 0, busyMs: null, overlapRatio: null }
  }
  const starts = intervals.map((item) => item.startedAt)
  const ends = intervals.map((item) => item.finishedAt)
  const wallClockMs = Math.max(...ends) - Math.min(...starts)
  const sumDurationMs = intervals.reduce((acc, item) => acc + Math.max(0, item.finishedAt - item.startedAt), 0)
  const points: Array<{ at: number; delta: number }> = []
  for (const item of intervals) {
    points.push({ at: item.startedAt, delta: 1 })
    points.push({ at: item.finishedAt, delta: -1 })
  }
  // 同一时刻先处理结束再处理开始，避免相邻任务被算作重叠。
  points.sort((a, b) => a.at - b.at || a.delta - b.delta)
  let active = 0
  let maxConcurrency = 0
  for (const point of points) {
    active += point.delta
    if (active > maxConcurrency) maxConcurrency = active
  }
  const merged: Array<{ start: number; end: number }> = []
  for (const item of [...intervals].sort((a, b) => a.startedAt - b.startedAt)) {
    const last = merged[merged.length - 1]
    if (!last || item.startedAt > last.end) {
      merged.push({ start: item.startedAt, end: item.finishedAt })
    } else if (item.finishedAt > last.end) {
      last.end = item.finishedAt
    }
  }
  const busyMs = merged.reduce((acc, item) => acc + (item.end - item.start), 0)
  const overlapRatio = sumDurationMs > 0 ? Math.max(0, 1 - busyMs / sumDurationMs) : 0
  return { count: intervals.length, wallClockMs, sumDurationMs, maxConcurrency, busyMs, overlapRatio }
}

/** 相对单 Agent 墙钟加速比 = 单 Agent 墙钟 / 当前方案墙钟；无样本返回 null。 */
export function speedupVs(singleAgentWallMs: number | null, wallMs: number | null): number | null {
  if (singleAgentWallMs === null || wallMs === null || wallMs <= 0) return null
  return singleAgentWallMs / wallMs
}
