import { useEffect, useMemo, useState } from 'react'
import {
  USAGE_RANGES,
  USAGE_SOURCE_LABELS,
  USAGE_SOURCES,
  type ChannelPublic,
  type ProjectInfo,
  type UsageBreakdownRow,
  type UsageDayBucket,
  type UsageQuery,
  type UsageRange,
  type UsageSource,
  type UsageSummary,
} from '@nioma/protocol'
import { Select } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

const RANGE_LABELS: Record<UsageRange, string> = {
  '7d': '近 7 天',
  '30d': '近 30 天',
  '90d': '近 90 天',
  all: '全部时间',
}

const RANGE_OPTIONS = USAGE_RANGES.map((range) => ({ value: range, label: RANGE_LABELS[range] }))
const SOURCE_OPTIONS = USAGE_SOURCES.map((source) => ({
  value: source,
  label: USAGE_SOURCE_LABELS[source],
}))

/** 紧凑数字：12345 → 1.23 万；统计页不追求每一位都显示。 */
export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return '0'
  const abs = Math.abs(value)
  if (abs >= 100_000_000) return `${(value / 100_000_000).toFixed(2)} 亿`
  if (abs >= 10_000) return `${(value / 10_000).toFixed(2)} 万`
  return Math.round(value).toLocaleString('zh-CN')
}

