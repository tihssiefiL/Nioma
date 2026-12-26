import { describe, expect, it } from 'vitest'
import {
  findTokenSpans,
  isRefSpanValid,
  libraryExcerpt,
  libraryTitleFromBody,
  normalizeLibraryScope,
  sanitizeSavedContent,
  scopeMatches,
  SAVED_CONTENT_VERSION,
} from './library'

describe('library protocol helpers', () => {
  it('derives a title from the first non-empty line and truncates long ones', () => {
    expect(libraryTitleFromBody('\n\n  修复登录问题  \n正文', '未命名')).toBe('修复登录问题')
    expect(libraryTitleFromBody('   \n \n', '未命名')).toBe('未命名')
    const long = 'x'.repeat(200)
    expect(libraryTitleFromBody(long)).toHaveLength(81)
  })

  it('excerpts collapse whitespace', () => {
    expect(libraryExcerpt('a\n\n b   c')).toBe('a b c')
    expect(libraryExcerpt('y'.repeat(200))).toHaveLength(121)
  })

  it('locates every occurrence of a token by offset', () => {
    const body = '先看 @「截图.png」，再看 @「截图.png」 和 @「截图.png · 2」'
    const spans = findTokenSpans(body, '@「截图.png」')
    expect(spans).toHaveLength(2)
    for (const span of spans) {
      expect(body.slice(span.start, span.end)).toBe('@「截图.png」')
      expect(isRefSpanValid(body, { ...span, token: '@「截图.png」' })).toBe(true)
    }
  })

  it('normalizes scope and rejects invalid combinations', () => {
    expect(normalizeLibraryScope({ scope: 'global' })).toEqual({ scope: 'global' })
    expect(normalizeLibraryScope({ scope: 'project', projectId: 'p1' })).toEqual({
      scope: 'project',
      projectId: 'p1',
    })
    expect(() => normalizeLibraryScope({ scope: 'project' })).toThrow(/LIBRARY_SCOPE_MISMATCH/)
  })

  it('matches scopes without leaking across projects', () => {
    expect(scopeMatches({ scope: 'global' }, { scope: 'global' })).toBe(true)
    expect(scopeMatches({ scope: 'project', projectId: 'p1' }, { scope: 'project', projectId: 'p1' })).toBe(true)
    expect(scopeMatches({ scope: 'project', projectId: 'p1' }, { scope: 'project', projectId: 'p2' })).toBe(false)
    expect(scopeMatches({ scope: 'global' }, { scope: 'project', projectId: 'p1' })).toBe(false)
  })

  it('sanitizes stored content and drops broken ref spans', () => {
    const body = '看 @「图.png」'
    const start = body.indexOf('@「图.png」')
    const content = sanitizeSavedContent({
      version: 1,
      body,
      refs: [
        { id: 'r1', source: 'asset', token: '@「图.png」', start, end: start + 8, assetId: 'a1' },
        { id: 'r2', source: 'asset', token: '@「图.png」', start: 99, end: 106, assetId: 'a2' },
        { id: 'r3', source: 'project', token: 'x', start: 0, end: 1, path: 'a.ts', dir: false },
      ],
      attachments: [
        { id: 'a1', name: '图.png', mimeType: 'image/png', size: 10, kind: 'image', source: 'paste', createdAt: 1 },
        { id: 'bad' },
      ],
      slots: [],
    })
    expect(content?.version).toBe(SAVED_CONTENT_VERSION)
    expect(content?.refs.map((ref) => ref.id)).toEqual(['r1'])
    expect(content?.attachments.map((asset) => asset.id)).toEqual(['a1'])
    expect(sanitizeSavedContent({ body: 123 })).toBeNull()
  })
})
