import { parentPort, workerData } from 'node:worker_threads'
import { closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { day, ResourceStore, safePhase, type Entry } from './resource-history'

const { dir, version } = workerData as { dir?: string; version: string }
const port = parentPort!
let store = dir ? new ResourceStore(join(dir, 'resources')) : undefined
// 常驻只保留短窗口供增量轮询，加密模式在内存内保留一天。
let recent: Entry[] = []
const started = Date.now()
let lastTrim = started
function record(row: Entry) {
  recent.push(row)
  try { store?.append(row) } catch { store = undefined }
  if (row.ts - lastTrim >= 60000 || recent.length > 60000) {
    recent = recent.filter(e => e.ts >= row.ts - (store ? 60000 : day)).slice(-55000)
    lastTrim = row.ts
  }
}

function exportReport(path: string) {
  const now = Date.now()
  const fd = openSync(path, 'w', 0o600)
  try {
    const meta = { generatedAt: now, version, platform: process.platform, arch: process.arch,
      electron: process.versions.electron, node: process.versions.node, memoryUnit: 'KiB', cpuUnit: '%' }
    let buffer = '{"environment":' + JSON.stringify(meta) + ',"history":['
    let first = true
    function push(value: unknown) {
      buffer += (first ? '' : ',') + JSON.stringify(value)
      first = false
      if (buffer.length > 65536) {
        writeFileSync(fd, buffer)
        buffer = ''
      }
    }
    for (const row of store?.read(now - 7 * day, now) ?? recent) push(row)
    first = true
    buffer += '],"phases":['
    const ids = new Map<string, number>()
    if (dir) for (const role of ['main', 'agent']) for (const suffix of ['.1', '']) {
      let data: string
      try { data = readFileSync(join(dir, 'hang', role + '.jsonl' + suffix), 'utf8') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const line of data.split('\n')) {
        const phase = safePhase(line, ids)
        if (phase && phase.ts >= now - 7 * day) push({ role, ...phase })
      }
    }
    writeFileSync(fd, buffer + ']}')
  } finally { closeSync(fd) }
}

port.on('message', ({ row, id, since, path }) => {
  if (row) return record(row)
  try {
    if (path) {
      exportReport(path)
      port.postMessage({ id, result: true })
      return
    }
    const now = Date.now()
    const from = Math.max(now - day, since)
    const rows = store && from < Math.max(started, now - 60000)
      ? store.read(from, now) : recent
    const points = [], markers = []
    for (const entry of rows) {
      if (entry.ts < from) continue
      if ('event' in entry) markers.push(entry)
      else points.push(entry)
    }
    port.postMessage({ id, result: { points, markers, persistent: !!store, uptime: process.uptime() } })
  } catch { port.postMessage({ id, error: true }) }
})
