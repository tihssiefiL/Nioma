/**
 * 插件导入：读取并校验 `.nioma-plugin` / `.zip` 文件或本地目录，以及暂存落盘。
 *
 * zip 安全规则沿用技能导入的 `readZipImport` 模式（fflate `unzipSync` +
 * filter，在解压前按中央目录拦截条目数、单文件、解压总量与 zip-slip），
 * 额外拒绝符号链接条目并剥掉单一顶层目录包装。
 */
import {
  mkdirSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import {
  PLUGIN_MANIFEST_FILE,
  describeError,
  isSafePluginPath,
} from '@nioma/protocol'
import type { PluginImportConflict } from '@nioma/protocol'
import { unzipSync } from 'fflate'
import {
  PLUGIN_DIR_MAX_DEPTH,
  PLUGIN_ZIP_MAX_COMPRESSED_BYTES,
  PLUGIN_ZIP_MAX_ENTRIES,
  PLUGIN_ZIP_MAX_FILE_BYTES,
  PLUGIN_ZIP_MAX_TOTAL_BYTES,
  isSkippedPluginEntry,
  validatePluginPackage,
  type ValidatedPluginPackage,
} from './validator'

export const PLUGIN_ID_GUARD = /^[a-z0-9][a-z0-9._-]{2,63}$/

export interface PluginSourceRead {
  package: ValidatedPluginPackage
  /** 源文件或目录的绝对路径。 */
  sourcePath: string
  sourceKind: 'file' | 'directory'
}

/** 读取插件来源（文件或目录）并完整校验；任何失败抛 `CODE: 中文说明`。 */
export function readPluginSource(path: string): PluginSourceRead {
  if (typeof path !== 'string' || !path.trim()) {
    throw new Error(describeError('PLUGIN_IMPORT_READ', '路径为空'))
  }
  const abs = resolve(path)
  let stat
  try {
    stat = statSync(abs)
  } catch {
    throw new Error(describeError('PLUGIN_IMPORT_READ', abs))
  }
  if (stat.isDirectory()) {
    return { package: readPluginDirectory(abs), sourcePath: abs, sourceKind: 'directory' }
  }
  if (!stat.isFile()) {
    throw new Error(describeError('PLUGIN_IMPORT_READ', '不是普通文件或目录'))
  }
  const lower = abs.toLowerCase()
  if (!lower.endsWith('.nioma-plugin') && !lower.endsWith('.zip')) {
    throw new Error(describeError('PLUGIN_IMPORT_READ', '仅支持 .nioma-plugin、.zip 或目录'))
  }
  return { package: readPluginZip(abs), sourcePath: abs, sourceKind: 'file' }
}

/**
 * 读取本地插件目录：只接受真实目录，递归读取并限制文件数 / 单文件 /
 * 总量 / 深度；跳过 `.git`、`node_modules`、`.DS_Store` 等派生物。
 * 指向目录外的符号链接不跟随，记入 unsafePaths 供声明引用检查拒绝。
 */
export function readPluginDirectory(rootDir: string): ValidatedPluginPackage {
  let rootReal: string
  try {
    const stat = statSync(rootDir)
    if (!stat.isDirectory()) {
      throw new Error(describeError('PLUGIN_IMPORT_READ', `${rootDir} 不是目录`))
    }
    rootReal = realpathSync(rootDir)
  } catch (cause) {
    if (cause instanceof Error && cause.message.startsWith('PLUGIN_')) throw cause
    throw new Error(describeError('PLUGIN_IMPORT_READ', rootDir))
  }

  const files = new Map<string, Uint8Array>()
  const unsafePaths = new Set<string>()
  const visitedDirs = new Set<string>([rootReal])
  let totalBytes = 0

  const addFile = (rel: string, absPath: string, expectedSize: number): void => {
    if (files.size >= PLUGIN_ZIP_MAX_ENTRIES) {
      throw new Error(
        describeError('PLUGIN_ZIP_TOO_LARGE', `文件数超过 ${PLUGIN_ZIP_MAX_ENTRIES}`),
      )
    }
    if (expectedSize > PLUGIN_ZIP_MAX_FILE_BYTES) {
      throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', `${rel} 超过 2 MB`))
    }
    if (totalBytes + expectedSize > PLUGIN_ZIP_MAX_TOTAL_BYTES) {
      throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '插件目录超过 10 MB'))
    }
    let data: Uint8Array
    try {
      data = new Uint8Array(readFileSync(absPath))
    } catch {
      throw new Error(describeError('PLUGIN_IMPORT_READ', rel))
    }
    if (data.length > PLUGIN_ZIP_MAX_FILE_BYTES) {
      throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', `${rel} 超过 2 MB`))
    }
    if (totalBytes + data.length > PLUGIN_ZIP_MAX_TOTAL_BYTES) {
      throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '插件目录超过 10 MB'))
    }
    totalBytes += data.length
    files.set(rel, data)
  }

  const walk = (dirAbs: string, prefix: string, depth: number): void => {
    if (depth > PLUGIN_DIR_MAX_DEPTH) {
      throw new Error(
        describeError('PLUGIN_ZIP_TOO_LARGE', `目录深度超过 ${PLUGIN_DIR_MAX_DEPTH} 层`),
      )
    }
    let entries
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch {
      throw new Error(describeError('PLUGIN_IMPORT_READ', prefix || rootDir))
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (isSkippedPluginEntry(rel)) continue
      if (!isSafePluginPath(rel)) continue
      const absPath = join(dirAbs, entry.name)

      if (entry.isSymbolicLink()) {
        let real: string
        try {
          real = realpathSync(absPath)
        } catch {
          continue
        }
        if (real !== rootReal && !real.startsWith(rootReal + sep)) {
          unsafePaths.add(rel)
          continue
        }
        let st
        try {
          st = statSync(real)
        } catch {
          continue
        }
        if (st.isDirectory()) {
          if (!visitedDirs.has(real)) {
            visitedDirs.add(real)
            walk(absPath, rel, depth + 1)
          }
        } else if (st.isFile()) {
          addFile(rel, real, st.size)
        }
        continue
      }

      if (entry.isDirectory()) {
        walk(absPath, rel, depth + 1)
        continue
      }
      if (entry.isFile()) {
        let st
        try {
          st = statSync(absPath)
        } catch {
          continue
        }
        addFile(rel, absPath, st.size)
      }
    }
  }

  walk(rootDir, '', 0)
  if (unsafePaths.has(PLUGIN_MANIFEST_FILE)) {
    throw new Error(describeError('PLUGIN_PATH_INVALID', PLUGIN_MANIFEST_FILE))
  }
  if (!files.has(PLUGIN_MANIFEST_FILE)) {
    throw new Error(describeError('PLUGIN_ZIP_INVALID', '根目录缺少 plugin.json'))
  }
  return validatePluginPackage(files, unsafePaths)
}

