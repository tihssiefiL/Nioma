import { describe, expect, it } from 'vitest'
import type { AttachmentInfo, LibraryEntrySummary, LibraryPreparedRef } from '@nioma/protocol'
import type { InlineFile } from './composer-files'
import type { FlatEntry } from './mentions'
import {
  activePromptQuery,
  buildLibrarySaveInput,
  filterPromptTemplates,
  mergeMaterializedContent,
} from './library-content'

function attachment(overrides: Partial<AttachmentInfo> = {}): AttachmentInfo {
  return {
    id: 'a1',
    name: '截图.png',
    mimeType: 'image/png',
    size: 100,
    kind: 'image',
    source: 'paste',
    createdAt: 1,
    ...overrides,
  }
}

function summary(overrides: Partial<LibraryEntrySummary> = {}): LibraryEntrySummary {
  return {
    id: 't1',
    kind: 'template',
    scope: 'global',
    title: '修复登录',
    excerpt: '先看日志再改代码',
    pinned: false,
    rank: 0,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    attachmentCount: 0,
    refCount: 0,
    ...overrides,
  }
}

describe('activePromptQuery', () => {
  it('triggers at line start or after whitespace', () => {
    expect(activePromptQuery('//周', 3)).toEqual({ at: 0, query: '周' })
    expect(activePromptQuery('请看 //周报', '请看 //周报'.length)).toEqual({
      at: 3,
      query: '周报',
    })
    expect(activePromptQuery('第一行\n//修复', '第一行\n//修复'.length)).toEqual({
      at: 4,
      query: '修复',
    })
    expect(activePromptQuery('//', 2)).toEqual({ at: 0, query: '' })
  })

  it('ignores urls, queries with spaces and code', () => {
    expect(activePromptQuery('https://example.com', 'https://example.com'.length)).toBeNull()
    expect(activePromptQuery('// 注释', 5)).toBeNull()
    const fenced = '```\n//代码\n```\n//x'
    expect(activePromptQuery(fenced, fenced.length)?.query).toBe('x')
    expect(activePromptQuery('```\n//代码', 9)).toBeNull()
    expect(activePromptQuery('看 `//x`', 6)).toBeNull()
    expect(activePromptQuery('a//b', 4)).toBeNull()
  })
})

describe('filterPromptTemplates', () => {
  it('matches title/excerpt and puts pinned first', () => {
    const list = [
      summary({ id: 'a', title: '周报', excerpt: '整理提交', pinned: false, updatedAt: 10 }),
      summary({ id: 'b', title: '修复登录', excerpt: '看日志', pinned: true, updatedAt: 1 }),
      summary({ id: 'c', title: '发版', excerpt: '检查 README', pinned: false, updatedAt: 20 }),
    ]
    expect(filterPromptTemplates(list, '').map((item) => item.id)).toEqual(['b', 'c', 'a'])
    expect(filterPromptTemplates(list, '日志').map((item) => item.id)).toEqual(['b'])
    expect(filterPromptTemplates(list, 'readme').map((item) => item.id)).toEqual(['c'])
  })
})

