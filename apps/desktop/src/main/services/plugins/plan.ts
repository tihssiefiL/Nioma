/**
 * 运行计划：把本次会话生效的插件能力展开为命名空间化的技能、受控 MCP
 * 服务器与快捷指令。Chat 模式返回空计划。
 */
import { resolve } from 'node:path'
import {
  emptyPluginRunPlan,
  pluginMcpServerName,
  validateMcpServerConfig,
} from '@nioma/protocol'
import type {
  McpServerConfig,
  PluginRunConfigEntry,
  PluginRunPlan,
  PluginRunPlanInput,
  PluginStatus,
  SkillMeta,
} from '@nioma/protocol'
import { isSkippedSkillResource } from '../skill-store'
import { asRecord, decodePluginText, type ValidatedPluginPackage } from './validator'

/** 技能资源清单沿用技能库上限（只列前 50 个，排序稳定）。 */
const SKILL_RESOURCE_LIST_MAX = 50
const CONFIG_REFERENCE_PATTERN = /\$\{config\.([A-Za-z][A-Za-z0-9_]{0,47})\}/g

export interface PluginRunCandidate {
  id: string
  name: string
  version: string
  /** 全局启用态（项目覆盖与会话指定在此基础上求值）。 */
  enabled: boolean
  projects: Record<string, boolean>
  status: PluginStatus
  /** 插件内容目录的绝对路径（技能 location 基于它）。 */
  contentDir: string
  pkg: ValidatedPluginPackage
  /** 非敏感配置值（已回退 default）。 */
  configValues: Record<string, string | number | boolean>
  /** 读取敏感配置值；缺失返回 null。 */
  getSecret: (key: string) => string | null
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function listSkillResources(pkg: ValidatedPluginPackage, skillDir: string): string[] {
  const prefix = `${skillDir}/`
  const out: string[] = []
  for (const rel of pkg.files.keys()) {
    if (!rel.startsWith(prefix)) continue
    const inner = rel.slice(prefix.length)
    if (inner === 'SKILL.md') continue
    if (isSkippedSkillResource(inner)) continue
    out.push(inner)
  }
  out.sort((a, b) => a.localeCompare(b))
  return out.slice(0, SKILL_RESOURCE_LIST_MAX)
}

function replaceConfigReferences(
  value: string,
  resolver: (key: string) => string | null,
): { text: string; missing?: string } {
  let missing: string | undefined
  const text = value.replace(CONFIG_REFERENCE_PATTERN, (match: string, key: string) => {
    const resolved = resolver(key)
    if (resolved === null) {
      if (missing === undefined) missing = key
      return match
    }
    return resolved
  })
  return missing === undefined ? { text } : { text, missing }
}

interface RawSubstitution {
  raw?: Record<string, unknown>
  missingKey?: string
}

/** 对 MCP 原始配置做 `${config.<key>}` 替换（range: command/args/env/url/headers/cwd）。 */
function substituteMcpRaw(
  raw: Record<string, unknown>,
  resolver: (key: string) => string | null,
): RawSubstitution {
  const next: Record<string, unknown> = { ...raw }
  let missingKey: string | undefined
  const replaceValue = (value: unknown): unknown => {
    if (typeof value !== 'string') return value
    const { text, missing } = replaceConfigReferences(value, resolver)
    if (missing !== undefined && missingKey === undefined) missingKey = missing
    return text
  }

  if (hasOwn(raw, 'command')) next.command = replaceValue(raw.command)
  if (hasOwn(raw, 'url')) next.url = replaceValue(raw.url)
  if (hasOwn(raw, 'cwd')) next.cwd = replaceValue(raw.cwd)
  if (Array.isArray(raw.args)) next.args = raw.args.map((item) => replaceValue(item))
  for (const field of ['env', 'headers'] as const) {
    const record = asRecord(raw[field])
    if (!record) continue
    const replaced: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(record)) {
      replaced[key] = replaceValue(value)
    }
    next[field] = replaced
  }

  return missingKey === undefined ? { raw: next } : { missingKey }
}

function makeConfigResolver(candidate: PluginRunCandidate): (key: string) => string | null {
  const properties = candidate.pkg.manifest.configuration?.properties ?? {}
  return (key: string): string | null => {
    if (!hasOwn(properties, key)) return null
    const prop = properties[key]
    if (!prop) return null
    if (prop.type === 'secret') {
      const value = candidate.getSecret(key)
      return value === null || value === '' ? null : value
    }
    const value = candidate.configValues[key]
    if (value === undefined) return null
    if (typeof value === 'string' && value.trim() === '') return null
    if (typeof value === 'number' && !Number.isFinite(value)) return null
    return String(value)
  }
}

