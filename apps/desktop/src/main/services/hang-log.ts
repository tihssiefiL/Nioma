import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'

let writer: Worker | undefined
let pending = 0
let dropped = 0

// 仅传固定阶段名、内部运行标识及数值，禁止传入事件正文、路径或异常消息。
export function tracePhase(phase: string, runId?: string, metrics: Record<string, number> = {}): void {
  if (!writer) return
  if (pending >= 512) {
    dropped++
    return
  }
  try {
    writer.postMessage({
      ts: Date.now(), phase,
      runId: runId && /^[a-zA-Z0-9_-]{1,96}$/.test(runId) ? runId : undefined,
      metrics: Object.fromEntries(Object.entries(metrics).filter(([, value]) => Number.isFinite(value))),
      dropped,
    })
    pending++
    dropped = 0
  } catch { /* 诊断失败不能打断业务 */ }
}

export function hangLogEnabled(): boolean {
  return !!writer
}

export function startHangLog(entryDir: string, role: 'main' | 'agent', version?: string): void {
  if (writer) return
  try {
    const thread = new Worker(join(entryDir, 'hang-worker.js'), {
      workerData: { dir: join(getConfigDir(), 'logs', 'hang'), role, version },
    })
    writer = thread
    const timer = setInterval(() => tracePhase('heartbeat'), 1000)
    timer.unref()
    thread.on('message', () => { pending-- })
    thread.on('error', () => console.warn('[hang-log] diagnostic worker unavailable'))
    thread.once('exit', () => {
      clearInterval(timer)
      writer = undefined
      pending = dropped = 0
    })
    thread.unref()
  } catch {
    console.warn('[hang-log] diagnostic worker unavailable')
  }
}
