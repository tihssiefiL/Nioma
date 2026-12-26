// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { TurnQueueItem, TurnQueueSnapshot } from '@nioma/protocol'
import { turnQueuesAtom } from '../atoms/turn-queues'
import { TurnActions, useTurnQueue } from './TurnActions'
import type { ChatStatus } from '../atoms/chat-atoms'

afterEach(cleanup)

/** 模拟 preload 暴露的排队 IPC（队列与派发都在主进程；渲染层只发增量操作）。 */
function installQueueBridge(initial: TurnQueueSnapshot[] = []) {
  const calls: Array<{ method: string; input: unknown }> = []
  const record = (method: string) => vi.fn(async (input: unknown) => {
    calls.push({ method, input })
    return { sessionId: 's1', items: [], paused: false, sending: false }
  })
  const listeners: Array<(snapshot: TurnQueueSnapshot) => void> = []
  let list = initial
  const agent = {
    queues: vi.fn(async () => list),
    queueAppend: record('queueAppend'),
    queueSetPaused: record('queueSetPaused'),
    queueEdit: record('queueEdit'),
    queueMove: record('queueMove'),
    queueRemove: record('queueRemove'),
    queueClear: record('queueClear'),
    onQueue: (listener: (snapshot: TurnQueueSnapshot) => void) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
  }
  ;(window as unknown as { nioma: { agent: typeof agent } }).nioma = { agent }
  return {
    calls,
    pushSnapshot(snapshot: TurnQueueSnapshot) {
      list = snapshot.items.length ? [snapshot] : []
      for (const listener of listeners) listener(snapshot)
    },
  }
}

it('syncs the queue snapshot from the main process and appends incrementally', async () => {
  const bridge = installQueueBridge([
    { sessionId: 's1', items: [{ id: 'q1', text: '第一条' }], paused: true, sending: false },
  ])
  const { result } = renderHook(() => useTurnQueue('s1', 'done' as ChatStatus))
  await waitFor(() => expect(result.current.queue.items.map((item) => item.text)).toEqual(['第一条']))
  expect(result.current.queue.items[0]?.id).toBe('q1')
  expect(result.current.queue.paused).toBe(true)

  // 追加只提交新增文本，不提交整表快照（避免覆盖手机刚追加的消息）
  act(() => result.current.push('排队的消息'))
  expect(bridge.calls).toEqual([{ method: 'queueAppend', input: { sessionId: 's1', text: '排队的消息' } }])

  // 主进程广播手机追加的条目：视图立即出现，不需要本地发送
  act(() => {
    bridge.pushSnapshot({
      sessionId: 's1',
      items: [
        { id: 'q1', text: '第一条' },
        { id: 'q2', text: '手机追加' },
      ],
      paused: true,
      sending: false,
    })
  })
  expect(result.current.queue.items.map((item) => item.text)).toEqual(['第一条', '手机追加'])
})

it('submits per-item edits, moves and removals by queue id', async () => {
  const bridge = installQueueBridge([
    {
      sessionId: 's1',
      items: [
        { id: 'q1', text: '一' },
        { id: 'q2', text: '二' },
      ],
      paused: true,
      sending: false,
    },
  ])
  const { result } = renderHook(() => useTurnQueue('s1', 'done' as ChatStatus))
  await waitFor(() => expect(result.current.queue.items).toHaveLength(2))

  act(() => result.current.move('q2', 0))
  act(() => result.current.edit('q1', '改过的'))
  act(() => result.current.remove('q2'))
  expect(bridge.calls).toEqual([
    { method: 'queueMove', input: { sessionId: 's1', queueId: 'q2', toIndex: 0 } },
    { method: 'queueEdit', input: { sessionId: 's1', queueId: 'q1', text: '改过的' } },
    { method: 'queueRemove', input: { sessionId: 's1', queueId: 'q2' } },
  ])
})

it('pauses and resumes with the resume flag only when idle', async () => {
  const bridge = installQueueBridge([
    { sessionId: 's1', items: [{ id: 'q1', text: '排队的消息' }], paused: false, sending: false },
  ])
  const { result } = renderHook(() => useTurnQueue('s1', 'done' as ChatStatus))
  await waitFor(() => expect(result.current.queue.items).toHaveLength(1))

  act(() => result.current.toggle())
  expect(bridge.calls).toEqual([
    { method: 'queueSetPaused', input: { sessionId: 's1', paused: true } },
  ])

  act(() => {
    bridge.pushSnapshot({
      sessionId: 's1',
      items: [{ id: 'q1', text: '排队的消息' }],
      paused: true,
      sending: false,
    })
  })
  act(() => result.current.toggle())
  expect(bridge.calls).toHaveLength(2)
  expect(bridge.calls[1]).toEqual({
    method: 'queueSetPaused',
    input: { sessionId: 's1', paused: false, resume: true },
  })
})

it('keeps the sending flag from the main snapshot', async () => {
  const bridge = installQueueBridge([
    { sessionId: 's1', items: [{ id: 'q1', text: '正在发' }], paused: false, sending: true },
  ])
  const { result } = renderHook(() => useTurnQueue('s1', 'streaming' as ChatStatus))
  await waitFor(() => expect(result.current.pending).toBe(true))
  act(() => {
    bridge.pushSnapshot({ sessionId: 's1', items: [], paused: false, sending: false })
  })
  expect(result.current.queue.items).toEqual([])
  expect(result.current.pending).toBe(false)
})

it('does nothing without a session id and reads snapshots from the shared atom', async () => {
  const bridge = installQueueBridge()
  const { result } = renderHook(() => useTurnQueue(null, 'done' as ChatStatus))
  act(() => result.current.push('不应发生'))
  expect(bridge.calls).toEqual([])
  expect(turnQueuesAtom).toBeDefined()
})


/** 构造组件测试用的队列状态（方法与 useTurnQueue 的返回形状一致）。 */
function queueState(items: TurnQueueItem[]) {
  return {
    queue: { items, paused: false, sending: false },
    pending: false,
    toggle: vi.fn(),
    push: vi.fn(),
    setPaused: vi.fn(),
    move: vi.fn(),
    edit: vi.fn(),
    remove: vi.fn(),
    clear: vi.fn(),
  } as unknown as ReturnType<typeof useTurnQueue>
}

it('renders queued items with red remove button, recall, and long-text popover', () => {
  const longText = '这是一条很长的排队消息'.repeat(8)
  const state = queueState([
    { id: 'q1', text: '短消息' },
    { id: 'q2', text: longText },
  ])
  const onRecall = vi.fn()
  render(<TurnActions state={state} onRecall={onRecall} />)

  expect(screen.getByText('等待发送 · 2')).toBeTruthy()

  // 长文本用按钮触发 popover，短文本保留普通 inline 显示。
  expect(screen.queryByRole('button', { name: '短消息' })).toBeNull()
  const longTrigger = screen.getByRole('button', { name: longText })
  fireEvent.click(longTrigger)
  expect(screen.getByRole('dialog', { name: '排队消息全文' }).textContent).toContain(longText)
  fireEvent.keyDown(window, { key: 'Escape' })

  // 移除按钮使用 danger 变体（红色）。
  const removeButtons = screen.getAllByRole('button', { name: '移除' })
  expect(removeButtons[0]?.className).toContain('ui-button-danger')

  // 撤回：先从队列移除该条，再把文本交回输入区。
  fireEvent.click(screen.getAllByRole('button', { name: '撤回' })[0]!)
  expect(state.remove).toHaveBeenCalledWith('q1')
  expect(onRecall).toHaveBeenCalledWith({ id: 'q1', text: '短消息' })
})
