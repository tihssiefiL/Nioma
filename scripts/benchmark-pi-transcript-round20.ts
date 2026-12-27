/**
 * 第二十轮：Pi 加密会话记录存储性能与资源基准。
 *
 * 覆盖：100 / 1000 / 10000 条记录、大体积工具结果、多会话并发、长连续追加
 * （按轮提交 checkpoint 的成本）、重启恢复（只读加载 + inMemory 重建 + 上下文构建）、
 * 上下文压缩前后、磁盘占用/写放大、fd 峰值、内存峰值，并量化“每次追加重写全部
 * transcript 的 O(n²)”在本实现中被避免（追加耗时不随规模恶化、历史字节不被重写）。
 *
 * 仅使用临时目录与随机测试根密钥，不访问真实用户数据/钥匙串。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import {
  EncryptedPiTranscriptStore,
  PiTranscriptKeyProvider,
  piTranscriptPaths,
  type PiTranscriptEntry,
  type PiTranscriptHeader,
} from '../apps/desktop/src/main/storage/pi-session-encryption'
import { MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'

interface TimingSummary {
  count: number
  totalMs: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

function summarize(values: number[]): TimingSummary {
  if (values.length === 0) {
    return { count: 0, totalMs: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  const total = values.reduce((sum, value) => sum + value, 0)
  return {
    count: values.length,
    totalMs: Number(total.toFixed(2)),
    avgMs: Number((total / values.length).toFixed(4)),
    p50Ms: Number(pick(0.5).toFixed(4)),
    p95Ms: Number(pick(0.95).toFixed(4)),
    p99Ms: Number(pick(0.99).toFixed(4)),
    maxMs: Number(Math.max(...values).toFixed(4)),
  }
}

function fileDescriptorCount(): number {
  for (const dir of ['/dev/fd', '/proc/self/fd']) {
    try {
      return readdirSync(dir).length
    } catch {
      /* try next */
    }
  }
  return -1
}

function dirSize(dir: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  if (!existsSync(dir)) return { bytes, files }
  const walk = (current: string): void => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, item.name)
      if (item.isDirectory()) walk(full)
      else if (item.isFile()) {
        bytes += statSync(full).size
        files += 1
      }
    }
  }
  walk(dir)
  return { bytes, files }
}

function makeProvider(rootDir: string, rootKey: Buffer): PiTranscriptKeyProvider {
  return new PiTranscriptKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', rootKey),
    namespace: 'experiment',
  })
}

function makeHeader(id: string): PiTranscriptHeader {
  return {
    type: 'session',
    version: 3,
    id,
    timestamp: new Date(1700000000000).toISOString(),
    cwd: '/work/benchmark-project',
  }
}

