// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import { settingsFormDirtyAtom, settingsSectionAtom } from '../atoms/app-view-atoms'
import { startupUpdateAtom } from '../atoms/update-atoms'
import { mcpSnapshotAtom } from '../atoms/mcp-atoms'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../ui'
import { confirmRequestAtom } from '../ui/Modal'
import { SettingsView, buildSectionGroups } from './SettingsView'

function installBridge(overrides: Record<string, unknown> = {}) {
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      channels: { list: vi.fn(async () => []) },
      diagnostics: { get: vi.fn(async () => ({ environment: {} })), copy: vi.fn(async () => true), export: vi.fn(async () => ({ saved: true })) },
      memory: { list: vi.fn(async () => []), onChanged: vi.fn(() => () => {}) },
      mcp: { list: vi.fn(async () => ({ servers: [], errors: [] })) },
      // 「关于」分区挂载时就会订阅下载进度；缺这一条会在测试收尾后抛未处理错误。
      update: { onPush: vi.fn(() => () => {}) },
      ui: {
        get: vi.fn(async () => ({ theme: 'dark' })),
        set: vi.fn(async () => ({ theme: 'dark' })),
        onChanged: vi.fn(() => () => {}),
      },
      ...overrides,
    },
  })
}

function renderSettings(onBack: () => void = () => {}) {
  render(
    <>
      <SettingsView onBack={onBack} />
      <ConfirmHost />
      <NotificationHost />
    </>,
  )
}

/** 打开「添加渠道」子页并改一个字段，让表单进入未保存状态。 */
async function openDirtyChannelForm(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: '添加渠道' }))
  const name = await screen.findByLabelText('显示名称')
  fireEvent.change(name, { target: { value: '草稿渠道' } })
  await waitFor(() => expect(getDefaultStore().get(settingsFormDirtyAtom)).toBe(true))
}

beforeEach(() => {
  const store = getDefaultStore()
  store.set(settingsSectionAtom, 'channels')
  store.set(settingsFormDirtyAtom, false)
  store.set(mcpSnapshotAtom, { servers: [], errors: [], loaded: false })
  store.set(confirmRequestAtom, null)
  destroyNotifications()
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
})

describe('buildSectionGroups', () => {
  it('hides the dev-only UI kit section in production builds', () => {
    const prod = buildSectionGroups(false)
    expect(prod.flatMap((group) => group.items).some((item) => item.id === 'ui')).toBe(false)
    // 其余分区一个不少。
    expect(prod.flatMap((group) => group.items).map((item) => item.id)).toEqual([
      'appearance',
      'shortcuts',
      'sound',
      'channels',
      'git',
      'terminal',
      'mcp',
      'worker',
      'remote',
      'memory',
      'skills',
      'experts',
      'analysis',
      'schedule',
      'plugins',
      'execution',
      'usage',
      'disk',
      'environment',
      'logs',
      'diagnostics',
      'data-security',
      'about',
    ])
    const dev = buildSectionGroups(true)
    expect(dev.flatMap(group => group.items).at(-1)?.id).toBe('about')
    expect(dev.flatMap((group) => group.items).some((item) => item.id === 'ui')).toBe(true)
  })
})

it('validates both terminal limits before saving a custom pair', async () => {
  const set = vi.fn(async () => ({ theme: 'dark' }))
  installBridge({ ui: { get: async () => ({ theme: 'dark' }), set } })
  getDefaultStore().set(settingsSectionAtom, 'terminal')
  renderSettings()
  const project = screen.getByLabelText('单个项目上限') as HTMLInputElement
  const save = screen.getByRole('button', { name: '保存上限' }) as HTMLButtonElement
  await waitFor(() => expect(project.disabled).toBe(false))
  fireEvent.change(project, { target: { value: '30' } })
  expect(save.disabled).toBe(true)
  expect(screen.getByRole('alert').textContent).toContain('整个窗口上限不能小于单个项目上限')
  fireEvent.change(screen.getByLabelText('整个窗口上限'), { target: { value: '40' } })
  fireEvent.click(save)
  expect(set).toHaveBeenCalledWith({ terminalTabLimits: { perProject: 30, perWindow: 40 } })
  await waitFor(() => expect(getDefaultStore().get(settingsFormDirtyAtom)).toBe(false))
})

