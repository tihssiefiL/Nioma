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
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { describeError } from '@nioma/protocol'
import { assertLiteralWriteGrant, assertWriteGrant, toReal, type WorkspaceGrant } from './workspace'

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
  /** 字面请求路径 → 读取时的真实目标键（用于发现软链接在读取后切换目标）。 */
  private readonly aliases = new Map<string, string>()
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

  /** 记录「通过哪个字面路径读到了哪个真实目标」，用于检测链接切换。 */
  observeAlias(requestedPathKey: string, targetPathKey: string): void {
    if (requestedPathKey === targetPathKey) {
      this.aliases.delete(requestedPathKey)
      return
    }
    this.aliases.delete(requestedPathKey)
    this.aliases.set(requestedPathKey, targetPathKey)
    while (this.aliases.size > this.maxEntries) {
      const oldest = this.aliases.keys().next().value
      if (oldest === undefined) break
      this.aliases.delete(oldest)
    }
  }

  observedAliasTarget(requestedPathKey: string): string | undefined {
    return this.aliases.get(requestedPathKey)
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



/** 写入目标解析后的三元组：请求路径 / 真实目标 / 是否经过软链接。 */
export interface ResolvedWriteTarget {
  /** 用户请求的字面绝对路径（可能是软链接路径）。 */
  requestedPath: string
  /** 去掉软链接后的真实写入目标（canonical）。 */
  targetPath: string
  /** 是否经过软链接（含目录软链接或多级链）。 */
  viaSymlink: boolean
  /** 经过的软链接路径链（诊断用，从请求路径到目标）。 */
  linkChain: string[]
}

function unsafeTargetError(detail: string): Error {
  return new Error(`${describeError('FILE_WRITE_TARGET_UNSAFE')}：${detail}`)
}

const MAX_SYMLINK_HOPS = 40

/**
 * 解析真实写入目标（同步，遵循 lstat/readlink，最多 40 层）。
 *
 * - 处理相对/绝对软链接、多级软链接、目录软链接与不存在的尾部（新建文件）；
 * - 悬空软链接与循环软链接一律拒绝（FILE_WRITE_TARGET_UNSAFE），不静默替换链接；
 * - 非软链接的已存在目标走 realpath 归一化，确保协调键/授权/记录一致。
 */
function resolveTargetPathSync(path: string): { path: string; exists: boolean; links: string[] } {
  const seen = new Set<string>()
  const links: string[] = []

  const walk = (input: string, depth: number, followed: boolean): { path: string; exists: boolean } => {
    const abs = resolve(input)
    if (depth > MAX_SYMLINK_HOPS) throw unsafeTargetError('软链接层级超过 40 或存在循环')
    let lst: ReturnType<typeof lstatSync> | null = null
    try {
      lst = lstatSync(abs)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'ELOOP') throw unsafeTargetError('检测到循环软链接')
      if (code !== 'ENOENT') throw error
    }
    if (lst && lst.isSymbolicLink()) {
      if (seen.has(abs)) throw unsafeTargetError('检测到循环软链接')
      seen.add(abs)
      links.push(abs)
      let raw = ''
      try {
        raw = readlinkSync(abs)
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'ELOOP') throw unsafeTargetError('检测到循环软链接')
        throw error
      }
      const next = isAbsolute(raw) ? raw : resolve(dirname(abs), raw)
      const resolved = walk(next, depth + 1, true)
      if (!resolved.exists) {
        throw unsafeTargetError(`软链接指向的目标不存在（悬空链接）：${abs}`)
      }
      return resolved
    }
    if (lst) {
      try {
        return { path: realpathSync.native(abs), exists: true }
      } catch (error) {
        const code = (error as { code?: string }).code
        if (code === 'ELOOP') throw unsafeTargetError('检测到循环软链接')
        throw error
      }
    }
    // 不存在的路径：解析最近的存在祖先（包括目录软链接），保留未存在的尾部。
    const parent = dirname(abs)
    if (parent === abs) return { path: abs, exists: false }
    if (followed) return { path: abs, exists: false }
    const resolvedParent = walk(parent, depth + 1, false)
    return { path: join(resolvedParent.path, basename(abs)), exists: false }
  }

  const result = walk(path, 0, false)
  return { ...result, links }
}

