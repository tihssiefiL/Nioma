import { describe, expect, it } from 'vitest'
import type { GitFileChange } from '@nioma/protocol'
import { buildChangeTree } from '../lib/change-tree'
import { countTreeFiles, diffLineClass, groupChanges } from './GitTab'

function change(path: string, overrides: Partial<GitFileChange> = {}): GitFileChange {
  return {
    path,
    state: 'modified',
    index: '',
    worktree: 'M',
    staged: false,
    unstaged: true,
    ...overrides,
  }
}

describe('groupChanges', () => {
  it('keeps staged and unstaged views of one file apart', () => {
    const groups = groupChanges([
      change('src/a.ts', { index: 'M', worktree: 'M', staged: true, unstaged: true }),
      change('src/new.ts', { state: 'untracked', worktree: '?', unstaged: true }),
      change('src/conflict.ts', { state: 'conflicted', unstaged: true }),
    ])
    const byKey = new Map(groups.map((group) => [group.key, group.files]))
    expect(byKey.get('staged')?.map((file) => file.path)).toEqual(['src/a.ts'])
    // 同一文件在「更改」里仍然是工作区那一份，不合并、不丢失。
    expect(byKey.get('changed')?.map((file) => file.path)).toEqual(['src/a.ts'])
    expect(byKey.get('untracked')?.map((file) => file.path)).toEqual(['src/new.ts'])
    expect(byKey.get('conflicted')?.map((file) => file.path)).toEqual(['src/conflict.ts'])
  })

  it('drops empty groups but always returns all four keys', () => {
    const groups = groupChanges([change('a.ts')])
    expect(groups).toHaveLength(4)
    expect(groups.filter((group) => group.files.length > 0)).toHaveLength(1)
  })
})

describe('countTreeFiles', () => {
  it('counts files across nested directories', () => {
    const tree = buildChangeTree([
      { path: 'src/a.ts', added: 0, removed: 0 },
      { path: 'src/lib/b.ts', added: 0, removed: 0 },
      { path: 'README.md', added: 0, removed: 0 },
    ])
    expect(countTreeFiles(tree)).toBe(3)
    const src = tree.find((node) => node.kind === 'dir' && node.path === 'src')
    expect(src && src.kind === 'dir' ? countTreeFiles(src.children) : 0).toBe(2)
  })
})

describe('diffLineClass', () => {
  it('separates body lines from headers and hunks', () => {
    expect(diffLineClass('+const a = 1')).toBe('is-add')
    expect(diffLineClass('-const a = 0')).toBe('is-del')
    expect(diffLineClass('@@ -1 +1 @@')).toBe('is-hunk')
    expect(diffLineClass('+++ b/a.ts')).toBe('is-meta')
    expect(diffLineClass('diff --git a/a.ts b/a.ts')).toBe('is-meta')
    expect(diffLineClass(' context')).toBe('')
  })
})