function makeEntry(
  sessionTag: string,
  index: number,
  parentId: string | null,
  textOverride?: string,
): PiTranscriptEntry {
  const id = `${sessionTag}-e${index}`
  const isUser = index % 2 === 0
  const text =
    textOverride ??
    (isUser
      ? `用户第 ${index} 条消息：请检查项目文件并给出结论。` + 'x'.repeat(80)
      : `助手第 ${index} 条回复：已完成检查并记录结果。` + 'y'.repeat(160))
  return {
    type: 'message',
    id,
    parentId,
    timestamp: new Date(1700000000000 + index).toISOString(),
    message: isUser
      ? { role: 'user', content: [{ type: 'text', text }], timestamp: 1700000000000 + index }
      : {
          role: 'assistant',
          content: [{ type: 'text', text }],
          api: 'openai-completions',
          provider: 'bench-provider',
          model: 'bench-model',
          usage: {
            input: 100,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 120,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: 1700000000000 + index,
        },
  }
}

function makeEntries(sessionTag: string, count: number): PiTranscriptEntry[] {
  const entries: PiTranscriptEntry[] = []
  let parent: string | null = null
  for (let i = 0; i < count; i += 1) {
    const entry = makeEntry(sessionTag, i, parent)
    entries.push(entry)
    parent = entry.id
  }
  return entries
}

function plaintextBytesOf(header: PiTranscriptHeader, entries: PiTranscriptEntry[]): number {
  let bytes = Buffer.byteLength(`${JSON.stringify(header)}\n`, 'utf8')
  for (const entry of entries) bytes += Buffer.byteLength(`${JSON.stringify(entry)}\n`, 'utf8')
  return bytes
}

function naiveRewriteBytes(header: PiTranscriptHeader, entries: PiTranscriptEntry[]): number {
  // 若每次追加都重写整份 transcript（Pi 文件模式 / 朴素实现），累计写盘字节数
  let headerBytes = Buffer.byteLength(`${JSON.stringify(header)}\n`, 'utf8')
  let cumulative = 0
  let prefix = headerBytes
  for (const entry of entries) {
    prefix += Buffer.byteLength(`${JSON.stringify(entry)}\n`, 'utf8')
    cumulative += prefix
  }
  return cumulative
}

interface ScaleResult {
  entries: number
  append: TimingSummary
  headerMs: number
  commitMs: number
  closeMs: number
  firstLoadMs: number
  reloadMs: number
  managerRestoreMs: number
  contextBuildMs: number
  plaintextBytes: number
  diskBytes: number
  diskFiles: number
  writeAmplification: number
  naiveRewriteBytes: number
  naiveVsActualRatio: number
  fdBaseline: number
  fdPeak: number
  fdPeakDelta: number
  rssBeforeMB: number
  rssAfterAppendMB: number
  rssDeltaMB: number
  heapUsedAfterMB: number
  maxRssMB: number
  checkpointCount: number
  recordCount: number
  entriesLoaded: number
  loadedMatches: boolean
  prefixPreservedAfterFirst10: boolean
  appendQuartiles: { q1Avg: number; q4Avg: number; ratio: number }
  elapsedMs: number
}

const results: Record<string, unknown> = {}
const rootBase = mkdtempSync(join(tmpdir(), 'nioma-pi-bench-'))
const rootKey = randomBytes(32)

function benchmarkScale(entryCount: number): ScaleResult {
  const started = performance.now()
  const root = join(rootBase, `scale-${entryCount}`)
  const sessionId = `bench-${entryCount}`
  const provider = makeProvider(root, rootKey)
  const store = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider,
    checkpointEvery: 100,
    syncMode: 'each',
  })
  const header = makeHeader(`pi-bench-${entryCount}`)
  const entries = makeEntries(`s${entryCount}`, entryCount)
  const plaintextBytes = plaintextBytesOf(header, entries)

  const fdBaseline = fileDescriptorCount()
  const rssBefore = process.memoryUsage()
  let peakFd = fdBaseline
  let peakRss = rssBefore.rss
  let heapPeak = rssBefore.heapUsed
  const writer = store.createWriter(sessionId)
  const headerStart = performance.now()
  writer.appendHeader(header)
  const headerMs = performance.now() - headerStart
  const appendDurations: number[] = []
  let prefixSnapshot: Buffer | null = null
  let prefixPreserved = false
  const filePath = piTranscriptPaths.file(root, sessionId)
  const sampleEvery = Math.max(1, Math.floor(entryCount / 200))
  for (let i = 0; i < entries.length; i += 1) {
    const t0 = performance.now()
    writer.appendEntry(entries[i]!)
    appendDurations.push(performance.now() - t0)
    if (i % sampleEvery === 0) {
      const fd = fileDescriptorCount()
      if (fd > peakFd) peakFd = fd
      const mem = process.memoryUsage()
      if (mem.rss > peakRss) peakRss = mem.rss
      if (mem.heapUsed > heapPeak) heapPeak = mem.heapUsed
    }
    if (i === Math.min(9, entries.length - 1)) {
      try {
        prefixSnapshot = readFileSync(filePath)
      } catch {
        prefixSnapshot = null
      }
    }
  }
  const commitStart = performance.now()
  writer.commit(null)
  const commitMs = performance.now() - commitStart
  const closeStart = performance.now()
  writer.close()
  const closeMs = performance.now() - closeStart
  if (prefixSnapshot) {
    const finalBytes = readFileSync(filePath)
    prefixPreserved = finalBytes.subarray(0, prefixSnapshot.length).equals(prefixSnapshot)
  }
  const rssAfter = process.memoryUsage()
  const disk = dirSize(join(root, 'pi-transcripts', sessionId))
  const markerBytes = existsSync(piTranscriptPaths.marker(root, sessionId))
    ? statSync(piTranscriptPaths.marker(root, sessionId)).size
    : 0
  const diskBytes = disk.bytes + markerBytes

  // 重启恢复：全新 provider/store 读取
  const restoreProvider = makeProvider(root, rootKey)
  const restoreStore = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: restoreProvider,
    checkpointEvery: 100,
  })
  const loadStart = performance.now()
  const loaded = restoreStore.readTranscript(sessionId)!
  const reloadMs = performance.now() - loadStart
  const managerStart = performance.now()
  const manager = SessionManager.inMemory('/work/benchmark-project', undefined, [
    JSON.parse(JSON.stringify(loaded.header)),
    ...JSON.parse(JSON.stringify(loaded.entries)),
  ])
  const managerRestoreMs = performance.now() - managerStart
  const contextStart = performance.now()
  const context = manager.buildSessionContext()
  const contextBuildMs = performance.now() - contextStart

  let q1: number[] = []
  let q4: number[] = []
  if (appendDurations.length >= 4) {
    const q = Math.max(1, Math.floor(appendDurations.length / 4))
    q1 = appendDurations.slice(0, q)
    q4 = appendDurations.slice(appendDurations.length - q)
  }
  const q1Avg = q1.length ? q1.reduce((a, b) => a + b, 0) / q1.length : 0
  const q4Avg = q4.length ? q4.reduce((a, b) => a + b, 0) / q4.length : 0
  const resource = process.resourceUsage()
  return {
    entries: entryCount,
    append: summarize(appendDurations),
    headerMs: Number(headerMs.toFixed(4)),
    commitMs: Number(commitMs.toFixed(4)),
    closeMs: Number(closeMs.toFixed(4)),
    firstLoadMs: Number(reloadMs.toFixed(2)),
    reloadMs: Number(reloadMs.toFixed(2)),
    managerRestoreMs: Number(managerRestoreMs.toFixed(2)),
    contextBuildMs: Number(contextBuildMs.toFixed(2)),
    plaintextBytes,
    diskBytes,
    diskFiles: disk.files + 1,
    writeAmplification: Number((diskBytes / plaintextBytes).toFixed(3)),
    naiveRewriteBytes: naiveRewriteBytes(header, entries),
    naiveVsActualRatio: Number((naiveRewriteBytes(header, entries) / diskBytes).toFixed(1)),
    fdBaseline,
    fdPeak: peakFd,
    fdPeakDelta: peakFd - fdBaseline,
    rssBeforeMB: Number((rssBefore.rss / 1024 / 1024).toFixed(1)),
    rssAfterAppendMB: Number((rssAfter.rss / 1024 / 1024).toFixed(1)),
    rssDeltaMB: Number(((rssAfter.rss - rssBefore.rss) / 1024 / 1024).toFixed(1)),
    heapUsedAfterMB: Number((rssAfter.heapUsed / 1024 / 1024).toFixed(1)),
    maxRssMB: Number((resource.maxRSS / 1024).toFixed(1)),
    checkpointCount: loaded.checkpoints.length,
    recordCount: loaded.recordCount,
    entriesLoaded: loaded.entries.length,
    loadedMatches:
      loaded.entries.length === entries.length &&
      loaded.entries.every((entry, index) => entry.id === entries[index]!.id) &&
      context.messages.length > 0,
    prefixPreservedAfterFirst10: prefixPreserved,
    appendQuartiles: {
      q1Avg: Number(q1Avg.toFixed(4)),
      q4Avg: Number(q4Avg.toFixed(4)),
      ratio: q1Avg > 0 ? Number((q4Avg / q1Avg).toFixed(2)) : 0,
    },
    elapsedMs: Number((performance.now() - started).toFixed(1)),
  }
}

