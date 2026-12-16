import { expect, it } from 'vitest'
import { conflictParts } from './GitConflictEditor'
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
