/**
 * 插件管理服务：安装、启停、项目覆盖、配置、导出与运行计划。
 *
 * 内置插件内容始终从 `builtinDir` 只读读取，只持久化启用与项目覆盖；
 * 第三方插件内容按版本存放在 `installed/<id>/<version>/`，注册表记录
 * activeVersion 与 installedVersions，支持多版本并存与降级。
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  PLUGIN_MANIFEST_FILE,
  PLUGIN_SCHEMA_VERSION,
  describeError,
  isNiomaVersionCompatible,
} from '@nioma/protocol'
import type {
  PluginConfigInput,
  PluginConfigState,
  PluginDetail,
  PluginImportConflict,
  PluginImportPreview,
  PluginInfo,
  PluginInstallInput,
  PluginManifest,
  PluginPermissions,
  PluginRunPlan,
  PluginRunPlanInput,
  PluginSnapshot,
  PluginSource,
  PluginStatus,
} from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'
import type { SecretStore } from '../../storage/secret-store'
import {
  emptyCapabilities,
  decodePluginText,
  type ValidatedPluginPackage,
} from './validator'
import {
  determineImportConflict,
  installPluginFiles,
  readPluginDirectory,
  readPluginSource,
  removePluginDirectory,
  compareSemver,
} from './import'
import { pluginConfigFilePath, PluginRegistry, isValidPluginId } from './store'
import type {
  PluginInstalledRecord,
  PluginRegistryData,
} from './store'
import { pluginConfigState, pluginSecretKey, updatePluginConfig } from './config'
import { buildPluginArchive } from './export'
import { emptyPluginRunPlan } from '@nioma/protocol'
import { resolvePluginRunPlan, type PluginRunCandidate } from './plan'

export interface PluginManagerOptions {
  /** 缺省 `join(getConfigDir(), 'plugins')`。 */
  pluginsDir?: string
  /** 内置插件目录（只读）；缺省无内置。 */
  builtinDir?: string
  secrets: SecretStore
  /** 当前应用版本（app.getVersion()）。 */
  appVersion: string
  now?: () => number
}

interface PluginRuntime {
  id: string
  source: PluginSource
  readonly: boolean
  contentDir: string | undefined
  info: PluginInfo
  pkg: ValidatedPluginPackage | undefined
  configState: PluginConfigState
}

interface BuiltinDirEntry {
  id: string
  dirName: string
  dirPath: string
  /** 宽松读取的清单（解析失败时也用来展示与保留 id）。 */
  manifest: PluginManifest
}

interface BuiltinScan {
  entries: BuiltinDirEntry[]
  /** 内置插件 id（含目录名）集合：禁止第三方安装 / 覆盖 / 卸载。 */
  reserved: Set<string>
  errors: string[]
}

/** 宽松读取 plugin.json 的若干字段（清单校验失败时也尽量展示可用信息）。 */
function readLooseManifest(dir: string): {
  id?: string
  name?: string
  version?: string
  description?: string
} {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, PLUGIN_MANIFEST_FILE), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const out: { id?: string; name?: string; version?: string; description?: string } = {}
    if (typeof record.id === 'string' && record.id.trim()) out.id = record.id.trim()
    if (typeof record.name === 'string' && record.name.trim()) out.name = record.name.trim()
    if (typeof record.version === 'string' && record.version.trim()) {
      out.version = record.version.trim()
    }
    if (typeof record.description === 'string') out.description = record.description
    return out
  } catch {
    return {}
  }
}

function fallbackManifest(dir: string, fallbackId: string, fallbackVersion: string): PluginManifest {
  const loose = readLooseManifest(dir)
  return {
    schemaVersion: PLUGIN_SCHEMA_VERSION,
    id: fallbackId,
    name: loose.name ?? fallbackId,
    version: fallbackVersion || loose.version || '0.0.0',
    description: loose.description ?? '',
  }
}