/** zip external attributes 高位是否标记为 Unix 符号链接（S_IFLNK）。 */
function isSymlinkAttrs(attrs: number): boolean {
  return ((attrs >>> 16) & 0o170000) === 0o120000
}

/** 读取并校验 `.nioma-plugin` / `.zip` 插件包（不落盘）。 */
export function readPluginZip(zipPath: string): ValidatedPluginPackage {
  let stat
  try {
    stat = statSync(zipPath)
  } catch {
    throw new Error(describeError('PLUGIN_IMPORT_READ', zipPath))
  }
  if (!stat.isFile()) {
    throw new Error(describeError('PLUGIN_IMPORT_READ', '不是普通文件'))
  }
  if (stat.size > PLUGIN_ZIP_MAX_COMPRESSED_BYTES) {
    throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '插件包超过 5 MB'))
  }
  let raw: Uint8Array
  try {
    raw = new Uint8Array(readFileSync(zipPath))
  } catch {
    throw new Error(describeError('PLUGIN_IMPORT_READ', zipPath))
  }

  let fileCount = 0
  let total = 0
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(raw, {
      filter: (file) => {
        if (isSymlinkAttrs(file.attrs)) {
          throw new Error(describeError('PLUGIN_ZIP_UNSAFE', `拒绝符号链接条目：${file.name}`))
        }
        // 目录条目不参与计数与落盘。
        if (file.name.endsWith('/')) return false
        if (!isSafePluginPath(file.name)) {
          throw new Error(describeError('PLUGIN_ZIP_UNSAFE', file.name))
        }
        // 构建产物与系统垃圾不落盘也不占额度。
        if (isSkippedPluginEntry(file.name)) return false
        fileCount += 1
        if (fileCount > PLUGIN_ZIP_MAX_ENTRIES) {
          throw new Error(
            describeError('PLUGIN_ZIP_TOO_LARGE', `条目超过 ${PLUGIN_ZIP_MAX_ENTRIES}`),
          )
        }
        if (file.originalSize > PLUGIN_ZIP_MAX_FILE_BYTES) {
          throw new Error(
            describeError('PLUGIN_ZIP_TOO_LARGE', `${file.name} 解压后超过 2 MB`),
          )
        }
        total += file.originalSize
        if (total > PLUGIN_ZIP_MAX_TOTAL_BYTES) {
          throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '解压总量超过 10 MB'))
        }
        return true
      },
    })
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : ''
    // 上限/路径/符号链接错误原样上抛；其余（损坏、不支持的压缩算法）归解析失败。
    if (message.startsWith('PLUGIN_ZIP_TOO_LARGE') || message.startsWith('PLUGIN_ZIP_UNSAFE')) {
      throw cause
    }
    throw new Error(describeError('PLUGIN_ZIP_INVALID', message || '解压失败'))
  }

  const names = Object.keys(entries)
  if (names.length === 0) throw new Error(describeError('PLUGIN_ZIP_INVALID', '空 zip'))

  // 所有条目共享同一顶层目录且无根级文件时，剥离该包装目录。
  let prefix = ''
  const firstSegments = new Set(names.map((name) => name.split('/')[0]))
  if (firstSegments.size === 1 && names.every((name) => name.includes('/'))) {
    const only = [...firstSegments][0]
    if (only) prefix = `${only}/`
  }

  const files = new Map<string, Uint8Array>()
  let totalBytes = 0
  for (const name of names) {
    const rel = name.slice(prefix.length)
    if (!isSafePluginPath(rel)) {
      throw new Error(describeError('PLUGIN_ZIP_UNSAFE', name))
    }
    const data = entries[name]
    if (!data) continue
    files.set(rel, data)
    totalBytes += data.length
    if (totalBytes > PLUGIN_ZIP_MAX_TOTAL_BYTES) {
      throw new Error(describeError('PLUGIN_ZIP_TOO_LARGE', '解压总量超过 10 MB'))
    }
  }
  if (!files.has(PLUGIN_MANIFEST_FILE)) {
    throw new Error(describeError('PLUGIN_ZIP_INVALID', '根目录缺少 plugin.json'))
  }
  return validatePluginPackage(files)
}

