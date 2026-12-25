// @vitest-environment jsdom
import { getDefaultStore } from 'jotai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ListeningService, ServicesSnapshot, SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from '../atoms/session-atoms'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../ui'
import { sessionQuoteDraftsAtom } from '../atoms/quote-drafts'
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
    clipboard: { write: vi.fn(async () => undefined) },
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
  it('quotes daemon metadata in Chat without arguments or browser actions', async () => {
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    store.set(activeSessionIdAtom, 'chat-test')
    setup([{ ...terminalService, kind: 'Kotlin Daemon', entry: '2.3.20',
      parent: 'Gradle Daemon 9.5.0 (PID 12)', commandLine: 'java --secret' }])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    expect(screen.queryByLabelText(/浏览器中打开/)).toBeNull()
    fireEvent.click(await screen.findByText('引用到对话'))
    const draft = store.get(sessionQuoteDraftsAtom)[0]
    expect(draft?.source).toBe('service')
    expect(draft?.text).toContain('Gradle Daemon 9.5.0')
    expect(draft?.text).not.toContain('secret')
  })

  it('opens the selected port in the current Chat browser', async () => {
    const store = getDefaultStore()
    store.set(modeAtom, 'chat')
    store.set(activeSessionIdAtom, 'chat-test')
    setup([sessionService])
    const navigate = vi.fn(async () => undefined)
    Object.assign(window.nioma, { page: { navigate } })
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    fireEvent.click(await screen.findByLabelText('在内置浏览器中打开 localhost:3000'))
    expect(navigate).toHaveBeenCalledWith('chat-test', 'http://localhost:3000')
  })

  it('lists services with kind, ports and whether Agent or the terminal started them', async () => {
    setup([sessionService, terminalService])
    const trigger = await screen.findByLabelText('正在运行的服务 · 2 个')
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: '正在运行的服务' })
    expect(dialog.textContent).toContain('Vite')
    expect(dialog.textContent).toContain('localhost:3000')
    expect(dialog.textContent).toContain('Agent · 会话「调试」')
    expect(dialog.textContent).toContain('Spring Boot')
    expect(dialog.textContent).toContain('localhost:8080')
    expect(dialog.textContent).toContain('终端 · 项目 A')
    expect(screen.getByLabelText('停止端口 3000 的服务')).toBeTruthy()
    expect(screen.getByLabelText('停止端口 8080 的服务')).toBeTruthy()
  })

  it('shows external services in their own tab without a stop button', async () => {
    const externalService: ListeningService = {
      ...sessionService,
      id: '50:8080',
      ports: [8080],
      pid: 50,
      kind: 'Node',
      commandLine: 'node server.js',
      owner: { kind: 'external', app: 'Ghostty' },
    }
    setup([sessionService, externalService])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 2 个'))

    const dialog = await screen.findByRole('dialog', { name: '正在运行的服务' })
    // 内部 tab：只看得到会话/终端服务。
    expect(dialog.textContent).toContain('Vite')
    expect(dialog.textContent).toContain('Agent · 会话「调试」')
    expect(dialog.textContent).not.toContain('Ghostty')
    // 外部 tab：来源应用标注，无停止按钮。
    fireEvent.click(within(dialog).getByRole('tab', { name: /外部/ }))
    expect(dialog.textContent).toContain('Ghostty · node')
    expect(screen.queryByLabelText('停止端口 8080 的服务')).toBeNull()
  })

  it('opens and copies individual ports and rescans on request', async () => {
    const open = vi.fn()
    vi.stubGlobal('open', open)
    const { list } = setup([{ ...sessionService, ports: [3000, 3001] }])
    fireEvent.click(await screen.findByLabelText('正在运行的服务 · 1 个'))
    fireEvent.click(await screen.findByText('localhost:3001'))
    expect(open).toHaveBeenCalledWith('http://localhost:3001', '_blank', 'noopener,noreferrer')
    const globe = screen.getByLabelText('在系统浏览器中打开 localhost:3000')
    fireEvent.focus(globe)
    expect(await screen.findByText('在系统浏览器中打开')).toBeTruthy()
    fireEvent.click(globe)
    expect(open).toHaveBeenLastCalledWith('http://localhost:3000', '_blank', 'noopener,noreferrer')
    fireEvent.click(screen.getByLabelText('复制 localhost:3000'))
    expect(window.nioma.clipboard.write).toHaveBeenCalledWith('http://localhost:3000')
    fireEvent.click(screen.getByLabelText('重新扫描服务'))
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(1))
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
