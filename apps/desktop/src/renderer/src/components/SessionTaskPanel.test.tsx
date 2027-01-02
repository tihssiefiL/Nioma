// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionTaskItem } from '@nioma/protocol'
import { SessionTaskPanel } from './SessionTaskPanel'

/**
 * 步骤 chip 的交互基线：悬停展开、真正移出才收起、Esc 关闭。
 *
 * 这层是浮层而不是文档流里的一段：展开不能改变对话的布局，所以这里只断言
 * 展开状态和关闭时机，不做快照——布局靠 CSS 契约（绝对定位）保证。
 */

function item(overrides: Partial<SessionTaskItem> = {}): SessionTaskItem {
  return {
    id: 't1',
    sessionId: 's1',
    text: '写 e2e 配置',
    status: 'in_progress',
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function installBridge(seed: SessionTaskItem[]) {
  const bridge = {
    list: vi.fn(async () => seed.map((entry) => ({ ...entry }))),
    onProgress: vi.fn(() => () => undefined),
    setStatus: vi.fn(async () => seed[0]!),
  }
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { session: { tasks: bridge } },
  })
  return bridge
}

async function renderPanel(): Promise<HTMLElement> {
  render(<SessionTaskPanel sessionId="s1" />)
  // 计划是异步拉来的，等 chip 出现再断言。
  await waitFor(() => expect(screen.getByRole('button', { name: /没有进行中的步骤|上次进行到/ })).toBeTruthy())
  return screen.getByRole('button', { name: /没有进行中的步骤|上次进行到/ })
}

describe('SessionTaskPanel', () => {
  beforeEach(() => {
    installBridge([item(), item({ id: 't2', text: '跑一次', status: 'pending', order: 1 })])
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('单行省略时可悬停查看完整步骤和受阻原因', async () => {
    const text = '验证迁移取消后的回滚流程'.repeat(8)
    const blockReason = '等待测试环境恢复'.repeat(8)
    installBridge([item({ text, status: 'blocked', blockReason })])
    render(<SessionTaskPanel sessionId="s1" busy />)
    expect((await screen.findByTitle(text)).textContent).toBe(text)
    expect(screen.getByTitle(blockReason).textContent).toBe(`受阻：${blockReason}`)
  })

  it('运行结束后不再显示正在做', async () => {
    const view = render(<SessionTaskPanel sessionId="s1" busy />)
    await screen.findByText(/正在做：写 e2e 配置/)
    view.rerender(<SessionTaskPanel sessionId="s1" />)
    expect(screen.getByText(/上次进行到：写 e2e 配置/)).toBeTruthy()
  })

  it('悬停 chip 展开，移出后收起', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const chip = await renderPanel()
    const pop = document.getElementById(chip.getAttribute('aria-controls')!)!

    expect(pop.dataset.open).toBe('false')

    fireEvent.pointerOver(chip, { relatedTarget: document.body })
    expect(pop.dataset.open).toBe('true')
    expect(chip.getAttribute('aria-expanded')).toBe('true')

    fireEvent.pointerOut(chip, { relatedTarget: document.body })
    // 立即收起会让“鼠标经过一条缝”就闪一下，所以留了宽限时间。
    expect(pop.dataset.open).toBe('true')
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(pop.dataset.open).toBe('false')
  })

  it('移到浮层内部不算移出', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const chip = await renderPanel()
    const pop = document.getElementById(chip.getAttribute('aria-controls')!)!
    const step = screen.getByRole('checkbox', { name: /写 e2e 配置/ })

    fireEvent.pointerOver(chip, { relatedTarget: document.body })
    fireEvent.pointerOut(chip, { relatedTarget: step })
    act(() => {
      vi.advanceTimersByTime(200)
    })

    expect(pop.dataset.open).toBe('true')
    expect(step.closest('.task-progress-pop')).toBe(pop)
  })

  it('Esc 立即收起', async () => {
    const chip = await renderPanel()
    const pop = document.getElementById(chip.getAttribute('aria-controls')!)!

    fireEvent.pointerOver(chip, { relatedTarget: document.body })
    expect(pop.dataset.open).toBe('true')

    fireEvent.keyDown(chip, { key: 'Escape' })
    expect(pop.dataset.open).toBe('false')
  })

  it('不提供清空计划的入口', async () => {
    await renderPanel()
    expect(screen.queryByRole('button', { name: /清空计划/ })).toBeNull()
  })

  it('全部完成时收起，即使 busy 还在', async () => {
    installBridge([
      item({ status: 'completed' }),
      item({ id: 't2', text: '跑一次', status: 'completed', order: 1 }),
    ])
    const { container } = render(<SessionTaskPanel sessionId="s1" busy />)
    // 计划是异步拉来的；等一轮刷新完成后，全 completed 不应再渲染 chip。
    await waitFor(() => expect(container.querySelector('.task-progress')).toBeNull())
  })
})

it('运行结束后迟到的旧列表不能重新显示已完成的进度', async () => {
  const bridge = installBridge([item({ status: 'completed' })])
  let resolve!: (items: SessionTaskItem[]) => void
  bridge.list.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
  const view = render(<SessionTaskPanel sessionId="s1" busy />)
  await act(async () => view.rerender(<SessionTaskPanel sessionId="s1" />))
  expect(bridge.list).toHaveBeenCalledTimes(2)
  await act(async () => resolve([item()]))
  expect(view.container.querySelector('.task-progress')).toBeNull()
})
