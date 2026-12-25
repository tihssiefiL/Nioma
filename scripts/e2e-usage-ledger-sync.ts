/**
 * 第三轮针对性复查：大用量账本首次同步与搜索并发（真实 Worker 线程 + 真实加密索引）。
 *
 * 使用默认超时配置（usageTimeout 15s / queryTimeout 2s）验证：
 * - 129 MiB 账本首次 usageSummary 在 SearchIndexService 实际超时限制内完成；
 * - 同步进行期间发出的搜索请求不会被阻塞到超时，能正常返回；
 * - 同步完成后再次统计命中已建索引（快速返回）。
 *
 * 全部使用隔离 mkdtemp 目录与合成账本，不读取真实用户数据。
 */
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { UsageQuery } from '@nioma/protocol'
import type { SafeStorageAdapter } from '../apps/desktop/src/main/storage/credential-store'
import { SearchIndexKeyStore } from '../apps/desktop/src/main/storage/search-index-key'
import { SearchIndexService } from '../apps/desktop/src/main/services/search-index-service'
import type { UsageLabels } from '../apps/desktop/src/main/services/search-index/messages'

const FIXED_NOW = new Date(2026, 5, 15, 12, 0, 0).getTime()
const TARGET_BYTES = 129 * 1024 * 1024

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

function bulkEntry(index: number): Record<string, unknown> {
  return {
    version: 1,
    turnId: `bulk-${index}`,
    sessionId: `sess-${index % 61}`,
    projectId: `proj-${index % 9}`,
    mode: index % 2 === 0 ? 'agent' : 'chat',
    source: index % 5 === 0 ? 'schedule' : 'user',
    channelId: `ch-${index % 4}`,
    provider: `prov-${index % 3}-${'p'.repeat(420)}`,
    modelId: `model-${index % 6}`,
    status: index % 23 === 0 ? 'failed' : 'done',
    at: FIXED_NOW - (index % 200_000) * 60_000,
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
  }
}

function writeSyntheticLedger(path: string, targetBytes: number): { bytes: number; lines: number } {
  const fd = openSync(path, 'w')
  let bytes = 0
  let batch = ''
  let batchBytes = 0
  let index = 0
  try {
    while (bytes < targetBytes) {
      const line = `${JSON.stringify(bulkEntry(index))}\n`
      const lineBytes = Buffer.byteLength(line)
      batch += line
      batchBytes += lineBytes
      bytes += lineBytes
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
  return { bytes, lines: index }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`timeout waiting for ${label}`)
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-usage-service-'))
  const ledgerPath = join(dir, 'usage-ledger.jsonl')
  const sessionsDir = join(dir, 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const workerPath = resolve('apps/desktop/out/main/search-index-worker.js')
  const protection = createProtection()
  const labels: UsageLabels = { channels: [], projects: [] }
  const query: UsageQuery = { range: 'all', now: FIXED_NOW }
  const service = new SearchIndexService({
    protection,
    platform: 'darwin',
    keyDir: dir,
    dbPath: join(dir, 'index', 'index.db'),
    sessionsDir,
    ledgerPath,
    sessionIds: () => [],
    workerPath,
  })
  try {
    const written = writeSyntheticLedger(ledgerPath, TARGET_BYTES)
    console.log('LEDGER', JSON.stringify(written))
    service.start()
    await waitFor(() => service.status().state === 'ready', 15_000, 'service ready')
    console.log('READY', JSON.stringify(service.status()))

    const usageStart = performance.now()
    const usagePromise = service.usageSummary({ query, labels })
    await sleep(100)
    const searchStart = performance.now()
    const searchResult = await service.search({
      query: 'concurrent-search-during-usage-sync',
      options: {},
      sessions: [],
    })
    const searchMs = performance.now() - searchStart
    const usage = await usagePromise
    const usageMs = performance.now() - usageStart

    const followStart = performance.now()
    const follow = await service.usageSummary({ query, labels })
    const followMs = performance.now() - followStart

    const ok =
      written.bytes > 128 * 1024 * 1024 &&
      usage !== null &&
      follow !== null &&
      searchResult !== null &&
      searchMs < 1000 &&
      usageMs < 15_000
    console.log(
      JSON.stringify(
        {
          ok,
          ledgerBytes: written.bytes,
          ledgerLines: written.lines,
          usageMs: Math.round(usageMs),
          searchMs: Math.round(searchMs),
          followMs: Math.round(followMs),
          usageTotals: usage?.totals,
          followEqual: JSON.stringify(usage) === JSON.stringify(follow),
          searchResult,
        },
        null,
        2,
      ),
    )
    if (!ok) process.exitCode = 1
  } finally {
    await service.stop().catch(() => undefined)
    rmSync(dir, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
