import { describe, expect, it } from 'vitest'
import {
  checkDeliverables,
  deriveHostDeliverables,
  mergeDeliverables,
  MAX_DELIVERABLES,
  normalizeDeliverablePath,
} from './deliverable'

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
    expect(checkDeliverables([], [])).toEqual({
      items: [],
      matched: 0,
      declaredOnly: 0,
      changedOnly: 0,
      hostIdentified: 0,
    })
  })
})

describe('Round 23.3 交付物来源与宿主识别', () => {
  it('宿主按真实改动生成确定性清单，支持多文件、新增与排除已声明路径', () => {
    const host = deriveHostDeliverables(
      [
        { path: './src/a.ts', added: 12, removed: 3 },
        { path: 'src/b.ts', added: 5, removed: 0, isNew: true },
        { path: 'src/c.ts', added: 1, removed: 2 },
      ],
      { excludePaths: ['src/c.ts'], verification: 'passed' },
    )
    expect(host).toEqual([
      { path: 'src/a.ts', note: '修改文件（+12/-3 行）；最近一次验证通过', source: 'host' },
      { path: 'src/b.ts', note: '新增文件（+5 行）；最近一次验证通过', source: 'host' },
    ])
    // 未运行/失败验证不写入“验证通过”。
    expect(
      deriveHostDeliverables([{ path: 'src/a.ts', added: 1, removed: 0 }], {
        verification: 'failed',
      })[0]?.note,
    ).toBe('修改文件（+1/-0 行）')
  })

  it('模型声明优先保留，宿主只补充未声明的真实改动，来源不混淆', () => {
    const merged = mergeDeliverables(
      [{ path: 'src/a.ts', note: '模型说明', source: 'model' }],
      deriveHostDeliverables([
        { path: 'src/a.ts', added: 2, removed: 1 },
        { path: 'src/b.ts', added: 3, removed: 0 },
      ]),
    )
    expect(merged).toEqual([
      { path: 'src/a.ts', note: '模型说明', source: 'model' },
      { path: 'src/b.ts', note: '修改文件（+3/-0 行）', source: 'host' },
    ])
    const report = checkDeliverables(merged, [
      { path: '/p/src/a.ts', added: 2, removed: 1 },
      { path: '/p/src/b.ts', added: 3, removed: 0 },
    ])
    expect(report).toMatchObject({
      matched: 1,
      declaredOnly: 0,
      hostIdentified: 1,
      changedOnly: 0,
    })
    expect(report.items.map((item) => `${item.status}:${item.path}`)).toEqual([
      'matched:src/a.ts',
      'host-identified:src/b.ts',
    ])
  })

  it('模型只声明未改动的文件时保留仅声明，同时由宿主识别真实改动', () => {
    const merged = mergeDeliverables(
      [{ path: 'src/ghost.ts', note: '以为改了', source: 'model' }],
      deriveHostDeliverables([{ path: 'src/real.ts', added: 1, removed: 0 }]),
    )
    const report = checkDeliverables(merged, [{ path: '/p/src/real.ts', added: 1, removed: 0 }])
    expect(report.declaredOnly).toBe(1)
    expect(report.hostIdentified).toBe(1)
    expect(report.changedOnly).toBe(0)
  })

  it('纯问答没有真实改动时宿主清单为空，不伪造交付物', () => {
    expect(deriveHostDeliverables([])).toEqual([])
    expect(checkDeliverables([], []).hostIdentified).toBe(0)
  })
})
