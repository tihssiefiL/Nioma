import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { pluginMcpServerName } from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import { PluginManager } from './plugin-manager'

interface Setup {
  root: string
  pluginsDir: string
  builtinDir: string
  secrets: MemorySecretStore
  manager: PluginManager
  now: { value: number }
}

const roots: string[] = []

function setup(options: { appVersion?: string } = {}): Setup {
  const root = mkdtempSync(join(tmpdir(), 'nioma-plugin-manager-'))
  roots.push(root)
  const pluginsDir = join(root, 'plugins')
  const builtinDir = join(root, 'builtin')
  mkdirSync(builtinDir, { recursive: true })
  const secrets = new MemorySecretStore()
  const now = { value: 1000 }
  const manager = new PluginManager({
    pluginsDir,
    builtinDir,
    secrets,
    appVersion: options.appVersion ?? '1.0.0',
    now: () => now.value,
  })
  return { root, pluginsDir, builtinDir, secrets, manager, now }
}

function writeFileTree(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# Steps\n`
}

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'com.example.demo',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'Demo plugin',
    ...overrides,
  }
}

function sourceDir(
  setup: Setup,
  name: string,
  options: {
    manifest?: Record<string, unknown>
    files?: Record<string, string | Uint8Array>
  } = {},
): string {
  const dir = join(setup.root, 'sources', name)
  mkdirSync(dir, { recursive: true })
  writeFileTree(dir, {
    'plugin.json': JSON.stringify(baseManifest(options.manifest ?? {})),
    ...(options.files ?? {}),
  })
  return dir
}

function demoSource(
  setup: Setup,
  name: string,
  manifestOverrides: Record<string, unknown> = {},
  extraFiles: Record<string, string | Uint8Array> = {},
): string {
  return sourceDir(setup, name, {
    manifest: { contributes: { skills: ['skills/alpha'] }, ...manifestOverrides },
    files: {
      'README.md': '# Demo\n',
      'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill'),
      ...extraFiles,
    },
  })
}

function writeBuiltin(
  setup: Setup,
  dirName: string,
  manifest: Record<string, unknown>,
  files: Record<string, string | Uint8Array> = {},
): string {
  const dir = join(setup.builtinDir, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileTree(dir, {
    'plugin.json': JSON.stringify(
      baseManifest({
        id: 'com.nioma.demo',
        name: 'Builtin Demo',
        description: 'Builtin plugin',
        ...manifest,
      }),
    ),
    ...files,
  })
  return dir
}

function readRegistry(setup: Setup): Record<string, unknown> {
  return JSON.parse(readFileSync(join(setup.pluginsDir, 'registry.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('import preview permission changes', () => {
  it('carries previousPermissions from the installed version on upgrade or reinstall', () => {
    const s = setup()
    const v1 = sourceDir(s, 'perm-v1', {
      manifest: {
        id: 'com.example.perm',
        contributes: { skills: ['skills/alpha'] },
        permissions: { workspace: ['read'] },
      },
      files: { 'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill') },
    })
    s.manager.install({ path: v1 })

    // 未安装过的插件没有历史权限。
    const fresh = sourceDir(s, 'perm-fresh', { manifest: { id: 'com.example.fresh' } })
    expect(s.manager.previewImport(fresh).previousPermissions).toBeUndefined()

    const v2 = sourceDir(s, 'perm-v2', {
      manifest: {
        id: 'com.example.perm',
        version: '1.1.0',
        contributes: { skills: ['skills/alpha'] },
        permissions: { workspace: ['read', 'write'], network: ['api.example.com'] },
      },
      files: { 'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill') },
    })
    const preview = s.manager.previewImport(v2)
    expect(preview.conflict).toBe('upgrade')
    expect(preview.previousPermissions).toEqual({ workspace: ['read'] })
    expect(preview.manifest.permissions).toEqual({
      workspace: ['read', 'write'],
      network: ['api.example.com'],
    })
  })
})

describe('builtin defaultEnabled', () => {
  it('ships builtins with defaultEnabled:false as disabled until the user enables them', () => {
    const s = setup()
    writeBuiltin(
      s,
      'external',
      { id: 'com.nioma.external', defaultEnabled: false, contributes: { skills: ['skills/alpha'] } },
      { 'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill') },
    )
    const info = s.manager.list().plugins[0]
    expect(info?.manifest.id).toBe('com.nioma.external')
    expect(info?.enabled).toBe(false)
    expect(info?.status).toBe('disabled')
    expect(s.manager.buildRunPlan({ mode: 'agent' }).skills).toEqual([])

    // 用户显式启用后才进入运行计划。
    const enabled = s.manager.enable('com.nioma.external')
    expect(enabled.plugins[0]?.enabled).toBe(true)
    expect(enabled.plugins[0]?.status).toBe('enabled')
    expect(
      s.manager
        .buildRunPlan({ mode: 'agent' })
        .skills.map((skill) => skill.name),
    ).toEqual(['com.nioma.external/alpha'])
  })
})

