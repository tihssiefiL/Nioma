/**
 * 插件系统共享协议：清单结构、校验、安装状态、配置模板与 IPC 通道。
 *
 * 插件 = `plugin.json` 清单 + ZIP 压缩包（后缀 `.nioma-plugin`）。首版只支持
 * 声明式插件：技能、快捷指令、配置模板和受控 MCP 服务；自定义工具 / 界面
 * 属后续阶段，在清单里声明会被校验拒绝。
 */
import { describeError } from './errors'
import type { McpServerConfig } from './mcp'
import type { SkillMeta } from './skill'

/** 当前宿主认识的清单协议版本；`schemaVersion` 不等于它的插件被拒绝安装。 */
export const PLUGIN_SCHEMA_VERSION = 1
/** 插件分发文件后缀（底层是 ZIP）。 */
export const PLUGIN_FILE_EXTENSION = '.nioma-plugin'
export const PLUGIN_MANIFEST_FILE = 'plugin.json'

export const PLUGIN_NAME_LIMIT = 60
export const PLUGIN_DESCRIPTION_LIMIT = 500
export const PLUGIN_KEYWORDS_LIMIT = 10
export const PLUGIN_KEYWORD_LIMIT = 32
export const PLUGIN_ID_LIMIT = 64

/** 插件来源：内置随应用分发，本地导入是用户分享/开发目录，市场为后续预留。 */
export type PluginSource = 'builtin' | 'local' | 'marketplace'

/**
 * 插件当前的展示状态。生效范围（全局 / 项目 / 会话）另有计算，不改写这里：
 * - `enabled`：已启用且配置齐全
 * - `disabled`：用户全局关闭
 * - `unconfigured`：已启用但必填配置尚未填写
 * - `error`：清单或目录读取失败（`problem` 说明原因）
 * - `incompatible`：`engines.nioma` 不满足当前应用版本
 */
export type PluginStatus = 'enabled' | 'disabled' | 'unconfigured' | 'error' | 'incompatible'

export interface PluginAuthor {
  name: string
  url?: string
}

export type PluginConfigType = 'string' | 'textarea' | 'number' | 'boolean' | 'secret' | 'select'

/** 单个配置字段。`secret` 的值加密保存、永不导出、永不回传明文。 */
export interface PluginConfigProperty {
  type: PluginConfigType
  title: string
  description?: string
  required?: boolean
  default?: string | number | boolean
  /** `select` 的候选值。 */
  options?: string[]
  placeholder?: string
}

/** 插件配置模板：宿主据此自动渲染设置表单。 */
export interface PluginConfiguration {
  properties: Record<string, PluginConfigProperty>
}

/**
 * 首版权限模型只声明、由宿主展示；不提供越权执行通道。
 * `workspace` 描述插件声明需要的项目读写意图，`network` 列出访问的域名。
 */
export interface PluginPermissions {
  workspace?: Array<'read' | 'write'>
  network?: string[]
}

/** 快捷指令：`/name` 调用，正文是 markdown 模板（支持 `$ARGUMENTS` 占位）。 */
export interface PluginCommand {
  name: string
  title: string
  description?: string
  /** 相对插件根目录的 markdown 文件路径。 */
  entry: string
}

export interface PluginContributes {
  /** 技能目录相对路径（目录内恰含一个 SKILL.md）。 */
  skills?: string[]
  commands?: PluginCommand[]
  /** 声明 MCP 服务的 JSON 文件相对路径（标准 `mcpServers` 形态）。 */
  mcpServers?: string
  /** 预留：自定义工具（M6）；当前版本声明会被校验拒绝。 */
  tools?: string
  /** 预留：界面扩展（M6）；当前版本声明会被校验拒绝。 */
  views?: string
}

export interface PluginEngines {
  /** 例如 `>=0.1.0`；缺省视为兼容。 */
  nioma?: string
}

export interface PluginManifest {
  schemaVersion: number
  /** 全局唯一标识（reverse-dns 风格），改名不影响它。 */
  id: string
  name: string
  version: string
  description: string
  icon?: string
  author?: PluginAuthor
  license?: string
  category?: string
  keywords?: string[]
  /**
   * 内置插件的默认启用态；缺省 true（开箱即用）。需要用户先配置或会拉起
   * 外部服务的插件可声明 false：随应用分发但默认禁用，用户显式启用后才生效。
   * 已安装的本地/市场插件不受它影响（安装时由「安装后启用」决定）。
   */
  defaultEnabled?: boolean
  engines?: PluginEngines
  contributes?: PluginContributes
  permissions?: PluginPermissions
  configuration?: PluginConfiguration
}