/**
 * 求一个插件是否在本次会话生效：
 * 全局 enabled → 项目覆盖（`projects[projectId]`）→ 会话显式指定（生效）。
 */
export function isPluginActiveForRun(
  input: Pick<PluginRunPlanInput, 'projectId' | 'sessionPlugins'>,
  candidate: Pick<PluginRunCandidate, 'id' | 'enabled' | 'projects'>,
): boolean {
  let active = candidate.enabled
  if (input.projectId && hasOwn(candidate.projects, input.projectId)) {
    active = candidate.projects[input.projectId] === true
  }
  if (input.sessionPlugins?.includes(candidate.id)) active = true
  return active
}

/**
 * 展开运行计划：chat 模式空计划；error / incompatible 跳过；unconfigured 仍
 * 生效（MCP 服务器里引用了缺失配置的只跳过该服务器并写 warning）。
 */
export function resolvePluginRunPlan(
  input: PluginRunPlanInput,
  candidates: readonly PluginRunCandidate[],
): PluginRunPlan {
  const plan = emptyPluginRunPlan()
  if (!input || input.mode !== 'agent') return plan

  const seenMcpNames = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.status === 'error' || candidate.status === 'incompatible') continue
    if (!isPluginActiveForRun(input, candidate)) continue

    plan.plugins.push({ id: candidate.id, name: candidate.name, version: candidate.version })
    for (const warning of candidate.pkg.warnings) {
      plan.warnings.push(`插件「${candidate.name}」：${warning}`)
    }

    for (const skill of candidate.pkg.skills) {
      const resources = listSkillResources(candidate.pkg, skill.dir)
      const meta: SkillMeta = {
        name: skill.namespaced,
        description: skill.description,
        location: resolve(candidate.contentDir, skill.dir, 'SKILL.md'),
        source: 'plugin',
        pluginId: candidate.id,
        ...(skill.category ? { category: skill.category } : {}),
        ...(skill.tags && skill.tags.length > 0 ? { tags: [...skill.tags] } : {}),
        ...(resources.length > 0 ? { resources } : {}),
      }
      plan.skills.push(meta)
    }

    for (const command of candidate.pkg.manifest.contributes?.commands ?? []) {
      const bytes = candidate.pkg.files.get(command.entry)
      if (!bytes) {
        plan.warnings.push(
          `插件「${candidate.name}」的指令 ${command.name} 文件缺失：${command.entry}`,
        )
        continue
      }
      plan.commands.push({
        pluginId: candidate.id,
        pluginName: candidate.name,
        name: command.name,
        title: command.title,
        ...(command.description ? { description: command.description } : {}),
        content: decodePluginText(bytes),
      })
    }

    // 非敏感配置值进运行上下文：让技能与指令按用户在插件中心保存的配置执行
    // （secret 永远不进这里，只用于 MCP 的 ${config.key} 替换）。
    const configEntries: PluginRunConfigEntry[] = []
    for (const [key, prop] of Object.entries(
      candidate.pkg.manifest.configuration?.properties ?? {},
    )) {
      if (prop.type === 'secret') continue
      const value = candidate.configValues[key]
      if (value === undefined) continue
      if (typeof value === 'string' && value.trim() === '') continue
      configEntries.push({ key, title: prop.title, value })
    }
    if (configEntries.length > 0) {
      plan.configs.push({
        pluginId: candidate.id,
        pluginName: candidate.name,
        entries: configEntries,
      })
    }

    const resolver = makeConfigResolver(candidate)
    for (const server of candidate.pkg.mcpServers) {
      const substituted = substituteMcpRaw(server.raw, resolver)
      if (!substituted.raw) {
        plan.warnings.push(
          `插件「${candidate.name}」的 MCP 服务器 ${server.name} 缺少配置项 config.${substituted.missingKey}，已跳过`,
        )
        continue
      }
      const serverName = pluginMcpServerName(candidate.id, server.name)
      if (seenMcpNames.has(serverName)) {
        plan.warnings.push(`MCP 服务器名冲突，已跳过：${serverName}`)
        continue
      }
      let validated: McpServerConfig
      try {
        validated = validateMcpServerConfig({
          ...substituted.raw,
          name: serverName,
          enabled: true,
        })
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        plan.warnings.push(
          `插件「${candidate.name}」的 MCP 服务器 ${server.name} 配置无效：${message}，已跳过`,
        )
        continue
      }
      seenMcpNames.add(serverName)
      plan.mcpServers.push({ ...validated, name: serverName, enabled: true })
    }
  }

  return plan
}
