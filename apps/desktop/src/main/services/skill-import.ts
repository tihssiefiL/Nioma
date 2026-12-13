import { readFileSync, statSync } from 'node:fs'
import type { SkillImportInstallInput, SkillImportPreview, SkillInfo } from '@nioma/protocol'
import { describeError } from '@nioma/protocol'
import { unzipSync } from 'fflate'
import { parseSkillMarkdown, isSkippedSkillResource, SkillStore, validateResourcePath } from './skill-store'

/** name 是目录键与 skill 工具的查找键，必须文件系统安全。 */
export const SKILL_NAME_MAX = 64
export const SKILL_FILE_MAX_BYTES = 1024 * 1024
export const SKILL_DESCRIPTION_MAX = 2048
/** zip 防炸弹上限：条目数、解压总量、zip 容器本身。单文件沿用 1 MB。 */
export const SKILL_ZIP_MAX_ENTRIES = 200
export const SKILL_ZIP_MAX_TOTAL_BYTES = 10 * 1024 * 1024
export const SKILL_ZIP_MAX_COMPRESSED_BYTES = 5 * 1024 * 1024
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

/** 合法返回 null；非法返回错误码。 */
export function validateSkillName(name: string): 'SKILL_NAME_INVALID' | null {
  return NAME_RE.test(name) ? null : 'SKILL_NAME_INVALID'
}

/**
 * 读取并校验单 md 导入文件（不落盘）。路径来自渲染层文件选择器，这里只做
 * 技能导入需要的最小读取：扩展名、普通文件、大小上限；内容只解析为技能
 * markdown，不执行任何内容。
 */
function readImportFile(path: string): string {
  let stat
  try {
    stat = statSync(path)
  } catch {
    throw new Error(describeError('SKILL_IMPORT_READ', path))
  }
  if (!stat.isFile()) throw new Error(describeError('SKILL_IMPORT_READ', '不是普通文件'))
  if (stat.size > SKILL_FILE_MAX_BYTES) {
    throw new Error(describeError('SKILL_TOO_LARGE', `${stat.size} 字节`))
  }
  try {
    return readFileSync(path, 'utf8')
  } catch {
    throw new Error(describeError('SKILL_IMPORT_READ', path))
  }
}

export interface SkillZipContent {
  skillContent: string
  resources: Array<{ path: string; data: Uint8Array }>
}

/**
 * 读取并校验 zip 导入（不落盘）。安全顺序：
 * 1. 容器大小上限；
 * 2. fflate filter 在解压前按中央目录的 originalSize 拦截：条目数、单文件、
 *    解压总量（zip 炸弹），以及 zip-slip 路径（绝对路径 / .. / 反斜杠）；
 * 3. 剥离单顶层目录包装（常见 `skill-name/...` 打包方式）；
 * 4. 根目录必须恰含一个 SKILL.md。
 */
