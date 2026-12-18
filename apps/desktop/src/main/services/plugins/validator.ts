/**
 * 插件内容校验：清单解析、contributes 引用文件、MCP 声明与图标。
 *
 * 输入是已读入内存的「插件包」（相对路径 → 字节）与目录导入时发现的
 * 越界符号链接集合；zip 与目录两条导入路径共用同一套校验，保证预览、
 * 安装与运行计划看到的规则一致。
 */
import {
  PLUGIN_MANIFEST_FILE,
  describeError,
  describeMcpServer,
  parsePluginManifest,
  pluginSkillName,
  validateMcpServerConfig,
} from '@nioma/protocol'
import type {
  McpServerConfig,
  PluginCapabilitySummary,
  PluginCommand,
  PluginManifest,
  PluginMcpServerSummary,
} from '@nioma/protocol'
import { isSkippedSkillResource, parseSkillMarkdown } from '../skill-store'

/** zip 防炸弹上限：条目数、单文件、解压总量、容器本身（插件含图标/资源，比技能宽）。 */
export const PLUGIN_ZIP_MAX_ENTRIES = 300
export const PLUGIN_ZIP_MAX_FILE_BYTES = 2 * 1024 * 1024
export const PLUGIN_ZIP_MAX_TOTAL_BYTES = 10 * 1024 * 1024
export const PLUGIN_ZIP_MAX_COMPRESSED_BYTES = 5 * 1024 * 1024
/** 目录导入递归深度上限（插件根为第 0 层）。 */
export const PLUGIN_DIR_MAX_DEPTH = 8

export const PLUGIN_ICON_MAX_BYTES = 512 * 1024
export const PLUGIN_COMMAND_MAX_BYTES = 64 * 1024
/** 插件声明的 MCP 服务器名：保证命名空间拼接后仍满足 MCP 名称 40 字符上限。 */
export const PLUGIN_MCP_SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,21}$/

const ICON_EXTENSION_PATTERN = /\.(?:png|jpe?g|svg|webp)$/
const CONFIG_REFERENCE_PATTERN = /\$\{config\.([A-Za-z][A-Za-z0-9_]{0,47})\}/g

export interface ValidatedPluginSkill {
  /** 技能目录相对插件根的路径。 */
  dir: string
  name: string
  namespaced: string
  description: string
  category?: string
  tags?: string[]
}

export interface ValidatedPluginMcpServer {
  /** 插件内声明的服务器名（未加命名空间）。 */
  name: string
  /** 规范化后的配置（用于预览摘要与运行计划校验）。 */
  config: McpServerConfig
  /** 原始配置对象：运行计划先做 `${config.key}` 替换再重新校验。 */
  raw: Record<string, unknown>
}

export interface ValidatedPluginPackage {
  manifest: PluginManifest
  /** 全部文件（相对路径 → 字节）；保留未声明的顶层条目。 */
  files: Map<string, Uint8Array>
  fileCount: number
  totalBytes: number
  capabilities: PluginCapabilitySummary
  /** 非致命问题（未声明的配置引用、图标缺失等）。 */
  warnings: string[]
  hasSecrets: boolean
  skills: ValidatedPluginSkill[]
  mcpServers: ValidatedPluginMcpServer[]
  /** 目录导入时发现的、指向插件目录外的符号链接（不得读取或跟随）。 */
  unsafePaths: Set<string>
}

export function emptyCapabilities(): PluginCapabilitySummary {
  return { skills: [], commands: [], mcpServers: [] }
}

export function decodePluginText(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('utf8')
}

/** 宽松对象判据：只接受普通对象（排除数组与 null）。 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * 构建/系统派生物不参与插件内容：与技能资源同一张跳过表，另加版本库与
 * macOS 压缩产生的 `__MACOSX`。跳过项既不落盘、也不计入 fileCount。
 */
export function isSkippedPluginEntry(rel: string): boolean {
  if (isSkippedSkillResource(rel)) return true
  const segments = rel.split('/')
  return segments.some((segment) => segment === '__MACOSX' || segment === '.svn' || segment === '.hg')
}

