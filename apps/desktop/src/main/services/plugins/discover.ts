import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parsePluginManifest } from '@nioma/protocol'
import type { PluginDiscoveredSource } from '@nioma/protocol'

export interface DiscoverProject {
  id: string
  name: string
  root: string
}

/** 最多列出的候选目录数：项目目录被误指到很大目录时不至于扫全盘。 */
export const DISCOVER_MAX_SOURCES = 50

/**
 * 扫描各项目的 `plugins/<dir>/plugin.json`，找出可导入的插件目录。
 *
 * 只做只读发现：目录不是合法插件（无 plugin.json、清单校验失败）就静默跳过；
 * 真正导入仍要经过 previewImport 的校验与用户确认，这里不做落盘。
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
      let manifest: ReturnType<typeof parsePluginManifest>
      try {
        manifest = parsePluginManifest(
          JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')),
        )
      } catch {
        continue
      }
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
    }
  }

  return found.sort(
    (a, b) => a.projectName.localeCompare(b.projectName) || a.relativePath.localeCompare(b.relativePath),
  )
}
