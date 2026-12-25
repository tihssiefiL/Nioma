/**
 * 第四轮 P1：大账本同步与真实非空会话索引的并发搜索验收。
 *
 * 复用 benchmark-search-index 的合成数据生成（500 / 2000 个真实结构会话，
 * 含中文/英文/代码/工具输出/多轮/分支回退/唯一探针/高频词/不存在词），
 * 再把用量账本补到 129 MiB 以上，使用真实 Worker 线程 + 真实加密索引验证：
 * - 先完整建立会话索引（非空、可搜索）；
 * - 启动大账本同步，同时在同步尚未完成期间连续发送真实搜索请求（不使用固定
 *   延时伪造并发：记录请求开始时用量 Promise 仍未完成，并统计时间重叠）；
 * - 搜索结果与原始 JSONL 扫描（searchSessions）逐字段一致；唯一探针命中、
 *   高频词、代码片段、不存在词、中文短词按设计回退均被覆盖；
 * - 隐藏分支探针 0 命中；统计非预期回退、超时、Worker 退出/重启；
 * - 首次用量聚合与原始账本深等；追加一条后第二次用量查询复用增量同步。
 *
 * 全部使用隔离 mkdtemp 目录与合成数据，结束清理；不读取真实用户数据/API Key。
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { SessionSearchResult, UsageQuery, UsageSummary } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../apps/desktop/src/main/storage/credential-store'
import { SearchIndexService } from '../apps/desktop/src/main/services/search-index-service'
import type { UsageLabels } from '../apps/desktop/src/main/services/search-index/messages'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { searchSessions, searchSessionsWithIndex } from '../apps/desktop/src/main/services/session-search'
import type { SessionSearchOptions } from '../apps/desktop/src/main/services/session-search'
import { aggregateUsage } from '../apps/desktop/src/main/services/usage-aggregate'
import { UsageLedger, parseUsageLedgerLine } from '../apps/desktop/src/main/services/usage-ledger'
import {
  BENCHMARK_CHANNELS,
  BENCHMARK_PROJECTS,
  BENCHMARK_QUERIES,
  USAGE_NOW,
  generateBenchmarkDataset,
} from './lib/benchmark-search-index-data'

const TARGET_LEDGER_BYTES = 129 * 1024 * 1024
const DEFAULT_SCALES = [500, 2000]
const MAX_DURING_SYNC_SEARCHES = 180

function createProtection(): SafeStorageAdapter {
  const systemKey = randomBytes(32)
  const wrap = (plain: string): Buffer => {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', systemKey, iv)
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }
  const unwrap = (blob: Buffer): string => {
    const decipher = createDecipheriv('aes-256-gcm', systemKey, blob.subarray(0, 12))
    decipher.setAuthTag(blob.subarray(12, 28))
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')
  }
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => wrap(plain),
    decryptString: (blob) => unwrap(blob),
    getSelectedStorageBackend: () => 'gnome_libsecret',
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  throw new Error(`timeout waiting for ${label}`)
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

function metrics(msList: readonly number[]): { count: number; p50Ms: number; p95Ms: number; maxMs: number } {
  const sorted = [...msList].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50Ms: Math.round(percentile(sorted, 50) * 100) / 100,
    p95Ms: Math.round(percentile(sorted, 95) * 100) / 100,
    maxMs: Math.round((sorted.at(-1) ?? 0) * 100) / 100,
  }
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

function bulkUsageLine(scale: number, index: number): string {
  const project = BENCHMARK_PROJECTS[index % BENCHMARK_PROJECTS.length]!
  const channel = BENCHMARK_CHANNELS[index % BENCHMARK_CHANNELS.length]!
  return JSON.stringify({
    version: 1,
    turnId: `round4-bulk-${scale}-${index}`,
    sessionId: `bulk-session-${index % 61}`,
    projectId: project.id,
    mode: index % 2 === 0 ? 'agent' : 'chat',
    source: index % 5 === 0 ? 'schedule' : 'user',
    channelId: channel.id,
    provider: `prov-${index % 3}-${'p'.repeat(420)}`,
    modelId: `bulk-model-${index % 6}`,
    status: index % 23 === 0 ? 'failed' : 'done',
    at: USAGE_NOW - (index % 200_000) * 60_000,
    timings: [
      { firstTokenMs: 60 + (index % 500), durationMs: 900 + (index % 2000), output: 10 + (index % 90) },
      { firstTokenMs: 40 + (index % 400), durationMs: 700 + (index % 1500), output: 5 + (index % 50) },
    ],
    durationMs: 5000 + (index % 2000),
    input: 50 + (index % 700),
    output: 10 + (index % 150),
    cacheRead: index % 17,
    cacheWrite: index % 5,
    toolCalls: 1 + (index % 6),
    changedFiles: index % 4,
    ...(index % 40 === 0 ? { estimated: true } : {}),
  })
}

/** 向 benchmark 生成的账本追加合成行，使账本总量达到 129 MiB 以上；返回新增行/字节。 */
function appendBulkUsage(
  ledgerPath: string,
  baseBytes: number,
  scale: number,
  startIndex: number,
): { addedBytes: number; addedLines: number; nextIndex: number } {
  const fd = openSync(ledgerPath, 'a')
  let addedBytes = 0
  let addedLines = 0
  let index = startIndex
  let batch = ''
  let batchBytes = 0
  const first = bulkUsageLine(scale, index)
  assert(parseUsageLedgerLine(first) !== null, '合成的追加用量账本行必须可被产品解析')
  try {
    while (baseBytes + addedBytes < TARGET_LEDGER_BYTES) {
      const line = `${bulkUsageLine(scale, index)}\n`
      const lineBytes = Buffer.byteLength(line)
      batch += line
      batchBytes += lineBytes
      addedBytes += lineBytes
      addedLines += 1
      index += 1
      if (batchBytes >= 1024 * 1024) {
        writeSync(fd, batch)
        batch = ''
        batchBytes = 0
      }
    }
    if (batch) writeSync(fd, batch)
  } finally {
    closeSync(fd)
  }
  return { addedBytes, addedLines, nextIndex: index }
}

