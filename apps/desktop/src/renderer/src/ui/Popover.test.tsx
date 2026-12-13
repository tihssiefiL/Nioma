// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Popover } from './Popover'

/** jsdom 没有布局：只给被测代码用得到的几个字段，其余给等价零值。 */
function rect({ top, left }: { top: number; left: number }): DOMRect {
  return {
    top,
    left,
    bottom: top + 20,
    right: left + 40,
    width: 40,
    height: 20,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect
}

/** 把挂起的 rAF 回调按顺序跑完（有限轮，避开无限帧）。 */
function flushFrames(frames: FrameRequestCallback[], rounds = 6): void {
  for (let round = 0; round < rounds && frames.length > 0; round += 1) {
    const pending = frames.splice(0)
    act(() => {
      for (const callback of pending) callback(round * 16)
    })
  }
}

function setup(options: { disabled?: boolean } = {}): { trigger: HTMLButtonElement } {
  render(
    <Popover
      label="统计口径"
      disabled={options.disabled}
      trigger={
        <button type="button" aria-label="打开说明">
          未使用
        </button>
      }
    >
      <p>只有加载技能说明才计数</p>
    </Popover>,
  )
  return { trigger: screen.getByRole('button', { name: '打开说明' }) as HTMLButtonElement }
}

function bubble(): HTMLElement | null {
  return screen.queryByRole('dialog')
}

afterEach(cleanup)

describe('Popover', () => {
  it('stays closed until the trigger is clicked, and reports its state', () => {
    const { trigger } = setup()
    expect(bubble()).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(trigger.getAttribute('aria-haspopup')).toBe('dialog')

    fireEvent.click(trigger)
    const dialog = bubble()
    expect(dialog).toBeTruthy()
    // 无障碍名称来自 label，气泡内容随之可读。
    expect(dialog?.getAttribute('aria-label')).toBe('统计口径')
    expect(dialog?.textContent).toContain('只有加载技能说明才计数')
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // aria-controls 只在打开时指向气泡，关闭后不能留悬挂引用。
    expect(trigger.getAttribute('aria-controls')).toBe(dialog?.id)
  })

  it('closes on a second click of the trigger', () => {
    const { trigger } = setup()
    fireEvent.click(trigger)
    expect(bubble()).toBeTruthy()
    fireEvent.click(trigger)
    expect(bubble()).toBeNull()
  })

  it('closes on Escape without moving focus', () => {
    const { trigger } = setup()
    fireEvent.click(trigger)
    expect(bubble()).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(bubble()).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('closes on an outside pointerdown but keeps clicks inside the bubble', () => {
    const { trigger } = setup()
    fireEvent.click(trigger)
    const dialog = bubble() as HTMLElement

    // 气泡内部：选中文字、点空白都不该把气泡点掉。
    fireEvent.pointerDown(dialog)
    expect(bubble()).toBeTruthy()

    fireEvent.pointerDown(document.body)
    expect(bubble()).toBeNull()
    // 触发按钮本身算「内部」：pointerdown 不该先关再被 click 重新打开。
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('does not open while disabled', () => {
    const { trigger } = setup({ disabled: true })
    fireEvent.click(trigger)
    expect(bubble()).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps following the anchor while an entrance animation is still running', () => {
    // 回归：设置面板的入场动画让锚点在打开后几百毫秒内还在移动。
    // 旧实现只量一次，气泡就定在动画中途的位置（第一次点偏、第二次点正常）。
    const frames: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback)
      return frames.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined)

    render(
      <Popover label="说明" trigger={<button type="button" aria-label="打开说明">未使用</button>}>
        <p>内容</p>
      </Popover>,
    )
    const trigger = screen.getByRole('button', { name: '打开说明' })

    // 动画第 1 帧：锚点还在 translateY(6px) 的路上。
    let anchorTop = 206
    trigger.getBoundingClientRect = () => rect({ top: anchorTop, left: 100 })

    fireEvent.click(trigger)
    const duringAnimation = Number.parseFloat((bubble() as HTMLElement).style.top)

    // 动画结束：锚点回到最终位置，气泡必须跟过去。
    anchorTop = 200
    flushFrames(frames)

    // placement 默认 bottom：气泡在锚点下方 GAP 处 = bottom(220) + 6。
    const settled = Number.parseFloat((bubble() as HTMLElement).style.top)
    expect(settled).toBeLessThan(duringAnimation)
    expect(settled).toBeCloseTo(226, 5)

    vi.mocked(window.requestAnimationFrame).mockRestore()
    vi.mocked(window.cancelAnimationFrame).mockRestore()
  })

  it('re-measures when the page scrolls under it', () => {
    render(
      <Popover label="说明" trigger={<button type="button" aria-label="打开说明">未使用</button>}>
        <p>内容</p>
      </Popover>,
    )
    const trigger = screen.getByRole('button', { name: '打开说明' })
    let anchorTop = 300
    trigger.getBoundingClientRect = () => rect({ top: anchorTop, left: 100 })
    fireEvent.click(trigger)
    expect(Number.parseFloat((bubble() as HTMLElement).style.top)).toBeCloseTo(326, 5)

    // 列表滚动后锚点变了：气泡是 fixed 定位，不重量就会飘在原地。
    anchorTop = 200
    fireEvent.scroll(window)
    expect(Number.parseFloat((bubble() as HTMLElement).style.top)).toBeCloseTo(226, 5)
  })

  it('renders the bubble in a portal outside the trigger subtree', () => {
    const { trigger } = setup()
    fireEvent.click(trigger)
    const dialog = bubble() as HTMLElement
    // 侧栏和行内容器都带 overflow: hidden，气泡必须长在 body 下才不会被裁掉。
    expect(trigger.closest('.ui-portal')).toBeNull()
    expect(dialog.closest('.ui-portal')).toBeTruthy()
    expect(document.body.contains(dialog)).toBe(true)
  })
})
