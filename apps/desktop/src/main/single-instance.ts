import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { performance } from 'node:perf_hooks'
import { join } from 'node:path'

/** 串行化 Electron 单实例锁获取的短期互斥目录（位于 userData 内）。 */
export const STARTUP_MUTEX_DIR = 'instance-startup.lock'
const OWNER_FILE = 'owner.pid'
const DEFAULT_LOCK_TIMEOUT_MS = 5000
const ORPHAN_DIR_STALE_MS = 2000
const INITIAL_BACKOFF_MS = 2
const MAX_BACKOFF_MS = 25

export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean
}

export interface SerializedLockStat {
  mtimeMs: number
  isDirectory(): boolean
  isSymbolicLink(): boolean
}

export interface SerializedLockOptions {
  timeoutMs?: number
  /** 测试注入：锁路径检查与等待；生产默认使用 lstatSync 与 Atomics.wait。 */
  hooks?: {
    lstatLock?: (lockDir: string) => SerializedLockStat
    sleep?: (ms: number) => void
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readOwnerPid(lockDir: string): number | null {
  try {
    const raw = readFileSync(join(lockDir, OWNER_FILE), 'utf8').trim()
    const pid = Number(raw)
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

let quarantineSeq = 0

function restoreQuarantine(quarantine: string, lockDir: string): void {
  try {
    renameSync(quarantine, lockDir)
  } catch {
    // 原位置已被占用或无法放回：保留隔离目录，不删除内容不明的文件。
  }
}

/**
 * 回收遗留锁目录：先原子 rename 到同目录的隔离名，再确认它确实是预期孤儿
 * 后才删除。
 *
 * - `renameSync` 只移动目录项本身，不跟随符号链接，不会删除链接目标；
 * - 隔离后发现 owner.pid 属于存活进程（对方刚获得新锁），或目录看起来
 *   仍在新建窗口期（无 owner 且 mtime 很新），立即尝试放回，绝不删除；
 * - 隔离后删除失败：尝试放回原位置并报告未回收，由调用方按剩余超时退避重试。
 */
function reclaimOrphanLockDir(lockDir: string, expectedOwner: number | null): boolean {
  quarantineSeq += 1
  const quarantine = `${lockDir}.reap-${process.pid}-${quarantineSeq}`
  try {
    renameSync(lockDir, quarantine)
  } catch {
    // 已被其他进程清理或当前无法重命名：不强行删除。
    return false
  }
  let stat: SerializedLockStat
  try {
    stat = lstatSync(quarantine)
  } catch {
    // 隔离后立即消失：已不在锁路径上，按已回收处理。
    return true
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    restoreQuarantine(quarantine, lockDir)
    return false
  }
  const ownerNow = readOwnerPid(quarantine)
  if (ownerNow !== null && isProcessAlive(ownerNow)) {
    // 我们移走的是另一个存活进程的新锁：放回，放弃本次回收。
    restoreQuarantine(quarantine, lockDir)
    return false
  }
  if (ownerNow === null && Date.now() - stat.mtimeMs <= ORPHAN_DIR_STALE_MS) {
    // 无 owner.pid 且目录很新：可能是其他进程刚 mkdir 尚未写入 pid 的窗口。
    restoreQuarantine(quarantine, lockDir)
    return false
  }
  try {
    rmSync(quarantine, { recursive: true, force: true })
    return true
  } catch {
    restoreQuarantine(quarantine, lockDir)
    return false
  }
}

type AcquireAttempt = 'acquired' | 'retry'

/**
 * 单次获取尝试：成功创建互斥目录并写入 owner.pid 返回 acquired；
 * 锁被占用/路径状态暂时无法判断返回 retry（由外层统一截止时间与退避处理）；
 * 路径类型异常（符号链接、普通文件等）直接抛错，不跟随、不覆盖、不删除。
 */
function tryAcquireLockDir(
  lockDir: string,
  lstatLock: (lockDir: string) => SerializedLockStat,
): AcquireAttempt {
  let created = false
  try {
    mkdirSync(lockDir)
    created = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (created) {
    try {
      writeFileSync(join(lockDir, OWNER_FILE), String(process.pid), 'utf8')
    } catch (error) {
      try {
        rmSync(lockDir, { recursive: true, force: true })
      } catch {
        // 清理失败时留下无 owner.pid 的目录，后续按陈旧目录回收。
      }
      throw error
    }
    return 'acquired'
  }

  let stat: SerializedLockStat
  try {
    stat = lstatLock(lockDir)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // 刚被清理（ENOENT）或暂时无法检查（EACCES/EIO 等）：保留现场，
    // 由外层按剩余超时退避重试，不在检查失败时删除或跳过互斥。
    if (code === 'ENOENT') return 'retry'
    return 'retry'
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`单实例启动互斥路径为符号链接，拒绝跟随或删除：${lockDir}`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`单实例启动互斥路径不是目录，拒绝覆盖或删除：${lockDir}`)
  }

  const owner = readOwnerPid(lockDir)
  if (owner !== null) {
    if (!isProcessAlive(owner)) reclaimOrphanLockDir(lockDir, owner)
    return 'retry'
  }
  const age = Date.now() - stat.mtimeMs
  if (Number.isFinite(age) && age > ORPHAN_DIR_STALE_MS) {
    // owner.pid 尚未写入的极短窗口之外，视为崩溃遗留的空互斥目录。
    reclaimOrphanLockDir(lockDir, null)
  }
  return 'retry'
}

/**
 * 串行化 `app.requestSingleInstanceLock()` 的调用。
 *
 * 实测（macOS / Electron 45）两个进程几乎同时冷启动并调用
 * requestSingleInstanceLock() 时，偶发（约 1/15–1/5）双方都返回 true，
 * 造成同一数据目录双主写入。Electron 内部 ProcessSingleton 的建立需要
 * 一点时间，这里在调用前用原子 mkdir 的短期互斥目录串行化调用：
 * 先到者完成 ProcessSingleton 注册并释放互斥后，后到者再调用必返回 false
 * 并正常触发 second-instance 唤醒已有窗口。
 *
 * 有界等待（最终补充 P1）：
 * - 使用单调时钟计算截止时间，且所有未获得互斥的重试路径都经过同一个
 *   截止时间检查与退避等待，任何分支（删除失败、lstat 失败、读取失败等）
 *   都不能绕过超时或忙等；
 * - 等待时间取「当前退避」与「剩余超时」的较小值，不做无意义超时等待；
 * - 锁路径类型异常（失效符号链接/普通文件）立即安全失败，不跟随链接、
 *   不删除或覆盖未知文件；
 * - 等待超时直接抛错（启动失败），绝不静默跳过串行化或跳过互斥。
 */
export function requestSerializedSingleInstanceLock(
  app: SingleInstanceApp,
  userDataDir: string,
  options: SerializedLockOptions = {},
): boolean {
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS)
  const lstatLock = options.hooks?.lstatLock ?? lstatSync
  const sleep = options.hooks?.sleep ?? sleepSync
  mkdirSync(userDataDir, { recursive: true })
  const lockDir = join(userDataDir, STARTUP_MUTEX_DIR)
  const deadline = performance.now() + timeoutMs
  let pollMs = INITIAL_BACKOFF_MS

  for (;;) {
    if (tryAcquireLockDir(lockDir, lstatLock) === 'acquired') break
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      throw new Error(`等待单实例启动互斥超时（${timeoutMs}ms）：${lockDir}`)
    }
    sleep(Math.min(pollMs, Math.max(1, Math.ceil(remaining))))
    pollMs = Math.min(MAX_BACKOFF_MS, pollMs * 2)
  }

  try {
    return app.requestSingleInstanceLock()
  } finally {
    try {
      rmSync(lockDir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响本次调用；后续可依据 owner.pid 不存活回收。
    }
  }
}
