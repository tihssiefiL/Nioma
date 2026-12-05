import { describe, expect, it } from 'vitest'
import type { ChangedFile } from '@nioma/protocol'
import { buildChangeTree, changeStats, type ChangeDirNode, type ChangeTreeNode } from './change-tree'

function file(path: string, added = 1, removed = 0, extra?: Partial<ChangedFile>): ChangedFile {
  return { path, added, removed, ...extra }
}

function dir(node: ChangeTreeNode | undefined): ChangeDirNode {
  if (!node || node.kind !== 'dir') throw new Error(`expected dir, got ${node?.kind ?? 'undefined'}`)
  return node
}

describe('buildChangeTree', () => {
  it('groups files by parent dir, dirs first then files', () => {
    const tree = buildChangeTree(
      [
        file('/proj/src/main.ts', 5, 2),
        file('/proj/README.md', 2, 0),
        file('/proj/src/lib/util.ts', 3, 1),
      ],
      '/proj',
    )
    expect(tree.map((node) => node.name)).toEqual(['src', 'README.md'])
    const src = dir(tree[0])
    expect(src.path).toBe('src')
    expect(src.children.map((node) => node.name)).toEqual(['lib', 'main.ts'])
  })

  it('compresses single-branch dir chains into one row', () => {
    const tree = buildChangeTree([file('/proj/a/b/c/deep.ts')], '/proj')
    expect(tree).toHaveLength(1)
    const chain = dir(tree[0])
    expect(chain.name).toBe('a/b/c')
    expect(chain.path).toBe('a/b/c')
    expect(chain.children.map((node) => node.name)).toEqual(['deep.ts'])
  })

  it('keeps real hierarchy when a level has sibling files or dirs', () => {
    const tree = buildChangeTree(
      [file('/proj/a/b/c/deep.ts'), file('/proj/a/top.ts')],
      '/proj',
    )
    const a = dir(tree[0])
    expect(a.name).toBe('a')
    expect(a.children.map((node) => node.name)).toEqual(['b/c', 'top.ts'])
  })

  it('sorts dirs and files with numeric-aware ordering', () => {
    const tree = buildChangeTree(
      [
        file('/proj/v10/x.ts'),
        file('/proj/v2/x.ts'),
        file('/proj/file10.ts'),
        file('/proj/file2.ts'),
      ],
      '/proj',
    )
    expect(tree.map((node) => node.name)).toEqual(['v2', 'v10', 'file2.ts', 'file10.ts'])
  })

  it('relativizes absolute paths against rootPath (trailing slash tolerated)', () => {
    const tree = buildChangeTree([file('/proj/src/a.ts')], '/proj/')
    expect(tree.map((node) => node.name)).toEqual(['src'])
    expect(dir(tree[0]).children[0]).toMatchObject({ kind: 'file', relPath: 'src/a.ts' })
  })

  it('normalizes backslashes and falls back to stripping leading slashes', () => {
    const win = buildChangeTree([file('C:\\proj\\src\\a.ts')], 'C:\\proj')
    expect(dir(win[0]).name).toBe('src')

    const noRoot = buildChangeTree([file('/proj/src/a.ts')])
    expect(noRoot.map((node) => node.name)).toEqual(['proj/src'])

    const outside = buildChangeTree([file('/other/x.ts')], '/proj')
    expect(outside.map((node) => node.name)).toEqual(['other'])
  })

  it('keeps same-named files in different dirs separate and skips empty paths', () => {
    const tree = buildChangeTree(
      [file('/proj/src/a.ts'), file('/proj/lib/a.ts'), file('/')],
      '/proj',
    )
    expect(tree.map((node) => node.name)).toEqual(['lib', 'src'])
    expect(buildChangeTree([])).toEqual([])
  })
})

describe('changeStats', () => {
  it('sums files/added/removed recursively, including reverted files', () => {
    const tree = buildChangeTree(
      [
        file('/proj/src/main.ts', 5, 2),
        file('/proj/src/lib/util.ts', 3, 1, { reverted: true }),
        file('/proj/README.md', 2, 0),
      ],
      '/proj',
    )
    expect(changeStats(tree)).toEqual({ files: 3, added: 10, removed: 3 })
    expect(changeStats(dir(tree[0]).children)).toEqual({ files: 2, added: 8, removed: 3 })
    expect(changeStats([])).toEqual({ files: 0, added: 0, removed: 0 })
  })
})