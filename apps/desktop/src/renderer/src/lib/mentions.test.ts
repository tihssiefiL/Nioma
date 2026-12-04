import { describe, expect, it } from 'vitest'
import {
  activeMentionQuery,
  filterMentionCandidates,
  flattenTree,
  removeMention,
  resolveMentions,
} from './mentions'
import type { FileNode } from '@nioma/protocol'

const tree: FileNode[] = [
  {
    name: 'src',
    path: 'src',
    type: 'dir',
    children: [
      { name: 'main.ts', path: 'src/main.ts', type: 'file' },
      {
        name: 'lib',
        path: 'src/lib',
        type: 'dir',
        children: [{ name: 'util.ts', path: 'src/lib/util.ts', type: 'file' }],
      },
    ],
  },
  { name: 'package.json', path: 'package.json', type: 'file' },
]

describe('flattenTree', () => {
  it('produces an ordered list and a path lookup including dirs', () => {
    const { list, byPath } = flattenTree(tree)
    expect(list.map((entry) => entry.path)).toEqual([
      'src',
      'src/main.ts',
      'src/lib',
      'src/lib/util.ts',
      'package.json',
    ])
    expect(byPath.get('src/lib')?.type).toBe('dir')
    expect(byPath.get('package.json')?.type).toBe('file')
  })
})

describe('activeMentionQuery', () => {
  it('captures the token right before the caret', () => {
    expect(activeMentionQuery('看一下 @pack', '看一下 @pack'.length)).toBe('pack')
    expect(activeMentionQuery('@src', 4)).toBe('src')
    expect(activeMentionQuery('@', 1)).toBe('')
  })

  it('ignores emails and mid-word at-signs', () => {
    expect(activeMentionQuery('a@b.com 到此', 'a@b.com 到此'.length)).toBeNull()
    expect(activeMentionQuery('foo@bar', 7)).toBeNull()
  })

  it('returns null when the caret moved off the token', () => {
    expect(activeMentionQuery('@pack 其他文字了', '@pack 其他文字了'.length)).toBeNull()
  })

  it('ends the token at CJK text or full-width punctuation', () => {
    // A selected mention followed immediately by prose (no space).
    expect(activeMentionQuery('看@package.json这行', '看@package.json这行'.length)).toBeNull()
    expect(activeMentionQuery('看 @src/main.ts，有问题', '看 @src/main.ts，有问题'.length)).toBeNull()
    // Caret still inside the token: the query is what is typed so far.
    expect(activeMentionQuery('看 @pa中文', '看 @pa'.length)).toBe('pa')
  })
})

describe('filterMentionCandidates', () => {
  it('ranks path-prefix matches first and limits results', () => {
    const { list } = flattenTree(tree)
    const candidates = filterMentionCandidates(list, 'src')
    expect(candidates[0]?.path).toBe('src')
    expect(candidates.map((entry) => entry.path)).toContain('src/main.ts')

    expect(filterMentionCandidates(list, '', 2)).toHaveLength(2)
  })
})

describe('resolveMentions', () => {
  it('resolves known paths and flags stale path-like tokens', () => {
    const { byPath } = flattenTree(tree)
    const { resolved, unknown } = resolveMentions(
      '参考 @src/main.ts 和 @src/lib/util.ts，还有 @gone/file.ts',
      byPath,
    )
    expect(resolved.map((entry) => entry.path)).toEqual(['src/main.ts', 'src/lib/util.ts'])
    expect(unknown).toEqual(['gone/file.ts'])
  })

  it('stops tokens at CJK punctuation so prose never becomes a path', () => {
    const { byPath } = flattenTree(tree)
    const { resolved, unknown } = resolveMentions('参考 @src/main.ts，然后回答', byPath)
    expect(resolved.map((entry) => entry.path)).toEqual(['src/main.ts'])
    expect(unknown).toEqual([])
  })

  it('keeps bare prose words out of unknown chips', () => {
    const { byPath } = flattenTree(tree)
    const { unknown } = resolveMentions('邮件 someone 一下', byPath)
    expect(unknown).toEqual([])
  })
})

describe('removeMention', () => {
  it('removes the exact mention token plus trailing space', () => {
    expect(removeMention('看 @src/main.ts 这段', 'src/main.ts')).toBe('看 这段')
    expect(removeMention('@package.json', 'package.json')).toBe('')
    expect(removeMention('看 @src/main.ts 这段', 'src/lib/util.ts')).toBe('看 @src/main.ts 这段')
  })
})
