import { useEffect, useMemo, useState } from 'react'
import type { ResourceGroup, ResourceHistory, ResourceMarker, ResourcePoint } from '@nioma/protocol'
import { Button, Select, notify } from '../ui'

const groups = ['total', 'main', 'renderer', 'agent'] as const
const labels = { total: '应用总计', main: '主进程', renderer: '渲染进程', agent: 'Agent' }
const colors = { total: 'var(--accent-hover)', main: 'var(--ok)', renderer: 'var(--warn)', agent: 'var(--info-soft-text)' }
const events = {
  start: '应用启动', 'run.started': '任务开始', 'run.finished': '任务结束',
  'window.unresponsive': '窗口未响应', 'window.responsive': '窗口恢复', 'renderer.gone': '渲染进程退出',
}
const ranges = [5, 30, 60, 360, 1440].map(m => ({
  value: String(m), label: '最近 ' + (m < 60 ? m + ' 分钟' : m / 60 + ' 小时'),
}))
type Metric = 'memory' | 'cpu'
const fmt = (metric: Metric, n: number) => metric === 'cpu' ? n.toFixed(1) + '%'
  : n >= 1048576 ? (n / 1048576).toFixed(2) + ' GiB' : (n / 1024).toFixed(1) + ' MiB'
const time = (ts: number, seconds = false) => new Date(ts).toTimeString().slice(0, seconds ? 8 : 5)

// 每个横坐标保留极值，避免长时间范围下丢失短暂峰值。
export function chartPath(points: ResourcePoint[], metric: Metric, group: ResourceGroup,
  from: number, span: number, max: number): string {
  let d = '', bucket = -1, low = 0, high = 0, previous: ResourcePoint | undefined
  const y = (n: number) => (98 - n / max * 94).toFixed(2)
  function flush() {
    if (bucket >= 0 && low !== high) d += 'V' + y(high) + 'V' + y(low)
  }
  for (const p of points) {
    const x = Math.round((p.ts - from) / span * 900)
    const n = p[metric][group]
    const gap = !previous || previous.boot !== p.boot || p.ts - previous.ts > 22000
    if (x !== bucket || gap) {
      flush()
      d += (gap ? 'M' : 'L') + x + ' ' + y(n) + (gap ? 'h0.1' : '')
      low = high = n
      bucket = x
    } else {
      low = Math.min(low, n)
      high = Math.max(high, n)
    }
    previous = p
  }
  flush()
  return d
}

function Chart({ metric, points, markers, visible, from, span }: {
  metric: Metric; points: ResourcePoint[]; markers: ResourceMarker[]
  visible: ResourceGroup[]; from: number; span: number
}) {
  const [cursor, setCursor] = useState<number>()
  const title = metric === 'memory' ? '内存工作集' : 'CPU 使用率'
  const { peak, mean, max, paths } = useMemo(() => {
    let peak = 0, sum = 0, max = metric === 'memory' ? 1024 : 1
    for (const point of points) {
      sum += point[metric].total
      peak = Math.max(peak, point[metric].total)
      for (const group of visible) max = Math.max(max, point[metric][group])
    }
    const paths = visible.map(g => ({ g, d: chartPath(points, metric, g, from, span, max) }))
    return { peak, mean: sum / points.length, max, paths }
  }, [points, metric, visible, from, span])
  let index = -1
  if (cursor !== undefined) {
    let lo = 0, hi = points.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (points[mid]!.ts < cursor) lo = mid + 1
      else hi = mid
    }
    index = lo > 0 && cursor - points[lo - 1]!.ts < points[lo]!.ts - cursor ? lo - 1 : lo
  }
  const selected = points[index]
  const percent = (ts: number) => 100 * (ts - from) / span
  const nearest = cursor === undefined ? undefined : markers.reduce<ResourceMarker | undefined>((best, m) => {
    const gap = Math.abs(m.ts - cursor)
    return gap < span / 90 && (!best || gap < Math.abs(best.ts - cursor)) ? m : best
  }, undefined)
  const left = cursor === undefined ? 0 : percent(cursor)
  return <div className="resource-chart">
    <div className="resource-row"><strong>{title}</strong>
      <span className="muted">总计均值 {fmt(metric, mean)}　峰值 {fmt(metric, peak)}</span>
    </div>
    <div className="resource-plot" tabIndex={0} role="group" aria-label={title + '，左右方向键查看采样值'}
      onPointerMove={e => {
        const box = e.currentTarget.getBoundingClientRect()
        setCursor(from + span * Math.max(0, Math.min(1, (e.clientX - box.left) / box.width)))
      }}
      onPointerLeave={() => setCursor(undefined)} onBlur={() => setCursor(undefined)}
      onKeyDown={e => {
        if (e.key === 'Escape') setCursor(undefined)
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(e.key)) return
        e.preventDefault()
        const next = e.key === 'Home' ? 0 : e.key === 'End' || index < 0 ? points.length - 1
          : Math.max(0, Math.min(points.length - 1, index + (e.key === 'ArrowLeft' ? -1 : 1)))
        setCursor(points[next]?.ts)
      }}>
      {[0, 0.5, 1].map(r => <span key={r} className="resource-tick" style={{ top: (98 - r * 94) + '%' }}>{fmt(metric, max * r)}</span>)}
      <svg viewBox="0 0 900 100" preserveAspectRatio="none" aria-hidden="true">
        {[4,51,98].map(y => <path key={y} d={'M0 ' + y + 'H900'} stroke="var(--border)" vectorEffect="non-scaling-stroke"/>)}
        {markers.map((m,i) => <path key={i} d={'M' + percent(m.ts) * 9 + ' 0V100'}
          stroke={m.event === 'run.started' ? 'var(--ok)' : m.event === 'run.finished' ? 'var(--info-soft-text)' :
            m.event === 'start' ? 'var(--text-muted)' : 'var(--danger-text)'}
          strokeDasharray="3 4" vectorEffect="non-scaling-stroke"/>)}
        {paths.map(({g,d}) => <path key={g} d={d}
          stroke={colors[g]} fill="none" strokeWidth={g === 'total' ? 2.3 : 1.6} strokeLinecap="round" vectorEffect="non-scaling-stroke"/>)}
      </svg>
      {selected && left >= 0 && left <= 100 && <div className="resource-cursor" style={{ left: left + '%' }}>
        <div role="status" style={left > 50 ? { right: 6 } : { left: 6 }}>
          {nearest && <strong>{time(nearest.ts, true)} {events[nearest.event]}</strong>}
          {cursor !== undefined && Math.abs(selected.ts - cursor) > 15000 ? '此处无采样' : <>
            {time(selected.ts, true)}
            {visible.map(g => <span key={g}>{labels[g]}　{fmt(metric, selected[metric][g])}</span>)}
          </>}
        </div>
      </div>}
    </div>
    <div className="resource-axis">{[0, .25, .5, .75, 1].map(r => <span key={r}>{time(from + r * span, span < 240000)}</span>)}</div>
  </div>
}

