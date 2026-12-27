/**
 * 统一文件所有权锁（M9 第十八轮）。
 *
 * 设计目标（见 18 轮并发一致性要求）：
 * - 存活进程的锁永不因「持锁时间超过固定阈值」被其他进程抢占：超时只用来
 *   控制损坏/无法识别锁文件的保守恢复，不参与活跃持有者的有效性判断。
 * - 明确区分进程存活 / 不存在 / 状态未知 / 权限不足（EPERM 视为存在，绝不当作退出）。
 * - 通过「进程启动时间」识别 PID 重用：PID 相同但启动时间不一致 => 旧进程已死。
 * - 锁回收使用原子 rename 抓取 + 内容复核；若夹带抓到了新实例刚创建的锁，
 *   用硬链接恢复并放弃回收，避免误删新锁。
 * - 释放 / 写入前均校验 token 与锁文件身份（dev+ino），旧实例不能删除新锁或
 *   继续按过期文件位置追加。
 *
 * 该模块只负责「跨进程写入所有权」，不试图覆盖只读并发；单写入者模型中
 * 读方通过独立的只读句柄访问（见 EncryptedSessionLogStorage 的句柄预算）。
 */
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'

export type LockErrorCode = 'LOCKED' | 'LOCK_LOST' | 'LOCK_INVALID'

export class OwnershipLockError extends Error {
  readonly code: LockErrorCode
  readonly ownerPid?: number
  readonly ownerState?: ProcessState
  constructor(
    code: LockErrorCode,
    message: string,
    extra: { ownerPid?: number; ownerState?: ProcessState } = {},
  ) {
    super(message)
    this.name = 'OwnershipLockError'
    this.code = code
    if (extra.ownerPid !== undefined) this.ownerPid = extra.ownerPid
    if (extra.ownerState !== undefined) this.ownerState = extra.ownerState
  }
}

export type ProcessState = 'alive' | 'dead' | 'unknown' | 'permission-denied'

export interface ProcessProbe {
  state: ProcessState
  /** 进程启动时间（ms）；无法确定时为 null。 */
  startedAt?: number | null
  /** 权限不足但确认进程存在。 */
  permissionLimited?: boolean
}

export interface OwnershipLockInfo {
  pid: number
  token: string
  acquiredAt: number
  purpose?: string
  processStartMs?: number
}

export interface OwnershipLock {
  readonly lockPath: string
  readonly token: string
  readonly info: OwnershipLockInfo
  /** 锁文件身份（dev:ino），释放与写入前用于识别替换。 */
  readonly identity: string
  /** 当前实例是否仍持有锁；失去所有权时抛 LOCK_LOST。 */
  assertOwned(): void
  /** 仅当锁文件仍属于本实例时释放；返回是否实际释放。 */
  release(): boolean
}

export interface AcquireOwnershipLockOptions {
  purpose: string
  /** 用于诊断与测试的时间源（只影响锁文件写入的 acquiredAt）。 */
  now?: () => number
  /**
   * 损坏 / 无法识别锁文件的保守恢复等待时间。与活跃持有者无关：
   * 存活持有者无论持锁多久都不会过期。默认 2000ms。
   */
  corruptGraceMs?: number
  /** 兼容旧调用；不再用于抢占存活持有者。 */
  staleMs?: number
  maxAttempts?: number
  /** 测试注入：覆盖进程探测。 */
  probeProcess?: (pid: number) => ProcessProbe
}

const LOCAL_START_MS = Date.now() - process.uptime() * 1000
const START_TOLERANCE_MS = 5000
const inProcessLocks = new Map<string, string>()

function sleepMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, Math.max(0, ms))
}

