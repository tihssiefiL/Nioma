/**
 * 第二十二轮加密 spool 性能基准（隔离临时目录、合成事件、单机采样）。
 * 对比优化前后 spool 加密编解码（legacy=逐事件 provider 取密钥/解包 vs
 * hot=受控缓存的钥匙串可用性+注册表 stat 校验），覆盖 1/4/8/16 Agent 并发、
 * renderer 暂停消费、长时溢出、10000+ 事件与大工具结果；记录吞吐、P50/P95/P99、
 * 事件循环延迟、内存、磁盘、FD、丢失/重复。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { RuntimeEvent } from '@nioma/protocol'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import {
  createRuntimeEventSpoolCipher,
  RUNTIME_EVENT_SPOOL_PURPOSE,
  type RuntimeEventSpoolCipher,
} from '../apps/desktop/src/main/storage/runtime-spool-encryption'
import { RuntimeEventQueue } from '../apps/desktop/src/main/services/runtime-event-queue'
import { decryptRecord, encryptRecord } from '../apps/desktop/src/main/storage/prototype/envelope'

/** 优化前口径：每个事件都经 provider 取密钥/按 kid 解包（无热缓存）。 */
function createLegacyCipher(provider: FileKeyProvider): RuntimeEventSpoolCipher {
  const contextFor = (context: { bootId: string; order: number }) => ({
    purpose: RUNTIME_EVENT_SPOOL_PURPOSE,
    instanceId: provider.instanceId,
    recordId: `spool:${context.bootId}:${context.order}`,
  })
  return {
    encryptRecord(plaintext, context) {
      const key = provider.getOrCreateKey(RUNTIME_EVENT_SPOOL_PURPOSE, { create: true })
      return encryptRecord(key, plaintext, contextFor(context))
    },
    decryptRecord(payload, context) {
      const buffer = decryptRecord(
        payload,
        (kid) => provider.getKeyById(kid),
        contextFor(context),
      )
      return buffer.toString('utf8')
    },
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx]!.toFixed(3))
}
function summarize(samples: number[]): Record<string, number> {
  const sorted = [...samples].sort((a, b) => a - b)
  const total = samples.reduce((a, b) => a + b, 0)
  return {
    ops: samples.length,
    totalMs: Number(total.toFixed(2)),
    throughputPerSec: Number(((samples.length / Math.max(total, 0.001)) * 1000).toFixed(1)),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  }
}
function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function toolEvent(sessionId: string, id: string, payloadSize = 0): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    sessionId,
    runId: `run-${sessionId}`,
    step: {
      id,
      name: 'read',
      input: { path: `/tmp/bench/${sessionId}/${id}`, padding: payloadSize > 0 ? 'p'.repeat(payloadSize) : undefined },
      status: 'ok',
    },
  }
}

const baseDir = mkdtempSync(join(tmpdir(), 'nioma-bench-r22-'))
const rootDir = join(baseDir, 'encrypted-experiment')
const keyring = new MockSystemKeyring('bench-r22', randomBytes(32))
const provider = new FileKeyProvider({ dataDir: join(rootDir, 'keys'), keyring, namespace: 'bench22' })
createInitialStorageState({ rootDir, installationId: provider.instanceId })
const benchBundle = createEncryptedExperimentStorage({ rootDir, provider })
const hotCipher = createRuntimeEventSpoolCipher(provider)
const legacyCipher = createLegacyCipher(provider)

let peakRss = process.memoryUsage().rss
let peakFd = fdCount()
function sampleResources(): void {
  const rss = process.memoryUsage().rss
  if (rss > peakRss) peakRss = rss
  const fd = fdCount()
  if (fd > peakFd) peakFd = fd
}

interface CaseOptions {
  label: string
  agents: number
  events: number
  cipher: 'hot' | 'legacy' | 'plaintext'
  payloadSize?: number
  writeMode?: 'async' | 'sync'
  limit?: number
  /** 模拟真实 runtime 事件通道的逐批事件循环让出（避免合成同步洪泛失真）。 */
  yieldEvery?: number
}
interface CaseResult {
  case: Record<string, unknown>
  queue: RuntimeEventQueue
  spoolPath: string
}

