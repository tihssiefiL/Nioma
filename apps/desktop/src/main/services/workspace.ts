import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describeError } from '@nioma/protocol'

const PATH_OUTSIDE_GRANT = 'PATH_OUTSIDE_GRANT'

export interface WorkspaceGrant {
  root: string
  mode: 'read' | 'write'
  source: 'project' | 'project-link' | 'session-attachment' | 'session-reference' | 'user-picked' | 'system'
  grantedAt: number
}

/** Path flavour for containment checks; injectable so win32 rules stay testable on any host. */
export interface PathFlavour {
  relative: (from: string, to: string) => string
  isAbsolute: (path: string) => boolean
  sep: string
}

const PLATFORM_PATH: PathFlavour = { relative, isAbsolute, sep }

/**
 * Whether `target` is `base` itself or lives under it.
 *
 * Compared through `relative()` instead of a string prefix: a hardcoded `'/'`
 * separator never matches on Windows, where paths use `\`, and `realpathSync`
 * there preserves the on-disk casing while `relative` compares
 * case-insensitively — which is how Windows itself resolves paths. A prefix
 * check would also accept a sibling such as `/work/project-2` for the root
 * `/work/project`; here only a real parent step (`..`) counts as outside.
 */
export function isInsideBase(
  target: string,
  base: string,
  flavour: PathFlavour = PLATFORM_PATH,
): boolean {
  const rel = flavour.relative(base, target)
  if (rel === '') return true
  // A different drive (win32) yields an absolute path back.
  if (flavour.isAbsolute(rel)) return false
  // `..foo` is a legitimate child name; only a real parent step is outside.
  return rel !== '..' && !rel.startsWith(`..${flavour.sep}`)
}

/**
 * 盘符根 / 文件系统根（`C:\`、`/`）：`dirname` 返回自身。
 *
 * 这两类路径能当项目根但没有任何意义：整盘扫描、整盘写授权、整卷递归监听都超出项目边界。
 * 文件系统判定的入口只留这一处，项目创建与目录监听用同一套口径。
 */
export function isFilesystemRoot(path: string): boolean {
  return dirname(path) === path
}

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]$/

/**
 * 文件系统根、Windows 盘符根、用户主目录本身都不允许作为授权根（项目引用、会话引用同口径）。
 * 已通过 `toReal` 归一化后的路径传入。
 */
export function isForbiddenRootPath(realPath: string): boolean {
  if (realPath === '/' || realPath === '\\') return true
  if (WINDOWS_DRIVE_ROOT.test(realPath)) return true
  return realPath === toReal(homedir())
}

export function toReal(path: string): string {
  // Resolve the deepest existing ancestor so symlinks are normalized;
  // a missing tail stays literal but keeps the resolved ancestor prefix.
  const absolute = resolve(path)

  try {
    // native 版在 Windows 上会展开 8.3 短路径（如 TEMP 里的 RUNNER~1）：
    // PowerShell 等进程上报的 cwd 是系统解析后的长路径，普通 realpath 不展开
    // 短名，前缀比对会失败把正常路径误判成越界。
    return realpathSync.native(absolute)
  } catch {
    // Walk up to the nearest existing ancestor.
    let current = absolute
    const tail: string[] = []

    for (;;) {
      const parent = dirname(current)
      if (parent === current) return absolute

      tail.unshift(basename(current))
      current = parent

      try {
        const realAncestor = realpathSync.native(current)
        return tail.length > 0 ? join(realAncestor, ...tail) : realAncestor
      } catch {
        // keep walking up
      }
    }
  }
}

export function assertInsideGrant(
  path: string,
  grants: WorkspaceGrant[],
): { grant: WorkspaceGrant; absolute: string; rel: string } {
  const absolute = toReal(path)

  for (const grant of grants) {
    const root = toReal(grant.root)
    if (!isInsideBase(absolute, root)) continue
    return { grant, absolute, rel: relative(root, absolute) }
  }

  throw new Error(describeError('PATH_OUTSIDE_GRANT', path))
}

export function assertWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const { grant } = assertInsideGrant(path, grants)
  if (grant.mode !== 'write') {
    throw new Error(describeError('GRANT_READ_ONLY', path))
  }
}

export { PATH_OUTSIDE_GRANT }