describe('PluginManager install lifecycle', () => {
  it('previews and installs a directory plugin with default enable and persists state', () => {
    const s = setup()
    expect(s.manager.list()).toEqual({ plugins: [], errors: [] })

    const source = demoSource(s, 'demo-v1')
    const preview = s.manager.previewImport(source)
    expect(preview.manifest.id).toBe('com.example.demo')
    expect(preview.sourcePath).toBe(source)
    expect(preview.sourceKind).toBe('directory')
    expect(preview.conflict).toBe('none')
    expect(preview.installedVersion).toBeUndefined()
    expect(preview.hasSecrets).toBe(false)
    expect(preview.warnings).toEqual([])
    expect(preview.fileCount).toBe(3)
    expect(preview.totalBytes).toBeGreaterThan(0)
    expect(preview.capabilities.skills).toEqual([
      { name: 'alpha', namespaced: 'com.example.demo/alpha', description: 'Alpha skill' },
    ])
    expect(s.manager.list().plugins).toEqual([])

    const snapshot = s.manager.install({ path: source })
    expect(snapshot.errors).toEqual([])
    expect(snapshot.plugins).toHaveLength(1)
    const info = snapshot.plugins[0]!
    expect(info).toMatchObject({
      source: 'local',
      status: 'enabled',
      enabled: true,
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      installedAt: 1000,
      updatedAt: 1000,
      missingConfig: [],
      projectOverrides: {},
    })
    expect(info.problem).toBeUndefined()
    expect(info.manifest.name).toBe('Demo Plugin')
    expect(info.capabilities.skills[0]?.namespaced).toBe('com.example.demo/alpha')
    expect(
      existsSync(join(s.pluginsDir, 'installed', 'com.example.demo', '1.0.0', 'plugin.json')),
    ).toBe(true)

    const detail = s.manager.get('com.example.demo')
    expect(detail.readonly).toBe(false)
    expect(detail.readme).toBe('# Demo\n')
    expect(detail.info).toEqual(info)

    const again = s.manager.previewImport(source)
    expect(again.conflict).toBe('same')
    expect(again.installedVersion).toBe('1.0.0')

    const reopened = new PluginManager({
      pluginsDir: s.pluginsDir,
      builtinDir: s.builtinDir,
      secrets: s.secrets,
      appVersion: '1.0.0',
      now: () => 9999,
    })
    expect(reopened.list().plugins[0]).toMatchObject({
      status: 'enabled',
      activeVersion: '1.0.0',
      installedAt: 1000,
    })
  })

  it('installs .nioma-plugin zips with enable/projectIds and keeps projects across upgrade', () => {
    const s = setup()
    const incoming = join(s.root, 'incoming')
    mkdirSync(incoming, { recursive: true })
    const zipPath = join(incoming, 'demo.nioma-plugin')
    writeFileSync(
      zipPath,
      zipSync({
        'plugin.json': strToU8(
          JSON.stringify(
            baseManifest({
              contributes: { skills: ['skills/alpha'] },
            }),
          ),
        ),
        'skills/alpha/SKILL.md': strToU8(skillMd('alpha', 'Alpha skill')),
      }),
    )

    const preview = s.manager.previewImport(zipPath)
    expect(preview.sourceKind).toBe('file')
    expect(preview.conflict).toBe('none')
    expect(preview.fileCount).toBe(2)

    const snapshot = s.manager.install({
      path: zipPath,
      enable: false,
      projectIds: ['p1', 'p2', ''],
    })
    const info = snapshot.plugins[0]!
    expect(info.status).toBe('disabled')
    expect(info.enabled).toBe(false)
    expect(info.projectOverrides).toEqual({ p1: true, p2: true })

    s.now.value = 2000
    const upgraded = s.manager.install({ path: zipPath, enable: true })
    expect(upgraded.plugins[0]).toMatchObject({
      status: 'enabled',
      enabled: true,
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      installedAt: 1000,
      updatedAt: 2000,
      projectOverrides: { p1: true, p2: true },
    })
  })

  it('supports multiple versions, upgrade, downgrade and same-version replacement', () => {
    const s = setup()
    const v1 = demoSource(s, 'v1', { version: '1.0.0' })
    const v2 = demoSource(
      s,
      'v2',
      { version: '1.1.0' },
      { 'skills/alpha/SKILL.md': skillMd('alpha', 'Version two skill') },
    )

    s.now.value = 100
    s.manager.install({ path: v1 })
    s.now.value = 200
    expect(s.manager.previewImport(v2)).toMatchObject({
      conflict: 'upgrade',
      installedVersion: '1.0.0',
    })
    const info2 = s.manager.install({ path: v2 }).plugins[0]!
    expect(info2).toMatchObject({
      activeVersion: '1.1.0',
      installedVersions: ['1.0.0', '1.1.0'],
      installedAt: 100,
      updatedAt: 200,
    })
    expect(info2.capabilities.skills[0]?.description).toBe('Version two skill')
    expect(s.manager.buildRunPlan({ mode: 'agent' }).skills.map((skill) => skill.description)).toEqual([
      'Version two skill',
    ])
    expect(
      existsSync(join(s.pluginsDir, 'installed', 'com.example.demo', '1.0.0', 'plugin.json')),
    ).toBe(true)

    s.now.value = 300
    expect(s.manager.previewImport(v1)).toMatchObject({
      conflict: 'downgrade',
      installedVersion: '1.1.0',
    })
    const infoDown = s.manager.install({ path: v1 }).plugins[0]!
    expect(infoDown).toMatchObject({
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0', '1.1.0'],
      installedAt: 100,
      updatedAt: 300,
    })
    expect(infoDown.capabilities.skills[0]?.description).toBe('Alpha skill')

    const v1b = demoSource(
      s,
      'v1b',
      { version: '1.0.0' },
      { 'skills/alpha/SKILL.md': skillMd('alpha', 'Version one b') },
    )
    const previewSame = s.manager.previewImport(v1b)
    expect(previewSame).toMatchObject({ conflict: 'same', installedVersion: '1.0.0' })
    const infoSame = s.manager.install({ path: v1b }).plugins[0]!
    expect(infoSame.capabilities.skills[0]?.description).toBe('Version one b')
    expect(infoSame.installedVersions).toEqual(['1.0.0', '1.1.0'])
    expect(infoSame.activeVersion).toBe('1.0.0')
  })

  it('re-reads and re-validates the source at install time', () => {
    const s = setup()
    const source = demoSource(s, 'demo')
    s.manager.previewImport(source)
    writeFileSync(join(source, 'plugin.json'), '{ broken')
    expect(() => s.manager.install({ path: source })).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(s.manager.list().plugins).toEqual([])
    expect(existsSync(join(s.pluginsDir, 'installed', 'com.example.demo'))).toBe(false)
    expect(() => s.manager.install({ path: join(s.root, 'missing') })).toThrow(/PLUGIN_IMPORT_READ/)
  })

  it('enables/disables installed plugins and rejects unknown ids', () => {
    const s = setup()
    s.manager.install({ path: demoSource(s, 'demo') })

    const disabled = s.manager.disable('com.example.demo')
    expect(disabled.plugins[0]).toMatchObject({ status: 'disabled', enabled: false })
    const registry = readRegistry(s) as {
      installed: Record<string, { enabled: boolean }>
    }
    expect(registry.installed['com.example.demo']?.enabled).toBe(false)

    const enabled = s.manager.enable('com.example.demo')
    expect(enabled.plugins[0]).toMatchObject({ status: 'enabled', enabled: true })

    expect(() => s.manager.get('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.enable('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.disable('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.uninstall('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.setProjectEnabled('p1', 'nope', true)).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.getConfig('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.updateConfig('nope', {})).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.exportArchive('nope')).toThrow(/PLUGIN_NOT_FOUND/)
    expect(() => s.manager.get('')).toThrow('插件 ID 无效')
  })

  it('stores and clears per-project overrides and feeds run-plan activation', () => {
    const s = setup()
    s.manager.install({ path: demoSource(s, 'demo') })

    let info = s.manager.setProjectEnabled('p1', 'com.example.demo', false).plugins[0]!
    expect(info.projectOverrides).toEqual({ p1: false })
    expect(info.status).toBe('enabled')
    info = s.manager.setProjectEnabled('p2', 'com.example.demo', true).plugins[0]!
    expect(info.projectOverrides).toEqual({ p1: false, p2: true })
    expect(s.manager.buildRunPlan({ mode: 'agent', projectId: 'p1' }).plugins).toEqual([])
    expect(s.manager.buildRunPlan({ mode: 'agent', projectId: 'p2' }).plugins).toHaveLength(1)
    expect(s.manager.buildRunPlan({ mode: 'agent' }).plugins).toHaveLength(1)

    info = s.manager.setProjectEnabled('p1', 'com.example.demo', null).plugins[0]!
    expect(info.projectOverrides).toEqual({ p2: true })
    info = s.manager.setProjectEnabled('p2', 'com.example.demo', null).plugins[0]!
    expect(info.projectOverrides).toEqual({})
    const registry = readRegistry(s) as {
      installed: Record<string, { projects?: Record<string, boolean> }>
    }
    expect(registry.installed['com.example.demo']?.projects).toBeUndefined()

    expect(() => s.manager.setProjectEnabled('', 'com.example.demo', true)).toThrow('项目 ID 无效')
    expect(() => s.manager.setProjectEnabled('p1', '', true)).toThrow('插件 ID 无效')
    expect(() =>
      s.manager.setProjectEnabled('p1', 'com.example.demo', 'yes' as unknown as boolean),
    ).toThrow('项目启用状态参数错误')
  })
})

describe('builtin plugins', () => {
  it('serves builtin plugins from builtinDir as read-only, enabled by default', () => {
    const s = setup()
    writeBuiltin(
      s,
      'com.nioma.demo',
      {
        id: 'com.nioma.demo',
        name: 'Builtin Demo',
        description: 'Built in',
        contributes: { skills: ['skills/b'] },
        configuration: {
          properties: { greeting: { type: 'string', title: 'Greeting' } },
        },
      },
      {
        'README.md': '# Builtin\n',
        'skills/b/SKILL.md': skillMd('b', 'Builtin skill'),
      },
    )

    const snap = s.manager.list()
    expect(snap.errors).toEqual([])
    expect(snap.plugins).toHaveLength(1)
    const info = snap.plugins[0]!
    expect(info).toMatchObject({
      source: 'builtin',
      status: 'enabled',
      enabled: true,
      activeVersion: '1.0.0',
      installedVersions: ['1.0.0'],
      installedAt: 0,
      updatedAt: 0,
      missingConfig: [],
      projectOverrides: {},
    })
    expect(info.manifest.name).toBe('Builtin Demo')
    expect(info.capabilities.skills[0]).toEqual({
      name: 'b',
      namespaced: 'com.nioma.demo/b',
      description: 'Builtin skill',
    })
    expect(s.manager.get('com.nioma.demo')).toMatchObject({
      readonly: true,
      readme: '# Builtin\n',
    })

    const disabled = s.manager.disable('com.nioma.demo')
    expect(disabled.plugins[0]).toMatchObject({ status: 'disabled', enabled: false })
    expect(existsSync(join(s.pluginsDir, 'installed', 'com.nioma.demo'))).toBe(false)
    const registry = readRegistry(s) as {
      builtins: Record<string, unknown>
      installed: Record<string, unknown>
    }
    expect(registry.builtins['com.nioma.demo']).toEqual({ enabled: false })
    expect(registry.installed).toEqual({})

    const enabled = s.manager.enable('com.nioma.demo')
    expect(enabled.plugins[0]).toMatchObject({ status: 'enabled', enabled: true })

    const withOverride = s.manager.setProjectEnabled('p1', 'com.nioma.demo', true)
    expect(withOverride.plugins[0]?.projectOverrides).toEqual({ p1: true })
    const cleared = s.manager.setProjectEnabled('p1', 'com.nioma.demo', null)
    expect(cleared.plugins[0]?.projectOverrides).toEqual({})
    const registryAfter = readRegistry(s) as { builtins: Record<string, unknown> }
    expect(registryAfter.builtins['com.nioma.demo']).toEqual({ enabled: true })

    // 内置插件可配置
    expect(s.manager.getConfig('com.nioma.demo')).toEqual({
      pluginId: 'com.nioma.demo',
      values: {},
      secretsSet: [],
      missing: [],
    })
    const configured = s.manager.updateConfig('com.nioma.demo', {
      values: { greeting: 'hi' },
    })
    expect(configured.values).toEqual({ greeting: 'hi' })

    // 内置插件可导出（即使当前被禁用）
    s.manager.disable('com.nioma.demo')
    const archive = s.manager.exportArchive('com.nioma.demo')
    expect(archive.fileName).toBe('Builtin-Demo-1.0.0.nioma-plugin')
    const entries = unzipSync(archive.data)
    expect(Object.keys(entries).sort()).toEqual([
      'README.md',
      'plugin.json',
      'skills/b/SKILL.md',
    ])
  })

  it('reserves builtin ids against preview, install and uninstall', () => {
    const s = setup()
    writeBuiltin(
      s,
      'com.nioma.demo',
      {
        id: 'com.nioma.demo',
        name: 'Builtin Demo',
        version: '1.0.0',
        description: 'Builtin',
        contributes: { skills: ['skills/b'] },
      },
      { 'skills/b/SKILL.md': skillMd('b', 'Builtin skill') },
    )
    const colliding = sourceDir(s, 'colliding', {
      manifest: { id: 'com.nioma.demo', name: 'Fake Builtin', version: '2.0.0' },
    })
    const preview = s.manager.previewImport(colliding)
    expect(preview.conflict).toBe('builtin')
    expect(preview.installedVersion).toBe('1.0.0')
    expect(() => s.manager.install({ path: colliding })).toThrow(/PLUGIN_BUILTIN_RESERVED/)
    expect(existsSync(join(s.pluginsDir, 'installed', 'com.nioma.demo'))).toBe(false)
    expect(() => s.manager.uninstall('com.nioma.demo')).toThrow(/PLUGIN_BUILTIN_RESERVED/)
    expect(s.manager.list().plugins).toHaveLength(1)
    expect(s.manager.list().plugins[0]?.source).toBe('builtin')
  })

  it('lists a broken builtin plugin as error and still reserves its id', () => {
    const s = setup()
    const dir = join(s.builtinDir, 'com.nioma.broken')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), '{ nope')

    const snap = s.manager.list()
    expect(snap.errors).toEqual([])
    expect(snap.plugins).toHaveLength(1)
    const info = snap.plugins[0]!
    expect(info).toMatchObject({
      source: 'builtin',
      status: 'error',
      enabled: true,
      activeVersion: '0.0.0',
      installedVersions: ['0.0.0'],
      missingConfig: [],
      capabilities: { skills: [], commands: [], mcpServers: [] },
    })
    expect(info.manifest.id).toBe('com.nioma.broken')
    expect(info.problem).toMatch(/PLUGIN_MANIFEST_INVALID/)
    expect(s.manager.get('com.nioma.broken').readonly).toBe(true)
    expect(s.manager.buildRunPlan({ mode: 'agent' }).plugins).toEqual([])

    const colliding = sourceDir(s, 'colliding', {
      manifest: { id: 'com.nioma.broken', name: 'Fake', version: '1.0.0' },
    })
    expect(s.manager.previewImport(colliding).conflict).toBe('builtin')
    expect(() => s.manager.install({ path: colliding })).toThrow(/PLUGIN_BUILTIN_RESERVED/)
    expect(() => s.manager.uninstall('com.nioma.broken')).toThrow(/PLUGIN_BUILTIN_RESERVED/)
  })
})

describe('configuration and status', () => {
  const configSource = (s: Setup, name = 'configured'): string =>
    sourceDir(s, name, {
      manifest: {
        configuration: {
          properties: {
            region: { type: 'string', title: 'Region', required: true },
            token: { type: 'secret', title: 'Token', required: true },
          },
        },
        contributes: { skills: ['skills/alpha'] },
      },
      files: { 'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill') },
    })

  it('reports unconfigured status and transitions via config updates', () => {
    const s = setup()
    const installed = s.manager.install({ path: configSource(s) })
    expect(installed.plugins[0]).toMatchObject({
      status: 'unconfigured',
      missingConfig: ['region', 'token'],
      enabled: true,
    })

    let state = s.manager.updateConfig('com.example.demo', { values: { region: 'cn' } })
    expect(state).toEqual({
      pluginId: 'com.example.demo',
      values: { region: 'cn' },
      secretsSet: [],
      missing: ['token'],
    })
    expect(s.manager.list().plugins[0]).toMatchObject({
      status: 'unconfigured',
      missingConfig: ['token'],
    })

    state = s.manager.updateConfig('com.example.demo', {
      secrets: { token: 'sk-manager-secret' },
    })
    expect(state).toEqual({
      pluginId: 'com.example.demo',
      values: { region: 'cn' },
      secretsSet: ['token'],
      missing: [],
    })
    expect(s.manager.list().plugins[0]).toMatchObject({ status: 'enabled', missingConfig: [] })

    const raw = readFileSync(join(s.pluginsDir, 'configs', 'com.example.demo.json'), 'utf8')
    expect(raw).not.toContain('sk-manager-secret')
    expect(JSON.parse(raw)).toEqual({ version: 1, values: { region: 'cn' } })
    expect(s.secrets.get('plugin.com.example.demo.token')).toBe('sk-manager-secret')

    state = s.manager.updateConfig('com.example.demo', { clearSecrets: ['token'] })
    expect(state.missing).toEqual(['token'])
    expect(s.manager.list().plugins[0]?.status).toBe('unconfigured')

    expect(s.manager.disable('com.example.demo').plugins[0]).toMatchObject({
      status: 'disabled',
      enabled: false,
      missingConfig: ['token'],
    })
    expect(s.manager.enable('com.example.demo').plugins[0]?.status).toBe('unconfigured')

    expect(() =>
      s.manager.updateConfig('com.example.demo', { values: { unknown: 'x' } }),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)
  })

  it('uninstall removes installed content, configs, secrets and registry entry', () => {
    const s = setup()
    s.manager.install({ path: configSource(s) })
    s.manager.updateConfig('com.example.demo', {
      values: { region: 'cn' },
      secrets: { token: 'secret-token-xyz' },
    })
    expect(existsSync(join(s.pluginsDir, 'configs', 'com.example.demo.json'))).toBe(true)
    expect(s.secrets.get('plugin.com.example.demo.token')).toBe('secret-token-xyz')

    const snapshot = s.manager.uninstall('com.example.demo')
    expect(snapshot.plugins).toEqual([])
    expect(snapshot.errors).toEqual([])
    expect(existsSync(join(s.pluginsDir, 'installed', 'com.example.demo'))).toBe(false)
    expect(existsSync(join(s.pluginsDir, 'configs', 'com.example.demo.json'))).toBe(false)
    expect(s.secrets.get('plugin.com.example.demo.token')).toBeNull()
    const registry = readRegistry(s) as { installed: Record<string, unknown> }
    expect(registry.installed).toEqual({})
    expect(() => s.manager.get('com.example.demo')).toThrow(/PLUGIN_NOT_FOUND/)
  })

  it('marks incompatible plugins but keeps them installed and out of run plans', () => {
    const s = setup({ appVersion: '0.1.8' })
    const source = demoSource(s, 'incompatible', { engines: { nioma: '>=0.2.0' } })
    const installed = s.manager.install({ path: source })
    const info = installed.plugins[0]!
    expect(info.status).toBe('incompatible')
    expect(info.problem).toMatch(/PLUGIN_INCOMPATIBLE/)
    expect(info.problem).toContain('0.2.0')
    expect(info.capabilities.skills).toHaveLength(1)
    expect(info.enabled).toBe(true)
    expect(
      s.manager.buildRunPlan({ mode: 'agent', sessionPlugins: ['com.example.demo'] }),
    ).toEqual({ plugins: [], skills: [], mcpServers: [], commands: [], configs: [], warnings: [] })

    const newer = new PluginManager({
      pluginsDir: s.pluginsDir,
      builtinDir: s.builtinDir,
      secrets: s.secrets,
      appVersion: '1.0.0',
      now: () => 1000,
    })
    expect(newer.list().plugins[0]?.status).toBe('enabled')
  })

  it('lists broken installed plugins as error with a problem and repairs on reinstall', () => {
    const s = setup()
    const source = demoSource(s, 'demo')
    s.manager.install({ path: source })
    writeFileSync(
      join(s.pluginsDir, 'installed', 'com.example.demo', '1.0.0', 'plugin.json'),
      '{ nope',
    )

    const snap = s.manager.list()
    expect(snap.plugins).toHaveLength(1)
    const info = snap.plugins[0]!
    expect(info.status).toBe('error')
    expect(info.problem).toMatch(/PLUGIN_MANIFEST_INVALID/)
    expect(info.capabilities).toEqual({ skills: [], commands: [], mcpServers: [] })
    expect(info.enabled).toBe(true)
    expect(info.activeVersion).toBe('1.0.0')
    expect(s.manager.get('com.example.demo')).toMatchObject({ readonly: false, readme: '' })
    expect(s.manager.get('com.example.demo').info.status).toBe('error')
    expect(s.manager.buildRunPlan({ mode: 'agent' })).toEqual({
      plugins: [],
      skills: [],
      mcpServers: [],
      commands: [],
      configs: [],
      warnings: [],
    })
    expect(() => s.manager.exportArchive('com.example.demo')).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      s.manager.updateConfig('com.example.demo', { values: { x: 'y' } }),
    ).toThrow(/PLUGIN_CONFIG_INVALID/)

    const repaired = s.manager.install({ path: source })
    expect(repaired.plugins[0]?.status).toBe('enabled')
  })
})

