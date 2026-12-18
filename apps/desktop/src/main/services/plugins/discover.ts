import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describeError, parsePluginManifest } from '@nioma/protocol'
import type { PluginDiscoveredSource } from '@nioma/protocol'

export interface DiscoverProject {
  id: string
  name: string
  root: string
}

/** 最多列出的候选目录数：项目目录被误指到很大目录时不至于扫全盘。 */
export const DISCOVER_MAX_SOURCES = 50

type LooseManifest = PluginDiscoveredSource['manifest']

/** 校验失败时从原始 JSON 尽力提取展示字段（可能是非法类型，只取字符串）。 */
function looseSummary(dirName: string, raw: unknown): LooseManifest {
  const record =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  const pick = (key: string, fallback = ''): string => {
    const value = record[key]
    return typeof value === 'string' ? value.trim() : fallback
  }
  return {
    id: pick('id', `plugins/${dirName}`),
    name: pick('name', dirName),
    version: pick('version'),
    description: pick('description'),
  }
}

/**
 * 扫描各项目的 `plugins/<dir>/plugin.json`，找出可导入的插件目录。
 *
 * 只做只读发现：目录没有 plugin.json 时跳过（不是插件目录）；有 plugin.json
 * 但解析 / 清单校验失败时仍列出来并带 `problem`，让用户看见 Agent 生成的
 * 插件到底哪里不对，而不是静默消失。真正导入仍要经过 previewImport 的校验
 * 与用户确认，这里不做落盘。
 */
export function discoverProjectPlugins(
  projects: readonly DiscoverProject[],
): PluginDiscoveredSource[] {
  const found: PluginDiscoveredSource[] = []
  const seen = new Set<string>()

  for (const project of projects) {
    if (found.length >= DISCOVER_MAX_SOURCES) break
    const pluginsRoot = join(project.root, 'plugins')
    let entries
    try {
      entries = readdirSync(pluginsRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (found.length >= DISCOVER_MAX_SOURCES) break
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const dir = join(pluginsRoot, entry.name)
      if (seen.has(dir)) continue
      const manifestPath = join(dir, 'plugin.json')
      try {
        if (!statSync(manifestPath).isFile()) continue
      } catch {
        continue
      }

      let raw: unknown
      try {
        raw = JSON.parse(readFileSync(manifestPath, 'utf8'))
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause)
        seen.add(dir)
        found.push({
          path: dir,
          projectId: project.id,
          projectName: project.name,
          relativePath: `plugins/${entry.name}`,
          manifest: { id: `plugins/${entry.name}`, name: entry.name, version: '', description: '' },
          problem: describeError('PLUGIN_MANIFEST_INVALID', `plugin.json 不是合法 JSON：${message}`),
        })
        continue
      }

      try {
        const manifest = parsePluginManifest(raw)
        seen.add(dir)
        found.push({
          path: dir,
          projectId: project.id,
          projectName: project.name,
          relativePath: `plugins/${entry.name}`,
          manifest: {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            description: manifest.description,
          },
        })
      } catch (cause) {
        seen.add(dir)
        found.push({
          path: dir,
          projectId: project.id,
          projectName: project.name,
          relativePath: `plugins/${entry.name}`,
          manifest: looseSummary(entry.name, raw),
          problem: cause instanceof Error ? cause.message : String(cause),
        })
      }
    }
  }

  return found.sort(
    (a, b) =>
      a.projectName.localeCompare(b.projectName) || a.relativePath.localeCompare(b.relativePath),
  )
}
