// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type {
  PluginConfigInput,
  PluginConfigState,
  PluginDetail,
  PluginExportResult,
  PluginImportPreview,
  PluginInstallInput,
  PluginManifest,
  PluginInfo,
  PluginSnapshot,
  ProjectInfo,
} from '@nioma/protocol'
import type { PluginDiscoveredSource, SessionInfo } from '@nioma/protocol'
import { appViewAtom } from '../../atoms/app-view-atoms'
import { pluginSnapshotAtom } from '../../atoms/plugin-atoms'
import { activeSessionIdAtom } from '../../atoms/session-atoms'
import { draftsAtom } from '../../atoms/ui-atoms'
import { destroyNotifications } from '../../ui'
import { confirmRequestAtom } from '../../ui/Modal'
import { PluginCenter } from './PluginCenter'

const project: ProjectInfo = {
  id: 'p1',
  name: '项目一',
  root: '/tmp/p1',
  createdAt: 1,
  updatedAt: 1,
}

function snapshot(plugins: PluginInfo[], errors: string[] = []): PluginSnapshot {
  return { plugins, errors }
}

function manifest(over: Partial<PluginManifest> & { id: string; name: string }): PluginManifest {
  return {
    schemaVersion: 1,
    version: '1.0.0',
    description: `${over.name} 的描述`,
    ...over,
  }
}

function makePlugin(over: {
  id: string
  name: string
  source?: PluginInfo['source']
  status?: PluginInfo['status']
  enabled?: boolean
  description?: string
  version?: string
  missingConfig?: string[]
  capabilities?: PluginInfo['capabilities']
  projectOverrides?: Record<string, boolean>
}): PluginInfo {
  const status = over.status ?? 'enabled'
  const version = over.version ?? '1.0.0'
  return {
    manifest: manifest({
      id: over.id,
      name: over.name,
      version,
      ...(over.description ? { description: over.description } : {}),
    }),
    source: over.source ?? 'local',
    status,
    enabled: over.enabled ?? status === 'enabled',
    activeVersion: version,
    installedVersions: [version],
    installedAt: 1,
    updatedAt: 1,
    missingConfig: over.missingConfig ?? [],
    capabilities: over.capabilities ?? { skills: [], commands: [], mcpServers: [] },
    projectOverrides: over.projectOverrides ?? {},
  }
}

const preview: PluginImportPreview = {
  manifest: manifest({
    id: 'com.acme.demo',
    name: '演示插件',
    version: '1.1.0',
    description: '演示导入的插件',
    author: { name: '张三' },
    keywords: ['demo'],
    permissions: { workspace: ['read', 'write'], network: ['api.example.com'] },
  }),
  sourcePath: '/tmp/demo.nioma-plugin',
  sourceKind: 'file',
  conflict: 'upgrade',
  installedVersion: '1.0.0',
  capabilities: {
    skills: [
      { name: 'demo-skill', namespaced: 'com.acme.demo/demo-skill', description: '技能描述' },
    ],
    commands: [
      { name: 'demo-cmd', title: '演示指令', description: '指令描述', entry: 'commands/demo-cmd.md' },
    ],
    mcpServers: [
      { name: 'demo-mcp', transport: 'stdio', summary: 'npx demo', description: '服务描述' },
    ],
  },
  fileCount: 4,
  totalBytes: 2048,
  warnings: ['MCP 配置引用了未声明的配置 key：token'],
  hasSecrets: true,
}

interface BridgeOverrides {
  list?: () => Promise<PluginSnapshot>
  previewImport?: (path: string) => Promise<PluginImportPreview>
  install?: (input: PluginInstallInput) => Promise<PluginSnapshot>
  enable?: (id: string) => Promise<PluginSnapshot>
  disable?: (id: string) => Promise<PluginSnapshot>
  pickDirectory?: () => Promise<string | null>
  get?: (id: string) => Promise<PluginDetail>
  getConfig?: (id: string) => Promise<PluginConfigState>
  updateConfig?: (id: string, input: PluginConfigInput) => Promise<PluginConfigState>
  exportPlugin?: (id: string) => Promise<PluginExportResult>
  uninstall?: (id: string) => Promise<PluginSnapshot>
  setProjectEnabled?: (
    projectId: string,
    pluginId: string,
    enabled: boolean | null,
  ) => Promise<PluginSnapshot>
  projects?: () => Promise<ProjectInfo[]>
  getPathForFile?: (file: File) => string
  discover?: () => Promise<PluginDiscoveredSource[]>
}