function benchmarkLargeToolResult(): Record<string, unknown> {
  const root = join(rootBase, 'large-tool')
  const sessionId = 'large-tool'
  const store = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
    checkpointEvery: 100,
  })
  const header = makeHeader('pi-large')
  const entries: PiTranscriptEntry[] = []
  let parent: string | null = null
  for (let i = 0; i < 20; i += 1) {
    const entry = makeEntry('large', i, parent)
    entries.push(entry)
    parent = entry.id
  }
  const large = 'Z'.repeat(2 * 1024 * 1024)
  const largeEntry: PiTranscriptEntry = {
    type: 'message',
    id: 'large-e-toolresult',
    parentId: parent,
    timestamp: new Date().toISOString(),
    message: {
      role: 'toolResult',
      toolCallId: 'call-large',
      toolName: 'read',
      content: [{ type: 'text', text: large }],
      isError: false,
      timestamp: Date.now(),
    },
  }
  entries.push(largeEntry)
  const writer = store.createWriter(sessionId)
  writer.appendHeader(header)
  const smallDurations: number[] = []
  for (const entry of entries.slice(0, 20)) {
    const t0 = performance.now()
    writer.appendEntry(entry)
    smallDurations.push(performance.now() - t0)
  }
  const largeStart = performance.now()
  writer.appendEntry(largeEntry)
  const largeAppendMs = performance.now() - largeStart
  const commitStart = performance.now()
  writer.commit(null)
  const commitMs = performance.now() - commitStart
  writer.close()
  const disk = dirSize(join(root, 'pi-transcripts', sessionId))
  const plaintext = plaintextBytesOf(header, entries)
  const restore = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
  })
  const loadStart = performance.now()
  const loaded = restore.readTranscript(sessionId)!
  const reloadMs = performance.now() - loadStart
  const loadedLarge = loaded.entries.find((entry) => entry.id === 'large-e-toolresult')
  const loadedText = JSON.stringify(loadedLarge)
  return {
    smallEntries: 20,
    largeEntryPlaintextChars: large.length,
    smallAppend: summarize(smallDurations),
    largeAppendMs: Number(largeAppendMs.toFixed(2)),
    commitMs: Number(commitMs.toFixed(2)),
    plaintextBytes: plaintext,
    diskBytes: disk.bytes,
    writeAmplification: Number((disk.bytes / plaintext).toFixed(3)),
    reloadMs: Number(reloadMs.toFixed(2)),
    loadedLargeMatches: loadedText.includes(large),
    entryCount: loaded.entries.length,
  }
}

