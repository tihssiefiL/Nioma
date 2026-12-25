// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createStore, Provider } from 'jotai'
import { appViewAtom } from '../atoms/app-view-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { NotificationHost, destroyNotifications } from '../ui'
import { SchedulePanel } from './SchedulePanel'

afterEach(() => {
  cleanup()
  destroyNotifications()
  vi.unstubAllGlobals()
})

function setup(missing = false) {
  const store = createStore()
  store.set(appViewAtom, 'settings')
  store.set(modeAtom, 'chat')
  vi.stubGlobal('nioma', {
    schedule: {
      list: async () => [{ id: 'task', title: '热点新闻', projectId: 'p', kind: 'daily', enabled: true,
        timeOfDay: '09:20', nextRunAt: 2000, history: [
          { status: 'skipped', startedAt: 1200, note: '错过触发' },
          { status: 'done', startedAt: 1000, sessionId: 's' },
        ] }],
      onChanged: () => () => {},
      runNow: async () => ({ status: 'started', sessionId: 's' }),
    },
    session: { list: async () => missing ? [] : [{ id: 's', projectId: 'p', mode: 'agent' }] },
  })
  render(<><Provider store={store}><SchedulePanel /></Provider><NotificationHost /></>)
  return store
}

it.each(['执行记录 2', '立即运行'])('opens the scheduled session from %s', async label => {
  const store = setup()
  const trigger = await screen.findByRole('button', { name: label })
  fireEvent.click(trigger)
  if (label === '执行记录 2') {
    const drawer = await screen.findByRole('dialog', { name: '执行记录' })
    expect(within(drawer).getByText('错过触发')).toBeTruthy()
    expect(within(drawer).getAllByRole('button', { name: '查看会话' })).toHaveLength(1)
  }
  fireEvent.click(await screen.findByText('查看会话'))
  await waitFor(() => expect(store.get(appViewAtom)).toBe('chat'))
  expect(store.get(modeAtom)).toBe('agent')
  expect(store.get(activeProjectIdAtom)).toBe('p')
  expect(store.get(activeSessionIdAtom)).toBe('s')
  expect(store.get(sessionsAtom)[0]?.id).toBe('s')
})

it('keeps the drawer open if the session was removed', async () => {
  const store = setup(true)
  fireEvent.click(await screen.findByText('执行记录 2'))
  fireEvent.click(await screen.findByText('查看会话'))
  expect(await screen.findByText('无法打开会话')).toBeTruthy()
  expect(store.get(appViewAtom)).toBe('settings')
  expect(screen.getByRole('dialog', { name: '执行记录' })).toBeTruthy()
})

it('creates a daily Chat report without a project and selects an existing general session', async () => {
  const create = vi.fn()
  vi.stubGlobal('nioma', {
    schedule: { list: async () => [], create, onChanged: () => () => {}, pickDirectory: async () => '/reports' },
    session: { list: async () => [
      { id: 'chat', mode: 'agent', scope: 'general', title: '新闻会话', projectId: '' },
      { id: 'project', mode: 'agent', title: '项目会话', projectId: 'p' },
    ] },
  })
  render(<Provider store={createStore()}><SchedulePanel /></Provider>)
  fireEvent.click(await screen.findByText('新建任务'))
  fireEvent.click(await screen.findByRole('radio', { name: '新闻' }))
  fireEvent.change(await screen.findByPlaceholderText('例如：每天跑一遍测试'), { target: { value: '新闻' } })
  expect(screen.queryByText('项目')).toBeNull()
  fireEvent.change(screen.getByPlaceholderText(/搜索过去/), { target: { value: '搜索新闻' } })
  fireEvent.click(screen.getByLabelText('目标会话'))
  expect(screen.queryByText('项目会话')).toBeNull()
  fireEvent.click(await screen.findByText('新闻会话'))
  fireEvent.click(screen.getByLabelText('保存位置'))
  fireEvent.click(await screen.findByText('会话和指定目录'))
  fireEvent.click(screen.getByText('选择目录'))
  await screen.findByText('/reports')
  fireEvent.click(screen.getByText('按间隔'))
  fireEvent.click(await screen.findByText('每天定时'))
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
    icon: 'news', mode: 'chat', projectId: '', sessionId: 'chat', output: 'directory', directory: '/reports',
    filename: '日报-{date}.md', kind: 'daily', timeOfDay: '09:00',
  })))
})
