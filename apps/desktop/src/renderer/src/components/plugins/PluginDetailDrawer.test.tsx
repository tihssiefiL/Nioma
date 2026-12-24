// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type {
  PluginCloneInput,
  PluginCloneResult,
  PluginConfigInput,
  PluginConfigState,
  PluginDetail,
  PluginExportResult,
  PluginInfo,
  PluginManifest,
  PluginSnapshot,
  ProjectInfo,
  SessionInfo,
} from '@nioma/protocol'
import { appViewAtom } from '../../atoms/app-view-atoms'
import { activeSessionIdAtom } from '../../atoms/session-atoms'
import { activeProjectIdAtom } from '../../atoms/project-atoms'
import { draftsAtom } from '../../atoms/ui-atoms'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../../ui'
import { confirmRequestAtom } from '../../ui/Modal'
import { PluginDetailDrawer } from './PluginDetailDrawer'

const PLUGIN_ID = 'com.nioma.code-review'

const project: ProjectInfo = {
  id: 'p1',
  name: '项目一',
  root: '/tmp/p1',
  createdAt: 1,
  updatedAt: 1,
}

function snapshot(plugins: PluginInfo[]): PluginSnapshot {
  return { plugins, errors: [] }
}

const baseManifest: PluginManifest = {
  schemaVersion: 1,
  id: PLUGIN_ID,
  name: '代码审查',
  version: '1.0.0',
  description: '自动审查代码改动',
  author: { name: 'Nioma' },
  license: 'MIT',
  category: '开发',
  keywords: ['review', '代码'],
  permissions: { workspace: ['read', 'write'], network: ['api.example.com'] },
  configuration: {
    properties: {
      days: { type: 'number', title: '回溯天数', required: true, default: 7 },
      token: { type: 'secret', title: 'API Token', required: true },
    },
  },
}

function makeInfo(over: Partial<PluginInfo> = {}): PluginInfo {
  return {
    manifest: baseManifest,
    source: 'local',
    status: 'enabled',
    enabled: true,
    activeVersion: '1.0.0',
    installedVersions: ['1.0.0'],
    installedAt: 1,
    updatedAt: 2,
    missingConfig: [],
    capabilities: {
      skills: [
        {
          name: 'review-skill',
          namespaced: `${PLUGIN_ID}/review-skill`,
          description: '审查技能说明',
        },
      ],
      commands: [
        {
          name: 'review',
          title: '审查当前改动',
          description: '审查 git diff',
          entry: 'commands/review.md',
        },
      ],
      mcpServers: [
        {
          name: 'review-mcp',
          transport: 'stdio',
          summary: 'npx review-mcp',
          description: '审查服务',
        },
      ],
    },
    projectOverrides: {},
    ...over,
  }
}

const readme = '# 使用说明\n\n这是一个插件说明。'

const baseConfig: PluginConfigState = {
  pluginId: PLUGIN_ID,
  values: { days: 7 },
  secretsSet: [],
  missing: ['token'],
}

interface BridgeOverrides {
  get: () => Promise<PluginDetail>
  getConfig?: () => Promise<PluginConfigState>
  list?: () => Promise<PluginSnapshot>
  enable?: () => Promise<PluginSnapshot>
  disable?: () => Promise<PluginSnapshot>
  exportPlugin?: () => Promise<PluginExportResult>
  uninstall?: () => Promise<PluginSnapshot>
  setProjectEnabled?: (
    projectId: string,
    pluginId: string,
    enabled: boolean | null,
  ) => Promise<PluginSnapshot>
  updateConfig?: (input: PluginConfigInput) => Promise<PluginConfigState>
  cloneToProject?: (input: PluginCloneInput) => Promise<PluginCloneResult>
}

function installBridge(overrides: BridgeOverrides) {
  const plugins = {
    get: vi.fn(overrides.get),
    getConfig: vi.fn(overrides.getConfig ?? (async () => baseConfig)),
    list: vi.fn(overrides.list ?? (async () => snapshot([]))),
    enable: vi.fn(overrides.enable ?? (async () => snapshot([]))),
    disable: vi.fn(overrides.disable ?? (async () => snapshot([]))),
    exportPlugin: vi.fn(overrides.exportPlugin ?? (async () => ({ saved: false }))),
    uninstall: vi.fn(overrides.uninstall ?? (async () => snapshot([]))),
    setProjectEnabled: vi.fn(
      overrides.setProjectEnabled ?? (async () => snapshot([])),
    ),
    updateConfig: vi.fn(
      overrides.updateConfig ??
        (async (input: PluginConfigInput) => ({ ...baseConfig, values: input.values ?? {} })),
    ),
    cloneToProject: vi.fn(
      overrides.cloneToProject ??
        (async () => ({
          id: 'local.code-review',
          path: '/tmp/p1/plugins/code-review',
          relativePath: 'plugins/code-review',
          projectId: 'p1',
        })),
    ),
  }
  const projectsList = vi.fn(async () => [project])
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { plugins, projects: { list: projectsList } },
  })
  return { plugins, projectsList }
}

