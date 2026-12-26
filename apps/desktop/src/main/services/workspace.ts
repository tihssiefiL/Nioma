import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describeError } from '@nioma/protocol'

const PATH_OUTSIDE_GRANT = 'PATH_OUTSIDE_GRANT'

export interface WorkspaceGrant {
  root: string
  mode: 'read' | 'write'
  source:
    | 'project'
    | 'project-link'
    | 'session-attachment'
    | 'session-reference'
    | 'general-workspace'
    | 'session-temporary'
    | 'user-picked'
    | 'system'
  grantedAt: number
  /** 临时授权的稳定 id；每次访问按它判断是否已被撑销。 */
  grantId?: string
  /** 过期时间（epoch ms）；缺省不过期。 */
  expiresAt?: number
  /** 限定文件集合（相对 root 的固定路径）；存在时只能访问这些文件。 */
  files?: readonly string[]
}

/**
 * 已撑销的临时授权 id。
 *
 * 只活在运行时进程内：主进程撑销授权时通过 `revokeGrants` 消息把它推过来。
 * 授权是每轮启动时的快照，只有这层「活」的集合能让**正在执行」的旧调用也立刻失效。
 */
const revokedGrantIds = new Set<string>()

export function markGrantRevoked(grantId: string): void {
  revokedGrantIds.add(grantId)
}

export function isGrantRevoked(grantId: string): boolean {
  return revokedGrantIds.has(grantId)
}

/** 授权是否仍然有效（未过期、未撑销）。 */
export function isGrantLive(grant: WorkspaceGrant, now = Date.now()): boolean {
  if (grant.expiresAt !== undefined && now >= grant.expiresAt) return false
  if (grant.grantId && revokedGrantIds.has(grant.grantId)) return false
  return true
}

/** 限定文件集合的授权：只允许精确命中列表里的文件，不允许目录遍历。 */
function grantAllowsPath(grant: WorkspaceGrant, root: string, absolute: string): boolean {
  if (!grant.files || grant.files.length === 0) return true
  for (const file of grant.files) {
    if (absolute === toReal(join(root, file))) return true
  }
  return false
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

/**
 * 解析工具参数的路径：相对路径一律基于**任务工作目录**（不是进程 cwd）。
 *
 * 读/写/编辑工具与结果证据检查共用同一套规则，避免两边对同一参数得出不同
 * 路径（尤其是多项目共用 utilityProcess 时）。
 */
export function resolveWorkspacePath(requested: string, cwd: string): string {
  const raw = requested.trim()
  if (!raw || raw === '.') return cwd
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

export type GrantAccessCheck =
  | { ok: true; grant: WorkspaceGrant; absolute: string; rel: string }
  | { ok: false; reason: 'expired' | 'outside' }

/**
 * 纯查询版授权检查：与 assertInsideGrant 使用完全相同的包含/失效/文件集合规则，
 * 但把结果返回给调用方（文件证据探针据此区分「未授权不读」与「已授权未命中」）。
 * `path` 可以是尚未 realpath 的路径；这里统一规范化。
 */
export function checkGrantAccess(path: string, grants: WorkspaceGrant[]): GrantAccessCheck {
  const absolute = toReal(path)
  let expired = false

  for (const grant of grants) {
    const root = toReal(grant.root)
    if (!isInsideBase(absolute, root)) continue
    // 失效的授权直接跳过：被撤销 / 过期的临时目录不能再用，也不允许
    // 在同一个路径上降级成其他授权以外的例外。
    if (!isGrantLive(grant)) {
      expired = true
      continue
    }
    if (!grantAllowsPath(grant, root, absolute)) continue
    return { ok: true, grant, absolute, rel: relative(root, absolute) }
  }

  return expired ? { ok: false, reason: 'expired' } : { ok: false, reason: 'outside' }
}

export function assertInsideGrant(
  path: string,
  grants: WorkspaceGrant[],
): { grant: WorkspaceGrant; absolute: string; rel: string } {
  const result = checkGrantAccess(path, grants)
  if (result.ok) return { grant: result.grant, absolute: result.absolute, rel: result.rel }
  if (result.reason === 'expired') throw new Error(describeError('GRANT_EXPIRED', path))
  throw new Error(describeError('PATH_OUTSIDE_GRANT', path))
}

export function assertWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const { grant } = assertInsideGrant(path, grants)
  if (grant.mode !== 'write') {
    throw new Error(describeError('GRANT_READ_ONLY', path))
  }
}

/**
 * 按「用户请求的字面路径」检查写授权（不跟随软链接）。
 *
 * 与 assertWriteGrant 的区别：后者通过 toReal 跟随软链接检查真实目标。
 * 写入软链接时两者都必须通过——请求路径必须位于写授权目录内，且它指向的
 * 真实目标也必须重新通过写授权检查；否则一个位于项目内、指向项目外的软链接
 * 会让「按字面路径检查」看起来合法。
 */
export function assertLiteralWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const literal = resolve(path)
  let expired = false
  for (const grant of grants) {
    const root = resolve(grant.root)
    const realRoot = toReal(grant.root)
    if (!isInsideBase(literal, root) && !isInsideBase(literal, realRoot)) continue
    if (!isGrantLive(grant)) {
      expired = true
      continue
    }
    if (grant.mode !== 'write') {
      throw new Error(describeError('GRANT_READ_ONLY', path))
    }
    return
  }
  if (expired) throw new Error(describeError('GRANT_EXPIRED', path))
  throw new Error(describeError('PATH_OUTSIDE_GRANT', path))
}

export { PATH_OUTSIDE_GRANT }
