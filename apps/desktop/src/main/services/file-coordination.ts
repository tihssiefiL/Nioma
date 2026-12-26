/**
 * 多 Agent 并发文件写入保护（第十一轮 P0）。
 *
 * 保护边界（必须如实说明，不能描述成操作系统级事务）：
 * - 同一 Nioma 应用实例内（同一 utilityProcess 的多个运行会话 / 父子 Agent）：
 *   - 按规范化真实路径串行化写入（单路径互斥，不同类型文件互不阻塞）；
 *   - write 整文件覆盖前校验版本：模型读过的版本 / 本 run 启动后是否被其他
 *     run 写过；不一致返回结构化 FILE_WRITE_CONFLICT，不静默覆盖；
 *   - edit 在锁内完成 read→write；写入前再次核对本次读取版本，防止外部
 *     编辑器在窗口内改动被覆盖；
 *   - 写入使用同目录临时文件 + rename 原子替换，避免半截文件；
 *   - 取消 / 异常 / 超时后锁在 finally 释放；协调状态有容量上限。
 * - 外部编辑器：能在写入前检测到与预期版本不一致并拒绝覆盖，但检测与
 *   rename 之间仍是竞态窗口（未做操作系统级文件锁），只能保证「不静默覆盖
 *   已检测到的变化」。
 * - Bash / Shell / 子进程直接改文件：不经过本协调器，无法阻止其并发修改；
 *   本次 write 若发生在它之后会被版本校验发现，但两个 bash 并发写入之间
 *   不在保护范围。
 * - 跨进程 / 跨应用实例 / 网络文件系统：本机制只在当前进程内生效，其他
 *   Nioma 实例或工具修改仅能事后检测，不能互相串行化。
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, stat, unlink, chmod, open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { describeError } from '@nioma/protocol'
import { toReal } from './workspace'

export function contentVersion(content: string | Buffer | null): string | null {
  if (content === null) return null
  return createHash('sha256').update(content).digest('hex')
}

export async function readDiskVersion(path: string): Promise<string | null> {
  try {
    const buffer = await readFile(path)
    return contentVersion(buffer)
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null
    throw error
  }
}

/** 结构化冲突错误：带上恢复指引，不自动重试、不自动覆盖。 */
export function fileConflictError(detail: string): Error {
  return new Error(
    `${describeError('FILE_WRITE_CONFLICT')}。${detail} ` +
      '请先用 read 重新读取最新内容，再基于最新内容重新生成修改；不要原样重试或强制覆盖，也不要重复执行非幂等操作。',
  )
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('Aborted')
  error.name = 'AbortError'
  return error
}

