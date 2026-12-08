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
