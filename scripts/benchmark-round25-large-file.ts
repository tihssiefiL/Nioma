/**
 * 第二十五轮：单个超大文件分块流式备份/恢复内存基准。
 *
 * 覆盖：
 * - 产品附件上限（20MB）单个附件；
 * - 合成大资源 64MB / 128MB / 256MB / 接近 512MB 备份单文件上限（480MB）；
 * - 多个大资源连续处理（4 × 64MB）。
 *
 * 种子数据通过分块写入生成（不在基准进程内构造整块大 Buffer），
 * 每个场景在独立子进程中测量基线 RSS、导出/恢复峰值 RSS 与增量。
 *
 * 用法：
 *   bun run scripts/benchmark-round25-large-file.ts
 *   R25_INCLUDE_NEAR_LIMIT=1 bun run scripts/benchmark-round25-large-file.ts
 *   R25_BENCH_ONLY=synthetic-128MB bun run scripts/benchmark-round25-large-file.ts
 */
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { createEncryptedFileStorage } from '../apps/desktop/src/main/storage/protected-file-storage'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from '../apps/desktop/src/main/storage/experiment-recovery'

const MB = 1024 * 1024
const now = () => 1_700_000_000_000
const PASSPHRASE = 'r25-large-file-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'
const scenarioName = process.env.R25_BENCH_SCENARIO

function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}

function chunkedPayload(totalBytes: number, chunkBytes = MB): Iterable<Buffer> {
  return (function* () {
    const block = Buffer.alloc(chunkBytes, 0x5a)
    let remaining = totalBytes
    while (remaining > 0) {
      const take = Math.min(remaining, block.length)
      yield take === block.length ? block : block.subarray(0, take)
      remaining -= take
    }
  })()
}

interface ScenarioSpec {
  name: string
  kind: 'attachment' | 'library'
  sizes: number[]
}

const ALL_SCENARIOS: ScenarioSpec[] = [
  { name: 'attachment-20MB', kind: 'attachment', sizes: [20 * MB] },
  { name: 'synthetic-64MB', kind: 'library', sizes: [64 * MB] },
  { name: 'synthetic-128MB', kind: 'library', sizes: [128 * MB] },
  { name: 'synthetic-256MB', kind: 'library', sizes: [256 * MB] },
  ...(process.env.R25_INCLUDE_NEAR_LIMIT === '1'
    ? [{ name: 'synthetic-480MB-near-limit', kind: 'library' as const, sizes: [480 * MB] }]
    : []),
  { name: 'multi-large-4x64MB', kind: 'library', sizes: [64 * MB, 64 * MB, 64 * MB, 64 * MB] },
]

interface ScenarioResult {
  name: string
  ok: boolean
  error?: string
  kind?: string
  files?: number
  sourcePayloadBytes?: number
  baselineRssMB?: number
  peakRssMB?: number
  incrementalRssMB?: number
  heapUsedPeakMB?: number
  externalPeakMB?: number
  exportMs?: number
  restoreMs?: number
  archiveBytes?: number
  restoredFiles?: number
  fdBase?: number
  fdPeak?: number
  verifiedStreamingRestore?: boolean
  maxRssResourceUsageMB?: number
}