function installBridge(overrides: BridgeOverrides = {}) {
  const plugins = {
    list: vi.fn(overrides.list ?? (async () => snapshot([]))),
    previewImport: vi.fn(overrides.previewImport ?? (async () => preview)),
    install: vi.fn(overrides.install ?? (async () => snapshot([]))),
    enable: vi.fn(overrides.enable ?? (async () => snapshot([]))),
    disable: vi.fn(overrides.disable ?? (async () => snapshot([]))),
    pickDirectory: vi.fn(overrides.pickDirectory ?? (async () => null)),
    get: vi.fn(
      overrides.get ??
        (async () => {
          throw new Error('not used')
        }),
    ),
    getConfig: vi.fn(
      overrides.getConfig ??
        (async (id: string) => ({ pluginId: id, values: {}, secretsSet: [], missing: [] })),
    ),
    updateConfig: vi.fn(
      overrides.updateConfig ??
        (async (id: string) => ({ pluginId: id, values: {}, secretsSet: [], missing: [] })),
    ),
    exportPlugin: vi.fn(overrides.exportPlugin ?? (async () => ({ saved: false }))),
    uninstall: vi.fn(overrides.uninstall ?? (async () => snapshot([]))),
    setProjectEnabled: vi.fn(overrides.setProjectEnabled ?? (async () => snapshot([]))),
    discover: vi.fn(overrides.discover ?? (async () => [])),
  }
  const projectsList = vi.fn(overrides.projects ?? (async () => [project]))
  const getPathForFile = vi.fn(overrides.getPathForFile ?? (() => '/tmp/demo.nioma-plugin'))
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: {
      plugins,
      projects: { list: projectsList },
      files: { getPathForFile },
    },
  })
  return { plugins, projectsList, getPathForFile }
}

beforeEach(() => {
  getDefaultStore().set(pluginSnapshotAtom, {
    snapshot: { plugins: [], errors: [] },
    loaded: false,
  })
  getDefaultStore().set(confirmRequestAtom, null)
  destroyNotifications()
})

afterEach(() => {
  cleanup()
  delete (window as { nioma?: unknown }).nioma
  destroyNotifications()
})

