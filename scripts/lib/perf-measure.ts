/**
 * 性能对照共用测量：完整进程树 RSS / CPU 采样与统计。
 *
 * 通过 `nioma-core --measure-tree <pid>`（libproc / /proc 递归采集）统计完整进程树，
 * 不依赖外部 ps，避免因进程拆分（Core + Node 宿主 + Agent Runtime）产生虚假收益。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

export interface TreeProcess {
  pid: number
  ppid: number
  rssBytes: number
  cpuMs: number
}

export interface TreeSample {
  ts: number
  rssBytes: number
  cpuMs: number
  processes: TreeProcess[]
}

let cachedBinary: string | null = null

function treeBinary(): string {
  if (cachedBinary) return cachedBinary
  const exe = process.platform === 'win32' ? 'nioma-core.exe' : 'nioma-core'
  const candidates = [
    process.env.NIOMA_CORE_BIN,
    resolve('apps/nioma-core/target/debug', exe),
    resolve('apps/nioma-core/target/release', exe),
    resolve('apps/desktop/resources/core', `${process.platform}-${process.arch}`, exe),
  ].filter((item): item is string => Boolean(item))
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedBinary = candidate
      return candidate
    }
  }
  throw new Error('缺少 nioma-core 可执行文件，无法测量进程树（先执行 bun run rust:build）')
}

/** 采集以 rootPid 为根的完整进程树（含全部子孙进程）。 */
export function collectTree(rootPid: number): TreeSample {
  const result = spawnSync(treeBinary(), ['--measure-tree', String(rootPid)], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  if (result.status !== 0) {
    return { ts: Date.now(), rssBytes: 0, cpuMs: 0, processes: [] }
  }
  try {
    const parsed = JSON.parse(result.stdout) as {
      ts?: number
      rssBytes?: number
      cpuMs?: number
      processes?: TreeProcess[]
    }
    return {
      ts: parsed.ts ?? Date.now(),
      rssBytes: parsed.rssBytes ?? 0,
      cpuMs: parsed.cpuMs ?? 0,
      processes: Array.isArray(parsed.processes) ? parsed.processes : [],
    }
  } catch {
    return { ts: Date.now(), rssBytes: 0, cpuMs: 0, processes: [] }
  }
}

export class TreeSampler {
  private samples: TreeSample[] = []
  private timer: NodeJS.Timeout | null = null
  private peak: TreeSample | null = null
  private peakProcessCount = 0

  start(rootPid: number, intervalMs = 100): void {
    const tick = (): void => {
      const sample = collectTree(rootPid)
      this.samples.push(sample)
      if (sample.processes.length > this.peakProcessCount) this.peakProcessCount = sample.processes.length
      if (!this.peak || sample.rssBytes > this.peak.rssBytes) this.peak = sample
    }
    tick()
    this.timer = setInterval(tick, intervalMs)
    this.timer.unref?.()
  }

  stop(): { peak: TreeSample | null; samples: number; maxProcessCount: number; initial: TreeSample | null } {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    return {
      peak: this.peak,
      samples: this.samples.length,
      maxProcessCount: this.peakProcessCount,
      initial: this.samples[0] ?? null,
    }
  }

  get currentPeak(): TreeSample | null {
    return this.peak
  }
}

/** 在时间窗口内测量进程树 CPU 占用率（%），通过 CPU 时间差计算。 */
export async function measureTreeCpuPercent(
  rootPid: number,
  windowMs: number,
): Promise<{ cpuPercent: number; rssBytes: number; processes: number }> {
  const start = collectTree(rootPid)
  const startedAt = Date.now()
  await new Promise((resolveWait) => setTimeout(resolveWait, windowMs))
  const end = collectTree(rootPid)
  const elapsed = Math.max(1, Date.now() - startedAt)
  const deltaCpu = Math.max(0, end.cpuMs - start.cpuMs)
  return {
    cpuPercent: Number(((deltaCpu / elapsed) * 100).toFixed(3)),
    rssBytes: end.rssBytes,
    processes: end.processes.length,
  }
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!
}
