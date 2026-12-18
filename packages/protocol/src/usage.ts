/**
 * 设置页「用量统计」的只读查询协议。
 *
 * 统计只覆盖本地产生的 token 用量，不统计费用：部分渠道按 token plan 计费，
 * 单次调用的价格并不代表真实支出。所有聚合都在主进程完成，渲染层只拿结果。
 */

export const USAGE_IPC = {
  SUMMARY: 'usage:summary',
} as const

export type UsageIpcChannel = (typeof USAGE_IPC)[keyof typeof USAGE_IPC]

export const USAGE_RANGES = ['7d', '30d', '90d', 'all'] as const
export type UsageRange = (typeof USAGE_RANGES)[number]

export const USAGE_SOURCES = ['user', 'schedule', 'worker', 'child', 'git'] as const
export type UsageSource = (typeof USAGE_SOURCES)[number]

export const USAGE_SOURCE_LABELS: Record<UsageSource, string> = {
  user: '本人对话',
  schedule: '定时任务',
  worker: '外部接管',
  child: '子会话',
  git: 'Git 辅助',
}

export function isUsageRange(value: unknown): value is UsageRange {
  return typeof value === 'string' && (USAGE_RANGES as readonly string[]).includes(value)
}

export function isUsageSource(value: unknown): value is UsageSource {
  return typeof value === 'string' && (USAGE_SOURCES as readonly string[]).includes(value)
}

export interface UsageQuery {
  range: UsageRange
  /** 本地自然日基准；缺省由主进程使用当前时间。 */
  now?: number
  projectId?: string
  channelId?: string
  modelId?: string
  source?: UsageSource
}

export interface UsageTotals {
  turns: number
  sessions: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** cacheRead / (input + cacheRead)；没有输入时为 null。 */
  cacheHitRate: number | null
  durationMs: number
  /** 至少产生一轮的本地自然日数量。 */
  activeDays: number
}

export interface UsageDayBucket {
  /** 本地日期 YYYY-MM-DD。 */
  date: string
  /** 该日本地 0 点的时间戳。 */
  startAt: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
}

export interface UsageBreakdownRow {
  /** 模型 / 渠道 / 项目 / 来源的稳定标识。 */
  key: string
  label: string
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  turns: number
  sessions: number
  durationMs: number
}

export interface UsageHourBucket {
  /** 本地小时 0–23。 */
  hour: number
  turns: number
  total: number
}

export interface UsageWeekdayHourBucket {
  /** 0=周日 … 6=周六。 */
  weekday: number
  hour: number
  turns: number
  total: number
}

export interface ModelTiming {
  firstTokenMs: number
  durationMs: number
  output: number
}

export interface UsageSummary {
  performance?: Array<{
    key: string
    channel: string
    provider: string
    model: string
    samples: number
    medianMs: number
    p95Ms: number
    meanDurationMs: number
    tokensPerSecond: number | null
  }>
  generatedAt: number
  range: UsageRange
  totals: UsageTotals
  days: UsageDayBucket[]
  models: UsageBreakdownRow[]
  channels: UsageBreakdownRow[]
  projects: UsageBreakdownRow[]
  sources: UsageBreakdownRow[]
  hours: UsageHourBucket[]
  weekdayHours: UsageWeekdayHourBucket[]
  /** 过滤后数据里最早的记录时间；无数据为 null。 */
  firstAt: number | null
  /** 过滤后数据里最晚的记录时间；无数据为 null。 */
  lastAt: number | null
  /** 由老日志差分回填的估算记录数。 */
  estimatedEntries: number
}
