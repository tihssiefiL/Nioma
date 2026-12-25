/**
 * 搜索索引性能基准：原始 JSONL 扫描 vs 加密 SQLite 索引（真实 worker）。
 *
 * 入口（在仓库根执行）：
 *   bun run benchmark:search-index
 *   bun run benchmark:search-index -- --scales 50,500,2000 --reps 3 --out /path/result.json
 *
 * 行为：
 * - 每个规模在系统临时目录创建隔离数据集（合成数据），结束后清理（--keep-temp 可保留）。
 * - 不读取 ~/.nioma 或任何真实用户数据。
 * - 对比：
 *   1) 原始扫描：`searchSessions` + `UsageLedger.readAll()` / `aggregateUsage`（主进程同步）。
 *   2) 加密索引：`SearchIndexService` + 真实 `worker_threads` worker（构建产物
 *      `apps/desktop/out/main/search-index-worker.js`，需先 `bun run build`；脚本缺失时会自动构建）。
 * - 查询集固定 34 条（见 scripts/lib/benchmark-search-index-data.ts），另含 7 组 options 变体
 *   与 6 组用量查询做深等一致性比对。
 * - 运行运行时：脚本由 Bun 启动后，会把自己打包成一个临时 ESM 文件，并用仓库内的 Electron
 *   以 `ELECTRON_RUN_AS_NODE=1`（Electron 45 内置 Node 24）执行，使基准与桌面应用主进程使用
 *   同一 Node/V8 版本（而非 Bun 的 JSC）。可用 `--runtime node` 改为直接使用 PATH 上的 node。
 *
 * 输出：
 * - stdout：Markdown 对照表与明细（可直接重定向保存）。
 * - stderr：进度日志。
 * - `--out <path>`：完整 JSON 结果；`--raw-dir <dir>`：保存各子进程原始结果（含完整命中）。
 *
 * 限制：
 * - 合成数据的分布与查询集是人为构造的，不代表真实用户词频分布。
 * - 未清空系统页缓存（需要 sudo purge）；「冷启动」指新进程启动到首条结果，不是磁盘冷缓存。
 * - 基准使用内存中的假 safeStorage 适配器（仅用于跨子进程可逆包装合成索引密钥），
 *   不涉及真实钥匙串；真实 safeStorage 行为在打包验收中另行验证。
 */

import { spawnSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { SearchIndexStatus, SessionSearchResult, UsageQuery, UsageSummary } from '@nioma/protocol'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SearchIndexService } from '../apps/desktop/src/main/services/search-index-service'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { searchSessions, searchSessionsWithIndex } from '../apps/desktop/src/main/services/session-search'
import type { SessionSearchOptions } from '../apps/desktop/src/main/services/session-search-core'
import { aggregateUsage } from '../apps/desktop/src/main/services/usage-aggregate'
import { UsageLedger } from '../apps/desktop/src/main/services/usage-ledger'
import type { SafeStorageAdapter } from '../apps/desktop/src/main/storage/credential-store'
import {
  BENCHMARK_CHANNELS,
  BENCHMARK_PROJECTS,
  BENCHMARK_QUERIES,
  USAGE_NOW,
  buildIncrementalTurnEvents,
  directorySize,
  generateBenchmarkDataset,
  type BenchmarkDatasetStats,
} from './lib/benchmark-search-index-data'

// ------------------------------------------------------------------ 常量

const DEFAULT_SCALES = [50, 500, 2000]
const DEFAULT_REPS = 3
const DEFAULT_COLD_REPS = 3
const USAGE_REPS = 5
const INCREMENTAL_REPS = 3
const HEARTBEAT_MS = 2

const USAGE_QUERIES: Array<{ id: string; query: UsageQuery }> = [
  { id: 'all', query: { range: 'all', now: USAGE_NOW } },
  { id: '30d', query: { range: '30d', now: USAGE_NOW } },
  { id: '7d', query: { range: '7d', now: USAGE_NOW } },
  { id: '90d-project', query: { range: '90d', now: USAGE_NOW, projectId: 'proj-alpha' } },
  { id: 'all-schedule', query: { range: 'all', now: USAGE_NOW, source: 'schedule' } },
  { id: 'all-channel', query: { range: 'all', now: USAGE_NOW, channelId: 'ch-synthetic' } },
]

const SEARCH_VARIANTS: Array<{ id: string; query: string; options: SessionSearchOptions }> = [
  { id: 'v-limit', query: '数据库', options: { limit: 5 } },
  { id: 'v-per-session', query: 'SQLCipher', options: { perSessionLimit: 2 } },
  { id: 'v-mode-chat', query: '数据库', options: { mode: 'chat' } },
  { id: 'v-project', query: '数据库', options: { projectId: 'proj-alpha' } },
  { id: 'v-limit-per', query: '数据库', options: { limit: 10, perSessionLimit: 2 } },
  { id: 'v-empty', query: '   ', options: {} },
  { id: 'v-absent', query: 'PROBE_ABSENT_3Z1W', options: { limit: 1, perSessionLimit: 1 } },
]

const USAGE_LABELS = {
  channels: BENCHMARK_CHANNELS.map((channel) => ({ id: channel.id, label: channel.label })),
  projects: BENCHMARK_PROJECTS.map((project) => ({ id: project.id, name: project.name })),
}

const SHORT_QUERY_IDS = BENCHMARK_QUERIES.filter(
  (item) => [...item.query.trim().toLowerCase()].length < 3,
).map((item) => item.id)
const CHINESE_SHORT_QUERY_IDS = BENCHMARK_QUERIES.filter(
  (item) => [...item.query.trim().toLowerCase()].length < 3 && item.category.startsWith('中文'),
).map((item) => item.id)
const NO_HIT_QUERY_ID = 'q29'

// ------------------------------------------------------------------ 通用工具

