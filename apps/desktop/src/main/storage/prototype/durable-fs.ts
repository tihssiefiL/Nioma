import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { notifyWriteCommitted, type TransactionWriteContext } from '../transaction-write-observer.ts'

/**
 * 原型层持久化与路径安全工具（M9 第二轮）。
 *
 * - 元数据/状态文件先写临时文件并 fsync，再原子 rename，最后尽量 fsync 父目录；
 * - 所有相对路径在落盘/清理前严格校验，拒绝绝对路径、上级逃逸与非法组成；
 * - 路径类型判断使用 lstat，区分普通文件、目录、软链接与缺失，删除前绝不
 *   跟随软链接递归清理。
 */

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export interface DurableWriteOptions {
  mode?: number
  /** 仅迁移事务传入的显式写入上下文；默认存储不传。 */
  writeContext?: TransactionWriteContext | null
}

function sleepMs(ms: number): void {
  const sab = new SharedArrayBuffer(4)
  Atomics.wait(new Int32Array(sab), 0, 0, ms)
}

/**
 * Windows 上 rename 覆盖目标时，如果目标正被快照硬链接/复制或其他进程短暂打开，
 * 会瞬时返回 EPERM/EACCES/EBUSY；做有界重试，不能把瞬时占用当成永久权限错误。
 */
function renameAtomicTarget(tmp: string, path: string): void {
  const maxAttempts = process.platform === 'win32' ? 10 : 1
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, path)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // 只对共享冲突类瞬时错误做短暂重试；不吞掉 EACCES 权限错误，
      // 否则会掩盖故障注入与真实的权限失败。
      const transient = code === 'EPERM' || code === 'EBUSY'
      if (attempt + 1 < maxAttempts && transient) {
        sleepMs(5)
        continue
      }
      throw error
    }
  }
}

export function writeFileAtomicDurable(
  path: string,
  data: Buffer | string,
  options: DurableWriteOptions = {},
): void {
  // 单文件原子替换（写临时文件 + fsync + rename）本身对一致快照可见的只有
  // 旧版本或新版本完整文件；跨文件事务由 withStorageWriteTransaction 单独持锁。
  const mode = options.mode ?? 0o600
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd: number | null = null
  try {
    fd = openSync(tmp, 'wx', mode)
    const buffer = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    let offset = 0
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset)
      if (!Number.isFinite(written) || written <= 0) {
        const error = new Error('短写：writeSync 未写入任何字节') as NodeJS.ErrnoException
        error.code = 'EIO'
        throw error
      }
      offset += written
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    renameAtomicTarget(tmp, path)
    fsyncDirectory(dirname(path))
    // 第二十九轮：原子替换提交后只向调用方显式传入的事务上下文报告归属。
    notifyWriteCommitted(path, options.writeContext)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件可能尚未创建；清理失败不覆盖原始错误 */
    }
    throw error
  }
}

/** 尽力 fsync 目录项（部分平台/文件系统不支持时忽略）。 */
export function fsyncDirectory(dir: string): void {
  let fd: number | null = null
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch {
    /* 目录 fsync 在个别文件系统不可用，不影响已完成的 rename 语义 */
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

export function writeJsonAtomicDurable(
  path: string,
  value: unknown,
  options: DurableWriteOptions = {},
): void {
  writeFileAtomicDurable(path, `${JSON.stringify(value, null, 2)}\n`, options)
}

export type PathKind = 'missing' | 'file' | 'directory' | 'symlink' | 'other'

export function pathKind(path: string): PathKind {
  try {
    const st = lstatSync(path)
    if (st.isSymbolicLink()) return 'symlink'
    if (st.isDirectory()) return 'directory'
    if (st.isFile()) return 'file'
    return 'other'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
    throw error
  }
}

/**
 * 校验相对路径：只允许普通 POSIX 风格相对路径，拒绝绝对路径、反斜杠、NUL、
 * 空段、`.`/`..` 段与 Windows 盘符前缀。
 */
export function assertSafeRelativePath(value: unknown, label = '路径'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label}必须是非空字符串`)
  }
  if (value.includes('\0') || value.includes('\\')) {
    throw new Error(`${label}包含非法字符`)
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new Error(`${label}不能是绝对路径`)
  }
  if (value.endsWith('/')) {
    throw new Error(`${label}不能以斜杠结尾`)
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`${label}包含非法路径片段`)
    }
  }
  return segments.join('/')
}

export function resolveInside(rootDir: string, relativePath: string): string {
  const rel = assertSafeRelativePath(relativePath)
  const root = resolve(rootDir)
  const target = resolve(root, rel)
  const back = relative(root, target)
  if (back === '' || back.startsWith(`..${sep}`) || back === '..' || back.startsWith('/')) {
    throw new Error('目标路径超出允许目录')
  }
  return target
}

export const GENERATION_NAME_RE = /^gen-[a-z0-9][a-z0-9-]{1,62}$/

export function assertGenerationName(name: unknown): string {
  if (typeof name !== 'string' || !GENERATION_NAME_RE.test(name)) {
    throw new Error(`非法加密代目录名称：${String(name)}`)
  }
  return name
}

export function fileIdentity(path: string): {
  size: number
  mtimeMs: number
  ino: string
  dev: string
} {
  const st = statSync(path)
  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    ino: String(st.ino),
    dev: String(st.dev),
  }
}

export function readFileRegular(path: string): Buffer {
  if (pathKind(path) !== 'file') throw new Error(`不是普通文件：${path}`)
  return readFileSync(path)
}

export function joinInside(rootDir: string, relativePath: string): string {
  return join(resolve(rootDir), assertSafeRelativePath(relativePath))
}
