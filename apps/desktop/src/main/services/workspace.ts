import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const PATH_OUTSIDE_GRANT = 'PATH_OUTSIDE_GRANT'

export interface WorkspaceGrant {
  root: string
  mode: 'read' | 'write'
  source: 'project' | 'session-attachment' | 'user-picked'
  grantedAt: number
}

export function toReal(path: string): string {
  // Resolve the deepest existing ancestor so symlinks inside the path
  // (including the leaf) are normalized; missing tails stay literal.
  const absolute = resolve(path)
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

export function assertInsideGrant(
  path: string,
  grants: WorkspaceGrant[],
): { grant: WorkspaceGrant; absolute: string; rel: string } {
  const absolute = toReal(path)
  const hit = grants.find((grant) => {
    if (absolute === grant.root) return true
    return absolute.startsWith(grant.root + '/')
  })

  if (!hit) {
    throw new Error(PATH_OUTSIDE_GRANT)
  }

  return {
    grant: hit,
    absolute,
    rel: absolute.slice(hit.root.length + 1),
  }
}

export function assertWriteGrant(path: string, grants: WorkspaceGrant[]): void {
  const { grant } = assertInsideGrant(path, grants)
  if (grant.mode !== 'write') {
    throw new Error('GRANT_READ_ONLY')
  }
}

export { PATH_OUTSIDE_GRANT }
