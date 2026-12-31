// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ChatMessage } from '../atoms/chat-atoms'
import { MessageNav } from './MessageNav'

/**
 * 消息导航的行为基线：什么时候出现、悬停展开、点一条跳到哪条。
 *
 * 布局不在这里断言：浮层靠 CSS 绝对定位保证“展开不推动对话”，测试只保证
 * 可见性与跳转目标正确。
 */

function message(id: string, overrides: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: 'user', text: `第 ${id} 条`, ...overrides }
}

function manyMessages(count: number): ChatMessage[] {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1
    return index % 2 === 0
      ? message(`m${n}`, { text: `第 ${n} 条` })
      : message(`m${n}`, { role: 'assistant', text: `回复 ${n}` })
  })
}

afterEach(cleanup)

describe('MessageNav', () => {
  it('只有少量消息时也渲染入口', () => {
    render(<MessageNav messages={manyMessages(1)} enabled onJump={() => undefined} />)
    expect(screen.getByRole('button', { name: /消息导航（共 1 条）/ })).toBeTruthy()
  })

  it('空对话时不渲染', () => {
    const { container } = render(
      <MessageNav messages={[]} enabled onJump={() => undefined} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('关掉开关后不渲染', () => {
    const { container } = render(
      <MessageNav messages={manyMessages(30)} enabled={false} onJump={() => undefined} />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('出现入口，悬停展开全部消息', () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const messages = manyMessages(12)
    render(<MessageNav messages={messages} enabled onJump={() => undefined} />)

    const trigger = screen.getByRole('button', { name: /消息导航（共 12 条）/ })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')

    fireEvent.pointerOver(trigger, { relatedTarget: document.body })

    const items = screen.getAllByRole('button', { name: /第 \d+ 条|回复 \d+/ })
    expect(items).toHaveLength(12)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')

    fireEvent.pointerOut(trigger, { relatedTarget: document.body })
    // 指针跨过入口与浮层之间的窄缝时不能立刻收起。
    expect(screen.getAllByRole('button', { name: /第 \d+ 条|回复 \d+/ })).toHaveLength(12)
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(screen.queryAllByRole('button', { name: /第 \d+ 条|回复 \d+/ })).toHaveLength(0)
    vi.useRealTimers()
  })

  it('点一条消息把它交给对话视图，然后收起浮层', () => {
    const onJump = vi.fn()
    render(<MessageNav messages={manyMessages(12)} enabled onJump={onJump} />)

    const trigger = screen.getByRole('button', { name: /消息导航（共 12 条）/ })
    fireEvent.pointerOver(trigger, { relatedTarget: document.body })
    fireEvent.click(screen.getByRole('button', { name: /第 5 条/ }))

    expect(onJump).toHaveBeenCalledWith('m5')
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
  })

  it('整条摘要塞进 title，列表里只显示截断后的一行', () => {
    const long = '很长的一句话'.repeat(20)
    render(
      <MessageNav
        messages={[...manyMessages(10), message('m11', { text: long })]}
        enabled
        onJump={() => undefined}
      />,
    )

    const trigger = screen.getByRole('button', { name: /消息导航（共 11 条）/ })
    fireEvent.pointerOver(trigger, { relatedTarget: document.body })
    const item = screen.getByRole('button', { name: new RegExp('很长的一句话') })
    expect(item.getAttribute('title')).toBe(long)
    expect(item.textContent?.length ?? 0).toBeLessThan(long.length)
  })

  it('Esc 收起并回到入口', () => {
    render(<MessageNav messages={manyMessages(12)} enabled onJump={() => undefined} />)
    const trigger = screen.getByRole('button', { name: /消息导航（共 12 条）/ })
    fireEvent.pointerOver(trigger, { relatedTarget: document.body })
    trigger.focus()

    fireEvent.keyDown(trigger, { key: 'Escape' })

    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(trigger)
  })

  it('5000 条消息只挂载视口附近的行，滚动后按需切换（第十五轮）', async () => {
    render(<MessageNav messages={manyMessages(5000)} enabled onJump={() => undefined} />)
    const trigger = screen.getByRole('button', { name: /消息导航（共 5000 条）/ })
    fireEvent.pointerOver(trigger, { relatedTarget: document.body })
    const panel = document.querySelector('.message-nav-panel')!
    const mountedRows = panel.querySelectorAll('.message-nav-item')
    expect(mountedRows.length).toBeGreaterThan(0)
    expect(mountedRows.length).toBeLessThanOrEqual(40)
    // 初始只挂载靠近顶部的行。
    expect(panel.textContent).toContain('第 1 条')
    expect(panel.textContent).not.toContain('第 2500 条')
    const list = panel.querySelector('.message-nav-list') as HTMLUListElement
    list.scrollTop = 32 * 2500
    fireEvent.scroll(list)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(panel.textContent).toContain('回复 2500')
    expect(panel.querySelectorAll('.message-nav-item').length).toBeLessThanOrEqual(40)
  })

  it('正文为空时用可辨识的标签占位', () => {
    const messages = [
      ...manyMessages(10),
      message('m11', {
        text: '',
        pickedElements: [
          {
            label: '提交按钮',
            selector: '#submit',
            source: null,
            text: '提交',
          },
        ],
      }),
      message('m12', { role: 'assistant', text: '', steps: [] }),
    ]
    render(<MessageNav messages={messages} enabled onJump={() => undefined} />)

    const trigger = screen.getByRole('button', { name: /消息导航（共 12 条）/ })
    fireEvent.pointerOver(trigger, { relatedTarget: document.body })
    expect(screen.getByRole('button', { name: /看这个元素：提交按钮/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /（空回复）/ })).toBeTruthy()
  })
})
