import { describe, expect, it } from 'vitest'
import { checkDeliverables, MAX_DELIVERABLES, normalizeDeliverablePath } from './deliverable'

const change = (path: string, added = 3, removed = 1) => ({ path, added, removed })

describe('normalizeDeliverablePath', () => {
  it('unifies separators and strips leading ./ and trailing slashes', () => {
    expect(normalizeDeliverablePath('./src/app.ts')).toBe('src/app.ts')
    expect(normalizeDeliverablePath('src\\app.ts')).toBe('src/app.ts')
    expect(normalizeDeliverablePath('src/components/')).toBe('src/components')
    expect(normalizeDeliverablePath('  src//app.ts  ')).toBe('src/app.ts')
  })
})

describe('checkDeliverables', () => {
  it('matches a declared file against the same absolute change', () => {
    const report = checkDeliverables(
      [{ path: '/work/app/src/app.ts', note: '修好了启动' }],
      [change('/work/app/src/app.ts')],
    )

    expect(report.items).toEqual([
      { path: '/work/app/src/app.ts', note: '修好了启动', status: 'matched', added: 3, removed: 1 },
    ])
    expect(report).toMatchObject({ matched: 1, declaredOnly: 0, changedOnly: 0 })
  })

  it('accepts a project-relative declaration for an absolute change', () => {
    const report = checkDeliverables(
      [{ path: './src/app.ts', note: '' }],
      [change('/work/app/src/app.ts')],
    )

    expect(report.matched).toBe(1)
    expect(report.declaredOnly).toBe(0)
  })

  it('does not match on a partial filename', () => {
    const report = checkDeliverables([{ path: 'app.ts', note: '' }], [change('/work/data.ts')])

    expect(report.matched).toBe(0)
    expect(report.declaredOnly).toBe(1)
  })

  it('flags declared-but-untouched and changed-but-undeclared files', () => {
    const report = checkDeliverables(
      [
        { path: 'src/a.ts', note: '主改动' },
        { path: 'src/ghost.ts', note: '以为改了' },
      ],
      [change('/p/src/a.ts'), change('/p/src/debug.log', 1, 0)],
    )

    expect(report.matched).toBe(1)
    expect(report.declaredOnly).toBe(1)
    expect(report.changedOnly).toBe(1)
    expect(report.items.map((item) => `${item.status}:${item.path}`)).toEqual([
      'matched:src/a.ts',
      'declared-only:src/ghost.ts',
      'changed-only:/p/src/debug.log',
    ])
  })

  it('dedupes declarations by path, last note wins, and keeps each change separate', () => {
    const report = checkDeliverables(
      [
        { path: 'src/a.ts', note: '旧说明' },
        { path: 'src/a.ts', note: '新说明' },
      ],
      [change('/p/src/a.ts'), change('/p/src/a.ts')],
    )

    expect(report.matched).toBe(1)
    // The second change has no declaration left to pair with.
    expect(report.changedOnly).toBe(1)
    expect(report.items[0]).toMatchObject({ note: '新说明', status: 'matched' })
  })

  it('caps the declared list and ignores empty paths', () => {
    const many = Array.from({ length: MAX_DELIVERABLES + 5 }, (_, index) => ({
      path: `src/f${index}.ts`,
      note: '',
    }))
    const report = checkDeliverables([{ path: '   ', note: 'x' }, ...many], [])

    expect(report.items).toHaveLength(MAX_DELIVERABLES)
    expect(report.declaredOnly).toBe(MAX_DELIVERABLES)
  })

  it('returns an empty report when nothing was declared', () => {
    expect(checkDeliverables(undefined, [change('/p/a.ts')])).toMatchObject({
      matched: 0,
      declaredOnly: 0,
      changedOnly: 1,
    })
    expect(checkDeliverables([], [])).toEqual({ items: [], matched: 0, declaredOnly: 0, changedOnly: 0 })
  })
})
