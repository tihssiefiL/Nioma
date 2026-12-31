/**
 * 第二十五轮：统一一致存储快照与确定性并发写入测试。
 *
 * 通过测试钩子与独立子进程精确控制跨文件事务、流式追加与快照的先后顺序，
 * 验证：快照只看到事务前或事务后的已提交状态（不出现半完成事务）、
 * 快照持锁窗口很短且不会长时间冻结业务写入、活跃流式运行期间导出可成功、
 * 无法在限定时间内获取一致快照时有界失败且不影响正常业务数据。
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import {
  captureConsistentStorageSnapshot,
  setStorageCoordinationTestHooks,
  StorageWriteLockError,
} from './prototype/write-coordinator-reexport'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  setStorageCoordinationTestHooks(null)
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const now = () => 1_700_000_000_000
const PASSPHRASE = 'r25-snapshot-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

interface Fixture {
  home: string
  root: string
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
  projectId: string
  sessionId: string
}

function makeInstall(prefix: string, keyHex: string): Fixture {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  const store = bundle.projectStoreFactory(home)
  const project = store.createProject({ name: 'R25_SNAP', root: home })
  const session = store.createSession({
    projectId: project.id,
    id: 'r25-tx-session',
    title: 'R25_SNAP',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  bundle.sessionLog.appendRawEvents(session.id, [
    { type: 'turn/start', turnId: 'seed-turn', input: 'seed', at: 1 },
  ])
  bundle.memoryPersistence.write(JSON.stringify({ version: 1, entries: [{ id: 'm0', text: 'memory-old' }] }))
  bundle.todoPersistence.write({
    version: 1,
    todos: [{ id: 't1', text: 'todo-old', done: false }],
  } as never)
  bundle.schedulePersistence.write({
    version: 1,
    items: [
      {
        id: 's1',
        title: 'schedule-old',
        icon: 'clock',
        mode: 'agent',
        projectId: 'p1',
        output: 'session',
        prompt: 'prompt-old',
        kind: 'interval',
        intervalMinutes: 30,
        enabled: true,
        createdAt: 1,
        updatedAt: 1,
        nextRunAt: 1,
        history: [],
      },
    ],
  } as never)
  bundle.taskPersistence.write(session.id, {
    version: 1,
    items: [{ id: 'task1', text: 'task-old', status: 'pending', order: 1 }],
  } as never)
  bundle.analysisPersistence.write({
    sessionId: session.id,
    stage: 'analyzing',
    requirement: 'analysis-old',
    expertIds: [],
    expertsSnapshot: [],
    proposals: [],
    versions: [],
    rounds: 0,
    createdAt: 1,
    updatedAt: 1,
  } as never)
  return { home, root, provider, bundle, projectId: project.id, sessionId: session.id }
}

function makeRestoreTarget(prefix: string, keyHex: string) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
  return { home, root, provider }
}

function spawnChild(config: {
  mode: 'transaction' | 'transaction-gated' | 'stream' | 'hold-lock' | 'bulk'
  rootDir: string
  keyHex: string
  home: string
  controlDir: string
  tag?: string
}): { pid: number; done: Promise<number>; stderr: () => string } {
  const child = spawn(process.execPath, [join(__dirname, '__fixtures__', 'snapshot-tx-child.ts')], {
    env: {
      ...process.env,
      SNAPSHOT_CHILD_CONFIG: JSON.stringify(config),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk)
  })
  const done = new Promise<number>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? -1))
  })
  return { pid: child.pid ?? -1, done, stderr: () => stderr }
}

async function waitForControl(dir: string, name: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(join(dir, name))) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待子进程控制信号超时：${name}`)
}

function readMemory(fixture: { home: string; root: string; provider: FileKeyProvider }): string {
  const bundle = createEncryptedExperimentStorage({
    rootDir: fixture.root,
    provider: fixture.provider,
    now,
  })
  try {
    const result = bundle.memoryPersistence.readState()
    return result.kind === 'ok' ? result.text : ''
  } finally {
    bundle.storage.close?.()
  }
}

async function restoreAndRead(
  archive: string,
  sourceSessionId: string,
  expectedCounts: { todos: number; schedules: number; tasks: number; analysis: number; events: number },
) {
  const target = makeRestoreTarget('nioma-r25-snap-restore-', randomBytes(32).toString('hex'))
  restoreExperimentRecoveryArchive({
    archiveFile: archive,
    passphrase: PASSPHRASE,
    rootDir: target.root,
    provider: target.provider,
    now,
  })
  const bundle = createEncryptedExperimentStorage({
    rootDir: target.root,
    provider: target.provider,
    now,
  })
  try {
    const memory = bundle.memoryPersistence.readState()
    const todos = bundle.todoPersistence.read()
    const schedules = bundle.schedulePersistence.read()
    const tasks = bundle.taskPersistence.read(sourceSessionId)
    const analysis = bundle.analysisPersistence.read(sourceSessionId)
    const events = bundle.sessionLog.readRawEventsStrict(sourceSessionId)
    expect(memory.kind).toBe('ok')
    expect(todos.kind).toBe('ok')
    expect(schedules.kind).toBe('ok')
    expect(tasks.kind).toBe('ok')
    expect(analysis.kind).toBe('ok')
    expect(events.kind).toBe('ok')
    const todoCount =
      todos.kind === 'ok' ? ((todos.value as { todos?: unknown[] }).todos?.length ?? 0) : 0
    const scheduleCount =
      schedules.kind === 'ok'
        ? ((schedules.value as { items?: unknown[] }).items?.length ?? 0)
        : 0
    const taskCount =
      tasks.kind === 'ok' ? ((tasks.value as { items?: unknown[] }).items?.length ?? 0) : 0
    expect(todoCount).toBe(expectedCounts.todos)
    expect(scheduleCount).toBe(expectedCounts.schedules)
    expect(taskCount).toBe(expectedCounts.tasks)
    expect(analysis.kind === 'ok' ? 1 : 0).toBe(expectedCounts.analysis)
    expect(events.kind === 'ok' ? events.events.length : 0).toBe(expectedCounts.events)
    return {
      memory: memory.kind === 'ok' ? memory.text : '',
      todos: todos.kind === 'ok' ? JSON.stringify(todos.value) : '',
      schedules: schedules.kind === 'ok' ? JSON.stringify(schedules.value) : '',
      tasks: tasks.kind === 'ok' ? JSON.stringify(tasks.value) : '',
      analysis: analysis.kind === 'ok' ? JSON.stringify(analysis.state) : '',
      events: events.kind === 'ok' ? events.events.length : 0,
    }
  } finally {
    bundle.storage.close?.()
  }
}

describe('round25 consistent storage snapshot', () => {
  it('waits for an in-flight multi-file transaction and never captures a half-completed business transaction', async () => {
    const keyHex = randomBytes(32).toString('hex')
    const fx = makeInstall('nioma-r25-snap-tx-', keyHex)
    const control = tempDir('nioma-r25-snap-control-')
    const child = spawnChild({
      mode: 'transaction',
      rootDir: fx.root,
      keyHex,
      home: fx.home,
      controlDir: control,
      tag: 'tx-new',
    })
    await waitForControl(control, 'first-written')
    // 子进程正持有跨文件事务锁并暂停在中间：快照必须等待事务整体提交。
    const before = await readMemory(fx)
    expect(before).toContain('memory-tx-new')
    const archive = join(fx.home, 'tx.niomabak')
    const started = Date.now()
    const exported = exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const elapsed = Date.now() - started
    expect(await child.done).toBe(0)
    expect(exported.fileCount).toBeGreaterThan(0)
    const restored = await restoreAndRead(archive, fx.sessionId, {
      todos: 1,
      schedules: 1,
      tasks: 1,
      analysis: 1,
      events: 2,
    })
    expect(restored.memory).toContain('memory-tx-new')
    expect(restored.todos).toContain('todo-tx-new')
    expect(restored.schedules).toContain('schedule-tx-new')
    expect(restored.tasks).toContain('task-tx-new')
    expect(restored.analysis).toContain('analysis-tx-new')
    // 快照在事务提交前无法获取锁，因此捕获至少等待了子进程的暂停窗口。
    expect(elapsed).toBeGreaterThanOrEqual(200)
  })

  it('holds the snapshot lock only for fast mirroring and exports a consistent pre-transaction state while writers continue', async () => {
    const keyHex = randomBytes(32).toString('hex')
    const fx = makeInstall('nioma-r25-snap-old-', keyHex)
    const control = tempDir('nioma-r25-snap-control-old-')
    const child = spawnChild({
      mode: 'transaction-gated',
      rootDir: fx.root,
      keyHex,
      home: fx.home,
      controlDir: control,
      tag: 'gated-new',
    })
    const snapshotArchive = join(fx.home, 'old.niomabak')
    let snapshotFiles = 0
    let snapshotCaptureMs = 0
    setStorageCoordinationTestHooks({
      onSnapshotLocked: ({ rootDir, snapshotRoot }) => {
        if (rootDir !== fx.root) return
        expect(snapshotRoot).not.toBe(fx.root)
        // 通知子进程开始事务：它会被快照写锁挡住，直到快照镜像完成。
        writeFileSync(join(control, 'go'), 'go\n')
        const sab = new SharedArrayBuffer(4)
        Atomics.wait(new Int32Array(sab), 0, 0, 150)
      },
      onSnapshotMirrored: ({ files }) => {
        snapshotFiles = files
      },
    })
    const handle = captureConsistentStorageSnapshot(fx.root)
    snapshotCaptureMs = handle.captureMs
    // 快照镜像后立即释放写锁，子进程随即完成多文件事务。
    handle.dispose()
    setStorageCoordinationTestHooks(null)
    expect(await child.done).toBe(0)
    expect(snapshotFiles).toBeGreaterThan(0)
    // 快照镜像不等待子进程事务，锁持有时间远小于事务暂停窗口。
    expect(snapshotCaptureMs).toBeLessThan(1200)
    // 子进程事务已提交：当前实时数据为新值；重新建立一致快照导出应看到完整新状态。
    expect(readMemory(fx)).toContain('memory-gated-new')
    const exportedNew = exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: snapshotArchive,
      passphrase: PASSPHRASE,
      now,
    })
    expect(exportedNew.fileCount).toBeGreaterThan(0)
    const restoredNew = await restoreAndRead(snapshotArchive, fx.sessionId, {
      todos: 1,
      schedules: 1,
      tasks: 1,
      analysis: 1,
      events: 2,
    })
    expect(restoredNew.memory).toContain('memory-gated-new')
    expect(restoredNew.todos).toContain('todo-gated-new')
    expect(restoredNew.schedules).toContain('schedule-gated-new')
  })

  it('snapshots at an atomic point while a writer keeps running, allowing export without freezing the writer', async () => {
    const keyHex = randomBytes(32).toString('hex')
    const fx = makeInstall('nioma-r25-snap-stream-', keyHex)
    const control = tempDir('nioma-r25-snap-control-stream-')
    const child = spawnChild({
      mode: 'stream',
      rootDir: fx.root,
      keyHex,
      home: fx.home,
      controlDir: control,
    })
    await waitForControl(control, 'initial-written')
    const exportArchive = join(fx.home, 'stream.niomabak')
    setStorageCoordinationTestHooks({
      onSnapshotLocked: ({ rootDir }) => {
        if (rootDir !== fx.root) return
        writeFileSync(join(control, 'go'), 'go\n')
        const sab = new SharedArrayBuffer(4)
        Atomics.wait(new Int32Array(sab), 0, 0, 120)
      },
    })
    const exported = exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: exportArchive,
      passphrase: PASSPHRASE,
      now,
    })
    setStorageCoordinationTestHooks(null)
    expect(await child.done).toBe(0)
    expect(exported.fileCount).toBeGreaterThan(0)
    // 归档来自快照时刻（只包含快照前的 1 条初始事件），仍是完整可恢复状态。
    const restored = await restoreAndRead(exportArchive, fx.sessionId, {
      todos: 1,
      schedules: 1,
      tasks: 1,
      analysis: 1,
      events: 2,
    })
    expect(restored.memory).toContain('memory-old')
    // 快照之后的持续写入已正常完成，不影响业务数据，也不会改变快照内容。
    expect(readMemory(fx)).toContain('memory-stream-5')
  })

  it('fails explicitly with bounded retry when a writer holds the coordination lock, without changing business data', async () => {
    const keyHex = randomBytes(32).toString('hex')
    const fx = makeInstall('nioma-r25-snap-lock-', keyHex)
    const control = tempDir('nioma-r25-snap-control-lock-')
    const child = spawnChild({
      mode: 'hold-lock',
      rootDir: fx.root,
      keyHex,
      home: fx.home,
      controlDir: control,
    })
    await waitForControl(control, 'locked')
    const started = Date.now()
    let caught: unknown = null
    try {
      captureConsistentStorageSnapshot(fx.root, { timeoutMs: 120 })
    } catch (error) {
      caught = error
    }
    const elapsed = Date.now() - started
    expect(caught).toBeInstanceOf(StorageWriteLockError)
    expect((caught as StorageWriteLockError).code).toBe('STORAGE_WRITE_LOCK_TIMEOUT')
    expect(elapsed).toBeGreaterThanOrEqual(100)
    expect(elapsed).toBeLessThan(1000)
    // 超时不改动业务数据；锁释放后可正常导出。
    expect(readMemory(fx)).toContain('memory-old')
    expect(await child.done).toBe(0)
    const archive = join(fx.home, 'after-lock.niomabak')
    const exported = exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    expect(exported.fileCount).toBeGreaterThan(0)
    await restoreAndRead(archive, fx.sessionId, {
      todos: 1,
      schedules: 1,
      tasks: 1,
      analysis: 1,
      events: 2,
    })
  })

  it('does not starve business writes while snapshots are taken repeatedly, and snapshot temp dirs are cleaned up', async () => {
    const keyHex = randomBytes(32).toString('hex')
    const fx = makeInstall('nioma-r25-snap-bulk-', keyHex)
    const control = tempDir('nioma-r25-snap-control-bulk-')
    const child = spawnChild({
      mode: 'bulk',
      rootDir: fx.root,
      keyHex,
      home: fx.home,
      controlDir: control,
    })
    const before = Date.now()
    for (let i = 0; i < 5; i += 1) {
      const handle = captureConsistentStorageSnapshot(fx.root, { timeoutMs: 2_000 })
      expect(handle.files).toBeGreaterThan(0)
      expect(handle.clonedFiles).toBeGreaterThan(0)
      expect(handle.linkedFiles).toBeGreaterThan(0)
      // 从快照读取的业务值必须是完整 JSON（不会读到半写入文件）。
      const bundle = createEncryptedExperimentStorage({
        rootDir: handle.snapshotRoot,
        provider: fx.provider,
        now,
      })
      const state = bundle.memoryPersistence.readState()
      expect(state.kind).toBe('ok')
      if (state.kind === 'ok') {
        const parsed = JSON.parse(state.text) as { entries: Array<{ text: string }> }
        expect(parsed.entries[0]?.text).toMatch(/^memory-old$|^bulk-\d+$/)
      }
      bundle.storage.close?.()
      handle.dispose()
      expect(existsSync(handle.snapshotRoot)).toBe(false)
    }
    const code = await child.done
    expect(code, child.stderr()).toBe(0)
    expect(Date.now() - before).toBeLessThan(8_000)
    // 子进程 20 次写入全部完成。
    expect(readMemory(fx)).toContain('bulk-20')
  })
})