async function runCase(options: CaseOptions): Promise<CaseResult> {
  const caseDir = join(baseDir, `spool-${options.label}`)
  const spoolPath = join(caseDir, 'events.spool.enc')
  const cipher =
    options.cipher === 'hot' ? hotCipher : options.cipher === 'legacy' ? legacyCipher : null
  const queue = new RuntimeEventQueue({
    limit: options.limit ?? 512,
    byteLimit: 1024 * 1024,
    spoolPath,
    ...(cipher ? { spoolCipher: cipher } : {}),
    writeMode: options.writeMode ?? 'async',
    bootId: `bench-${options.label}`,
  })
  const rssBefore = process.memoryUsage().rss
  let maxLag = 0
  let lastTick = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    const lag = Math.max(0, now - lastTick - 5)
    if (lag > maxLag) maxLag = lag
    lastTick = now
  }, 5)
  const pushLatencies: number[] = []
  const tPush = performance.now()
  const ids: string[] = []
  for (let i = 0; i < options.events; i += 1) {
    const agent = i % options.agents
    const id = `g${agent}-e${i}`
    ids.push(id)
    const t0 = performance.now()
    queue.push(toolEvent(`agent-${agent}`, id, options.payloadSize ?? 0))
    pushLatencies.push(performance.now() - t0)
    if (options.yieldEvery && i % options.yieldEvery === 0) {
      await sleep(0)
    }
    if (i % 256 === 0) {
      await sleep(0)
      sampleResources()
    }
  }
  // 等待异步写盘队列落完，得到真实磁盘峰值
  for (let i = 0; i < 200; i += 1) {
    await sleep(2)
    if (queue.statsSnapshot().pendingLines === 0) break
  }
  clearInterval(timer)
  const pushMs = performance.now() - tPush
  const statsBeforeDrain = queue.statsSnapshot()
  const diskPeak = existsSync(spoolPath) ? statSync(spoolPath).size : 0
  sampleResources()
  const tDrain = performance.now()
  const drained = await queue.drainAsync()
  const drainMs = performance.now() - tDrain
  const drainedIds = drained.map((e) => (e.type === 'run.tool' ? e.step.id : ''))
  const set = new Set(drainedIds)
  const result: CaseResult = {
    queue,
    spoolPath,
    case: {
      label: options.label,
      agents: options.agents,
      events: options.events,
      cipher: options.cipher,
      payloadSize: options.payloadSize ?? 0,
      writeMode: options.writeMode ?? 'async',
      spilledEvents: statsBeforeDrain.spilledEvents,
      criticalSpilled: statsBeforeDrain.criticalSpilled,
      spoolWriteFailures: statsBeforeDrain.spoolWriteFailures,
      diskPeakBytes: diskPeak,
      push: { ...summarize(pushLatencies), wallMs: Number(pushMs.toFixed(2)) },
      eventLoopMaxLagMs: Number(maxLag.toFixed(2)),
      drainMs: Number(drainMs.toFixed(2)),
      drainThroughputPerSec: Number(((drained.length / Math.max(drainMs, 0.001)) * 1000).toFixed(1)),
      drainedCount: drained.length,
      ordered: ids.every((id, index) => drainedIds[index] === id),
      duplicates: drained.length - set.size,
      droppedEvents: queue.statsSnapshot().droppedEvents,
      memoryDeltaBytes: Math.max(0, peakRss - rssBefore),
    },
  }
  return result
}

const result: Record<string, unknown> = { generatedAt: new Date().toISOString() }

// 1) 优化前后对比：4000 关键事件、renderer 暂停消费
const legacy = await runCase({ label: 'legacy-4000', agents: 1, events: 4000, cipher: 'legacy' })
const hot = await runCase({ label: 'hot-4000', agents: 1, events: 4000, cipher: 'hot' })
const plain = await runCase({ label: 'plaintext-4000', agents: 1, events: 4000, cipher: 'plaintext' })
result.beforeAfter = {
  legacy: legacy.case,
  optimized: hot.case,
  plaintext: plain.case,
  improvements: {
    pushThroughputRatio:
      Number(
        (((hot.case as any).push.throughputPerSec as number) /
          Math.max(1, (legacy.case as any).push.throughputPerSec as number)).toFixed(2),
      ),
    drainMsRatio: Number(
      (((legacy.case as any).drainMs as number) / Math.max(0.001, (hot.case as any).drainMs as number)).toFixed(2),
    ),
    diskBytes: (hot.case as any).diskPeakBytes,
  },
}
legacy.queue.dispose()
hot.queue.dispose()
plain.queue.dispose()

// 2) 并发 Agent：1/4/8/16，renderer 暂停消费
const concurrency: Record<string, unknown> = {}
for (const agents of [1, 4, 8, 16]) {
  const c = await runCase({
    label: `concurrency-${agents}`,
    agents,
    events: 6000,
    cipher: 'hot',
    writeMode: 'async',
  })
  concurrency[`agents_${agents}`] = c.case
  c.queue.dispose()
}
result.concurrency = concurrency