async function runScenario(spec: ScenarioSpec): Promise<void> {
  const rootKey = randomBytes(32)
  const home = mkdtempSync(join(tmpdir(), `nioma-r25-large-${spec.name}-`))
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  const store = bundle.projectStoreFactory(home)
  const project = store.createProject({ name: `R25_LARGE_${spec.name}`, root: home })
  const session = store.createSession({
    projectId: project.id,
    id: 'r25-large-session',
    title: 'R25_LARGE',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  let sourcePayloadBytes = 0
  if (spec.kind === 'attachment') {
    const storage = createEncryptedFileStorage({
      rootDir: root,
      dir: join(root, 'attachments'),
      provider,
      purpose: 'attachments',
    })
    const items = []
    for (let i = 0; i < spec.sizes.length; i += 1) {
      const size = spec.sizes[i]!
      const id = `large-asset-${i}`
      storage.writeBlob(`files/${session.id}/${id}.blob`, chunkedPayload(size, 1024 * 1024))
      items.push({
        id,
        name: `${id}.bin`,
        mimeType: 'application/octet-stream',
        size,
        kind: 'file',
        source: 'upload',
        createdAt: 1,
      })
      sourcePayloadBytes += size
    }
    bundle.attachmentsPersistence.writeMetadata(session.id, { version: 1, items } as never)
  } else {
    const storage = createEncryptedFileStorage({
      rootDir: root,
      dir: join(root, 'library'),
      provider,
      purpose: 'library',
    })
    for (let i = 0; i < spec.sizes.length; i += 1) {
      const size = spec.sizes[i]!
      storage.writeBlob(`assets/large-${i}.bin`, chunkedPayload(size, 1024 * 1024))
      sourcePayloadBytes += size
    }
  }
  bundle.storage.close?.()

  const archive = join(home, 'large.niomabak')
  const samples = {
    peakRssBytes: 0,
    peakHeapUsedBytes: 0,
    peakExternalBytes: 0,
    peakFd: 0,
  }
  const sample = (): void => {
    const mem = process.memoryUsage()
    if (mem.rss > samples.peakRssBytes) samples.peakRssBytes = mem.rss
    if (mem.heapUsed > samples.peakHeapUsedBytes) samples.peakHeapUsedBytes = mem.heapUsed
    if (mem.external > samples.peakExternalBytes) samples.peakExternalBytes = mem.external
    const fd = fdCount()
    if (fd > samples.peakFd) samples.peakFd = fd
  }
  const baselineRss = process.memoryUsage().rss
  const fdBase = fdCount()
  const exportStarted = Date.now()
  const exported = exportExperimentRecoveryArchive({
    rootDir: root,
    provider,
    outputFile: archive,
    passphrase: PASSPHRASE,
    now,
    progress() {
      sample()
    },
  })
  const exportMs = Date.now() - exportStarted
  sample()
  const targetKey = randomBytes(32)
  const targetHome = mkdtempSync(join(tmpdir(), `nioma-r25-large-target-${spec.name}-`))
  const targetRoot = join(targetHome, 'encrypted-experiment')
  const targetProvider = new FileKeyProvider({
    dataDir: join(targetRoot, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, targetKey),
    namespace: 'experiment',
  })
  const restoreStarted = Date.now()
  const restored = restoreExperimentRecoveryArchive({
    archiveFile: archive,
    passphrase: PASSPHRASE,
    rootDir: targetRoot,
    provider: targetProvider,
    now,
    progress() {
      sample()
    },
  })
  const restoreMs = Date.now() - restoreStarted
  sample()
  // 额外流式读回一个超大文件验证大小（不整块载入）。
  const verifyBundle = createEncryptedExperimentStorage({
    rootDir: targetRoot,
    provider: targetProvider,
    now,
  })
  let verified = true
  if (spec.kind === 'library') {
    const storage = createEncryptedFileStorage({
      rootDir: targetRoot,
      dir: join(targetRoot, 'library'),
      provider: targetProvider,
      purpose: 'library',
    })
    for (let i = 0; i < spec.sizes.length; i += 1) {
      let bytes = 0
      for (const chunk of storage.iterateBlobChunks(`assets/large-${i}.bin`)) bytes += chunk.length
      if (bytes !== spec.sizes[i]) verified = false
    }
  } else {
    for (let i = 0; i < spec.sizes.length; i += 1) {
      let bytes = 0
      for (const chunk of verifyBundle.attachmentsPersistence.iterateBlobChunks!(
        session.id,
        `large-asset-${i}`,
      )) {
        bytes += chunk.length
      }
      if (bytes !== spec.sizes[i]) verified = false
    }
  }
  verifyBundle.storage.close?.()
  const result: ScenarioResult = {
    name: spec.name,
    ok:
      verified &&
      restored.restoredFiles > 0 &&
      sourcePayloadBytes > 0 &&
      statSync(archive).size > 0 &&
      existsSync(archive),
    kind: spec.kind,
    files: spec.sizes.length,
    sourcePayloadBytes,
    baselineRssMB: Math.round(baselineRss / MB),
    peakRssMB: Math.round(Math.max(samples.peakRssBytes, process.memoryUsage().rss) / MB),
    incrementalRssMB: Math.round(Math.max(0, samples.peakRssBytes - baselineRss) / MB),
    heapUsedPeakMB: Math.round(samples.peakHeapUsedBytes / MB),
    externalPeakMB: Math.round(samples.peakExternalBytes / MB),
    exportMs,
    restoreMs,
    archiveBytes: exported.bytes,
    restoredFiles: restored.restoredFiles,
    fdBase,
    fdPeak: samples.peakFd,
    verifiedStreamingRestore: verified,
    maxRssResourceUsageMB: Math.round((process.resourceUsage().maxRSS * 1024) / MB),
  }
  rmSync(home, { recursive: true, force: true })
  rmSync(targetHome, { recursive: true, force: true })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

function runChild(spec: ScenarioSpec): Promise<ScenarioResult> {
  return new Promise((resolve) => {
    const child = spawn('bun', ['run', __filename], {
      env: { ...process.env, R25_BENCH_SCENARIO: spec.name },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => {
      stdout += String(data)
    })
    child.stderr.on('data', (data) => {
      stderr += String(data)
    })
    child.on('exit', (code) => {
      const lines = stdout.trim().split('\n').filter((line) => line.trim() !== '')
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i]!
        if (!line.startsWith('{')) continue
        try {
          resolve(JSON.parse(line) as ScenarioResult)
          return
        } catch {
          /* continue */
        }
      }
      resolve({
        name: spec.name,
        ok: false,
        error: `child exit ${code}: ${(stderr || stdout).slice(-400)}`,
      })
    })
  })
}

async function main(): Promise<void> {
  if (scenarioName) {
    const spec = ALL_SCENARIOS.find((item) => item.name === scenarioName)
    if (!spec) throw new Error(`未知基准场景：${scenarioName}`)
    await runScenario(spec)
    return
  }
  const only = process.env.R25_BENCH_ONLY
  const scenarios = ALL_SCENARIOS.filter((spec) => !only || spec.name === only)
  const results: ScenarioResult[] = []
  for (const spec of scenarios) {
    process.stdout.write(`[bench25] start ${spec.name}\n`)
    const result = await runChild(spec)
    results.push(result)
    process.stdout.write(
      `[bench25] done ${spec.name} ok=${result.ok} export=${result.exportMs}ms restore=${result.restoreMs}ms peakRss=${result.peakRssMB}MB incRss=${result.incrementalRssMB}MB${
        result.error ? ` error=${result.error}` : ''
      }\n`,
    )
  }
  const output = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    bun: spawnSync('bun', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    includeNearLimit: process.env.R25_INCLUDE_NEAR_LIMIT === '1',
    results,
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
}

void main()