function renderDrawer(onClose: () => void, pluginId: string | null = PLUGIN_ID) {
  return render(
    <>
      <PluginDetailDrawer pluginId={pluginId} onClose={onClose} />
      <ConfirmHost />
      <NotificationHost />
    </>,
  )
}

beforeEach(() => {
  getDefaultStore().set(confirmRequestAtom, null)
  destroyNotifications()
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
  destroyNotifications()
})

describe('PluginDetailDrawer', () => {
  it('shows README, capabilities, permissions and the generated config form', async () => {
    const info = makeInfo({ status: 'unconfigured', missingConfig: ['token'] })
    const { plugins } = installBridge({
      get: async () => ({ info, readme, readonly: false }),
    })
    renderDrawer(vi.fn())

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })
    expect(await within(dialog).findByRole('heading', { name: '使用说明' })).toBeTruthy()
    expect(within(dialog).getByText('这是一个插件说明。')).toBeTruthy()
    expect(within(dialog).getByText(PLUGIN_ID)).toBeTruthy()
    expect(within(dialog).getByText('需配置')).toBeTruthy()
    expect(within(dialog).getByText('缺 1 项配置')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: '能力' }))
    expect(within(dialog).getByText(`${PLUGIN_ID}/review-skill`)).toBeTruthy()
    expect(within(dialog).getByText('/review')).toBeTruthy()
    expect(within(dialog).getByText('npx review-mcp')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: '权限' }))
    expect(within(dialog).getByText('读取项目文件')).toBeTruthy()
    expect(within(dialog).getByText('写入项目文件')).toBeTruthy()
    expect(within(dialog).getByText(/api\.example\.com/)).toBeTruthy()

    // 头部「配置」按钮与页签都能进入配置表单。
    const configButtons = within(dialog).getAllByRole('button', { name: '配置' })
    fireEvent.click(configButtons[configButtons.length - 1] as HTMLElement)
    expect(await within(dialog).findByLabelText('回溯天数')).toBeTruthy()
    expect(within(dialog).getByLabelText('API Token')).toBeTruthy()
    expect(within(dialog).getByText(/还有必填配置未填写：API Token/)).toBeTruthy()
    expect(plugins.getConfig).toHaveBeenCalledWith(PLUGIN_ID)
  })

  it('toggles enablement, exports and manages per-project overrides', async () => {
    const enabledInfo = makeInfo()
    const disabledInfo = makeInfo({ status: 'disabled', enabled: false })
    let overrideResult = makeInfo({ projectOverrides: { p1: false }, enabled: true })
    const { plugins } = installBridge({
      get: async () => ({ info: enabledInfo, readme, readonly: false }),
      list: async () => snapshot([enabledInfo]),
      disable: async () => snapshot([disabledInfo]),
      exportPlugin: async () => ({ saved: true, path: '/tmp/out.nioma-plugin' }),
      setProjectEnabled: async (_projectId, _pluginId, enabled) => {
        if (enabled === null) {
          overrideResult = makeInfo()
          return snapshot([overrideResult])
        }
        overrideResult = makeInfo({ projectOverrides: { p1: enabled } })
        return snapshot([overrideResult])
      },
    })
    renderDrawer(vi.fn())

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })

    fireEvent.click(within(dialog).getByLabelText('启用插件 代码审查'))
    await waitFor(() => expect(plugins.disable).toHaveBeenCalledWith(PLUGIN_ID))
    expect(
      (within(dialog).getByLabelText('启用插件 代码审查') as HTMLInputElement).checked,
    ).toBe(false)

    fireEvent.click(within(dialog).getByRole('button', { name: '导出插件' }))
    await waitFor(() => expect(plugins.exportPlugin).toHaveBeenCalledWith(PLUGIN_ID))
    expect(await screen.findByText('已导出插件 代码审查')).toBeTruthy()
    expect(screen.getByText('保存到 /tmp/out.nioma-plugin')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: '生效范围' }))
    fireEvent.click(within(dialog).getByRole('radio', { name: '指定项目' }))
    const switchInput = await within(dialog).findByLabelText('在项目 项目一 中启用插件')
    expect((switchInput as HTMLInputElement).checked).toBe(false)
    fireEvent.click(switchInput)
    await waitFor(() =>
      expect(plugins.setProjectEnabled).toHaveBeenCalledWith('p1', PLUGIN_ID, true),
    )
    expect(await within(dialog).findByText('项目覆盖：启用')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: '跟随全局' }))
    await waitFor(() =>
      expect(plugins.setProjectEnabled).toHaveBeenCalledWith('p1', PLUGIN_ID, null),
    )
    expect(await within(dialog).findByText('跟随全局')).toBeTruthy()
  })

  it('uninstalls only after the danger confirmation is accepted', async () => {
    const info = makeInfo()
    const { plugins } = installBridge({
      get: async () => ({ info, readme, readonly: false }),
      uninstall: async () => snapshot([]),
    })
    const onClose = vi.fn()
    renderDrawer(onClose)

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })
    fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }))

    const confirmDialog = await screen.findByRole('dialog', {
      name: `卸载插件 代码审查`,
    })
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '取消' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: `卸载插件 代码审查` })).toBeNull(),
    )
    expect(plugins.uninstall).not.toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: '卸载' }))
    const again = await screen.findByRole('dialog', { name: `卸载插件 代码审查` })
    fireEvent.click(within(again).getByRole('button', { name: '卸载' }))
    await waitFor(() => expect(plugins.uninstall).toHaveBeenCalledWith(PLUGIN_ID))
    expect(onClose).toHaveBeenCalled()
  })

  it('clones a plugin into a project as a local custom copy', async () => {
    const info = makeInfo({ source: 'builtin' })
    const onCloned = vi.fn()
    const { plugins } = installBridge({
      get: async () => ({ info, readme, readonly: true }),
    })
    render(
      <>
        <PluginDetailDrawer pluginId={PLUGIN_ID} onClose={vi.fn()} onCloned={onCloned} />
        <ConfirmHost />
        <NotificationHost />
      </>,
    )

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })
    fireEvent.click(within(dialog).getByRole('button', { name: '复制为自定义插件' }))
    const cloneDialog = await screen.findByRole('dialog', { name: '复制为自定义插件' })
    const confirmButton = within(cloneDialog).getByRole('button', { name: '复制' })
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true)

    fireEvent.click(within(cloneDialog).getByLabelText('复制到的目标项目'))
    fireEvent.click(await screen.findByRole('option', { name: '项目一' }))
    fireEvent.click(within(cloneDialog).getByRole('button', { name: '复制' }))

    await waitFor(() =>
      expect(plugins.cloneToProject).toHaveBeenCalledWith({ id: PLUGIN_ID, projectId: 'p1' }),
    )
    expect(await screen.findByText('已复制为本地插件 local.code-review')).toBeTruthy()
    expect(onCloned).toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: '复制为自定义插件' })).toBeNull(),
    )
  })

  it('starts a trial run: opens a new agent session with the command prefilled', async () => {
    const info = makeInfo()
    installBridge({ get: async () => ({ info, readme, readonly: false }) })
    const created: SessionInfo = {
      id: 's-trial',
      projectId: 'p1',
      mode: 'agent',
      title: '新会话',
      channelId: 'c1',
      modelId: 'm1',
      status: 'idle',
      createdAt: 1,
      updatedAt: 1,
    }
    const create = vi.fn(async () => created)
    Object.assign(window.nioma as unknown as Record<string, unknown>, {
      session: { create, list: vi.fn(async () => [created]) },
    })
    const store = getDefaultStore()
    store.set(appViewAtom, 'settings')
    store.set(activeProjectIdAtom, 'p1')
    renderDrawer(vi.fn())

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })
    fireEvent.click(within(dialog).getByRole('button', { name: '能力' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '在对话中试用' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'agent', projectId: 'p1' }))
    await waitFor(() => expect(store.get(appViewAtom)).toBe('chat'))
    expect(store.get(activeSessionIdAtom)).toBe('s-trial')
    expect(store.get(draftsAtom)['s-trial']).toBe('/review ')
  })

  it('keeps builtin plugins read-only', async () => {
    const info = makeInfo({ source: 'builtin' })
    installBridge({ get: async () => ({ info, readme: '', readonly: true }) })
    renderDrawer(vi.fn())

    const dialog = await screen.findByRole('dialog', { name: '代码审查' })
    expect(within(dialog).getByText('内置插件只读，不可卸载')).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: '卸载' })).toBeNull()
    expect(within(dialog).getByText('该插件没有提供说明文档（README.md）。')).toBeTruthy()
  })
})