describe('export and run plan', () => {
  it('exports only the active version whitelist and excludes configs/secrets', () => {
    const s = setup()
    const v1 = sourceDir(s, 'v1', {
      manifest: {
        icon: 'icon.png',
        contributes: {
          skills: ['skills/alpha'],
          commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }],
          mcpServers: 'mcp.json',
        },
        configuration: { properties: { token: { type: 'secret', title: 'Token' } } },
      },
      files: {
        'README.md': '# Demo v1\n',
        LICENSE: 'MIT',
        'icon.png': new Uint8Array([1, 2, 3]),
        'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha v1'),
        'skills/alpha/refs/guide.md': 'guide v1',
        'skills/alpha/__pycache__/x.pyc': 'junk',
        'commands/run.md': 'run v1',
        'mcp.json': JSON.stringify({ mcpServers: { api: { command: 'node' } } }),
        'assets/logo.png': new Uint8Array([9]),
        'configs/com.example.demo.json': '{"secret":"should-not-export"}',
        'data/run.log': 'log',
        'notes.txt': 'extra',
      },
    })
    s.manager.install({ path: v1 })
    s.manager.updateConfig('com.example.demo', { secrets: { token: 's3cr3t-token' } })

    const archive = s.manager.exportArchive('com.example.demo')
    expect(archive.fileName).toBe('Demo-Plugin-1.0.0.nioma-plugin')
    const entries = unzipSync(archive.data)
    expect(Object.keys(entries).sort()).toEqual([
      'LICENSE',
      'README.md',
      'assets/logo.png',
      'commands/run.md',
      'icon.png',
      'mcp.json',
      'plugin.json',
      'skills/alpha/SKILL.md',
      'skills/alpha/refs/guide.md',
    ])
    const text = Object.values(entries)
      .map((bytes) => Buffer.from(bytes).toString('utf8'))
      .join('\n')
    expect(text).not.toContain('should-not-export')
    expect(text).not.toContain('s3cr3t-token')

    const v2 = sourceDir(s, 'v2', {
      manifest: { version: '1.1.0', contributes: { skills: ['skills/beta'] } },
      files: {
        'skills/beta/SKILL.md': skillMd('beta', 'Beta v2'),
        'assets/new.png': new Uint8Array([7]),
      },
    })
    s.manager.install({ path: v2 })
    const archive2 = s.manager.exportArchive('com.example.demo')
    expect(archive2.fileName).toBe('Demo-Plugin-1.1.0.nioma-plugin')
    const entries2 = unzipSync(archive2.data)
    expect(Object.keys(entries2).sort()).toEqual([
      'assets/new.png',
      'plugin.json',
      'skills/beta/SKILL.md',
    ])
  })

  it('builds run plans across installed and builtin plugins with config and secrets', () => {
    const s = setup()
    const mcp = {
      mcpServers: {
        local: {
          command: 'node',
          args: ['--region', '${config.region}'],
          env: { TOKEN: '${config.token}' },
        },
        remote: {
          type: 'http',
          url: 'https://api.example.com/${config.region}/mcp',
          headers: { Authorization: 'Bearer ${config.token}' },
        },
      },
    }
    const source = sourceDir(s, 'agent', {
      manifest: {
        configuration: {
          properties: {
            region: { type: 'string', title: 'Region', required: true },
            token: { type: 'secret', title: 'Token', required: true },
          },
        },
        contributes: {
          skills: ['skills/alpha'],
          commands: [{ name: 'run', title: 'Run', description: 'Run it', entry: 'commands/run.md' }],
          mcpServers: 'mcp.json',
        },
      },
      files: {
        'README.md': '# Agent plugin\n',
        'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill'),
        'commands/run.md': 'run it',
        'mcp.json': JSON.stringify(mcp),
      },
    })
    s.manager.install({ path: source })

    // 未配置：技能/指令照常注入，两个 MCP 都缺 region 被跳过
    let plan = s.manager.buildRunPlan({ mode: 'agent' })
    expect(plan.plugins).toEqual([
      { id: 'com.example.demo', name: 'Demo Plugin', version: '1.0.0' },
    ])
    expect(plan.skills).toHaveLength(1)
    expect(plan.skills[0]).toMatchObject({
      name: 'com.example.demo/alpha',
      description: 'Alpha skill',
      location: join(
        s.pluginsDir,
        'installed',
        'com.example.demo',
        '1.0.0',
        'skills',
        'alpha',
        'SKILL.md',
      ),
      source: 'plugin',
      pluginId: 'com.example.demo',
    })
    expect(plan.commands).toEqual([
      {
        pluginId: 'com.example.demo',
        pluginName: 'Demo Plugin',
        name: 'run',
        title: 'Run',
        description: 'Run it',
        content: 'run it',
      },
    ])
    expect(plan.mcpServers).toEqual([])
    expect(plan.warnings.some((item) => item.includes('config.region'))).toBe(true)

    s.manager.updateConfig('com.example.demo', { values: { region: 'eu' } })
    plan = s.manager.buildRunPlan({ mode: 'agent' })
    expect(plan.mcpServers).toEqual([])
    expect(plan.warnings.some((item) => item.includes('config.token'))).toBe(true)

    s.manager.updateConfig('com.example.demo', { secrets: { token: 'tok-xyz' } })
    plan = s.manager.buildRunPlan({ mode: 'agent' })
    expect(plan.warnings).toEqual([])
    expect(plan.mcpServers).toHaveLength(2)
    const localName = pluginMcpServerName('com.example.demo', 'local')
    const remoteName = pluginMcpServerName('com.example.demo', 'remote')
    expect(plan.mcpServers.find((server) => server.name === localName)).toMatchObject({
      name: localName,
      transport: 'stdio',
      command: 'node',
      args: ['--region', 'eu'],
      env: { TOKEN: 'tok-xyz' },
      enabled: true,
    })
    expect(plan.mcpServers.find((server) => server.name === remoteName)).toMatchObject({
      name: remoteName,
      transport: 'http',
      url: 'https://api.example.com/eu/mcp',
      headers: { Authorization: 'Bearer tok-xyz' },
      enabled: true,
    })

    writeBuiltin(
      s,
      'com.nioma.builtin',
      {
        id: 'com.nioma.builtin',
        name: 'Builtin Helper',
        version: '1.0.0',
        description: 'Helper',
        contributes: { skills: ['skills/b'] },
      },
      { 'skills/b/SKILL.md': skillMd('b', 'Builtin skill') },
    )
    plan = s.manager.buildRunPlan({ mode: 'agent' })
    expect(new Set(plan.plugins.map((item) => item.id))).toEqual(
      new Set(['com.example.demo', 'com.nioma.builtin']),
    )
    expect(new Set(plan.skills.map((item) => item.name))).toEqual(
      new Set(['com.example.demo/alpha', 'com.nioma.builtin/b']),
    )

    // 项目覆盖关闭 → 项目内不生效；会话显式指定 → 重新生效
    s.manager.setProjectEnabled('p1', 'com.example.demo', false)
    expect(
      s.manager.buildRunPlan({ mode: 'agent', projectId: 'p1' }).plugins.map((item) => item.id),
    ).toEqual(['com.nioma.builtin'])
    expect(
      s.manager
        .buildRunPlan({ mode: 'agent', projectId: 'p1', sessionPlugins: ['com.example.demo'] })
        .plugins.map((item) => item.id)
        .sort(),
    ).toEqual(['com.example.demo', 'com.nioma.builtin'])

    // 全局禁用 → 同样可被会话显式指定激活
    s.manager.disable('com.example.demo')
    expect(
      s.manager.buildRunPlan({ mode: 'agent', projectId: 'p2' }).plugins.map((item) => item.id),
    ).toEqual(['com.nioma.builtin'])
    expect(
      s.manager
        .buildRunPlan({ mode: 'agent', projectId: 'p2', sessionPlugins: ['com.example.demo'] })
        .plugins.map((item) => item.id)
        .sort(),
    ).toEqual(['com.example.demo', 'com.nioma.builtin'])

    expect(s.manager.buildRunPlan({ mode: 'chat' })).toEqual({
      plugins: [],
      skills: [],
      mcpServers: [],
      commands: [],
      configs: [],
      warnings: [],
    })
  })
})