describe('settings loading states', () => {
  it('channels: loading text instead of a flashing empty state', async () => {
    let resolveList!: (value: []) => void
    const pending = new Promise<[]>((resolve) => {
      resolveList = resolve
    })
    installBridge({ channels: { list: vi.fn(() => pending) } })
    renderSettings()

    expect(await screen.findByText('正在读取渠道…')).toBeTruthy()
    expect(screen.queryByText('还没有配置渠道。')).toBeNull()

    resolveList([])
    expect(await screen.findByText('还没有配置渠道。')).toBeTruthy()
    expect(screen.queryByText('正在读取渠道…')).toBeNull()
  })

  it('memory: loading text until the first read finishes', async () => {
    let resolveList!: (value: []) => void
    const pending = new Promise<[]>((resolve) => {
      resolveList = resolve
    })
    installBridge({
      memory: { list: vi.fn(() => pending), onChanged: vi.fn(() => () => {}) },
    })
    getDefaultStore().set(settingsSectionAtom, 'memory')
    renderSettings()

    expect(await screen.findByText('正在读取记忆…')).toBeTruthy()
    expect(screen.queryByText('还没有记忆条目。')).toBeNull()

    resolveList([])
    expect(await screen.findByText('还没有记忆条目。')).toBeTruthy()
  })

  it('mcp: uses the shared snapshot loaded flag', async () => {
    let resolveList!: (value: { servers: []; errors: [] }) => void
    const pending = new Promise<{ servers: []; errors: [] }>((resolve) => {
      resolveList = resolve
    })
    installBridge({ mcp: { list: vi.fn(() => pending) } })
    getDefaultStore().set(settingsSectionAtom, 'mcp')
    renderSettings()

    expect(await screen.findByText('正在读取 MCP 服务器…')).toBeTruthy()
    expect(screen.queryByText('还没有配置 MCP 服务器。')).toBeNull()

    resolveList({ servers: [], errors: [] })
    expect(await screen.findByText('还没有配置 MCP 服务器。')).toBeTruthy()
  })

  it('about nav shows the update badge dot only when a new version is unseen', async () => {
    installBridge()
    const store = getDefaultStore()
    store.set(startupUpdateAtom, {
      status: 'available',
      currentVersion: '1.0.0',
      latestVersion: '1.1.0',
      releasesUrl: 'https://example.com',
    })
    store.set(settingsSectionAtom, 'channels')
    renderSettings()

    expect(await screen.findByText('关于').then(() => document.querySelector('.update-badge-dot'))).toBeTruthy()

    // 进过一次「关于」后红点熄灭，回别的分区也不再亮。
    store.set(settingsSectionAtom, 'about')
    await waitFor(() => expect(document.querySelector('.update-badge-dot')).toBeNull())
  })
})

it('mcp: adds servers from pasted JSON and shows them in the list', async () => {
  const snapshot = {
    servers: [
      {
        name: 'memory',
        transport: 'stdio' as const,
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        enabled: true,
        timeout: 60,
      },
    ],
    errors: [],
  }
  const importJson = vi.fn(async () => snapshot)
  installBridge({
    mcp: { list: vi.fn(async () => ({ servers: [], errors: [] })), importJson },
  })
  getDefaultStore().set(settingsSectionAtom, 'mcp')
  renderSettings()
  await screen.findByText('还没有配置 MCP 服务器。')

  fireEvent.click(screen.getByRole('button', { name: '从 JSON 添加' }))
  const input = await screen.findByLabelText('MCP 服务器 JSON')
  fireEvent.change(input, {
    target: {
      value: '{"mcpServers":{"memory":{"command":"npx","args":["-y","@modelcontextprotocol/server-memory"]}}}',
    },
  })
  await screen.findByText('将添加 1 个服务器：')
  fireEvent.click(screen.getByRole('button', { name: '添加 1 个服务器' }))

  await waitFor(() => expect(importJson).toHaveBeenCalledOnce())
  expect(await screen.findByText('memory')).toBeTruthy()
  expect(screen.queryByLabelText('MCP 服务器 JSON')).toBeNull()
})

