import type {
  ResourceMainMemory,
  ResourceMarker,
  ResourcePoint,
  ResourceProcessSample,
  ResourceValues,
} from '@nioma/protocol'
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { join } from 'node:path'

export const hour = 3600000
export const day = 24 * hour
export type Entry = ResourcePoint | ResourceMarker
const events = ['start', 'run.started', 'run.finished', 'window.unresponsive', 'window.responsive', 'renderer.gone']

function safeProcessType(type: unknown): string {
  const text = String(type ?? '').replace(/[^A-Za-z0-9 _-]/g, '').trim().slice(0, 32)
  return text || 'Unknown'
}

function toKiB(bytes: unknown): number {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / 1024) : 0
}

export function resourcePoint(
  metrics: Electron.ProcessMetric[],
  agent: number | undefined,
  boot: number,
  ts = Date.now(),
  memoryUsage?: Pick<NodeJS.MemoryUsage, 'heapUsed' | 'heapTotal' | 'external' | 'arrayBuffers'>,
  terminalPid?: number,
): ResourcePoint {
  const empty = () => ({ total: 0, main: 0, agent: 0, renderer: 0 })
  const memory = empty(), cpu = empty()
  const processes: ResourceProcessSample[] = []
  for (const m of metrics) {
    const group =
      m.pid === agent
        ? 'agent'
        : terminalPid !== undefined && m.pid === terminalPid
          ? 'terminal'
          : m.type === 'Browser'
            ? 'main'
            : m.type === 'Tab'
              ? 'renderer'
              : null
    const kb = Math.max(0, m.memory.workingSetSize || 0)
    const percent = Math.max(0, m.cpu.percentCPUUsage || 0)
    memory.total += kb
    cpu.total += percent
    if (group && group !== 'terminal') {
      memory[group] += kb
      cpu[group] += percent
    }
    if (processes.length < 32 && Number.isSafeInteger(m.pid) && m.pid > 0) {
      processes.push({
        pid: m.pid,
        type: safeProcessType(m.type),
        group: group ?? 'other',
        memory: Math.round(kb),
        cpu: Math.round(percent * 100) / 100,
      })
    }
  }
  const point: ResourcePoint = { ts, boot, memory, cpu }
  if (memoryUsage) {
    const mainMemory: ResourceMainMemory = {
      heapUsed: toKiB(memoryUsage.heapUsed),
      heapTotal: toKiB(memoryUsage.heapTotal),
      external: toKiB(memoryUsage.external),
      arrayBuffers: toKiB(memoryUsage.arrayBuffers),
    }
    point.processes = processes
    point.mainMemory = mainMemory
  }
  return point
}

const PROCESS_GROUPS = new Set(['main', 'renderer', 'agent', 'terminal', 'other'])

function parseProcesses(raw: unknown): ResourceProcessSample[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ResourceProcessSample[] = []
  for (const item of raw.slice(0, 32)) {
    if (typeof item !== 'object' || item === null) continue
    const row = item as Record<string, unknown>
    if (typeof row.pid !== 'number' || !Number.isSafeInteger(row.pid) || row.pid <= 0) continue
    if (typeof row.type !== 'string' || !row.type) continue
    if (typeof row.group !== 'string' || !PROCESS_GROUPS.has(row.group)) continue
    const memory = row.memory
    const cpu = row.cpu
    if (typeof memory !== 'number' || !Number.isFinite(memory) || memory < 0) continue
    if (typeof cpu !== 'number' || !Number.isFinite(cpu) || cpu < 0) continue
    out.push({
      pid: row.pid,
      type: safeProcessType(row.type),
      group: row.group as ResourceProcessSample['group'],
      memory: Math.round(memory),
      cpu: Math.round(cpu * 100) / 100,
    })
  }
  return out.length > 0 ? out : undefined
}

function parseMainMemory(raw: unknown): ResourceMainMemory | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const row = raw as Record<string, unknown>
  const keys = ['heapUsed', 'heapTotal', 'external', 'arrayBuffers'] as const
  const values = {} as ResourceMainMemory
  for (const key of keys) {
    const value = row[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
    values[key] = Math.round(value)
  }
  return values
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
      const processes = parseProcesses(row.processes)
      const mainMemory = parseMainMemory(row.mainMemory)
      return {
        ts: row.ts,
        boot: row.boot,
        cpu: values(row.cpu),
        memory: values(row.memory),
        ...(processes ? { processes } : {}),
        ...(mainMemory ? { mainMemory } : {}),
      }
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
      const path = join(this.dir, n + '.jsonl')
      let fd: number
      try { fd = openSync(path, 'r') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      // 流式逐块读取：不把整小时文件一次读入内存；StringDecoder 处理 UTF-8
      // 多字节字符跨块边界，逐行解析并允许最后一行没有换行。
      try {
        const decoder = new StringDecoder('utf8')
        const chunk = Buffer.allocUnsafe(64 * 1024)
        let carry = ''
        const consume = (line: string): Entry | undefined => {
          if (!line.trim()) return undefined
          const row = parseEntry(line)
          return row && row.ts >= from && row.ts <= to ? row : undefined
        }
        while (true) {
          const count = readSync(fd, chunk, 0, chunk.length, null)
          if (count <= 0) break
          carry += decoder.write(chunk.subarray(0, count))
          let newline = carry.indexOf('\n')
          while (newline >= 0) {
            const line = carry.slice(0, newline)
            carry = carry.slice(newline + 1)
            const row = consume(line)
            if (row) yield row
            newline = carry.indexOf('\n')
          }
        }
        carry += decoder.end()
        for (const line of carry.split('\n')) {
          const row = consume(line)
          if (row) yield row
        }
      } finally {
        closeSync(fd)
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