export interface PluginSkillSummary {
  /** 技能自身名称（SKILL.md frontmatter 的 name）。 */
  name: string
  /** 运行时命名空间名：`<pluginId>/<name>`。 */
  namespaced: string
  description: string
}

export interface PluginMcpServerSummary {
  /** 插件内声明的服务器名（未加命名空间前缀）。 */
  name: string
  transport: 'stdio' | 'http'
  /** 展示用一行摘要（命令或 URL）。 */
  summary: string
  description?: string
}

export interface PluginCapabilitySummary {
  skills: PluginSkillSummary[]
  commands: PluginCommand[]
  mcpServers: PluginMcpServerSummary[]
}

/** 插件中心列表项。 */
export interface PluginInfo {
  manifest: PluginManifest
  source: PluginSource
  status: PluginStatus
  /** 全局启用态。 */
  enabled: boolean
  /** 当前生效版本（内置插件即内置版本）。 */
  activeVersion: string
  /** 已安装的版本列表；内置插件只有当前内置版本。 */
  installedVersions: string[]
  installedAt: number
  updatedAt: number
  /** `error` / `incompatible` 时的原因说明。 */
  problem?: string
  /** 必填但尚未填写的配置字段 key。 */
  missingConfig: string[]
  capabilities: PluginCapabilitySummary
  /** 项目级覆盖：projectId → 是否启用；未列出表示跟随全局。 */
  projectOverrides: Record<string, boolean>
}

/** 插件详情（列表信息 + 说明文档）。 */
export interface PluginDetail {
  info: PluginInfo
  /** README.md 原文；无则空串。 */
  readme: string
  /** 内置插件只读：不可卸载、不可覆盖。 */
  readonly: boolean
}

export interface PluginSnapshot {
  plugins: PluginInfo[]
  /** 注册表或目录读取过程中的非致命问题（不阻断列表）。 */
  errors: string[]
}

/** 配置表单的读取结果：敏感字段只返回是否已填写。 */
export interface PluginConfigState {
  pluginId: string
  values: Record<string, string | number | boolean>
  secretsSet: string[]
  /** 必填但缺失的字段 key。 */
  missing: string[]
}

export interface PluginConfigInput {
  /** 非敏感字段值；给出即整体覆盖这些 key。 */
  values?: Record<string, string | number | boolean>
  /** 敏感字段：给出即覆盖。空串等同清除。 */
  secrets?: Record<string, string>
  /** 要清除的敏感字段 key。 */
  clearSecrets?: string[]
}

export type PluginImportConflict = 'none' | 'upgrade' | 'downgrade' | 'same' | 'builtin'

/** 导入解析结果（不落盘）：用户确认后才安装。 */
export interface PluginImportPreview {
  manifest: PluginManifest
  /** 源文件或目录的绝对路径；安装时宿主重新读取并重新校验。 */
  sourcePath: string
  sourceKind: 'file' | 'directory'
  conflict: PluginImportConflict
  /** 已安装的当前版本（conflict 非 none 时给出）。 */
  installedVersion?: string
  capabilities: PluginCapabilitySummary
  fileCount: number
  totalBytes: number
  warnings: string[]
  /** 配置模板含敏感字段：安装后需要补填。 */
  hasSecrets: boolean
  /**
   * 已安装同 id 插件（升级 / 降级 / 同版本）上一版本声明的权限；新装或与内置
   * 冲突时缺省。渲染层据此提示权限新增 / 移除，让升级前的确认覆盖权限变化。
   */
  previousPermissions?: PluginPermissions
}

export interface PluginInstallInput {
  /** 与 preview.sourcePath 一致的源路径。 */
  path: string
  /** 安装后是否启用；缺省 true。 */
  enable?: boolean
  /** 安装后追加生效的项目 id 列表（可选）。 */
  projectIds?: string[]
}

export interface PluginExportResult {
  saved: boolean
  /** 导出文件的绝对路径；取消时缺省。 */
  path?: string
}

/** 运行计划里展开后的快捷指令（正文已读取）。 */
export interface PluginRunCommand {
  pluginId: string
  pluginName: string
  name: string
  title: string
  description?: string
  content: string
}

