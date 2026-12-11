import { describe, expect, it } from 'vitest'
import { shouldShowPageView } from './PagePanel'

/**
 * 原生页面视图的显示条件。
 *
 * 每个否决条件都对应一次真实翻车：
 * · 阻塞浮层打开时不隐藏 → 模态框被页面压住半边（用户报的图）
 * · 启动页还在时不隐藏 → 开机画面被页面盖住右半
 * · 矩形太小还挂载 → 视图闪一下
 */
describe('shouldShowPageView', () => {
  const base = { requested: true, blocked: false, booting: false, width: 300, height: 600 }

  it('shows the view when the panel is active and nothing covers it', () => {
    expect(shouldShowPageView(base)).toBe(true)
  })

  it('hides while a blocking overlay (modal / drawer / approval) is open', () => {
    expect(shouldShowPageView({ ...base, blocked: true })).toBe(false)
  })

  it('hides while the static boot screen is still in the DOM', () => {
    expect(shouldShowPageView({ ...base, booting: true })).toBe(false)
  })

  it('hides when the slot is collapsed or not requested', () => {
    expect(shouldShowPageView({ ...base, requested: false })).toBe(false)
    expect(shouldShowPageView({ ...base, width: 4 })).toBe(false)
    expect(shouldShowPageView({ ...base, height: 0 })).toBe(false)
  })
})
