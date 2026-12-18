import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { unzipSync } from 'fflate'
import { PLUGIN_IPC } from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import { PluginManager } from './plugin-manager'

type Handler = (event: unknown, ...args: unknown[]) => unknown

const { handlers, saveDialog, openDialog } = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  saveDialog: vi.fn(),
  openDialog: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, listener: Handler) => {
      handlers.set(channel, listener)
    },
  },
  dialog: {
    showSaveDialog: saveDialog,
    showOpenDialog: openDialog,
  },
  app: {
    getPath: (name: string) => (name === 'documents' ? '/documents' : '/tmp'),
  },
}))

import { registerPluginIpc } from '../../ipc/plugin'

let root: string | null = null

function setupManager(): { manager: PluginManager; pluginsDir: string } {
  root = mkdtempSync(join(tmpdir(), 'nioma-plugin-ipc-'))
  const pluginsDir = join(root, 'plugins')
  const manager = new PluginManager({
    pluginsDir,
    builtinDir: join(root, 'builtin'),
    secrets: new MemorySecretStore(),
    appVersion: '1.0.0',
    now: () => 1000,
  })
  handlers.clear()
  registerPluginIpc(manager)
  return { manager, pluginsDir }
}

function call(channel: string, ...args: unknown[]): unknown {
  const handler = handlers.get(channel)
  if (!handler) throw new Error(`missing handler: ${channel}`)
  return handler(null, ...args)
}

