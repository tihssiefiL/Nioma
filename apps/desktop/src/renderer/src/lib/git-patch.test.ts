import { describe, expect, it } from 'vitest'
import { splitPatchByFile } from './git-patch'

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1 @@',
  '-old',
  '+new',
  'diff --git a/docs/b.md b/docs/b.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/docs/b.md',
  '@@ -0,0 +1 @@',
  '+hello',
  '',
].join('\n')

describe('splitPatchByFile', () => {
  it('splits a multi-file patch in order', () => {
    const sections = splitPatchByFile(PATCH)
    expect(sections.map((section) => section.path)).toEqual(['src/a.ts', 'docs/b.md'])
    expect(sections[0]?.patch).toContain('+new')
    expect(sections[0]?.patch).not.toContain('+hello')
    expect(sections[0]).toMatchObject({ additions: 1, deletions: 1 })
    expect(sections[1]?.patch).toContain('+hello')
    expect(sections[1]).toMatchObject({ additions: 1, deletions: 0 })
    // 尾部空行不进入最后一段，避免渲染出多余空白。
    expect(sections[1]?.patch.endsWith('+hello')).toBe(true)
  })

  it('keeps spaces in paths', () => {
    const sections = splitPatchByFile(
      ['diff --git a/with space.txt b/with space.txt', '@@ -1 +1 @@', '-a', '+b'].join('\n'),
    )
    expect(sections[0]?.path).toBe('with space.txt')
  })

  it('returns nothing for an empty patch', () => {
    expect(splitPatchByFile('')).toEqual([])
    expect(splitPatchByFile('\n\n')).toEqual([])
  })
})
