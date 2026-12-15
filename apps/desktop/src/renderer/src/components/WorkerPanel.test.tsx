// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { DEFAULT_WORKER_CONFIG, type WorkerConfigSnapshot, type WorkerTask } from '@nioma/protocol'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../ui'
import { WorkerPanel } from './WorkerPanel'

const snapshot: WorkerConfigSnapshot = {
  config: {
    ...DEFAULT_WORKER_CONFIG,
    enabled: true,
    allowedProjectIds: ['p1'],
  },
  running: true,
  address: 'http://127.0.0.1:17890/mcp',
  clients: [
    {
      id: 'wc-1',
      kind: 'codex',
      name: 'Codex',
      createdAt: Date.parse('2026-12-15T10:00:00Z'),
      lastUsedAt: Date.parse('2026-12-15T10:05:00Z'),
    },
  ],
  queue: { running: 1, queued: 0, maxConcurrent: 3 },
}

const task: WorkerTask = {
  id: 'wt-1',
  projectId: 'p1',
  input: { projectId: 'p1', title: '实现登录页面', description: '按设计稿实现', mode: 'write' },
  status: 'completed',
  attempt: 1,
  createdAt: Date.parse('2026-12-15T09:00:00Z'),
  finishedAt: Date.parse('2026-12-15T09:03:00Z'),
  sessionId: 's-1',
  messages: [],
  result: {
    summary: '登录页面开发完成',
    changedFiles: ['src/Login.tsx'],
    verification: [{ name: 'test', status: 'passed' }],
    durationSeconds: 186,
  },
}

function installBridge() {
  const saveConfig = vi.fn(async (config: unknown) => ({
    ...snapshot,
    config: { ...snapshot.config, ...(config as object) },
  }))
  const createClient = vi.fn(async () => ({
    client: { id: 'wc-2', kind: 'codex', name: 'Codex 2', createdAt: 1 },
    token: 'tok-secret-123',
  }))
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      worker: {
        status: vi.fn(async () => snapshot),
        saveConfig,
        createClient,
        revokeClient: vi.fn(async () => true),
        regenerateToken: vi.fn(async () => null),
        listTasks: vi.fn(async () => [task]),
        getTask: vi.fn(async () => task),
        cancelTask: vi.fn(async () => task),
        retryTask: vi.fn(async () => task),
        onChanged: vi.fn(() => () => {}),
      },
      channels: {
        list: vi.fn(async () => [{ id: 'ch1', label: 'DeepSeek', models: ['m1'] }]),
      },
      clipboard: { write: vi.fn(async () => undefined) },
    },
  })
  return { saveConfig, createClient }
}

afterEach(() => {
  cleanup()
  destroyNotifications()
  delete (window as { nioma?: unknown }).nioma
})

describe('WorkerPanel', () => {
  it('shows status, clients and tasks, and saves the enable toggle', async () => {
    const { saveConfig } = installBridge()
    render(
      <>
        <WorkerPanel />
        <ConfirmHost />
        <NotificationHost />
      </>,
    )
    expect(await screen.findByText('http://127.0.0.1:17890/mcp')).toBeTruthy()
    expect((await screen.findAllByText('Codex')).length).toBeGreaterThan(0)
    expect(await screen.findByText('实现登录页面')).toBeTruthy()

    const toggle = await screen.findByRole('switch', { name: '已启用' })
    fireEvent.click(toggle)
    await waitFor(() => expect(saveConfig).toHaveBeenCalled())
    expect(saveConfig.mock.calls[0]?.[0]).toMatchObject({ enabled: false })
  })

  it('creates a client and reveals the token only in the modal', async () => {
    const { createClient } = installBridge()
    render(
      <>
        <WorkerPanel />
        <ConfirmHost />
        <NotificationHost />
      </>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '生成 Token' }))
    const generate = await screen.findByRole('button', { name: '生成' })
    fireEvent.click(generate)
    await waitFor(() => expect(createClient).toHaveBeenCalledWith('codex', undefined))
    expect(await screen.findByText('tok-secret-123')).toBeTruthy()
    expect(screen.getByText(/Token 只显示这一次/)).toBeTruthy()
    // 点击 mask 不关闭 Token 弹层，避免误点丢失一次性 Token。
    const backdrop = document.querySelector('.ui-modal-backdrop')
    expect(backdrop).toBeTruthy()
    fireEvent.mouseDown(backdrop!)
    expect(screen.getByText('tok-secret-123')).toBeTruthy()
  })

  it('answers the revoke confirm dialog and calls revokeClient', async () => {
    installBridge()
    render(
      <>
        <WorkerPanel />
        <ConfirmHost />
        <NotificationHost />
      </>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '撤销授权' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '撤销授权' }))
    const second = await screen.findByRole('dialog')
    fireEvent.click(within(second).getByRole('button', { name: '撤销授权' }))
    await waitFor(() =>
      expect((window.nioma.worker.revokeClient as unknown as { mock: { calls: unknown[][] } }).mock.calls.length).toBe(1),
    )
  })
})