/** 生效插件的一项配置值（仅非敏感字段；secret 永远不进入运行计划）。 */
export interface PluginRunConfigEntry {
  key: string
  /** 清单 configuration 里声明的标题。 */
  title: string
  value: string | number | boolean
}

/** 生效插件的配置摘要，注入运行上下文让技能/指令按当前配置执行。 */
export interface PluginRunConfig {
  pluginId: string
  pluginName: string
  entries: PluginRunConfigEntry[]
}

/**
 * 一次 Agent 运行前解析出的插件能力：命名空间化的技能、MCP 服务器、指令与
 * 生效配置。主进程算好后并入 `AgentContext.skills` / `pluginConfigs` 与
 * `McpRunPlan`。
 */
export interface PluginRunPlan {
  plugins: Array<{ id: string; name: string; version: string }>
  skills: SkillMeta[]
  mcpServers: McpServerConfig[]
  commands: PluginRunCommand[]
  /** 生效插件的非敏感配置（含默认值）；没有可注入配置的插件不出现。 */
  configs: PluginRunConfig[]
  warnings: string[]
}

export interface PluginRunPlanInput {
  mode: 'agent' | 'chat'
  projectId?: string
  /** 会话级指定的插件 id（显式指定即在本次会话生效）。 */
  sessionPlugins?: readonly string[]
}

/** 没有任何插件能力生效时的空计划（chat 模式、或无插件时共用）。 */
export function emptyPluginRunPlan(): PluginRunPlan {
  return { plugins: [], skills: [], mcpServers: [], commands: [], configs: [], warnings: [] }
}

/**
 * 项目目录里被发现的可导入插件目录（Agent 用插件创建器生成的插件落在
 * 项目 `plugins/<slug>/`）。导入流程仍走 previewImport → 用户确认安装。
 */
export interface PluginDiscoveredSource {
  /** 插件目录绝对路径；可直接交给 previewImport。 */
  path: string
  projectId: string
  projectName: string
  /** 相对项目根的展示路径（如 `plugins/weekly-report`）。 */
  relativePath: string
  /** 清单摘要；目录含 plugin.json 但校验失败时为尽力提取的字段（可能为空）。 */
  manifest: {
    id: string
    name: string
    version: string
    description: string
  }
  /** 目录里的 plugin.json 无法解析 / 校验失败时的原因；合法插件缺省。 */
  problem?: string
}

/** 「复制为自定义插件」输入：把插件白名单内容复制到某个项目的 plugins/ 下作为新的本地插件。 */
export interface PluginCloneInput {
  /** 源插件 id（内置或已安装）。 */
  id: string
  /** 目标项目 id。 */
  projectId: string
}

export interface PluginCloneResult {
  /** 新本地插件 id（如 `local.code-review`）。 */
  id: string
  /** 复制后的目录绝对路径。 */
  path: string
  /** 相对项目根路径（`plugins/<dir>`）；插件中心「项目里发现的插件」会列出它。 */
  relativePath: string
  projectId: string
}

export const PLUGIN_IPC = {
  /** → PluginSnapshot */
  LIST: 'plugin:list',
  /** (id) → PluginDetail */
  GET: 'plugin:get',
  /** (path) → PluginImportPreview；不落盘 */
  PREVIEW_IMPORT: 'plugin:preview-import',
  /** (input) → PluginSnapshot */
  INSTALL: 'plugin:install',
  /** (id) → PluginExportResult；走系统保存对话框 */
  EXPORT: 'plugin:export',
  /** (id) → PluginSnapshot */
  UNINSTALL: 'plugin:uninstall',
  /** (id) → PluginSnapshot */
  ENABLE: 'plugin:enable',
  /** (id) → PluginSnapshot */
  DISABLE: 'plugin:disable',
  /** (projectId, pluginId, enabled | null) → PluginSnapshot */
  SET_PROJECT_ENABLED: 'plugin:set-project-enabled',
  /** (id) → PluginConfigState */
  GET_CONFIG: 'plugin:get-config',
  /** (id, input) → PluginConfigState */
  UPDATE_CONFIG: 'plugin:update-config',
  /** () → 选择本地插件目录并返回路径（用于「导入本地目录」）。 */
  PICK_DIRECTORY: 'plugin:pick-directory',
  /** () → PluginDiscoveredSource[]；扫描各项目 plugins/ 下的插件目录。 */
  DISCOVER: 'plugin:discover',
  /** (input) → PluginCloneResult；把插件白名单内容复制到项目 plugins/ 下作为本地副本。 */
  CLONE: 'plugin:clone',
} as const