/**
 * 扫描 MCP 原始配置中 `${config.<key>}` 的引用（command、args、env、url、headers、cwd）。
 * 返回去重后的 key 列表。
 */
export function collectMcpConfigReferences(raw: Record<string, unknown>): string[] {
  const keys = new Set<string>()
  const scan = (value: unknown): void => {
    if (typeof value !== 'string') return
    for (const match of value.matchAll(CONFIG_REFERENCE_PATTERN)) {
      const key = match[1]
      if (key) keys.add(key)
    }
  }

  for (const field of ['command', 'url', 'cwd']) scan(raw[field])
  if (Array.isArray(raw.args)) {
    for (const item of raw.args) scan(item)
  }
  for (const field of ['env', 'headers']) {
    const record = asRecord(raw[field])
    if (!record) continue
    for (const value of Object.values(record)) scan(value)
  }
  return [...keys]
}

function requireFile(
  files: Map<string, Uint8Array>,
  unsafePaths: Set<string>,
  rel: string,
): Uint8Array {
  if (unsafePaths.has(rel)) {
    throw new Error(describeError('PLUGIN_PATH_INVALID', rel))
  }
  const bytes = files.get(rel)
  if (!bytes) throw new Error(describeError('PLUGIN_FILE_MISSING', rel))
  return bytes
}

/**
 * 校验插件包内容：根已有 plugin.json（files 中），其余按清单声明逐项检查。
 * 任何不合法处抛 `CODE: 中文说明`。
 */
