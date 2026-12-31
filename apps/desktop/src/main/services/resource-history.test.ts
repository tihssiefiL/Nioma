import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { day, hour, parseEntry, ResourceStore, resourcePoint, safePhase } from './resource-history'

it('合并渲染进程，按 PID 识别 Agent，GPU 仅计入总量', () => {
  const rows = ['Browser','Tab','Tab','Utility','GPU'].map((type,pid) =>
    ({ type, pid, memory: { workingSetSize: 20 }, cpu: { percentCPUUsage: 2 } })) as Electron.ProcessMetric[]
  const p = resourcePoint(rows, 3, 1)
  expect(p.memory).toEqual({ total: 100, main: 20, renderer: 40, agent: 20 })
  expect(p.cpu).toEqual({ total: 10, main: 2, renderer: 4, agent: 2 })
})

it('重启后读取、跨小时筛选、清理七天前记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resource-test-'))
  try {
    const store = new ResourceStore(dir)
    store.append({ ts: hour, event: 'start' })
    store.append(resourcePoint([], undefined, 2, 8 * day - 100))
    store.append({ ts: 8 * day, event: 'window.unresponsive' })
    expect(readdirSync(dir)).toHaveLength(2)
    expect([...new ResourceStore(dir).read(7 * day, 8 * day)]).toHaveLength(2)
    expect([...store.read(8 * day, 8 * day)]).toEqual([{ ts: 8 * day, event: 'window.unresponsive' }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('不导出原始运行编号、正文、路径和残缺记录', () => {
  const ids = new Map<string, number>()
  expect(parseEntry('{"ts":')).toBeUndefined()
  expect(safePhase(JSON.stringify({ ts: 1, runId: 'secret', text: 'secret', phase: 'step.worker-settle.end',
    metrics: { ms: 10, path: 'secret' } }), ids)).toEqual({ ts: 1, phase: 'step.worker-settle.end', run: 1, metrics: { ms: 10 } })
  expect(safePhase('{"phase":"secret","ts":2}', ids)).toBeUndefined()
})
