// @vitest-environment jsdom
import { Provider, createStore } from 'jotai'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@nioma/protocol'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { analysisAttentionAtom } from '../atoms/session-status-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { turnQueuesAtom } from '../atoms/turn-queues'
import { createSessionChat } from '../lib/chat-reducer'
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

it('marks in-progress sessions on the entry without mixing them with pending attention', () => {
  const jobs = vi.fn(async () => [])
  vi.stubGlobal('nioma', { agent: { jobs } })
  const store = createStore()
  const chat = createSessionChat()
  chat.status = 'streaming'
  store.set(sessionChatsAtom, new Map([['streaming', chat]]))
  store.set(analysisAttentionAtom, new Map([['review', 'awaiting_approval']]))
  const make = (id: string, projectId: string, status: SessionInfo['status']): SessionInfo => ({
    id, projectId, title: id, mode: 'agent', channelId: '', modelId: '', status, createdAt: 1, updatedAt: 1,
  })
  const sessions = [
    make('streaming', 'p1', 'idle'),
    make('direct', 'p1', 'running'),
    make('review', 'p1', 'idle'),
    make('foreign', 'p2', 'running'),
  ]
  const { container } = render(<Provider store={store}><TaskCenter name="测试" projectId="p1" sessions={sessions} /></Provider>)
  const entry = screen.getByRole('button', { name: '任务中心，1 待处理，2 进行中' })
  expect(container.querySelector('.task-center-running')?.textContent).toBe('2')
  expect(entry.textContent).toContain('任务中心')
  expect(jobs).not.toHaveBeenCalled()
})

it('includes general and legacy Chat sessions, isolates jobs and stops only the selected job', async () => {
  const jobs = vi.fn(async () => ['general', 'project'].map(sessionId => ({
    id: 'job-' + sessionId, command: 'run-' + sessionId, sessionId, startedAt: 1, status: 'running',
  })))
  const cancelJob = vi.fn(async () => {})
  vi.stubGlobal('nioma', { agent: { jobs, cancelJob } })
  const store = createStore()
  const base: SessionInfo = {
    id: 'general', projectId: '', mode: 'agent', scope: 'general', title: '通用助手',
    channelId: '', modelId: '', status: 'running', createdAt: 1, updatedAt: 1,
  }
  const sessions: SessionInfo[] = [
    base,
    { ...base, id: 'legacy', scope: undefined, mode: 'chat', title: '旧对话' },
    { ...base, id: 'off', tools: 'off', title: '关闭工具' },
    { ...base, id: 'project', projectId: 'p1', scope: 'project', title: '项目任务' },
  ]
  render(<Provider store={store}><TaskCenter name="Chat" projectId={null} sessions={sessions} /></Provider>)
  fireEvent.click(screen.getByRole('button', { name: '任务中心，3 进行中' }))
  await screen.findByText('run-general')
  expect(jobs).toHaveBeenCalledWith(null)
  expect(screen.getByText('旧对话')).toBeTruthy()
  expect(screen.getByText('关闭工具')).toBeTruthy()
  expect(screen.queryByText('项目任务')).toBeNull()
  expect(screen.queryByText('run-project')).toBeNull()
  fireEvent.click(screen.getByText('停止作业'))
  expect(cancelJob).not.toHaveBeenCalled()
  const { getDefaultStore } = await import('jotai')
  const { confirmRequestAtom } = await import('../ui/Modal')
  const request = getDefaultStore().get(confirmRequestAtom)
  expect(request?.options.content).toBe('run-general')
  getDefaultStore().set(confirmRequestAtom, null)
  request!.resolve(true)
  await vi.waitFor(() => expect(cancelJob).toHaveBeenCalledWith(null, 'general', 'job-general'))
})

it('keeps the entry mounted and closes the previous drawer across mode switches', () => {
  vi.stubGlobal('nioma', { agent: { jobs: vi.fn(async () => []) } })
  const project = <TaskCenter name="测试" projectId="p1" sessions={[]} />
  const { rerender } = render(project)
  const entry = screen.getByRole('button', { name: '任务中心' })
  fireEvent.click(entry)
  rerender(<TaskCenter name="Chat" projectId={null} sessions={[]} />)
  expect(screen.getByRole('button', { name: '任务中心' })).toBe(entry)
  expect(screen.queryByRole('dialog')).toBeNull()
  rerender(project)
  expect(screen.getByRole('button', { name: '任务中心' })).toBe(entry)
  expect(screen.queryByRole('dialog')).toBeNull()
})
