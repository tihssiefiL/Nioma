import { realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { describeError } from '@nioma/protocol'

const PATH_OUTSIDE_GRANT = 'PATH_OUTSIDE_GRANT'

export interface WorkspaceGrant {
  root: string
  mode: 'read' | 'write'
  source: 'project' | 'session-attachment' | 'session-reference' | 'user-picked' | 'system'
  grantedAt: number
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

/**
 * Relative path from `root` to `target`, or null when `target` sits outside
 * `root`. Uses `relative` instead of a string prefix so the separator follows
 * the platform (`\` on Windows) and the root comparison stays case-insensitive
 * there, where `realpathSync` preserves the on-disk casing.
 */
function relativeInside(root: string, target: string): string | null {
  const rel = relative(root, target)
  if (rel === '') return ''
  if (isAbsolute(rel)) return null
  return rel.split(sep)[0] === '..' ? null : rel
}

export function assertInsideGrant(
  path: string,
  grants: WorkspaceGrant[],
): { grant: WorkspaceGrant; absolute: string; rel: string } {
  const absolute = toReal(path)

  for (const grant of grants) {
    const rel = relativeInside(toReal(grant.root), absolute)
    if (rel === null) continue
    return { grant, absolute, rel }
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
