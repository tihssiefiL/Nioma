// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createStore } from 'jotai'
import { dropTurnQueueAtom, loadTurnQueues, turnQueuesAtom } from '../atoms/turn-queues'
import { useTurnQueue } from './TurnActions'
import type { ChatStatus } from '../atoms/chat-atoms'

afterEach(cleanup)

it('keeps conversations separate and pauses after a failed turn until resumed', async () => {
  const send = vi.fn(async () => true)
  const { result, rerender } = renderHook(
    ({ key, status }: { key: string; status: ChatStatus }) => useTurnQueue(key, status, true, send),
    { initialProps: { key: 'a', status: 'streaming' as ChatStatus } },
  )
  act(() => { result.current.push('first'); result.current.push('second') })
  rerender({ key: 'b', status: 'done' })
  expect(result.current.queue.items).toEqual([])
  rerender({ key: 'a', status: 'failed' })
  expect(result.current.queue.paused).toBe(true)
  expect(send).not.toHaveBeenCalled()
  act(() => result.current.toggle())
  rerender({ key: 'a', status: 'streaming' })
  await waitFor(() => expect(result.current.queue.items).toEqual(['second']))
  expect(send).toHaveBeenCalledExactlyOnceWith('first')
  rerender({ key: 'a', status: 'done' })
  await waitFor(() => expect(result.current.queue.items).toEqual([]))
  expect(send).toHaveBeenLastCalledWith('second')
})

it('retains the head on rejected startup and respects a manual pause', async () => {
  const send = vi.fn(async () => false)
  const { result, rerender } = renderHook(
    (status: ChatStatus) => useTurnQueue('reject', status, true, send),
    { initialProps: 'streaming' as ChatStatus },
  )
  act(() => result.current.push('keep me'))
  act(() => result.current.toggle())
  rerender('done')
  expect(send).not.toHaveBeenCalled()
  act(() => result.current.toggle())
  await waitFor(() => expect(result.current.queue.paused).toBe(true))
  expect(send).toHaveBeenCalledTimes(1)
  expect(result.current.queue.items).toEqual(['keep me'])
})

it('restores ordered messages paused and clears deleted sessions from disk', () => {
  const store = createStore()
  store.set(turnQueuesAtom, () => ({
    one: { items: ['a', 'b'], paused: false, resume: true },
    two: { items: ['c'], paused: false },
  }))
  expect(loadTurnQueues().one).toEqual({ items: ['a', 'b'], paused: true })
  store.set(dropTurnQueueAtom, 'one')
  expect(loadTurnQueues()).toEqual({ two: { items: ['c'], paused: true } })
  store.set(dropTurnQueueAtom, 'two')
  expect(loadTurnQueues()).toEqual({})
})