/**
 * 解析并校验写入目标：请求路径字面授权 + 软链接解析 + 真实目标授权。
 *
 * 任何一步失败都抛出明确错误，调用方不得回退到「直接替换请求路径」。
 */
export function resolveWriteTarget(requestedPath: string, grants: WorkspaceGrant[]): ResolvedWriteTarget {
  const requested = resolve(requestedPath)
  // 1) 请求路径本身必须位于「字面」写入授权内（防止授权目录外的软链接借道写入）。
  assertLiteralWriteGrant(requested, grants)
  const resolved = resolveTargetPathSync(requested)
  let viaSymlink = resolved.links.length > 0
  if (!viaSymlink) {
    // 检查授权根之内的目录软链接（不把系统级 /var -> /private/var 别名算作用户软链接）。
    for (const grant of grants) {
      const root = resolve(grant.root)
      const relativeStart = requested.startsWith(`${root}${sep}`) ? root : null
      if (!relativeStart) continue
      const tail = requested.slice(root.length + 1).split(sep)
      let current = root
      for (const segment of tail) {
        current = join(current, segment)
        try {
          if (lstatSync(current).isSymbolicLink()) {
            viaSymlink = true
            break
          }
        } catch {
          break
        }
      }
      if (viaSymlink) break
    }
  }
  if (resolved.exists) {
    // 真实目标不能是目录（软链接到目录的写入应被拒绝，而不是替换目录）。
    try {
      if (statSync(resolved.path).isDirectory()) {
        throw unsafeTargetError('真实目标是一个目录，不能用文件写入替换')
      }
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error
    }
  }
  // 2) 真实目标必须重新通过 WorkspaceGrant 写授权检查（含 root/失效/files 限制）。
  assertWriteGrant(resolved.path, grants)
  return {
    requestedPath: requested,
    targetPath: resolved.path,
    viaSymlink,
    linkChain: resolved.links,
  }
}

/**
 * 带软链接一致性复核的原子写入：
 * 临时文件写在与真实目标相同的目录（确保同文件系统 rename 原子）；
 * rename 前重新解析请求路径与授权，确认链接/目标没有在检查后切换，并可选复核磁盘版本。
 */
export async function atomicWriteResolvedTarget(
  target: ResolvedWriteTarget,
  content: string,
  options: {
    grants?: WorkspaceGrant[]
    expectedVersion?: string | null
    signal?: AbortSignal
  } = {},
): Promise<void> {
  const verified = await writeTempForTarget(target.targetPath, content)
  try {
    if (options.signal?.aborted) throw abortError(options.signal)
    if (options.grants) {
      const again = resolveWriteTarget(target.requestedPath, options.grants)
      if (again.targetPath !== target.targetPath) {
        throw fileConflictError('软链接在写入前切换了目标，已放弃本次写入')
      }
    }
    if (options.expectedVersion !== undefined) {
      const current = await readDiskVersion(target.targetPath)
      if (current !== options.expectedVersion) {
        throw fileConflictError('文件在写入落盘前被其他会话或外部修改')
      }
    }
    await rename(verified.temp, target.targetPath)
  } catch (error) {
    await unlink(verified.temp).catch(() => undefined)
    throw error
  }
}

async function writeTempForTarget(
  targetPath: string,
  content: string,
): Promise<{ temp: string; mode: number | undefined }> {
  const dir = dirname(targetPath)
  const temp = join(dir, `.${basename(targetPath)}.nioma-${randomUUID().slice(0, 8)}.tmp`)
  let mode: number | undefined
  try {
    mode = (await stat(targetPath)).mode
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
    return { temp, mode }
  } catch (error) {
    await unlink(temp).catch(() => undefined)
    throw error
  }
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
  /** 本次写入请求的字面路径（未跟随软链接）；用于检测链接目标切换。 */
  requestedPathKey?: string
  currentVersion: string | null
  nextContent: string
  coordination: FileCoordination
}): void {
  const { pathKey, currentVersion, nextContent, coordination } = options
  const { tracker, coordinator, runId } = coordination
  if (options.requestedPathKey) {
    const aliasTarget = tracker.observedAliasTarget(options.requestedPathKey)
    if (aliasTarget !== undefined && aliasTarget !== pathKey) {
      throw fileConflictError('该软链接在本运行读取后切换了指向的目标，当前写入基于过期的链接目标')
    }
  }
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