function readPluginReadme(pkg: ValidatedPluginPackage | undefined): string {
  if (!pkg) return ''
  for (const [rel, bytes] of pkg.files) {
    if (rel.includes('/')) continue
    if (rel.toLowerCase() === 'readme.md') return decodePluginText(bytes)
  }
  return ''
}

/** 从某版本目录的 plugin.json 读取声明的 secret 字段名（用于卸载时清理凭据）。 */
function collectSecretKeysFromPluginDir(dir: string): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, PLUGIN_MANIFEST_FILE), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
    const record = parsed as Record<string, unknown>
    const configuration = record.configuration
    if (typeof configuration !== 'object' || configuration === null || Array.isArray(configuration)) {
      return []
    }
    const properties = (configuration as Record<string, unknown>).properties
    if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
      return []
    }
    const keys: string[] = []
    for (const [key, value] of Object.entries(properties as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue
      if ((value as Record<string, unknown>).type === 'secret') keys.push(key)
    }
    return keys
  } catch {
    return []
  }
}

function cloneConfigState(state: PluginConfigState): PluginConfigState {
  return {
    pluginId: state.pluginId,
    values: { ...state.values },
    secretsSet: [...state.secretsSet],
    missing: [...state.missing],
  }
}

function setProjectValue(
  projects: Record<string, boolean> | undefined,
  projectId: string,
  enabled: boolean | null,
): Record<string, boolean> | undefined {
  const next = { ...(projects ?? {}) }
  if (enabled === null) delete next[projectId]
  else next[projectId] = enabled
  return Object.keys(next).length > 0 ? next : undefined
}

export class PluginManager {
  private readonly pluginsDir: string
  private readonly builtinDir: string | undefined
  private readonly secrets: SecretStore
  private readonly appVersion: string
  private readonly now: () => number
  private readonly registry: PluginRegistry

  constructor(options: PluginManagerOptions) {
    this.pluginsDir = resolve(options.pluginsDir ?? join(getConfigDir(), 'plugins'))
    this.builtinDir = options.builtinDir ? resolve(options.builtinDir) : undefined
    this.secrets = options.secrets
    this.appVersion = options.appVersion
    this.now = options.now ?? (() => Date.now())
    this.registry = new PluginRegistry(join(this.pluginsDir, 'registry.json'))
  }

  list(): PluginSnapshot {
    const { runtimes, errors } = this.collect()
    return { plugins: runtimes.map((runtime) => runtime.info), errors }
  }

  get(id: string): PluginDetail {
    const runtime = this.requireRuntime(id)
    return {
      info: runtime.info,
      readme: readPluginReadme(runtime.pkg),
      readonly: runtime.readonly,
    }
  }

  enable(id: string): PluginSnapshot {
    return this.setEnabled(id, true)
  }

  disable(id: string): PluginSnapshot {
    return this.setEnabled(id, false)
  }

  setProjectEnabled(
    projectId: string,
    pluginId: string,
    enabled: boolean | null,
  ): PluginSnapshot {
    if (typeof projectId !== 'string' || !projectId.trim()) throw new Error('项目 ID 无效')
    if (typeof pluginId !== 'string' || !pluginId.trim()) throw new Error('插件 ID 无效')
    if (enabled !== null && typeof enabled !== 'boolean') {
      throw new Error('项目启用状态参数错误')
    }
    const runtime = this.requireRuntime(pluginId)
    const projectKey = projectId.trim()
    this.mutateRegistry((data) => {
      if (runtime.source === 'builtin') {
        const existing = { ...(data.builtins[runtime.id] ?? {}) }
        const nextProjects = setProjectValue(existing.projects, projectKey, enabled)
        if (nextProjects) existing.projects = nextProjects
        else delete existing.projects
        if (existing.enabled === undefined && existing.projects === undefined) {
          delete data.builtins[runtime.id]
        } else {
          data.builtins[runtime.id] = existing
        }
        return
      }
      const record = data.installed[runtime.id]
      if (!record) throw new Error(describeError('PLUGIN_NOT_FOUND', pluginId))
      const nextProjects = setProjectValue(record.projects, projectKey, enabled)
      if (nextProjects) record.projects = nextProjects
      else delete record.projects
    })
    return this.list()
  }

