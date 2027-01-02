/** 仅供隔离启动实验。阶段名固定，不记录会话、路径或命令。 */
type Phase =
  | 'ready' | 'pi.boot' | 'safeStorage' | 'storage' | 'credentials' | 'projects'
  | 'records.begin' | 'records.end' | 'records.error' | 'index.dispatch' | 'journals'
  | 'hydrate.begin' | 'hydrate.end' | 'watcher' | 'window' | 'loaded' | 'sample'

export interface StartupPoint {
  phase: Phase
  ms: number
  rss: number
  heapUsed: number
  external: number
  arrayBuffers: number
  maxRssKiB: number
  count?: number
}

export function startStartupProfile() {
  const started = performance.now()
  const points: StartupPoint[] = []
  function mark(phase: Phase, count?: number): void {
    const ms = performance.now() - started
    if (ms > 60_000 || points.length >= 150) return
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage()
    points.push({
      phase, ms, rss, heapUsed, external, arrayBuffers,
      maxRssKiB: process.resourceUsage().maxRSS,
      ...(count === undefined ? {} : { count }),
    })
  }
  mark('ready')
  const timer = setInterval(() => {
    if (performance.now() - started >= 60_000) clearInterval(timer)
    else mark('sample')
  }, 500)
  timer.unref()
  return { points, mark }
}