describe('registry robustness', () => {
  it('reports registry read errors and refuses writes when registry is corrupt', () => {
    const s = setup()
    writeBuiltin(
      s,
      'com.nioma.demo',
      {
        id: 'com.nioma.demo',
        name: 'Builtin Demo',
        version: '1.0.0',
        description: 'Builtin',
        contributes: { skills: ['skills/b'] },
      },
      { 'skills/b/SKILL.md': skillMd('b', 'Builtin skill') },
    )
    mkdirSync(s.pluginsDir, { recursive: true })
    writeFileSync(join(s.pluginsDir, 'registry.json'), '{ broken')

    const snap = s.manager.list()
    expect(snap.errors).toHaveLength(1)
    expect(snap.errors[0]).toContain('注册表')
    expect(snap.plugins).toHaveLength(1)
    expect(snap.plugins[0]?.enabled).toBe(true)

    expect(() => s.manager.enable('com.nioma.demo')).toThrow(/注册表损坏/)
    expect(() => s.manager.install({ path: demoSource(s, 'demo') })).toThrow(/注册表损坏/)
    expect(existsSync(join(s.pluginsDir, 'installed', 'com.example.demo'))).toBe(false)
  })

  it('ignores invalid registry entries with non-fatal errors', () => {
    const s = setup()
    mkdirSync(s.pluginsDir, { recursive: true })
    writeFileSync(
      join(s.pluginsDir, 'registry.json'),
      JSON.stringify({
        version: 1,
        installed: {
          '../evil': { enabled: true, activeVersion: '1.0.0' },
          'com.example.demo': { enabled: 'yes', activeVersion: '1.0.0' },
        },
        builtins: { 'com.nioma.demo': { enabled: false } },
      }),
    )
    const snap = s.manager.list()
    expect(snap.errors.some((item) => item.includes('../evil'))).toBe(true)
    // 有效登记但目录缺失 → 作为 error 项列出
    expect(snap.plugins).toHaveLength(1)
    expect(snap.plugins[0]).toMatchObject({
      source: 'local',
      status: 'error',
      enabled: true,
      activeVersion: '1.0.0',
    })
    expect(snap.plugins[0]?.problem).toBeDefined()
  })
})
