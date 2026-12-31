import { parentPort, workerData } from 'node:worker_threads'
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

const { dir, role, version } = workerData as { dir: string; role: string; version?: string }
const file = join(dir, role + '.jsonl')
const port = parentPort!
let size: number | undefined
let failed = false
function write(phase: string, fields: Record<string, unknown> = {}): void {
  try {
    if (size === undefined) {
      mkdirSync(dir, { recursive: true })
      size = statSync(file, { throwIfNoEntry: false })?.size ?? 0
    }
    if (size >= 4 * 1024 * 1024) {
      renameSync(file, file + '.1')
      size = 0
    }
    const line = JSON.stringify({ ts: Date.now(), pid: process.pid, role, phase, ...fields }) + '\n'
    appendFileSync(file, line, { mode: 0o600 })
    size += Buffer.byteLength(line)
    failed = false
  } catch {
    size = undefined
    if (!failed) console.warn('[hang-log] write failed')
    failed = true
  }
}

// 用独立线程观察宿主事件循环。休眠或整机暂停也可能造成心跳缺口。
let lastBeat = performance.now()
let lastSample = lastBeat
let stalled = false
let cpu = process.cpuUsage()
function sample() {
  const now = performance.now()
  const next = process.cpuUsage()
  const cpuMs = (next.user + next.system - cpu.user - cpu.system) / 1000
  cpu = next
  const intervalMs = Math.round(now - lastSample)
  lastSample = now
  return { intervalMs, cpuMs, rss: process.memoryUsage.rss() }
}
write('start', { version, platform: process.platform, ...sample() })
port.on('message', ({ phase, ts, runId, metrics, dropped }) => {
  port.postMessage(1)
  if (dropped) write('dropped', { count: dropped })
  if (phase !== 'heartbeat') {
    write(phase, { ts, runId, metrics })
    return
  }
  const now = performance.now()
  const gapMs = Math.round(now - lastBeat)
  if (stalled || gapMs >= 5000) write('heartbeat.recovered', { gapMs, ...sample() })
  stalled = false
  lastBeat = now
})
setInterval(() => {
  const now = performance.now()
  const gapMs = Math.round(now - lastBeat)
  if (!stalled && gapMs >= 5000) {
    stalled = true
    write('heartbeat.missing', { gapMs, ...sample() })
  } else if (now - lastSample >= 30000) {
    write('sample', { gapMs, ...sample() })
  }
}, 1000)