describe('PluginCenter list', () => {
  it('renders cards with status badges, filters by tab and searches', async () => {
    const builtin = makePlugin({
      id: 'com.nioma.review',
      name: '代码审查',
      description: '审查代码改动',
      source: 'builtin',
      status: 'unconfigured',
      missingConfig: ['token'],
    })
    const local = makePlugin({
      id: 'com.acme.weekly',
      name: '周报助手',
      description: '生成周报',
      source: 'local',
      status: 'enabled',
      capabilities: {
        skills: [{ name: 'weekly', namespaced: 'com.acme.weekly/weekly', description: '周报技能' }],
        commands: [],
        mcpServers: [],
      },
    })
    const disabled = makePlugin({
      id: 'com.acme.off',
      name: '离线插件',
      source: 'local',
      status: 'disabled',
      enabled: false,
    })
    installBridge({ list: async () => snapshot([builtin, local, disabled]) })
    render(<PluginCenter onClose={vi.fn()} />)

    expect(await screen.findByText('代码审查')).toBeTruthy()
    expect(screen.getByText('周报助手')).toBeTruthy()
    expect(screen.getByText('离线插件')).toBeTruthy()
    expect(screen.getByText('需配置')).toBeTruthy()
    expect(screen.getByText('已禁用')).toBeTruthy()
    expect(screen.getAllByText('内置')).toHaveLength(1)
    expect(screen.getByText('1 个技能 · 0 个指令 · 0 个 MCP')).toBeTruthy()
    expect(screen.getByText('待填写配置：token')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '内置插件' }))
    expect(screen.getByText('代码审查')).toBeTruthy()
    expect(screen.queryByText('周报助手')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '我的插件' }))
    expect(screen.getByText('周报助手')).toBeTruthy()
    expect(screen.getByText('离线插件')).toBeTruthy()
    expect(screen.queryByText('代码审查')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '已安装' }))
    expect(screen.queryByText('代码审查')).toBeNull()
    expect(screen.getByText('周报助手')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '全部' }))
    fireEvent.change(screen.getByLabelText('搜索插件'), { target: { value: '审查' } })
    expect(screen.getByText('代码审查')).toBeTruthy()
    expect(screen.queryByText('周报助手')).toBeNull()

    fireEvent.change(screen.getByLabelText('搜索插件'), { target: { value: '不存在的词' } })
    expect(screen.getByText('没有匹配的插件。')).toBeTruthy()
  })

  it('shows an empty state and a load failure with retry', async () => {
    let failing = true
    const bridge = installBridge({
      list: async () => {
        if (failing) throw new Error('plugin:list 失败')
        return snapshot([])
      },
    })
    render(<PluginCenter onClose={vi.fn()} />)
    expect(await screen.findByText(/读取插件列表失败：plugin:list 失败/)).toBeTruthy()

    failing = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('还没有可用的插件。')).toBeTruthy()
    expect(bridge.plugins.list).toHaveBeenCalledTimes(2)
  })

  it('toggles a plugin through disable and shows the returned snapshot', async () => {
    const before = makePlugin({ id: 'com.acme.demo', name: '演示插件', status: 'enabled' })
    const after = makePlugin({
      id: 'com.acme.demo',
      name: '演示插件',
      status: 'disabled',
      enabled: false,
    })
    const { plugins } = installBridge({
      list: async () => snapshot([before]),
      disable: async () => snapshot([after]),
    })
    render(<PluginCenter onClose={vi.fn()} />)

    fireEvent.click(await screen.findByLabelText('启用插件 演示插件'))
    await waitFor(() => expect(plugins.disable).toHaveBeenCalledWith('com.acme.demo'))
    expect(await screen.findByText('已禁用')).toBeTruthy()
  })
})