export type PluginIpcChannel = (typeof PLUGIN_IPC)[keyof typeof PLUGIN_IPC]

// ---------------------------------------------------------------------------
// 校验（纯函数；宿主与后续的插件创建器共用同一套规则）
// ---------------------------------------------------------------------------

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/
const CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,47}$/
/** 插件声明的 MCP 服务器名（拼上命名空间后仍需满足 40 字符上限）。 */
const PLUGIN_MCP_SERVER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,21}$/
const DOMAIN_PATTERN = /^(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/
const ENGINES_PATTERN = /^>=\s*(\d+)\.(\d+)\.(\d+)$/
const CONFIG_TYPES: readonly PluginConfigType[] = [
  'string',
  'textarea',
  'number',
  'boolean',
  'secret',
  'select',
]

const MAX_SKILL_DIRS = 30
const MAX_COMMANDS = 30
const MAX_CONFIG_PROPERTIES = 50
const MAX_PATH_LENGTH = 256

function invalid(detail: string): never {
  throw new Error(describeError('PLUGIN_MANIFEST_INVALID', detail))
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown, field: string, limit?: number): string {
  if (typeof value !== 'string') invalid(`${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) invalid(`${field} 不能为空`)
  if (limit !== undefined && trimmed.length > limit) {
    invalid(`${field} 超过 ${limit} 个字符`)
  }
  return trimmed
}

function optionalString(value: unknown, field: string, limit?: number): string | undefined {
  if (value === undefined || value === null) return undefined
  return nonEmptyString(value, field, limit)
}

/**
 * 插件内相对路径是否安全：禁止绝对路径、`..` 穿越、反斜杠与控制字符。
 * 与技能资源路径同一套判据（zip-slip 防护）。
 */
export function isSafePluginPath(rel: string): boolean {
  if (!rel || rel.length > MAX_PATH_LENGTH) return false
  if (rel.includes('\\') || /[\u0000-\u001f]/.test(rel)) return false
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false
  return rel.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function safePath(value: unknown, field: string): string {
  const path = nonEmptyString(value, field, MAX_PATH_LENGTH)
  if (!isSafePluginPath(path)) invalid(`${field} 必须是插件目录内的相对路径`)
  return path
}

function validatePermissions(raw: unknown): PluginPermissions | undefined {
  if (raw === undefined || raw === null) return undefined
  const record = asRecord(raw)
  if (!record) invalid('permissions 必须是对象')

  for (const key of Object.keys(record)) {
    if (key !== 'workspace' && key !== 'network') {
      invalid(`permissions.${key} 不是已知的权限项（首版仅支持 workspace / network）`)
    }
  }

  const permissions: PluginPermissions = {}
  if (record.workspace !== undefined) {
    if (!Array.isArray(record.workspace)) invalid('permissions.workspace 必须是数组')
    const modes = new Set<'read' | 'write'>()
    for (const item of record.workspace) {
      if (item !== 'read' && item !== 'write') {
        invalid('permissions.workspace 只能包含 read / write')
      }
      modes.add(item)
    }
    if (modes.size > 0) {
      permissions.workspace = [...modes].sort((a, b) => (a === 'read' ? -1 : b === 'read' ? 1 : 0))
    }
  }

  if (record.network !== undefined) {
    if (!Array.isArray(record.network)) invalid('permissions.network 必须是数组')
    const domains: string[] = []
    for (const item of record.network) {
      if (typeof item !== 'string' || !item.trim()) {
        invalid('permissions.network 的每一项必须是域名')
      }
      const domain = item.trim().toLowerCase()
      if (!DOMAIN_PATTERN.test(domain)) invalid(`permissions.network 域名无效：${item}`)
      domains.push(domain)
    }
    if (domains.length > 0) permissions.network = [...new Set(domains)]
  }

  return Object.keys(permissions).length > 0 ? permissions : undefined
}

function validateConfiguration(raw: unknown): PluginConfiguration | undefined {
  if (raw === undefined || raw === null) return undefined
  const record = asRecord(raw)
  if (!record) invalid('configuration 必须是对象')
  const propertiesRaw = asRecord(record.properties)
  if (!propertiesRaw) invalid('configuration.properties 必须是对象')

  const keys = Object.keys(propertiesRaw)
  if (keys.length > MAX_CONFIG_PROPERTIES) {
    invalid(`配置字段超过 ${MAX_CONFIG_PROPERTIES} 个`)
  }

  const properties: Record<string, PluginConfigProperty> = {}
  for (const key of keys) {
    if (!CONFIG_KEY_PATTERN.test(key)) invalid(`配置字段名无效：${key}`)
    const prop = asRecord(propertiesRaw[key])
    if (!prop) invalid(`configuration.properties.${key} 必须是对象`)
    const type = prop.type
    if (typeof type !== 'string' || !CONFIG_TYPES.includes(type as PluginConfigType)) {
      invalid(`配置字段 ${key} 的 type 无效（支持 ${CONFIG_TYPES.join(' / ')}）`)
    }
    const title = nonEmptyString(prop.title, `configuration.properties.${key}.title`, 60)
    const description = optionalString(
      prop.description,
      `configuration.properties.${key}.description`,
      300,
    )
    const placeholder = optionalString(
      prop.placeholder,
      `configuration.properties.${key}.placeholder`,
      120,
    )

    const config: PluginConfigProperty = { type: type as PluginConfigType, title }
    if (description) config.description = description
    if (placeholder) config.placeholder = placeholder
    if (prop.required === true) config.required = true

    let options: string[] | undefined
    if (type === 'select') {
      if (!Array.isArray(prop.options) || prop.options.length === 0) {
        invalid(`配置字段 ${key} 为 select，必须提供非空 options`)
      }
      const values: string[] = []
      for (const option of prop.options) {
        if (typeof option !== 'string' || !option.trim()) {
          invalid(`配置字段 ${key} 的 options 只能包含非空字符串`)
        }
        values.push(option)
      }
      options = values
    }
    if (options) config.options = options

    if (prop.default !== undefined) {
      const def = prop.default
      const ok =
        (type === 'number' && typeof def === 'number' && Number.isFinite(def)) ||
        (type === 'boolean' && typeof def === 'boolean') ||
        ((type === 'string' || type === 'textarea' || type === 'secret' || type === 'select') &&
          typeof def === 'string')
      if (!ok) invalid(`配置字段 ${key} 的 default 类型与 type 不符`)
      if (type === 'secret') invalid(`配置字段 ${key} 是 secret，不能设置 default`)
      if (type === 'select' && options && !options.includes(def as string)) {
        invalid(`配置字段 ${key} 的 default 不在 options 内`)
      }
      config.default = def as string | number | boolean
    }

    properties[key] = config
  }

  return { properties }
}

function validateCommands(raw: unknown): PluginCommand[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) invalid('contributes.commands 必须是数组')
  if (raw.length > MAX_COMMANDS) invalid(`快捷指令超过 ${MAX_COMMANDS} 个`)
  const commands: PluginCommand[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    const record = asRecord(item)
    if (!record) invalid('contributes.commands 的每一项必须是对象')
    const name = nonEmptyString(record.name, 'commands.name', 32)
    if (!COMMAND_NAME_PATTERN.test(name)) {
      invalid(`快捷指令名无效：${name}（小写字母、数字、- 和 _，以字母或数字开头）`)
    }
    if (seen.has(name)) invalid(`快捷指令重名：${name}`)
    seen.add(name)
    const title = nonEmptyString(record.title, `commands.${name}.title`, 40)
    const description = optionalString(record.description, `commands.${name}.description`, 200)
    const entry = safePath(record.entry, `commands.${name}.entry`)
    commands.push({
      name,
      title,
      ...(description ? { description } : {}),
      entry,
    })
  }
  return commands.length > 0 ? commands : undefined
}

function validateContributes(raw: unknown): PluginContributes | undefined {
  if (raw === undefined || raw === null) return undefined
  const record = asRecord(raw)
  if (!record) invalid('contributes 必须是对象')
  const contributes: PluginContributes = {}

  for (const key of Object.keys(record)) {
    if (key === 'tools' || key === 'views') {
      invalid(`首版不支持 contributes.${key}（自定义工具与界面属后续阶段）`)
    }
    if (key !== 'skills' && key !== 'commands' && key !== 'mcpServers') {
      invalid(`contributes 含未知字段：${key}`)
    }
  }

  if (record.skills !== undefined) {
    if (!Array.isArray(record.skills)) invalid('contributes.skills 必须是数组')
    if (record.skills.length > MAX_SKILL_DIRS) invalid(`技能目录超过 ${MAX_SKILL_DIRS} 个`)
    const dirs = record.skills.map((item, index) => safePath(item, `contributes.skills[${index}]`))
    if (dirs.length > 0) contributes.skills = [...new Set(dirs)]
  }

  const commands = validateCommands(record.commands)
  if (commands) contributes.commands = commands

  if (record.mcpServers !== undefined) {
    contributes.mcpServers = safePath(record.mcpServers, 'contributes.mcpServers')
  }

  return Object.keys(contributes).length > 0 ? contributes : undefined
}

function validateEngines(raw: unknown): PluginEngines | undefined {
  if (raw === undefined || raw === null) return undefined
  const record = asRecord(raw)
  if (!record) invalid('engines 必须是对象')
  for (const key of Object.keys(record)) {
    if (key !== 'nioma') invalid(`engines.${key} 不是已知字段`)
  }
  if (record.nioma === undefined) return undefined
  const nioma = nonEmptyString(record.nioma, 'engines.nioma', 32)
  if (!ENGINES_PATTERN.test(nioma)) invalid('engines.nioma 只支持 >=x.y.z 格式')
  return { nioma }
}

/**
 * 校验并规范化 `plugin.json`。任何不合法处抛
 * `PLUGIN_MANIFEST_INVALID: 插件清单无效（细节）`；返回的对象是干净副本
 * （未知字段丢弃）。
 */
export function parsePluginManifest(raw: unknown): PluginManifest {
  const record = asRecord(raw)
  if (!record) invalid('清单必须是 JSON 对象')

  if (record.schemaVersion !== PLUGIN_SCHEMA_VERSION) {
    throw new Error(
      describeError(
        'PLUGIN_SCHEMA_UNSUPPORTED',
        `schemaVersion=${String(record.schemaVersion)}，当前支持 ${PLUGIN_SCHEMA_VERSION}`,
      ),
    )
  }

  const id = nonEmptyString(record.id, 'id', PLUGIN_ID_LIMIT)
  if (!ID_PATTERN.test(id)) {
    invalid('id 只能包含小写字母、数字、点、- 和 _，以字母或数字开头，长度 3-64')
  }
  const name = nonEmptyString(record.name, 'name', PLUGIN_NAME_LIMIT)
  const version = nonEmptyString(record.version, 'version', 32)
  if (!VERSION_PATTERN.test(version)) invalid('version 必须是语义化版本号（如 1.0.0）')
  const description = nonEmptyString(record.description, 'description', PLUGIN_DESCRIPTION_LIMIT)

  const manifest: PluginManifest = {
    schemaVersion: PLUGIN_SCHEMA_VERSION,
    id,
    name,
    version,
    description,
  }

  const icon = optionalString(record.icon, 'icon', MAX_PATH_LENGTH)
  if (icon !== undefined) {
    if (!isSafePluginPath(icon)) invalid('icon 必须是插件目录内的相对路径')
    manifest.icon = icon
  }

  const license = optionalString(record.license, 'license', 40)
  if (license) manifest.license = license

  const category = optionalString(record.category, 'category', 32)
  if (category) manifest.category = category

  if (record.author !== undefined && record.author !== null) {
    const author = asRecord(record.author)
    if (!author) invalid('author 必须是对象')
    const authorName = nonEmptyString(author.name, 'author.name', 60)
    const url = optionalString(author.url, 'author.url', 300)
    manifest.author = { name: authorName, ...(url ? { url } : {}) }
  }

  if (record.keywords !== undefined && record.keywords !== null) {
    if (!Array.isArray(record.keywords)) invalid('keywords 必须是字符串数组')
    if (record.keywords.length > PLUGIN_KEYWORDS_LIMIT) {
      invalid(`keywords 最多 ${PLUGIN_KEYWORDS_LIMIT} 个`)
    }
    const keywords: string[] = []
    for (const item of record.keywords) {
      if (typeof item !== 'string' || !item.trim()) invalid('keywords 只能包含非空字符串')
      const keyword = item.trim()
      if (keyword.length > PLUGIN_KEYWORD_LIMIT) invalid(`关键词超过 ${PLUGIN_KEYWORD_LIMIT} 个字符`)
      keywords.push(keyword)
    }
    if (keywords.length > 0) manifest.keywords = keywords
  }

  if (record.defaultEnabled !== undefined) {
    if (typeof record.defaultEnabled !== 'boolean') invalid('defaultEnabled 必须是布尔值')
    manifest.defaultEnabled = record.defaultEnabled
  }

  const engines = validateEngines(record.engines)
  if (engines) manifest.engines = engines

  const contributes = validateContributes(record.contributes)
  if (contributes) manifest.contributes = contributes

  const permissions = validatePermissions(record.permissions)
  if (permissions) manifest.permissions = permissions

  const configuration = validateConfiguration(record.configuration)
  if (configuration) manifest.configuration = configuration

  return manifest
}

// ---------------------------------------------------------------------------
// 命名空间与指令展开
// ---------------------------------------------------------------------------

/** FNV-1a 32 位哈希的短 base36 形式：用于长 id 的命名空间防碰撞后缀。 */
function shortHash(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(36).padStart(4, '0').slice(0, 4)
}

/**
 * 插件能力的 MCP 命名空间：小写、只含 `[a-z0-9_]`、不超过 16 字符，
 * 保证 `<namespace>__<server>` 不超过 MCP 服务器名 40 字符上限。
 */
export function pluginNamespace(pluginId: string): string {
  const slug = pluginId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const base = `plugin_${slug}`
  if (base.length <= 16) return base
  return `${base.slice(0, 11)}_${shortHash(pluginId)}`
}

/** 插件内 MCP 服务器的运行时名称（带插件命名空间，避免多插件重名）。 */
export function pluginMcpServerName(pluginId: string, serverName: string): string {
  return `${pluginNamespace(pluginId)}__${serverName}`
}

/** 插件内技能在运行时的命名空间名：`<pluginId>/<skillName>`。 */
export function pluginSkillName(pluginId: string, skillName: string): string {
  return `${pluginId}/${skillName}`
}

function parseSemver(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** `engines.nioma` 是否被当前应用版本满足；缺省视为兼容。 */
export function isNiomaVersionCompatible(engines: PluginEngines | undefined, appVersion: string): boolean {
  const range = engines?.nioma
  if (!range) return true
  const match = ENGINES_PATTERN.exec(range)
  if (!match) return false
  const required: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const current = parseSemver(appVersion)
  if (!current) return false
  for (let index = 0; index < 3; index += 1) {
    const left = current[index] ?? 0
    const right = required[index] ?? 0
    if (left !== right) return left > right
  }
  return true
}

/**
 * 把快捷指令模板与用户参数合成提示词：`$ARGUMENTS` 全量替换为参数；
 * 模板没有占位符而参数非空时，把参数附在末尾。
 */
export function renderPluginCommandText(template: string, args: string): string {
  const trimmedArgs = args.trim()
  if (template.includes('$ARGUMENTS')) {
    return template.split('$ARGUMENTS').join(trimmedArgs)
  }
  if (!trimmedArgs) return template
  return `${template.trimEnd()}\n\n${trimmedArgs}`
}

/**
 * 解析用户输入是否为快捷指令调用：`/name 参数…` → `{ name, args }`。
 * `/` 后必须紧跟合法指令名，否则不算调用。
 */
export function parsePluginCommandInvocation(
  input: string,
): { name: string; args: string } | null {
  const match = /^\/([a-z0-9][a-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(input.trim())
  if (!match) return null
  const name = match[1]
  if (!name) return null
  return { name, args: (match[2] ?? '').trim() }
}

export interface PluginPermissionItem {
  kind: 'read' | 'write' | 'network'
  /** 简短中文说明，导入预览与详情共用。 */
  label: string
  detail?: string
}

/** 权限声明 → 展示条目（导入预览、插件详情的「权限」页共用一份文案）。 */
export function describePluginPermissions(permissions: PluginPermissions | undefined): PluginPermissionItem[] {
  if (!permissions) return []
  const items: PluginPermissionItem[] = []
  const workspace = permissions.workspace ?? []
  if (workspace.includes('read')) items.push({ kind: 'read', label: '读取项目文件' })
  if (workspace.includes('write')) items.push({ kind: 'write', label: '写入项目文件' })
  const network = permissions.network ?? []
  if (network.length > 0) {
    items.push({ kind: 'network', label: '访问外部网络', detail: network.join('、') })
  }
  return items
}