export function validatePluginPackage(
  files: Map<string, Uint8Array>,
  unsafePaths: Set<string> = new Set(),
): ValidatedPluginPackage {
  if (unsafePaths.has(PLUGIN_MANIFEST_FILE)) {
    throw new Error(describeError('PLUGIN_PATH_INVALID', PLUGIN_MANIFEST_FILE))
  }
  const manifestBytes = files.get(PLUGIN_MANIFEST_FILE)
  if (!manifestBytes) {
    throw new Error(describeError('PLUGIN_ZIP_INVALID', '根目录缺少 plugin.json'))
  }

  let parsedManifest: unknown
  try {
    parsedManifest = JSON.parse(decodePluginText(manifestBytes))
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(describeError('PLUGIN_MANIFEST_INVALID', `plugin.json 不是合法 JSON：${message}`))
  }
  const manifest = parsePluginManifest(parsedManifest)

  const warnings: string[] = []
  const properties = manifest.configuration?.properties ?? {}

  // 图标：声明时校验类型与大小；缺失只告警（不阻断），越界符号链接拒绝。
  if (manifest.icon) {
    if (unsafePaths.has(manifest.icon)) {
      throw new Error(describeError('PLUGIN_PATH_INVALID', manifest.icon))
    }
    const iconBytes = files.get(manifest.icon)
    if (!iconBytes) {
      warnings.push(`图标文件不存在：${manifest.icon}`)
    } else if (!ICON_EXTENSION_PATTERN.test(manifest.icon.toLowerCase())) {
      throw new Error(
        describeError('PLUGIN_MANIFEST_INVALID', `icon 仅支持 png/jpg/svg/webp：${manifest.icon}`),
      )
    } else if (iconBytes.length > PLUGIN_ICON_MAX_BYTES) {
      throw new Error(
        describeError('PLUGIN_ZIP_TOO_LARGE', `图标超过 512 KB：${manifest.icon}`),
      )
    }
  }

  // 技能：目录必须含 SKILL.md，frontmatter 需有 name 与 description。
  const skills: ValidatedPluginSkill[] = []
  for (const dir of manifest.contributes?.skills ?? []) {
    const skillFile = `${dir}/SKILL.md`
    if (unsafePaths.has(dir) || unsafePaths.has(skillFile)) {
      throw new Error(describeError('PLUGIN_PATH_INVALID', dir))
    }
    const bytes = files.get(skillFile)
    if (!bytes) throw new Error(describeError('PLUGIN_FILE_MISSING', skillFile))
    const parsed = parseSkillMarkdown(decodePluginText(bytes), skillFile)
    if (!parsed) {
      throw new Error(describeError('SKILL_IMPORT_PARSE', `${skillFile} 需要合法 frontmatter`))
    }
    const name = parsed.meta.name.trim()
    const description = parsed.meta.description.trim()
    if (!name || !description) {
      throw new Error(
        describeError('SKILL_IMPORT_PARSE', `${skillFile} 的 frontmatter 需要 name 与 description`),
      )
    }
    skills.push({
      dir,
      name,
      namespaced: pluginSkillName(manifest.id, name),
      description,
      ...(parsed.meta.category ? { category: parsed.meta.category } : {}),
      ...(parsed.meta.tags && parsed.meta.tags.length > 0 ? { tags: parsed.meta.tags } : {}),
    })
  }

  // 快捷指令：entry 文件必须存在且 ≤ 64 KB。
  for (const command of manifest.contributes?.commands ?? []) {
    const bytes = requireFile(files, unsafePaths, command.entry)
    if (bytes.length > PLUGIN_COMMAND_MAX_BYTES) {
      throw new Error(
        describeError('PLUGIN_ZIP_TOO_LARGE', `指令文件 ${command.entry} 超过 64 KB`),
      )
    }
  }

  // MCP 服务声明文件：标准 mcpServers 形态，每个服务器依次校验。
  const mcpServers: ValidatedPluginMcpServer[] = []
  const mcpSummaries: PluginMcpServerSummary[] = []
  const mcpPath = manifest.contributes?.mcpServers
  if (mcpPath) {
    const bytes = requireFile(files, unsafePaths, mcpPath)
    let parsed: unknown
    try {
      parsed = JSON.parse(decodePluginText(bytes))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(describeError('PLUGIN_MANIFEST_INVALID', `${mcpPath} 不是合法 JSON：${message}`))
    }
    const root = asRecord(parsed)
    const rawServers = root ? asRecord(root.mcpServers) : null
    if (!rawServers) {
      throw new Error(
        describeError('PLUGIN_MANIFEST_INVALID', `${mcpPath} 需要 { "mcpServers": { … } } 形态`),
      )
    }
    for (const [name, rawConfig] of Object.entries(rawServers)) {
      if (!PLUGIN_MCP_SERVER_NAME_PATTERN.test(name)) {
        throw new Error(
          describeError(
            'PLUGIN_MANIFEST_INVALID',
            `MCP 服务器名无效：${name}（小写字母、数字、- 和 _，最多 22 字符）`,
          ),
        )
      }
      const rawRecord = asRecord(rawConfig)
      if (!rawRecord) {
        throw new Error(describeError('PLUGIN_MANIFEST_INVALID', `MCP 服务器 ${name} 配置必须是对象`))
      }
      let config: McpServerConfig
      try {
        config = validateMcpServerConfig(rawRecord, name)
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        throw new Error(
          describeError('PLUGIN_MANIFEST_INVALID', `MCP 服务器 ${name} 配置无效：${message}`),
        )
      }
      mcpServers.push({ name, config, raw: { ...rawRecord } })
      mcpSummaries.push({
        name,
        transport: config.transport,
        summary: describeMcpServer(config),
        ...(config.description ? { description: config.description } : {}),
      })
      for (const key of collectMcpConfigReferences(rawRecord)) {
        if (!hasOwn(properties, key)) {
          warnings.push(`MCP 服务器 ${name} 引用了未声明的配置项 config.${key}`)
        }
      }
    }
  }

  const commands: PluginCommand[] = (manifest.contributes?.commands ?? []).map((command) => ({
    ...command,
  }))
  const capabilities: PluginCapabilitySummary = {
    skills: skills.map((skill) => ({
      name: skill.name,
      namespaced: skill.namespaced,
      description: skill.description,
    })),
    commands,
    mcpServers: mcpSummaries,
  }

  let totalBytes = 0
  for (const bytes of files.values()) totalBytes += bytes.length
  const hasSecrets = Object.keys(properties).some((key) => {
    const prop = properties[key]
    return prop?.type === 'secret'
  })

  return {
    manifest,
    files,
    fileCount: files.size,
    totalBytes,
    capabilities,
    warnings,
    hasSecrets,
    skills,
    mcpServers,
    unsafePaths,
  }
}