  previewImport(path: string): PluginImportPreview {
    if (typeof path !== 'string' || !path.trim()) {
      throw new Error(describeError('PLUGIN_IMPORT_READ', '路径为空'))
    }
    const { package: pkg, sourcePath, sourceKind } = readPluginSource(path)
    const builtins = this.scanBuiltinDirs()

    let conflictInfo: { conflict: PluginImportConflict; installedVersion?: string }
    let previousPermissions: PluginPermissions | undefined
    if (builtins.reserved.has(pkg.manifest.id)) {
      const entry =
        builtins.entries.find((item) => item.id === pkg.manifest.id) ??
        builtins.entries.find((item) => item.dirName === pkg.manifest.id)
      conflictInfo = {
        conflict: 'builtin',
        installedVersion: entry?.manifest.version ?? '0.0.0',
      }
    } else {
      const registry = this.registry.read()
      const installed = registry.data.installed[pkg.manifest.id]
      conflictInfo = determineImportConflict(
        pkg.manifest.version,
        installed ? { activeVersion: installed.activeVersion } : {},
      )
      // 已安装同 id 插件时带出上一版本的权限声明，供预览提示权限变化。
      if (installed) {
        const previous = this.tryReadDirectory(
          join(this.pluginsDir, 'installed', pkg.manifest.id, installed.activeVersion),
        )
        previousPermissions = previous.pkg?.manifest.permissions
      }
    }

    return {
      manifest: pkg.manifest,
      sourcePath,
      sourceKind,
      conflict: conflictInfo.conflict,
      ...(conflictInfo.installedVersion !== undefined
        ? { installedVersion: conflictInfo.installedVersion }
        : {}),
      capabilities: pkg.capabilities,
      fileCount: pkg.fileCount,
      totalBytes: pkg.totalBytes,
      warnings: [...pkg.warnings],
      hasSecrets: pkg.hasSecrets,
      ...(previousPermissions ? { previousPermissions } : {}),
    }
  }

  install(input: PluginInstallInput): PluginSnapshot {
    if (!input || typeof input.path !== 'string' || !input.path.trim()) {
      throw new Error(describeError('PLUGIN_IMPORT_READ', '路径为空'))
    }
    if (input.enable !== undefined && typeof input.enable !== 'boolean') {
      throw new Error('启用状态参数错误')
    }
    if (input.projectIds !== undefined && !Array.isArray(input.projectIds)) {
      throw new Error('项目列表参数错误')
    }
    const projectIds = (input.projectIds ?? [])
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim())

    // 安装时重新读取并完整校验源路径（不信任预览载荷）。
    const { package: pkg } = readPluginSource(input.path)
    const id = pkg.manifest.id
    const version = pkg.manifest.version
    if (this.scanBuiltinDirs().reserved.has(id)) {
      throw new Error(describeError('PLUGIN_BUILTIN_RESERVED', id))
    }
    const pre = this.registry.read()
    if (pre.broken) {
      throw new Error(`插件注册表损坏，无法写入：${this.registry.filePath}`)
    }

    installPluginFiles(this.pluginsDir, id, version, pkg.files)

