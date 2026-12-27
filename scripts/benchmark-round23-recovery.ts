/**
 * 第二十三轮备份/恢复性能与资源基准。
 *
 * 用法：
 *   bun run scripts/benchmark-round23-recovery.ts               # 默认全量场景（含 100MB；不含 500MB）
 *   R23_BENCH_INCLUDE_500MB=1 bun run scripts/benchmark-round23-recovery.ts
 *   R23_BENCH_ONLY=1000-sessions bun run scripts/benchmark-round23-recovery.ts
 *
 * 只使用临时目录与合成数据，不触碰真实用户数据/钥匙串；显式设置上限避免耗尽系统资源。
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from '../apps/desktop/src/main/storage/experiment-recovery'
import { EncryptedPiTranscriptStore } from '../apps/desktop/src/main/storage/pi-session-encryption'

const HEADER = 'header'
const now = () => 1_700_000_000_000
const MB = 1024 * 1024

function rssBytes(): number {
  return process.memoryUsage().rss
}
function maxRssBytes(): number {
  try {
    const usage = process.resourceUsage()
    // Node/macOS: maxRSS 单位为 KB；Linux 为 KB。统一按 KB 换算。
    return usage.maxRSS * 1024
  } catch {
    return rssBytes()
  }
}
function fdCount(): number {
  try {
    return readdirSync('/dev/fd').length
  } catch {
    return -1
  }
}
function dirSize(path: string): number {
  if (!existsSync(path)) return 0
  let total = 0
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else {
        try {
          total += statSync(full).size
        } catch {
          /* ignore */
        }
      }
    }
  }
  walk(path)
  return total
}

interface ScenarioResult {
  name: string
  ok: boolean
  error?: string
  sessions: number
  attachments: number
  piTranscripts: number
  sourcePayloadBytes: number
  archiveBytes: number
  archiveFileCount: number
  setupMs: number
  exportMs: number
  restoreMs: number
  totalMs: number
  rssBeforeMB: number
  rssAfterExportMB: number
  rssAfterRestoreMB: number
  peakRssMB: number
  heapUsedPeakMB: number
  memoryAmplificationVsArchive: number
  memoryAmplificationVsPayload: number
  rssDeltaPeakMB: number
  heapAmplificationVsArchive: number
  restoredRootBytes: number
  tempStagingDirsLeft: number
  fdBefore: number
  fdAfter: number
  blockingMs: number
  notes?: string
}

function makeInstall(prefix: string, rootKey: Buffer): {
  home: string
  root: string
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
} {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', rootKey),
    namespace: 'experiment',
  })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, provider, bundle }
}