function benchmarkConcurrency(): Record<string, unknown> {
  const root = join(rootBase, 'concurrent')
  const sessionCount = 8
  const perSession = 200
  const store = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
    checkpointEvery: 100,
  })
  const headers = Array.from({ length: sessionCount }, (_, i) => makeHeader(`pi-conc-${i}`))
  const entriesBySession = Array.from({ length: sessionCount }, (_, i) =>
    makeEntries(`conc${i}`, perSession),
  )
  const fdBaseline = fileDescriptorCount()
  let peakFd = fdBaseline
  const started = performance.now()
  const writers = Array.from({ length: sessionCount }, (_, i) => {
    const writer = store.createWriter(`conc-${i}`)
    writer.appendHeader(headers[i]!)
    return writer
  })
  const appendDurations: number[] = []
  for (let round = 0; round < perSession; round += 1) {
    for (let s = 0; s < sessionCount; s += 1) {
      const t0 = performance.now()
      writers[s]!.appendEntry(entriesBySession[s]![round]!)
      appendDurations.push(performance.now() - t0)
    }
    if (round % 10 === 0) {
      const fd = fileDescriptorCount()
      if (fd > peakFd) peakFd = fd
    }
  }
  const commitStart = performance.now()
  for (const writer of writers) writer.commit(null)
  const commitAllMs = performance.now() - commitStart
  for (const writer of writers) writer.close()
  const totalMs = performance.now() - started
  const restore = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
  })
  const verifyStart = performance.now()
  let allLoaded = 0
  for (let i = 0; i < sessionCount; i += 1) {
    const loaded = restore.readTranscript(`conc-${i}`)
    if (loaded && loaded.entries.length === perSession) allLoaded += 1
  }
  const verifyMs = performance.now() - verifyStart
  const disk = dirSize(join(root, 'pi-transcripts'))
  return {
    sessions: sessionCount,
    entriesPerSession: perSession,
    totalEntries: sessionCount * perSession,
    append: summarize(appendDurations),
    commitAllMs: Number(commitAllMs.toFixed(2)),
    totalMs: Number(totalMs.toFixed(2)),
    verifyAllSessionsMs: Number(verifyMs.toFixed(2)),
    sessionsVerified: allLoaded,
    fdBaseline,
    fdPeak: peakFd,
    fdPeakDelta: peakFd - fdBaseline,
    diskBytes: disk.bytes,
    diskFiles: disk.files,
  }
}

