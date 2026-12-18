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