function log(message: string): void {
  console.error(`[benchmark ${new Date().toISOString().slice(11, 19)}] ${message}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? null
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid] ?? null
  const a = sorted[mid - 1] ?? 0
  const b = sorted[mid] ?? 0
  return (a + b) / 2
}

function round(value: number, digits = 3): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function maxRssMiB(): number {
  // Node 文档：resourceUsage().maxRSS 单位为 KiB（所有平台一致）。
  return round(process.resourceUsage().maxRSS / 1024, 2)
}

function currentRssMiB(): number {
  return round(process.memoryUsage().rss / (1024 * 1024), 2)
}

// ------------------------------------------------------------------ 事件循环监视

interface LoopSnapshot {
  beats: number
  maxGapMs: number
  maxLagMs: number
  stallsOver20Ms: number
  stallsOver50Ms: number
  stallsOver100Ms: number
}

class EventLoopMonitor {
  private timer: ReturnType<typeof setInterval> | null = null
  private last = 0
  private beats = 0
  private maxGap = 0
  private over20 = 0
  private over50 = 0
  private over100 = 0
  private readonly intervalMs: number

  constructor(intervalMs = HEARTBEAT_MS) {
    this.intervalMs = intervalMs
  }

  start(): void {
    if (this.timer) return
    this.last = performance.now()
    this.timer = setInterval(() => this.beat(), this.intervalMs)
    // 心跳不应阻止进程退出；子进程结束时显式 stop。
    this.timer.unref?.()
  }

  private beat(): void {
    const now = performance.now()
    const gap = now - this.last
    this.last = now
    this.beats += 1
    if (gap > this.maxGap) this.maxGap = gap
    if (gap > 20) this.over20 += 1
    if (gap > 50) this.over50 += 1
    if (gap > 100) this.over100 += 1
  }

  reset(): void {
    this.last = performance.now()
    this.beats = 0
    this.maxGap = 0
    this.over20 = 0
    this.over50 = 0
    this.over100 = 0
  }

  snapshot(): LoopSnapshot {
    // 把「距离上一次心跳已经过去的时间」也算进来：阶段刚结束、心跳尚未触发时，
    // 这段同步阻塞同样属于该阶段。
    const pendingGap = Math.max(0, performance.now() - this.last)
    const observedGap = Math.max(this.maxGap, pendingGap)
    const maxGapMs = round(observedGap, 2)
    return {
      beats: this.beats,
      maxGapMs,
      maxLagMs: round(Math.max(0, observedGap - this.intervalMs), 2),
      stallsOver20Ms: this.over20 + (pendingGap > 20 ? 1 : 0),
      stallsOver50Ms: this.over50 + (pendingGap > 50 ? 1 : 0),
      stallsOver100Ms: this.over100 + (pendingGap > 100 ? 1 : 0),
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  label: string,
  intervalMs = 20,
): Promise<number> {
  const started = performance.now()
  for (;;) {
    if (predicate()) return performance.now() - started
    if (performance.now() - started > timeoutMs) {
      throw new Error(`等待超时（${timeoutMs} ms）：${label}`)
    }
    await sleep(intervalMs)
  }
}

// ------------------------------------------------------------------ 假保护适配器（仅基准用）

// AES-256-GCM 需要 32 字节密钥；用固定字符串派生，仅用于基准（非真实保护）。
const FAKE_MASTER_KEY = createHash('sha256')
  .update('nioma-benchmark-fake-protection-master-key-v1')
  .digest()

function createFakeProtection(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', FAKE_MASTER_KEY, iv)
      const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
    },
    decryptString: (blob) => {
      if (blob.length < 28) throw new Error('invalid wrapped blob')
      const decipher = createDecipheriv('aes-256-gcm', FAKE_MASTER_KEY, blob.subarray(0, 12))
      decipher.setAuthTag(blob.subarray(12, 28))
      return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')
    },
    getSelectedStorageBackend: () => 'benchmark_fake',
  }
}

// ------------------------------------------------------------------ 数据集与查询辅助

interface DatasetHandles {
  store: ProjectSessionStore
  log: SessionLog
  ledger: UsageLedger
}

function openDataset(dataDir: string): DatasetHandles {
  const store = new ProjectSessionStore(join(dataDir, 'projects.json'))
  const log = new SessionLog(join(dataDir, 'sessions'))
  const ledger = new UsageLedger({
    ledgerPath: join(dataDir, 'usage-ledger.jsonl'),
    metaPath: join(dataDir, 'usage-ledger.meta.json'),
  })
  return { store, log, ledger }
}

function labelForUsage(kind: 'channel' | 'project' | string, key: string): string | undefined {
  if (kind === 'channel') return USAGE_LABELS.channels.find((channel) => channel.id === key)?.label
  if (kind === 'project') return USAGE_LABELS.projects.find((project) => project.id === key)?.name
  return undefined
}

function baselineUsageSummary(
  ledger: UsageLedger,
  query: UsageQuery,
): { summary: UsageSummary; readAllMs: number; totalMs: number } {
  const t0 = performance.now()
  const entries = ledger.readAll()
  const readAllMs = performance.now() - t0
  const summary = aggregateUsage(entries, query, { labelFor: labelForUsage })
  const totalMs = performance.now() - t0
  return { summary, readAllMs, totalMs }
}

function createCountingLog(log: SessionLog): {
  logProxy: SessionLog
  counts: { calls: number; turns: number }
} {
  const counts = { calls: 0, turns: 0 }
  const logProxy = {
    readTurns: (sessionId: string, options?: Parameters<SessionLog['readTurns']>[1]) => {
      counts.calls += 1
      const turns = log.readTurns(sessionId, options)
      counts.turns += turns.length
      return turns
    },
  } as unknown as SessionLog
  return { logProxy, counts }
}

function createService(options: {
  dataDir: string
  homeDir: string
  workerPath: string
  store: ProjectSessionStore
  debounceMs?: number
}): SearchIndexService {
  return new SearchIndexService({
    protection: createFakeProtection(),
    keyDir: options.homeDir,
    dbPath: join(options.homeDir, 'index', 'index.db'),
    sessionsDir: join(options.dataDir, 'sessions'),
    ledgerPath: join(options.dataDir, 'usage-ledger.jsonl'),
    sessionIds: () => options.store.listAllSessions().map((session) => session.id),
    workerPath: options.workerPath,
    debounceMs: options.debounceMs ?? 0,
  })
}

function isSettled(status: SearchIndexStatus, expectedSessions: number): boolean {
  return (
    status.state === 'ready' &&
    status.indexedSessions === expectedSessions &&
    status.staleSessions === 0 &&
    status.pendingJobs === 0
  )
}

function runtimeInfo(): Record<string, string> {
  return {
    node: process.versions.node,
    electron: process.versions.electron ?? '(none)',
    v8: process.versions.v8,
    bun: process.versions.bun ?? '(none)',
    processVersion: process.version,
  }
}

// ------------------------------------------------------------------ 子进程：原始扫描（冷启动）

async function runBaselineCold(args: ParsedArgs): Promise<Record<string, unknown>> {
  const procStart = Date.now() - process.uptime() * 1000
  const dataDir = requireArg(args, 'data')
  const queryId = args.query ?? 'q11'
  const queryItem =
    BENCHMARK_QUERIES.find((item) => item.id === queryId) ??
    ({ id: queryId, query: queryId, category: '自定义', note: '' } as const)

  const t0 = performance.now()
  const { store, log } = openDataset(dataDir)
  const setupMs = performance.now() - t0

  const t1 = performance.now()
  const result = searchSessions({ store, log }, queryItem.query, {})
  const queryMs = performance.now() - t1
  const processStartToResultMs = Date.now() - procStart

  return {
    role: 'baseline-cold',
    queryId: queryItem.id,
    query: queryItem.query,
    setupMs: round(setupMs, 2),
    queryMs: round(queryMs, 2),
    processStartToResultMs: round(processStartToResultMs, 2),
    result,
    memory: { maxRssMiB: maxRssMiB(), rssMiB: currentRssMiB() },
    runtime: runtimeInfo(),
  }
}

// ------------------------------------------------------------------ 子进程：原始扫描（热查询）

interface PerQueryTiming {
  id: string
  query: string
  category: string
  note: string
  durations: number[]
  medianMs: number | null
  minMs: number | null
  maxMs: number | null
  hits: number
  scanned: number
  skipped: number
  truncated: boolean
  /** 索引路径测量时：本次查询有多少次实际回退到原始扫描（main readTurns 被调用）。 */
  fallbackReps?: number
  /** 索引路径测量时：本次查询有多少次真正走索引（未读取原始文件）。 */
  indexReps?: number
}

function summarizePerQuery(
  timings: Array<Omit<PerQueryTiming, 'medianMs' | 'minMs' | 'maxMs'>>,
): PerQueryTiming[] {
  return timings.map((item) => {
    const sorted = [...item.durations].sort((a, b) => a - b)
    return {
      ...item,
      durations: item.durations.map((value) => round(value, 3)),
      medianMs: median(item.durations),
      minMs: sorted[0] ?? null,
      maxMs: sorted[sorted.length - 1] ?? null,
    }
  })
}

function distributionOf(
  perQuery: readonly PerQueryTiming[],
  ids?: readonly string[],
): { p50Ms: number | null; p95Ms: number | null; maxMs: number | null; count: number } {
  const selected = ids ? perQuery.filter((item) => ids.includes(item.id)) : perQuery
  const medians = selected
    .map((item) => item.medianMs)
    .filter((value): value is number => typeof value === 'number')
    .sort((a, b) => a - b)
  return {
    p50Ms: percentile(medians, 50),
    p95Ms: percentile(medians, 95),
    maxMs: medians.length > 0 ? medians[medians.length - 1]! : null,
    count: medians.length,
  }
}

async function runBaselineWarm(args: ParsedArgs): Promise<Record<string, unknown>> {
  const dataDir = requireArg(args, 'data')
  const reps = args.reps ?? DEFAULT_REPS
  const { store, log, ledger } = openDataset(dataDir)
  const monitor = new EventLoopMonitor()
  monitor.start()

  // 预热一次（不计时）：让 V8 / 页缓存进入热状态。
  const warmupStart = performance.now()
  let warmupMaxSingle = 0
  for (const item of BENCHMARK_QUERIES) {
    const t0 = performance.now()
    searchSessions({ store, log }, item.query, {})
    const ms = performance.now() - t0
    if (ms > warmupMaxSingle) warmupMaxSingle = ms
    await sleep(3)
  }
  const warmupMs = performance.now() - warmupStart
  const warmupLoop = monitor.snapshot()
  monitor.reset()

  // 结果快照（每个查询最后一次结果用于一致性比对）。
  const results: Record<string, SessionSearchResult> = {}
  const variantResults: Record<string, SessionSearchResult> = {}

  const measuredStart = performance.now()
  const rawPerQuery: Array<Omit<PerQueryTiming, 'medianMs' | 'minMs' | 'maxMs'>> = []
  let measuredMaxSingle = 0
  for (const item of BENCHMARK_QUERIES) {
    const durations: number[] = []
    let lastResult: SessionSearchResult | null = null
    for (let r = 0; r < reps; r += 1) {
      await sleep(3)
      const t0 = performance.now()
      lastResult = searchSessions({ store, log }, item.query, {})
      const ms = performance.now() - t0
      if (ms > measuredMaxSingle) measuredMaxSingle = ms
      durations.push(ms)
    }
    const result = lastResult!
    results[item.id] = result
    rawPerQuery.push({
      id: item.id,
      query: item.query,
      category: item.category,
      note: item.note,
      durations,
      hits: result.hits.length,
      scanned: result.scanned,
      skipped: result.skipped,
      truncated: result.truncated,
    })
  }
  const measuredMs = performance.now() - measuredStart
  const measuredLoop = monitor.snapshot()
  monitor.reset()

  // options 变体（一致性用，各跑一次）。
  for (const variant of SEARCH_VARIANTS) {
    variantResults[variant.id] = searchSessions({ store, log }, variant.query, variant.options)
  }
  // 变体属于一致性检查，不计入「主进程最大阻塞时间」的查询/用量阶段。
  monitor.reset()

  // 用量统计：每次 readAll + aggregate（与 UsageService 原始路径一致）。
  const usageWarmup = baselineUsageSummary(ledger, USAGE_QUERIES[0]!.query)
  const usageDurations: number[] = []
  const usageReadAllDurations: number[] = []
  let usageSummaryLast: UsageSummary = usageWarmup.summary
  for (let r = 0; r < USAGE_REPS; r += 1) {
    const measured = baselineUsageSummary(ledger, USAGE_QUERIES[0]!.query)
    usageDurations.push(measured.totalMs)
    usageReadAllDurations.push(measured.readAllMs)
    usageSummaryLast = measured.summary
  }
  const usageSummaries: Record<string, UsageSummary> = { all: usageSummaryLast }
  for (const item of USAGE_QUERIES.slice(1)) {
    usageSummaries[item.id] = baselineUsageSummary(ledger, item.query).summary
  }
  const usageLoop = monitor.snapshot()
  monitor.stop()

  const perQuery = summarizePerQuery(rawPerQuery)
  const overall = distributionOf(perQuery)
  const shortAll = distributionOf(perQuery, SHORT_QUERY_IDS)
  const shortChinese = distributionOf(perQuery, CHINESE_SHORT_QUERY_IDS)
  const noHit = distributionOf(perQuery, [NO_HIT_QUERY_ID])
  const zeroHitSet = distributionOf(perQuery, ['q26', 'q27', 'q28', 'q29'])

  const maxBlockingMs = Math.max(
    measuredMaxSingle,
    warmupMaxSingle,
    Math.max(...usageDurations, 0),
    warmupLoop.maxGapMs,
    measuredLoop.maxGapMs,
    usageLoop.maxGapMs,
  )

  return {
    role: 'baseline-warm',
    reps,
    queryCount: BENCHMARK_QUERIES.length,
    totalSamples: reps * BENCHMARK_QUERIES.length,
    perQuery,
    distribution: {
      p50Ms: overall.p50Ms,
      p95Ms: overall.p95Ms,
      maxMs: overall.maxMs,
      shortAll,
      shortChinese,
      noHit,
      zeroHitSet,
    },
    warmup: { totalMs: round(warmupMs, 2), maxSingleMs: round(warmupMaxSingle, 2), loop: warmupLoop },
    measured: {
      totalMs: round(measuredMs, 2),
      maxSingleMs: round(measuredMaxSingle, 2),
      loop: measuredLoop,
    },
    blocking: {
      maxSingleOpMs: round(Math.max(measuredMaxSingle, warmupMaxSingle, Math.max(...usageDurations, 0)), 2),
      maxEventLoopGapMs: round(
        Math.max(warmupLoop.maxGapMs, measuredLoop.maxGapMs, usageLoop.maxGapMs),
        2,
      ),
      maxBlockingMs: round(maxBlockingMs, 2),
    },
    usage: {
      reps: USAGE_REPS,
      entries: ledger.readAll().length,
      primaryQuery: USAGE_QUERIES[0]!.query,
      warmDurations: usageDurations.map((value) => round(value, 3)),
      medianMs: median(usageDurations),
      readAllDurations: usageReadAllDurations.map((value) => round(value, 3)),
      readAllMedianMs: median(usageReadAllDurations),
      loop: usageLoop,
      summaries: usageSummaries,
    },
    results,
    variantResults,
    memory: { maxRssMiB: maxRssMiB(), rssMiB: currentRssMiB() },
    runtime: runtimeInfo(),
  }
}

// ------------------------------------------------------------------ 子进程：索引构建 + 热查询 + 用量 + 增量

async function runIndexBuild(args: ParsedArgs): Promise<Record<string, unknown>> {
  const dataDir = requireArg(args, 'data')
  const homeDir = requireArg(args, 'home')
  const workerPath = requireArg(args, 'worker')
  const reps = args.reps ?? DEFAULT_REPS
  const { store, log, ledger } = openDataset(dataDir)
  const { logProxy, counts } = createCountingLog(log)
  const expectedSessions = store.listAllSessions().length
  const service = createService({ dataDir, homeDir, workerPath, store })
  const monitor = new EventLoopMonitor()
  monitor.start()

  // ---- 首次建库 ----
  monitor.reset()
  const buildStart = performance.now()
  service.start()
  await waitFor(
    () => {
      const status = service.status()
      if (status.state === 'unavailable' || status.state === 'disabled') {
        throw new Error(
          `索引服务不可用（reasonCode=${status.reasonCode ?? '-'}，lastErrorCode=${status.lastErrorCode ?? '-'}）`,
        )
      }
      return isSettled(status, expectedSessions)
    },
    args.buildTimeoutMs ?? 600000,
    '首次建库完成',
    20,
  )
  const buildMs = performance.now() - buildStart
  const buildLoop = monitor.snapshot()
  const buildStatus = service.status()

  // ---- 热查询（warmup + 记录原始读取） ----
  monitor.reset()
  const warmupStart = performance.now()
  const readTurnsPerQuery: Record<string, { calls: number; turns: number; ms: number }> = {}
  let warmupMaxSingle = 0
  const results: Record<string, SessionSearchResult> = {}
  for (const item of BENCHMARK_QUERIES) {
    const before = counts.calls
    const beforeTurns = counts.turns
    const t0 = performance.now()
    const result = await searchSessionsWithIndex(
      { store, log: logProxy, index: service },
      item.query,
      {},
    )
    const ms = performance.now() - t0
    if (ms > warmupMaxSingle) warmupMaxSingle = ms
    readTurnsPerQuery[item.id] = {
      calls: counts.calls - before,
      turns: counts.turns - beforeTurns,
      ms: round(ms, 3),
    }
    results[item.id] = result
    await sleep(3)
  }
  const warmupMs = performance.now() - warmupStart
  const warmupLoop = monitor.snapshot()
  const statusAfterWarmup = service.status()
  monitor.reset()

  // ---- 热查询测量 ----
  const countsBeforeMeasured = { calls: counts.calls, turns: counts.turns }
  const measuredStart = performance.now()
  const rawPerQuery: Array<Omit<PerQueryTiming, 'medianMs' | 'minMs' | 'maxMs'>> = []
  let measuredMaxSingle = 0
  for (const item of BENCHMARK_QUERIES) {
    const durations: number[] = []
    let fallbackReps = 0
    let lastResult: SessionSearchResult | null = null
    for (let r = 0; r < reps; r += 1) {
      await sleep(3)
      const callsBefore = counts.calls
      const t0 = performance.now()
      lastResult = await searchSessionsWithIndex(
        { store, log: logProxy, index: service },
        item.query,
        {},
      )
      const ms = performance.now() - t0
      if (ms > measuredMaxSingle) measuredMaxSingle = ms
      if (counts.calls > callsBefore) fallbackReps += 1
      durations.push(ms)
    }
    const result = lastResult!
    results[item.id] = result
    rawPerQuery.push({
      id: item.id,
      query: item.query,
      category: item.category,
      note: item.note,
      durations,
      hits: result.hits.length,
      scanned: result.scanned,
      skipped: result.skipped,
      truncated: result.truncated,
      fallbackReps,
      indexReps: reps - fallbackReps,
    })
  }
  const measuredMs = performance.now() - measuredStart
  const measuredLoop = monitor.snapshot()
  const statusAfterMeasured = service.status()
  const countsAfterMeasured = { calls: counts.calls, turns: counts.turns }
  monitor.reset()

  // ---- options 变体 ----
  const variantResults: Record<string, SessionSearchResult> = {}
  for (const variant of SEARCH_VARIANTS) {
    variantResults[variant.id] = await searchSessionsWithIndex(
      { store, log: logProxy, index: service },
      variant.query,
      variant.options,
    )
  }
  // 变体属于一致性检查，不计入「主进程最大阻塞时间」的查询/用量阶段。
  monitor.reset()

  // ---- 用量统计（索引不可用时按应用真实行为回退原始账本聚合） ----
  const primaryUsageQuery = USAGE_QUERIES[0]!.query
  const usageCall = async (
    query: UsageQuery,
  ): Promise<{ summary: UsageSummary; via: 'index' | 'fallback'; ms: number }> => {
    const t0 = performance.now()
    let summary: UsageSummary | null = null
    try {
      summary = await service.usageSummary({ query, labels: USAGE_LABELS })
    } catch {
      summary = null
    }
    if (summary) return { summary, via: 'index', ms: performance.now() - t0 }
    const fallback = baselineUsageSummary(ledger, query)
    return { summary: fallback.summary, via: 'fallback', ms: performance.now() - t0 }
  }

  monitor.reset()
  const firstUsage = await usageCall(primaryUsageQuery)
  const usageFirstMs = firstUsage.ms
  const usageFirstVia = firstUsage.via
  const usageFirstLoop = monitor.snapshot()
  monitor.reset()

  // 等待 worker 推送最终 usage 状态：分步同步期间其它状态推送可能携带
  // 中间 entries 数，必须等到与账本条目总数一致才是同步完成后的统计。
  const expectedUsageEntries = ledger.readAll().length
  try {
    await waitFor(
      () => {
        const usage = service.status().usage
        return usage !== undefined && usage.entries === expectedUsageEntries
      },
      15000,
      'usage 状态推送',
      20,
    )
  } catch {
    // 状态推送延迟不影响统计结果；下面直接读当前 status。
  }
  const usageStatus = service.status().usage

  const usageDurations: number[] = []
  const usageWarmVias: Array<'index' | 'fallback'> = []
  let usageSummaryLast: UsageSummary = firstUsage.summary
  for (let r = 0; r < USAGE_REPS; r += 1) {
    const call = await usageCall(primaryUsageQuery)
    usageDurations.push(call.ms)
    usageWarmVias.push(call.via)
    usageSummaryLast = call.summary
  }
  const usageSummaries: Record<string, UsageSummary> = { all: usageSummaryLast }
  const usageVariantVias: Record<string, 'index' | 'fallback'> = {}
  for (const item of USAGE_QUERIES.slice(1)) {
    const call = await usageCall(item.query)
    usageSummaries[item.id] = call.summary
    usageVariantVias[item.id] = call.via
  }
  const usageLoop = monitor.snapshot()
  monitor.reset()

  // ---- 增量更新：追加一轮 → touch → 索引完成 ----
  const sessionIds = store.listAllSessions().map((session) => session.id)
  const candidates: Array<{ id: string; size: number }> = []
  for (const id of sessionIds.slice(0, Math.max(10, Math.min(40, sessionIds.length)))) {
    try {
      const size = statSync(join(dataDir, 'sessions', id, 'events.jsonl')).size
      candidates.push({ id, size })
    } catch {
      // ignore
    }
  }
  candidates.sort((a, b) => a.size - b.size)
  const incrementalTargets = candidates.slice(0, INCREMENTAL_REPS)
  if (incrementalTargets.length === 0) throw new Error('没有可用于增量更新的会话')

  const incrementalRuns: Array<{ sessionId: string; ms: number; indexedAtBefore: number; indexedAtAfter: number }> = []
  let incrementalError: string | null = null
  let incrementalSkipped = false
  const statusBeforeIncremental = service.status()
  if (!isSettled(statusBeforeIncremental, expectedSessions)) {
    incrementalSkipped = true
    incrementalError =
      `索引服务不可用/未就绪（state=${statusBeforeIncremental.state}，reason=${statusBeforeIncremental.reasonCode ?? '-'}），跳过增量维护测量`
  } else {
    for (let i = 0; i < incrementalTargets.length; i += 1) {
      const target = incrementalTargets[i]!
      const beforeStatus = service.status()
      const indexedAtBefore = beforeStatus.lastIndexedAt ?? 0
      const at = Date.now() + i
      appendFileSync(
        join(dataDir, 'sessions', target.id, 'events.jsonl'),
        buildIncrementalTurnEvents(target.id, i + 1, at),
        'utf8',
      )
      const t0 = performance.now()
      service.touch(target.id)
      try {
        await waitFor(
          () => {
            const status = service.status()
            return (
              status.state === 'ready' &&
              status.indexedSessions === expectedSessions &&
              status.staleSessions === 0 &&
              status.pendingJobs === 0 &&
              (status.lastIndexedAt ?? 0) > indexedAtBefore
            )
          },
          30000,
          `增量更新 ${target.id}`,
          2,
        )
      } catch (error) {
        incrementalError = error instanceof Error ? error.message : String(error)
        break
      }
      const ms = performance.now() - t0
      const afterStatus = service.status()
      incrementalRuns.push({
        sessionId: target.id,
        ms: round(ms, 3),
        indexedAtBefore,
        indexedAtAfter: afterStatus.lastIndexedAt ?? 0,
      })
    }
  }
  const incrementalLoop = monitor.snapshot()
  monitor.reset()

  // 增量探针可见性 + 与原始扫描一致性。
  const probe = 'BENCH_INCREMENTAL_PROBE_1'
  const probeCallsBefore = counts.calls
  const indexProbeResult = await searchSessionsWithIndex(
    { store, log: logProxy, index: service },
    probe,
    {},
  )
  const probeUsedFallback = counts.calls > probeCallsBefore
  const scanProbeResult = searchSessions({ store, log }, probe, {})
  const incrementalConsistent = isDeepStrictEqual(indexProbeResult, scanProbeResult)

  // ---- 停止与释放 ----
  const stopStart = performance.now()
  await service.stop()
  const stopMs = performance.now() - stopStart
  const statusAfterStop = service.status()
  monitor.stop()

  const perQuery = summarizePerQuery(rawPerQuery)
  const overall = distributionOf(perQuery)
  const shortAll = distributionOf(perQuery, SHORT_QUERY_IDS)
  const shortChinese = distributionOf(perQuery, CHINESE_SHORT_QUERY_IDS)
  const noHit = distributionOf(perQuery, [NO_HIT_QUERY_ID])
  const zeroHitSet = distributionOf(perQuery, ['q26', 'q27', 'q28', 'q29'])

  const longQueryIds = BENCHMARK_QUERIES.filter(
    (item) => [...item.query.trim().toLowerCase()].length >= 3,
  ).map((item) => item.id)
  const longReadCalls = longQueryIds.reduce((sum, id) => sum + (readTurnsPerQuery[id]?.calls ?? 0), 0)
  const shortReadCalls = SHORT_QUERY_IDS.reduce((sum, id) => sum + (readTurnsPerQuery[id]?.calls ?? 0), 0)
  const fallbackLongQueries = longQueryIds.filter((id) => (readTurnsPerQuery[id]?.calls ?? 0) > 0)

  // 主进程阻塞时间用事件循环实际间隔（同步阻塞）衡量；
  // 索引查询等待 worker 的 wall time 不是主进程阻塞。
  const maxBlockingMs = Math.max(
    buildLoop.maxGapMs,
    warmupLoop.maxGapMs,
    measuredLoop.maxGapMs,
    usageFirstLoop.maxGapMs,
    usageLoop.maxGapMs,
    incrementalLoop.maxGapMs,
  )
  const maxQueryWallMs = Math.max(measuredMaxSingle, warmupMaxSingle)

  return {
    role: 'index-build',
    reps,
    queryCount: BENCHMARK_QUERIES.length,
    totalSamples: reps * BENCHMARK_QUERIES.length,
    build: {
      buildMs: round(buildMs, 2),
      loop: buildLoop,
      status: buildStatus,
      expectedSessions,
    },
    perQuery,
    distribution: {
      p50Ms: overall.p50Ms,
      p95Ms: overall.p95Ms,
      maxMs: overall.maxMs,
      shortAll,
      shortChinese,
      noHit,
      zeroHitSet,
    },
    warmup: { totalMs: round(warmupMs, 2), maxSingleMs: round(warmupMaxSingle, 2), loop: warmupLoop },
    measured: {
      totalMs: round(measuredMs, 2),
      maxSingleMs: round(measuredMaxSingle, 2),
      loop: measuredLoop,
    },
    statusAfterWarmup,
    statusAfterMeasured,
    blocking: {
      maxSingleOpMs: round(maxQueryWallMs, 2),
      maxEventLoopGapMs: round(maxBlockingMs, 2),
      maxBlockingMs: round(maxBlockingMs, 2),
      maxQueryWallMs: round(maxQueryWallMs, 2),
      buildLoop,
    },
    readTurns: {
      perQuery: readTurnsPerQuery,
      longQueryIds,
      longQueryCalls: longReadCalls,
      fallbackLongQueries,
      shortQueryIds: SHORT_QUERY_IDS,
      shortQueryCalls: shortReadCalls,
      measuredPhaseCalls: countsAfterMeasured.calls - countsBeforeMeasured.calls,
      measuredPhaseTurns: countsAfterMeasured.turns - countsBeforeMeasured.turns,
    },
    usage: {
      reps: USAGE_REPS,
      entries: ledger.readAll().length,
      indexedEntries: usageStatus?.entries ?? null,
      processedOffset: usageStatus?.processedOffset ?? null,
      firstMs: round(usageFirstMs, 3),
      firstVia: usageFirstVia,
      firstLoop: usageFirstLoop,
      warmDurations: usageDurations.map((value) => round(value, 3)),
      warmVias: usageWarmVias,
      warmIndexCalls: usageWarmVias.filter((via) => via === 'index').length,
      warmFallbackCalls: usageWarmVias.filter((via) => via === 'fallback').length,
      variantVias: usageVariantVias,
      medianMs: median(usageDurations),
      loop: usageLoop,
      summaries: usageSummaries,
    },
    incremental: {
      runs: incrementalRuns,
      skipped: incrementalSkipped,
      error: incrementalError,
      medianMs: incrementalRuns.length > 0 ? median(incrementalRuns.map((run) => run.ms)) : null,
      maxMs: incrementalRuns.length > 0 ? Math.max(...incrementalRuns.map((run) => run.ms)) : null,
      loop: incrementalLoop,
      probe,
      probeFound: indexProbeResult.hits.length > 0,
      probeIndexHits: indexProbeResult.hits.length,
      probeScanHits: scanProbeResult.hits.length,
      probeUsedFallback,
      consistentWithScan: incrementalConsistent,
    },
    stop: { stopMs: round(stopMs, 2), statusAfter: statusAfterStop },
    results,
    variantResults,
    memory: { maxRssMiB: maxRssMiB(), rssMiB: currentRssMiB() },
    runtime: runtimeInfo(),
  }
}

// ------------------------------------------------------------------ 子进程：索引冷启动

async function runIndexCold(args: ParsedArgs): Promise<Record<string, unknown>> {
  const procStart = Date.now() - process.uptime() * 1000
  const dataDir = requireArg(args, 'data')
  const homeDir = requireArg(args, 'home')
  const workerPath = requireArg(args, 'worker')
  const queryId = args.query ?? 'q11'
  const queryItem =
    BENCHMARK_QUERIES.find((item) => item.id === queryId) ??
    ({ id: queryId, query: queryId, category: '自定义', note: '' } as const)

  const runStart = performance.now()
  const { store, log } = openDataset(dataDir)
  const expectedSessions = store.listAllSessions().length
  const service = createService({ dataDir, homeDir, workerPath, store })
  const monitor = new EventLoopMonitor()
  monitor.start()

  let readyError: string | null = null
  service.start()
  try {
    await waitFor(
      () => {
        const status = service.status()
        if (status.state === 'unavailable' || status.state === 'disabled') {
          throw new Error(
            `索引服务不可用（reasonCode=${status.reasonCode ?? '-'}，lastErrorCode=${status.lastErrorCode ?? '-'}）`,
          )
        }
        return status.state === 'ready'
      },
      60000,
      '索引 worker 就绪',
      5,
    )
  } catch (error) {
    readyError = error instanceof Error ? error.message : String(error)
  }
  const workerReadyMs = performance.now() - runStart
  const workerReadySinceProcessStartMs = Date.now() - procStart
  const statusAtReady = service.status()
  if (!readyError) {
    try {
      await waitFor(
        () => {
          const status = service.status()
          if (status.state === 'unavailable' || status.state === 'disabled') {
            throw new Error(`索引服务不可用（reasonCode=${status.reasonCode ?? '-'}）`)
          }
          return isSettled(status, expectedSessions)
        },
        60000,
        '索引同步校验完成',
        5,
      )
    } catch (error) {
      readyError = error instanceof Error ? error.message : String(error)
    }
  }
  const settledMs = performance.now() - runStart
  const settledSinceProcessStartMs = Date.now() - procStart
  const statusSettled = service.status()

  const t0 = performance.now()
  const result = await searchSessionsWithIndex({ store, log, index: service }, queryItem.query, {})
  const queryMs = performance.now() - t0
  const processStartToResultMs = Date.now() - procStart
  const queryLoop = monitor.snapshot()
  const statusAfterQuery = service.status()

  const stopStart = performance.now()
  await service.stop()
  const stopMs = performance.now() - stopStart
  monitor.stop()

  return {
    role: 'index-cold',
    queryId: queryItem.id,
    query: queryItem.query,
    expectedSessions,
    readyError,
    workerReadyMs: round(workerReadyMs, 2),
    settledMs: round(settledMs, 2),
    workerReadySinceProcessStartMs,
    settledSinceProcessStartMs,
    queryMs: round(queryMs, 2),
    processStartToResultMs,
    queryLoop,
    statusAtReady,
    statusSettled,
    statusAfterQuery,
    result,
    stopMs: round(stopMs, 2),
    memory: { maxRssMiB: maxRssMiB(), rssMiB: currentRssMiB() },
    runtime: runtimeInfo(),
  }
}

// ------------------------------------------------------------------ 参数解析与运行时

interface ParsedArgs {
  repo?: string
  role?: string
  data?: string
  home?: string
  outFile?: string
  worker?: string
  query?: string
  scale?: number
  scales: number[]
  reps: number
  coldReps: number
  out?: string
  rawDir?: string
  keepTemp: boolean
  build: boolean
  runtime: 'electron' | 'node'
  buildTimeoutMs?: number
  childTimeoutMs?: number
}

function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    scales: [...DEFAULT_SCALES],
    reps: DEFAULT_REPS,
    coldReps: DEFAULT_COLD_REPS,
    keepTemp: false,
    build: false,
    runtime: 'electron',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    const next = (): string => {
      const value = argv[i + 1]
      if (value === undefined) throw new Error(`参数 ${token} 缺少值`)
      i += 1
      return value
    }
    switch (token) {
      case '--repo':
        args.repo = resolve(next())
        break
      case '--role':
        args.role = next()
        break
      case '--data':
        args.data = resolve(next())
        break
      case '--home':
        args.home = resolve(next())
        break
      case '--out-file':
        args.outFile = resolve(next())
        break
      case '--worker':
        args.worker = resolve(next())
        break
      case '--query':
        args.query = next()
        break
      case '--scale':
        args.scale = Number(next())
        break
      case '--scales':
        args.scales = next()
          .split(',')
          .map((value) => Number(value.trim()))
          .filter((value) => Number.isFinite(value) && value > 0)
        break
      case '--reps':
        args.reps = Number(next())
        break
      case '--cold-reps':
        args.coldReps = Number(next())
        break
      case '--out':
        args.out = resolve(next())
        break
      case '--raw-dir':
        args.rawDir = resolve(next())
        break
      case '--keep-temp':
        args.keepTemp = true
        break
      case '--build':
        args.build = true
        break
      case '--runtime':
        args.runtime = next() === 'node' ? 'node' : 'electron'
        break
      case '--build-timeout-ms':
        args.buildTimeoutMs = Number(next())
        break
      case '--child-timeout-ms':
        args.childTimeoutMs = Number(next())
        break
      case '--help':
      case '-h':
        printUsageAndExit()
        break
      default:
        throw new Error(`未知参数：${token}`)
    }
  }
  return args
}

function printUsageAndExit(): never {
  console.log(
    [
      '用法：bun run benchmark:search-index [选项]',
      '  --scales 50,500,2000   会话规模（默认 50,500,2000）',
      '  --reps 3               每条查询重复次数（默认 3）',
      '  --cold-reps 3          冷启动子进程重复次数（默认 3）',
      '  --out <file>           保存完整 JSON 结果',
      '  --raw-dir <dir>        保存各子进程原始结果（含完整命中）',
      '  --keep-temp            保留临时数据集目录（默认清理）',
      '  --build                运行前强制 bun run build',
      '  --runtime electron|node  基准运行运行时（默认 electron 内置 Node）',
      '  --build-timeout-ms N   首次建库等待超时（默认 600000）',
      '  --child-timeout-ms N   子进程超时（默认 1800000）',
      '  --help                 显示帮助',
    ].join('\n'),
  )
  process.exit(0)
}

function requireArg(args: ParsedArgs, key: keyof ParsedArgs): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`缺少参数 --${String(key)}`)
  }
  return value
}

function resolveRepoRoot(): string {
  const metaDir = (import.meta as unknown as { dirname?: string }).dirname
  if (metaDir) return resolve(metaDir, '..')
  return resolve(dirname(fileURLToPath(import.meta.url)), '..')
}

function resolveElectronExecutable(repoRoot: string): string {
  const pathTxt = join(repoRoot, 'node_modules', 'electron', 'path.txt')
  if (existsSync(pathTxt)) {
    const rel = readFileSync(pathTxt, 'utf8').trim()
    const full = join(repoRoot, 'node_modules', 'electron', 'dist', rel)
    if (existsSync(full)) return full
  }
  throw new Error(
    '未找到 Electron 可执行文件（node_modules/electron）。请先执行 bun install / bun run scripts/ensure-electron.ts。',
  )
}

function runBuildIfNeeded(repoRoot: string, force: boolean): void {
  const workerPath = join(repoRoot, 'apps', 'desktop', 'out', 'main', 'search-index-worker.js')
  if (!force && existsSync(workerPath)) return
  log(`构建桌面主进程（${force ? '--build' : '缺少 worker 产物'}）：bun run build`)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.NIOMA_BENCH_INTERNAL
  const result = spawnSync('bun', ['run', 'build'], {
    cwd: repoRoot,
    stdio: 'inherit',
    env,
  })
  if (result.status !== 0) {
    throw new Error(`bun run build 失败（退出码 ${result.status}）`)
  }
  if (!existsSync(workerPath)) {
    throw new Error(`构建后仍未找到 worker 入口：${workerPath}`)
  }
}

// ------------------------------------------------------------------ Bun 启动引导

function bootstrapUnderElectronNode(): void {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = resolveRepoRoot()
  const runtime = args.runtime === 'node' ? 'node' : 'electron'
  const scriptPath = join(repoRoot, 'scripts', 'benchmark-search-index.ts')
  const bundleDir = mkdtempSync(join(tmpdir(), 'nioma-bench-bundle-'))
  const bundlePath = join(bundleDir, 'benchmark-search-index.mjs')
  let exitCode = 1
  try {
    log('打包基准脚本为临时 ESM bundle（bun build）…')
    const build = spawnSync(
      'bun',
      ['build', scriptPath, '--target=node', '--format=esm', '--outfile', bundlePath],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    if (build.status !== 0) {
      throw new Error(`bun build 失败：\n${build.stderr || build.stdout}`)
    }

    const executable = runtime === 'node' ? 'node' : resolveElectronExecutable(repoRoot)
    const childArgs = [bundlePath, '--repo', repoRoot, ...process.argv.slice(2)]

    if (runtime === 'node') {
      const env = { ...process.env }
      delete env.ELECTRON_RUN_AS_NODE
      const result = spawnSync(executable, childArgs, {
        cwd: process.cwd(),
        stdio: 'inherit',
        env,
      })
      exitCode = result.status ?? 1
    } else {
      const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NIOMA_BENCH_INTERNAL: '1' }
      const result = spawnSync(executable, childArgs, {
        cwd: process.cwd(),
        stdio: 'inherit',
        env,
      })
      if (result.error) {
        throw result.error
      }
      exitCode = result.status ?? 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    exitCode = 1
  } finally {
    // 必须先清理临时 bundle 再退出；process.exit 不会执行 finally。
    rmSync(bundleDir, { recursive: true, force: true })
  }
  process.exit(exitCode)
}

// ------------------------------------------------------------------ 主进程编排

function spawnSelfChild(
  args: ParsedArgs,
  role: string,
  extra: string[],
  resultFile: string,
  timeoutMs: number,
): Record<string, unknown> {
  const bundlePath = process.argv[1]
  if (!bundlePath) throw new Error('无法定位当前脚本路径')
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', NIOMA_BENCH_INTERNAL: '1' }
  const result = spawnSync(
    process.execPath,
    [
      bundlePath,
      '--repo',
      args.repo ?? resolveRepoRoot(),
      '--role',
      role,
      '--out-file',
      resultFile,
      ...extra,
    ],
    {
      cwd: process.cwd(),
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(
      `子进程 ${role} 失败（退出码 ${result.status}，信号 ${result.signal ?? '-'}）：\n${(result.stdout ?? '').slice(-2000)}`,
    )
  }
  return JSON.parse(readFileSync(resultFile, 'utf8')) as Record<string, unknown>
}

interface ScaleResult {
  scale: number
  dataset: BenchmarkDatasetStats
  datasetGenerationMs: number
  baselineCold: Array<Record<string, unknown>>
  indexCold: Array<Record<string, unknown>>
  baselineWarm: Record<string, unknown>
  indexBuild: Record<string, unknown>
  disk: Record<string, unknown>
  consistency: Record<string, unknown>
}

async function runOrchestrator(args: ParsedArgs): Promise<void> {
  const repoRoot = args.repo ?? resolveRepoRoot()
  const workerPath = join(repoRoot, 'apps', 'desktop', 'out', 'main', 'search-index-worker.js')
  runBuildIfNeeded(repoRoot, args.build)
  if (!existsSync(workerPath)) throw new Error(`缺少 worker 入口：${workerPath}`)

  const rawDir = args.rawDir
  if (rawDir) mkdirSync(rawDir, { recursive: true })
  const childTimeoutMs = args.childTimeoutMs ?? 1_800_000

  const results: ScaleResult[] = []
  for (const scale of args.scales) {
    log(`========== 规模 ${scale} 个会话 ==========`)
    const root = mkdtempSync(join(tmpdir(), `nioma-search-bench-${scale}-`))
    const dataDir = join(root, 'data')
    const homeDir = join(root, 'home')
    const workDir = join(root, 'work')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(workDir, { recursive: true })
    try {
      log(`[${scale}] 生成合成数据集…`)
      const genStart = performance.now()
      const dataset = generateBenchmarkDataset(dataDir, scale)
      const datasetGenerationMs = round(performance.now() - genStart, 2)
      log(
        `[${scale}] 数据完成：${dataset.sessions} 会话，${dataset.totalTurns} 轮（可见 ${dataset.visibleTurns}），` +
          `分支 ${dataset.branchSessions}，回退 ${dataset.revertEvents}，恢复 ${dataset.recoveredChangeEvents}，` +
          `总 ${(dataset.totalBytes / 1048576).toFixed(2)} MiB，账本 ${dataset.ledgerEntries} 行（${(dataset.ledgerBytes / 1048576).toFixed(2)} MiB）`,
      )

      const resultFile = (name: string): string =>
        rawDir ? join(rawDir, `${scale}-${name}.json`) : join(workDir, `${scale}-${name}.json`)

      // 1) 原始扫描冷启动
      const baselineCold: Array<Record<string, unknown>> = []
      for (let r = 0; r < args.coldReps; r += 1) {
        log(`[${scale}] 原始扫描冷启动 ${r + 1}/${args.coldReps}`)
        baselineCold.push(
          spawnSelfChild(
            args,
            'baseline-cold',
            ['--data', dataDir, '--query', 'q11'],
            resultFile(`baseline-cold-${r}`),
            childTimeoutMs,
          ),
        )
      }

      // 2) 原始扫描热查询
      log(`[${scale}] 原始扫描热查询（${BENCHMARK_QUERIES.length} 查询 × ${args.reps} 次）…`)
      const baselineWarm = spawnSelfChild(
        args,
        'baseline-warm',
        ['--data', dataDir, '--reps', String(args.reps)],
        resultFile('baseline-warm'),
        childTimeoutMs,
      )

      // 3) 索引构建 + 热查询 + 用量 + 增量
      log(`[${scale}] 加密索引首次建库 + 热查询 + 用量 + 增量（真实 worker）…`)
      const indexBuild = spawnSelfChild(
        args,
        'index-build',
        [
          '--data',
          dataDir,
          '--home',
          homeDir,
          '--worker',
          workerPath,
          '--reps',
          String(args.reps),
          '--build-timeout-ms',
          String(args.buildTimeoutMs ?? 600000),
        ],
        resultFile('index-build'),
        childTimeoutMs,
      )
      const buildInfo = indexBuild.build as { buildMs?: number } | undefined
      log(`[${scale}] 首次建库完成：${((buildInfo?.buildMs ?? 0) / 1000).toFixed(2)} s`)

      // 4) 索引冷启动
      const indexCold: Array<Record<string, unknown>> = []
      for (let r = 0; r < args.coldReps; r += 1) {
        log(`[${scale}] 加密索引冷启动 ${r + 1}/${args.coldReps}`)
        indexCold.push(
          spawnSelfChild(
            args,
            'index-cold',
            ['--data', dataDir, '--home', homeDir, '--worker', workerPath, '--query', 'q11'],
            resultFile(`index-cold-${r}`),
            childTimeoutMs,
          ),
        )
      }

      // 5) 磁盘占用（在索引子进程都退出后测量）
      const indexDir = join(homeDir, 'index')
      const indexSize = directorySize(indexDir)
      const keyFile = join(homeDir, 'secret-keys.json')
      const keyFileBytes = existsSync(keyFile) ? statSync(keyFile).size : 0
      const dataSize = directorySize(dataDir)
      let indexFilesList: Array<{ name: string; bytes: number }> = []
      if (existsSync(indexDir)) {
        try {
          indexFilesList = readdirSync(indexDir)
            .sort()
            .map((name) => ({ name, bytes: statSync(join(indexDir, name)).size }))
        } catch {
          indexFilesList = []
        }
      }
      const disk = {
        dataBytes: dataset.totalBytes,
        dataDirBytes: dataSize.bytes,
        dataFiles: dataSize.files,
        indexBytes: indexSize.bytes,
        indexFiles: indexSize.files,
        indexFilesList,
        keyFileBytes,
        extraRatio: dataset.totalBytes > 0 ? round(indexSize.bytes / dataset.totalBytes, 4) : null,
      }

      // 6) 一致性比对
      const bw = baselineWarm as unknown as {
        results: Record<string, SessionSearchResult>
        variantResults: Record<string, SessionSearchResult>
        usage: { summaries: Record<string, UsageSummary>; entries: number }
      }
      const ib = indexBuild as unknown as {
        results: Record<string, SessionSearchResult>
        variantResults: Record<string, SessionSearchResult>
        usage: { summaries: Record<string, UsageSummary>; entries: number }
        incremental: { consistentWithScan: boolean; probeFound: boolean }
      }
      const queryMismatches: string[] = []
      for (const item of BENCHMARK_QUERIES) {
        if (!isDeepStrictEqual(bw.results[item.id], ib.results[item.id])) {
          queryMismatches.push(item.id)
        }
      }
      const variantMismatches: string[] = []
      for (const variant of SEARCH_VARIANTS) {
        if (!isDeepStrictEqual(bw.variantResults[variant.id], ib.variantResults[variant.id])) {
          variantMismatches.push(variant.id)
        }
      }
      const usageMismatches: string[] = []
      for (const item of USAGE_QUERIES) {
        if (!isDeepStrictEqual(bw.usage.summaries[item.id], ib.usage.summaries[item.id])) {
          usageMismatches.push(item.id)
        }
      }
      let coldMismatchCount = 0
      for (let r = 0; r < baselineCold.length; r += 1) {
        const a = (baselineCold[r] as { result?: unknown } | undefined)?.result
        const b = (indexCold[r] as { result?: unknown } | undefined)?.result
        if (!isDeepStrictEqual(a, b)) coldMismatchCount += 1
      }
      const consistency = {
        search: {
          total: BENCHMARK_QUERIES.length,
          matched: BENCHMARK_QUERIES.length - queryMismatches.length,
          mismatches: queryMismatches,
        },
        variants: {
          total: SEARCH_VARIANTS.length,
          matched: SEARCH_VARIANTS.length - variantMismatches.length,
          mismatches: variantMismatches,
        },
        usage: {
          total: USAGE_QUERIES.length,
          matched: USAGE_QUERIES.length - usageMismatches.length,
          mismatches: usageMismatches,
        },
        coldQuery: { total: args.coldReps, mismatches: coldMismatchCount },
        incremental: ib.incremental,
        fallbackLongQueries: (indexBuild as any).readTurns?.fallbackLongQueries ?? [],
        allConsistent:
          queryMismatches.length === 0 &&
          variantMismatches.length === 0 &&
          usageMismatches.length === 0 &&
          coldMismatchCount === 0 &&
          ib.incremental.consistentWithScan,
      }

      results.push({
        scale,
        dataset,
        datasetGenerationMs,
        baselineCold,
        indexCold,
        baselineWarm,
        indexBuild,
        disk,
        consistency,
      })
      log(`[${scale}] 完成（一致性：${consistency.allConsistent ? '通过' : '存在差异'}）`)
    } finally {
      if (!args.keepTemp) {
        rmSync(root, { recursive: true, force: true })
      } else {
        log(`[${scale}] 保留临时目录：${root}`)
      }
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    hardware: {
      platform: platform(),
      release: release(),
      arch: arch(),
      cpuModel: cpus()[0]?.model ?? 'unknown',
      cpuCount: cpus().length,
      totalMemMiB: round(totalmem() / (1024 * 1024), 1),
    },
    runtime: runtimeInfo(),
    options: {
      scales: args.scales,
      reps: args.reps,
      coldReps: args.coldReps,
      usageReps: USAGE_REPS,
      incrementalReps: INCREMENTAL_REPS,
      queryCount: BENCHMARK_QUERIES.length,
      variantCount: SEARCH_VARIANTS.length,
      usageQueryCount: USAGE_QUERIES.length,
      shortQueryIds: SHORT_QUERY_IDS,
      chineseShortQueryIds: CHINESE_SHORT_QUERY_IDS,
      noHitQueryId: NO_HIT_QUERY_ID,
      workerPath,
      runtimeMode: args.runtime,
    },
    methodNotes: [
      '原始扫描：searchSessions 同步执行于主线程；用量为 UsageLedger.readAll() + aggregateUsage()。',
      '加密索引：SearchIndexService + node:worker_threads 真实 worker（构建产物 out/main/search-index-worker.js），查询经 searchSessionsWithIndex 集成路径；<3 码点短查询按实现回退主线程原始扫描。',
      '加密索引密钥包装使用内存假 safeStorage 适配器（仅基准；真实 safeStorage 在打包验收验证）。',
      '所有数据为合成数据；未清空系统页缓存，冷启动=新进程启动到首条结果。',
      '搜索 P50/P95 为 34 条查询各自中位数（reps 次）的分布；用量为 range=all 热查询中位数。',
      '首次建库与热查询、冷启动在不同子进程分别测量；峰值内存为子进程 maxRSS（KiB 换算 MiB，含 worker 线程）。',
    ],
    scales: results,
  }

  const markdown = renderMarkdown(report)
  process.stdout.write(markdown + '\n')
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true })
    writeFileSync(args.out, JSON.stringify(report, null, 2), 'utf8')
    log(`JSON 结果已写入：${args.out}`)
  }
}

// ------------------------------------------------------------------ Markdown 渲染

function fmtMsShort(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 1000) return `${(value / 1000).toFixed(2)} s`
  return `${value.toFixed(digits)} ms`
}

function fmtMiB(bytes: number): string {
  return `${(bytes / 1048576).toFixed(2)} MiB`
}

function medianField(runs: Array<Record<string, unknown>>, key: string): number | null {
  const values = runs
    .map((run) => run[key])
    .filter((value): value is number => typeof value === 'number')
  return median(values)
}

function renderMarkdown(report: {
  generatedAt: string
  hardware: Record<string, unknown>
  runtime: Record<string, string>
  options: Record<string, unknown>
  methodNotes: string[]
  scales: ScaleResult[]
}): string {
  const lines: string[] = []
  const hw = report.hardware
  lines.push('# Nioma 搜索索引性能基准（原始 JSONL 扫描 vs 加密 SQLite 索引）')
  lines.push('')
  lines.push(`生成时间：${report.generatedAt}`)
  lines.push('')
  lines.push('## 测试环境与口径')
  lines.push('')
  lines.push('| 项 | 值 |')
  lines.push('| --- | --- |')
  lines.push(
    `| 硬件 | ${String(hw.cpuModel)}（${String(hw.arch)}，${String(hw.cpuCount)} 核，${String(hw.totalMemMiB)} MiB 内存） |`,
  )
  lines.push(`| 系统 | ${String(hw.platform)} ${String(hw.release)} |`)
  lines.push(
    `| 运行时 | Electron ${report.runtime.electron} / Node ${report.runtime.node}（V8 ${report.runtime.v8}） |`,
  )
  lines.push(
    `| 规模 | ${(report.options.scales as number[]).join(' / ')} 个会话；每条查询重复 ${String(report.options.reps)} 次；冷启动子进程 ${String(report.options.coldReps)} 次 |`,
  )
  lines.push(
    `| 查询集 | ${String(report.options.queryCount)} 条固定查询（另 ${String(report.options.variantCount)} 组 options 变体 + ${String(report.options.usageQueryCount)} 组用量查询） |`,
  )
  lines.push('| 数据集 | 全部为合成数据；每个规模独立 mkdtemp 临时目录，默认结束后删除 |')
  lines.push('')
  lines.push('口径说明：')
  for (const note of report.methodNotes) lines.push(`- ${note}`)
  lines.push('')

  for (const scale of report.scales) {
    const bw = scale.baselineWarm as any
    const ib = scale.indexBuild as any
    const baselineCold = scale.baselineCold as any[]
    const indexCold = scale.indexCold as any[]
    const coldBaselineMedian = medianField(baselineCold, 'processStartToResultMs')
    const coldBaselineQueryMedian = medianField(baselineCold, 'queryMs')
    const coldIndexOk = indexCold.filter((item: any) => !item.readyError)
    const coldIndexReadyMedian = medianField(coldIndexOk, 'workerReadyMs')
    const coldIndexSettledMedian = medianField(coldIndexOk, 'settledMs')
    const coldIndexQueryMedian = medianField(coldIndexOk, 'queryMs')
    const coldIndexTotalMedian = medianField(indexCold, 'processStartToResultMs')
    const ds = scale.dataset
    const disk = scale.disk as any
    const consistency = scale.consistency as any

    lines.push(`## 规模：${scale.scale} 个会话`)
    lines.push('')
    lines.push('### 数据规模')
    lines.push('')
    lines.push('| 项 | 值 |')
    lines.push('| --- | ---: |')
    lines.push(
      `| 会话（短/普通/长） | ${ds.sessions}（${ds.shortSessions}/${ds.normalSessions}/${ds.heavySessions}） |`,
    )
    lines.push(`| 总轮次 / 当前分支可见轮次 | ${ds.totalTurns} / ${ds.visibleTurns} |`)
    lines.push(`| 多分支会话 / 隐藏轮次 | ${ds.branchSessions} / ${ds.hiddenTurns} |`)
    lines.push(
      `| 回退事件（turn/revert） / 恢复事件（turn/recovered-change） | ${ds.revertEvents} / ${ds.recoveredChangeEvents} |`,
    )
    lines.push(`| thinking 侧车文件 | ${ds.thinkingFiles} |`)
    lines.push(`| events.jsonl 字节 | ${ds.eventsBytes}（${fmtMiB(ds.eventsBytes)}） |`)
    lines.push(`| usage-ledger.jsonl | ${ds.ledgerEntries} 行，${fmtMiB(ds.ledgerBytes)} |`)
    lines.push(`| 数据总字节（含 projects.json） | ${ds.totalBytes}（${fmtMiB(ds.totalBytes)}） |`)
    lines.push(`| 数据生成耗时 | ${fmtMsShort(scale.datasetGenerationMs)} |`)
    lines.push('')
    lines.push('### 性能对照')
    lines.push('')
    lines.push('| 指标 | 原始 JSONL 扫描 | 加密 SQLite 索引 |')
    lines.push('| --- | ---: | ---: |')
    lines.push(`| 首次建库耗时 | —（无建库） | ${fmtMsShort(ib.build.buildMs)} |`)
    lines.push(
      `| 冷启动耗时（新进程启动→首条查询结果，q11） | ${fmtMsShort(coldBaselineMedian)} | ${fmtMsShort(coldIndexTotalMedian)} |`,
    )
    lines.push(
      `| 冷启动就绪（worker init+open / 同步校验完成） | — | ${fmtMsShort(coldIndexReadyMedian)} / ${fmtMsShort(coldIndexSettledMedian)} |`,
    )
    lines.push(
      `| 冷启动首条查询本身（q11） | ${fmtMsShort(coldBaselineQueryMedian)} | ${fmtMsShort(coldIndexQueryMedian)} |`,
    )
    lines.push(
      `| 增量更新耗时（单会话追加一轮，touch→索引完成，中位数） | —（无索引维护） | ${ib.incremental.skipped ? '—（服务不可用，跳过）' : fmtMsShort(ib.incremental.medianMs)} |`,
    )
    lines.push(
      `| 搜索 P50（${bw.queryCount} 条查询中位数） | ${fmtMsShort(bw.distribution.p50Ms)} | ${fmtMsShort(ib.distribution.p50Ms)} |`,
    )
    lines.push(`| 搜索 P95 | ${fmtMsShort(bw.distribution.p95Ms)} | ${fmtMsShort(ib.distribution.p95Ms)} |`)
    lines.push(
      `| 无命中查询耗时（${NO_HIT_QUERY_ID} 不存在探针） | ${fmtMsShort(bw.distribution.noHit.p50Ms)} | ${fmtMsShort(ib.distribution.noHit.p50Ms)} |`,
    )
    lines.push(
      `| 中文短关键词查询耗时（${CHINESE_SHORT_QUERY_IDS.join('/')}，<3 码点回退） | ${fmtMsShort(bw.distribution.shortChinese.p50Ms)} | ${fmtMsShort(ib.distribution.shortChinese.p50Ms)} |`,
    )
    lines.push(
      `| 用量统计耗时（range=all，热查询中位数） | ${fmtMsShort(bw.usage.medianMs)} | ${fmtMsShort(ib.usage.medianMs)}${ib.usage.warmFallbackCalls > 0 ? `（回退原始聚合 ${ib.usage.warmFallbackCalls}/${ib.usage.warmIndexCalls + ib.usage.warmFallbackCalls} 次）` : ''} |`,
    )
    lines.push(
      `| 用量首次同步耗时（含账本读取/解析） | —（每次 readAll） | ${fmtMsShort(ib.usage.firstMs)}（via=${ib.usage.firstVia ?? '—'}） |`,
    )
    lines.push(
      `| 主进程最大阻塞时间 | ${fmtMsShort(bw.blocking.maxBlockingMs)} | ${fmtMsShort(ib.blocking.maxBlockingMs)} |`,
    )
    lines.push(
      `| 首次建库期间主进程事件循环最大延迟 | — | ${fmtMsShort(ib.build.loop.maxLagMs)}（>50ms 停顿 ${ib.build.loop.stallsOver50Ms} 次） |`,
    )
    lines.push(`| 峰值内存占用（maxRSS） | ${bw.memory.maxRssMiB} MiB | ${ib.memory.maxRssMiB} MiB |`)
    lines.push(
      `| 磁盘额外占用（index 目录） | 0 B | ${fmtMiB(disk.indexBytes)}（原数据 ${fmtMiB(disk.dataBytes)}，${(disk.extraRatio ?? 0).toFixed(2)}×） |`,
    )
    lines.push(
      `| 长查询命中后的原始文件读取（main readTurns 调用） | 每次查询扫描全部会话 | ${ib.readTurns.longQueryCalls} 次（${ib.readTurns.longQueryIds.length} 条长查询；回退长查询 ${ib.readTurns.fallbackLongQueries?.length ?? 0} 条${ib.readTurns.fallbackLongQueries?.length ? `：${ib.readTurns.fallbackLongQueries.join('/')}` : ''}）；短查询回退 ${ib.readTurns.shortQueryCalls} 次 |`,
    )
    lines.push('')
    lines.push('补充明细：')
    lines.push(
      `- 搜索查询样本：${bw.totalSamples} 次（原始）/ ${ib.totalSamples} 次（索引）；P50/P95 为 34 条查询各自中位数（${report.options.reps} 次重复）的分布；最大值 原始 ${fmtMsShort(bw.distribution.maxMs)} / 索引 ${fmtMsShort(ib.distribution.maxMs)}。`,
    )
    lines.push(
      `- 全部 <3 码点短查询（含 q20 AI）中位数：原始 ${fmtMsShort(bw.distribution.shortAll.p50Ms)} / 索引 ${fmtMsShort(ib.distribution.shortAll.p50Ms)}；零命中查询集合（q26–q29）P50：原始 ${fmtMsShort(bw.distribution.zeroHitSet.p50Ms)} / 索引 ${fmtMsShort(ib.distribution.zeroHitSet.p50Ms)}。`,
    )
    lines.push(
      `- 用量统计：账本 ${ib.usage.entries} 行（索引内 ${ib.usage.indexedEntries ?? '—'} 行）；原始 readAll 中位数 ${fmtMsShort(bw.usage.readAllMedianMs)}（合计中位数 ${fmtMsShort(bw.usage.medianMs)}）；索引热查询 ${fmtMsShort(ib.usage.medianMs)}（首次 via=${ib.usage.firstVia ?? '—'}，热查询走索引 ${ib.usage.warmIndexCalls ?? 0} 次 / 回退 ${ib.usage.warmFallbackCalls ?? 0} 次）。`,
    )
    lines.push(
      `- 主进程阻塞：原始最大单次同步操作 ${fmtMsShort(bw.blocking.maxSingleOpMs)}（事件循环最大间隔 ${fmtMsShort(bw.blocking.maxEventLoopGapMs)}）；索引热查询/用量期间最大事件循环间隔 ${fmtMsShort(ib.blocking.maxEventLoopGapMs)}（查询 wall time 最大 ${fmtMsShort(ib.blocking.maxQueryWallMs)}），建库期间最大事件循环间隔 ${fmtMsShort(ib.build.loop.maxGapMs)}（最大延迟 ${fmtMsShort(ib.build.loop.maxLagMs)}，>50ms 停顿 ${ib.build.loop.stallsOver50Ms} 次，心跳 ${ib.build.loop.beats} 次）。`,
    )
    lines.push(
      `- 索引服务状态：预热后 ${ib.statusAfterWarmup?.state ?? '—'}（reason=${ib.statusAfterWarmup?.reasonCode ?? '-'}，lastError=${ib.statusAfterWarmup?.lastErrorCode ?? '-'}）；测量后 ${ib.statusAfterMeasured?.state ?? '—'}（reason=${ib.statusAfterMeasured?.reasonCode ?? '-'}，lastError=${ib.statusAfterMeasured?.lastErrorCode ?? '-'}）。`,
    )
    lines.push(
      `- 索引建库：${ib.build.status.indexedSessions}/${ib.build.expectedSessions} 会话已索引；stale=${ib.build.status.staleSessions}，pending=${ib.build.status.pendingJobs}；停止耗时 ${fmtMsShort(ib.stop.stopMs)}；停止后状态 ${ib.stop.statusAfter.state}。`,
    )
    if (coldIndexOk.length < indexCold.length || coldIndexOk.some((item: any) => item.statusAfterQuery?.state !== 'ready')) {
      lines.push(
        `- 冷启动异常：${indexCold.map((item: any, idx: number) => `#${idx + 1}${item.readyError ? ` readyError=${item.readyError}` : ''} statusAfterQuery=${item.statusAfterQuery?.state ?? '—'}/${item.statusAfterQuery?.reasonCode ?? '-'}`).join('；')}`,
      )
    }
    lines.push(
      `- 增量更新：${ib.incremental.skipped ? `跳过（${ib.incremental.error}）` : ib.incremental.runs.length > 0 ? `${ib.incremental.runs.map((run: any) => `${run.ms.toFixed(1)} ms`).join(' / ')}（${INCREMENTAL_REPS} 个会话各追加一轮）` : `未完成（${ib.incremental.error ?? '无样本'}）`}；探针可见=${ib.incremental.probeFound}（index ${ib.incremental.probeIndexHits} / scan ${ib.incremental.probeScanHits}，回退=${ib.incremental.probeUsedFallback ?? '—'}），与原始扫描一致=${ib.incremental.consistentWithScan}。`,
    )
    lines.push(
      `- 原始文件读取：预热轮中，${ib.readTurns.longQueryIds.length} 条长查询的 main readTurns 调用合计 ${ib.readTurns.longQueryCalls} 次（回退长查询 ${ib.readTurns.fallbackLongQueries?.length ?? 0} 条${ib.readTurns.fallbackLongQueries?.length ? `：${ib.readTurns.fallbackLongQueries.join('/')}` : ''}）；${ib.readTurns.shortQueryIds.join('/')} 短查询回退合计 ${ib.readTurns.shortQueryCalls} 次；测量阶段合计 ${ib.readTurns.measuredPhaseCalls} 次（均为短查询回退）。`,
    )
    lines.push(
      `- 磁盘：index 目录文件 ${disk.indexFilesList.map((file: any) => `${file.name}=${file.bytes}`).join(', ')}；key 注册表 ${disk.keyFileBytes} B；数据目录 ${fmtMiB(disk.dataDirBytes)}。`,
    )
    lines.push('')
    lines.push('### 一致性')
    lines.push('')
    lines.push('| 比对项 | 结果 |')
    lines.push('| --- | --- |')
    lines.push(
      `| 搜索 ${consistency.search.total} 条查询（整对象深等） | ${consistency.search.matched}/${consistency.search.total}${consistency.search.mismatches.length ? `（不一致：${consistency.search.mismatches.join(', ')}）` : ''} |`,
    )
    lines.push(
      `| 搜索 options 变体 ${consistency.variants.total} 组 | ${consistency.variants.matched}/${consistency.variants.total}${consistency.variants.mismatches.length ? `（不一致：${consistency.variants.mismatches.join(', ')}）` : ''} |`,
    )
    lines.push(
      `| 用量统计 ${consistency.usage.total} 组（UsageSummary 深等，generatedAt 固定） | ${consistency.usage.matched}/${consistency.usage.total}${consistency.usage.mismatches.length ? `（不一致：${consistency.usage.mismatches.join(', ')}）` : ''} |`,
    )
    lines.push(
      `| 冷启动首条查询（q11，${consistency.coldQuery.total} 次） | 不一致 ${consistency.coldQuery.mismatches} 次 |`,
    )
    lines.push(
      `| 增量追加探针与原始扫描一致 | ${consistency.incremental.consistentWithScan ? '是' : '否'}（回退=${consistency.incremental.probeUsedFallback ?? '—'}） |`,
    )
    lines.push(`| 总体 | ${consistency.allConsistent ? '全部一致' : '存在差异'} |`)
    lines.push('')
    lines.push('### 关键查询明细（中位数）')
    lines.push('')
    lines.push('| 查询 | 类别 | 原始扫描 | 加密索引 | 命中数 | 索引/回退 | 说明 |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- |')
    const pickIds = ['q01', 'q02', 'q03', 'q04', 'q05', 'q11', 'q13', 'q20', 'q26', 'q29', 'q34']
    for (const id of pickIds) {
      const b = bw.perQuery.find((item: any) => item.id === id)
      const x = ib.perQuery.find((item: any) => item.id === id)
      if (!b || !x) continue
      const mode = `${x.indexReps ?? '—'}/${x.fallbackReps ?? '—'}`
      lines.push(
        `| ${b.id}「${b.query}」 | ${b.category} | ${fmtMsShort(b.medianMs)} | ${fmtMsShort(x.medianMs)} | ${x.hits} | ${mode} | ${b.note} |`,
      )
    }
    lines.push('')
  }

  lines.push('## 结论与说明')
  lines.push('')
  lines.push(
    '- 所有性能数字均为本次在本机实际测量的合成数据结果；完整逐查询样本与原始子进程结果见 `--out` / `--raw-dir` 产物。',
  )
  lines.push(
    '- 若某规模下索引相对原始扫描存在负收益（例如小规模建库/增量维护成本高于查询收益、常见词 FTS 慢于早停扫描），优先参考「关键查询明细」与各查询 P50/P95，而不是只看总体中位数。',
  )
  lines.push(
    '- 索引命中后的原始文件读取以 main 进程 `SessionLog.readTurns` 调用计数验证：长查询（≥3 码点）应全部为 0；<3 码点短查询由实现回退原始扫描，计数为实际回退读取次数。',
  )
  lines.push('')
  return lines.join('\n')
}

// ------------------------------------------------------------------ 入口分发

async function runElectronMain(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.role) {
    let result: Record<string, unknown>
    switch (args.role) {
      case 'baseline-cold':
        result = await runBaselineCold(args)
        break
      case 'baseline-warm':
        result = await runBaselineWarm(args)
        break
      case 'index-build':
        result = await runIndexBuild(args)
        break
      case 'index-cold':
        result = await runIndexCold(args)
        break
      default:
        throw new Error(`未知 role：${args.role}`)
    }
    if (args.outFile) {
      mkdirSync(dirname(args.outFile), { recursive: true })
      writeFileSync(args.outFile, JSON.stringify(result, null, 2), 'utf8')
    }
    process.exit(0)
  }
  await runOrchestrator(args)
  process.exit(0)
}

if (process.versions.electron) {
  await runElectronMain()
} else {
  bootstrapUnderElectronNode()
}
