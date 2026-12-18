import {
  USAGE_SOURCES,
  USAGE_SOURCE_LABELS,
  type UsageBreakdownRow,
  type UsageDayBucket,
  type UsageHourBucket,
  type UsageQuery,
  type UsageRange,
  type UsageSource,
  type UsageSummary,
  type UsageTotals,
  type UsageWeekdayHourBucket,
} from '@nioma/protocol'
import type { UsageLedgerEntry } from './usage-ledger'

export interface AggregateOptions {
  /** 标签解析：渠道 / 项目当前名字；找不到时回退 key。 */
  labelFor?: (kind: 'project' | 'channel' | 'source' | 'model', key: string) => string | undefined
  /** 排行最多返回多少行；缺省 12。 */
  topLimit?: number
}

const UNKNOWN = 'unknown'
const UNKNOWN_LABEL = '未记录'

function startOfLocalDay(ms: number): number {
  const date = new Date(ms)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

/** 本地日期 YYYY-MM-DD（不能用 UTC，否则夜间数据会跨天）。 */
export function localDateKey(ms: number): string {
  const date = new Date(ms)
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function rangeDays(range: UsageRange): number | null {
  if (range === '7d') return 7
  if (range === '30d') return 30
  if (range === '90d') return 90
  return null
}

interface RunningRow {
  key: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
  durationMs: number
  sessions: Set<string>
}

function bump(rows: Map<string, RunningRow>, key: string, entry: UsageLedgerEntry): void {
  let row = rows.get(key)
  if (!row) {
    row = {
      key,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      turns: 0,
      durationMs: 0,
      sessions: new Set<string>(),
    }
    rows.set(key, row)
  }
  row.input += entry.input
  row.output += entry.output
  row.cacheRead += entry.cacheRead
  row.cacheWrite += entry.cacheWrite
  row.total += entry.input + entry.output + entry.cacheRead + entry.cacheWrite
  row.turns += 1
  row.durationMs += entry.durationMs ?? 0
  row.sessions.add(entry.sessionId)
}

function finalizeRows(
  rows: Map<string, RunningRow>,
  limit: number,
  label: (key: string) => string,
): UsageBreakdownRow[] {
  return [...rows.values()]
    .sort((a, b) => b.total - a.total || b.turns - a.turns || a.key.localeCompare(b.key))
    .slice(0, limit)
    .map((row) => ({
      key: row.key,
      label: label(row.key),
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      total: row.total,
      turns: row.turns,
      sessions: row.sessions.size,
      durationMs: row.durationMs,
    }))
}

/**
 * 把账本记录聚合成一份统计快照。
 *
 * 纯函数，不 import electron：时间分桶、过滤、排行都在这里，单测直接喂固定
 * `now`。所有自然日按本地时区计算；零值日期补齐，避免折线中间断档。
 */
export function aggregateUsage(
  entries: ReadonlyArray<UsageLedgerEntry>,
  query: UsageQuery,
  options: AggregateOptions = {},
): UsageSummary {
  const now = query.now ?? Date.now()
  const topLimit = options.topLimit ?? 12
  const daysCount = rangeDays(query.range)
  const todayStart = startOfLocalDay(now)
  const rangeStartAt = daysCount === null ? null : todayStart - (daysCount - 1) * 24 * 60 * 60 * 1000
  const rangeEndAt = todayStart + 24 * 60 * 60 * 1000

  const labelFor = options.labelFor ?? (() => undefined)
  const filtered = entries.filter((entry) => {
    if (rangeStartAt !== null && (entry.at < rangeStartAt || entry.at >= rangeEndAt)) return false
    if (query.projectId && entry.projectId !== query.projectId) return false
    if (query.channelId && entry.channelId !== query.channelId) return false
    if (query.modelId && entry.modelId !== query.modelId) return false
    if (query.source && entry.source !== query.source) return false
    return true
  })

  let turns = 0
  const sessionIds = new Set<string>()
  let input = 0
  let output = 0
  let cacheRead = 0
  let cacheWrite = 0
  let durationMs = 0
  const models = new Map<string, RunningRow>()
  const channels = new Map<string, RunningRow>()
  const projects = new Map<string, RunningRow>()
  const sources = new Map<string, RunningRow>()
  const hours = new Map<number, { turns: number; total: number }>()
  const weekdayHours = new Map<string, { turns: number; total: number }>()
  const dayTotals = new Map<
    string,
    { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; turns: number }
  >()
  let estimatedEntries = 0
  let firstAt: number | null = null
  let lastAt: number | null = null

  for (const entry of filtered) {
    const total = entry.input + entry.output + entry.cacheRead + entry.cacheWrite
    turns += 1
    sessionIds.add(entry.sessionId)
    input += entry.input
    output += entry.output
    cacheRead += entry.cacheRead
    cacheWrite += entry.cacheWrite
    durationMs += entry.durationMs ?? 0
    if (entry.estimated) estimatedEntries += 1
    if (firstAt === null || entry.at < firstAt) firstAt = entry.at
    if (lastAt === null || entry.at > lastAt) lastAt = entry.at

    bump(models, entry.modelId ?? UNKNOWN, entry)
    bump(channels, entry.channelId ?? UNKNOWN, entry)
    bump(projects, entry.projectId ?? UNKNOWN, entry)
    bump(sources, entry.source, entry)

    const date = new Date(entry.at)
    const hour = date.getHours()
    const weekday = date.getDay()
    const hourBucket = hours.get(hour) ?? { turns: 0, total: 0 }
    hourBucket.turns += 1
    hourBucket.total += total
    hours.set(hour, hourBucket)
    const weekdayKey = `${weekday}:${hour}`
    const weekdayBucket = weekdayHours.get(weekdayKey) ?? { turns: 0, total: 0 }
    weekdayBucket.turns += 1
    weekdayBucket.total += total
    weekdayHours.set(weekdayKey, weekdayBucket)

    const dateKey = localDateKey(entry.at)
    const day = dayTotals.get(dateKey) ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      turns: 0,
    }
    day.input += entry.input
    day.output += entry.output
    day.cacheRead += entry.cacheRead
    day.cacheWrite += entry.cacheWrite
    day.total += total
    day.turns += 1
    dayTotals.set(dateKey, day)
  }

  // 日期轴：固定范围按自然日从起点到今天；all 从最早记录所在日补到今天。
  const firstDayStart =
    rangeStartAt !== null ? rangeStartAt : firstAt !== null ? startOfLocalDay(firstAt) : todayStart
  const lastDayStart = rangeStartAt !== null ? todayStart : startOfLocalDay(Math.max(lastAt ?? now, now))
  const days: UsageDayBucket[] = []
  let cursor = firstDayStart
  for (let guard = 0; guard < 4000; guard += 1) {
    const dayStart = startOfLocalDay(cursor)
    if (dayStart > lastDayStart) break
    const key = localDateKey(dayStart)
    const day = dayTotals.get(key)
    days.push({
      date: key,
      startAt: dayStart,
      input: day?.input ?? 0,
      output: day?.output ?? 0,
      cacheRead: day?.cacheRead ?? 0,
      cacheWrite: day?.cacheWrite ?? 0,
      total: day?.total ?? 0,
      turns: day?.turns ?? 0,
    })
    const next = new Date(dayStart)
    next.setDate(next.getDate() + 1)
    const nextStart = next.getTime()
    if (nextStart <= dayStart) break
    cursor = nextStart
  }

  const hourBuckets: UsageHourBucket[] = []
  for (let hour = 0; hour < 24; hour += 1) {
    const bucket = hours.get(hour)
    hourBuckets.push({ hour, turns: bucket?.turns ?? 0, total: bucket?.total ?? 0 })
  }
  const weekdayBuckets: UsageWeekdayHourBucket[] = []
  for (let weekday = 0; weekday < 7; weekday += 1) {
    for (let hour = 0; hour < 24; hour += 1) {
      const bucket = weekdayHours.get(`${weekday}:${hour}`)
      weekdayBuckets.push({
        weekday,
        hour,
        turns: bucket?.turns ?? 0,
        total: bucket?.total ?? 0,
      })
    }
  }

  const cacheBase = input + cacheRead
  const totals: UsageTotals = {
    turns,
    sessions: sessionIds.size,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheHitRate: cacheBase > 0 ? cacheRead / cacheBase : null,
    durationMs,
    activeDays: days.filter((day) => day.turns > 0).length,
  }

  const sourceLabel = (key: string): string =>
    labelFor('source', key) ??
    (USAGE_SOURCE_LABELS as Record<string, string>)[key] ??
    ((USAGE_SOURCES as readonly string[]).includes(key) ? key : key)

  return {
    performance: modelPerformance(filtered, labelFor),
    generatedAt: now,
    range: query.range,
    totals,
    days,
    models: finalizeRows(models, topLimit, (key) =>
      key === UNKNOWN ? UNKNOWN_LABEL : (labelFor('model', key) ?? key),
    ),
    channels: finalizeRows(channels, topLimit, (key) =>
      key === UNKNOWN ? UNKNOWN_LABEL : (labelFor('channel', key) ?? key),
    ),
    projects: finalizeRows(projects, topLimit, (key) =>
      key === UNKNOWN ? UNKNOWN_LABEL : (labelFor('project', key) ?? key),
    ),
    sources: finalizeRows(sources, topLimit, sourceLabel),
    hours: hourBuckets,
    weekdayHours: weekdayBuckets,
    firstAt,
    lastAt,
    estimatedEntries,
  }
}

export function isUsageSourceKey(value: string): value is UsageSource {
  return (USAGE_SOURCES as readonly string[]).includes(value)
}

function modelPerformance(entries: UsageLedgerEntry[], labelFor: NonNullable<AggregateOptions['labelFor']>) {
  const groups = new Map<string, {
    channel: string
    provider: string
    model: string
    delays: number[]
    duration: number
    generation: number
    tokens: number
  }>()
  for (const entry of entries) {
    if (!entry.timings?.length || entry.estimated) continue
    const { channelId, provider, modelId } = entry
    const key = JSON.stringify([channelId, provider, modelId])
    let group = groups.get(key)
    if (!group) {
      group = {
        channel: channelId ? labelFor('channel', channelId) ?? channelId : UNKNOWN_LABEL,
        provider: provider ?? '',
        model: modelId ?? UNKNOWN_LABEL,
        delays: [], duration: 0, generation: 0, tokens: 0,
      }
      groups.set(key, group)
    }
    for (const t of entry.timings) {
      group.delays.push(t.firstTokenMs)
      group.duration += t.durationMs
      if (t.output > 1 && t.durationMs > t.firstTokenMs) {
        group.tokens += t.output - 1
        group.generation += t.durationMs - t.firstTokenMs
      }
    }
  }
  return [...groups].map(([key, group]) => {
    const { channel, provider, model, delays, duration, tokens, generation } = group
    delays.sort((a, b) => a - b)
    const samples = delays.length
    return {
      key, channel, provider, model, samples,
      medianMs: (delays[Math.floor((samples - 1) / 2)]! + delays[Math.floor(samples / 2)]!) / 2,
      p95Ms: delays[Math.ceil(samples * 0.95) - 1]!,
      meanDurationMs: duration / samples,
      tokensPerSecond: generation ? tokens * 1000 / generation : null,
    }
  }).sort((a, b) => b.samples - a.samples)
}