function benchmarkCommitOverhead(): Record<string, unknown> {
  const root = join(rootBase, 'commits')
  const sessionId = 'commits'
  const store = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
    checkpointEvery: 100,
  })
  const entries = makeEntries('commit', 1000)
  const writer = store.createWriter(sessionId)
  writer.appendHeader(makeHeader('pi-commits'))
  const appendDurations: number[] = []
  const commitDurations: number[] = []
  for (let i = 0; i < entries.length; i += 1) {
    const t0 = performance.now()
    writer.appendEntry(entries[i]!)
    appendDurations.push(performance.now() - t0)
    if ((i + 1) % 10 === 0) {
      const c0 = performance.now()
      writer.commit(writer.headerSessionId ? managerLeaf(entries, i) : null)
      commitDurations.push(performance.now() - c0)
    }
  }
  writer.close()
  const loaded = store.readTranscript(sessionId)!
  const disk = dirSize(join(root, 'pi-transcripts', sessionId))
  const plaintext = plaintextBytesOf(makeHeader('pi-commits'), entries)
  return {
    entries: 1000,
    commits: commitDurations.length,
    append: summarize(appendDurations),
    commit: summarize(commitDurations),
    recordCount: loaded.recordCount,
    entryCount: loaded.entries.length,
    checkpointCount: loaded.checkpoints.length,
    extraRecordsOverEntries: loaded.recordCount - 1 - loaded.entries.length,
    plaintextBytes: plaintext,
    diskBytes: disk.bytes,
    writeAmplification: Number((disk.bytes / plaintext).toFixed(3)),
  }
}

function managerLeaf(entries: PiTranscriptEntry[], index: number): string | null {
  return entries[index]?.id ?? null
}

