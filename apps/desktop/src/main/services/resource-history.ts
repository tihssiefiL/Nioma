import type { ResourcePoint, ResourceMarker, ResourceValues } from '@nioma/protocol'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const hour = 3600000
export const day = 24 * hour
export type Entry = ResourcePoint | ResourceMarker
const events = ['start', 'run.started', 'run.finished', 'window.unresponsive', 'window.responsive', 'renderer.gone']

export function resourcePoint(metrics: Electron.ProcessMetric[], agent: number | undefined, boot: number, ts = Date.now()): ResourcePoint {
  const empty = () => ({ total: 0, main: 0, agent: 0, renderer: 0 })
  const memory = empty(), cpu = empty()
  for (const m of metrics) {
    const group = m.pid === agent ? 'agent' : m.type === 'Browser' ? 'main' : m.type === 'Tab' ? 'renderer' : null
    const kb = Math.max(0, m.memory.workingSetSize || 0)
    const percent = Math.max(0, m.cpu.percentCPUUsage || 0)
    memory.total += kb
    cpu.total += percent
    if (group) {
      memory[group] += kb
      cpu[group] += percent
    }
  }
  return { ts, boot, memory, cpu }
}

// 只重建已知字段，损坏的尾行和未知字段不能进入诊断包。
function values(v: ResourceValues): ResourceValues {
  const { total, main, renderer, agent } = v
  if (![total, main, renderer, agent].every(n => Number.isFinite(n) && n >= 0)) throw Error()
  return { total, main, renderer, agent }
}
export function parseEntry(line: string): Entry | undefined {
  try {
    const row = JSON.parse(line) as Entry
    if (!Number.isSafeInteger(row.ts)) return
    if ('event' in row) {
      if (events.includes(row.event)) return { ts: row.ts, event: row.event }
    } else if (Number.isSafeInteger(row.boot)) {
      return { ts: row.ts, boot: row.boot, cpu: values(row.cpu), memory: values(row.memory) }
    }
  } catch { /* 跳过残缺记录 */ }
}

export class ResourceStore {
  private bucket = -1
  constructor(private dir: string) {}
  append(row: Entry): void {
    const bucket = Math.floor(row.ts / hour)
    if (this.bucket !== bucket) {
      mkdirSync(this.dir, { recursive: true })
      for (const name of readdirSync(this.dir)) {
        if (/^\d+\.jsonl$/.test(name) && parseInt(name, 10) < bucket - 168) unlinkSync(join(this.dir, name))
      }
      this.bucket = bucket
    }
    appendFileSync(join(this.dir, bucket + '.jsonl'), JSON.stringify(row) + '\n', { mode: 0o600 })
  }
  *read(from: number, to: number): Generator<Entry> {
    for (let n = Math.floor(from / hour); n <= Math.floor(to / hour); n++) {
      let data: string
      try { data = readFileSync(join(this.dir, n + '.jsonl'), 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const line of data.trimEnd().split('\n')) {
        const row = parseEntry(line)
        if (row && row.ts >= from && row.ts <= to) yield row
      }
    }
  }
}

export function safePhase(line: string, ids: Map<string, number>) {
  try {
    const row = JSON.parse(line)
    const { ts, phase, runId } = row
    if (!Number.isSafeInteger(ts) || typeof phase !== 'string' ||
        !/^(start|sample|dropped|agent\.exit|heartbeat\.(missing|recovered)|window\.(unresponsive|responsive)|renderer\.gone\.[a-z-]+|model\.stop|run\.(started|failed)|finished\.(send|sent|received|queued)|settlement\.(begin|end\.[a-z-]+)|(prompt|transcript|diff|verification|summary|step\.[a-z-]+)\.(begin|end|failed))$/.test(phase)) return
    if (typeof runId === 'string' && !ids.has(runId)) ids.set(runId, ids.size + 1)
    const metrics: Record<string, number> = {}
    for (const key of ['gapMs','intervalMs','cpuMs','rss','count','ms','attempts','items','steps','changes','files','textChars','thinkingChars','exitCode','code']) {
      const n = row[key] ?? row.metrics?.[key]
      if (Number.isFinite(n)) metrics[key] = n
    }
    return { ts, phase, run: ids.get(runId), metrics }
  } catch { return }
}
