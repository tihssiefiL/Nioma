import { describe, expect, it } from 'vitest'
import { MAX_REFERENCES } from '@nioma/protocol'
import { planDrop, projectDropPath, type DropCandidate } from './reference-drop'

const LIMITS = { maxBytes: 20 * 1024 * 1024, existingRefs: 0, maxReferences: MAX_REFERENCES }

function file(path: string, size = 1024): DropCandidate {
  return { path, kind: 'file', size }
}

function dir(path: string): DropCandidate {
  return { path, kind: 'dir', size: 0 }
}

describe('planDrop', () => {
  it('uploads small files and references large ones', () => {
    const plan = planDrop(
      [file('/a/small.md'), file('/a/huge.bin', LIMITS.maxBytes + 1)],
      LIMITS,
    )

    expect(plan.uploads).toEqual(['/a/small.md'])
    expect(plan.references).toEqual(['/a/huge.bin'])
    expect(plan.rejected).toEqual([])
  })

  it('treats every directory as a reference, empty or not', () => {
    const plan = planDrop([dir('/a/assets')], LIMITS)

    expect(plan.uploads).toEqual([])
    expect(plan.references).toEqual(['/a/assets'])
  })

  it('keeps the exact limit as an upload (only greater-than degrades)', () => {
    const plan = planDrop([file('/a/exact.bin', LIMITS.maxBytes)], LIMITS)
    expect(plan.uploads).toHaveLength(1)
    expect(plan.references).toHaveLength(0)
  })

  it('splits mixed drops into both buckets', () => {
    const plan = planDrop(
      [file('/a/note.md'), dir('/a/shots'), file('/a/model.bin', LIMITS.maxBytes + 1)],
      LIMITS,
    )

    expect(plan.uploads).toEqual(['/a/note.md'])
    expect(plan.references).toEqual(['/a/shots', '/a/model.bin'])
  })

  it('rejects entries without a local path', () => {
    const plan = planDrop([file(''), { path: '', kind: 'dir', size: 0 }], LIMITS)

    expect(plan.references).toEqual([])
    expect(plan.uploads).toEqual([])
    expect(plan.rejected).toEqual([
      { path: '', reason: 'no-path' },
      { path: '', reason: 'no-path' },
    ])
  })

  it('counts existing references toward the cap and rejects the overflow', () => {
    const plan = planDrop(
      [dir('/a/one'), dir('/a/two')],
      { ...LIMITS, existingRefs: MAX_REFERENCES - 1 },
    )

    expect(plan.references).toEqual(['/a/one'])
    expect(plan.rejected).toEqual([{ path: '/a/two', reason: 'over-limit' }])
  })

  it('does not let uploads consume the reference budget', () => {
    const plan = planDrop(
      [file('/a/one.md'), file('/a/two.md'), dir('/a/dir')],
      { ...LIMITS, existingRefs: MAX_REFERENCES - 1 },
    )

    expect(plan.uploads).toEqual(['/a/one.md', '/a/two.md'])
    expect(plan.references).toEqual(['/a/dir'])
  })
})

it('checks root boundaries and keeps outside files distinct', () => {
  expect(projectDropPath('/p/.husky', '/p')).toBe('.husky')
  expect(projectDropPath('/p2/.husky', '/p')).toBeNull()
  expect(projectDropPath('/p/../logo.png', '/p')).toBeNull()
  expect(projectDropPath('/elsewhere/logo.png', '/p')).toBeNull()
  expect(projectDropPath('C:\\p\\src\\index.html', 'C:\\p')).toBe('src/index.html')
})

it('reuses an existing directory even at the reference limit', () => {
  const plan = planDrop([dir('/shared'), dir('/shared')], {
    ...LIMITS, existingRefs: MAX_REFERENCES, existingPaths: new Set(['/shared']),
  })
  expect(plan.references).toEqual(['/shared'])
  expect(plan.rejected).toEqual([])
})
