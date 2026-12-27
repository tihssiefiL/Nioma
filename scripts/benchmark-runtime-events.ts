/**
 * 第十六轮 M8 事件队列性能与事件循环阻塞基线。
 *
 * 用法：
 *   bun run scripts/benchmark-runtime-events.ts [queueModulePath] [outJson]
 *
 * 默认加载仓库当前实现；传入旧版 runtime-event-queue.ts 副本路径可与修复前实现对比
 * （两版都只使用内存事件与隔离临时 spool 文件，不读取任何用户数据）。
 * 场景：
 * - stream：4 会话交替 100,000 事件（增量 + 工具），生产配置异步 spool + 周期 poll/ack；
 * - burst：突发 2,500 个事件 + 单次 poll（Q29 场景）；
 * - critical：50,000 个不可合并工具事件 + 周期 poll。
 * 指标：总耗时、事件/秒、峰值内存队列条目、事件循环最大滞后（5ms 定时器采样）、
 * JS Heap 峰值代理（操作前后 heapUsed 最大值）。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const modulePath = resolve(
  process.argv[2] ?? 'apps/desktop/src/main/services/runtime-event-queue.ts',
)
const outJson = process.argv[3] ? resolve(process.argv[3]) : null
const { RuntimeEventQueue } = await import(modulePath)

const tool = (sessionId: string, runId: string, id: number) => ({
  kind: 'event' as const,
  type: 'run.tool' as const,
  sessionId,
  runId,
  step: { id: String(id), name: 'read', input: {}, status: 'ok' as const },
})
const delta = (sessionId: string, runId: string, text: string) => ({
  kind: 'event' as const,
  type: 'run.delta' as const,
  sessionId,
  runId,
  seq: 0,
  delta: { type: 'text' as const, text },
})

interface LagMonitor {
  stop: () => { maxLagMs: number; samples: number }
}
function startLagMonitor(intervalMs = 5): LagMonitor {
  let last = performance.now()
  let maxLagMs = 0
  let samples = 0
  const timer = setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, now - last - intervalMs)
    if (lag > maxLagMs) maxLagMs = lag
    samples += 1
    last = now
  }, intervalMs)
  return {
    stop: () => {
      clearInterval(timer)
      return { maxLagMs: Number(maxLagMs.toFixed(2)), samples }
    },
  }
}

async function runScenario(
  name: string,
  total: number,
  produce: (queue: InstanceType<typeof RuntimeEventQueue>, index: number) => void,
  pollEvery: number,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queueOptions: Record<string, any>,
  batchMode = false,
) {
  const dir = mkdtempSync(join(tmpdir(), `nioma-event-bench-${name}-`))
  const spoolPath = join(dir, 'spool', 'events.jsonl')
  const queue = new RuntimeEventQueue({ ...queueOptions, spoolPath })
  const lag = startLagMonitor()
  let ack: number | undefined
  let delivered = 0
  let heapPeak = process.memoryUsage().heapUsed
  const start = process.hrtime.bigint()
  if (batchMode) {
    for (let i = 0; i < total; i += 1) produce(queue, i)
    const first = await queue.pollAsync(undefined, 'bench')
    delivered += first.events.length
    ack = first.batchId
    for (let i = 0; i < 100; i += 1) {
      const next = await queue.pollAsync(ack, 'bench')
      ack = next.batchId
      delivered += next.events.length
      if (next.events.length === 0) break
    }
  } else {
    for (let i = 0; i < total; i += 1) {
      produce(queue, i)
      if (i > 0 && i % pollEvery === 0) {
        const result = await queue.pollAsync(ack, 'bench')
        ack = result.batchId
        delivered += result.events.length
        const heap = process.memoryUsage().heapUsed
        if (heap > heapPeak) heapPeak = heap
      }
    }
    for (let i = 0; i < 500; i += 1) {
      const result = await queue.pollAsync(ack, 'bench')
      ack = result.batchId
      delivered += result.events.length
      if (result.events.length === 0) break
    }
  }
  const ms = Number(process.hrtime.bigint() - start) / 1e6
  const stats = queue.statsSnapshot()
  const lagResult = lag.stop()
  const heapEnd = process.memoryUsage().heapUsed
  const result = {
    scenario: name,
    totalInput: total,
    deliveredEvents: delivered,
    elapsedMs: Number(ms.toFixed(2)),
    eventsPerSecond: Math.round(total / (ms / 1000)),
    peakEntries: stats.peakEntries,
    peakBytes: stats.peakBytes,
    mergedEvents: stats.mergedEvents,
    spilledEvents: stats.spilledEvents,
    droppedEvents: stats.droppedEvents,
    spoolWriteFailures: stats.spoolWriteFailures,
    maxEventLoopLagMs: lagResult.maxLagMs,
    heapUsedDeltaBytes: heapEnd - heapPeak,
  }
  await queue.dispose?.()
  rmSync(dir, { recursive: true, force: true })
  return result
}

const PROD = { limit: 2048, byteLimit: 4 * 1024 * 1024, writeMode: 'async' as const }
const results: unknown[] = []
results.push(
  await runScenario(
    'stream',
    100000,
    (queue, i) => {
      const session = `s${i % 4}`
      const runId = `r-${i % 4}`
      queue.push(tool(session, runId, i))
      if (i % 3 === 0) queue.push(delta(session, runId, `片段${i}`))
    },
    5000,
    PROD,
  ),
)
results.push(
  await runScenario(
    'burst',
    2500,
    (queue, i) => queue.push(tool('s1', 'r1', i + 1)),
    0,
    PROD,
    true,
  ),
)
results.push(
  await runScenario(
    'critical',
    50000,
    (queue, i) => queue.push(tool('s1', 'r1', i + 1)),
    5000,
    PROD,
  ),
)
const output = {
  module: modulePath,
  generatedAt: new Date().toISOString(),
  runtime: {
    bun: process.versions.bun ?? null,
    node: process.versions.node ?? null,
    platform: process.platform,
    arch: process.arch,
  },
  options: PROD,
  results,
}
const json = `${JSON.stringify(output, null, 2)}\n`
if (outJson) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(outJson, json)
}
console.log(json)