describe('unsaved form guard', () => {
  it('confirms before switching section; cancel keeps the draft, confirm discards it', async () => {
    installBridge()
    renderSettings()
    await screen.findByText('还没有配置渠道。')
    await openDirtyChannelForm()

    fireEvent.click(screen.getByRole('button', { name: '长期记忆' }))
    expect(await screen.findByText('放弃未保存的修改？')).toBeTruthy()
    // 取消：留在表单，草稿还在。
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    await waitFor(() => expect(screen.queryByText('放弃未保存的修改？')).toBeNull())
    expect((screen.getByLabelText('显示名称') as HTMLInputElement).value).toBe('草稿渠道')
    expect(getDefaultStore().get(settingsSectionAtom)).toBe('channels')

    // 确认放弃：真的切走，dirty 标记清零。
    fireEvent.click(screen.getByRole('button', { name: '长期记忆' }))
    await screen.findByText('放弃未保存的修改？')
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(await screen.findByRole('heading', { name: '长期记忆' })).toBeTruthy()
    expect(getDefaultStore().get(settingsFormDirtyAtom)).toBe(false)
  })

  it('lets an untouched form navigate away without a confirmation', async () => {
    installBridge()
    renderSettings()
    await screen.findByText('还没有配置渠道。')
    fireEvent.click(screen.getByRole('button', { name: '添加渠道' }))
    await screen.findByLabelText('显示名称')

    fireEvent.click(screen.getByRole('button', { name: '长期记忆' }))
    expect(await screen.findByRole('heading', { name: '长期记忆' })).toBeTruthy()
    expect(screen.queryByText('放弃未保存的修改？')).toBeNull()
  })

  it('guards the back-to-chat button with the same confirmation', async () => {
    const onBack = vi.fn()
    installBridge()
    renderSettings(onBack)
    await screen.findByText('还没有配置渠道。')
    await openDirtyChannelForm()

    fireEvent.click(screen.getByRole('button', { name: '← 返回对话 (Esc)' }))
    await screen.findByText('放弃未保存的修改？')
    expect(onBack).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    await waitFor(() => expect(onBack).toHaveBeenCalledTimes(1))
  })

  it('confirms when the sub-page back link would discard a draft', async () => {
    installBridge()
    renderSettings()
    await screen.findByText('还没有配置渠道。')
    await openDirtyChannelForm()

    fireEvent.click(screen.getByRole('button', { name: '← 模型渠道' }))
    await screen.findByText('放弃未保存的修改？')
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    await waitFor(() => expect(screen.queryByText('放弃未保存的修改？')).toBeNull())
    expect((screen.getByLabelText('显示名称') as HTMLInputElement).value).toBe('草稿渠道')
  })

  it('guards the MCP server form the same way', async () => {
    installBridge()
    getDefaultStore().set(settingsSectionAtom, 'mcp')
    renderSettings()
    await screen.findByText('还没有配置 MCP 服务器。')

    fireEvent.click(screen.getByRole('button', { name: '添加服务器' }))
    const name = await screen.findByLabelText('名称')
    fireEvent.change(name, { target: { value: 'draft-server' } })
    await waitFor(() => expect(getDefaultStore().get(settingsFormDirtyAtom)).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '模型渠道' }))
    expect(await screen.findByText('放弃未保存的修改？')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    expect(await screen.findByRole('heading', { name: '模型渠道' })).toBeTruthy()
  })
})

it('filters logs and exports only the selected type', async () => {
  const exportLogs = vi.fn(async () => true)
  const openLogs = vi.fn(async () => {})
  const logs = vi.fn(async () => ({ skipped: 0, truncated: false, entries: [
    { ts: 1234, source: 'bash', code: 'TIMEOUT', description: '命令超时' },
    { ts: 1233, source: 'bash', code: 'MAVEN_NOT_FOUND', description: '未找到 Maven' },
  ] }))
  installBridge({ diagnostics: { logs, exportLogs, openLogs } })
  getDefaultStore().set(settingsSectionAtom, 'logs')
  renderSettings()
  await screen.findByText('命令超时')
  fireEvent.click(screen.getByRole('combobox', { name: '错误类型' }))
  fireEvent.click(await screen.findByRole('option', { name: /未找到 Maven/ }))
  expect(screen.queryByText('命令超时')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '导出脱敏诊断包' }))
  await screen.findByText('已导出脱敏诊断包')
  expect(exportLogs).toHaveBeenCalledWith('MAVEN_NOT_FOUND')
  fireEvent.click(screen.getByRole('button', { name: '打开日志目录' }))
  await waitFor(() => expect(openLogs).toHaveBeenCalledOnce())
})

