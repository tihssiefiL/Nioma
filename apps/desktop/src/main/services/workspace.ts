import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { describeError } from '@nioma/protocol'

const PATH_OUTSIDE_GRANT = 'PATH_OUTSIDE_GRANT'

export interface WorkspaceGrant {
  root: string
  mode: 'read' | 'write'
  source: 'project' | 'session-attachment' | 'session-reference' | 'user-picked' | 'system'
  grantedAt: number
}

/** Path flavour for containment checks; injectable so win32 rules stay testable on any host. */
export interface PathFlavour {
  relative: (from: string, to: string) => string
  isAbsolute: (path: string) => boolean
}

const PLATFORM_PATH: PathFlavour = { relative, isAbsolute }

/**
 * Whether `target` is `base` itself or lives under it.
 *
 * Compared through `relative()` instead of string prefixes: a prefix such as
 * `root + '/'` never matches on Windows, where the separator is `\`, and it
 * would also accept a sibling like `/work/project-2` for the root
 * `/work/project`. `path.win32` additionally compares case-insensitively,
 * which matches how Windows itself resolves paths.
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
  return rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')
}

export function toReal(path: string): string {
  // Resolve the deepest existing ancestor so symlinks are normalized;
  // a missing tail stays literal but keeps the resolved ancestor prefix.
  const absolute = resolve(path)

  try {
    return realpathSync(absolute)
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
        const realAncestor = realpathSync(current)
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
  const hit = grants.find((grant) => isInsideBase(absolute, toReal(grant.root)))

  if (!hit) {
    throw new Error(describeError('PATH_OUTSIDE_GRANT', path))
  }

  const root = toReal(hit.root)
  return {
    grant: hit,
    absolute,
    rel: relative(root, absolute),
  }
}

export function assertWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const { grant } = assertInsideGrant(path, grants)
  if (grant.mode !== 'write') {
    throw new Error(describeError('GRANT_READ_ONLY', path))
  }
}

export { PATH_OUTSIDE_GRANT }