describe('buildLibrarySaveInput', () => {
  const byPath = new Map<string, FlatEntry>([
    [
      'src/app.ts',
      { name: 'app.ts', path: 'src/app.ts', type: 'file', source: 'project', token: 'src/app.ts' },
    ],
    [
      'src',
      { name: 'src', path: 'src', type: 'dir', source: 'project', token: 'src' },
    ],
  ])

  it('classifies project/external/generated refs and attachments', () => {
    const image = attachment()
    const refs: InlineFile[] = [
      { token: '@「截图.png」', item: image },
      { token: '@「外链」', path: '/tmp/ext', dir: true },
    ]
    const text = '改 @src/app.ts 并看 @「截图.png」、@「外链」和 @gen:report.md'
    const { input, blockers } = buildLibrarySaveInput({
      kind: 'template',
      scope: 'project',
      projectId: 'p1',
      text,
      inlineFiles: refs,
      sessionId: 's1',
      byPath,
    })
    expect(blockers).toEqual([])
    expect(input.body).toBe(text)
    expect(input.attachments).toEqual([
      { token: '@「截图.png」', sessionId: 's1', attachmentId: 'a1' },
    ])
    expect(input.refs).toEqual(
      expect.arrayContaining([
        { source: 'external', token: '@「外链」', path: '/tmp/ext', dir: true },
        { source: 'project', token: '@src/app.ts', path: 'src/app.ts', dir: false },
        { source: 'generated', token: '@gen:report.md', path: 'report.md', sessionId: 's1' },
      ]),
    )
  })

  it('converts project files to copies for global prompts and blocks dirs', () => {
    const file = buildLibrarySaveInput({
      kind: 'template',
      scope: 'global',
      projectId: 'p1',
      text: '改 @src/app.ts',
      inlineFiles: [],
      sessionId: 's1',
      byPath,
    })
    expect(file.blockers).toEqual([])
    expect(file.input.body).toBe('改 @「app.ts」')
    expect(file.input.copyProjectFiles).toEqual([
      { token: '@「app.ts」', projectId: 'p1', path: 'src/app.ts' },
    ])

    const dir = buildLibrarySaveInput({
      kind: 'template',
      scope: 'global',
      projectId: 'p1',
      text: '改 @src',
      inlineFiles: [],
      sessionId: 's1',
      byPath,
    })
    expect(dir.blockers.join('')).toContain('目录引用')
  })

  it('reports missing session for attachment-only content', () => {
    const { blockers } = buildLibrarySaveInput({
      kind: 'task',
      scope: 'project',
      projectId: 'p1',
      text: '看 @「截图.png」',
      inlineFiles: [{ token: '@「截图.png」', item: attachment() }],
      sessionId: null,
      byPath,
    })
    expect(blockers.join('')).toContain('尚未绑定会话')
  })
})

describe('mergeMaterializedContent', () => {
  const fresh = attachment({ id: 'a2', name: '截图.png' })

  it('appends with separation and binds new attachments', () => {
    const result = mergeMaterializedContent({
      draftText: '已有内容',
      draftRefs: [],
      insertText: '看 @「截图.png」',
      preparedRefs: [{ token: '@「截图.png」', kind: 'attachment', attachment: fresh }],
    })
    expect(result.text).toBe('已有内容\n\n看 @「截图.png」')
    expect(result.refs).toEqual([{ token: '@「截图.png」', item: fresh }])
  })

  it('renames colliding attachment tokens without touching existing draft refs', () => {
    const existing = attachment({ id: 'a1', name: '截图.png' })
    const result = mergeMaterializedContent({
      draftText: '旧的 @「截图.png」',
      draftRefs: [{ token: '@「截图.png」', item: existing }],
      insertText: '新的 @「截图.png」',
      preparedRefs: [{ token: '@「截图.png」', kind: 'attachment', attachment: fresh }],
    })
    expect(result.text).toContain('旧的 @「截图.png」')
    expect(result.text).toContain('新的 @「截图.png · 2」')
    expect(result.refs.map((ref) => ref.token)).toEqual(['@「截图.png」', '@「截图.png · 2」'])
  })

  it('replaces the // query range and keeps surrounding text', () => {
    const draft = '前言 //周报 后记'
    const result = mergeMaterializedContent({
      draftText: draft,
      draftRefs: [],
      insertText: '整理本周提交',
      preparedRefs: [],
      replaceRange: { start: 3, end: draft.indexOf(' 后记') },
    })
    expect(result.text).toBe('前言 整理本周提交 后记')
    expect(result.caret).toBe('前言 整理本周提交'.length)
  })

  it('keeps external path refs and project tokens intact', () => {
    const prepared: LibraryPreparedRef[] = [
      { token: '@src/app.ts', kind: 'project', path: 'src/app.ts', dir: false },
      { token: '@「外链」', kind: 'external', path: '/tmp/ext', dir: true },
    ]
    const result = mergeMaterializedContent({
      draftText: '',
      draftRefs: [],
      insertText: '改 @src/app.ts 看 @「外链」',
      preparedRefs: prepared,
    })
    expect(result.text).toBe('改 @src/app.ts 看 @「外链」')
    expect(result.refs).toEqual([{ token: '@「外链」', path: '/tmp/ext', dir: true }])
  })
})
