import type { AttachmentInfo } from '@nioma/protocol'
import { expect, it } from 'vitest'
import { messageFiles, draftFileRefs, restoreInlineFiles, expandFiles, inlineFile, inlineSpans, insertFiles } from './composer-files'

it('inserts references between instructions without losing text', () => {
  const ref = inlineFile([], '/tmp/目录 A')
  const next = insertFiles('查看再比较', 2, [ref.token])
  expect(next.text).toBe('查看 @「目录 A」 再比较')
  expect(next.text.slice(next.caret)).toBe('再比较')
  expect(expandFiles(next.text, [ref])).toBe('查看 @"/tmp/目录 A" 再比较')
  expect(inlineSpans('查看再比较', [ref])).toEqual([])
})

it('reuses a file alias and distinguishes different files with identical names', () => {
  const item = { id: 'a', name: 'logo.png' } as AttachmentInfo
  const a = inlineFile([], item)
  expect(inlineFile([a], item)).toBe(a)
  const b = inlineFile([a], { ...item, id: 'b' })
  expect(a.token).not.toBe(b.token)
  const spans = inlineSpans(b.token + ' 对比 ' + a.token, [a, b])
  expect(spans.map(span => span.ref?.item?.id)).toEqual(['b', 'a'])
  expect(inlineSpans(a.token, [b])[0]?.known).toBe(false)
})

it('restores the exact image ID and only migrates unambiguous legacy names', () => {
  const a = { id: 'a', name: 'title.png', kind: 'image' } as AttachmentInfo
  const b = { ...a, id: 'b' }
  const ref = inlineFile([], b)
  const saved = draftFileRefs(ref.token, [ref])
  expect(restoreInlineFiles(ref.token, saved, [a, b], [])).toEqual([ref])
  expect(restoreInlineFiles(ref.token, saved, [a], [])).toEqual([])
  expect(restoreInlineFiles(ref.token, undefined, [a, b], [])).toEqual([])
  expect(restoreInlineFiles(ref.token, undefined, [b], [])).toEqual([ref])
})

it('restores nested paths only under an available session reference', () => {
  const root = { id: 'r', kind: 'dir' as const, path: '/project', name: 'project', createdAt: 1 }
  const ref = inlineFile([], '/project/docs')
  const saved = draftFileRefs(ref.token, [ref])
  expect(restoreInlineFiles(ref.token, saved, [], [root])).toEqual([ref])
  expect(restoreInlineFiles(ref.token, saved, [], [])).toEqual([])
  expect(restoreInlineFiles(ref.token, saved, [], [{ ...root, available: false }])).toEqual([])
})


it('preserves repeated positions, unrelated prose and legacy attachments', () => {
  const image = { id: 'img', name: 'logo.png' } as AttachmentInfo
  const extra = { id: 'txt', name: 'note.txt' } as AttachmentInfo
  const token = '@「logo.png · 3」'
  expect(expandFiles(token, [{ token, item: image }])).toBe('@「logo.png」')
  const result = messageFiles(token + ' 与 @「示例」 ' + token, [image, extra])
  expect(result.parts).toEqual([image, ' 与 @「示例」 ', image])
  expect(result.remaining).toEqual([extra])
})

it('uses attachment IDs for same-name images regardless of history order', () => {
  const a = { id: 'a', name: 'logo.png' } as AttachmentInfo
  const b = { ...a, id: 'b' }
  const first = inlineFile([], a)
  const second = inlineFile([first], b)
  const text = expandFiles(first.token + ' 对比 ' + second.token, [first, second])
  expect(messageFiles(text, [b, a])).toEqual({ parts: [a, ' 对比 ', b], remaining: [] })
})
