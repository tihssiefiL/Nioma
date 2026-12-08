import { describe, expect, it, vi } from 'vitest'
import { centerTabInStrip } from './tab-strip'

/**
 * centerTabInStrip 的几何基线。
 *
 * 用最小的假元素而不是真实 DOM：jsdom 没有布局，rect 全是 0，
 * 只有自己给定 rect/scroll 数值才能锁住「居中 + 首尾夹紧」这套算法。
 */

type FakeOptions = {
  scrollLeft?: number
  clientWidth?: number
  scrollWidth?: number
  rectLeft?: number
}

function fakeStrip(options: FakeOptions = {}): HTMLElement & { scrollTo: ReturnType<typeof vi.fn> } {
  const { scrollLeft = 0, clientWidth = 100, scrollWidth = 400, rectLeft = 0 } = options
  return {
    scrollLeft,
    clientWidth,
    scrollWidth,
    getBoundingClientRect: () => ({ left: rectLeft, width: clientWidth }) as DOMRect,
    scrollTo: vi.fn(),
  } as unknown as HTMLElement & { scrollTo: ReturnType<typeof vi.fn> }
}

function fakeTab(rectLeft: number, width: number): HTMLElement {
  return {
    getBoundingClientRect: () => ({ left: rectLeft, width }) as DOMRect,
  } as unknown as HTMLElement
}

describe('centerTabInStrip', () => {
  it('scrolls so the tab center lands on the strip center', () => {
    const strip = fakeStrip({ clientWidth: 100 })
    // 容器 [0,100] 中心 50；标签 [200,260] 中心 230，需要再向右滚 180。
    centerTabInStrip(strip, fakeTab(200, 60))
    expect(strip.scrollTo).toHaveBeenCalledWith({ left: 180, behavior: 'smooth' })
  })

  it('adds the current scroll offset when the tab is already partially scrolled', () => {
    const strip = fakeStrip({ clientWidth: 100, scrollLeft: 200 })
    // rect 是视口坐标：容器中心 50，标签中心 120 → 再补 70，目标 270。
    centerTabInStrip(strip, fakeTab(100, 40))
    expect(strip.scrollTo).toHaveBeenCalledWith({ left: 270, behavior: 'smooth' })
  })

  it('clamps at the start instead of scrolling into negative space', () => {
    const strip = fakeStrip({ clientWidth: 100, scrollLeft: 0 })
    centerTabInStrip(strip, fakeTab(10, 40))
    // 目标 -15 夹到 0，已经在那儿，所以不发起滚动。
    expect(strip.scrollTo).not.toHaveBeenCalled()
  })

  it('clamps at the end so the last tab rests against the edge', () => {
    const strip = fakeStrip({ clientWidth: 100, scrollWidth: 400, scrollLeft: 300 })
    centerTabInStrip(strip, fakeTab(340, 40))
    // 目标 600 夹到 maxScroll=300，等于当前值，不发起滚动。
    expect(strip.scrollTo).not.toHaveBeenCalled()
  })

  it('does nothing when the strip has no overflow', () => {
    const strip = fakeStrip({ clientWidth: 400, scrollWidth: 400 })
    centerTabInStrip(strip, fakeTab(200, 60))
    expect(strip.scrollTo).not.toHaveBeenCalled()
  })

  it('ignores a missing strip or tab', () => {
    const strip = fakeStrip()
    expect(() => centerTabInStrip(null, fakeTab(200, 60))).not.toThrow()
    expect(() => centerTabInStrip(strip, null)).not.toThrow()
    expect(strip.scrollTo).not.toHaveBeenCalled()
  })
})
