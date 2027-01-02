import { describe, expect, it } from 'vitest'
import { isNewLayoutRevision } from '../ipc/electron-page-session'

/**
 * 布局代际：晚到的旧布局必须被丢弃。
 *
 * 渲染层在折叠、切 Tab、拖分隔条时会连续发布多条布局，主进程收到的顺序不保证
 * 与发布顺序一致；这条判断错了就会出现「视图停在上一处位置」这种难复现的怪象。
 */
describe('isNewLayoutRevision', () => {
  it('accepts a strictly newer revision', () => {
    expect(isNewLayoutRevision(2, 1)).toBe(true)
    expect(isNewLayoutRevision(100, 0)).toBe(true)
  })

  it('drops stale and duplicate revisions', () => {
    expect(isNewLayoutRevision(1, 1)).toBe(false)
    expect(isNewLayoutRevision(1, 2)).toBe(false)
    expect(isNewLayoutRevision(0, 0)).toBe(false)
  })

  it('rejects values that cannot be a revision at all', () => {
    expect(isNewLayoutRevision(Number.NaN, 0)).toBe(false)
    expect(isNewLayoutRevision(Number.POSITIVE_INFINITY, 0)).toBe(false)
    expect(isNewLayoutRevision(1.5, 1)).toBe(false)
  })
})
