import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectLinkedRoot } from '@nioma/protocol'
import {
  addLinkedRoots,
  inspectLinkPaths,
  listWorkspaceTree,
  removeLinkedRoot,
  resolveWorkspacePath,
  setLinkedRootMode,
  workspaceGrants,
} from './project-workspace'

const dirs: string[] = []

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-workspace-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(): { projectRoot: string; outer: string; project: { root: string; createdAt: number; linkedRoots?: ProjectLinkedRoot[] } } {
  const projectRoot = makeDir()
  const outer = makeDir()
  mkdirSync(join(projectRoot, 'src'))
  writeFileSync(join(projectRoot, 'a.md'), 'hi')
  mkdirSync(join(outer, 'docs'))
  writeFileSync(join(outer, 'docs', 'readme.md'), 'hello')
  // 与生产 toReal 一致用 native：Windows 上会把 TEMP 的 8.3 短名（RUNNER~1）展开成长路径。
  const realProjectRoot = realpathSync.native(projectRoot)
  const realOuter = realpathSync.native(outer)
  return {
    projectRoot: realProjectRoot,
    outer: realOuter,
    project: { root: realProjectRoot, createdAt: 1, linkedRoots: [] },
  }
}

describe('project-workspace', () => {
  it('inspects candidates and rejects paths inside the project or duplicates', () => {
    const { projectRoot, outer, project } = setup()
    const candidates = inspectLinkPaths(project, [outer, join(projectRoot, 'src'), join(outer, 'docs')])
    expect(candidates[0]).toMatchObject({ status: 'ok', kind: 'dir' })
    expect(candidates[1]).toMatchObject({ status: 'inside-project' })
    expect(candidates[2]).toMatchObject({ status: 'ok' })

    const roots = addLinkedRoots(project, [outer], 'read')
    const again = inspectLinkPaths({ ...project, linkedRoots: roots }, [outer, join(outer, 'docs')])
    expect(again[0]).toMatchObject({ status: 'duplicate' })
    // 已引用 outer 后，其子路径与之互相包含
    expect(again[1]).toMatchObject({ status: 'nested' })
  })

  it('grants read for read-only links and write for authorized links', () => {
    const { outer, project } = setup()
    const readRoots = addLinkedRoots(project, [outer], 'read')
    const readGrants = workspaceGrants({ ...project, linkedRoots: readRoots })
    expect(readGrants).toHaveLength(2)
    expect(readGrants[1]).toMatchObject({ mode: 'read', source: 'project-link' })
    expect(readRoots[0]?.authorizedAt).toBeUndefined()

    const writeRoots = addLinkedRoots(project, [outer], 'write')
    const writeGrants = workspaceGrants({ ...project, linkedRoots: writeRoots })
    expect(writeGrants[1]).toMatchObject({ mode: 'write', source: 'project-link' })
    expect(writeRoots[0]?.authorizedAt).toBeTypeOf('number')
  })

  it('rejects writes into a read-only link and resolves absolute paths in a link', () => {
    const { outer, project } = setup()
    const roots = addLinkedRoots(project, [outer], 'read')
    const withRead = { ...project, linkedRoots: roots }
    expect(() => resolveWorkspacePath(withRead, join(outer, 'docs', 'readme.md'), 'write')).toThrow('只读')
    expect(resolveWorkspacePath(withRead, join(outer, 'docs', 'readme.md'), 'read').absolute).toBe(
      join(outer, 'docs', 'readme.md'),
    )
    expect(() => resolveWorkspacePath(project, join(outer, 'docs', 'readme.md'), 'read')).toThrow()

    const writeRoots = setLinkedRootMode(roots, roots[0]!.id, 'write')
    expect(() =>
      resolveWorkspacePath({ ...project, linkedRoots: writeRoots }, join(outer, 'docs', 'readme.md'), 'write'),
    ).not.toThrow()
  })

  it('builds the tree with linked roots using absolute paths and marks missing links', () => {
    const { outer, project } = setup()
    const roots = addLinkedRoots(project, [outer], 'read')
    const tree = listWorkspaceTree({ ...project, linkedRoots: roots })
    const linkNode = tree.find((node) => node.linkId !== undefined)
    expect(linkNode).toMatchObject({ path: outer, linkMode: 'read', linkAvailable: true, type: 'dir' })
    expect(JSON.stringify(linkNode)).toContain(join(outer, 'docs').split('\\').join('/'))

    rmSync(outer, { recursive: true, force: true })
    const after = listWorkspaceTree({ ...project, linkedRoots: roots })
    expect(after.find((node) => node.linkId !== undefined)).toMatchObject({ linkAvailable: false })
  })

  it('removes links without touching disk and clears authorizedAt when revoking write', () => {
    const { outer, project } = setup()
    const roots = addLinkedRoots(project, [outer], 'write')
    const id = roots[0]!.id
    const revoked = setLinkedRootMode(roots, id, 'read')
    expect(revoked[0]).toMatchObject({ mode: 'read' })
    expect(revoked[0]?.authorizedAt).toBeUndefined()
    expect(removeLinkedRoot(roots, id)).toEqual([])
    expect(() => removeLinkedRoot(roots, 'missing')).toThrow('引用不存在')
  })
})
