// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { TodoItem } from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { TodoTab } from './TodoTab'

/**
 * TodoTab 的交互基线：输入、添加、勾选、删除，全部经由 window.nioma 走通。
 *
 * 用 jsdom 而不是 SSR：这里的价值在“点了会发生什么”，静态渲染看不到。
 * 环境靠文件级 docblock 启用，不影响其它纯逻辑测试的运行速度。
 */

function todo(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: 't1',
    text: '先跑测试',
    done: false,
    projectId: 'p1',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function installBridge(seed: TodoItem[]) {
  const items = [...seed]
  const calls: string[] = []

  const bridge = {
    // 每次返回新数组：真实 IPC 会序列化，同引用会让 React 跳过重渲染，
    // 替身必须模拟这个语义，否则测出来的是替身的 bug。
    list: vi.fn(async () => items.map((item) => ({ ...item }))),
    add: vi.fn(async (sessionId: string, text: string) => {
      calls.push(`add:${text}`)
      const created = todo({ id: `t${items.length + 1}`, text })
      items.push(created)
      return created
    }),
    toggle: vi.fn(async (_sessionId: string, id: string) => {
      calls.push(`toggle:${id}`)
      const target = items.find((item) => item.id === id)!
      target.done = !target.done
      return target
    }),
    remove: vi.fn(async (_sessionId: string, id: string) => {
      calls.push(`remove:${id}`)
      const index = items.findIndex((item) => item.id === id)
      if (index >= 0) items.splice(index, 1)
    }),
    onChanged: vi.fn(() => () => undefined),
  }

  // 只替换被测部分：真实 bridge 有十几个方法，测试不该为它们造桩。
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { session: { todos: bridge } },
  })
  return { items, bridge, calls }
}

beforeEach(() => {
  getDefaultStore().set(activeSessionIdAtom, 's1')
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('TodoTab interactions', () => {
  it('lists existing todos and adds a new one', async () => {
    const { bridge } = installBridge([todo()])
    render(<TodoTab />)

    expect(await screen.findByText('先跑测试')).toBeTruthy()

    const input = screen.getByLabelText('待办内容')
    fireEvent.change(input, { target: { value: '再改文档' } })
    fireEvent.submit(input.closest('form')!)

    await waitFor(() => expect(bridge.add).toHaveBeenCalledWith('s1', '再改文档'))
    expect(await screen.findByText('再改文档')).toBeTruthy()
  })

  it('toggles a todo through the checkbox', async () => {
    const { bridge } = installBridge([todo()])
    render(<TodoTab />)
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getByRole('checkbox'))

    await waitFor(() => expect(bridge.toggle).toHaveBeenCalledWith('s1', 't1'))
  })

  it('deletes a todo and shows the empty hint again', async () => {
    const { bridge } = installBridge([todo()])
    render(<TodoTab />)
    await screen.findByText('先跑测试')

    fireEvent.click(screen.getByLabelText('删除待办：先跑测试'))

    await waitFor(() => expect(bridge.remove).toHaveBeenCalledWith('s1', 't1'))
    expect(await screen.findByText('当前项目还没有待办。')).toBeTruthy()
  })

  it('keeps the add button disabled until there is text', async () => {
    installBridge([])
    render(<TodoTab />)

    const button = (await screen.findByRole('button', { name: '添加' })) as HTMLButtonElement
    expect(button.disabled).toBe(true)

    fireEvent.change(screen.getByLabelText('待办内容'), { target: { value: 'x' } })
    await waitFor(() => expect(button.disabled).toBe(false))
  })
})
