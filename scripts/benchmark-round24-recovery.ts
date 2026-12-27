/**
 * 第二十四轮备份/恢复性能与资源基准（有界流式流水线）。
 *
 * 用法：
 *   bun run scripts/benchmark-round24-recovery.ts
 *   R24_INCLUDE_1GB=1 bun run scripts/benchmark-round24-recovery.ts
 *   R24_BENCH_ONLY=500MB-data bun run scripts/benchmark-round24-recovery.ts
 *
 * 每个场景在独立子进程中运行，只使用临时目录与合成数据；所有临时目录结束后清理。
 */
import { randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from '../apps/desktop/src/main/storage/experiment-recovery'
import { EncryptedPiTranscriptStore } from '../apps/desktop/src/main/storage/pi-session-encryption'
import type { BackupTaskSnapshot } from '../packages/protocol/src/backup-task'

const MB = 1024 * 1024
const now = () => 1_700_000_000_000
const PASSPHRASE = 'r24-benchmark-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'
const scenarioName = process.env.R24_BENCH_SCENARIO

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
      try {
        if (entry.isDirectory()) walk(full)
        else total += statSync(full).size
      } catch {
        /* 竞态忽略 */
      }
    }
  }
  walk(path)
  return total
}

interface Install {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
}

function makeInstall(prefix: string, rootKey: Buffer): Install {
  const home = mkdtempSync(join(tmpdir(), prefix))
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

function addSession(
  install: Install,
  projectId: string,
  id: string,
  title: string,
): void {
  install.bundle.projectStoreFactory(install.home).createSession({
    projectId,
    id,
    title,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
}

function writeAttachments(
  install: Install,
  sessionId: string,
  specs: Array<{ id: string; size: number }>,
  payloadFor: (size: number) => Buffer,
): number {
  const items = []
  let total = 0
  for (const spec of specs) {
    const data = payloadFor(spec.size)
    install.bundle.attachmentsPersistence.writeBlob(sessionId, spec.id, data)
    total += data.length
    items.push({
      id: spec.id,
      name: `${spec.id}.bin`,
      mimeType: 'application/octet-stream',
      size: data.length,
      kind: 'file',
      source: 'upload',
      createdAt: 1,
    })
  }
  install.bundle.attachmentsPersistence.writeMetadata(sessionId, { version: 1, items } as never)
  return total
}

interface SeedResult {
  sessions: number
  attachments: number
  piTranscripts: number
  sourcePayloadBytes: number
  projectId: string
  sessionId: string
}

function seedScenario(install: Install, name: string): SeedResult {
  const store = install.bundle.projectStoreFactory(install.home)
  const project = store.createProject({ name: `R24_BENCH_${name}`, root: install.home })
  const projectId = project.id
  let sessions = 0
  let attachments = 0
  let piTranscripts = 0
  let sourcePayloadBytes = 0
  const payloadCache = new Map<number, Buffer>()
  const payloadFor = (size: number): Buffer => {
    let buf = payloadCache.get(size)
    if (!buf) {
      buf = Buffer.alloc(size, 0x42)
      payloadCache.set(size, buf)
    }
    return buf
  }
  const basicSessions = (count: number, prefix: string, taskCount = 1, eventCount = 2): void => {
    for (let i = 0; i < count; i += 1) {
      const id = `${prefix}-${i}`
      addSession(install, projectId, id, `${prefix}-${i}`)
      sessions += 1
      const tasks = Array.from({ length: taskCount }, (_, k) => ({
        id: `t-${k}`,
        text: `task-${i}-${k}`,
        done: false,
      }))
      install.bundle.taskPersistence.write(id, {
        sessionId: id,
        items: tasks,
        updatedAt: 1,
      } as never)
      const events = Array.from({ length: eventCount }, (_, k) => ({
        type: 'turn/event',
        sessionId: id,
        seq: k,
        at: k,
        text: `message-${i}-${k}`,
      }))
      install.bundle.sessionLog.appendRawEvents(id, events)
    }
  }

  if (name === '100MB-data') {
    basicSessions(10, 's', 1, 2)
    for (let s = 0; s < 10; s += 1) {
      const specs = Array.from({ length: 10 }, (_, k) => ({ id: `a-${s}-${k}`, size: 1 * MB }))
      sourcePayloadBytes += writeAttachments(install, `s-${s}`, specs, payloadFor)
      attachments += specs.length
    }
  } else if (name === '500MB-data') {
    basicSessions(20, 's', 1, 2)
    for (let s = 0; s < 20; s += 1) {
      const specs = Array.from({ length: 25 }, (_, k) => ({ id: `a-${s}-${k}`, size: 1 * MB }))
      sourcePayloadBytes += writeAttachments(install, `s-${s}`, specs, payloadFor)
      attachments += specs.length
    }
  } else if (name === '1000MB-data') {
    basicSessions(50, 's', 1, 2)
    for (let s = 0; s < 50; s += 1) {
      const specs = Array.from({ length: 20 }, (_, k) => ({ id: `a-${s}-${k}`, size: 1 * MB }))
      sourcePayloadBytes += writeAttachments(install, `s-${s}`, specs, payloadFor)
      attachments += specs.length
    }
  } else if (name === 'many-small-files') {
    basicSessions(200, 'small', 1, 4)
    for (let s = 0; s < 200; s += 1) {
      const specs = Array.from({ length: 8 }, (_, k) => ({ id: `a-${s}-${k}`, size: 4096 }))
      sourcePayloadBytes += writeAttachments(install, `small-${s}`, specs, payloadFor)
      attachments += specs.length
    }
  } else if (name === 'few-large-attachments') {
    basicSessions(2, 'large', 1, 2)
    const specs = Array.from({ length: 4 }, (_, k) => ({ id: `large-${k}`, size: 32 * MB }))
    sourcePayloadBytes += writeAttachments(install, 'large-0', specs, payloadFor)
    attachments += specs.length
  } else if (name === 'many-chats') {
    for (let s = 0; s < 40; s += 1) {
      const id = `chat-${s}`
      addSession(install, projectId, id, id)
      sessions += 1
      const events = Array.from({ length: 500 }, (_, k) => ({
        type: 'message',
        id: `m-${s}-${k}`,
        sessionId: id,
        role: k % 2 === 0 ? 'user' : 'assistant',
        text: `chat-${s}-${k}-` + 'x'.repeat(180),
      }))
      install.bundle.sessionLog.appendRawEvents(id, events)
    }
  } else if (name === 'long-pi-transcript') {
    basicSessions(2, 'pi', 1, 2)
    const transcript = new EncryptedPiTranscriptStore({
      rootDir: install.root,
      provider: install.provider,
      now,
    })
    const entries = Array.from({ length: 3000 }, (_, i) => ({
      type: 'message',
      id: `e-${i}`,
      parentId: i === 0 ? null : `e-${i - 1}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `transcript-${i}-` + 'y'.repeat(120),
    }))
    transcript.writeNewTranscript('pi-0', { type: 'session', id: 'pi-0', cwd: '/tmp' } as never, entries as never)
    piTranscripts += 1
    sourcePayloadBytes += 0
  } else if (name === '1000-sessions') {
    basicSessions(1000, 'sess', 2, 4)
  } else if (name === 'concurrent-writes') {
    basicSessions(20, 'conc', 2, 8)
    for (let s = 0; s < 20; s += 1) {
      const specs = Array.from({ length: 4 }, (_, k) => ({ id: `c-${s}-${k}`, size: 256 * 1024 }))
      sourcePayloadBytes += writeAttachments(install, `conc-${s}`, specs, payloadFor)
      attachments += specs.length
    }
  } else {
    throw new Error(`unknown scenario ${name}`)
  }
  return {
    sessions,
    attachments,
    piTranscripts,
    sourcePayloadBytes,
    projectId,
    sessionId: sessions > 0 ? (name === 'many-chats' ? 'chat-0' : name === '1000-sessions' ? 'sess-0' : name === 'long-pi-transcript' ? 'pi-0' : `${name === '500MB-data' ? 's' : name === '100MB-data' ? 's' : name === '1000MB-data' ? 's' : name === 'many-small-files' ? 'small' : name === 'few-large-attachments' ? 'large' : 'conc'}-0`) : '',
  }
}

async function runScenarioInChild(name: string): Promise<void> {
  const rootKey = randomBytes(32)
  const install = makeInstall(`nioma-r24-bench-${name}-`, rootKey)
  const seeded = seedScenario(install, name)
  try {
    install.bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  const archive = join(install.home, 'recovery.niomabak')
  const samples = {
    peakRssBytes: 0,
    peakHeapUsedBytes: 0,
    peakExternalBytes: 0,
    peakFd: 0,
    peakTempDiskBytes: 0,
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
  const baseFd = fdCount()
  let exportMs = 0
  let restoreMs = 0
  let archiveBytes = 0
  let fileCount = 0
  let restoredFiles = 0
  let attempts = 0
  let concurrentNote = ''
  let writer: ReturnType<typeof spawn> | null = null
  if (name === 'concurrent-writes') {
    writer = spawn(
      'bun',
      [
        'run',
        join(__dirname, 'lib', 'round23-concurrent-writer.ts'),
        install.root,
        rootKey.toString('hex'),
        seeded.sessionId,
        '1200',
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    )
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  const runExport = (): void => {
    const started = Date.now()
    const result = exportExperimentRecoveryArchive({
      rootDir: install.root,
      provider: install.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
      progress(p) {
        sample()
        if (p.phase === 'export-writing-archive' && p.totalFiles !== undefined) {
          // 采样临时归档文件（未重命名前）大小
          const dir = install.home
          let tmp = 0
          for (const entry of readdirSync(dir)) {
            if (!entry.includes('.partial-')) continue
            try {
              tmp += statSync(join(dir, entry)).size
            } catch {
              /* ignore */
            }
          }
          if (tmp > samples.peakTempDiskBytes) samples.peakTempDiskBytes = tmp
        }
      },
    })
    exportMs = Date.now() - started
    archiveBytes = result.bytes
    fileCount = result.fileCount
  }
  let exportFailed: unknown = null
  for (attempts = 1; attempts <= 4; attempts += 1) {
    try {
      runExport()
      exportFailed = null
      break
    } catch (error) {
      exportFailed = error
      concurrentNote += `${attempts}:${error instanceof Error ? error.message : String(error)};`
      exportMs = 0
      if (attempts < 4) await new Promise((resolve) => setTimeout(resolve, 120))
    }
  }
  sample()
  if (writer) {
    writer.kill('SIGKILL')
    await new Promise((resolve) => writer?.once('exit', resolve))
  }
  const rssAfterExport = process.memoryUsage().rss
  const targetKey = randomBytes(32)
  const targetHome = mkdtempSync(join(tmpdir(), `nioma-r24-bench-target-${name}-`))
  const targetRoot = join(targetHome, 'encrypted-experiment')
  const targetProvider = new FileKeyProvider({
    dataDir: join(targetRoot, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, targetKey),
    namespace: 'experiment',
  })
  let restoredSessions = 0
  if (exportFailed === null) {
    const restoreStarted = Date.now()
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetRoot,
      provider: targetProvider,
      now,
      progress(p) {
        sample()
        if (p.phase === 'restore-staging' && p.processedFiles === p.totalFiles) {
          const homeSize = dirSize(targetHome)
          if (homeSize > samples.peakTempDiskBytes) samples.peakTempDiskBytes = homeSize
        }
      },
    })
    restoreMs = Date.now() - restoreStarted
    restoredFiles = restored.restoredFiles
    sample()
    // 校验恢复后可读
    const verifyBundle = createEncryptedExperimentStorage({
      rootDir: targetRoot,
      provider: targetProvider,
      now,
    })
    restoredSessions = verifyBundle.projectStoreFactory(targetHome).listAllSessions().length
    verifyBundle.storage.close?.()
  }
  const rssAfterRestore = process.memoryUsage().rss
  const resource = process.resourceUsage()
  const mem = process.memoryUsage()
  const outcome = exportFailed === null ? 'consistent-snapshot' : 'explicit-source-changed'
  const result = {
    name,
    ok: true,
    sessions: seeded.sessions,
    restoredSessions,
    attachments: seeded.attachments,
    piTranscripts: seeded.piTranscripts,
    sourcePayloadBytes: seeded.sourcePayloadBytes,
    archiveBytes,
    fileCount,
    restoredFiles,
    baselineRssMB: Math.round(baselineRss / MB),
    rssAfterExportMB: Math.round(rssAfterExport / MB),
    rssAfterRestoreMB: Math.round(rssAfterRestore / MB),
    sampledPeakRssMB: Math.round(Math.max(samples.peakRssBytes, mem.rss) / MB),
    incrementalRssMB: Math.round(Math.max(0, samples.peakRssBytes - baselineRss) / MB),
    maxRssResourceUsageMB: Math.round((resource.maxRSS * 1024) / MB),
    heapUsedPeakMB: Math.round(samples.peakHeapUsedBytes / MB),
    externalPeakMB: Math.round(samples.peakExternalBytes / MB),
    fdBase: baseFd,
    fdPeak: samples.peakFd,
    fdAfter: fdCount(),
    tempDiskPeakMB: Math.round(samples.peakTempDiskBytes / MB),
    exportMs,
    restoreMs,
    totalMs: exportMs + restoreMs,
    exportThroughputMBps: exportMs > 0 ? Number((seeded.sourcePayloadBytes / MB / (exportMs / 1000)).toFixed(1)) : 0,
    restoreThroughputMBps: restoreMs > 0 ? Number((seeded.sourcePayloadBytes / MB / (restoreMs / 1000)).toFixed(1)) : 0,
    attempts: Math.min(attempts, 4),
    outcome,
    ...(concurrentNote ? { notes: concurrentNote } : {}),
  }
  rmSync(install.home, { recursive: true, force: true })
  rmSync(targetHome, { recursive: true, force: true })
  process.stdout.write(`${JSON.stringify(result)}\n`)
}

interface ChildResult {
  name: string
  ok: boolean
  error?: string
  [key: string]: unknown
}

function runChildScenario(name: string): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = spawn('bun', ['run', __filename], {
      env: { ...process.env, R24_BENCH_SCENARIO: name },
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
          const parsed = JSON.parse(line) as ChildResult
          resolve(parsed)
          return
        } catch {
          /* 继续向上找 */
        }
      }
      resolve({
        name,
        ok: false,
        error: `child exit ${code}: ${stderr.slice(-500) || stdout.slice(-500)}`,
      })
    })
  })
}

interface BackgroundPhaseMetrics {
  p95Ms: number
  p99Ms: number
  maxMs: number
  ipcBytes: number
  samples: number
  taskStatus: string
  error?: { code: string; message: string }
}
async function measureBackgroundEventLoop(): Promise<{
  export: BackgroundPhaseMetrics
  restore: BackgroundPhaseMetrics
}> {
  // 在主进程侧使用真实后台任务管理器（独立子进程执行），测量事件循环延迟与 IPC 字节数。
  const { BackupTaskManager } = await import('../apps/desktop/src/main/storage/backup-task-manager')
  const rootKey = randomBytes(32)
  const install = makeInstall('nioma-r24-bench-bg-', rootKey)
  seedScenario(install, '100MB-data')
  try {
    install.bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  const archive = join(install.home, 'bg.niomabak')
  const entry = join(__dirname, '..', 'apps', 'desktop', 'src', 'runtime', 'backup-task.ts')
  const bunBin = process.env.NIOMA_BUN_BIN ?? 'bun'
  const { createInterface } = await import('node:readline')
  let ipcBytes = 0
  const spawner = ({ spec }: { taskId: string; spec: { kind: 'export' | 'restore'; rootDir: string; archiveFile: string; passphrase: string; keyringAccount: string; rootKeyHex: string }; cancelFile: string }) => {
    void spec
    const child = spawn(bunBin, ['run', entry], { stdio: ['pipe', 'pipe', 'ignore'] })
    const messageHandlers: Array<(m: unknown) => void> = []
    const exitHandlers: Array<(code: number | null) => void> = []
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      if (!line.trim().startsWith('{')) return
      try {
        const parsed = JSON.parse(line) as unknown
        ipcBytes += line.length
        for (const handler of messageHandlers) handler(parsed)
      } catch {
        /* ignore */
      }
    })
    child.on('exit', (code) => {
      for (const handler of exitHandlers) handler(code)
    })
    return {
      send(message: unknown) {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      },
      onMessage(handler: (m: unknown) => void) {
        messageHandlers.push(handler)
      },
      onExit(handler: (code: number | null) => void) {
        exitHandlers.push(handler)
      },
      kill() {
        child.kill('SIGKILL')
      },
    }
  }
  const manager = new BackupTaskManager({ spawn: spawner as never, now })
  const lags: number[] = []
  let expected = Date.now() + 5
  const timer = setInterval(() => {
    const nowMs = Date.now()
    lags.push(Math.max(0, nowMs - expected))
    expected = nowMs + 5
  }, 5)
  const waitTask = async (taskId: string): Promise<BackupTaskSnapshot | null> => {
    const deadline = Date.now() + 120_000
    for (;;) {
      const snap = manager.get(taskId)
      if (!snap) return null
      if (snap.status === 'succeeded' || snap.status === 'failed' || snap.status === 'canceled') return snap
      if (Date.now() > deadline) return snap
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const summarize = (taskSnap: BackupTaskSnapshot | null, taskLags: number[], bytes: number) => {
    const sorted = [...taskLags].sort((a, b) => a - b)
    const pct = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
    return {
      p95Ms: pct(0.95),
      p99Ms: pct(0.99),
      maxMs: sorted[sorted.length - 1] ?? 0,
      ipcBytes: bytes,
      samples: taskLags.length,
      taskStatus: taskSnap?.status ?? 'missing',
      ...(taskSnap?.error ? { error: taskSnap.error } : {}),
    }
  }
  const targetKey = randomBytes(32)
  const targetHome = mkdtempSync(join(tmpdir(), 'nioma-r24-bench-bg-target-'))
  const targetRoot = join(targetHome, 'encrypted-experiment')
  try {
    const exportStartIpc = ipcBytes
    const exportLags: number[] = []
    const exportStarted = manager.start('export', {
      kind: 'export',
      rootDir: install.root,
      archiveFile: archive,
      passphrase: PASSPHRASE,
      keyringAccount: ACCOUNT,
      rootKeyHex: rootKey.toString('hex'),
    })
    lags.length = 0
    const exportSnap = await waitTask(exportStarted.taskId)
    exportLags.push(...lags)
    const exportIpc = ipcBytes - exportStartIpc
    lags.length = 0
    const restoreStartIpc = ipcBytes
    const restoreStarted = manager.start('restore', {
      kind: 'restore',
      rootDir: targetRoot,
      archiveFile: archive,
      passphrase: PASSPHRASE,
      keyringAccount: ACCOUNT,
      rootKeyHex: targetKey.toString('hex'),
    })
    const restoreSnap = await waitTask(restoreStarted.taskId)
    const restoreLags = [...lags]
    const restoreIpc = ipcBytes - restoreStartIpc
    return {
      export: summarize(exportSnap, exportLags, exportIpc),
      restore: summarize(restoreSnap, restoreLags, restoreIpc),
    }
  } finally {
    clearInterval(timer)
    manager.dispose()
    rmSync(install.home, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  if (scenarioName) {
    await runScenarioInChild(scenarioName)
    return
  }
  const only = process.env.R24_BENCH_ONLY
  const scenarios = [
    '100MB-data',
    '500MB-data',
    ...(process.env.R24_INCLUDE_1GB === '1' ? ['1000MB-data'] : []),
    'many-small-files',
    'few-large-attachments',
    'many-chats',
    'long-pi-transcript',
    '1000-sessions',
    'concurrent-writes',
  ].filter((name) => !only || name === only)
  const results: ChildResult[] = []
  for (const name of scenarios) {
    process.stdout.write(`[bench24] start ${name}\n`)
    const result = await runChildScenario(name)
    results.push(result)
    process.stdout.write(
      `[bench24] done ${name} ok=${result.ok} ${
        result.ok
          ? `export=${result.exportMs}ms restore=${result.restoreMs}ms peakRss=${result.sampledPeakRssMB}MB incRss=${result.incrementalRssMB}MB`
          : `error=${result.error}`
      }\n`,
    )
  }
  let background: Awaited<ReturnType<typeof measureBackgroundEventLoop>> | null = null
  if (!only || only === 'background-event-loop') {
    process.stdout.write('[bench24] start background-event-loop (100MB)\n')
    background = await measureBackgroundEventLoop()
    process.stdout.write(`[bench24] done background-event-loop ${JSON.stringify(background)}\n`)
  }
  const output = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    bun: spawnSync('bun', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    include1GB: process.env.R24_INCLUDE_1GB === '1',
    results,
    background,
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
}

void main()
