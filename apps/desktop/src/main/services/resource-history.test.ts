import { mkdtempSync, rmSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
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


it('流式按块读取跨 64KB 边界的记录、容忍损坏行与无结尾换行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'resource-stream-'))
  try {
    mkdirSync(dir, { recursive: true })
    const bucket = Math.floor(hour / hour)
    const lines: string[] = []
    // 每行附加额外字段，使整个文件明显超过 64KB 分块大小。
    for (let i = 0; i < 1200; i += 1) {
      const ts = hour + i
      lines.push(JSON.stringify({
        ts,
        boot: 1,
        memory: { total: 1, main: 1, agent: 0, renderer: 0 },
        cpu: { total: 0, main: 0, agent: 0, renderer: 0 },
        padding: '中文填充'.repeat(20),
      }))
      if (i === 600) lines.push('{broken-中文分割行')
    }
    const lastTs = hour + 5000
    lines.push(JSON.stringify({
      ts: lastTs,
      event: 'run.finished',
      padding: '尾部记录'.repeat(10),
    }))
    writeFileSync(join(dir, `${bucket}.jsonl`), lines.join('\n'), 'utf8')

    const rows = [...new ResourceStore(dir).read(hour, hour + 10_000)]
    expect(rows).toHaveLength(1201)
    expect(rows[0]?.ts).toBe(hour)
    expect(rows[1199]?.ts).toBe(hour + 1199)
    expect(rows[1200]?.ts).toBe(lastTs)
    // 时间范围过滤与末尾无换行记录都正常工作。
    expect([...new ResourceStore(dir).read(lastTs, lastTs)]).toEqual([
      { ts: lastTs, event: 'run.finished' },
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('resourcePoint v2 附带进程明细与主进程 JS 内存归因，旧四参调用保持原结构', () => {
  const metrics = [
    { type: 'Browser', pid: 10, memory: { workingSetSize: 2048 }, cpu: { percentCPUUsage: 5.5 } },
    { type: 'Tab', pid: 11, memory: { workingSetSize: 1024 }, cpu: { percentCPUUsage: 2 } },
    { type: 'GPU', pid: 12, memory: { workingSetSize: 512 }, cpu: { percentCPUUsage: 1 } },
    { type: 'Utility', pid: 13, memory: { workingSetSize: 768 }, cpu: { percentCPUUsage: 0.5 } },
  ] as unknown as Electron.ProcessMetric[]
  const usage = { heapUsed: 10 * 1024 * 1024, heapTotal: 20 * 1024 * 1024, external: 2 * 1024 * 1024, arrayBuffers: 1024 * 1024 }
  const detailed = resourcePoint(metrics, 13, 1, 1000, usage)
  expect(detailed.processes).toEqual([
    { pid: 10, type: 'Browser', group: 'main', memory: 2048, cpu: 5.5 },
    { pid: 11, type: 'Tab', group: 'renderer', memory: 1024, cpu: 2 },
    { pid: 12, type: 'GPU', group: 'other', memory: 512, cpu: 1 },
    { pid: 13, type: 'Utility', group: 'agent', memory: 768, cpu: 0.5 },
  ])
  expect(detailed.mainMemory).toEqual({ heapUsed: 10240, heapTotal: 20480, external: 2048, arrayBuffers: 1024 })
  const plain = resourcePoint(metrics, 13, 1, 1000)
  expect(plain.processes).toBeUndefined()
  expect(plain.mainMemory).toBeUndefined()
  expect(plain.memory).toEqual({ total: 4352, main: 2048, renderer: 1024, agent: 768 })
})

it('parseEntry 保留合法 v2 字段并过滤非法进程明细', () => {
  const line = JSON.stringify({
    ts: 100,
    boot: 1,
    memory: { total: 10, main: 10, renderer: 0, agent: 0 },
    cpu: { total: 1, main: 1, renderer: 0, agent: 0 },
    processes: [
      { pid: 1, type: 'Browser', group: 'main', memory: 10, cpu: 1 },
      { pid: -1, type: 'Browser', group: 'main', memory: 10, cpu: 1 },
      { pid: 2, type: 'Tab', group: 'bad', memory: 10, cpu: 1 },
      { pid: 3, type: 'Tab', group: 'renderer', memory: -5, cpu: 1 },
    ],
    mainMemory: { heapUsed: 1, heapTotal: 2, external: 3, arrayBuffers: 4 },
  })
  const parsed = parseEntry(line)
  expect(parsed && 'processes' in parsed ? parsed.processes : undefined).toEqual([
    { pid: 1, type: 'Browser', group: 'main', memory: 10, cpu: 1 },
  ])
  expect(parsed && 'mainMemory' in parsed ? parsed.mainMemory : undefined).toEqual({
    heapUsed: 1,
    heapTotal: 2,
    external: 3,
    arrayBuffers: 4,
  })
  const withoutV2 = parseEntry(JSON.stringify({
    ts: 101,
    boot: 1,
    memory: { total: 10, main: 10, renderer: 0, agent: 0 },
    cpu: { total: 1, main: 1, renderer: 0, agent: 0 },
    processes: [{ pid: 1 }],
    mainMemory: { heapUsed: 1 },
  }))
  expect(withoutV2 && 'processes' in withoutV2).toBe(false)
  expect(withoutV2 && 'mainMemory' in withoutV2).toBe(false)
})

it('terminalPid 归为 terminal 进程明细且不计入旧四组（总计仍包含）', () => {
  const metrics = [
    { type: 'Browser', pid: 1, memory: { workingSetSize: 100 }, cpu: { percentCPUUsage: 1 } },
    { type: 'Utility', pid: 2, memory: { workingSetSize: 200 }, cpu: { percentCPUUsage: 2 } },
  ] as unknown as Electron.ProcessMetric[]
  const usage = { heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0 }
  const point = resourcePoint(metrics, undefined, 1, 100, usage, 2)
  expect(point.processes?.find((item) => item.pid === 2)?.group).toBe('terminal')
  expect(point.memory).toEqual({ total: 300, main: 100, renderer: 0, agent: 0 })
  const reparsed = parseEntry(JSON.stringify(point))
  expect(reparsed && 'processes' in reparsed ? reparsed.processes?.find((item) => item.pid === 2)?.group : undefined).toBe('terminal')
})
