import { expect, it } from 'vitest'
import { conflictParts, mergeBlocks } from './GitConflictEditor'
import { reviewRows } from './GitReview'

it('finds multiple merge and diff3 conflicts without consuming surrounding lines', () => {
  const text = 'pre\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n>>>>>>> branch\nmid\n<<<<<<< HEAD\n=======\nd\n>>>>>>> topic\npost'
  const parts = conflictParts(text)
  expect(parts).toMatchObject([{ ours: 'a\n', theirs: 'c\n' }, { ours: '', theirs: 'd\n' }])
  expect(text.slice(parts[0]!.end, parts[1]!.start)).toBe('mid\n')
  expect(text.slice(parts[1]!.end)).toBe('post')
})

it('keeps CRLF boundaries intact when selecting a side', () => {
  const [part] = conflictParts('<<<<<<< HEAD\r\na\r\n=======\r\nb\r\n>>>>>>> topic\r\n')
  expect(part).toMatchObject({ ours: 'a\r\n', theirs: 'b\r\n' })
})

it('marks only the changed characters of paired lines in both views', () => {
  for (const split of [false, true]) {
    const lines = reviewRows('@@ -1 +1 @@\n-let a = 12;\n+let a = 134;\n', split).flat()
    expect(lines[1]?.range).toEqual([9, 10])
    expect(lines[2]?.range).toEqual([9, 11])
  }
})

const conflict = {
  path: 'a', revision: 'r', base: '',
  ours: 'pre\nlocal\npost\n', theirs: 'pre\nremote\npost\nextra\n',
  working: 'pre\n<<<<<<< HEAD\nlocal\n=======\nremote\n>>>>>>> branch\npost\nextra\n',
}

it('keeps the actual side versions and preserves automatic merges in the result', () => {
  const blocks = mergeBlocks(conflict, false)
  expect(blocks.map(b => b.left).join('')).toBe(conflict.ours)
  expect(blocks.map(b => b.right).join('')).toBe(conflict.theirs)
  expect(blocks[1]).toMatchObject({ left: 'local\n', right: 'remote\n', conflict: true })
  expect(blocks.map(b => b.conflict ? b.local : b.initial).join('')).toBe('pre\nlocal\npost\nextra\n')
})

it('puts the replayed commit on the left during rebase', () => {
  expect(mergeBlocks(conflict, true)[1]).toMatchObject({
    local: 'remote\n', left: 'remote\n', incoming: 'local\n', right: 'local\n',
  })
})

it('aligns an empty side and preserves surrounding CRLF context', () => {
  const blocks = mergeBlocks({ ...conflict, ours: 'a\r\nb', theirs: 'a\r\nx\r\nb',
    working: 'a\r\n<<<<<<< HEAD\r\n=======\r\nx\r\n>>>>>>> other\r\nb' }, false)
  expect(blocks[1]).toMatchObject({ left: '', right: 'x\r\n', local: '', incoming: 'x\r\n' })
  expect(blocks.map(b => b.initial).join('')).toBe('a\r\nb')
})
