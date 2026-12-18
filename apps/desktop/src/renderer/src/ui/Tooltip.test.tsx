// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Tooltip } from './Tooltip'

function tree(disabled: boolean): React.ReactElement {
  return (
    <Tooltip label="归档 · 收进下方归档组" delay={120} disabled={disabled}>
      <button type="button" aria-label="归档会话">
        归档
      </button>
    </Tooltip>
  )
}

function setup(disabled = false): {
  button: HTMLButtonElement
  anchor: HTMLElement
  rerender: (ui: React.ReactElement) => void
} {
  const { rerender } = render(tree(disabled))
  const button = screen.getByRole('button', { name: '归档会话' }) as HTMLButtonElement
  const anchor = button.parentElement as HTMLElement
  return { button, anchor, rerender }
}

function bubble(): HTMLElement | null {
  // 气泡带 aria-hidden（装饰性），查询时要包含隐藏元素。
  return screen.queryByRole('tooltip', { hidden: true })
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('Tooltip 交互', () => {
  it('悬停超过延迟后出现气泡，移开后消失', () => {
    const { anchor } = setup()
    fireEvent.mouseEnter(anchor)
    advance(119)
    expect(bubble()).toBeNull()
    advance(1)
    expect(bubble()?.textContent).toContain('归档 · 收进下方归档组')
    fireEvent.mouseLeave(anchor)
    expect(bubble()).toBeNull()
  })

  it('鼠标点击（pointerdown + focus）不会让气泡复活', () => {
    const { button, anchor } = setup()
    fireEvent.mouseEnter(anchor)
    advance(120)
    expect(bubble()).not.toBeNull()

    // 真实点击的顺序：pointerdown 隐藏气泡，随后按钮获得焦点。
    fireEvent.pointerDown(button)
    fireEvent.focus(button)
    fireEvent.click(button)
    advance(500)
    expect(bubble()).toBeNull()
  })

  it('键盘焦点仍会显示气泡，失焦后隐藏', () => {
    const { button } = setup()
    fireEvent.focus(button)
    advance(120)
    expect(bubble()).not.toBeNull()
    fireEvent.blur(button)
    expect(bubble()).toBeNull()
  })

  it('点击后移开再悬停，气泡恢复悬停行为', () => {
    const { button, anchor } = setup()
    fireEvent.pointerDown(button)
    fireEvent.focus(button)
    fireEvent.mouseLeave(anchor)
    fireEvent.mouseEnter(anchor)
    advance(120)
    expect(bubble()).not.toBeNull()
  })

  it('disabled 时悬停与焦点都不出现气泡', () => {
    const { button, anchor } = setup(true)
    fireEvent.mouseEnter(anchor)
    fireEvent.focus(button)
    advance(500)
    expect(bubble()).toBeNull()
  })

  it('气泡已显示时切到 disabled（弹层打开）立即收起', () => {
    const { anchor, rerender } = setup()
    fireEvent.mouseEnter(anchor)
    advance(120)
    expect(bubble()).not.toBeNull()

    rerender(tree(true))
    expect(bubble()).toBeNull()
  })

  it('延迟未到时切到 disabled，pending 的气泡也不会再出现', () => {
    const { anchor, rerender } = setup()
    fireEvent.mouseEnter(anchor)
    advance(60)
    rerender(tree(true))
    advance(500)
    expect(bubble()).toBeNull()
  })
})

const ZERO_RECT: DOMRect = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
}

function stubRects(anchor: Partial<DOMRect>, bubbleBox: Partial<DOMRect>): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const patch = this.classList.contains('ui-tooltip') ? bubbleBox : anchor
    return { ...ZERO_RECT, ...patch } as DOMRect
  })
}

describe('Tooltip 定位与明细卡片', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    cleanup()
    vi.useRealTimers()
  })

  it('首选方向放不下时不顶出窗口，而是夹在视口内', () => {
    vi.useFakeTimers()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
    stubRects(
      { top: 460, bottom: 484, left: 900, width: 100, height: 24, right: 1000 },
      { width: 460, height: 500 },
    )
    const { anchor } = setup()
    fireEvent.mouseEnter(anchor)
    advance(120)
    const node = bubble()
    expect(node).not.toBeNull()
    // 上方空间 460−500−6 为负、下方也放不下：贴视口顶部，横向也不越过右缘。
    expect(node?.style.top).toBe('4px')
    expect(node?.style.left).toBe('536px')
  })

  it('空间充足时贴在上方', () => {
    vi.useFakeTimers()
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 700 })
    stubRects({ top: 500, bottom: 524, left: 100, width: 80, height: 24, right: 180 }, { width: 200, height: 100 })
    const { anchor } = setup()
    fireEvent.mouseEnter(anchor)
    advance(120)
    expect(bubble()?.style.top).toBe('394px')
    expect(bubble()?.style.left).toBe('40px')
  })

  it('明细卡片可移入其中阅读，离开后才延迟收起', () => {
    vi.useFakeTimers()
    render(
      <Tooltip variant="detail" label={<div>交付明细</div>}>
        <button type="button">交付 8</button>
      </Tooltip>,
    )
    const chip = screen.getByRole('button', { name: '交付 8' })
    const anchor = chip.parentElement as HTMLElement
    fireEvent.mouseEnter(anchor)
    advance(120)
    const node = bubble()
    expect(node).not.toBeNull()

    fireEvent.mouseLeave(anchor)
    advance(100)
    expect(bubble()).not.toBeNull()

    fireEvent.mouseEnter(node as HTMLElement)
    advance(500)
    expect(bubble()).not.toBeNull()

    fireEvent.mouseLeave(node as HTMLElement)
    advance(159)
    expect(bubble()).not.toBeNull()
    advance(1)
    expect(bubble()).toBeNull()
  })
})
