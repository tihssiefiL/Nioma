import type { DiagnosticsReport, DiagnosticsStartupPoint } from '@nioma/protocol'

/**
 * 诊断快照版本对比（D1）：只比较同阶段耗时/内存与关键计数，不含任何内容。
 */
export interface StartupPhaseRow {
  phase: string
  baselineMs?: number
  currentMs?: number
  deltaMs?: number
  baselineRss?: number
  currentRss?: number
  deltaRss?: number
}

export interface MetricRow {
  label: string
  baseline?: number
  current?: number
  delta?: number
}

export interface DiagnosticsComparison {
  startup: StartupPhaseRow[]
  metrics: MetricRow[]
}

function delta(current?: number, baseline?: number): number | undefined {
  return current !== undefined && baseline !== undefined ? current - baseline : undefined
}

export function compareStartupPoints(
  baseline: readonly DiagnosticsStartupPoint[],
  current: readonly DiagnosticsStartupPoint[],
): StartupPhaseRow[] {
  const baseByPhase = new Map<string, DiagnosticsStartupPoint>()
  for (const point of baseline) if (!baseByPhase.has(point.phase)) baseByPhase.set(point.phase, point)
  const currentByPhase = new Map<string, DiagnosticsStartupPoint>()
  for (const point of current) if (!currentByPhase.has(point.phase)) currentByPhase.set(point.phase, point)
  const phases = [...new Set([...baseByPhase.keys(), ...currentByPhase.keys()])]
  return phases.map((phase) => {
    const b = baseByPhase.get(phase)
    const c = currentByPhase.get(phase)
    return {
      phase,
      ...(b ? { baselineMs: b.ms, baselineRss: b.rss } : {}),
      ...(c ? { currentMs: c.ms, currentRss: c.rss } : {}),
      ...(b && c ? { deltaMs: c.ms - b.ms, deltaRss: c.rss - b.rss } : {}),
    }
  })
}

export function compareDiagnosticsReports(
  baseline: DiagnosticsReport,
  current: DiagnosticsReport,
): DiagnosticsComparison {
  const startup = compareStartupPoints(baseline.startup?.points ?? [], current.startup?.points ?? [])
  const metrics: MetricRow[] = []
  const add = (label: string, b?: number, c?: number): void => {
    if (b === undefined && c === undefined) return
    metrics.push({ label, ...(b !== undefined ? { baseline: b } : {}), ...(c !== undefined ? { current: c } : {}), ...(delta(c, b) !== undefined ? { delta: delta(c, b)! } : {}) })
  }
  add('会话数', baseline.counts.sessions, current.counts.sessions)
  add('运行中会话', baseline.counts.runningSessions, current.counts.runningSessions)
  add('后台作业运行中', baseline.resources?.backgroundJobsRunning, current.resources?.backgroundJobsRunning)
  add('持久 shell', baseline.resources?.shells, current.resources?.shells)
  add('Agent 自报 RSS', baseline.resources?.agentMemory?.rss, current.resources?.agentMemory?.rss)
  add('索引库字节', baseline.searchIndex?.dbBytes, current.searchIndex?.dbBytes)
  add('已索引会话', baseline.searchIndex?.indexedSessions, current.searchIndex?.indexedSessions)
  add('执行记录索引条数', baseline.executionRecords?.indexedRecords, current.executionRecords?.indexedRecords)
  add('渲染层 DOM 节点', baseline.rendererStats?.domNodes, current.rendererStats?.domNodes)
  add('会话缓存体量', baseline.rendererStats?.chatCacheWeight, current.rendererStats?.chatCacheWeight)
  return { startup, metrics }
}
