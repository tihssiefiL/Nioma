/**
 * 第二十五轮确定性并发快照测试子进程。
 *
 * 仅通过环境变量驱动的测试夹具：在真实加密存储上执行跨文件写入事务/流式追加，
 * 通过控制文件与父测试同步写入顺序，不用于生产路径。
 */
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FileKeyProvider, MockSystemKeyring } from '../prototype/key-provider.ts'
import { withStorageWriteTransaction, withRootWriteLock } from '../prototype/write-coordinator.ts'
import { writeJsonAtomicDurable } from '../prototype/durable-fs.ts'
import { createEncryptedMemoryPersistence } from '../memory-encryption.ts'
import {
  createEncryptedSessionTaskPersistence,
  createEncryptedAnalysisPersistence,
} from '../session-document-encryption.ts'
import { createEncryptedFileStorage } from '../protected-file-storage.ts'
import { createTodoPersistence, createSchedulePersistence } from '../service-persistence.ts'

const cfg = JSON.parse(process.env.SNAPSHOT_CHILD_CONFIG ?? '{}') as {
  mode: 'transaction' | 'transaction-gated' | 'stream' | 'hold-lock' | 'bulk'
  rootDir: string
  keyHex: string
  home: string
  controlDir: string
  tag?: string
}

function sleepMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

function waitForFile(path: string, timeoutMs = 5_000): boolean {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    sleepMs(10)
  }
  return false
}

function signal(name: string): void {
  writeFileSync(join(cfg.controlDir, name), `${process.pid}\n`)
}

function openStores() {
  const provider = new FileKeyProvider({
    dataDir: join(cfg.rootDir, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(cfg.keyHex, 'hex')),
    namespace: 'experiment',
  })
  const memory = createEncryptedMemoryPersistence({ rootDir: cfg.rootDir, provider })
  const todoStorage = createEncryptedFileStorage({
    rootDir: cfg.rootDir,
    dir: join(cfg.rootDir, 'todos'),
    provider,
    purpose: 'project-todos',
  })
  const scheduleStorage = createEncryptedFileStorage({
    rootDir: cfg.rootDir,
    dir: join(cfg.rootDir, 'schedules'),
    provider,
    purpose: 'schedules',
  })
  const todos = createTodoPersistence(todoStorage)
  const schedules = createSchedulePersistence(scheduleStorage)
  const tasks = createEncryptedSessionTaskPersistence({ rootDir: cfg.rootDir, provider })
  const analysis = createEncryptedAnalysisPersistence({ rootDir: cfg.rootDir, provider })
  return { memory, todos, schedules, tasks, analysis }
}

const tag = cfg.tag ?? 'new'
if (cfg.mode === 'transaction') {
  const stores = openStores()
  withStorageWriteTransaction(
    cfg.rootDir,
    'test-business-transaction',
    () => {
      stores.memory.write(
        JSON.stringify({ version: 1, entries: [{ id: 'm1', text: `memory-${tag}` }] }),
      )
      stores.todos.write({
        version: 1,
        todos: [{ id: 't1', text: `todo-${tag}`, done: true }],
      } as never)
      signal('first-written')
      // 持有事务锁等待短暂窗口后继续：此窗口内快照必须等待整个事务提交。
      waitForFile(join(cfg.controlDir, 'release'), 350)
      stores.schedules.write({
        version: 1,
        items: [
          {
            id: 's1',
            title: `schedule-${tag}`,
            icon: 'clock',
            mode: 'agent',
            projectId: 'p1',
            output: 'session',
            prompt: `prompt-${tag}`,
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
      stores.tasks.write('r25-tx-session', {
        version: 1,
        items: [{ id: 'task1', text: `task-${tag}`, status: 'pending', order: 1 }],
      } as never)
      stores.analysis.write({
        sessionId: 'r25-tx-session',
        stage: 'analyzing',
        requirement: `analysis-${tag}`,
        expertIds: [],
        expertsSnapshot: [],
        proposals: [],
        versions: [],
        rounds: 0,
        createdAt: 1,
        updatedAt: 1,
      } as never)
      signal('second-written')
    },
    { timeoutMs: 10_000 },
  )
  signal('done')
} else if (cfg.mode === 'transaction-gated') {
  const stores = openStores()
  // 等待父测试快照持锁后发出的 go 信号，再启动跨文件事务。
  waitForFile(join(cfg.controlDir, 'go'))
  signal('attempting')
  withStorageWriteTransaction(
    cfg.rootDir,
    'test-gated-transaction',
    () => {
      const t = cfg.tag ?? 'new'
      stores.memory.write(
        JSON.stringify({ version: 1, entries: [{ id: 'm1', text: `memory-${t}` }] }),
      )
      stores.todos.write({
        version: 1,
        todos: [{ id: 't1', text: `todo-${t}`, done: true }],
      } as never)
      stores.schedules.write({
        version: 1,
        items: [
          {
            id: 's1',
            title: `schedule-${t}`,
            icon: 'clock',
            mode: 'agent',
            projectId: 'p1',
            output: 'session',
            prompt: `prompt-${t}`,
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
      signal('first-written')
    },
    { timeoutMs: 10_000 },
  )
  signal('done')
} else if (cfg.mode === 'stream') {
  const stores = openStores()
  stores.memory.write(
    JSON.stringify({ version: 1, entries: [{ id: 'm0', text: 'memory-old' }] }),
  )
  signal('initial-written')
  // 等待父测试信号后持续写入（模拟 Agent 正在运行中的写入）。
  waitForFile(join(cfg.controlDir, 'go'))
  for (let i = 1; i <= 5; i += 1) {
    withStorageWriteTransaction(cfg.rootDir, 'stream-write', () => {
      stores.memory.write(
        JSON.stringify({ version: 1, entries: [{ id: `m${i}`, text: `memory-stream-${i}` }] }),
      )
    })
    sleepMs(15)
  }
  signal('done')
} else if (cfg.mode === 'hold-lock') {
  signal('locking')
  withRootWriteLock(
    cfg.rootDir,
    () => {
      signal('locked')
      sleepMs(1200)
    },
    { purpose: 'test-hold-lock', timeoutMs: 5_000 },
  )
  signal('done')
} else if (cfg.mode === 'bulk') {
  const stores = openStores()
  for (let i = 1; i <= 20; i += 1) {
    stores.memory.write(
      JSON.stringify({ version: 1, entries: [{ id: `m${i}`, text: `bulk-${i}` }] }),
    )
    sleepMs(5)
  }
  signal('done')
} else {
  // 未识别模式时也验证原子写仍可用
  writeJsonAtomicDurable(join(cfg.rootDir, 'state', 'unknown-mode.json'), { mode: cfg.mode })
  signal('done')
}