interface SearchCase {
  id: string
  kind: string
  query: string
  options: SessionSearchOptions
  expectHits: 'some' | 'none' | 'any'
  expectFallback: boolean
  baseline: SessionSearchResult
  baselineInfo: {
    hits: number
    uniqueSessions: number
    uniqueTurns: number
    truncated: boolean
  }
}

function buildLabels(): { labels: UsageLabels; labelFor: (kind: string, key: string) => string | undefined } {
  const channelNames = new Map<string, string>(
    BENCHMARK_CHANNELS.map((channel) => [channel.id, channel.label]),
  )
  const projectNames = new Map<string, string>(
    BENCHMARK_PROJECTS.map((project) => [project.id, project.name]),
  )
  return {
    labels: {
      channels: BENCHMARK_CHANNELS.map((channel) => ({ id: channel.id, label: channel.label })),
      projects: BENCHMARK_PROJECTS.map((project) => ({ id: project.id, name: project.name })),
    },
    labelFor: (kind, key) => {
      if (kind === 'channel') return channelNames.get(key)
      if (kind === 'project') return projectNames.get(key)
      return undefined
    },
  }
}

function findQuery(id: string): { query: string; category: string } {
  const item = BENCHMARK_QUERIES.find((entry) => entry.id === id)
  assert(item !== undefined, `缺少 benchmark 查询 ${id}`)
  return item
}

