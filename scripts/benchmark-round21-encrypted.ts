/**
 * 第二十一轮加密新增路径性能基准（隔离临时目录，合成数据）。
 * 覆盖：高频任务计划更新、需求分析保存/读取、事件队列持续溢出（renderer 暂停消费）、
 * 加密 spool 恢复消费、多会话重启读取；记录吞吐/P50/P95/P99/内存/磁盘/FD/事件循环延迟，
 * 并给出加密与明文模式差异。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { AnalysisState, RuntimeEvent } from '@nioma/protocol'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { createRuntimeEventSpoolCipher } from '../apps/desktop/src/main/storage/runtime-spool-encryption'
import { RuntimeEventQueue } from '../apps/desktop/src/main/services/runtime-event-queue'
import { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import { AnalysisStore } from '../apps/desktop/src/main/services/analysis-store'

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
function dirBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) total += dirBytes(p)
    else total += st.size
  }
  return total
}
function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
function nowMs(): number {
  return performance.now()
}

const dir = mkdtempSync(join(tmpdir(), 'nioma-bench-r21-'))
const rootDir = join(dir, 'encrypted-experiment')
const plainDir = join(dir, 'plain')
mkdirSync(plainDir, { recursive: true })
const keyring = new MockSystemKeyring('bench-acct', randomBytes(32))
const provider = new FileKeyProvider({
  dataDir: join(rootDir, 'keys'),
  keyring,
  namespace: 'bench',
})
createInitialStorageState({ rootDir, installationId: provider.instanceId })
const bundle = createEncryptedExperimentStorage({ rootDir, provider })
const rssStart = process.memoryUsage().rss
let peakRss = rssStart
let peakFd = fdCount()
function sampleResources(): void {
  const rss = process.memoryUsage().rss
  if (rss > peakRss) peakRss = rss
  const fd = fdCount()
  if (fd > peakFd) peakFd = fd
}

const result: Record<string, unknown> = { generatedAt: new Date().toISOString() }

// 1. 高频任务状态更新（明文 vs 加密）
for (const mode of ['plaintext', 'encrypted'] as const) {
  const store =
    mode === 'encrypted'
      ? bundle.taskStoreFactory()
      : new SessionTaskStore(join(plainDir, 'sessions'))
  const sessionId = `tasks-${mode}`
  const steps = Array.from({ length: 10 }, (_, i) => `步骤 ${i} 基准标记`)
  // 预热（建密钥/建目录）
  store.plan(sessionId, steps)
  const latencies: number[] = []
  const iterations = 400
  for (let i = 0; i < iterations; i += 1) {
    const t0 = nowMs()
    const items = store.plan(sessionId, steps)
    store.setStatus(sessionId, items[0]!.id, i % 2 === 0 ? 'completed' : 'in_progress')
    if (i % 20 === 0) store.list(sessionId)
    latencies.push(nowMs() - t0)
    if (i % 25 === 0) sampleResources()
  }
  result[`tasks_${mode}`] = {
    ...summarize(latencies),
    diskBytes: mode === 'encrypted' ? dirBytes(join(rootDir, 'tasks')) : dirBytes(join(plainDir, 'sessions')),
  }
}

// 2. 需求分析并发/保存读取（明文 vs 加密）
function makeState(sessionId: string): AnalysisState {
  return {
    sessionId,
    stage: 'analyzing',
    requirement: `需求基准 ${sessionId}`,
    expertIds: ['e1', 'e2'],
    expertsSnapshot: [],
    proposals: Array.from({ length: 4 }, (_, i) => ({
      expertId: `e${i}`,
      expertName: `专家${i}`,
      understanding: '理解',
      fitness: 'suitable',
      scope: ['范围一', '范围二'],
      expectedOutput: '输出',
      assumptions: [],
      risks: [],
      dependencies: [],
      verification: [],
      raw: 'raw',
      round: 1,
      status: 'ok',
      childSessionId: `child-${i}`,
    })),
    versions: [],
    rounds: 1,
    createdAt: 1,
    updatedAt: 1,
  } as AnalysisState
}
for (const mode of ['plaintext', 'encrypted'] as const) {
  const store =
    mode === 'encrypted'
      ? bundle.analysisStoreFactory()
      : new AnalysisStore(join(plainDir, 'analysis-sessions'))
  store.save(makeState(`analysis-${mode}`))
  const saveLatencies: number[] = []
  const readLatencies: number[] = []
  for (let i = 0; i < 300; i += 1) {
    const state = makeState(`sess-${i % 8}`)
    const t0 = nowMs()
    store.save(state)
    saveLatencies.push(nowMs() - t0)
    const t1 = nowMs()
    store.get(`sess-${i % 8}`)
    readLatencies.push(nowMs() - t1)
    if (i % 30 === 0) sampleResources()
  }
  result[`analysis_${mode}`] = {
    save: summarize(saveLatencies),
    read: summarize(readLatencies),
    diskBytes:
      mode === 'encrypted' ? dirBytes(join(rootDir, 'analysis')) : dirBytes(join(plainDir, 'analysis-sessions')),
  }
}

// 3. 大量流式事件 + 队列持续溢出（renderer 暂停消费，直到结束才 drain）
function toolEvent(sessionId: string, id: string): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    sessionId,
    runId: 'r1',
    step: { id, name: 'read', input: { path: `/tmp/${id}` }, status: 'ok' },
  }
}
async function spoolCase(label: string, encrypted: boolean) {
  const spoolPath = join(dir, `spool-${label}`, 'events.spool.enc')
  const cipher = encrypted ? createRuntimeEventSpoolCipher(provider) : null
  const queue = new RuntimeEventQueue({
    limit: 512,
    byteLimit: 1024 * 1024,
    spoolPath,
    ...(cipher ? { spoolCipher: cipher } : {}),
    writeMode: 'async',
    bootId: `bench-${label}`,
  })
  const count = 4000
  let maxLag = 0
  let lastTick = nowMs()
  const timer = setInterval(() => {
    const now = nowMs()
    const lag = Math.max(0, now - lastTick - 5)
    if (lag > maxLag) maxLag = lag
    lastTick = now
  }, 5)
  const pushLatencies: number[] = []
  const tPush = nowMs()
  for (let i = 0; i < count; i += 1) {
    const t0 = nowMs()
    queue.push(toolEvent('s1', `e${i}`))
    pushLatencies.push(nowMs() - t0)
    if (i % 200 === 0) {
      await new Promise((r) => setTimeout(r, 0))
      sampleResources()
    }
  }
  // 等待异步刷盘完成
  for (let i = 0; i < 50; i += 1) {
    await new Promise((r) => setTimeout(r, 5))
    if (existsSync(spoolPath) && queue.statsSnapshot().pendingLines === 0) break
  }
  clearInterval(timer)
  const pushMs = nowMs() - tPush
  const statsBeforeDrain = queue.statsSnapshot()
  const diskPeak = existsSync(spoolPath) ? statSync(spoolPath).size : 0
  sampleResources()
  const tDrain = nowMs()
  const drained = await queue.drainAsync()
  const drainMs = nowMs() - tDrain
  const ordered = drained.every((e, i) => (e.type === 'run.tool' ? e.step.id : '') === `e${i}`)
  result[`spool_${label}`] = {
    events: count,
    push: { ...summarize(pushLatencies), totalMs: Number(pushMs.toFixed(2)) },
    spilledEvents: statsBeforeDrain.spilledEvents,
    criticalSpilled: statsBeforeDrain.criticalSpilled,
    spoolWriteFailures: statsBeforeDrain.spoolWriteFailures,
    diskPeakBytes: diskPeak,
    writeMode: 'async',
    rendererPausedMs: Number(pushMs.toFixed(2)),
    eventLoopMaxLagMs: Number(maxLag.toFixed(2)),
    drainMs: Number(drainMs.toFixed(2)),
    drainedCount: drained.length,
    ordered,
    duplicates: count - new Set(drained.map((e) => (e.type === 'run.tool' ? e.step.id : ''))).size,
    droppedEvents: queue.statsSnapshot().droppedEvents,
  }
}
await spoolCase('plaintext', false)
await spoolCase('encrypted', true)

// 4. 加密 spool 恢复消费（模拟同进程重建/重启）
{
  const spoolPath = join(dir, 'spool-recovery', 'events.spool.enc')
  const cipher = createRuntimeEventSpoolCipher(provider)
  const writer = new RuntimeEventQueue({
    limit: 64,
    byteLimit: 256 * 1024,
    spoolPath,
    spoolCipher: cipher,
    writeMode: 'sync',
    bootId: 'bench-recovery',
  })
  for (let i = 0; i < 2000; i += 1) writer.push(toolEvent('s1', `r${i}`))
  const spilled = writer.statsSnapshot().spilledEvents
  const reader = new RuntimeEventQueue({
    limit: 64,
    byteLimit: 256 * 1024,
    spoolPath,
    spoolCipher: cipher,
    writeMode: 'sync',
    bootId: 'bench-recovery',
  })
  const t0 = nowMs()
  reader.purgeStaleSpool()
  const events = reader.drain()
  const recoveryMs = nowMs() - t0
  result.spoolRecovery = {
    spilled,
    recovered: events.length,
    ordered: events.every((e, i) => (e.type === 'run.tool' ? e.step.id : '') === `r${i}`),
    recoveryMs: Number(recoveryMs.toFixed(2)),
    throughputPerSec: Number(((events.length / Math.max(recoveryMs, 0.001)) * 1000).toFixed(1)),
  }
}

// 5. 大量会话重启读取（100 会话 tasks + analysis）
{
  const sessions = 100
  const tasks = bundle.taskStoreFactory()
  const analysis = bundle.analysisStoreFactory()
  for (let i = 0; i < sessions; i += 1) {
    tasks.plan(`restart-${i}`, [`重启步骤 A ${i}`, `重启步骤 B ${i}`])
    analysis.save(makeState(`restart-${i}`))
  }
  const reopenedProvider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'bench',
  })
  const reopened = createEncryptedExperimentStorage({ rootDir, provider: reopenedProvider })
  const reopenedTasks = reopened.taskStoreFactory()
  const reopenedAnalysis = reopened.analysisStoreFactory()
  const latencies: number[] = []
  let ok = true
  const t0 = nowMs()
  for (let i = 0; i < sessions; i += 1) {
    const s0 = nowMs()
    const list = reopenedTasks.list(`restart-${i}`)
    const state = reopenedAnalysis.get(`restart-${i}`)
    latencies.push(nowMs() - s0)
    if (list.length !== 2 || !state?.requirement.includes(`restart-${i}`)) ok = false
  }
  const totalMs = nowMs() - t0
  sampleResources()
  result.manySessionsRestart = {
    sessions,
    ok,
    totalMs: Number(totalMs.toFixed(2)),
    throughputPerSec: Number(((sessions / Math.max(totalMs, 0.001)) * 1000).toFixed(1)),
    ...summarize(latencies),
  }
}

result.resources = {
  rssStartBytes: rssStart,
  peakRssBytes: peakRss,
  rssDeltaBytes: peakRss - rssStart,
  peakFd: peakFd,
  totalDiskBytes: dirBytes(rootDir) + dirBytes(plainDir),
  encryptedDiskBytes: dirBytes(rootDir),
  plaintextDiskBytes: dirBytes(plainDir),
}
result.ok = true
rmSync(dir, { recursive: true, force: true })

const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0 ? process.argv[outIndex + 1]! : join('..', 'Nioma-doc', 'research', 'data-security', 'round21', 'raw', 'performance-round21.json')
const text = JSON.stringify(result, null, 2)
writeFileSync(outPath, `${text}\n`, 'utf8')
process.stdout.write(`${text}\n`)
