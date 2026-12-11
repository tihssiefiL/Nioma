import { describe, expect, it } from 'vitest'
import { flattenTree } from './mentions'
import {
  buildMentionForest,
  childRowIndex,
  mentionRows,
  parentRowIndex,
  parseMentionQuery,
} from './mention-tree'
import type { FileNode } from '@nioma/protocol'

/** 和真实项目同形：两层目录 + 目录里同前缀的文件（配置/配置.go）。 */
const tree: FileNode[] = [
  {
    name: 'gin-demo',
    path: 'gin-demo',
    type: 'dir',
    children: [
      { name: 'main.go', path: 'gin-demo/main.go', type: 'file' },
      {
        name: 'internal',
        path: 'gin-demo/internal',
        type: 'dir',
        children: [
          {
            name: 'apierror',
            path: 'gin-demo/internal/apierror',
            type: 'dir',
            children: [
              { name: 'apierror.go', path: 'gin-demo/internal/apierror/apierror.go', type: 'file' },
            ],
          },
          {
            name: 'config',
            path: 'gin-demo/internal/config',
            type: 'dir',
            children: [{ name: 'config.go', path: 'gin-demo/internal/config/config.go', type: 'file' }],
          },
          {
            name: 'dto',
            path: 'gin-demo/internal/dto',
            type: 'dir',
            children: [{ name: 'todo_request.go', path: 'gin-demo/internal/dto/todo_request.go', type: 'file' }],
          },
        ],
      },
    ],
  },
  { name: 'README.md', path: 'README.md', type: 'file' },
]

function forest(nodes: FileNode[] = tree, source: 'project' | 'generated' = 'project') {
  return buildMentionForest(flattenTree(nodes, source).list)
}

const names = (rows: ReturnType<typeof mentionRows>['rows']): string[] =>
  rows.map((row) => row.entry.name)

describe('buildMentionForest', () => {
  it('nests entries by path depth instead of keeping one flat list', () => {
    const roots = forest()
    expect(roots.map((node) => node.entry.name)).toEqual(['gin-demo', 'README.md'])
    expect(roots[0]?.children.map((node) => node.entry.name)).toEqual(['main.go', 'internal'])
    expect(roots[0]?.children[1]?.children.map((node) => node.entry.name)).toEqual([
      'apierror',
      'config',
      'dto',
    ])
  })
})

describe('mentionRows in browse mode', () => {
  it('shows only the root level until a folder is expanded', () => {
    const { rows } = mentionRows(forest(), { query: '' })
    expect(names(rows)).toEqual(['gin-demo', 'README.md'])
    expect(rows[0]).toMatchObject({ depth: 0, hasChildren: true, expanded: false })
    expect(rows[1]).toMatchObject({ depth: 0, hasChildren: false, expanded: false })
  })

  it('indents the children of an expanded folder and keeps deeper folders closed', () => {
    const { rows } = mentionRows(forest(), {
      query: '',
      expanded: new Set(['gin-demo']),
    })
    expect(names(rows)).toEqual(['gin-demo', 'main.go', 'internal', 'README.md'])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 1, 0])
    expect(rows[2]).toMatchObject({ expanded: false, hasChildren: true })
  })
})