async function runScale(scale: number, rootDir: string): Promise<Record<string, unknown>> {
  const scaleDir = join(rootDir, `scale-${scale}`)
  mkdirSync(scaleDir, { recursive: true })
  const dataDir = join(scaleDir, 'data')
  mkdirSync(dataDir, { recursive: true })
  const stateDir = join(scaleDir, 'state')
  mkdirSync(stateDir, { recursive: true })
  const workerPath = resolve('apps/desktop/out/main/search-index-worker.js')
  assert(existsSync(workerPath), `缺少 ${workerPath}，请先执行 bun run build`)

  const dataset = generateBenchmarkDataset(dataDir, scale)
  const ledgerPath = join(dataDir, 'usage-ledger.jsonl')
  const bulk = appendBulkUsage(ledgerPath, dataset.ledgerBytes, scale, 0)
  const expectedLedgerBytes = dataset.ledgerBytes + bulk.addedBytes
  const expectedLedgerLines = dataset.ledgerEntries + bulk.addedLines
  assert(expectedLedgerBytes > TARGET_LEDGER_BYTES, '账本大小必须超过 129 MiB')

  const store = new ProjectSessionStore(join(dataDir, 'projects.json'))
  const log = new SessionLog(join(dataDir, 'sessions'))
  const ledger = new UsageLedger({
    ledgerPath,
    metaPath: join(dataDir, 'usage-ledger.meta.json'),
  })
  const expectedSessions = store.listAllSessions().length
  assert(expectedSessions === scale, `会话数量应为 ${scale}，实际 ${expectedSessions}`)
  assert(dataset.hiddenTurns > 0, '合成会话应包含回退后的隐藏轮次')

  const caseDefs: Array<{
    id: string
    kind: string
    options: SessionSearchOptions
    expectHits: 'some' | 'none' | 'any'
    expectFallback: boolean
  }> = [
    { id: 'q31', kind: 'unique-keyword', options: { limit: 500, perSessionLimit: 10 }, expectHits: 'some', expectFallback: false },
    { id: 'q04', kind: 'high-frequency-chinese', options: {}, expectHits: 'some', expectFallback: false },
    { id: 'q16', kind: 'code-fragment', options: {}, expectHits: 'some', expectFallback: false },
    { id: 'q26', kind: 'hidden-branch-probe', options: { limit: 500, perSessionLimit: 10 }, expectHits: 'none', expectFallback: false },
    { id: 'q29', kind: 'absent-keyword', options: { limit: 500, perSessionLimit: 10 }, expectHits: 'none', expectFallback: false },
    { id: 'q01', kind: 'short-chinese-fallback', options: {}, expectHits: 'any', expectFallback: true },
  ]

  const baselineStart = performance.now()
  const cases: SearchCase[] = caseDefs.map((def) => {
    const benchmarkQuery = findQuery(def.id)
    const baseline = searchSessions({ store, log }, benchmarkQuery.query, def.options)
    if (def.expectHits === 'some') {
      assert(baseline.hits.length > 0, `${def.id} 原始扫描应命中会话/轮次`)
    }
    if (def.expectHits === 'none') {
      assert(baseline.hits.length === 0, `${def.id} 原始扫描应无命中`)
    }
    return {
      ...def,
      query: benchmarkQuery.query,
      baseline,
      baselineInfo: {
        hits: baseline.hits.length,
        uniqueSessions: new Set(baseline.hits.map((hit) => hit.sessionId)).size,
        uniqueTurns: new Set(baseline.hits.map((hit) => `${hit.sessionId}:${hit.turnId}`)).size,
        truncated: baseline.truncated,
      },
    }
  })
  const baselineMs = performance.now() - baselineStart

  const { labels, labelFor } = buildLabels()
  const usageQuery: UsageQuery = { range: 'all', now: USAGE_NOW }
  const protection = createProtection()
  const service = new SearchIndexService({
    protection,
    keyDir: stateDir,
    dbPath: join(stateDir, 'index', 'index.db'),
    sessionsDir: join(dataDir, 'sessions'),
    ledgerPath,
    sessionIds: () => store.listAllSessions().map((session) => session.id),
    workerPath,
    debounceMs: 0,
  })

  const { logProxy, counts } = createCountingLog(log)
  const statusEvents: Array<{
    state: string
    reasonCode?: string
    lastErrorCode?: string
    indexedSessions: number
    staleSessions: number
  }> = []
  let phaseActive = false
  service.onStatus((status) => {
    if (!phaseActive) return
    statusEvents.push({
      state: status.state,
      ...(status.reasonCode !== undefined ? { reasonCode: status.reasonCode } : {}),
      ...(status.lastErrorCode !== undefined ? { lastErrorCode: status.lastErrorCode } : {}),
      indexedSessions: status.indexedSessions,
      staleSessions: status.staleSessions,
    })
  })

  let serviceStopped = false
  try {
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
        return (
          status.state === 'ready' &&
          status.indexedSessions === expectedSessions &&
          status.staleSessions === 0 &&
          status.pendingJobs === 0
        )
      },
      240_000,
      `${scale} 会话索引建立`,
    )
    const indexBuildMs = performance.now() - buildStart
    const buildStatus = service.status()
    phaseActive = true

    const runSearch = async (
      item: SearchCase,
    ): Promise<{ result: SessionSearchResult; ms: number; fallback: boolean }> => {
      const callsBefore = counts.calls
      const t0 = performance.now()
      const result = await searchSessionsWithIndex(
        { store, log: logProxy, index: service },
        item.query,
        item.options,
      )
      return {
        result,
        ms: performance.now() - t0,
        fallback: counts.calls > callsBefore,
      }
    }

    // 先确认索引本身工作正常（非空索引、无回退、与原始扫描一致），再做并发验收。
    const uniqueCase = cases.find((item) => item.id === 'q31')!
    const preSyncStart = performance.now()
    const preSync = await runSearch(uniqueCase)
    const preSyncMs = performance.now() - preSyncStart
    assert(!preSync.fallback, '索引初始健康检查不应回退源扫描')
    assert(isDeepStrictEqual(preSync.result, uniqueCase.baseline), '索引初始查询应与原始扫描深等')
    assert(preSync.result.hits.length > 0, '索引初始查询应实际命中非空会话')

    let usageSettled = false
    let usageError: unknown
    let firstUsage: UsageSummary | null = null
    const usageStart = performance.now()
    const usagePromise = service
      .usageSummary({ query: usageQuery, labels })
      .then(
        (summary) => {
          usageSettled = true
          firstUsage = summary
          return summary
        },
        (error: unknown) => {
          usageSettled = true
          usageError = error
          return null
        },
      )

    const duringMeasurements: Array<{
      id: string
      kind: string
      ms: number
      fallback: boolean
      usagePendingAtStart: boolean
      usagePendingAtEnd: boolean
      consistent: boolean
      hits: number
    }> = []
    let cursor = 0
    while (!usageSettled && duringMeasurements.length < MAX_DURING_SYNC_SEARCHES) {
      const item = cases[cursor % cases.length]!
      cursor += 1
      const usagePendingAtStart = !usageSettled
      const measured = await runSearch(item)
      const usagePendingAtEnd = !usageSettled
      const consistent = isDeepStrictEqual(measured.result, item.baseline)
      duringMeasurements.push({
        id: item.id,
        kind: item.kind,
        ms: measured.ms,
        fallback: measured.fallback,
        usagePendingAtStart,
        usagePendingAtEnd,
        consistent,
        hits: measured.result.hits.length,
      })
    }

    await usagePromise
    const usageSyncMs = performance.now() - usageStart
    assert(usageError === null || usageError === undefined, `首次用量统计失败：${String(usageError)}`)
    assert(firstUsage !== null, '首次用量统计应返回结果')
    await waitFor(
      () => {
        const usage = service.status().usage
        return usage !== undefined && usage.entries === expectedLedgerLines && usage.processedOffset === expectedLedgerBytes
      },
      10_000,
      `${scale} 首次用量同步状态`,
    )
    const usageStatusAfterFirst = service.status().usage

    const rawStart = performance.now()
    const rawEntries = ledger.readAll()
    const rawReadMs = performance.now() - rawStart
    assert(rawEntries.length === expectedLedgerLines, `原始账本条目数应一致：${rawEntries.length}/${expectedLedgerLines}`)
    const expectedFirst = aggregateUsage(rawEntries, usageQuery, { labelFor })
    const firstSummaryMatchesRaw = isDeepStrictEqual(firstUsage, expectedFirst)

    // 追加一条新账本行：第二次查询应只做增量同步（不重建整个 129 MiB 账本）。
    const incrementalLine = `${bulkUsageLine(scale, bulk.nextIndex)}\n`
    const incrementalEntry = parseUsageLedgerLine(incrementalLine.trim())
    assert(incrementalEntry !== null, '增量账本行应可解析')
    appendFileSync(ledgerPath, incrementalLine, 'utf8')
    const incrementalBytes = Buffer.byteLength(incrementalLine)
    const secondUsageStart = performance.now()
    const secondUsage = await service.usageSummary({ query: usageQuery, labels })
    const secondUsageMs = performance.now() - secondUsageStart
    await waitFor(
      () => {
        const usage = service.status().usage
        return (
          usage !== undefined &&
          usage.entries === expectedLedgerLines + 1 &&
          usage.processedOffset === expectedLedgerBytes + incrementalBytes
        )
      },
      10_000,
      `${scale} 第二次用量增量同步状态`,
    )
    const expectedSecond = aggregateUsage([...rawEntries, incrementalEntry], usageQuery, { labelFor })
    const secondSummaryMatchesRaw = isDeepStrictEqual(secondUsage, expectedSecond)
    const usageStatusAfterSecond = service.status().usage

    const mismatchMeasurements = duringMeasurements.filter((item) => !item.consistent)
    const expectedShortFallbacks = duringMeasurements.filter((item) => item.kind === 'short-chinese-fallback' && item.fallback)
    const unexpectedFallbacks = duringMeasurements.filter((item) => {
      const def = cases.find((entry) => entry.id === item.id)!
      return item.fallback && !def.expectFallback
    })
    const unexpectedNonFallbackFailures = duringMeasurements.filter((item) => {
      const def = cases.find((entry) => entry.id === item.id)!
      return !def.expectFallback && item.fallback
    })
    const overlapConfirmed = duringMeasurements.filter(
      (item) => item.usagePendingAtStart && item.usagePendingAtEnd,
    ).length
    const timeoutLikeEvents = statusEvents.filter(
      (event) =>
        event.reasonCode === 'QUERY_TIMEOUT' ||
        event.lastErrorCode === 'INDEX_UNAVAILABLE' ||
        event.lastErrorCode === 'USAGE_INDEX_UNAVAILABLE',
    )
    const restartEvents = statusEvents.filter(
      (event) =>
        event.reasonCode === 'WORKER_EXITED' ||
        event.reasonCode === 'INIT_FAILED' ||
        event.reasonCode === 'QUERY_TIMEOUT' ||
        (event.state !== 'ready' && event.state !== 'disabled'),
    )
    const errorEvents = statusEvents.filter(
      (event) => event.lastErrorCode !== undefined || event.reasonCode !== undefined,
    )

    assert(duringMeasurements.length > 0, '同步期间必须发送真实搜索请求')
    assert(overlapConfirmed > 0, '搜索请求必须实际与用量同步在时间上重叠（起止时用量 Promise 均未完成）')
    assert(mismatchMeasurements.length === 0, `同步期间搜索结果与原始扫描不一致：${mismatchMeasurements.length}`)
    assert(expectedShortFallbacks.length > 0, '中文短关键词应按设计回退源扫描')
    assert(unexpectedFallbacks.length === 0, `正常索引查询发生非预期回退：${unexpectedFallbacks.length}`)
    assert(unexpectedNonFallbackFailures.length === 0, '正常查询不应失败回退')
    assert(timeoutLikeEvents.length === 0, `发生非预期超时/索引不可用：${JSON.stringify(timeoutLikeEvents.slice(0, 3))}`)
    assert(restartEvents.length === 0, `Worker 不应异常退出或重启：${JSON.stringify(restartEvents.slice(0, 3))}`)
    assert(errorEvents.length === 0, `索引状态出现错误事件：${JSON.stringify(errorEvents.slice(0, 3))}`)
    assert(firstSummaryMatchesRaw, '首次用量聚合应与原始账本深等')
    assert(secondSummaryMatchesRaw, '增量追加后的用量聚合应与原始账本深等')
    assert(service.status().state === 'ready', `验收结束时索引应 ready，实际 ${service.status().state}`)
    assert(service.status().lastErrorCode === undefined, `验收结束时不应有 lastErrorCode：${service.status().lastErrorCode}`)

    const uniqueEntry = duringMeasurements.find((item) => item.id === 'q31') ?? null
    const metricsAll = metrics(duringMeasurements.map((item) => item.ms))
    const metricsIndexed = metrics(
      duringMeasurements.filter((item) => item.kind !== 'short-chinese-fallback').map((item) => item.ms),
    )
    const metricsShort = metrics(
      duringMeasurements.filter((item) => item.kind === 'short-chinese-fallback').map((item) => item.ms),
    )

    await service.stop()
    serviceStopped = true
    const stopStatus = service.status()

    return {
      ok: true,
      scale,
      environment: {
        runtime: `${process.platform} ${process.arch} node=${process.version}`,
        workerPath,
      },
      dataset: {
        sessions: expectedSessions,
        hiddenTurns: dataset.hiddenTurns,
        totalTurns: dataset.totalTurns,
        eventsBytes: dataset.eventsBytes,
        ledgerBytes: expectedLedgerBytes,
        ledgerLines: expectedLedgerLines,
        addedBulkLines: bulk.addedLines,
        addedBulkBytes: bulk.addedBytes,
      },
      indexBuildMs: Math.round(indexBuildMs),
      buildStatus: {
        state: buildStatus.state,
        indexedSessions: buildStatus.indexedSessions,
        staleSessions: buildStatus.staleSessions,
        pendingJobs: buildStatus.pendingJobs,
      },
      preSync: {
        query: uniqueCase.query,
        ms: Math.round(preSyncMs * 100) / 100,
        hits: preSync.result.hits.length,
        fallback: preSync.fallback,
      },
      baselineMs: Math.round(baselineMs),
      baselineQueries: cases.map((item) => ({
        id: item.id,
        kind: item.kind,
        query: item.query,
        baseline: item.baselineInfo,
      })),
      usage: {
        firstMs: Math.round(usageSyncMs),
        firstViaIndex: firstUsage !== null,
        firstMatchesRaw: firstSummaryMatchesRaw,
        rawReadMs: Math.round(rawReadMs),
        entriesBeforeIncrement: rawEntries.length,
        totals: firstUsage?.totals,
        statusAfterFirst: usageStatusAfterFirst,
        secondMs: Math.round(secondUsageMs),
        secondMatchesRaw: secondSummaryMatchesRaw,
        incrementalAddedBytes: incrementalBytes,
        incrementalAddedLines: 1,
        statusAfterSecond: usageStatusAfterSecond,
      },
      concurrency: {
        strategy: 'usageSummary 发出后立即连续搜索；记录用量 Promise 在请求起止时仍 pending 的重叠次数（无固定延时）',
        usageSettledAtFirstSearchStart: duringMeasurements[0]?.usagePendingAtStart === true,
        searchesDuringUsagePending: duringMeasurements.length,
        overlapConfirmed,
        syncFinishedDuringSearches: duringMeasurements.some((item) => !item.usagePendingAtEnd),
        searchMetricsAll: metricsAll,
        searchMetricsIndexed: metricsIndexed,
        searchMetricsShortFallback: metricsShort,
        uniqueKeywordDuringSync: uniqueEntry,
        mismatchCount: mismatchMeasurements.length,
        expectedShortFallbacks: expectedShortFallbacks.length,
        unexpectedFallbacks: unexpectedFallbacks.length,
        timeoutEvents: timeoutLikeEvents.length,
        workerRestartEvents: restartEvents.length,
        errorEvents: errorEvents.length,
        statusEventCount: statusEvents.length,
      },
      workerStop: {
        state: stopStatus.state,
        lastErrorCode: stopStatus.lastErrorCode,
      },
      serviceStopped,
    }
  } finally {
    if (!serviceStopped) await service.stop().catch(() => undefined)
    rmSync(scaleDir, { recursive: true, force: true })
  }
}

function parseScales(): number[] {
  const index = process.argv.indexOf('--scales')
  if (index < 0) return DEFAULT_SCALES
  const raw = process.argv[index + 1]
  if (!raw) throw new Error('--scales 需要逗号分隔的会话数量')
  const scales = raw
    .split(',')
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0)
  if (scales.length === 0) throw new Error(`无效 --scales：${raw}`)
  return scales
}

async function main(): Promise<void> {
  const scales = parseScales()
  const rootDir = mkdtempSync(join(tmpdir(), 'nioma-round4-usage-sync-'))
  const results: Array<Record<string, unknown>> = []
  try {
    for (const scale of scales) {
      const result = await runScale(scale, rootDir)
      results.push(result)
      console.log(JSON.stringify(result, null, 2))
    }
    console.log(JSON.stringify({ ok: true, scales: results.map((item) => item.scale), results }, null, 2))
  } finally {
    rmSync(rootDir, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