// 3) 长时溢出 12000 事件（超过 10000 条）与大工具结果（单事件约 128KB 输入）
const longSpill = await runCase({
  label: 'long-spill-12000',
  agents: 8,
  events: 12000,
  cipher: 'hot',
  writeMode: 'async',
})
result.longSpill = longSpill.case
longSpill.queue.dispose()
const largeTool = await runCase({
  label: 'large-tool-results',
  agents: 4,
  events: 300,
  cipher: 'hot',
  payloadSize: 128 * 1024,
  writeMode: 'async',
  yieldEvery: 2,
})
result.largeToolResults = largeTool.case
largeTool.queue.dispose()

// 4) 同步写盘与恢复消费读取
const syncCase = await runCase({
  label: 'sync-4000',
  agents: 1,
  events: 4000,
  cipher: 'hot',
  writeMode: 'sync',
})
result.syncWrite = syncCase.case
syncCase.queue.dispose()

// 5) 终端长输出（ShellHistoryStore 加密持久化，输出上限截断）与终端诊断日志
{
  const shellStore = benchBundle.shellHistoryStoreFactory()
  const marker = 'R22_BENCH_TERMINAL_OUTPUT_MARKER'
  const t0 = performance.now()
  const memBefore = process.memoryUsage().rss
  shellStore.begin('bench-term', {
    id: 'cmd-1',
    command: 'printf long-output',
    source: 'bash',
    startedAt: 1,
  })
  const chunk = `$ ${marker} `.repeat(64)
  let appendMaxMs = 0
  for (let i = 0; i < 2000; i += 1) {
    const a0 = performance.now()
    shellStore.append('bench-term', 'cmd-1', `${i}:${chunk}`)
    const elapsed = performance.now() - a0
    if (elapsed > appendMaxMs) appendMaxMs = elapsed
    if (i % 250 === 0) sampleResources()
  }
  shellStore.end('bench-term', 'cmd-1', { status: 'ok', exitCode: 0, endedAt: Date.now() })
  shellStore.flush()
  const history = shellStore.get('bench-term')
  const output = history.entries[0]?.output ?? ''
  const shellPath = join(rootDir, 'shell', 'bench-term.json.enc')
  const shellFile = existsSync(shellPath) ? readFileSync(shellPath).toString('utf8') : ''
  const elapsed = performance.now() - t0
  shellStore.dispose()
  result.terminalHistory = {
    chunks: 2000,
    elapsedMs: Number(elapsed.toFixed(2)),
    outputChars: output.length,
    outputBounded: output.length <= 20_000,
    appendMaxMs: Number(appendMaxMs.toFixed(3)),
    memoryDeltaBytes: Math.max(0, process.memoryUsage().rss - memBefore),
    diskBytes: existsSync(shellPath) ? statSync(shellPath).size : 0,
    plaintextMarkerOnDisk: shellFile.includes(marker),
    encryptedFileExists: existsSync(shellPath),
  }
}

// 6) 资源峰值与密钥缓存守卫（锁定后 hot 路径必须失败）
result.resources = {
  peakRssBytes: peakRss,
  peakFd,
  totalDiskBytes: existsSync(rootDir) ? statSync(rootDir).size : 0,
}
keyring.setMode('locked')
let hotLockedRejected = false
try {
  hotCipher.encryptRecord('{"kind":"event","type":"run.tool","sessionId":"s","runId":"r","step":{"id":"x","name":"read","input":{},"status":"ok"}}', { bootId: 'lock-check', order: 1 })
} catch {
  hotLockedRejected = true
}
keyring.setMode('available')
const lockedCipher = createRuntimeEventSpoolCipher(provider)
result.keyCacheGuard = {
  hotLockedRejected,
  hotRecovered: Boolean(lockedCipher.encryptRecord('{"ok":true}', { bootId: 'lock-check', order: 2 })),
  retiredKeyRejected: (() => {
    try {
      const kid = provider.describe().keys.find((k) => k.purpose === RUNTIME_EVENT_SPOOL_PURPOSE)?.kid
      if (!kid) return false
      provider.retireKey(kid)
      try {
        provider.getKeyByIdCached(kid)
        return false
      } catch {
        return true
      }
    } catch {
      return false
    }
  })(),
}
result.ok = true
rmSync(baseDir, { recursive: true, force: true })

const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0
    ? process.argv[outIndex + 1]!
    : join('..', 'Nioma-doc', 'research', 'data-security', 'round22', 'raw', 'performance-round22.json')
writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