function benchmarkCompaction(): Record<string, unknown> {
  const root = join(rootBase, 'compaction')
  const sessionId = 'compaction'
  const store = new EncryptedPiTranscriptStore({
    rootDir: root,
    provider: makeProvider(root, rootKey),
    checkpointEvery: 100,
  })
  const header = makeHeader('pi-compaction')
  const entryCount = 2000
  const entries = makeEntries('compact', entryCount)
  const writer = store.createWriter(sessionId)
  writer.appendHeader(header)
  for (const entry of entries) writer.appendEntry(entry)
  writer.commit(null)
  writer.close()
  const diskBefore = dirSize(join(root, 'pi-transcripts', sessionId)).bytes
  const loadStart = performance.now()
  const loaded = store.readTranscript(sessionId)!
  const beforeLoadMs = performance.now() - loadStart
  const managerStart = performance.now()
  const manager = SessionManager.inMemory('/work/benchmark-project', undefined, [
    loaded.header,
    ...loaded.entries,
  ])
  const beforeRestoreMs = performance.now() - managerStart
  const beforeContextStart = performance.now()
  const beforeContext = manager.buildSessionContext()
  const beforeContextMs = performance.now() - beforeContextStart
  const beforeMessages = beforeContext.messages.length
  const keepFrom = loaded.entries[loaded.entries.length - 100]!.id
  const compactionId = manager.appendCompaction(
    '压缩摘要 BENCHMARK_SUMMARY：保留最近 100 条记录与关键结论。',
    keepFrom,
    120_000,
  )
  const afterEntries = manager.getEntries()
  const delta = afterEntries.slice(loaded.entries.length).map((entry) => entry as unknown as PiTranscriptEntry)
  const commitWriter = store.openExistingWriter(sessionId, loaded)
  commitWriter.appendEntries(delta)
  const commitStart = performance.now()
  commitWriter.commit(manager.getLeafId())
  const compactPersistMs = performance.now() - commitStart
  commitWriter.close()
  const diskAfter = dirSize(join(root, 'pi-transcripts', sessionId)).bytes
  const afterLoadStart = performance.now()
  const loadedAfter = store.readTranscript(sessionId)!
  const afterLoadMs = performance.now() - afterLoadStart
  const afterRestoreStart = performance.now()
  const managerAfter = SessionManager.inMemory('/work/benchmark-project', undefined, [
    loadedAfter.header,
    ...loadedAfter.entries,
  ])
  const afterRestoreMs = performance.now() - afterRestoreStart
  const afterContextStart = performance.now()
  const afterContext = managerAfter.buildSessionContext()
  const afterContextMs = performance.now() - afterContextStart
  return {
    entriesBefore: loaded.entries.length,
    entriesAfter: loadedAfter.entries.length,
    compactionEntryId: compactionId,
    deltaEntries: delta.length,
    beforeLoadMs: Number(beforeLoadMs.toFixed(2)),
    beforeRestoreMs: Number(beforeRestoreMs.toFixed(2)),
    beforeContextMs: Number(beforeContextMs.toFixed(2)),
    beforeContextMessages: beforeMessages,
    afterLoadMs: Number(afterLoadMs.toFixed(2)),
    afterRestoreMs: Number(afterRestoreMs.toFixed(2)),
    afterContextMs: Number(afterContextMs.toFixed(2)),
    afterContextMessages: afterContext.messages.length,
    contextMessageReduction: beforeMessages - afterContext.messages.length,
    compactPersistMs: Number(compactPersistMs.toFixed(2)),
    diskBefore,
    diskAfter,
    diskDelta: diskAfter - diskBefore,
    prefixPreserved: loadedAfter.entries
      .slice(0, loaded.entries.length)
      .every((entry, index) => entry.id === loaded.entries[index]!.id),
  }
}

try {
  const scales: Record<string, ScaleResult> = {}
  for (const count of [100, 1000, 10000]) {
    scales[String(count)] = benchmarkScale(count)
  }
  results.scales = scales
  results.largeToolResult = benchmarkLargeToolResult()
  results.multiSessionConcurrency = benchmarkConcurrency()
  results.commitOverhead = benchmarkCommitOverhead()
  results.compaction = benchmarkCompaction()
  results.environment = {
    node: process.versions.node,
    bun: (process.versions as { bun?: string }).bun ?? null,
    platform: process.platform,
    arch: process.arch,
    tmpdir: tmpdir(),
    generatedAt: new Date().toISOString(),
  }
  results.ok = true
} catch (error) {
  results.ok = false
  results.error = error instanceof Error ? error.stack ?? error.message : String(error)
} finally {
  try {
    rmSync(rootBase, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0
    ? process.argv[outIndex + 1]
    : '../Nioma-doc/research/data-security/round20/raw/pi-transcript-benchmark.json'
if (outPath) writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`)
process.exit(results.ok ? 0 : 1)
