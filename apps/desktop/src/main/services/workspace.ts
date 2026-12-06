import { realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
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

export function assertInsideGrant(
  path: string,
  grants: WorkspaceGrant[],
): { grant: WorkspaceGrant; absolute: string; rel: string } {
  const absolute = toReal(path)
  const hit = grants.find((grant) => {
    const root = toReal(grant.root)
    if (absolute === root) return true
    return absolute.startsWith(root + '/')
  })

  if (!hit) {
    throw new Error(describeError('PATH_OUTSIDE_GRANT', path))
  }

  const root = toReal(hit.root)
  return {
    grant: hit,
    absolute,
    rel: absolute === root ? '' : absolute.slice(root.length + 1),
  }
}

export function assertWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const { grant } = assertInsideGrant(path, grants)
  if (grant.mode !== 'write') {
    throw new Error(describeError('GRANT_READ_ONLY', path))
  }
}

export { PATH_OUTSIDE_GRANT }