describe('PluginCenter import', () => {
  it('previews a plugin file and installs only after confirmation', async () => {
    const installed = makePlugin({ id: 'com.acme.demo', name: '演示插件', version: '1.1.0' })
    const { plugins } = installBridge({
      list: async () => snapshot([]),
      install: async () => snapshot([installed]),
    })
    const { container } = render(<PluginCenter onClose={vi.fn()} />)
    await screen.findByText('还没有可用的插件。')

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['zip'], 'demo.nioma-plugin', { type: 'application/octet-stream' })] },
    })
    await waitFor(() =>
      expect(plugins.previewImport).toHaveBeenCalledWith('/tmp/demo.nioma-plugin'),
    )

    const dialog = await screen.findByRole('dialog', { name: '导入插件' })
    expect(within(dialog).getByText('演示插件')).toBeTruthy()
    expect(within(dialog).getByText('v1.1.0')).toBeTruthy()
    expect(within(dialog).getByText(/已安装 v1\.0\.0：确认后将升级到 v1\.1\.0/)).toBeTruthy()
    expect(within(dialog).getByText(/技能 1 个 · 快捷指令 1 个 · MCP 服务 1 个/)).toBeTruthy()
    expect(within(dialog).getByText(/com\.acme\.demo\/demo-skill/)).toBeTruthy()
    expect(within(dialog).getByText(/\/demo-cmd/)).toBeTruthy()
    expect(within(dialog).getByText('读取项目文件')).toBeTruthy()
    expect(within(dialog).getByText('写入项目文件')).toBeTruthy()
    expect(within(dialog).getByText(/访问外部网络/)).toBeTruthy()
    expect(within(dialog).getByText('MCP 配置引用了未声明的配置 key：token')).toBeTruthy()
    expect(within(dialog).getByText(/包含敏感配置项/)).toBeTruthy()
    expect(plugins.install).not.toHaveBeenCalled()

    // 取消不落盘。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入插件' })).toBeNull())
    expect(plugins.install).not.toHaveBeenCalled()

    // 再次导入并确认：关闭「安装后启用」后提交同样的源路径。
    fireEvent.change(input, {
      target: { files: [new File(['zip'], 'demo.nioma-plugin', { type: 'application/octet-stream' })] },
    })
    const again = await screen.findByRole('dialog', { name: '导入插件' })
    const enableSwitch = within(again).getByLabelText('安装后启用') as HTMLInputElement
    expect(enableSwitch.checked).toBe(true)
    fireEvent.click(enableSwitch)
    expect(enableSwitch.checked).toBe(false)
    fireEvent.click(within(again).getByRole('combobox', { name: '安装后启用的项目' }))
    fireEvent.click(screen.getByRole('option', { name: '项目一' }))
    fireEvent.click(within(again).getByRole('button', { name: '确认安装' }))

    await waitFor(() =>
      expect(plugins.install).toHaveBeenCalledWith({
        path: '/tmp/demo.nioma-plugin',
        enable: false,
        projectIds: ['p1'],
      }),
    )
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '导入插件' })).toBeNull())
    expect(await screen.findByText('演示插件')).toBeTruthy()
  })

  it('blocks installation when the plugin id collides with a builtin', async () => {
    const builtinPreview: PluginImportPreview = {
      ...preview,
      manifest: { ...preview.manifest, id: 'com.nioma.review' },
      conflict: 'builtin',
      installedVersion: undefined,
      warnings: [],
      hasSecrets: false,
    }
    const { plugins } = installBridge({ previewImport: async () => builtinPreview })
    const { container } = render(<PluginCenter onClose={vi.fn()} />)

    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, {
      target: { files: [new File(['zip'], 'demo.nioma-plugin', { type: 'application/octet-stream' })] },
    })
    const dialog = await screen.findByRole('dialog', { name: '导入插件' })
    expect(within(dialog).getByText(/与内置插件相同：内置插件不可覆盖/)).toBeTruthy()
    expect(
      (within(dialog).getByRole('button', { name: '确认安装' }) as HTMLButtonElement).disabled,
    ).toBe(true)
    expect(within(dialog).queryByLabelText('安装后启用')).toBeNull()
    expect(plugins.install).not.toHaveBeenCalled()
  })

  it('imports a local directory picked by the host', async () => {
    const directoryPreview: PluginImportPreview = {
      ...preview,
      sourceKind: 'directory',
      sourcePath: '/tmp/my-plugin',
      conflict: 'none',
      installedVersion: undefined,
      warnings: [],
      hasSecrets: false,
    }
    const { plugins } = installBridge({
      pickDirectory: async () => '/tmp/my-plugin',
      previewImport: async () => directoryPreview,
    })
    render(<PluginCenter onClose={vi.fn()} />)

    fireEvent.click(screen.getByRole('button', { name: '导入本地目录' }))
    expect(await screen.findByRole('dialog', { name: '导入插件' })).toBeTruthy()
    expect(plugins.previewImport).toHaveBeenCalledWith('/tmp/my-plugin')
    expect(screen.getByText('本地目录')).toBeTruthy()
    expect(screen.queryByText(/升级到/)).toBeNull()
  })

  it('opens the detail drawer from a card and jumps straight to config from the card action', async () => {
    const plugin = makePlugin({ id: 'com.acme.demo', name: '演示插件' })
    const detail: PluginDetail = {
      info: plugin,
      readme: '# 插件说明\n\n演示内容',
      readonly: false,
    }
    const { plugins } = installBridge({
      list: async () => snapshot([plugin]),
      get: async () => detail,
    })
    render(<PluginCenter onClose={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: '查看插件 演示插件 详情' }))
    const drawer = await screen.findByRole('dialog', { name: '演示插件' })
    expect(await within(drawer).findByRole('heading', { name: '插件说明' })).toBeTruthy()
    expect(plugins.get).toHaveBeenCalledWith('com.acme.demo')

    fireEvent.click(within(drawer).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '演示插件' })).toBeNull())

    fireEvent.click(screen.getByRole('button', { name: '配置插件 演示插件' }))
    const configDrawer = await screen.findByRole('dialog', { name: '演示插件' })
    expect(await within(configDrawer).findByText('该插件没有可配置项。')).toBeTruthy()
  })
})

