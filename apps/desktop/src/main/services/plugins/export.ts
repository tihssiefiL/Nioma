/**
 * 插件导出：按白名单重新打包 `.nioma-plugin`，绝不直接压缩运行目录。
 *
 * 只包含：plugin.json、README.md、LICENSE、图标、contributes 引用的技能
 * 目录、指令 entry、MCP 声明文件与 assets/ 目录；不包含 configs、配置值、
 * secret、日志或 data/ 运行数据。
 */
import { PLUGIN_FILE_EXTENSION, PLUGIN_MANIFEST_FILE } from '@nioma/protocol'
import type { PluginManifest } from '@nioma/protocol'
import { zipSync } from 'fflate'
import { isSkippedSkillResource } from '../skill-store'
import type { ValidatedPluginPackage } from './validator'

const ARCHIVE_NAME_LIMIT = 60
const TOP_LEVEL_EXTRA_FILES = new Set(['readme.md', 'license', 'license.md', 'license.txt'])

/** 去掉文件名非法字符、空白压成 `-`、截断 60 字符；空则用插件 id。 */
export function sanitizePluginFileName(name: string, fallbackId: string): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, ARCHIVE_NAME_LIMIT)
  return cleaned.length > 0 ? cleaned : fallbackId
}

/** 导出文件名：`<名称>-<版本>.nioma-plugin`。 */
export function pluginArchiveFileName(
  manifest: Pick<PluginManifest, 'id' | 'name' | 'version'>,
): string {
  const base = sanitizePluginFileName(manifest.name, manifest.id)
  return `${base}-${manifest.version}${PLUGIN_FILE_EXTENSION}`
}

/**
 * 白名单重新打包当前版本的插件内容。未知顶层条目、配置目录与运行数据
 * 不会进入压缩包；技能/资源目录内跳过构建产物（`isSkippedSkillResource`）。
 */
export function buildPluginArchive(pkg: ValidatedPluginPackage): {
  fileName: string
  data: Uint8Array
} {
  const selected = new Map<string, Uint8Array>()
  const add = (rel: string): void => {
    const bytes = pkg.files.get(rel)
    if (bytes) selected.set(rel, bytes)
  }
  const addTree = (dir: string): void => {
    const prefix = `${dir}/`
    for (const rel of pkg.files.keys()) {
      if (!rel.startsWith(prefix)) continue
      if (isSkippedSkillResource(rel)) continue
      add(rel)
    }
  }

  add(PLUGIN_MANIFEST_FILE)
  for (const rel of pkg.files.keys()) {
    if (rel.includes('/')) continue
    if (TOP_LEVEL_EXTRA_FILES.has(rel.toLowerCase())) add(rel)
  }
  const manifest = pkg.manifest
  if (manifest.icon) add(manifest.icon)
  for (const dir of manifest.contributes?.skills ?? []) addTree(dir)
  for (const command of manifest.contributes?.commands ?? []) add(command.entry)
  if (manifest.contributes?.mcpServers) add(manifest.contributes.mcpServers)
  addTree('assets')

  const entries: Record<string, Uint8Array> = {}
  for (const rel of [...selected.keys()].sort((a, b) => a.localeCompare(b))) {
    const bytes = selected.get(rel)
    if (bytes) entries[rel] = bytes
  }
  const data = zipSync(entries, { level: 6 })
  return { fileName: pluginArchiveFileName(manifest), data }
}
