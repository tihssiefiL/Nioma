import { describe, expect, it } from 'vitest'
import {
  activeMentionQuery,
  flattenTree,
  mentionCaretStep,
  mentionSpans,
  mergeMentionTrees,
  removeMention,
  resolveMentions,
  stripDanglingMention,
  spanningMention,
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


describe('mentionSpans', () => {
  it('locates every token with exact offsets and resolution state', () => {
    const { byPath } = flattenTree(tree)
    const text = '看 @src/main.ts 还有 @src/lib/util.ts。'
    const spans = mentionSpans(text, byPath)

    expect(spans.map((span) => span.path)).toEqual(['src/main.ts', 'src/lib/util.ts'])
    expect(spans.every((span) => span.known)).toBe(true)
    // 高亮范围必须正好盖住 `@path`，不能把前导空白算进去。
    for (const span of spans) {
      expect(text.slice(span.start, span.end)).toBe(`@${span.path}`)
    }
  })

  it('marks unknown paths as unresolved', () => {
    const { byPath } = flattenTree(tree)
    const spans = mentionSpans('@gone/file.ts', byPath)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({ path: 'gone/file.ts', known: false })
  })

  it('ignores email-like text and CJK-adjacent prose', () => {
    const { byPath } = flattenTree(tree)
    expect(mentionSpans('someone@example.com', byPath)).toHaveLength(0)
    expect(mentionSpans('参考@src/main.ts', byPath)).toHaveLength(0)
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


describe('stripDanglingMention', () => {
  it('removes only a trailing bare @ token', () => {
    expect(stripDanglingMention('看下 @')).toBe('看下 ')
    expect(stripDanglingMention('@')).toBe('')
    expect(stripDanglingMention('@src/main.ts ')).toBe('@src/main.ts ')
    expect(stripDanglingMention('mail me@')).toBe('mail me@')
    expect(stripDanglingMention('a @ b@')).toBe('a @ b@')
  })
})

describe('mentionCaretStep', () => {
  const byPath = flattenTree(tree).byPath
  const spans = mentionSpans('@src/main.ts @package.json x', byPath)
  // spans: [0,12) src/main.ts, [13,26) package.json；文本长度 27

  it('jumps the whole pill instead of walking through it', () => {
    expect(mentionCaretStep(spans, 26, -1)).toBe(13)
    expect(mentionCaretStep(spans, 6, -1)).toBe(0)
    expect(mentionCaretStep(spans, 6, 1)).toBe(12)
    expect(mentionCaretStep(spans, 0, 1)).toBe(12)
  })

  it('treats the pill end as a boundary, not the middle', () => {
    expect(mentionCaretStep(spans, 12, 1)).toBeNull()
    expect(mentionCaretStep(spans, 13, -1)).toBeNull()
  })

  it('ignores tokens that are not pills', () => {
    const bare = mentionSpans('@word @src/main.ts', byPath)
    // `@word` 不像路径也不在树里：不是药丸，左右键不该把它当整块跳。
    expect(mentionCaretStep(bare, 3, 1)).toBeNull()
    // `@word` 末尾（5）向左也不该接管，普通地退一格。
    expect(mentionCaretStep(bare, 5, -1)).toBeNull()
    // 紧随其后的真药丸仍然接管：从 6（药丸开头）向右跳过整枚。
    expect(mentionCaretStep(bare, 6, 1)).toBe(18)
    expect(mentionCaretStep(bare, 7, -1)).toBe(6)
  })

  it('returns null when no pill is adjacent', () => {
    expect(mentionCaretStep(spans, 26, 1)).toBeNull()
  })
})

describe('generated mentions', () => {
  const generated: FileNode[] = [
    {
      name: 'reports',
      path: 'reports',
      type: 'dir',
      children: [{ name: 'out.md', path: 'reports/out.md', type: 'file' }],
    },
  ]

  it('prefixes generated tokens so they never read as project paths', () => {
    const { list, byPath } = flattenTree(generated, 'generated')
    expect(list.map((entry) => entry.token)).toEqual(['gen:reports', 'gen:reports/out.md'])
    expect(byPath.get('gen:reports/out.md')).toMatchObject({
      source: 'generated',
      path: 'reports/out.md',
    })
    expect(byPath.has('reports/out.md')).toBe(false)
  })

  it('merges both roots and keeps the project entry on a token collision', () => {
    const project = flattenTree([{ name: 'gen:out.md', path: 'gen:out.md', type: 'file' }])
    const session = flattenTree([{ name: 'out.md', path: 'out.md', type: 'file' }], 'generated')
    const merged = mergeMentionTrees([project, session])
    expect(merged.list).toHaveLength(1)
    expect(merged.byPath.get('gen:out.md')?.source).toBe('project')
  })

  it('resolves a gen token back to the generated entry', () => {
    const { byPath } = flattenTree(generated, 'generated')
    const { resolved } = resolveMentions('看 @gen:reports/out.md', byPath)
    expect(resolved.map((entry) => [entry.source, entry.path])).toEqual([
      ['generated', 'reports/out.md'],
    ])
  })
})

it('resolves a quoted project path including spaces and Chinese characters', () => {
  const path = '说明 文档/demo.ts'
  const { byPath } = flattenTree([{ path, type: 'file', name: 'demo.ts' }])
  const text = '查看 @【说明 文档/demo.ts】 再总结'
  expect(resolveMentions(text, byPath).resolved.map(entry => entry.path)).toEqual([path])
  const span = mentionSpans(text, byPath)[0]!
  expect(text.slice(span.start, span.end)).toBe('@【说明 文档/demo.ts】')
})


describe('长文本输入窗口（第十五轮）', () => {
  it('50 万字符前缀后仍能定位 caret 处的 @ 查询', () => {
    const prefix = '普通长文本内容。'.repeat(62_500)
    const text = `${prefix} @src/index.ts`
    const caret = text.length
    // 传入 prefix 后 @ token：按需窗口扫描仍返回正确位置。
    const span = spanningMention(`${prefix} @src/index`, `${prefix} @src/index`.length)
    expect(span?.query).toBe('src/index')
    expect(span?.at).toBe(prefix.length + 1)
    expect(spanningMention(text, caret)?.query).toBe('src/index.ts')
    expect(spanningMention('plain@example.com', 'plain@example.com'.length)).toBeNull()
  })
})
