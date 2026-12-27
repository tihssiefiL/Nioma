import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  acquireOwnershipLock,
  OwnershipLockError,
  type OwnershipLock,
} from './lock-ownership.ts'

/**
 * 加密实验存储的统一写入协调器（第二十五轮）。
 *
 * - 同一存储根的写入/多文件业务事务通过跨进程独占锁串行化；
 * - 一致性快照在持有同一把锁的短窗口内完成文件镜像（硬链接/写时复制克隆），
 *   不在锁内做哈希或加解密，因此不会长时间冻结主进程或 Agent；
 * - 仅当目标路径位于已初始化的加密实验根目录（存在 state/storage-state.json）下
 *   才启用，普通明文/其他存储路径行为不变；
 * - 进程内可重入：业务事务内嵌套调用单文件写入不会自锁。
 */

export interface StorageCoordinationTestHooks {
  /** 快照已持有写锁、开始镜像文件之前调用（仅测试；可注入阻塞/信号）。 */
  onSnapshotLocked?: (ctx: { rootDir: string; snapshotRoot: string }) => void
  /** 快照镜像完成后、释放锁之前调用（仅测试）。 */
  onSnapshotMirrored?: (ctx: { files: number; bytes: number }) => void
  /** 写入获得根锁后调用（仅测试）。 */
  onWriteLockAcquired?: (ctx: { rootDir: string; target: string }) => void
}

let testHooks: StorageCoordinationTestHooks | null = null

export function setStorageCoordinationTestHooks(
  hooks: StorageCoordinationTestHooks | null,
): void {
  testHooks = hooks
}

export function getStorageCoordinationTestHooks(): StorageCoordinationTestHooks | null {
  return testHooks
}

export function discoverStorageRoot(targetPath: string): string | null {
  let dir = dirname(resolve(targetPath))
  for (let depth = 0; depth < 32; depth += 1) {
    if (existsSync(join(dir, 'state', 'storage-state.json'))) {
      // 恢复 staging/提交后验证目录由恢复事务独占（存在恢复事务日志），
      // 没有并发快照需求，跳过快照协调锁以减少恢复写入开销。
      if (existsSync(join(dir, 'state', 'restore-journal.json'))) return null
      return dir
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

interface LocalLock {
  depth: number
  lock: OwnershipLock
}

const localLocks = new Map<string, LocalLock>()

function sleepMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(0, ms))
}

export interface RootWriteOptions {
  purpose?: string
  /** 获取锁的最长等待时间（有界重试）；超时抛 STORAGE_WRITE_LOCK_TIMEOUT。 */
  timeoutMs?: number
}

export class StorageWriteLockError extends Error {
  readonly code = 'STORAGE_WRITE_LOCK_TIMEOUT'
  constructor(message: string) {
    super(message)
    this.name = 'StorageWriteLockError'
  }
}

function resolveCoordinationRoot(rootDir: string): string | null {
  let dir = resolve(rootDir)
  for (let depth = 0; depth < 32; depth += 1) {
    if (existsSync(join(dir, 'state', 'storage-state.json'))) {
      if (existsSync(join(dir, 'state', 'restore-journal.json'))) return null
      return dir
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return resolve(rootDir)
}

export function withRootWriteLock<T>(
  rootDir: string,
  fn: () => T,
  options: RootWriteOptions = {},
): T {
  const coordinatedRoot = resolveCoordinationRoot(rootDir)
  if (coordinatedRoot === null) return fn()
  const root = coordinatedRoot
  const existing = localLocks.get(root)
  if (existing) {
    existing.depth += 1
    try {
      return fn()
    } finally {
      existing.depth -= 1
      if (existing.depth === 0) {
        localLocks.delete(root)
        try {
          existing.lock.release()
        } catch {
          /* 释放失败不覆盖业务结果 */
        }
      }
    }
  }
  const timeoutMs = Math.max(5, options.timeoutMs ?? 5_000)
  const deadline = Date.now() + timeoutMs
  const lockPath = join(root, 'state', 'write-coordinator.lock')
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  let lock: OwnershipLock | null = null
  let lastReason = ''
  for (;;) {
    try {
      lock = acquireOwnershipLock(lockPath, {
        purpose: options.purpose ?? 'storage-write-coordinator',
        maxAttempts: 1,
        corruptGraceMs: 150,
      })
      break
    } catch (error) {
      if (!(error instanceof OwnershipLockError) || error.code !== 'LOCKED') throw error
      lastReason = error.message
      if (Date.now() >= deadline) {
        throw new StorageWriteLockError(
          `等待存储写协调锁超时（${timeoutMs}ms，${lastReason || 'LOCKED'}）`,
        )
      }
      sleepMs(8)
    }
  }
  localLocks.set(root, { depth: 1, lock: lock! })
  try {
    return fn()
  } finally {
    const entry = localLocks.get(root)
    if (entry) {
      localLocks.delete(root)
      try {
        entry.lock.release()
      } catch {
        /* ignore */
      }
    }
  }
}

/** 对位于加密实验根目录下的单个写入路径自动加根锁；其他路径直接执行。 */
export function withStorageWriteCoordination<T>(
  targetPath: string,
  fn: () => T,
  options: RootWriteOptions = {},
): T {
  const root = discoverStorageRoot(targetPath)
  if (!root) return fn()
  return withRootWriteLock(
    root,
    () => {
      testHooks?.onWriteLockAcquired?.({ rootDir: root, target: targetPath })
      return fn()
    },
    options,
  )
}

/**
 * 多文件业务事务（按目标路径自动发现加密存储根）：用于业务服务层把
 * 「正文/资源写入 + 索引更新」包成一个原子快照单位；非加密存储直接执行。
 */
export function withStorageTransactionAt<T>(
  targetPath: string,
  label: string,
  fn: () => T,
  options: RootWriteOptions = {},
): T {
  const root = discoverStorageRoot(targetPath)
  if (!root) return fn()
  return withRootWriteLock(
    root,
    () => {
      testHooks?.onWriteLockAcquired?.({ rootDir: root, target: label })
      return fn()
    },
    options,
  )
}

/**
 * 多文件业务事务：整个回调期间持有根写锁，使一致性快照只能观察到事务前或
 * 事务后的已提交状态，不会捕获事务中间态。
 */
export function withStorageWriteTransaction<T>(
  rootDir: string,
  label: string,
  fn: () => T,
  options: RootWriteOptions = {},
): T {
  return withRootWriteLock(
    rootDir,
    () => {
      testHooks?.onWriteLockAcquired?.({ rootDir: resolve(rootDir), target: label })
      return fn()
    },
    options,
  )
}
