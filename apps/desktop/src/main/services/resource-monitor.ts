import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { DIAGNOSTICS_IPC, type ResourceMarker } from '@nioma/protocol'
import { resourcePoint } from './resource-history'
import type { CoreIpcRouter } from '../core/ipc-router'

export interface ResourceMonitorDeps {
  version: string
  documentsDir: string
  getAppMetrics: () => Parameters<typeof resourcePoint>[0]
  showSaveDialog: (options: {
    title: string
    defaultPath: string
    filters: Array<{ name: string; extensions: string[] }>
  }) => Promise<{ canceled: boolean; filePath?: string }>
  router: CoreIpcRouter
}

export function startResourceMonitor(
  entry: string,
  logs: string | undefined,
  agentPid: () => number | undefined,
  terminalPid: (() => number | undefined) | undefined,
  deps: ResourceMonitorDeps,
) {
  const boot = Date.now()
  const worker = new Worker(entry, { workerData: { dir: logs, version: deps.version } })
  const pending = new Map<number, (result?: unknown) => void>()
  let seq = 0
  let active = true
  let last = 0
  let timer: ReturnType<typeof setTimeout>
  worker.on('message', ({ id, result }) => pending.get(id)?.(result))
  worker.on('error', () => console.warn('[resources] worker unavailable'))
  worker.once('exit', () => {
    active = false
    clearTimeout(timer)
    for (const finish of pending.values()) finish()
  })
  worker.unref()
  function request(data: { since: number } | { path: string }) {
    if (!active || pending.size >= 4) throw new Error('资源监控暂不可用')
    return new Promise((resolve, reject) => {
      const id = ++seq
      const timeout = setTimeout(() => pending.get(id)?.(), 60000)
      pending.set(id, result => {
        clearTimeout(timeout)
        pending.delete(id)
        if (result === undefined) reject(new Error('资源记录读取或写入失败'))
        else resolve(result)
      })
      worker.postMessage({ id, ...data })
    })
  }
  function mark(event: ResourceMarker['event']) {
    if (active) worker.postMessage({ row: { ts: Date.now(), event } })
  }
  function sample(minMs: number) {
    if (!active || performance.now() - last < minMs) return
    try {
      worker.postMessage({
        row: resourcePoint(deps.getAppMetrics(), agentPid(), boot, Date.now(), process.memoryUsage(), terminalPid?.()),
      })
      last = performance.now()
    } catch { /* 进程退出时允许单次采样失败 */ }
    clearTimeout(timer)
    timer = setTimeout(() => sample(0), 10000)
    timer.unref()
  }
  mark('start')
  sample(0)
  deps.router.handle(DIAGNOSTICS_IPC.RESOURCES, (_, since: unknown) => {
    sample(1500)
    return request({ since: typeof since === 'number' && Number.isSafeInteger(since) ? since : 0 })
  })
  deps.router.handle(DIAGNOSTICS_IPC.EXPORT_RESOURCES, async () => {
    const { canceled, filePath } = await deps.showSaveDialog({
      title: '导出资源诊断包',
      defaultPath: join(deps.documentsDir, 'nioma-resources-' + new Date().toISOString().slice(0, 10) + '.json'),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    })
    if (canceled || !filePath) return false
    return request({ path: filePath })
  })
  return mark
}