describe('mentionRows in search mode', () => {
  it('keeps the ancestors of a hit so the hierarchy is still readable', () => {
    const { rows } = mentionRows(forest(), { query: 'conf' })
    expect(names(rows)).toEqual(['gin-demo', 'internal', 'config', 'config.go'])
    expect(rows.map((row) => row.depth)).toEqual([0, 1, 2, 3])
    expect(rows.map((row) => row.context)).toEqual([true, true, false, false])
    // 祖先行必须展开，否则命中项根本不可见。
    expect(rows[0]?.expanded).toBe(true)
    expect(rows[1]?.expanded).toBe(true)
    // 命中的目录因为子项也命中而铺开，`config.go` 不会被藏在里面。
    expect(rows[2]?.expanded).toBe(true)
  })

  it('marks the matched span of the file name', () => {
    const { rows } = mentionRows(forest(), { query: 'conf' })
    expect(rows[2]?.match).toEqual({ start: 0, end: 4 })
    expect(rows[3]?.match).toEqual({ start: 0, end: 4 })
  })

  it('matches names only, so a matching folder cannot drag its whole subtree in', () => {
    // `gin-demo` 命中的是名称；它下面的文件不该因为路径里含 gin-demo 一起冒出来。
    const { rows } = mentionRows(forest(), { query: 'gin-demo' })
    expect(names(rows)).toEqual(['gin-demo'])
    expect(rows[0]?.expanded).toBe(false)
  })

  it('treats a trailing slash as opening that folder one level', () => {
    const { rows } = mentionRows(forest(), { query: 'gin-demo/internal/' })
    expect(names(rows)).toEqual([
      'gin-demo',
      'internal',
      'apierror',
      'config',
      'dto',
    ])
    expect(rows[1]).toMatchObject({ depth: 1, expanded: true })
    expect(rows[2]).toMatchObject({ depth: 2, expanded: false })
  })

  it('scopes the term to the path prefix before the last slash', () => {
    const { rows } = mentionRows(forest(), { query: 'gin-demo/internal/apierror/' })
    expect(names(rows)).toEqual(['gin-demo', 'internal', 'apierror', 'apierror.go'])
  })

  it('returns nothing when no entry matches', () => {
    expect(mentionRows(forest(), { query: 'zzz' }).rows).toEqual([])
  })
})

describe('mentionRows limits', () => {
  it('stops at the limit and reports truncation', () => {
    const result = mentionRows(forest(), { query: '', limit: 1 })
    expect(result.rows).toHaveLength(1)
    expect(result.truncated).toBe(true)
  })

  it('returns an empty result for a zero budget instead of the whole tree', () => {
    expect(mentionRows(forest(), { query: '', limit: 0 })).toEqual({ rows: [], truncated: false })
  })
})

describe('parseMentionQuery', () => {
  it('splits scope, term and the generated-source prefix', () => {
    expect(parseMentionQuery('')).toEqual({ scope: '', term: '', source: null })
    expect(parseMentionQuery('src/ma')).toEqual({ scope: 'src', term: 'ma', source: null })
    expect(parseMentionQuery('src/lib/')).toEqual({ scope: 'src/lib', term: '', source: null })
    expect(parseMentionQuery('/src')).toEqual({ scope: '', term: 'src', source: null })
    expect(parseMentionQuery('gen:reports/')).toEqual({
      scope: 'reports',
      term: '',
      source: 'generated',
    })
  })
})

describe('generated rows', () => {
  const generated: FileNode[] = [
    {
      name: 'reports',
      path: 'reports',
      type: 'dir',
      children: [{ name: 'out.md', path: 'reports/out.md', type: 'file' }],
    },
  ]

  it('opens a generated folder by its gen: scope', () => {
    const { rows } = mentionRows(forest(generated, 'generated'), { query: 'gen:reports/' })
    expect(rows.map((row) => row.entry.token)).toEqual(['gen:reports', 'gen:reports/out.md'])
    expect(rows.every((row) => row.entry.source === 'generated')).toBe(true)
  })

  it('ignores project entries when the query names the generated source', () => {
    const { rows } = mentionRows(forest(), { query: 'gen:README' })
    expect(rows).toEqual([])
  })
})

describe('row navigation helpers', () => {
  it('walks up to the nearest ancestor and down to the first child', () => {
    const { rows } = mentionRows(forest(), { query: '' })
    const expanded = mentionRows(forest(), {
      query: '',
      expanded: new Set(['gin-demo', 'gin-demo/internal']),
    })
    expect(names(expanded.rows)).toEqual([
      'gin-demo',
      'main.go',
      'internal',
      'apierror',
      'config',
      'dto',
      'README.md',
    ])
    const internalIndex = expanded.rows.findIndex((row) => row.entry.name === 'internal')
    expect(parentRowIndex(expanded.rows, internalIndex)).toBe(0)
    expect(childRowIndex(expanded.rows, 0)).toBe(1)
    expect(childRowIndex(expanded.rows, expanded.rows.length - 1)).toBe(-1)
    expect(parentRowIndex(rows, 0)).toBe(-1)
  })
})