function readProcessStartMs(pid: number): number | null {
  if (process.platform === 'win32') return null
  try {
    const psPath = existsSync('/bin/ps') ? '/bin/ps' : 'ps'
    const result = spawnSync(psPath, ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 3000,
    })
    if (result.status !== 0 || typeof result.stdout !== 'string') return null
    const text = result.stdout.trim()
    if (!text) return null
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 探测进程状态；任何无法确认的情况都保守视为存在。 */
export function probeProcess(pid: number): ProcessProbe {
  if (!Number.isInteger(pid) || pid <= 0) return { state: 'dead' }
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return { state: 'dead' }
    if (code === 'EPERM') {
      const startedAt = readProcessStartMs(pid)
      return { state: 'permission-denied', startedAt, permissionLimited: true }
    }
    // EINVAL 等无法确认的情况按「状态未知」处理，绝不擅自回收。
    return { state: 'unknown', startedAt: null }
  }
  const startedAt = readProcessStartMs(pid)
  return { state: 'alive', startedAt }
}

function parseLockInfo(raw: string): OwnershipLockInfo | null {
  if (!raw.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  if (
    typeof rec.pid !== 'number' ||
    !Number.isInteger(rec.pid) ||
    rec.pid <= 0 ||
    typeof rec.token !== 'string' ||
    rec.token.length < 8 ||
    typeof rec.acquiredAt !== 'number'
  ) {
    return null
  }
  return {
    pid: rec.pid,
    token: rec.token,
    acquiredAt: rec.acquiredAt,
    ...(typeof rec.purpose === 'string' ? { purpose: rec.purpose } : {}),
    ...(typeof rec.processStartMs === 'number' ? { processStartMs: rec.processStartMs } : {}),
  }
}

function fileIdentity(stats: { dev: number | bigint; ino: number | bigint }): string {
  return `${String(stats.dev)}:${String(stats.ino)}`
}

function describeOwnerState(
  info: OwnershipLockInfo,
  probe: ProcessProbe,
): { reclaimable: boolean; reason: string } {
  // 同进程不同实例：视为仍被占用，不抢占。
  if (info.pid === process.pid) {
    const active = inProcessLocks.get(info.token)
    return {
      reclaimable: false,
      reason: active
        ? `当前进程中的另一个实例（token=${info.token.slice(0, 8)}）正持有锁`
        : `当前进程留下同名锁文件（pid=${info.pid}），拒绝抢占活跃进程`,
    }
  }
  if (probe.state === 'dead') {
    return { reclaimable: true, reason: '持有者进程已不存在' }
  }
  if (probe.state === 'unknown') {
    return {
      reclaimable: false,
      reason: `无法确认持有者进程状态（pid=${info.pid}），按存活保守处理`,
    }
  }
  if (probe.state === 'permission-denied') {
    // 权限不足（EPERM）说明进程存在：绝不当作退出。
    return {
      reclaimable: false,
      reason: `无权探测持有者进程（pid=${info.pid}），按存在处理`,
    }
  }
  // alive：检查 PID 是否被重用（启动时间不匹配）。
  if (
    typeof info.processStartMs === 'number' &&
    typeof probe.startedAt === 'number' &&
    Math.abs(probe.startedAt - info.processStartMs) > START_TOLERANCE_MS
  ) {
    return {
      reclaimable: true,
      reason: `PID ${info.pid} 已被新进程重用（启动时间不匹配）`,
    }
  }
  return {
    reclaimable: false,
    reason: `锁由存活进程持有（pid=${info.pid}，acquiredAt=${info.acquiredAt}）`,
  }
}

function tryCreateLockFile(lockPath: string, info: OwnershipLockInfo): string | null {
  let created = false
  try {
    const fd = openSync(lockPath, 'wx', 0o600)
    created = true
    try {
      const payload = Buffer.from(JSON.stringify(info), 'utf8')
      let written = 0
      while (written < payload.length) {
        const n = writeSync(fd, payload, written, payload.length - written)
        if (!Number.isFinite(n) || n <= 0) {
          const error = new Error('短写：锁文件未写入任何字节') as NodeJS.ErrnoException
          error.code = 'EIO'
          throw error
        }
        written += n
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    const st = statSync(lockPath)
    return fileIdentity(st)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null
    // 创建锁文件过程中失败（ENOSPC/EIO 等）：清理本次创建的空/残缺锁文件，
    // 否则残留文件会阻塞后续写入直到保守回收窗口。
    if (created) {
      try {
        unlinkSync(lockPath)
      } catch {
        /* ignore */
      }
    }
    throw error
  }
}

function reclaimExpected(lockPath: string, expectedRaw: string, token: string): boolean {
  const claimPath = `${lockPath}.reclaim-${process.pid}-${token.slice(0, 8)}`
  try {
    renameSync(lockPath, claimPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return true
    return false
  }
  let grabbed = ''
  try {
    grabbed = readFileSync(claimPath, 'utf8')
  } catch {
    grabbed = ''
  }
  if (grabbed !== expectedRaw) {
    // 抓到的不是刚才判定的旧锁（可能是别的实例刚创建的新锁）：恢复后重试。
    try {
      linkSync(claimPath, lockPath)
    } catch {
      /* 新路径已被其他实例占用：保留那份新锁，不覆盖 */
    }
    try {
      unlinkSync(claimPath)
    } catch {
      /* ignore */
    }
    return false
  }
  try {
    unlinkSync(claimPath)
  } catch {
    /* ignore */
  }
  return true
}

export function acquireOwnershipLock(
  lockPath: string,
  options: AcquireOwnershipLockOptions,
): OwnershipLock {
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const token = randomUUID()
  const now = options.now ?? Date.now
  const corruptGraceMs = options.corruptGraceMs ?? 2000
  const maxAttempts = options.maxAttempts ?? 12
  const probe = options.probeProcess ?? probeProcess

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const info: OwnershipLockInfo = {
      pid: process.pid,
      token,
      acquiredAt: now(),
      purpose: options.purpose,
      processStartMs: Math.round(LOCAL_START_MS),
    }
    const identity = tryCreateLockFile(lockPath, info)
    if (identity !== null) {
      inProcessLocks.set(token, lockPath)
      const handle = makeHandle(lockPath, token, info, identity)
      try {
        handle.assertOwned()
      } catch (error) {
        handle.release()
        throw error
      }
      return handle
    }

    let raw: string | null = null
    try {
      raw = readFileSync(lockPath, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') continue
      throw new OwnershipLockError('LOCKED', `无法读取锁文件：${code ?? 'UNKNOWN'}`, {
        ownerState: 'unknown',
      })
    }
    const parsed = raw === null ? null : parseLockInfo(raw)
    if (parsed) {
      const result = describeOwnerState(parsed, probe(parsed.pid))
      if (!result.reclaimable) {
        throw new OwnershipLockError('LOCKED', result.reason, {
          ownerPid: parsed.pid,
          ownerState: 'alive',
        })
      }
      if (parsed.pid === process.pid) {
        // 同进程的锁无法通过进程存活判断回收；不抢占。
        throw new OwnershipLockError('LOCKED', result.reason, {
          ownerPid: parsed.pid,
          ownerState: 'alive',
        })
      }
      reclaimExpected(lockPath, raw ?? '', token)
      continue
    }
    // 损坏或尚未写完的锁文件：在保守宽限期内等待，超时后按内容一致回收。
    let mtimeMs = 0
    try {
      mtimeMs = statSync(lockPath).mtimeMs
    } catch {
      continue
    }
    if (Date.now() - mtimeMs < corruptGraceMs) {
      sleepMs(Math.min(50, Math.max(5, corruptGraceMs - (Date.now() - mtimeMs))))
      continue
    }
    if (raw === null) continue
    reclaimExpected(lockPath, raw, token)
  }
  throw new OwnershipLockError('LOCKED', '无法获得文件所有权锁（重试耗尽）', {
    ownerState: 'unknown',
  })
}

function makeHandle(
  lockPath: string,
  token: string,
  info: OwnershipLockInfo,
  identity: string,
): OwnershipLock {
  let released = false
  // 快速所有权校验缓存：锁文件未被修改时 stat 身份+mtime/size 即可证明仍是本实例；
  // 仅当元数据变化才读取内容校验 token（仍能发现替换/篡改，减少热路径 syscall）。
  let ownedMtimeMs = -1
  let ownedSize = -1
  try {
    const st = statSync(lockPath)
    ownedMtimeMs = st.mtimeMs
    ownedSize = st.size
  } catch {
    /* assertOwned 会报错 */
  }
  const assertOwned = (): void => {
    if (released) throw new OwnershipLockError('LOCK_LOST', '锁已释放')
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(lockPath)
    } catch {
      throw new OwnershipLockError('LOCK_LOST', '锁文件已丢失或不可读取')
    }
    const currentIdentity = fileIdentity(st)
    if (currentIdentity !== identity) {
      throw new OwnershipLockError('LOCK_LOST', '锁文件身份已变化（被替换）')
    }
    if (st.mtimeMs === ownedMtimeMs && st.size === ownedSize) return
    let raw: string
    try {
      raw = readFileSync(lockPath, 'utf8')
    } catch {
      throw new OwnershipLockError('LOCK_LOST', '锁文件已丢失或不可读取')
    }
    const parsed = parseLockInfo(raw)
    if (!parsed || parsed.token !== token) {
      throw new OwnershipLockError('LOCK_LOST', '锁已被其他实例持有，当前实例失去写入所有权', {
        ownerPid: parsed?.pid,
      })
    }
    // 同一 token 但内容被重写（例如仅更新诊断字段）：更新缓存继续持有。
    ownedMtimeMs = st.mtimeMs
    ownedSize = st.size
  }
  return {
    lockPath,
    token,
    info,
    identity,
    assertOwned,
    release: (): boolean => {
      if (released) return false
      released = true
      inProcessLocks.delete(token)
      try {
        const raw = readFileSync(lockPath, 'utf8')
        const parsed = parseLockInfo(raw)
        const currentIdentity = fileIdentity(statSync(lockPath))
        if (parsed?.token !== token || currentIdentity !== identity) return false
        unlinkSync(lockPath)
        return true
      } catch {
        return false
      }
    },
  }
}

/** 只读检查锁当前是否可安全回收（诊断/恢复用）。 */
export function inspectOwnershipLock(
  lockPath: string,
  probe: (pid: number) => ProcessProbe = probeProcess,
): {
  present: boolean
  corrupt: boolean
  info: OwnershipLockInfo | null
  ownerState: ProcessState | 'none'
  reclaimable: boolean
  reason: string
} {
  let raw: string
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        present: false,
        corrupt: false,
        info: null,
        ownerState: 'none',
        reclaimable: false,
        reason: '锁文件不存在',
      }
    }
    return {
      present: true,
      corrupt: true,
      info: null,
      ownerState: 'unknown',
      reclaimable: false,
      reason: '锁文件不可读取',
    }
  }
  const info = parseLockInfo(raw)
  if (!info) {
    let age = 0
    try {
      age = Date.now() - statSync(lockPath).mtimeMs
    } catch {
      age = 0
    }
    const graceMs = 2000
    return {
      present: true,
      corrupt: true,
      info: null,
      ownerState: 'unknown',
      reclaimable: age > graceMs,
      reason: age > graceMs ? '锁文件损坏且已过保守宽限期' : '锁文件损坏，宽限期内等待',
    }
  }
  const p = probe(info.pid)
  const verdict = describeOwnerState(info, p)
  return {
    present: true,
    corrupt: false,
    info,
    ownerState: p.state,
    reclaimable: verdict.reclaimable,
    reason: verdict.reason,
  }
}