async function runScenario(
  name: string,
  setup: (install: ReturnType<typeof makeInstall>) =>
    | {
        sessions: number
        attachments: number
        piTranscripts: number
        sourcePayloadBytes: number
      }
    | Promise<{
        sessions: number
        attachments: number
        piTranscripts: number
        sourcePayloadBytes: number
      }>,
  options: { concurrentWriter?: boolean } = {},
): Promise<ScenarioResult> {
  const rootKey = randomBytes(32)
  const baselineRss = rssBytes()
  const fdBefore = fdCount()
  const started = Date.now()
  const install = makeInstall(`nioma-r23-bench-${name}-`, rootKey)
  const seeded = await setup(install)
  const setupMs = Date.now() - started
  let child: ReturnType<typeof spawn> | null = null
  if (options.concurrentWriter) {
    child = spawn(
      'bun',
      [
        'run',
        join(__dirname, 'lib', 'round23-concurrent-writer.ts'),
        install.root,
        rootKey.toString('hex'),
        'concurrent-session',
        '1500',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    await new Promise((resolve) => setTimeout(resolve, 120))
  }
  const archive = join(install.home, 'recovery.niomabak')
  const exportStart = Date.now()
  let exportResult
  let attempts = 0
  let concurrentNote = ''
  for (attempts = 1; attempts <= 4; attempts += 1) {
    try {
      exportResult = exportExperimentRecoveryArchive({
        rootDir: install.root,
        provider: install.provider,
        outputFile: archive,
        passphrase: 'r23-benchmark-passphrase',
        now,
      })
      break
    } catch (error) {
      concurrentNote += `${attempts}:${error instanceof Error ? error.message : String(error)};`
      if (attempts === 4) throw error
    }
  }
  const exportMs = Date.now() - exportStart
  if (child) {
    child.kill()
    await new Promise((resolve) => child?.once('exit', resolve))
  }
  try {
    install.bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  const rssAfterExport = rssBytes()
  const heapAfterExport = process.memoryUsage().heapUsed

  const targetHome = mkdtempSync(join(tmpdir(), `nioma-r23-bench-target-${name}-`))
  const targetRoot = join(targetHome, 'encrypted-experiment')
  const targetProvider = new FileKeyProvider({
    dataDir: join(targetRoot, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', randomBytes(32)),
    namespace: 'experiment',
  })
  const restoreStart = Date.now()
  const restored = restoreExperimentRecoveryArchive({
    archiveFile: archive,
    passphrase: 'r23-benchmark-passphrase',
    rootDir: targetRoot,
    provider: targetProvider,
    now,
  })
  const restoreMs = Date.now() - restoreStart
  const rssAfterRestore = rssBytes()
  const heapAfterRestore = process.memoryUsage().heapUsed
  const peakRss = Math.max(rssAfterExport, rssAfterRestore)
  const peakDeltaRss = Math.max(1, peakRss - baselineRss)
  const heapPeak = Math.max(heapAfterExport, heapAfterRestore)
  const restoredRootBytes = dirSize(targetRoot)
  const stagingLeft = readdirSync(targetHome).filter((n) => n.includes('.restore-staging-')).length
  const archiveBytes = exportResult!.bytes
  const result: ScenarioResult = {
    name,
    ok: true,
    sessions: seeded.sessions,
    attachments: seeded.attachments,
    piTranscripts: seeded.piTranscripts,
    sourcePayloadBytes: seeded.sourcePayloadBytes,
    archiveBytes,
    archiveFileCount: exportResult!.fileCount,
    setupMs,
    exportMs,
    restoreMs,
    totalMs: Date.now() - started,
    rssBeforeMB: Math.round(baselineRss / MB),
    rssAfterExportMB: Math.round(rssAfterExport / MB),
    rssAfterRestoreMB: Math.round(rssAfterRestore / MB),
    peakRssMB: Math.round(peakRss / MB),
    heapUsedPeakMB: Math.round(heapPeak / MB),
    memoryAmplificationVsArchive: Number((peakDeltaRss / Math.max(1, archiveBytes)).toFixed(2)),
    memoryAmplificationVsPayload: Number((peakDeltaRss / Math.max(1, seeded.sourcePayloadBytes)).toFixed(2)),
    rssDeltaPeakMB: Math.round(peakDeltaRss / MB),
    heapAmplificationVsArchive: Number((heapPeak / Math.max(1, archiveBytes)).toFixed(2)),
    restoredRootBytes,
    tempStagingDirsLeft: stagingLeft,
    fdBefore,
    fdAfter: fdCount(),
    blockingMs: exportMs,
    ...(concurrentNote ? { notes: `attempts=${attempts};${concurrentNote}` } : {}),
  }
  // 验证恢复后关键对象可读（基准同时确认正确性）
  const verifyBundle = createEncryptedExperimentStorage({
    rootDir: targetRoot,
    provider: targetProvider,
    now,
  })
  const metaState = verifyBundle.metaPersistence.readState?.()
  if (!metaState || metaState.kind !== 'ok') {
    result.ok = false
    result.error = '恢复后元数据不可读'
  }
  try {
    verifyBundle.storage.close?.()
  } catch {
    /* ignore */
  }
  rmSync(install.home, { recursive: true, force: true })
  rmSync(targetHome, { recursive: true, force: true })
  return result
}

async function seedSimple(
  install: ReturnType<typeof makeInstall>,
  sessionCount: number,
  attachmentCount: number,
  attachmentBytes: number,
): Promise<{ sessions: number; attachments: number; piTranscripts: number; sourcePayloadBytes: number }> {
  const store = install.bundle.projectStoreFactory(install.home)
  const project = store.createProject({ name: 'R23_BENCH', root: install.home })
  const payload = Buffer.alloc(attachmentBytes, 'B')
  let payloadBytes = 0
  for (let i = 0; i < sessionCount; i += 1) {
    const id = `bench-s-${i}`
    store.createSession({
      projectId: project.id,
      id,
      title: `bench-${i}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    install.bundle.taskPersistence.write(id, {
      sessionId: id,
      items: [{ id: 't1', text: `task-${i}`, done: false }],
      updatedAt: 1,
    } as never)
    install.bundle.sessionLog.appendRawEvents(id, [
      { type: 'turn/start', sessionId: id, turnId: 't1', at: 1 },
      { type: 'turn/end', sessionId: id, turnId: 't1', at: 2, text: `answer-${i}` },
    ])
  }
  if (attachmentCount > 0) {
    const sessionId = 'bench-s-0'
    const items = []
    for (let j = 0; j < attachmentCount; j += 1) {
      const aid = `att-${j}`
      install.bundle.attachmentsPersistence.writeBlob(sessionId, aid, payload)
      payloadBytes += payload.length
      items.push({
        id: aid,
        name: `file-${j}.bin`,
        mimeType: 'application/octet-stream',
        size: payload.length,
        kind: 'file',
        source: 'upload',
        createdAt: 1,
      })
    }
    install.bundle.attachmentsPersistence.writeMetadata(sessionId, { version: 1, items } as never)
  }
  return {
    sessions: sessionCount,
    attachments: attachmentCount,
    piTranscripts: 0,
    sourcePayloadBytes: payloadBytes,
  }
}

const results: ScenarioResult[] = []
const startedAt = new Date().toISOString()
const only = process.env.R23_BENCH_ONLY

async function maybe(name: string, fn: () => Promise<ScenarioResult>): Promise<void> {
  if (only && !name.includes(only)) return
  process.stderr.write(`[bench] start ${name}\n`)
  try {
    const result = await fn()
    results.push(result)
    process.stderr.write(
      `[bench] done ${name} export=${result.exportMs}ms restore=${result.restoreMs}ms archive=${(result.archiveBytes / MB).toFixed(1)}MB peakRss=${result.peakRssMB}MB amp=${result.memoryAmplificationVsArchive}x\n`,
    )
  } catch (error) {
    results.push({
      name,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      sessions: 0,
      attachments: 0,
      piTranscripts: 0,
      sourcePayloadBytes: 0,
      archiveBytes: 0,
      archiveFileCount: 0,
      setupMs: 0,
      exportMs: 0,
      restoreMs: 0,
      totalMs: 0,
      rssBeforeMB: 0,
      rssAfterExportMB: 0,
      rssAfterRestoreMB: 0,
      peakRssMB: 0,
      heapUsedPeakMB: 0,
      memoryAmplificationVsArchive: 0,
      memoryAmplificationVsPayload: 0,
      rssDeltaPeakMB: 0,
      heapAmplificationVsArchive: 0,
      restoredRootBytes: 0,
      tempStagingDirsLeft: 0,
      fdBefore: 0,
      fdAfter: 0,
      blockingMs: 0,
    })
    process.stderr.write(`[bench] FAIL ${name}: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

await maybe('100-sessions', () =>
  runScenario('100-sessions', (install) => seedSimple(install, 100, 10, 2048)),
)
await maybe('1000-sessions', () =>
  runScenario('1000-sessions', (install) => seedSimple(install, 1000, 20, 1024)),
)
await maybe('many-small-attachments', () =>
  runScenario('many-small-attachments', (install) => seedSimple(install, 5, 500, 4096)),
)
await maybe('100MB-data', () =>
  runScenario('100MB-data', (install) => seedSimple(install, 10, 100, 1 * MB)),
)
await maybe('many-pi-transcripts', () =>
  runScenario('many-pi-transcripts', (install) => {
    const seeded = seedSimple(install, 100, 0, 0)
    const store = new EncryptedPiTranscriptStore({
      rootDir: install.root,
      provider: install.provider,
      now,
    })
    for (let i = 0; i < 100; i += 1) {
      const sid = `bench-s-${i}`
      const entries = Array.from({ length: 30 }, (_, idx) => ({
        type: 'message',
        id: `m-${idx}`,
        parentId: idx === 0 ? null : `m-${idx - 1}`,
        timestamp: String(idx),
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `transcript-${i}-${idx}`,
      }))
      store.writeNewTranscript(
        sid,
        { type: 'session', id: sid, cwd: '/tmp/bench' } as never,
        entries as never,
      )
    }
    return { ...seeded, piTranscripts: 100 }
  }),
)
await maybe('concurrent-writes-during-backup', () =>
  runScenario(
    'concurrent-writes-during-backup',
    (install) => {
      const seeded = seedSimple(install, 5, 2, 4096)
      // 被并发写入的会话必须存在于项目元数据
      const store = install.bundle.projectStoreFactory(install.home)
      const project = store.listProjects()[0]!
      store.createSession({
        projectId: project.id,
        id: 'concurrent-session',
        title: 'concurrent',
        channelId: '',
        modelId: '',
        mode: 'agent',
      })
      return { ...seeded, sessions: seeded.sessions + 1 }
    },
    { concurrentWriter: true },
  ),
)
if (process.env.R23_BENCH_INCLUDE_500MB === '1') {
  await maybe('500MB-data', () =>
    runScenario('500MB-data', (install) => seedSimple(install, 20, 500, 1 * MB)),
  )
}

const output = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  bun: typeof Bun !== 'undefined' ? Bun.version : null,
  include500MB: process.env.R23_BENCH_INCLUDE_500MB === '1',
  results,
}
process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
