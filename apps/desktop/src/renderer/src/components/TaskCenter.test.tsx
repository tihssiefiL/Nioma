// @vitest-environment jsdom
import { Provider, createStore } from 'jotai'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@nioma/protocol'
import { analysisAttentionAtom } from '../atoms/session-status-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { turnQueuesAtom } from '../atoms/turn-queues'
import { TaskCenter } from './TaskCenter'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.removeItem('nioma.turnQueues.v1')
})

it('prioritizes approvals, filters paused queues even on failure and opens their session', async () => {
  const jobs = vi.fn(async () => [])
  vi.stubGlobal('nioma', { agent: { jobs } })
  const store = createStore()
  store.set(analysisAttentionAtom, new Map([
    ['review', 'awaiting_approval'], ['retry', 'failed'], ['foreign', 'failed'],
  ]))
  store.set(turnQueuesAtom, () => ({ retry: { items: [{ id: 'q1', text: 'continue' }], paused: true } }))
  const sessions: SessionInfo[] = ['retry', 'foreign', 'review'].map(id => ({
    id, projectId: id === 'foreign' ? 'p2' : 'p1', title: id, mode: 'agent',
    channelId: '', modelId: '', status: 'idle', createdAt: 1, updatedAt: 1,
  }))
  render(<Provider store={store}><TaskCenter name="测试" projectId="p1" sessions={sessions} /></Provider>)
  expect(jobs).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '任务中心，1 待处理' }))
  await screen.findByText('去处理')
  expect(screen.getByText('任务中心 · 测试')).toBeTruthy()
  expect(jobs).toHaveBeenCalledWith('p1')
  expect(screen.queryByText('foreign')).toBeNull()
  expect(screen.getByText('review').compareDocumentPosition(screen.getByText('retry')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(screen.getByText('有待发消息 1'))
  expect(screen.queryByText('review')).toBeNull()
  expect(screen.getByText('失败或中断')).toBeTruthy()
  fireEvent.click(screen.getByText('打开会话'))
  expect(store.get(activeSessionIdAtom)).toBe('retry')
})