function makeSource(name = 'ipc-plugin'): string {
  const dir = join(root as string, 'sources', name)
  mkdirSync(dir, { recursive: true })
  const files: Record<string, string> = {
    'plugin.json': JSON.stringify({
      schemaVersion: 1,
      id: 'com.example.ipc',
      name: 'IPC Demo',
      version: '1.0.0',
      description: 'IPC test plugin',
      configuration: {
        properties: { greeting: { type: 'string', title: 'Greeting' } },
      },
      contributes: { skills: ['skills/alpha'] },
    }),
    'README.md': '# IPC Demo\n',
    'skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha skill\n---\n\nBody\n',
  }
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

beforeEach(() => {
  saveDialog.mockReset()
  openDialog.mockReset()
  handlers.clear()
  root = null
})

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('registerPluginIpc', () => {
  it('registers every PLUGIN_IPC channel', () => {
    setupManager()
    expect(new Set(handlers.keys())).toEqual(new Set(Object.values(PLUGIN_IPC)))
  })

  it('round-trips list, preview, install, get, config, project overrides and uninstall', async () => {
    setupManager()
    expect(await call(PLUGIN_IPC.LIST)).toEqual({ plugins: [], errors: [] })

    const source = makeSource()
    const preview = (await call(PLUGIN_IPC.PREVIEW_IMPORT, source)) as {
      manifest: { id: string }
      conflict: string
    }
    expect(preview.manifest.id).toBe('com.example.ipc')
    expect(preview.conflict).toBe('none')

    const installed = (await call(PLUGIN_IPC.INSTALL, {
      path: source,
      enable: true,
      projectIds: ['p1'],
    })) as { plugins: Array<Record<string, unknown>> }
    expect(installed.plugins).toHaveLength(1)
    expect(installed.plugins[0]).toMatchObject({
      status: 'enabled',
      enabled: true,
      projectOverrides: { p1: true },
    })

    const detail = (await call(PLUGIN_IPC.GET, 'com.example.ipc')) as {
      readonly: boolean
      readme: string
    }
    expect(detail.readonly).toBe(false)
    expect(detail.readme).toBe('# IPC Demo\n')

    const withProject = (await call(
      PLUGIN_IPC.SET_PROJECT_ENABLED,
      'p2',
      'com.example.ipc',
      false,
    )) as { plugins: Array<{ projectOverrides: Record<string, boolean> }> }
    expect(withProject.plugins[0]?.projectOverrides).toEqual({ p1: true, p2: false })

    expect(await call(PLUGIN_IPC.GET_CONFIG, 'com.example.ipc')).toEqual({
      pluginId: 'com.example.ipc',
      values: {},
      secretsSet: [],
      missing: [],
    })
    expect(
      await call(PLUGIN_IPC.UPDATE_CONFIG, 'com.example.ipc', { values: { greeting: 'hi' } }),
    ).toEqual({
      pluginId: 'com.example.ipc',
      values: { greeting: 'hi' },
      secretsSet: [],
      missing: [],
    })
    expect(() =>
      call(PLUGIN_IPC.UPDATE_CONFIG, 'com.example.ipc', { secrets: { nope: 'x' } }),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)

    const disabled = (await call(PLUGIN_IPC.DISABLE, 'com.example.ipc')) as {
      plugins: Array<{ status: string }>
    }
    expect(disabled.plugins[0]?.status).toBe('disabled')
    const enabled = (await call(PLUGIN_IPC.ENABLE, 'com.example.ipc')) as {
      plugins: Array<{ status: string }>
    }
    expect(enabled.plugins[0]?.status).toBe('enabled')

    const removed = (await call(PLUGIN_IPC.UNINSTALL, 'com.example.ipc')) as {
      plugins: unknown[]
    }
    expect(removed.plugins).toEqual([])
  })

  it('validates parameters with Chinese errors', () => {
    setupManager()
    expect(() => call(PLUGIN_IPC.GET, '')).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.GET)).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.PREVIEW_IMPORT, '')).toThrow('插件路径无效')
    expect(() => call(PLUGIN_IPC.INSTALL, null)).toThrow('安装参数无效')
    expect(() => call(PLUGIN_IPC.INSTALL, {})).toThrow('插件路径无效')
    expect(() => call(PLUGIN_IPC.INSTALL, { path: 'x', enable: 'yes' })).toThrow(
      '启用状态参数错误',
    )
    expect(() => call(PLUGIN_IPC.INSTALL, { path: 'x', projectIds: 'p1' })).toThrow(
      '项目列表参数错误',
    )
    expect(() => call(PLUGIN_IPC.INSTALL, { path: 'x', projectIds: [1] })).toThrow(
      '项目列表参数错误',
    )
    expect(() => call(PLUGIN_IPC.UNINSTALL, '')).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.ENABLE, '')).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.DISABLE, '')).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.SET_PROJECT_ENABLED, '', 'p', true)).toThrow('项目 ID 无效')
    expect(() => call(PLUGIN_IPC.SET_PROJECT_ENABLED, 'p', '', true)).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.SET_PROJECT_ENABLED, 'p', 'x', 'yes')).toThrow(
      '项目启用状态参数错误',
    )
    expect(() => call(PLUGIN_IPC.GET_CONFIG, '')).toThrow('插件 ID 无效')
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', null)).toThrow('配置参数无效')
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { values: [] })).toThrow('配置值参数错误')
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { values: { a: {} } })).toThrow(
      '配置值参数错误',
    )
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { secrets: [] })).toThrow(
      '敏感配置参数错误',
    )
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { secrets: { a: 1 } })).toThrow(
      '敏感配置参数错误',
    )
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { clearSecrets: 'a' })).toThrow(
      '清除敏感配置参数错误',
    )
    expect(() => call(PLUGIN_IPC.UPDATE_CONFIG, 'x', { clearSecrets: [1] })).toThrow(
      '清除敏感配置参数错误',
    )
  })

  it('exports through the save dialog, respects cancel and writes the archive', async () => {
    setupManager()
    const source = makeSource()
    await call(PLUGIN_IPC.INSTALL, { path: source })
    const exportedPath = join(root as string, 'exported.nioma-plugin')

    saveDialog.mockResolvedValueOnce({ canceled: true })
    await expect(call(PLUGIN_IPC.EXPORT, 'com.example.ipc')).resolves.toEqual({ saved: false })
    expect(saveDialog).toHaveBeenLastCalledWith({
      title: '导出插件',
      defaultPath: join('/documents', 'IPC-Demo-1.0.0.nioma-plugin'),
      filters: [{ name: 'Nioma 插件', extensions: ['nioma-plugin'] }],
    })

    saveDialog.mockResolvedValueOnce({ canceled: false, filePath: exportedPath })
    await expect(call(PLUGIN_IPC.EXPORT, 'com.example.ipc')).resolves.toEqual({
      saved: true,
      path: exportedPath,
    })
    expect(existsSync(exportedPath)).toBe(true)
    const entries = unzipSync(new Uint8Array(readFileSync(exportedPath)))
    expect(Object.keys(entries).sort()).toEqual([
      'README.md',
      'plugin.json',
      'skills/alpha/SKILL.md',
    ])

    await expect(call(PLUGIN_IPC.EXPORT, 'missing')).rejects.toThrow(/PLUGIN_NOT_FOUND/)
    await expect(call(PLUGIN_IPC.EXPORT, '')).rejects.toThrow('插件 ID 无效')
  })

  it('picks a directory and returns null on cancel', async () => {
    setupManager()
    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: ['/chosen/plugin'] })
    await expect(call(PLUGIN_IPC.PICK_DIRECTORY)).resolves.toBe('/chosen/plugin')
    expect(openDialog).toHaveBeenLastCalledWith({ properties: ['openDirectory'] })

    openDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] })
    await expect(call(PLUGIN_IPC.PICK_DIRECTORY)).resolves.toBeNull()

    openDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] })
    await expect(call(PLUGIN_IPC.PICK_DIRECTORY)).resolves.toBeNull()
  })
})
