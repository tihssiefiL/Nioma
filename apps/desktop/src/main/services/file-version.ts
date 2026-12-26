/**
 * 授权受限、异步、有大小的文件版本探针（第十三轮 P0）。
 *
 * 用途：委派重复治理在「跨批次复用」前确认声明文件是否真的没有变化。
 *
 * 约束：
 * - 路径解析与读取前全部经过 WorkspaceGrant（与 read/edit 工具同一套检查）；
 * - 未授权 / 已过期 / 已撤销 / 软链接指向项目外 / 悬空软链接：绝不读取内容；
 * - 先 lstat/stat 检查普通文件与大小上限，再以有界读取拿到内容做哈希；
 * - 超过大小上限的文件不使用长度冒充版本（返回不可验证，调用方禁止复用）；
 * - 不可读、非普通文件、目录软链接等同样标记不可验证，不错误复用；
 * - 全部异步 I/O，避免阻塞主进程事件循环；带可注入 IO 供测试证明未读取未授权内容。
 */

import { createHash } from 'node:crypto'
import { lstat as fsLstat, open as fsOpen, realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { checkGrantAccess, resolveWorkspacePath, type WorkspaceGrant } from './workspace'

/** 单文件参与内容哈希的大小上限；超过即视为无法可靠确认版本。 */
export const FILE_VERSION_MAX_BYTES = 1024 * 1024

export interface FileVersionStat {
  isFile(): boolean
  size: number
  mtimeMs: number
}

export interface FileVersionLstat {
  isSymbolicLink(): boolean
  isFile(): boolean
  isDirectory(): boolean
}

export type BoundedReadResult =
  | { ok: true; buffer: Buffer }
  | { ok: false; reason: 'too-large' | 'not-file' | 'unreadable' }

export interface FileVersionIo {
  realpath(path: string): Promise<string>
  lstat(path: string): Promise<FileVersionLstat>
  stat(path: string): Promise<FileVersionStat>
  /** 再次校验普通文件与大小上限后读取，最多读取 maxBytes 字节。 */
  readBounded(path: string, maxBytes: number): Promise<BoundedReadResult>
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === 'object' ? (error as { code?: string }).code : undefined
}

const DEFAULT_IO: FileVersionIo = {
  realpath: (path) => fsRealpath(path),
  lstat: async (path) => {
    const info = await fsLstat(path)
    return {
      isSymbolicLink: () => info.isSymbolicLink(),
      isFile: () => info.isFile(),
      isDirectory: () => info.isDirectory(),
    }
  },
  stat: async (path) => {
    const info = await fsStat(path)
    return { isFile: () => info.isFile(), size: info.size, mtimeMs: info.mtimeMs }
  },
  readBounded: async (path, maxBytes) => {
    let handle: Awaited<ReturnType<typeof fsOpen>> | null = null
    try {
      handle = await fsOpen(path, 'r')
      const info = await handle.stat()
      if (!info.isFile()) return { ok: false, reason: 'not-file' }
      if (info.size > maxBytes) return { ok: false, reason: 'too-large' }
      const capacity = Math.min(Math.max(info.size + 1, 1), maxBytes + 1)
      const buffer = Buffer.allocUnsafe(capacity)
      const { bytesRead } = await handle.read(buffer, 0, capacity, 0)
      if (bytesRead > maxBytes) return { ok: false, reason: 'too-large' }
      return { ok: true, buffer: buffer.subarray(0, bytesRead) }
    } catch {
      return { ok: false, reason: 'unreadable' }
    } finally {
      await handle?.close().catch(() => undefined)
    }
  },
}

export type FileVersionEntryState =
  | 'file'
  | 'missing'
  | 'outside'
  | 'expired'
  | 'unreadable'
  | 'too-large'
  | 'not-file'
  | 'dangling-symlink'
  | 'path-changed'

export interface FileVersionEntry {
  path: string
  state: FileVersionEntryState
  bytesRead: number
}

export interface FileVersionSnapshot {
  /** 所有声明路径的联合摘要；空路径列表为 undefined。 */
  digest?: string
  /** 只有当每个声明路径都得到可靠版本（文件内容或可靠缺失）时才为 true。 */
  verifiable: boolean
  bytesRead: number
  /** 实际读取过内容的真实路径（诊断/测试用）。 */
  readPaths: string[]
  entries: FileVersionEntry[]
}

export interface HashFileVersionsOptions {
  cwd: string
  paths: readonly string[]
  grants: readonly WorkspaceGrant[]
  maxBytes?: number
  io?: Partial<FileVersionIo>
}

/**
 * 对声明路径建立授权受限版本快照。
 *
 * 仅在真实路径通过 WorkspaceGrant 且是受大小上限约束的普通文件时读取内容；
 * 其余情况记录状态并令 `verifiable=false`，调用方不得据此复用旧任务结果。
 */
export async function hashFileVersions(options: HashFileVersionsOptions): Promise<FileVersionSnapshot> {
  const io: FileVersionIo = { ...DEFAULT_IO, ...options.io }
  const maxBytes = options.maxBytes ?? FILE_VERSION_MAX_BYTES
  const grants = [...options.grants]
  const unique = [...new Set(options.paths.map((path) => path.trim()).filter(Boolean))].sort()
  if (unique.length === 0) {
    return { verifiable: true, bytesRead: 0, readPaths: [], entries: [] }
  }

  const hash = createHash('sha256')
  const entries: FileVersionEntry[] = []
  const readPaths: string[] = []
  let bytesRead = 0
  let verifiable = true

  const addEntry = (path: string, state: FileVersionEntryState, extra: string, read = 0): void => {
    entries.push({ path, state, bytesRead: read })
    hash.update(`${path}\u0000${state}\u0000${extra}\u0000`)
    if (state !== 'file' && state !== 'missing') verifiable = false
  }

  for (const raw of unique) {
    const lexical = resolve(resolveWorkspacePath(raw, options.cwd))

    // 1) 字面路径不存在：先确认授权范围（无内容可读）再记录可靠 missing。
    let linkInfo: FileVersionLstat
    try {
      linkInfo = await io.lstat(lexical)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        const access = checkGrantAccess(lexical, grants)
        if (!access.ok) {
          addEntry(lexical, access.reason === 'expired' ? 'expired' : 'outside', '')
        } else {
          addEntry(lexical, 'missing', 'absent')
        }
        continue
      }
      addEntry(lexical, 'unreadable', code ?? 'error')
      continue
    }

    // 2) 悬挂软链接绝不当成普通缺失：单独标记不可验证。
    if (linkInfo.isSymbolicLink()) {
      let real: string
      try {
        real = await io.realpath(lexical)
      } catch (error) {
        const code = errorCode(error)
        addEntry(lexical, code === 'ENOENT' ? 'dangling-symlink' : 'unreadable', code ?? 'link')
        continue
      }
      const handled = await readAuthorized(io, lexical, real, grants, maxBytes)
      if (handled.entry) {
        entries.push(handled.entry)
        hash.update(`${lexical}\u0000${handled.entry.state}\u0000${handled.payload}\u0000`)
        if (handled.entry.state !== 'file') verifiable = false
        if (handled.entry.bytesRead > 0) {
          bytesRead += handled.entry.bytesRead
          if (handled.readPath) readPaths.push(handled.readPath)
        }
        continue
      }
      // readAuthorized 返回空 entry 表示读取成功且已返回 payload/readPath。
      entries.push(handled.successEntry!)
      hash.update(`${lexical}\u0000file\u0000${handled.payload}\u0000`)
      bytesRead += handled.successEntry!.bytesRead
      if (handled.readPath) readPaths.push(handled.readPath)
      continue
    }

    if (linkInfo.isDirectory()) {
      addEntry(lexical, 'not-file', 'directory')
      continue
    }

    // 3) 非软链接路径：真实化祖先目录软链接后再做授权检查。
    let real: string
    try {
      real = await io.realpath(lexical)
    } catch (error) {
      const code = errorCode(error)
      if (code === 'ENOENT') addEntry(lexical, 'missing', 'absent')
      else addEntry(lexical, 'unreadable', code ?? 'realpath')
      continue
    }
    const handled = await readAuthorized(io, lexical, real, grants, maxBytes)
    if (handled.entry) {
      entries.push(handled.entry)
      hash.update(`${lexical}\u0000${handled.entry.state}\u0000${handled.payload}\u0000`)
      if (handled.entry.state !== 'file') verifiable = false
      if (handled.entry.bytesRead > 0) {
        bytesRead += handled.entry.bytesRead
        if (handled.readPath) readPaths.push(handled.readPath)
      }
      continue
    }
    entries.push(handled.successEntry!)
    hash.update(`${lexical}\u0000file\u0000${handled.payload}\u0000`)
    bytesRead += handled.successEntry!.bytesRead
    if (handled.readPath) readPaths.push(handled.readPath)
  }

  return {
    digest: hash.digest('hex'),
    verifiable,
    bytesRead,
    readPaths,
    entries,
  }
}

