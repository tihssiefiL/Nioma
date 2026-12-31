/**
 * Round 24.3.1.1：隔离工作区落盘（符号链接与 realpath 逃逸拒绝）。
 *
 * 所有模型可影响的文件内容都先经过 {@link validateSandboxFileSet} 的策略校验，
 * 再逐段校验父目录不是符号链接、落盘后再次用 realpath 确认仍在沙箱根内。
 * 写入使用 `wx`（排他创建）与 0600 权限，禁止覆盖已存在文件或跟随符号链接。
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { validateSandboxFileSet } from './sandbox-policy'

export class SandboxPathError extends Error {
  constructor(public readonly reason: string) {
    super(`sandbox_path_rejected:${reason}`)
    this.name = 'SandboxPathError'
  }
}

/** 目标真实路径是否位于给定沙箱真实根目录内（含根本身）。 */
export function isInsideRealRoot(rootReal: string, targetReal: string): boolean {
  if (targetReal === rootReal) return true
  const prefix = rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`
  return targetReal.startsWith(prefix)
}

/** 相对路径逐段检查：已存在的段不能是符号链接，中间段必须是目录。 */
function assertNoSymlinkChain(rootReal: string, relPath: string): void {
  const segments = relPath.split('/')
  let current = rootReal
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!
    current = join(current, segment)
    const isLast = index === segments.length - 1
    if (!existsSync(current)) {
      // 不存在的后续段不会被创建为符号链接，直接放行（mkdir 后仍会复核 realpath）。
      continue
    }
    const stat = lstatSync(current)
    if (stat.isSymbolicLink()) throw new SandboxPathError(`symlink_segment_forbidden:${relPath}`)
    if (isLast) {
      if (!stat.isFile()) throw new SandboxPathError(`target_not_regular_file:${relPath}`)
    } else if (!stat.isDirectory()) {
      throw new SandboxPathError(`parent_not_directory:${relPath}`)
    }
  }
}

/**
 * 把一组已通过策略校验的文件安全写入沙箱根目录下的相对路径。
 * 任何路径逃逸、符号链接、二次 realpath 越界都会抛 {@link SandboxPathError}。
 */
export function writeSandboxFiles(root: string, files: Record<string, string>): void {
  if (!existsSync(root)) throw new SandboxPathError('sandbox_root_missing')
  const rootReal = realpathSync(root)
  const checked = validateSandboxFileSet(files)
  if (!checked.ok) throw new SandboxPathError(checked.reason)
  for (const [relPath, content] of checked.set.files) {
    const target = join(rootReal, relPath)
    const rel = relative(rootReal, target)
    if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) {
      throw new SandboxPathError(`path_escape:${relPath}`)
    }
    assertNoSymlinkChain(rootReal, relPath)
    mkdirSync(dirname(target), { recursive: true })
    const parentReal = realpathSync(dirname(target))
    if (!isInsideRealRoot(rootReal, parentReal)) {
      throw new SandboxPathError(`symlink_escape:${relPath}`)
    }
    writeFileSync(target, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    const writtenReal = realpathSync(target)
    if (!isInsideRealRoot(rootReal, writtenReal)) {
      throw new SandboxPathError(`realpath_escape:${relPath}`)
    }
  }
}