it('filters disk files by type and requires confirmation before cleanup', async () => {
  const trash = vi.fn(async () => 1)
  const open = vi.fn(async () => true)
  const reveal = vi.fn(async () => true)
  installBridge({ disk: { open, reveal, trash, scan: async () => ({
    skipped: 0,
    groups: [{ projectId: 'p', project: '项目', sessionId: 's', title: '设计', files: [
      { fileId: 'token', path: 'generated/logo.png', source: '生成文件', bytes: 1024, modified: 1, trashId: 'token' },
      { fileId: 'log', path: 'events.jsonl', source: '会话数据', bytes: 2048, modified: 1 },
    ] }],
  }) } })
  getDefaultStore().set(settingsSectionAtom, 'disk')
  renderSettings()
  expect(await screen.findByText('3.0 KB')).toBeTruthy()
  expect(screen.getByText('events.jsonl')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /图片/ }))
  expect(screen.queryByText('events.jsonl')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '在资源管理器中显示' }))
  fireEvent.click(screen.getByRole('button', { name: '用默认应用打开' }))
  expect(reveal).toHaveBeenCalledWith('token')
  expect(open).toHaveBeenCalledWith('token')
  expect(await screen.findByText('已请求默认应用打开文件')).toBeTruthy()
  open.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('button', { name: '用默认应用打开' }))
  expect(open).toHaveBeenCalledTimes(2)
  expect(await screen.findByText('无法打开文件')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '移到废纸篓' }))
  expect(await screen.findByText('移到废纸篓？')).toBeTruthy()
  expect(trash).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(trash).not.toHaveBeenCalled()
})

it('lists each eligible cache file and its size before moving the batch', async () => {
  const trash = vi.fn(async () => ({ moved: 2, bytes: 60, undoId: 'batch' }))
  const undo = vi.fn(async () => 2)
  installBridge({ disk: { trash, undo, scan: async () => ({
    skipped: 0,
    groups: [{ projectId: 'shared', project: '共享数据', sessionId: '', title: '', files: [
      { fileId: 'a', path: 'spill/run/a.txt', source: '工具缓存', bytes: 40, modified: 1, trashId: 'a' },
      { fileId: 'b', path: 'spill/run/b.txt', source: '工具缓存', bytes: 20, modified: 2, trashId: 'b' },
      { fileId: 'c', path: 'spill/run/c.txt', source: '工具缓存', bytes: 10, modified: Date.now() },
    ] }],
  }) } })
  getDefaultStore().set(settingsSectionAtom, 'disk')
  renderSettings()
  fireEvent.click(await screen.findByRole('button', { name: /清理旧缓存/ }))
  const list = await screen.findByRole('list', { name: '待清理文件' })
  expect(list.textContent).toMatch(/a.txt.*40 B.*b.txt.*20 B/)
  expect(list.textContent).not.toContain('c.txt')
  expect(screen.getByText(/共 60 B/)).toBeTruthy()
  expect(trash).not.toHaveBeenCalled()
  fireEvent.click(list.closest('[role="dialog"]')!.querySelector('button.ui-button-danger')!)
  await waitFor(() => expect(trash).toHaveBeenCalledWith(['a', 'b']))
  expect(await screen.findByText('已移到废纸篓 · 2 个文件 · 60 B')).toBeTruthy()
  fireEvent.click(await screen.findByRole('button', { name: '撤回' }))
  expect(undo).toHaveBeenCalledWith('batch')
  expect(await screen.findByText('已撤回，2 个文件已恢复到原位置')).toBeTruthy()
})