    const time = this.now()
    this.mutateRegistry((data) => {
      const previous = data.installed[id]
      const versions = new Set<string>(previous?.installedVersions ?? [])
      versions.add(version)
      const installedVersions = [...versions].sort(compareSemver)
      const projects: Record<string, boolean> = { ...(previous?.projects ?? {}) }
      for (const projectId of projectIds) projects[projectId] = true
      const record: PluginInstalledRecord = {
        source: 'local',
        enabled: input.enable ?? true,
        activeVersion: version,
        installedVersions,
        installedAt: previous?.installedAt ?? time,
        updatedAt: time,
        ...(Object.keys(projects).length > 0 ? { projects } : {}),
      }
      data.installed[id] = record
    })
    return this.list()
  }

  uninstall(id: string): PluginSnapshot {
    if (typeof id !== 'string' || !id) throw new Error('插件 ID 无效')
    if (this.scanBuiltinDirs().reserved.has(id)) {
      throw new Error(describeError('PLUGIN_BUILTIN_RESERVED', id))
    }
    const runtime = this.requireRuntime(id)
    if (runtime.source === 'builtin' || runtime.readonly) {
      throw new Error(describeError('PLUGIN_BUILTIN_RESERVED', id))
    }
    const key = runtime.id
    const installedDir = join(this.pluginsDir, 'installed', key)

    const secretKeys = new Set<string>()
    try {
      const versions = readdirSync(installedDir, { withFileTypes: true })
      for (const entry of versions) {
        if (!entry.isDirectory()) continue
        for (const secretKey of collectSecretKeysFromPluginDir(join(installedDir, entry.name))) {
          secretKeys.add(secretKey)
        }
      }
    } catch {
      // 目录缺失或不可读：仍继续清理注册表、配置与已知凭据。
    }
    if (runtime.pkg?.manifest.configuration) {
      const properties = runtime.pkg.manifest.configuration.properties
      for (const key of Object.keys(properties)) {
        if (properties[key]?.type === 'secret') secretKeys.add(key)
      }
    }

    const read = this.registry.read()
    if (read.broken) {
      throw new Error(`插件注册表损坏，无法写入：${this.registry.filePath}`)
    }
    delete read.data.installed[key]
    this.registry.write(read.data)

    removePluginDirectory(this.pluginsDir, key)
    rmSync(pluginConfigFilePath(this.pluginsDir, key), { force: true })
    for (const secretKey of secretKeys) {
      this.secrets.delete(pluginSecretKey(key, secretKey))
    }
    // 按前缀兜底：清单损坏或历史版本已删掉某字段时，枚举不到该 key，
    // 但凭据仍属于这个插件，卸载就该一并清理。
    this.secrets.deleteByPrefix(`plugin.${key}.`)
    return this.list()
  }

  getConfig(id: string): PluginConfigState {
    const runtime = this.requireRuntime(id)
    return cloneConfigState(runtime.configState)
  }

  updateConfig(id: string, input: PluginConfigInput): PluginConfigState {
    const runtime = this.requireRuntime(id)
    return updatePluginConfig(
      runtime.info.manifest,
      runtime.id,
      input,
      this.configContext(runtime.id),
    )
  }

  exportArchive(id: string): { fileName: string; data: Uint8Array } {
    const runtime = this.requireRuntime(id)
    let pkg = runtime.pkg
    if (!pkg) {
      if (!runtime.contentDir) {
        throw new Error(runtime.info.problem ?? describeError('PLUGIN_NOT_FOUND', id))
      }
      pkg = readPluginDirectory(runtime.contentDir)
    }
    return buildPluginArchive(pkg)
  }

  buildRunPlan(input: PluginRunPlanInput): PluginRunPlan {
    if (!input || input.mode !== 'agent') return emptyPluginRunPlan()
    const { runtimes } = this.collect()
    const candidates: PluginRunCandidate[] = []
    for (const runtime of runtimes) {
      if (!runtime.pkg) continue
      candidates.push({
        id: runtime.id,
        name: runtime.pkg.manifest.name,
        version: runtime.info.activeVersion,
        enabled: runtime.info.enabled,
        projects: runtime.info.projectOverrides,
        status: runtime.info.status,
        contentDir:
          runtime.contentDir ??
          join(this.pluginsDir, 'installed', runtime.id, runtime.info.activeVersion),
        pkg: runtime.pkg,
        configValues: runtime.configState.values,
        getSecret: (key: string) => this.secrets.get(pluginSecretKey(runtime.id, key)),
      })
    }
    return resolvePluginRunPlan(input, candidates)
  }

  // -------------------------------------------------------------------------
  // 内部
  // -------------------------------------------------------------------------

  private configContext(pluginId: string): {
    configPath: string
    secrets: SecretStore
  } {
    return {
      configPath: pluginConfigFilePath(this.pluginsDir, pluginId),
      secrets: this.secrets,
    }
  }

  private setEnabled(id: string, enabled: boolean): PluginSnapshot {
    if (typeof id !== 'string' || !id) throw new Error('插件 ID 无效')
    const runtime = this.requireRuntime(id)
    this.mutateRegistry((data) => {
      if (runtime.source === 'builtin') {
        const existing = data.builtins[runtime.id] ?? {}
        data.builtins[runtime.id] = { ...existing, enabled }
        return
      }
      const record = data.installed[runtime.id]
      if (!record) throw new Error(describeError('PLUGIN_NOT_FOUND', id))
      record.enabled = enabled
    })
    return this.list()
  }

  private mutateRegistry(fn: (data: PluginRegistryData) => void): void {
    const read = this.registry.read()
    if (read.broken) {
      throw new Error(`插件注册表损坏，无法写入：${this.registry.filePath}`)
    }
    fn(read.data)
    this.registry.write(read.data)
  }

  private requireRuntime(id: string): PluginRuntime {
    if (typeof id !== 'string' || !id) throw new Error('插件 ID 无效')
    const runtime = this.collect().runtimes.find((item) => item.id === id)
    if (!runtime) throw new Error(describeError('PLUGIN_NOT_FOUND', id))
    return runtime
  }

  private tryReadDirectory(dir: string): { pkg?: ValidatedPluginPackage; problem?: string } {
    try {
      return { pkg: readPluginDirectory(dir) }
    } catch (cause) {
      return { problem: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  private scanBuiltinDirs(): BuiltinScan {
    const entries: BuiltinDirEntry[] = []
    const reserved = new Set<string>()
    const errors: string[] = []
    if (!this.builtinDir || !existsSync(this.builtinDir)) {
      return { entries, reserved, errors }
    }
    let dirents
    try {
      dirents = readdirSync(this.builtinDir, { withFileTypes: true })
    } catch (cause) {
      errors.push(
        `内置插件目录读取失败：${cause instanceof Error ? cause.message : String(cause)}`,
      )
      return { entries, reserved, errors }
    }
    const directories = dirents
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of directories) {
      const dirPath = join(this.builtinDir, dirent.name)
      if (!existsSync(join(dirPath, PLUGIN_MANIFEST_FILE))) continue
      reserved.add(dirent.name)
      const loose = readLooseManifest(dirPath)
      const id = loose.id && isValidPluginId(loose.id) ? loose.id : dirent.name
      reserved.add(id)
      entries.push({
        id,
        dirName: dirent.name,
        dirPath,
        manifest: {
          schemaVersion: PLUGIN_SCHEMA_VERSION,
          id,
          name: loose.name ?? id,
          version: loose.version ?? '0.0.0',
          description: loose.description ?? '',
        },
      })
    }
    return { entries, reserved, errors }
  }

  private computeStatus(
    manifest: PluginManifest,
    pkg: ValidatedPluginPackage | undefined,
    enabled: boolean,
    missing: readonly string[],
  ): PluginStatus {
    if (!pkg) return 'error'
    if (!isNiomaVersionCompatible(manifest.engines, this.appVersion)) return 'incompatible'
    if (!enabled) return 'disabled'
    if (missing.length > 0) return 'unconfigured'
    return 'enabled'
  }

  private problemFor(
    manifest: PluginManifest,
    pkg: ValidatedPluginPackage | undefined,
    readProblem: string | undefined,
  ): string | undefined {
    if (!pkg) {
      return readProblem ?? describeError('PLUGIN_IMPORT_READ', '插件目录读取失败')
    }
    if (!isNiomaVersionCompatible(manifest.engines, this.appVersion)) {
      return describeError(
        'PLUGIN_INCOMPATIBLE',
        `需要 Nioma ${manifest.engines?.nioma ?? ''}，当前 ${this.appVersion}`,
      )
    }
    return undefined
  }

  private collect(): { runtimes: PluginRuntime[]; errors: string[] } {
    const registryRead = this.registry.read()
    const errors = [...registryRead.errors]
    const runtimes: PluginRuntime[] = []

    const builtins = this.scanBuiltinDirs()
    errors.push(...builtins.errors)
    for (const entry of builtins.entries) {
      const read = this.tryReadDirectory(entry.dirPath)
      const id = read.pkg ? read.pkg.manifest.id : entry.id
      const manifest = read.pkg ? read.pkg.manifest : entry.manifest
      const override =
        registryRead.data.builtins[id] ?? registryRead.data.builtins[entry.id]
      // 内置插件缺省启用；清单声明 defaultEnabled: false 的内置插件默认禁用
      // （例如需要用户先配置或会拉起外部 MCP 服务的插件）。
      const enabled = override?.enabled ?? manifest.defaultEnabled !== false
      const projects = { ...(override?.projects ?? {}) }
      const configState = pluginConfigState(manifest, id, this.configContext(id))
      const status = this.computeStatus(manifest, read.pkg, enabled, configState.missing)
      const problem = this.problemFor(manifest, read.pkg, read.problem)
      const info: PluginInfo = {
        manifest,
        source: 'builtin',
        status,
        enabled,
        activeVersion: manifest.version,
        installedVersions: [manifest.version],
        installedAt: 0,
        updatedAt: 0,
        ...(problem ? { problem } : {}),
        missingConfig: [...configState.missing],
        capabilities: read.pkg ? read.pkg.capabilities : emptyCapabilities(),
        projectOverrides: projects,
      }
      runtimes.push({
        id,
        source: 'builtin',
        readonly: true,
        contentDir: entry.dirPath,
        info,
        pkg: read.pkg,
        configState,
      })
    }

    for (const [id, record] of Object.entries(registryRead.data.installed)) {
      const contentDir = join(this.pluginsDir, 'installed', id, record.activeVersion)
      const read = this.tryReadDirectory(contentDir)
      const manifest = read.pkg
        ? read.pkg.manifest
        : fallbackManifest(contentDir, id, record.activeVersion)
      const configState = pluginConfigState(manifest, id, this.configContext(id))
      const status = this.computeStatus(manifest, read.pkg, record.enabled, configState.missing)
      const problem = this.problemFor(manifest, read.pkg, read.problem)
      const source: PluginSource = record.source === 'marketplace' ? 'marketplace' : 'local'
      const info: PluginInfo = {
        manifest,
        source,
        status,
        enabled: record.enabled,
        activeVersion: record.activeVersion,
        installedVersions: [...record.installedVersions],
        installedAt: record.installedAt,
        updatedAt: record.updatedAt,
        ...(problem ? { problem } : {}),
        missingConfig: [...configState.missing],
        capabilities: read.pkg ? read.pkg.capabilities : emptyCapabilities(),
        projectOverrides: { ...(record.projects ?? {}) },
      }
      runtimes.push({
        id,
        source,
        readonly: false,
        contentDir,
        info,
        pkg: read.pkg,
        configState,
      })
    }

    runtimes.sort(
      (a, b) =>
        a.info.manifest.name.localeCompare(b.info.manifest.name) || a.id.localeCompare(b.id),
    )
    return { runtimes, errors }
  }
}
