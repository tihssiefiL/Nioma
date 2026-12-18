// @vitest-environment jsdom
import { getDefaultStore } from 'jotai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ListeningService, ServicesSnapshot, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../ui'
import { ServiceMenu } from './ServiceMenu'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  destroyNotifications()
  const store = getDefaultStore()
  store.set(activeSessionIdAtom, null)
  store.set(activeProjectIdAtom, null)
  store.set(modeAtom, 'agent')
  store.set(sessionsAtom, [])
})

const sessionService: ListeningService = {
  id: '10:3000',
  ports: [3000],
  address: '127.0.0.1',
  command: 'node',
  kind: 'Vite',
  commandLine: 'node /proj/node_modules/vite/bin/vite.js',
  pid: 10,
  firstSeenAt: 1,
  owner: { kind: 'session', sessionId: 's1', title: '调试', label: 'npm run dev' },
}

const terminalService: ListeningService = {
  id: '42:8080',
  ports: [8080],
  address: '127.0.0.1',
  command: 'java',
  kind: 'Spring Boot',
  commandLine: 'java -jar /proj/build/app.jar',
  pid: 42,
  firstSeenAt: 1,
  owner: { kind: 'terminal', terminalId: 't1', name: '终端 · zsh', projectId: 'p1', projectName: '项目 A' },
}

function setup(services: ListeningService[]) {
  const list = vi.fn(async (): Promise<ServicesSnapshot> => ({
    services,
    partial: false,
    scannedAt: 1_700_000_000_000,
  }))
  const stop = vi.fn(async (input: { pid: number }) => ({ pid: input.pid, stopped: true }))
  vi.stubGlobal('nioma', {
    services: { list, stop },
    terminal: { write: async () => ({ accepted: true }) },
  })
  render(
    <>
      <ServiceMenu />
      <ConfirmHost />
      <NotificationHost />
    </>,
  )
  return { list, stop }
}

describe('ServiceMenu', () => {
  it('lists services with kind, ports and whether Agent or the terminal started them', async () => {
    setup([sessionService, terminalService])
    const trigger = await screen.findByLabelText('正在运行的服务 · 2 个')
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: '正在运行的服务' })
    expect(dialog.textContent).toContain('Vite')
    expect(dialog.textContent).toContain('端口 3000')
    expect(dialog.textContent).toContain('Agent · 会话「调试」')
    expect(dialog.textContent).toContain('Spring Boot')
    expect(dialog.textContent).toContain('端口 8080')
    expect(dialog.textContent).toContain('终端 · 项目 A')
    expect(screen.getByLabelText('停止端口 3000 的服务')).toBeTruthy()
    expect(screen.getByLabelText('停止端口 8080 的服务')).toBeTruthy()
  })

  it('switches mode, project and session together when opening a service from another project', async () => {
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    store.set(activeProjectIdAtom, 'p0')
    store.set(activeSessionIdAtom, 'other')
    store.set(sessionsAtom, [
      {
        id: 's1',
        projectId: 'p1',
        mode: 'agent',
        title: '调试',
        channelId: 'c',
        modelId: 'm',
        status: 'idle',
        createdAt: 1,
        updatedAt: 1,
      } as SessionInfo,
    ])
    setup([sessionService])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    fireEvent.click(await screen.findByLabelText(/打开 端口 3000/))
    await waitFor(() => expect(store.get(activeSessionIdAtom)).toBe('s1'))
    expect(store.get(modeAtom)).toBe('agent')
    expect(store.get(activeProjectIdAtom)).toBe('p1')
  })

  it('stops a service only after confirmation and then refreshes the list', async () => {
    const { list, stop } = setup([sessionService])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    fireEvent.click(await screen.findByLabelText('停止端口 3000 的服务'))

    const dialog = (await screen.findByText('停止服务')).closest('[role="dialog"]') as HTMLElement
    fireEvent.click(within(dialog).getByRole('button', { name: '停止' }))

    await waitFor(() => expect(stop).toHaveBeenCalledWith({ pid: 10 }))
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1))
  })

  it('does not call stop when the confirmation is cancelled', async () => {
    const { stop } = setup([sessionService])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    fireEvent.click(await screen.findByLabelText('停止端口 3000 的服务'))

    const dialog = (await screen.findByText('停止服务')).closest('[role="dialog"]') as HTMLElement
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByText('停止服务')).toBeNull())
    expect(stop).not.toHaveBeenCalled()
  })
})