export function formatExact(value: number): string {
  return Math.round(value).toLocaleString('zh-CN')
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0 秒'
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日']

/** 周一排在前的星期索引；数据按 0=周日。 */
function weekdayOrder(weekday: number): number {
  return (weekday + 6) % 7
}

interface UsagePanelProps {
  /** 测试可注入固定时间。 */
  now?: number
}

/**
 * 设置页「用量统计」：只读聚合结果，不改任何模型/渠道配置。
 *
 * 数据来自主进程的本地 usage-ledger：新轮次精确、老会话是差分估算值（底部
 * 有提示）。不显示费用——token plan 渠道按订阅计费，单次调用的价格不代表实际
 * 支出。图表全部用自建 SVG/CSS，不引入第三方图表库。
 */
export function UsagePanel({ now }: UsagePanelProps): React.JSX.Element {
  const [range, setRange] = useState<UsageRange>('30d')
  const [projectId, setProjectId] = useState('')
  const [channelId, setChannelId] = useState('')
  const [modelId, setModelId] = useState('')
  const [source, setSource] = useState<UsageSource | ''>('')
  const [projects, setProjects] = useState<ProjectInfo[]>([])
  const [channels, setChannels] = useState<ChannelPublic[]>([])
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshSeq, setRefreshSeq] = useState(0)

  useEffect(() => {
    let cancelled = false
    void Promise.all([window.nioma.projects.list(), window.nioma.channels.list()])
      .then(([projectList, channelList]) => {
        if (cancelled) return
        setProjects(projectList)
        setChannels(channelList)
      })
      .catch(() => {
        // 筛选项读取失败不阻塞统计本身，下拉留空即可。
      })
    return () => {
      cancelled = true
    }
  }, [])

  const query = useMemo<UsageQuery>(() => {
    const next: UsageQuery = { range }
    if (now !== undefined) next.now = now
    if (projectId) next.projectId = projectId
    if (channelId) next.channelId = channelId
    if (modelId) next.modelId = modelId
    if (source) next.source = source
    return next
  }, [range, now, projectId, channelId, modelId, source])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    window.nioma.usage
      .summary(query)
      .then((result) => {
        if (cancelled) return
        setSummary(result)
        setError('')
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setError(formatIpcError(cause, '读取用量统计失败'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [query, refreshSeq])

  const projectOptions = projects.map((project) => ({ value: project.id, label: project.name }))
  const channelOptions = channels.map((channel) => ({ value: channel.id, label: channel.label }))
  const modelOptions = useMemo(() => {
    const ids = new Set<string>()
    for (const channel of channels) for (const model of channel.models) ids.add(model)
    for (const row of summary?.models ?? []) if (row.key !== 'unknown') ids.add(row.key)
    return [...ids].sort((a, b) => a.localeCompare(b)).map((id) => ({ value: id, label: id }))
  }, [channels, summary])

  return (
    <section className="settings-block usage-panel">
      <header className="settings-block-header">
        <div>
          <h2>用量统计</h2>
          <p className="muted">
            个人使用量、模型与 Token 使用、使用时段和趋势，全部数据只在本机聚合；不统计费用。
            老会话为差分估算值，新轮次为精确值。
          </p>
        </div>
        <div className="settings-actions">
          <button
            type="button"
            className="ghost"
            onClick={() => setRefreshSeq((value) => value + 1)}
            disabled={loading}
          >
            刷新
          </button>
        </div>
      </header>

      <div className="usage-filters">
        <Select
          aria-label="时间范围"
          value={range}
          options={RANGE_OPTIONS}
          onChange={(value) => setRange(value as UsageRange)}
        />
        <Select
          aria-label="项目筛选"
          value={projectId}
          clearable
          placeholder="全部项目"
          options={projectOptions}
          onChange={(value) => setProjectId(value)}
        />
        <Select
          aria-label="渠道筛选"
          value={channelId}
          clearable
          placeholder="全部渠道"
          options={channelOptions}
          onChange={(value) => setChannelId(value)}
        />
        <Select
          aria-label="模型筛选"
          value={modelId}
          clearable
          placeholder="全部模型"
          options={modelOptions}
          onChange={(value) => setModelId(value)}
        />
        <Select
          aria-label="来源筛选"
          value={source}
          clearable
          placeholder="全部来源"
          options={SOURCE_OPTIONS}
          onChange={(value) => setSource(value as UsageSource | '')}
        />
      </div>

      {error ? <div className="alert error">{error}</div> : null}

      {loading && !summary ? <p className="muted">正在读取用量统计…</p> : null}
      {summary && !loading ? <SummaryBody summary={summary} /> : null}
      {!loading && !summary && !error ? <p className="muted">还没有可统计的用量。</p> : null}
    </section>
  )
}

function SummaryBody({ summary }: { summary: UsageSummary }): React.JSX.Element {
  const { totals } = summary
  if (totals.turns === 0) {
    return (
      <div className="usage-empty">
        <p className="muted">这个时间范围内还没有用量记录。</p>
        {summary.estimatedEntries > 0 ? (
          <p className="muted">已从老会话回填 {summary.estimatedEntries} 条估算记录。</p>
        ) : null}
      </div>
    )
  }
  const cacheHit = totals.cacheHitRate === null ? '—' : `${(totals.cacheHitRate * 100).toFixed(1)}%`
  return (
    <div className="usage-body">
      <dl className="usage-kpis">
        <Kpi label="总 Token" value={formatCompact(totals.input + totals.output + totals.cacheRead + totals.cacheWrite)} exact={formatExact(totals.input + totals.output + totals.cacheRead + totals.cacheWrite)} />
        <Kpi label="输入" value={formatCompact(totals.input)} exact={formatExact(totals.input)} />
        <Kpi label="输出" value={formatCompact(totals.output)} exact={formatExact(totals.output)} />
        <Kpi label="缓存命中率" value={cacheHit} exact={`缓存读 ${formatExact(totals.cacheRead)}`} />
        <Kpi label="对话轮次" value={formatExact(totals.turns)} />
        <Kpi label="会话数" value={formatExact(totals.sessions)} />
        <Kpi label="活跃天数" value={formatExact(totals.activeDays)} />
        <Kpi label="总耗时" value={formatDuration(totals.durationMs)} />
      </dl>

      <section className="usage-section">
        <h3>每日趋势</h3>
        <DailyTrend days={summary.days} />
        <p className="muted usage-range-note">
          {summary.firstAt !== null && summary.lastAt !== null
            ? `数据范围：${new Date(summary.firstAt).toLocaleString('zh-CN', { hour12: false }).slice(0, 16)} — ${new Date(summary.lastAt).toLocaleString('zh-CN', { hour12: false }).slice(0, 16)}`
            : ''}
        </p>
      </section>

      <section className="usage-section">
        <h3>模型性能</h3>
        {summary.performance?.length ? (
          <>
            {/* 只读数据表，使用语义表头关联指标和数值。 */}
            <div className="usage-performance">
              <table aria-label="模型性能">
                <thead>
                  <tr>
                    <th>渠道 / 供应商</th><th>模型</th><th>请求数</th>
                    <th>首 Token 中位数</th><th>首 Token P95</th>
                    <th>生成速度</th><th>平均耗时</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.performance.map(row => (
                    <tr key={row.key}>
                      <td>{row.channel}{row.provider && row.provider !== row.channel && <div className="muted">{row.provider}</div>}</td>
                      <td>{row.model}</td>
                      <td>{row.samples}</td>
                      <td>{(row.medianMs / 1000).toFixed(2)} s</td>
                      <td>{(row.p95Ms / 1000).toFixed(2)} s</td>
                      <td>{row.tokensPerSecond === null ? '—' : row.tokensPerSecond.toFixed(1) + ' tok/s'}</td>
                      <td>{(row.meanDurationMs / 1000).toFixed(2)} s</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted usage-range-note">
              每次成功返回流式内容的模型调用计一次。首 Token 包括思考、正文或工具参数，P95 表示 95% 的请求在该时间内开始输出。
              生成速度按首 Token 后的输出量与耗时合计估算。平均耗时包含首 Token 等待，不含工具执行。
            </p>
          </>
        ) : <p className="muted usage-range-note">当前范围暂无性能数据。新对话产生流式响应后将自动记录。</p>}
      </section>

      <div className="usage-two-col">
        <section className="usage-section">
          <h3>模型使用</h3>
          <BreakdownTable rows={summary.models} label="模型" />
        </section>
        <section className="usage-section">
          <h3>来源分布</h3>
          <BreakdownTable rows={summary.sources} label="来源" />
        </section>
      </div>

      <div className="usage-two-col">
        <section className="usage-section">
          <h3>渠道使用</h3>
          <BreakdownTable rows={summary.channels} label="渠道" />
        </section>
        <section className="usage-section">
          <h3>项目排行</h3>
          <BreakdownTable rows={summary.projects} label="项目" />
        </section>
      </div>

      <section className="usage-section">
        <h3>使用时段</h3>
        <HourChart hours={summary.hours} />
        <Heatmap buckets={summary.weekdayHours} />
      </section>

      {summary.estimatedEntries > 0 ? (
        <p className="muted usage-estimated-note">
          含 {summary.estimatedEntries} 条由老会话差分回填的估算记录。
        </p>
      ) : null}
    </div>
  )
}

function Kpi({ label, value, exact }: { label: string; value: string; exact?: string }): React.JSX.Element {
  return (
    <div className="usage-kpi">
      <dt>{label}</dt>
      <dd>
        <strong>{value}</strong>
        {exact ? <span title={exact}>{exact}</span> : null}
      </dd>
    </div>
  )
}

function EmptyRows(): React.JSX.Element {
  return <p className="muted">暂无数据。</p>
}

function BreakdownTable({ rows, label }: { rows: UsageBreakdownRow[]; label: string }): React.JSX.Element {
  if (rows.length === 0) return <EmptyRows />
  const max = Math.max(...rows.map((row) => row.total), 1)
  return (
    <div className="usage-breakdown">
      <div className="usage-breakdown-head" aria-hidden="true">
        <span>{label}</span>
        <span>Token</span>
        <span>轮次</span>
      </div>
      {rows.map((row) => (
        <div className="usage-breakdown-row" key={row.key}>
          <div className="usage-breakdown-name">
            <span className="usage-breakdown-label" title={row.label}>
              {row.label}
            </span>
            <span className="usage-bar" aria-hidden="true">
              <span style={{ width: `${Math.max(2, (row.total / max) * 100)}%` }} />
            </span>
          </div>
          <span className="usage-num" title={formatExact(row.total)}>
            {formatCompact(row.total)}
          </span>
          <span className="usage-num">{formatExact(row.turns)}</span>
        </div>
      ))}
    </div>
  )
}

/** 按天堆叠柱状图：输入 / 输出 / 缓存读 / 缓存写。 */
function DailyTrend({ days }: { days: UsageDayBucket[] }): React.JSX.Element {
  const visible = days.length > 60 ? days.slice(-60) : days
  const max = Math.max(...visible.map((day) => day.total), 1)
  const width = 720
  const height = 180
  const padding = { top: 10, right: 8, bottom: 22, left: 8 }
  const plotW = width - padding.left - padding.right
  const plotH = height - padding.top - padding.bottom
  const gap = visible.length > 1 ? Math.min(4, plotW / visible.length / 4) : 0
  const barW = Math.max(1, plotW / Math.max(visible.length, 1) - gap)
  const ticks = visible.length > 1 ? [0, Math.floor((visible.length - 1) / 2), visible.length - 1] : [0]

  const segments: Array<{ key: 'input' | 'output' | 'cacheRead' | 'cacheWrite'; color: string }> = [
    { key: 'cacheWrite', color: 'var(--usage-chart-write)' },
    { key: 'cacheRead', color: 'var(--usage-chart-cache)' },
    { key: 'output', color: 'var(--usage-chart-output)' },
    { key: 'input', color: 'var(--usage-chart-input)' },
  ]

  return (
    <div className="usage-chart">
      <svg
        role="img"
        aria-label="每日 Token 趋势"
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
      >
        <line
          x1={padding.left}
          x2={width - padding.right}
          y1={padding.top + plotH}
          y2={padding.top + plotH}
          className="usage-axis-line"
        />
        {visible.map((day, index) => {
          const stack = day.total
          if (stack <= 0) return null
          let cursorY = padding.top + plotH
          const x = padding.left + index * (barW + gap)
          return (
            <g key={day.date}>
              {segments.map((segment) => {
                const value = day[segment.key]
                if (value <= 0) return null
                const h = (value / max) * plotH
                cursorY -= h
                return (
                  <rect
                    key={segment.key}
                    x={x}
                    y={cursorY}
                    width={barW}
                    height={h}
                    fill={segment.color}
                    rx={Math.min(2, barW / 2)}
                  />
                )
              })}
              <title>{`${day.date}：${formatExact(day.total)} Token（${day.turns} 轮）`}</title>
            </g>
          )
        })}
        {ticks.map((index) => {
          const point = visible[index]
          if (!point) return null
          const x = padding.left + index * (barW + gap) + barW / 2
          return (
            <text key={`tick-${index}`} x={x} y={height - 6} textAnchor="middle" className="usage-axis-label">
              {point.date.slice(5)}
            </text>
          )
        })}
      </svg>
      <div className="usage-legend">
        <span><i style={{ background: 'var(--usage-chart-input)' }} />输入</span>
        <span><i style={{ background: 'var(--usage-chart-output)' }} />输出</span>
        <span><i style={{ background: 'var(--usage-chart-cache)' }} />缓存读</span>
        <span><i style={{ background: 'var(--usage-chart-write)' }} />缓存写</span>
      </div>
    </div>
  )
}

/** 24 小时柱状图：看一天中的活跃时段。 */
function HourChart({ hours }: { hours: UsageSummary['hours'] }): React.JSX.Element {
  const max = Math.max(...hours.map((hour) => hour.total), 1)
  const maxTurns = Math.max(...hours.map((hour) => hour.turns), 1)
  return (
    <div className="usage-hour-chart">
      {hours.map((hour) => (
        <div className="usage-hour-col" key={hour.hour} title={`${hour.hour}:00–${hour.hour}:59：${formatExact(hour.total)} Token / ${hour.turns} 轮`}>
          <span
            className="usage-hour-bar"
            style={{ height: `${Math.max(hour.total > 0 ? 2 : 0, (hour.total / max) * 100)}%` }}
          />
          {hour.hour % 3 === 0 ? <span className="usage-hour-label">{hour.hour}</span> : null}
        </div>
      ))}
      <span className="usage-sr-only">峰值时段：{hours.reduce((best, hour) => (hour.total > best.total ? hour : best), hours[0]!)?.hour}:00，共 {formatExact(maxTurns)} 轮</span>
    </div>
  )
}

/** 7×24 热力图：颜色深浅按 Token 占比。 */
function Heatmap({ buckets }: { buckets: UsageSummary['weekdayHours'] }): React.JSX.Element {
  const max = Math.max(...buckets.map((bucket) => bucket.total), 1)
  let peak = buckets[0]
  for (const bucket of buckets) if (bucket.total > (peak?.total ?? 0)) peak = bucket
  const weekdays = [1, 2, 3, 4, 5, 6, 0]
  const at = (weekday: number, hour: number): UsageSummary['weekdayHours'][number] | undefined =>
    buckets.find((item) => item.weekday === weekday && item.hour === hour)
  const intensity = (total: number): number => {
    if (total <= 0) return 0
    return Math.max(0.08, Math.min(1, total / max))
  }
  return (
    <div className="usage-heatmap-wrap">
      <div className="usage-heatmap" role="img" aria-label="星期与小时使用分布热力图">
        <span className="usage-heatmap-corner" />
        {Array.from({ length: 24 }, (_, hour) => (
          <span className="usage-heatmap-hour" key={`h-${hour}`}>
            {hour % 3 === 0 ? hour : ''}
          </span>
        ))}
        {weekdays.map((weekday) => (
          <div className="usage-heatmap-row" key={`w-${weekday}`}>
            <span className="usage-heatmap-day">周{WEEKDAY_LABELS[weekdayOrder(weekday)]}</span>
            {Array.from({ length: 24 }, (_, hour) => {
              const bucket = at(weekday, hour)
              const total = bucket?.total ?? 0
              return (
                <span
                  key={`${weekday}-${hour}`}
                  className="usage-heatmap-cell"
                  style={{ ['--usage-intensity' as string]: String(intensity(total)) }}
                  title={`周${WEEKDAY_LABELS[weekdayOrder(weekday)]} ${hour}:00：${formatExact(total)} Token / ${bucket?.turns ?? 0} 轮`}
                />
              )
            })}
          </div>
        ))}
      </div>
      <p className="muted usage-heatmap-peak">
        最活跃时段：周{WEEKDAY_LABELS[weekdayOrder(peak?.weekday ?? 0)]} {peak?.hour ?? 0}:00
        （{formatCompact(peak?.total ?? 0)} Token）
      </p>
    </div>
  )
}