export function ResourceMonitor() {
  const [range, setRange] = useState('30')
  const [hidden, setHidden] = useState<ResourceGroup[]>([])
  const [data, setData] = useState<ResourceHistory>()
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const span = Number(range) * 60000
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout>
    let points: ResourcePoint[] = [], markers: ResourceMarker[] = []
    setData(undefined)
    async function poll() {
      try {
        const since = Math.max(points.at(-1)?.ts ?? 0, Date.now() - span)
        const response = await window.nioma.diagnostics.resources(since)
        if (stopped) return
        const cutoff = Date.now() - span
        points = points.filter(p => p.ts >= cutoff && p.ts < since).concat(response.points)
        markers = markers.filter(m => m.ts >= cutoff && m.ts < since).concat(response.markers)
        setData({ ...response, points, markers })
        setFailed(false)
      } catch { if (!stopped) setFailed(true) }
      if (!stopped) timer = setTimeout(poll, 2000)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [span])
  async function save() {
    setBusy(true)
    try {
      if (await window.nioma.diagnostics.exportResources()) notify.success({ title: '资源诊断包已保存' })
    } catch { notify.error({ title: '导出失败，请检查保存位置和磁盘空间' }) }
    finally { setBusy(false) }
  }
  const point = data?.points.at(-1)
  const chartSpan = point && data ? Math.min(span, Math.max(30000, point.ts - data.points[0]!.ts)) : span
  const visible = groups.filter(g => !hidden.includes(g))
  return <section className="resource-monitor" aria-label="运行资源">
    <div className="resource-row"><h3>运行资源</h3>
      <Select size="sm" aria-label="资源时间范围" options={ranges} value={range} onChange={setRange}/>
      <Button variant="ghost" disabled={busy || !point} onClick={save}>{busy ? '导出中…' : '导出资源诊断包'}</Button>
    </div>
    {failed && <p role="alert">资源采样暂不可用，正在重试。</p>}
    {data && point ? <>
      <div className="resource-cards">{groups.map(g => <Button key={g} variant="ghost"
        aria-pressed={visible.includes(g)} disabled={visible.length === 1 && visible.includes(g)}
        onClick={() => setHidden(hidden.includes(g) ? hidden.filter(x => x !== g) : [...hidden,g])}>
        <span><i style={{ background: colors[g] }}/>{labels[g]}</span>
        <strong>{fmt('memory', point.memory[g])}</strong><small>CPU {fmt('cpu', point.cpu[g])}</small>
      </Button>)}</div>
      <div className="resource-row muted"><span>采样于 {time(point.ts,true)} · 已运行 {Math.floor(data.uptime / 3600)} 小时 {Math.floor(data.uptime / 60) % 60} 分钟</span>
        <span>点击上方图例切换曲线</span></div>
      {point.mainMemory && <div className="resource-row muted"><span>
        主进程内存归因（含 worker/原生模块，不叠加到总计）：JS Heap {fmt('memory', point.mainMemory.heapUsed)} / {fmt('memory', point.mainMemory.heapTotal)} · External {fmt('memory', point.mainMemory.external)} · ArrayBuffers {fmt('memory', point.mainMemory.arrayBuffers)}
      </span></div>}
      {point.processes && point.processes.length > 0 && <details className="resource-processes">
        <summary className="muted">进程明细（{point.processes.length} 个，仅类型/分组与数值）</summary>
        <ul>{point.processes.map(p => <li key={p.pid} className="muted">
          {p.type} · {p.group} · PID {p.pid} · {fmt('memory', p.memory)} · CPU {fmt('cpu', p.cpu)}
        </li>)}</ul>
      </details>}
      {(['memory','cpu'] as const).map(metric => <Chart key={metric + range} metric={metric} visible={visible}
        points={data.points} markers={data.markers} from={point.ts - chartSpan} span={chartSpan}/>)}
      <div className="resource-row muted"><span>虚线标记启动、任务起止和窗口事件</span>
        {data.markers.slice(-2).map((m,i) => <span key={i}>{time(m.ts,true)} {events[m.event]}</span>)}</div>
      <p className="muted">总计包含 GPU 等辅助进程，共享内存可能重复计算。{data.persistent
        ? '本机保留 7 天采样。导出包含采样、可用的心跳和收尾日志及系统版本。'
        : '仅显示本次运行的内存记录，导出不含历史日志。'}</p>
    </> : !failed && <p className="muted">正在采样…</p>}
  </section>
}
