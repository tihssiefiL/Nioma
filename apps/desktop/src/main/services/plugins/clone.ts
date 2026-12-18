import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { unzipSync } from 'fflate'
import {
  describeError,
  isSafePluginPath,
  parsePluginManifest,
  PLUGIN_NAME_LIMIT,
} from '@nioma/protocol'
import type { PluginCloneResult, PluginManifest } from '@nioma/protocol'

export const CLONE_MAX_ENTRIES = 300
export const CLONE_MAX_FILE_BYTES = 2 * 1024 * 1024
export const CLONE_MAX_TOTAL_BYTES = 10 * 1024 * 1024

export interface ClonePluginArchiveInput {
  /** `PluginManager.exportArchive(id).data` 的白名单 zip 字节。 */
  archive: Uint8Array
  sourceId: string
  projectId: string
  projectRoot: string
  /** 已占用的插件 id（内置 + 已安装）：本地副本 id 不能与之冲突。 */
  takenIds: readonly string[]
}

/** 取插件 id 的末段做 slug（`com.nioma.code-review` → `code-review`）。 */
export function pluginIdSlug(id: string): string {
  const last = id.split('.').pop() ?? id
  const slug = last
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || 'plugin'
}

/** 分配不冲突的本地插件 id：`local.<slug>`，冲突时追加 `-2`、`-3`… */
export function allocateLocalPluginId(sourceId: string, takenIds: readonly string[]): string {
  const taken = new Set(takenIds)
  const base = `local.${pluginIdSlug(sourceId)}`
  if (!taken.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  throw new Error(describeError('PLUGIN_MANIFEST_INVALID', '无法分配本地插件 id'))
}

function uniqueDirName(pluginsRoot: string, base: string): string {
  if (!existsSync(join(pluginsRoot, base))) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!existsSync(join(pluginsRoot, candidate))) return candidate
  }
  throw new Error(describeError('PLUGIN_MANIFEST_INVALID', '无法分配插件目录名'))
}

/**
 * 把插件导出归档（白名单内容）复制到目标项目的 `plugins/<dir>/` 作为本地副本。
 *
 * 安全与导入同一条判据：zip 解压限制条目数 / 单文件 / 总量，拒绝越界路径；
 * 内容来自 `exportArchive`（不含配置值、凭据与运行数据）。新插件 id 改为
 * `local.<slug>`（不占用内置或已安装 id），名称加「（副本）」后缀；写入失败会
 * 清理半成品目录。
 */
export function clonePluginArchiveToProject(input: ClonePluginArchiveInput): PluginCloneResult {
  let fileCount = 0
  let total = 0
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(input.archive, {
      filter: (file) => {
        if (file.name.endsWith('/')) return false
        if (!isSafePluginPath(file.name)) {
          throw new Error(describeError('PLUGIN_ZIP_UNSAFE', file.name))
        }
        fileCount += 1
        if (fileCount > CLONE_MAX_ENTRIES) {
          throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', `条目超过 ${CLONE_MAX_ENTRIES}`))
        }
        if (file.originalSize > CLONE_MAX_FILE_BYTES) {
          throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', `${file.name} 解压后超过 2 MB`))
        }
        total += file.originalSize
        if (total > CLONE_MAX_TOTAL_BYTES) {
          throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '解压总量超过 10 MB'))
        }
        return true
      },
    })
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : ''
    if (message.startsWith('PLUGIN_ZIP_TOO_LARGE') || message.startsWith('PLUGIN_ZIP_UNSAFE')) {
      throw cause
    }
    throw new Error(describeError('PLUGIN_ZIP_INVALID', message || '解压失败'))
  }

  const manifestBytes = entries['plugin.json']
  if (!manifestBytes) throw new Error(describeError('PLUGIN_ZIP_INVALID', '归档缺少 plugin.json'))
  let parsedManifest: PluginManifest
  try {
    parsedManifest = parsePluginManifest(
      JSON.parse(Buffer.from(manifestBytes).toString('utf8')),
    )
  } catch (cause) {
    throw cause instanceof Error ? cause : new Error(describeError('PLUGIN_MANIFEST_INVALID'))
  }

  const id = allocateLocalPluginId(input.sourceId, input.takenIds)
  const renamed: PluginManifest = {
    ...parsedManifest,
    id,
    name: `${parsedManifest.name}（副本）`.slice(0, PLUGIN_NAME_LIMIT),
  }

  const pluginsRoot = join(input.projectRoot, 'plugins')
  mkdirSync(pluginsRoot, { recursive: true })
  const dirName = uniqueDirName(pluginsRoot, pluginIdSlug(id))
  const target = join(pluginsRoot, dirName)

  try {
    mkdirSync(target, { recursive: true })
    for (const [rel, bytes] of Object.entries(entries)) {
      if (rel === 'plugin.json') continue
      const filePath = join(target, rel)
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, bytes)
    }
    writeFileSync(join(target, 'plugin.json'), `${JSON.stringify(renamed, null, 2)}\n`, 'utf8')
  } catch (cause) {
    rmSync(target, { recursive: true, force: true })
    throw cause
  }

  return {
    id,
    path: target,
    relativePath: `plugins/${dirName}`,
    projectId: input.projectId,
  }
}
