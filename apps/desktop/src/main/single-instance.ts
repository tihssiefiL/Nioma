import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 串行化 Electron 单实例锁获取的短期互斥目录（位于 userData 内）。 */
export const STARTUP_MUTEX_DIR = 'instance-startup.lock'
const OWNER_FILE = 'owner.pid'
const DEFAULT_LOCK_TIMEOUT_MS = 5000
const ORPHAN_DIR_STALE_MS = 2000

export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean
}

export interface SerializedLockOptions {
  timeoutMs?: number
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
 * - 持有者崩溃遗留目录：owner.pid 不存活 → 清理后重试（不以「文件存在」判活）；
 * - owner.pid 尚未写入的极短窗口：短暂等待；目录 mtime 超过 2s 视为遗弃；
 * - 等待超时直接抛错（启动失败），绝不静默跳过串行化再引入并发写入。
 */
export function requestSerializedSingleInstanceLock(
  app: SingleInstanceApp,
  userDataDir: string,
  options: SerializedLockOptions = {},
): boolean {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  mkdirSync(userDataDir, { recursive: true })
  const lockDir = join(userDataDir, STARTUP_MUTEX_DIR)
  const deadline = Date.now() + timeoutMs

  for (;;) {
    try {
      mkdirSync(lockDir)
      writeFileSync(join(lockDir, OWNER_FILE), String(process.pid), 'utf8')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const owner = readOwnerPid(lockDir)
      if (owner !== null && !isProcessAlive(owner)) {
        try {
          rmSync(lockDir, { recursive: true, force: true })
        } catch {
          // 另一进程可能已清理；下一轮重试。
        }
        continue
      }
      if (owner === null) {
        try {
          const age = Date.now() - statSync(lockDir).mtimeMs
          if (age > ORPHAN_DIR_STALE_MS) {
            rmSync(lockDir, { recursive: true, force: true })
            continue
          }
        } catch {
          continue
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`等待单实例启动互斥超时：${lockDir}`)
      }
      sleepSync(10)
    }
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