/**
 * 解析版本比较（semver 的 x.y.z + 可选预发布段）：返回负数/0/正数。
 * 非标准版本串退化为字符串比较，避免注册表手工编辑导致异常。
 */
export function compareSemver(left: string, right: string): number {
  const parse = (
    value: string,
  ): { core: [number, number, number]; pre: string[] } | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim())
    if (!match) return null
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      pre: match[4] ? match[4].split('.') : [],
    }
  }
  const a = parse(left)
  const b = parse(right)
  if (!a || !b) return left.localeCompare(right)

  for (let index = 0; index < 3; index += 1) {
    const diff = (a.core[index] ?? 0) - (b.core[index] ?? 0)
    if (diff !== 0) return diff < 0 ? -1 : 1
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1

  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) {
      const diff = Number(x) - Number(y)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1
    } else {
      const cmp = x.localeCompare(y)
      if (cmp !== 0) return cmp < 0 ? -1 : 1
    }
  }
  return 0
}

export interface ExistingPluginVersionInfo {
  /** 目标 id 是内置插件时的当前内置版本（存在即冲突 `builtin`）。 */
  builtinVersion?: string
  /** 已安装插件的当前生效版本。 */
  activeVersion?: string
}

/** 根据现有安装信息判断导入冲突。 */
export function determineImportConflict(
  version: string,
  existing: ExistingPluginVersionInfo,
): { conflict: PluginImportConflict; installedVersion?: string } {
  if (existing.builtinVersion !== undefined) {
    return {
      conflict: 'builtin',
      ...(existing.builtinVersion ? { installedVersion: existing.builtinVersion } : {}),
    }
  }
  if (existing.activeVersion === undefined) return { conflict: 'none' }
  const cmp = compareSemver(version, existing.activeVersion)
  return {
    conflict: cmp > 0 ? 'upgrade' : cmp < 0 ? 'downgrade' : 'same',
    installedVersion: existing.activeVersion,
  }
}

/**
 * 把校验通过的文件写入 `staging/`，再原子替换 `installed/<id>/<version>/`。
 * 同版本重复安装也走 staging：先备份旧目录，失败时尝试恢复。
 */
export function installPluginFiles(
  pluginsDir: string,
  pluginId: string,
  version: string,
  files: Map<string, Uint8Array>,
): string {
  if (
    !PLUGIN_ID_GUARD.test(pluginId) ||
    !version ||
    version.includes('/') ||
    version.includes('\\') ||
    version === '.' ||
    version === '..'
  ) {
    throw new Error(describeError('PLUGIN_PATH_INVALID', `${pluginId}@${version}`))
  }
  const installedRoot = join(pluginsDir, 'installed')
  const installedDir = join(installedRoot, pluginId)
  const target = join(installedDir, version)
  const stagingRoot = join(pluginsDir, 'staging')
  mkdirSync(stagingRoot, { recursive: true })

  const suffix = `${pluginId}-${version}-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`
  const staging = join(stagingRoot, suffix)
  const backup = join(stagingRoot, `.old-${suffix}`)
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(staging, { recursive: true })

  try {
    for (const [rel, data] of files) {
      if (!isSafePluginPath(rel)) {
        throw new Error(describeError('PLUGIN_PATH_INVALID', rel))
      }
      const dest = join(staging, rel)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, data)
    }

    mkdirSync(installedDir, { recursive: true })
    let backedUp = false
    if (existsSync(target)) {
      try {
        renameSync(target, backup)
        backedUp = true
      } catch {
        rmSync(target, { recursive: true, force: true })
      }
    }
    try {
      renameSync(staging, target)
    } catch (cause) {
      if (backedUp && existsSync(backup)) {
        try {
          renameSync(backup, target)
        } catch {
          // 恢复失败时保留 backup 供人工处理。
        }
      }
      throw cause
    }
    if (backedUp) rmSync(backup, { recursive: true, force: true })
    return target
  } catch (cause) {
    rmSync(staging, { recursive: true, force: true })
    throw cause
  }
}

/** 删除已安装插件目录（仅 `installed/<id>`）。 */
export function removePluginDirectory(pluginsDir: string, pluginId: string): void {
  if (!PLUGIN_ID_GUARD.test(pluginId)) return
  rmSync(join(pluginsDir, 'installed', pluginId), { recursive: true, force: true })
}