export function readZipImport(path: string): SkillZipContent {
  let stat
  try {
    stat = statSync(path)
  } catch {
    throw new Error(describeError('SKILL_IMPORT_READ', path))
  }
  if (!stat.isFile()) throw new Error(describeError('SKILL_IMPORT_READ', '不是普通文件'))
  if (stat.size > SKILL_ZIP_MAX_COMPRESSED_BYTES) {
    throw new Error(describeError('SKILL_ZIP_TOO_LARGE', 'zip 文件超过 5 MB'))
  }
  let raw: Uint8Array
  try {
    raw = readFileSync(path)
  } catch {
    throw new Error(describeError('SKILL_IMPORT_READ', path))
  }

  let fileCount = 0
  let total = 0
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(raw, {
      filter: (file) => {
        // 目录条目不参与计数与落盘。
        if (file.name.endsWith('/')) return false
        if (!validateResourcePath(file.name)) {
          throw new Error(describeError('SKILL_ZIP_UNSAFE', file.name))
        }
        // 构建产物连解压都不做：既不落盘，也不进预览清单，还不占解压额度。
        if (isSkippedSkillResource(file.name)) return false
        fileCount += 1
        if (fileCount > SKILL_ZIP_MAX_ENTRIES) {
          throw new Error(describeError('SKILL_ZIP_TOO_LARGE', `条目超过 ${SKILL_ZIP_MAX_ENTRIES}`))
        }
        if (file.originalSize > SKILL_FILE_MAX_BYTES) {
          throw new Error(describeError('SKILL_ZIP_TOO_LARGE', `${file.name} 解压后超过 1 MB`))
        }
        total += file.originalSize
        if (total > SKILL_ZIP_MAX_TOTAL_BYTES) {
          throw new Error(describeError('SKILL_ZIP_TOO_LARGE', '解压总量超过 10 MB'))
        }
        return true
      },
    })
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : ''
    // 上限/路径错误原样上抛；其余（损坏、不支持的压缩算法）归解析失败。
    if (message.startsWith('SKILL_ZIP_TOO_LARGE') || message.startsWith('SKILL_ZIP_UNSAFE')) {
      throw cause
    }
    throw new Error(describeError('SKILL_ZIP_INVALID', message || '解压失败'))
  }

  const names = Object.keys(entries)
  if (names.length === 0) throw new Error(describeError('SKILL_ZIP_INVALID', '空 zip'))

  // 所有条目共享同一顶层目录且无根级文件时，剥离该包装目录。
  let prefix = ''
  const firstSegments = new Set(names.map((name) => name.split('/')[0]))
  if (firstSegments.size === 1 && names.every((name) => name.includes('/'))) {
    prefix = `${[...firstSegments][0]}/`
  }
  if (names.filter((name) => name.slice(prefix.length) === 'SKILL.md').length !== 1) {
    throw new Error(describeError('SKILL_ZIP_INVALID', '根目录必须恰含一个 SKILL.md'))
  }

  const skillContent = Buffer.from(entries[`${prefix}SKILL.md`] as Uint8Array).toString('utf8')
  const resources = names
    .filter((name) => name.slice(prefix.length) !== 'SKILL.md')
    .map((name) => ({
      path: name.slice(prefix.length),
      data: entries[name] as Uint8Array,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return { skillContent, resources }
}

/** 解析 + 校验 + 冲突检查，返回预览载荷。任何失败抛 `CODE: 中文说明`。 */
export function parseSkillImport(path: string, store: SkillStore): SkillImportPreview {
  const lower = path.toLowerCase()
  let content: string
  let resources: Array<{ path: string; size: number }> | undefined
  if (lower.endsWith('.md')) {
    content = readImportFile(path)
  } else if (lower.endsWith('.zip')) {
    const zip = readZipImport(path)
    content = zip.skillContent
    resources = zip.resources.map((item) => ({ path: item.path, size: item.data.length }))
  } else {
    throw new Error(describeError('SKILL_IMPORT_PARSE', '仅支持 .md 或 .zip 文件'))
  }

  const parsed = parseSkillMarkdown(content, path)
  if (!parsed) throw new Error(describeError('SKILL_IMPORT_PARSE'))

  const { name, description } = parsed.meta
  const nameError = validateSkillName(name)
  if (nameError) throw new Error(describeError(nameError, name))
  if (!description.trim()) {
    throw new Error(describeError('SKILL_IMPORT_PARSE', 'description 不能为空'))
  }
  if (description.length > SKILL_DESCRIPTION_MAX) {
    throw new Error(describeError('SKILL_TOO_LARGE', 'description 超过 2 KB'))
  }

  const existing = store.list().filter((item) => item.name === name)
  const conflict = existing.some((item) => item.source === 'builtin')
    ? 'builtin'
    : existing.some((item) => item.source === 'user')
      ? 'user'
      : 'none'

  return {
    name,
    description,
    body: parsed.body,
    sourcePath: path,
    conflict,
    ...(resources ? { resources } : {}),
  }
}

/** 改名安装时重写 frontmatter 的 name 行，其余内容原样保留。 */
function rewriteFrontmatterName(content: string, newName: string): string {
  const normalized = content.replace(/\r\n/g, '\n')
  const end = normalized.indexOf('\n---', 4)
  if (!normalized.startsWith('---\n') || end === -1) return content
  const frontmatter = normalized.slice(4, end).replace(/^name:\s*.*$/m, `name: ${newName}`)
  return `---\n${frontmatter}${normalized.slice(end)}`
}

/**
 * 确认安装：按 path 重新读取并重新校验（不信任渲染层回传的正文），裁决同名
 * 冲突后落盘建索引。内置名不可占用；用户同名必须显式 rename/overwrite。
 * zip 安装整目录原子替换；单 md 安装只替换 SKILL.md（保留已有资源）。
 */
export function installSkillImport(
  input: SkillImportInstallInput,
  store: SkillStore,
): SkillInfo {
  const preview = parseSkillImport(input.path, store)
  let finalName = preview.name

  if (preview.conflict === 'builtin') {
    if (input.conflict !== 'rename' || !input.newName) {
      throw new Error(describeError('SKILL_BUILTIN_RESERVED', '与内置技能同名，必须改名'))
    }
    finalName = input.newName.trim()
  } else if (preview.conflict === 'user') {
    if (input.conflict === 'rename') {
      finalName = (input.newName ?? '').trim()
    } else if (input.conflict !== 'overwrite') {
      throw new Error(describeError('SKILL_NAME_CONFLICT', preview.name))
    }
  } else if (input.conflict === 'rename' && input.newName?.trim()) {
    // 无冲突也允许用户主动改名安装。
    finalName = input.newName.trim()
  }

  const nameError = validateSkillName(finalName)
  if (nameError) throw new Error(describeError(nameError, finalName))
  // 改名后的目标名仍需重新查冲突（可能撞上另一个技能或内置名）。
  if (finalName !== preview.name) {
    const target = store.list().filter((item) => item.name === finalName)
    if (target.some((item) => item.source === 'builtin')) {
      throw new Error(describeError('SKILL_BUILTIN_RESERVED', finalName))
    }
    if (target.length > 0 && input.conflict !== 'overwrite') {
      throw new Error(describeError('SKILL_NAME_CONFLICT', finalName))
    }
  }

  const isZip = input.path.toLowerCase().endsWith('.zip')
  let content: string
  let resources: Array<{ path: string; data: Uint8Array }> | undefined
  if (isZip) {
    const zip = readZipImport(input.path)
    content = zip.skillContent
    resources = zip.resources
  } else {
    content = readFileSync(input.path, 'utf8')
  }
  if (finalName !== preview.name) content = rewriteFrontmatterName(content, finalName)

  return store.installUserSkill(
    finalName,
    content,
    {
      global: input.global ?? true,
      ...(input.category ? { category: input.category } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
    },
    resources,
  )
}