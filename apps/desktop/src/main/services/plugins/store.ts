/**
 * 插件注册表与存储路径。
 *
 * 存储布局（`<pluginsDir>`，缺省 `~/.nioma/plugins`）：
 * - `installed/<pluginId>/<version>/`：安装的插件内容（每版本一个目录）
 * - `staging/`：安装临时目录
 * - `configs/<pluginId>.json`：非敏感配置值 `{ version: 1, values }`
 * - `registry.json`：安装与启用状态；内置插件只持久化 enabled / projects 覆盖
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonFileAtomic } from '../../storage/safe-file'
import { asRecord } from './validator'
import { compareSemver } from './import'

export const PLUGIN_REGISTRY_FILE = 'registry.json'
/** 与清单校验的 ID 规则一致，用于防止手工编辑注册表造成路径穿越。 */
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/

export interface PluginInstalledRecord {
  source: 'local' | 'marketplace'
  enabled: boolean
  activeVersion: string
  installedVersions: string[]
  installedAt: number
  updatedAt: number
  /** 项目级覆盖：projectId → 是否启用；缺省跟随全局。 */
  projects?: Record<string, boolean>
}

export interface PluginBuiltinOverride {
  enabled?: boolean
  projects?: Record<string, boolean>
}

export interface PluginRegistryData {
  installed: Record<string, PluginInstalledRecord>
  builtins: Record<string, PluginBuiltinOverride>
}

export interface PluginRegistryRead {
  data: PluginRegistryData
  /** 非致命读取问题（忽略非法条目等），供快照展示。 */
  errors: string[]
  /** 文件整体无法解析：此时拒绝写入以免覆盖用户数据。 */
  broken: boolean
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_PATTERN.test(id)
}

export function pluginConfigFilePath(pluginsDir: string, pluginId: string): string {
  return join(pluginsDir, 'configs', `${pluginId}.json`)
}

function emptyData(): PluginRegistryData {
  return { installed: {}, builtins: {} }
}

function sanitizeProjects(raw: unknown): Record<string, boolean> | undefined {
  const record = asRecord(raw)
  if (!record) return undefined
  const out: Record<string, boolean> = {}
  for (const [key, value] of Object.entries(record)) {
    if (!key || typeof value !== 'boolean') continue
    out[key] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export class PluginRegistry {
  constructor(readonly filePath: string) {}

  read(): PluginRegistryRead {
    if (!existsSync(this.filePath)) {
      return { data: emptyData(), errors: [], broken: false }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      return {
        data: emptyData(),
        errors: [`插件注册表读取失败：${message}`],
        broken: true,
      }
    }
    const root = asRecord(parsed)
    if (!root) {
      return {
        data: emptyData(),
        errors: ['插件注册表读取失败：文件内容不是对象'],
        broken: true,
      }
    }

    const errors: string[] = []
    const installed: Record<string, PluginInstalledRecord> = {}
    if (root.installed !== undefined) {
      const rawInstalled = asRecord(root.installed)
      if (!rawInstalled) {
        errors.push('插件注册表 installed 字段无效，已忽略')
      } else {
        for (const [id, raw] of Object.entries(rawInstalled)) {
          if (!isValidPluginId(id)) {
            errors.push(`插件注册表含非法插件 id：${id}`)
            continue
          }
          const entry = asRecord(raw)
          if (!entry) {
            errors.push(`插件注册表条目无效：${id}`)
            continue
          }
          const activeVersion =
            typeof entry.activeVersion === 'string' ? entry.activeVersion.trim() : ''
          if (!activeVersion) {
            errors.push(`插件注册表条目缺少 activeVersion：${id}`)
            continue
          }
          const versions = new Set<string>()
          if (Array.isArray(entry.installedVersions)) {
            for (const item of entry.installedVersions) {
              if (typeof item === 'string' && item.trim()) versions.add(item.trim())
            }
          }
          versions.add(activeVersion)
          const projects = sanitizeProjects(entry.projects)
          installed[id] = {
            source: entry.source === 'marketplace' ? 'marketplace' : 'local',
            enabled: typeof entry.enabled === 'boolean' ? entry.enabled : true,
            activeVersion,
            installedVersions: [...versions].sort(compareSemver),
            installedAt:
              typeof entry.installedAt === 'number' && Number.isFinite(entry.installedAt)
                ? entry.installedAt
                : 0,
            updatedAt:
              typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
                ? entry.updatedAt
                : 0,
            ...(projects ? { projects } : {}),
          }
        }
      }
    }

    const builtins: Record<string, PluginBuiltinOverride> = {}
    if (root.builtins !== undefined) {
      const rawBuiltins = asRecord(root.builtins)
      if (!rawBuiltins) {
        errors.push('插件注册表 builtins 字段无效，已忽略')
      } else {
        for (const [id, raw] of Object.entries(rawBuiltins)) {
          if (!isValidPluginId(id)) {
            errors.push(`插件注册表含非法内置插件 id：${id}`)
            continue
          }
          const entry = asRecord(raw)
          if (!entry) {
            errors.push(`内置插件覆盖无效：${id}`)
            continue
          }
          const override: PluginBuiltinOverride = {}
          if (typeof entry.enabled === 'boolean') override.enabled = entry.enabled
          const projects = sanitizeProjects(entry.projects)
          if (projects) override.projects = projects
          if (override.enabled !== undefined || override.projects) builtins[id] = override
        }
      }
    }

    return { data: { installed, builtins }, errors, broken: false }
  }

  write(data: PluginRegistryData): void {
    writeJsonFileAtomic(this.filePath, {
      version: 1,
      installed: data.installed,
      ...(Object.keys(data.builtins).length > 0 ? { builtins: data.builtins } : {}),
    })
  }
}