function waitAbortable(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError(signal))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortError(signal))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      () => {
        cleanup()
        resolve()
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

interface LockEntry {
  tail: Promise<void>
  waiters: number
}

/**
 * 单路径互斥队列 + 最近写入者登记（有界）。
 *
 * 只锁单个规范化文件路径；独立文件并行执行。队列尾与写入者登记都按容量清理，
 * 避免长会话 / 多次运行导致 Map 无界增长。
 */
export class FileWriteCoordinator {
  private readonly locks = new Map<string, LockEntry>()
  private readonly lastWrites = new Map<string, { runId: string; at: number }>()
  private readonly maxLastWrites: number
  private readonly lastWriteTtlMs: number

  constructor(options: { maxLastWrites?: number; lastWriteTtlMs?: number } = {}) {
    this.maxLastWrites = options.maxLastWrites ?? 2048
    this.lastWriteTtlMs = options.lastWriteTtlMs ?? 30 * 60_000
  }

  /** 当前仍在排队/持有锁的路径数（诊断与泄漏检查用）。 */
  activeLockCount(): number {
    return this.locks.size
  }

  lastWrite(pathKey: string): { runId: string; at: number } | undefined {
    const entry = this.lastWrites.get(pathKey)
    if (!entry) return undefined
    if (Date.now() - entry.at > this.lastWriteTtlMs) {
      this.lastWrites.delete(pathKey)
      return undefined
    }
    return entry
  }

  recordWrite(pathKey: string, runId: string, at: number = Date.now()): void {
    this.lastWrites.delete(pathKey)
    this.lastWrites.set(pathKey, { runId, at })
    while (this.lastWrites.size > this.maxLastWrites) {
      const oldest = this.lastWrites.keys().next().value
      if (oldest === undefined) break
      this.lastWrites.delete(oldest)
    }
  }

  async withFileLock<T>(
    keys: readonly string[],
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const unique = [...new Set(keys)].sort()
    return this.runSequential(unique, 0, signal, fn)
  }

  private runSequential<T>(
    keys: readonly string[],
    index: number,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (index >= keys.length) return fn()
    return this.runExclusive(keys[index]!, signal, () =>
      this.runSequential(keys, index + 1, signal, fn),
    )
  }

  private async runExclusive<T>(
    key: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw abortError(signal)
    const entry = this.locks.get(key) ?? { tail: Promise.resolve(), waiters: 0 }
    entry.waiters += 1
    this.locks.set(key, entry)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = entry.tail
    entry.tail = previous.then(() => gate)

    const cleanupEntry = () => {
      entry.waiters -= 1
      if (entry.waiters <= 0 && this.locks.get(key) === entry) {
        this.locks.delete(key)
      }
    }

    try {
      await waitAbortable(previous, signal)
    } catch (error) {
      release()
      cleanupEntry()
      throw error
    }
    try {
      return await fn()
    } finally {
      release()
      cleanupEntry()
    }
  }
}

/**
 * 单个运行（session run）的文件访问观察记录。
 *
 * - read 工具成功后记录读取到的内容版本；
 * - edit/write 成功后记录新版本；
 * - write 整文件覆盖前用它判断「模型读到的版本是否仍是当前版本」。
 * 有界（最多保留最近 1024 个路径），运行结束随对象回收。
 */
export class FileAccessTracker {
  readonly startedAt: number
  private readonly observed = new Map<string, string | null>()
  private readonly maxEntries: number

  constructor(options: { startedAt?: number; maxEntries?: number } = {}) {
    this.startedAt = options.startedAt ?? Date.now()
    this.maxEntries = options.maxEntries ?? 1024
  }

  observe(pathKey: string, version: string | null): void {
    this.observed.delete(pathKey)
    this.observed.set(pathKey, version)
    while (this.observed.size > this.maxEntries) {
      const oldest = this.observed.keys().next().value
      if (oldest === undefined) break
      this.observed.delete(oldest)
    }
  }

  /** `undefined` 表示本运行从未观察到该路径；`null` 表示观察到「文件不存在」。 */
  observedVersion(pathKey: string): string | null | undefined {
    return this.observed.has(pathKey) ? this.observed.get(pathKey) : undefined
  }
}

export interface FileCoordination {
  coordinator: FileWriteCoordinator
  tracker: FileAccessTracker
  runId: string
}

/** 进程内共享协调器：所有运行在同一 utilityProcess 中共享它。 */
export const sharedFileCoordinator = new FileWriteCoordinator()

export function createFileCoordination(
  runId: string,
  coordinator: FileWriteCoordinator = sharedFileCoordinator,
): FileCoordination {
  return { coordinator, tracker: new FileAccessTracker(), runId }
}

/** 原子写入：同目录临时文件 + rename；保留原文件权限；失败清理临时文件。 */
export async function atomicWriteFile(path: string, content: string): Promise<void> {
  const dir = dirname(path)
  const temp = join(dir, `.${basename(path)}.nioma-${randomUUID().slice(0, 8)}.tmp`)
  let mode: number | undefined
  try {
    mode = (await stat(path)).mode
  } catch {
    mode = undefined
  }
  try {
    const handle = await open(temp, 'wx', mode ?? 0o666)
    try {
      await handle.writeFile(content, 'utf8')
    } finally {
      await handle.close()
    }
    if (mode !== undefined) await chmod(temp, mode)
    await rename(temp, path)
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
}

/**
 * write 整文件覆盖前的版本校验（必须在持有该路径锁时调用）。
 *
 * 规则：
 * 1. 本 run 观察过该路径 → 磁盘当前版本必须与观察值一致（读取后无人改过）；
 * 2. 未观察过 → 若其他 run 在本 run 启动后写过该路径，则拒绝（避免覆盖并发修改，
 *    要求先重新读取）；
 * 3. 写入内容与当前磁盘完全相同视为无变化，不报冲突。
 */
export function assertWriteVersion(options: {
  pathKey: string
  currentVersion: string | null
  nextContent: string
  coordination: FileCoordination
}): void {
  const { pathKey, currentVersion, nextContent, coordination } = options
  const { tracker, coordinator, runId } = coordination
  if (currentVersion !== null && contentVersion(nextContent) === currentVersion) return

  const observed = tracker.observedVersion(pathKey)
  if (observed !== undefined) {
    if (observed !== currentVersion) {
      throw fileConflictError(
        observed === null
          ? '该文件在本运行读取时不存在，现在已被其他会话或外部创建/修改'
          : currentVersion === null
            ? '该文件在本运行读取后已被其他会话或外部删除/重命名'
            : '该文件在本运行读取后已被其他会话或外部修改',
      )
    }
    return
  }

  const last = coordinator.lastWrite(pathKey)
  if (last && last.runId !== runId && last.at >= tracker.startedAt) {
    throw fileConflictError('其他会话在本运行启动后修改过该文件，当前写入基于过期状态')
  }
}

/** 规范化并发协调使用的文件键（真实路径，包含软链接解析与不存在尾部）。 */
export function coordinationKey(path: string): string {
  return toReal(path)
}