describe('项目里发现的插件', () => {
  const source: PluginDiscoveredSource = {
    path: '/tmp/p1/plugins/demo',
    projectId: 'p1',
    projectName: '项目一',
    relativePath: 'plugins/demo',
    manifest: {
      id: 'com.acme.demo',
      name: '演示插件',
      version: '1.1.0',
      description: '演示导入的插件',
    },
  }

  it('lists discovered plugin directories and previews them on 导入', async () => {
    const { plugins } = installBridge({
      list: async () => snapshot([]),
      discover: async () => [source],
      previewImport: async () => preview,
    })
    render(<PluginCenter onClose={vi.fn()} />)

    const region = await screen.findByRole('region', { name: '项目里发现的插件' })
    expect(within(region).getByText('演示插件')).toBeTruthy()
    expect(within(region).getByText(/plugins\/demo/)).toBeTruthy()
    fireEvent.click(within(region).getByRole('button', { name: '导入' }))

    await waitFor(() =>
      expect(plugins.previewImport).toHaveBeenCalledWith('/tmp/p1/plugins/demo'),
    )
    expect(plugins.install).not.toHaveBeenCalled()
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('shows a validation problem for a broken discovered directory and disables import', async () => {
    const broken: PluginDiscoveredSource = {
      path: '/tmp/p1/plugins/broken',
      projectId: 'p1',
      projectName: '项目一',
      relativePath: 'plugins/broken',
      manifest: { id: 'plugins/broken', name: 'broken', version: '', description: '' },
      problem: 'PLUGIN_MANIFEST_INVALID: 插件清单无效（name 不能为空）',
    }
    const { plugins } = installBridge({
      list: async () => snapshot([]),
      discover: async () => [broken],
    })
    render(<PluginCenter onClose={vi.fn()} />)

    const region = await screen.findByRole('region', { name: '项目里发现的插件' })
    expect(within(region).getByText(/校验失败：PLUGIN_MANIFEST_INVALID/)).toBeTruthy()
    const importButton = within(region).getByRole('button', { name: '导入' })
    expect((importButton as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(importButton)
    expect(plugins.previewImport).not.toHaveBeenCalled()
  })

  it('highlights permission changes compared with the installed version', async () => {
    installBridge({
      list: async () => snapshot([]),
      discover: async () => [source],
      previewImport: async () => ({ ...preview, previousPermissions: { workspace: ['read'] } }),
    })
    render(<PluginCenter onClose={vi.fn()} />)

    const region = await screen.findByRole('region', { name: '项目里发现的插件' })
    fireEvent.click(within(region).getByRole('button', { name: '导入' }))
    const dialog = await screen.findByRole('dialog', { name: '导入插件' })
    expect(within(dialog).getByText('权限与已安装版本不同')).toBeTruthy()
    expect(
      within(dialog).getByText(/新增权限：写入项目文件、访问外部网络（api\.example\.com）/),
    ).toBeTruthy()
  })

  it('hides the section when nothing is discovered', async () => {
    installBridge({ list: async () => snapshot([]) })
    render(<PluginCenter onClose={vi.fn()} />)
    await screen.findByText('还没有可用的插件。')
    expect(screen.queryByRole('region', { name: '项目里发现的插件' })).toBeNull()
  })
})

describe('创建插件入口', () => {
  it('opens a new agent session with the starter prompt and returns to chat', async () => {
    installBridge({ list: async () => snapshot([]) })
    const created: SessionInfo = {
      id: 's-new',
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
    const listSessions = vi.fn(async () => [created])
    Object.assign(window.nioma as unknown as Record<string, unknown>, {
      session: { create, list: listSessions },
    })
    const store = getDefaultStore()
    store.set(appViewAtom, 'plugins')
    render(<PluginCenter onClose={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: '创建插件' }))

    await waitFor(() => expect(create).toHaveBeenCalled())
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'agent', projectId: 'p1' }))
    await waitFor(() => expect(store.get(appViewAtom)).toBe('chat'))
    expect(store.get(activeSessionIdAtom)).toBe('s-new')
    expect(store.get(draftsAtom)['s-new']).toContain('com.nioma.plugin-creator/plugin-authoring')
  })
})
