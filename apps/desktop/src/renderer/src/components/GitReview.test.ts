import { describe, expect, it } from 'vitest'
import { reviewHeatCells, reviewRows } from './GitReview'

describe('Git review', () => {
  const patch = '--- a/a\n+++ b/a\n@@ -3,2 +5,3 @@\n same\n-old\n+new\n+++x\n@@ -10 +20 @@\n tail\n'
  it('aligns unequal runs and resets line numbers at each hunk', () => {
    const rows = reviewRows(patch, true)
    expect(rows[4]).toMatchObject([{ before: 4, text: 'old' }, { after: 6, text: 'new' }])
    expect(rows[5]).toMatchObject([{ text: '' }, { after: 7, text: '++x' }])
    expect(rows[7]?.[0]).toMatchObject({ before: 10, after: 20 })
  })
  it('keeps stable hunk IDs when aligning changed lines', () => {
    for (const split of [true, false]) {
      expect(reviewRows(patch, split).flat().flatMap((line) => line.hunk ?? [])).toEqual([0, 1])
    }
  })
  it('keeps patch order and distinguishes headers from code in unified mode', () => {
    expect(reviewRows(patch, false).map(([line]) => line?.kind))
      .toEqual(['meta', 'meta', 'meta', 'context', 'del', 'add', 'add', 'meta', 'context'])
  })
  it('compresses changed rows into normalized heat cells', () => {
    expect(reviewHeatCells(reviewRows(patch, false))).toEqual([
      { top: 4 / 9, height: 1 / 9, kind: 'del' },
      { top: 5 / 9, height: 2 / 9, kind: 'add' },
    ])
    expect(reviewHeatCells([])).toEqual([])
  })
  it('marks a paired split row as both and keeps unchanged rows out of the heat bar', () => {
    expect(reviewHeatCells(reviewRows(patch, true))).toEqual([
      { top: 4 / 8, height: 1 / 8, kind: 'both' },
      { top: 5 / 8, height: 1 / 8, kind: 'add' },
    ])
  })
})