type AuthorizedRead =
  | {
      entry: FileVersionEntry
      payload: string
      readPath?: string
      successEntry?: undefined
    }
  | {
      entry?: undefined
      payload: string
      readPath?: string
      successEntry: FileVersionEntry
    }

async function readAuthorized(
  io: FileVersionIo,
  rawPath: string,
  realPath: string,
  grants: readonly WorkspaceGrant[],
  maxBytes: number,
): Promise<AuthorizedRead> {
  // 授权检查必须在任何 stat/读取之前完成。
  const access = checkGrantAccess(realPath, [...grants])
  if (!access.ok) {
    return {
      entry: { path: rawPath, state: access.reason === 'expired' ? 'expired' : 'outside', bytesRead: 0 },
      payload: '',
    }
  }
  if (access.absolute !== realPath) {
    // 路径在检查间隙发生变化：保守判为不可验证，不读取。
    return { entry: { path: rawPath, state: 'path-changed', bytesRead: 0 }, payload: '' }
  }

  let info: FileVersionStat
  try {
    info = await io.stat(realPath)
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') {
      return { entry: { path: rawPath, state: 'missing', bytesRead: 0 }, payload: 'absent' }
    }
    return { entry: { path: rawPath, state: 'unreadable', bytesRead: 0 }, payload: code ?? 'stat' }
  }
  if (!info.isFile()) {
    return { entry: { path: rawPath, state: 'not-file', bytesRead: 0 }, payload: 'not-file' }
  }
  if (info.size > maxBytes) {
    return { entry: { path: rawPath, state: 'too-large', bytesRead: 0 }, payload: `size:${info.size}` }
  }

  const read = await io.readBounded(realPath, maxBytes)
  if (!read.ok) {
    return {
      entry: { path: rawPath, state: read.reason, bytesRead: 0 },
      payload: read.reason,
    }
  }
  if (read.buffer.length > maxBytes) {
    return { entry: { path: rawPath, state: 'too-large', bytesRead: 0 }, payload: 'grew' }
  }
  const digest = createHash('sha256').update(read.buffer).digest('hex')
  const entry: FileVersionEntry = {
    path: rawPath,
    state: 'file',
    bytesRead: read.buffer.length,
  }
  return {
    entry: undefined,
    payload: `${digest}:${info.size}:${Math.trunc(info.mtimeMs)}`,
    readPath: access.absolute,
    successEntry: entry,
  }
}
