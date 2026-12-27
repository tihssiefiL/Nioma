import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type {
  Skill,
  SkillDetail,
  SkillInfo,
  SkillMeta,
  SkillMetaInput,
  SkillSource,
} from '@nioma/protocol'
import { describeError } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import type { ProtectedFileStorage } from '../storage/protected-file-storage'
import { withStorageTransactionAt } from '../storage/prototype/write-coordinator'
import { writeJsonFileAtomic } from '../storage/safe-file'

export interface SkillUsage {
  count: number
  lastUsed: number
}

/** A skill counts as stale after 30 days without use. */
export const SKILL_STALE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * 库索引条目。持久化用户与内置技能的激活态：内置默认不全局启用，
 * 与用户技能走同一条激活并集（全局 ∪ 项目引用 ∪ 对话指定）；
 * 遗留项目技能不进索引。索引与 SKILL.md 本体分离——分类/启用态不改文件，
 * 为市场更新留干净本体。
 */
export interface SkillIndexEntry {
  name: string
  source: 'user' | 'builtin'
  global: boolean
  category?: string
  tags?: string[]
  installedAt: number
  /** 预留：市场版本号。 */
  skillVersion?: string | null
}

interface IndexShape {
  version: 1
  entries: SkillIndexEntry[]
}

/** Usage stats key: source + name（同名不同来源不混账）。 */
export function usageKey(source: SkillSource, name: string): string {
  return `${source}:${name}`
}

/** 技能资源单文件上限（与单 md 导入一致）。 */
export const SKILL_RESOURCE_MAX_BYTES = 1024 * 1024
const RESOURCE_PATH_MAX = 512
const RESOURCE_LIST_MAX = 50

/**
 * 资源相对路径校验：禁止绝对路径、.. 穿越、反斜杠与控制字符。
 * 导入落盘与宿主读取共用同一规则（zip-slip 防护）。
 */
export function validateResourcePath(rel: string): boolean {
  if (!rel || rel.length > RESOURCE_PATH_MAX) return false
  if (rel.includes('\\') || /[\u0000-\u001f]/.test(rel)) return false
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false
  return rel.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

/** 递归列出技能目录内除根 SKILL.md 外的文件（相对路径，排序，截断 50）。 */
function listSkillResources(skillDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string, prefix: string): void => {
    if (out.length >= RESOURCE_LIST_MAX) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= RESOURCE_LIST_MAX) return
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (isSkippedSkillResource(rel)) continue
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), rel)
      } else if (entry.isFile() && !(prefix === '' && entry.name === 'SKILL.md')) {
        out.push(rel)
      }
    }
  }
  walk(skillDir, '')
  return out.sort()
}

/**
 * 资源清单要跳过的东西：都是构建/系统派生物。留着只会让用户点到
 * 一个自己并不需要看的文件，也会把噪音写进给模型的资源提示。
 *
 * 导入（zip 解压与落盘）复用同一张表：清单里看不到的东西，也不应该
 * 被安静地写进技能目录——否则磁盘上留着一堆没入口的垃圾。
 */
const RESOURCE_SKIP_DIRS = new Set(['__pycache__', '.git', 'node_modules'])
const RESOURCE_SKIP_FILES = new Set(['.DS_Store', 'Thumbs.db'])
const RESOURCE_SKIP_SUFFIXES = ['.pyc', '.pyo']

/** 相对路径是否属于构建/系统派生物（任一目录段命中、或文件名命中）。 */
export function isSkippedSkillResource(rel: string): boolean {
  const segments = rel.split('/')
  const name = segments[segments.length - 1] ?? ''
  if (segments.some((segment) => RESOURCE_SKIP_DIRS.has(segment))) return true
  return RESOURCE_SKIP_FILES.has(name) || RESOURCE_SKIP_SUFFIXES.some((suffix) => name.endsWith(suffix))
}

/** 判二进制时只看头部：完整读一遍大文件只为判类型不值。 */
const RESOURCE_SNIFF_BYTES = 4096

/**
 * 资源能否当文本预览。与 `loadResource` 同一判据（含 NUL 即二进制），
 * 只是只读头部：清单里标出来，UI 就不会给一个铁定失败的「查看」。
 */
function isTextResource(absolutePath: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(absolutePath, 'r')
    const buffer = Buffer.alloc(RESOURCE_SNIFF_BYTES)
    const read = readSync(fd, buffer, 0, RESOURCE_SNIFF_BYTES, 0)
    return !buffer.subarray(0, read).includes(0)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Pure merge of catalog entries and usage stats. Never-used skills get
 * `usage: null` and are not stale; previously used skills become stale once
 * their last use is older than SKILL_STALE_MS. Stats are keyed by source+name.
 */
export function summarizeSkills(
  metas: SkillMeta[],
  stats: Map<string, SkillUsage>,
  isGlobal: (meta: SkillMeta) => boolean,
  now: number = Date.now(),
): SkillInfo[] {
  return metas.map((meta) => {
    const usage = stats.get(usageKey(meta.source, meta.name)) ?? null
    return {
      ...meta,
      usage,
      stale: usage !== null && now - usage.lastUsed > SKILL_STALE_MS,
      global: isGlobal(meta),
    }
  })
}

/** Scan one `{name}/SKILL.md` directory, tagging entries with their source. */
function scanSkillsDir(dir: string, source: SkillSource): SkillMeta[] {
  if (!existsSync(dir)) return []

  const metas: SkillMeta[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const location = join(dir, entry.name, 'SKILL.md')
    if (!existsSync(location)) continue

    try {
      const parsed = parseSkillMarkdown(readFileSync(location, 'utf8'), location)
      if (parsed) {
        const resources = listSkillResources(join(dir, entry.name))
        metas.push({
          ...parsed.meta,
          source,
          ...(resources.length > 0 ? { resources } : {}),
        })
      }
    } catch {
      // Skip unreadable skills rather than failing discovery.
    }
  }

  return metas
}

interface UsageEvent {
  source?: SkillSource
  name: string
  at: number
}

/** Parse YAML-ish frontmatter (key: value) plus the markdown body. */
export function parseSkillMarkdown(
  content: string,
  location: string,
): { meta: Omit<SkillMeta, 'source'>; body: string } | null {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return null

  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return null

  const frontmatter = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')

  const fields: Record<string, string> = {}
  for (const line of frontmatter.split('\n')) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = match[1]
    const value = match[2]
    if (key === undefined || value === undefined) continue
    fields[key.toLowerCase()] = value.trim().replace(/^['"]|['"]$/g, '')
  }

  const name = fields.name
  if (!name) return null

  const tags = fields.tags
    ? fields.tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)
    : undefined

  return {
    meta: {
      name,
      description: fields.description ?? '',
      location,
      ...(fields.category ? { category: fields.category } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
    },
    body,
  }
}

export interface SkillStoreOptions {
  /** 用户技能库目录（唯一可写实体层）。 */
  skillsDir?: string
  usagePath?: string
  indexPath?: string
  /** 内置技能目录（应用 resources，只读）；缺省无内置。 */
  builtinDir?: string
  /** 遗留 `项目根/.nioma/skills` 扫描根（过渡期只读展示）。 */
  projectRoots?: readonly string[]
  /** 加密实验模式：用户技能本体/资源/索引/使用记录全部落密文；内置与遗留仍只读扫描。 */
  storage?: ProtectedFileStorage
}

/**
 * 技能库：实体只存一份（内置 + 用户上传），全局 / 项目 / 对话三级都是引用与
 * 激活范围。库内 name 唯一（导入时强制），同名覆盖链不存在；优先级体现为
 * 激活信号：对话指定 > 项目引用 > 全局默认。
 *
 * 遗留项目目录技能过渡期继续扫描（source `project-legacy`），会话目录里自动
 * 可见以保持旧行为，库管理页提供一键迁库。
 */
export class SkillStore {
  private readonly options: SkillStoreOptions
  private readonly skillsDir: string
  private readonly usagePath: string
  private readonly indexPath: string
  private readonly builtinDir: string | undefined
  private readonly projectRoots: readonly string[]
  private readonly storage: ProtectedFileStorage | undefined

  constructor(options: SkillStoreOptions = {}) {
    this.options = options
    this.skillsDir = options.skillsDir ?? join(getConfigDir(), 'skills')
    this.usagePath = options.usagePath ?? join(getConfigDir(), 'skill-usage.jsonl')
    this.indexPath = options.indexPath ?? join(getConfigDir(), 'skills-index.json')
    this.builtinDir = options.builtinDir
    this.projectRoots = options.projectRoots ?? []
    this.storage = options.storage
  }

  private userPrefix(name: string): string {
    if (!name || name.includes('/') || name.includes('\\') || name === '.' || name === '..') {
      throw new Error(describeError('SKILL_NOT_FOUND', name))
    }
    return `users/${name}/`
  }

  private userSkillLocation(name: string): string {
    return this.storage ? `nioma-encrypted-skill://${encodeURIComponent(name)}/SKILL.md` : join(this.skillsDir, name, 'SKILL.md')
  }

  private listUserResourcePaths(name: string): string[] {
    if (!this.storage) return listSkillResources(join(this.skillsDir, name))
    const prefix = this.userPrefix(name)
    const out: string[] = []
    for (const rel of this.storage.list(prefix)) {
      const sub = rel.slice(prefix.length)
      if (!sub || sub === 'SKILL.md') continue
      if (isSkippedSkillResource(sub)) continue
      out.push(sub)
      if (out.length >= RESOURCE_LIST_MAX) break
    }
    return out.sort().slice(0, RESOURCE_LIST_MAX)
  }

  private scanUserSkills(): SkillMeta[] {
    if (!this.storage) return scanSkillsDir(this.skillsDir, 'user')
    const metas: SkillMeta[] = []
    const names = new Set<string>()
    for (const rel of this.storage.list('users/')) {
      if (!rel.endsWith('/SKILL.md')) continue
      const name = rel.slice('users/'.length, -'/SKILL.md'.length)
      if (name && !name.includes('/')) names.add(name)
    }
    for (const name of [...names].sort()) {
      const text = this.storage.readText(`users/${name}/SKILL.md`)
      const parsed = parseSkillMarkdown(text, this.userSkillLocation(name))
      if (!parsed) continue
      const resources = this.listUserResourcePaths(name)
      metas.push({
        ...parsed.meta,
        source: 'user',
        ...(resources.length > 0 ? { resources } : {}),
      })
    }
    return metas
  }

  private readUserSkillContent(meta: SkillMeta): string {
    if (this.storage && meta.source === 'user') {
      return this.storage.readText(`${this.userPrefix(meta.name)}SKILL.md`)
    }
    return readFileSync(meta.location, 'utf8')
  }

  /** Same library, but also scans the given project roots for legacy skills. */
  withProjects(roots: readonly string[]): SkillStore {
    return new SkillStore({ ...this.options, projectRoots: roots })
  }

  /**
   * 库目录（管理页）：用户 + 内置 + 遗留，全部展示不做去重——同名冲突在导入
   * 时已被拦截，遗留同名是迁移边缘态，管理页需要看见它才能迁。分类/标签以
   * 索引为准（用户归类），frontmatter 值兜底。
   */
  list(): SkillMeta[] {
    this.ensureIndex()
    const index = this.readIndex()
    const metas = [
      ...this.scanUserSkills(),
      ...(this.builtinDir ? scanSkillsDir(this.builtinDir, 'builtin') : []),
      ...this.projectRoots.flatMap((root) =>
        scanSkillsDir(join(root, '.nioma', 'skills'), 'project-legacy'),
      ),
    ]

    return metas
      .map((meta) => {
        const entry = index.entries.find(
          (item) => item.name === meta.name && item.source === meta.source,
        )
        if (!entry) return meta
        return {
          ...meta,
          category: entry.category ?? meta.category,
          tags: entry.tags ?? meta.tags,
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Catalog plus usage stats and global flag, for the settings UI. */
  listInfo(now: number = Date.now()): SkillInfo[] {
    const metas = this.list()
    const index = this.readIndex()
    const stats = this.usageStats(metas)
    return summarizeSkills(
      metas,
      stats,
      (meta) =>
        index.entries.some(
          (entry) => entry.name === meta.name && entry.source === meta.source && entry.global,
        ),
      now,
    )
  }

  /**
   * 会话技能目录 = 全局启用 ∪ 项目引用 ∪ 对话指定（+ 绑定项目的遗留技能，
   * 过渡期自动可见）。内置与用户技能同一激活规则，默认不启用。
   * 指定项带 `pinned` 标记并排前；悬空名静默跳过。
   * 同名去重优先级：user > builtin > project-legacy。
   */
  catalogForSession(input: {
    projectRoot?: string
    skillRefs?: readonly string[]
    skillPins?: readonly string[]
  }): SkillMeta[] {
    this.ensureIndex()
    const index = this.readIndex()
    const legacy = input.projectRoot
      ? scanSkillsDir(join(input.projectRoot, '.nioma', 'skills'), 'project-legacy')
      : []
    const byName = new Map<string, SkillMeta>()
    // 后写覆盖：legacy 先、builtin 次、user 最后。
    for (const meta of [
      ...legacy,
      ...(this.builtinDir ? scanSkillsDir(this.builtinDir, 'builtin') : []),
      ...this.scanUserSkills(),
    ]) {
      byName.set(meta.name, meta)
    }

    const globalEnabled = new Set(
      index.entries.filter((entry) => entry.global).map((entry) => entry.name),
    )
    const refs = new Set(input.skillRefs ?? [])
    const pins = new Set(input.skillPins ?? [])

    const selected: SkillMeta[] = []
    for (const meta of byName.values()) {
      const activated =
        meta.source === 'project-legacy' ||
        globalEnabled.has(meta.name) ||
        refs.has(meta.name) ||
        pins.has(meta.name)
      if (!activated) continue
      selected.push(pins.has(meta.name) ? { ...meta, pinned: true } : meta)
    }

    return selected.sort(
      (a, b) =>
        Number(b.pinned ?? false) - Number(a.pinned ?? false) || a.name.localeCompare(b.name),
    )
  }

  /** Load one skill's body by name; user wins over builtin wins over legacy. */
  load(name: string): Skill | null {
    const candidates = this.list().filter((item) => item.name === name)
    const meta =
      candidates.find((item) => item.source === 'user') ??
      candidates.find((item) => item.source === 'builtin') ??
      candidates[0]
    if (!meta) return null

    try {
      const parsed = parseSkillMarkdown(this.readUserSkillContent(meta), meta.location)
      if (!parsed) return null
      return { ...meta, body: parsed.body }
    } catch {
      return null
    }
  }

  /** 只读详情：全文原文（含 frontmatter）+ 资源大小 + SkillInfo；同名 user > builtin > legacy。 */
  detail(name: string): SkillDetail {
    const candidates = this.listInfo().filter((item) => item.name === name)
    const info =
      candidates.find((item) => item.source === 'user') ??
      candidates.find((item) => item.source === 'builtin') ??
      candidates[0]
    if (!info) throw new Error(describeError('SKILL_NOT_FOUND', name))

    let content: string
    try {
      content = this.readUserSkillContent(info)
    } catch {
      throw new Error(describeError('SKILL_IMPORT_READ', info.location))
    }
    const resources =
      this.storage && info.source === 'user'
        ? this.listUserResourcePaths(info.name).map((path) => {
            const rel = `${this.userPrefix(info.name)}${path}`
            let size = 0
            try {
              size = this.storage!.blobSize(rel)
            } catch {
              /* 与明文路径一致：读取瞬间消失记 0 */
            }
            let binary = false
            try {
              const head = this.storage!.readBlobRange(rel, 0, Math.min(RESOURCE_SNIFF_BYTES, size))
              binary = head.includes(0)
            } catch {
              binary = true
            }
            return { path, size, binary }
          })
        : listSkillResources(dirname(info.location)).map((path) => {
            const absolute = join(dirname(info.location), path)
            let size = 0
            try {
              size = statSync(absolute).size
            } catch {
              // 文件在读取瞬间消失时记 0，不阻断详情。
            }
            // 二进制资源仍然列出（它是技能的一部分，用户需要知道它有），
            // 但不能给一个铁定报错的「查看」。
            return { path, size, binary: !isTextResource(absolute) }
          })
    const body = parseSkillMarkdown(content, info.location)?.body ?? content
    return { info, content, body, resources }
  }

  /** 全局启用开关。用户与内置技能均可开关；遗留技能不进索引。 */
  setGlobal(name: string, global: boolean): void {
    this.ensureIndex()
    const meta = this.list().find((item) => item.name === name)
    if (!meta) throw new Error(describeError('SKILL_NOT_FOUND', name))
    if (meta.source !== 'user' && meta.source !== 'builtin') {
      throw new Error(describeError('SKILL_NOT_FOUND', '遗留项目技能请先迁入库'))
    }

    const index = this.readIndex()
    const entry = index.entries.find((item) => item.name === name && item.source === meta.source)
    if (!entry) throw new Error(describeError('SKILL_NOT_FOUND', name))
    entry.global = global
    this.writeIndex(index)
  }

  /**
   * 安装用户技能：写 `{name}/SKILL.md` 并建/更新索引条目。同名覆盖由导入管线
   * 在调用前裁决（内置名不可占用）。返回安装后的 SkillInfo。
   *
   * `resources` 缺省 = 单 md 安装：只替换 SKILL.md，保留目录内已有资源；
   * `resources` 给出（含空数组）= 整目录安装（zip）：暂存目录写全量后原子替换。
   */
  private withTx<T>(label: string, fn: () => T): T {
    if (!this.storage) return fn()
    return withStorageTransactionAt(join(this.storage.rootDir, '.skill-tx-anchor'), label, fn)
  }

  installUserSkill(
    name: string,
    content: string,
    opts: { global?: boolean; category?: string; tags?: string[] } = {},
    resources?: Array<{ path: string; data: Uint8Array }>,
  ): SkillInfo {
    return this.withTx('skill-install-user', () =>
      this.installUserSkillImpl(name, content, opts, resources),
    )
  }

  private installUserSkillImpl(
    name: string,
    content: string,
    opts: { global?: boolean; category?: string; tags?: string[] } = {},
    resources?: Array<{ path: string; data: Uint8Array }>,
  ): SkillInfo {
    const dir = join(this.skillsDir, name)
    if (this.storage) {
      const prefix = this.userPrefix(name)
      if (resources === undefined) {
        this.storage.writeText(`${prefix}SKILL.md`, content)
      } else {
        for (const resource of resources) {
          if (!validateResourcePath(resource.path)) {
            throw new Error(describeError('SKILL_ZIP_UNSAFE', resource.path))
          }
          if (resource.data.length > SKILL_RESOURCE_MAX_BYTES) {
            throw new Error(describeError('SKILL_ZIP_TOO_LARGE', resource.path))
          }
        }
        const existing = new Set(this.storage.list(prefix))
        const keep = new Set<string>([`${prefix}SKILL.md`])
        for (const resource of resources) {
          if (isSkippedSkillResource(resource.path)) continue
          const rel = `${prefix}${resource.path}`
          keep.add(rel)
          this.storage.writeBlob(rel, Buffer.from(resource.data))
        }
        this.storage.writeText(`${prefix}SKILL.md`, content)
        for (const rel of existing) {
          if (rel === `${prefix}SKILL.md`) continue
          if (!keep.has(rel)) this.storage.deleteBlob(rel)
        }
      }
    } else if (resources === undefined) {
      mkdirSync(dir, { recursive: true })
      // 原子性够用：先写临时文件再改名，避免半截 SKILL.md 被扫描到。
      const tmp = join(dir, 'SKILL.md.tmp')
      const target = join(dir, 'SKILL.md')
      writeFileSync(tmp, content, 'utf8')
      renameSync(tmp, target)
    } else {
      for (const resource of resources) {
        if (!validateResourcePath(resource.path)) {
          throw new Error(describeError('SKILL_ZIP_UNSAFE', resource.path))
        }
        if (resource.data.length > SKILL_RESOURCE_MAX_BYTES) {
          throw new Error(describeError('SKILL_ZIP_TOO_LARGE', resource.path))
        }
      }
      mkdirSync(this.skillsDir, { recursive: true })
      const staging = join(this.skillsDir, `.tmp-${name}-${process.pid}-${Date.now()}`)
      rmSync(staging, { recursive: true, force: true })
      mkdirSync(staging, { recursive: true })
      try {
        writeFileSync(join(staging, 'SKILL.md'), content, 'utf8')
        for (const resource of resources) {
          // 构造产物（__pycache__、.pyc、.DS_Store 等）不落盘：清单里不列它们，
          // 磁盘上也不该留，否则用户看不出它们从哪来、也删不到。
          if (isSkippedSkillResource(resource.path)) continue
          const target = join(staging, resource.path)
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, resource.data)
        }
        rmSync(dir, { recursive: true, force: true })
        renameSync(staging, dir)
      } catch (cause) {
        rmSync(staging, { recursive: true, force: true })
        throw cause
      }
    }

    const index = this.readIndex()
    const existing = index.entries.find((item) => item.name === name && item.source === 'user')
    const entry: SkillIndexEntry = {
      name,
      source: 'user',
      global: opts.global ?? true,
      installedAt: existing?.installedAt ?? Date.now(),
      ...(opts.category ? { category: opts.category } : {}),
      ...(opts.tags && opts.tags.length > 0 ? { tags: opts.tags } : {}),
    }
    index.entries = [
      ...index.entries.filter((item) => !(item.name === name && item.source === 'user')),
      entry,
    ]
    this.writeIndex(index)

    const info = this.listInfo().find((item) => item.name === name && item.source === 'user')
    if (!info) throw new Error(describeError('SKILL_NOT_FOUND', '安装后未能发现技能'))
    return info
  }

  /** 删除用户技能（目录 + 索引）。内置只读；遗留技能不归库管。 */
  remove(name: string): void {
    this.withTx('skill-remove-user', () => this.removeImpl(name))
  }

  private removeImpl(name: string): void {
    const meta = this.list().find((item) => item.name === name)
    if (!meta) throw new Error(describeError('SKILL_NOT_FOUND', name))
    if (meta.source === 'builtin') throw new Error(describeError('SKILL_BUILTIN_RESERVED'))
    if (meta.source !== 'user') {
      throw new Error(describeError('SKILL_NOT_FOUND', '遗留项目技能请在项目内管理或先迁入库'))
    }

    if (this.storage) {
      const prefix = this.userPrefix(name)
      for (const rel of this.storage.list(prefix)) this.storage.deleteBlob(rel)
    } else {
      rmSync(join(this.skillsDir, name), { recursive: true, force: true })
    }
    const index = this.readIndex()
    index.entries = index.entries.filter((item) => !(item.name === name && item.source === 'user'))
    this.writeIndex(index)
  }

  /**
   * 把资源相对路径解析为技能目录内的绝对路径（不读内容）。
   *
   * 两个入口共用一套校验：文本预览（`loadResource`）与「用系统程序打开」。
   * 后者要的是二进制文件，所以这里只管路径与 containment，不管是否文本。
   */
  resolveResourcePath(name: string, resource: string): string {
    const candidates = this.list().filter((item) => item.name === name)
    const meta =
      candidates.find((item) => item.source === 'user') ??
      candidates.find((item) => item.source === 'builtin') ??
      candidates[0]
    if (!meta) throw new Error(describeError('SKILL_NOT_FOUND', name))
    if (!validateResourcePath(resource)) {
      throw new Error(describeError('SKILL_RESOURCE_INVALID', resource))
    }

    if (this.storage && meta.source === 'user') {
      throw new Error('加密模式下技能资源不提供明文物理路径；请通过受控读取接口查看')
    }
    const dir = dirname(meta.location)
    let realDir: string
    let realTarget: string
    try {
      realDir = realpathSync(dir)
      realTarget = realpathSync(join(dir, resource))
    } catch {
      throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
    }
    if (!realTarget.startsWith(realDir + sep)) {
      throw new Error(describeError('SKILL_RESOURCE_INVALID', '路径越出技能目录'))
    }

    try {
      if (!statSync(realTarget).isFile()) throw new Error('not a file')
    } catch {
      throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
    }
    return realTarget
  }

  /**
   * 宿主 mediated 资源读取：只在技能目录内解析相对路径，realpath containment
   * 防符号链接逃逸；仅文本、单文件限大小。不开放任意文件访问。
   */
  loadResource(name: string, resource: string): string {
    if (this.storage) {
      const meta = this.list().find((item) => item.name === name && item.source === 'user')
      if (meta) {
        if (!validateResourcePath(resource)) {
          throw new Error(describeError('SKILL_RESOURCE_INVALID', resource))
        }
        const rel = `${this.userPrefix(name)}${resource}`
        let data: Buffer
        try {
          data = this.storage.readBlob(rel)
        } catch {
          throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
        }
        if (data.length > SKILL_RESOURCE_MAX_BYTES) {
          throw new Error(describeError('SKILL_RESOURCE_TOO_LARGE', `${data.length} 字节`))
        }
        if (data.includes(0)) {
          throw new Error(describeError('SKILL_RESOURCE_INVALID', '不是文本文件'))
        }
        return data.toString('utf8')
      }
    }
    const realTarget = this.resolveResourcePath(name, resource)
    const size = statSync(realTarget).size
    if (size > SKILL_RESOURCE_MAX_BYTES) {
      throw new Error(describeError('SKILL_RESOURCE_TOO_LARGE', `${size} 字节`))
    }

    let text: string
    try {
      text = readFileSync(realTarget, 'utf8')
    } catch {
      throw new Error(describeError('SKILL_RESOURCE_NOT_FOUND', resource))
    }
    if (text.includes('\u0000')) {
      throw new Error(describeError('SKILL_RESOURCE_INVALID', '不是文本文件'))
    }
    return text
  }

  /** 编辑用户技能的分类/标签：只改库索引，不改 SKILL.md 本体。 */
  setMeta(name: string, input: SkillMetaInput): SkillInfo {
    const meta = this.list().find((item) => item.name === name)
    if (!meta) throw new Error(describeError('SKILL_NOT_FOUND', name))
    if (meta.source === 'builtin') throw new Error(describeError('SKILL_BUILTIN_RESERVED'))
    if (meta.source !== 'user') {
      throw new Error(describeError('SKILL_NOT_FOUND', '遗留项目技能请先迁入库'))
    }

    const category = (input.category ?? '').trim()
    const tags = [...new Set((input.tags ?? []).map((tag) => tag.trim()).filter(Boolean))]
    if (category.length > 64) throw new Error('分类过长（最多 64 字符）')
    if (tags.length > 20 || tags.some((tag) => tag.length > 32)) {
      throw new Error('标签不合法：最多 20 个，每个最长 32 字符')
    }

    const index = this.readIndex()
    const entry = index.entries.find((item) => item.name === name && item.source === 'user')
    if (!entry) throw new Error(describeError('SKILL_NOT_FOUND', name))
    if (category) entry.category = category
    else delete entry.category
    if (tags.length > 0) entry.tags = tags
    else delete entry.tags
    this.writeIndex(index)

    const info = this.listInfo().find((item) => item.name === name && item.source === 'user')
    if (!info) throw new Error(describeError('SKILL_NOT_FOUND', '编辑后未能发现技能'))
    return info
  }

  recordUsage(source: SkillSource, name: string): void {
    const event: UsageEvent = { source, name, at: Date.now() }
    if (this.storage) {
      this.storage.appendText('skill-usage.jsonl', `${JSON.stringify(event)}\n`)
      return
    }
    mkdirSync(dirname(this.usagePath), { recursive: true })
    appendFileSync(this.usagePath, `${JSON.stringify(event)}\n`, 'utf8')
  }

  /**
   * 聚合使用统计，键为 source+name。旧事件只有 name：按当前库回填来源
   * （user > builtin > legacy），库里查不到的归 user。无需重写日志文件。
   */
  usageStats(library?: SkillMeta[]): Map<string, SkillUsage> {
    const stats = new Map<string, SkillUsage>()
    let usageText: string | null
    if (this.storage) {
      usageText = this.storage.readTextOrNull('skill-usage.jsonl')
      if (usageText === null) return stats
    } else {
      if (!existsSync(this.usagePath)) return stats
      usageText = readFileSync(this.usagePath, 'utf8')
    }

    const metas = library ?? this.list()
    const sourceByName = new Map<string, SkillSource>()
    for (const meta of metas) {
      const current = sourceByName.get(meta.name)
      if (
        current === undefined ||
        (current === 'project-legacy' && meta.source !== 'project-legacy') ||
        (current === 'builtin' && meta.source === 'user')
      ) {
        sourceByName.set(meta.name, meta.source)
      }
    }

    for (const line of usageText.split('\n')) {
      if (!line.trim()) continue
      let event: UsageEvent
      try {
        event = JSON.parse(line) as UsageEvent
      } catch {
        continue
      }
      if (typeof event.name !== 'string' || typeof event.at !== 'number') continue
      const source: SkillSource =
        event.source === 'builtin' ||
        event.source === 'user' ||
        event.source === 'project-legacy' ||
        event.source === 'plugin'
          ? event.source
          : sourceByName.get(event.name) ?? 'user'
      const key = usageKey(source, event.name)
      const existing = stats.get(key)
      if (existing) {
        existing.count += 1
        existing.lastUsed = Math.max(existing.lastUsed, event.at)
      } else {
        stats.set(key, { count: 1, lastUsed: event.at })
      }
    }

    return stats
  }

  /**
   * 补索引：发现的用户技能没有索引条目时补建（global: true 保持旧全局目录
   * 行为）；内置技能补建为 global: false（默认不启用，由用户显式开启）。
   * 文件已消失的条目按来源清掉。幂等；无变化不落盘。
   */
  ensureIndex(): void {
    const index = this.readIndex()
    const discovered = [
      ...this.scanUserSkills(),
      ...(this.builtinDir ? scanSkillsDir(this.builtinDir, 'builtin') : []),
    ]
    const discoveredKeys = new Set(discovered.map((meta) => `${meta.source}:${meta.name}`))
    const known = new Set(index.entries.map((entry) => `${entry.source}:${entry.name}`))

    let changed = false
    const entries = index.entries.filter((entry) => {
      const keep = discoveredKeys.has(`${entry.source}:${entry.name}`)
      if (!keep) changed = true
      return keep
    })
    for (const meta of discovered) {
      if (known.has(`${meta.source}:${meta.name}`)) continue
      entries.push({
        name: meta.name,
        source: meta.source === 'builtin' ? 'builtin' : 'user',
        global: meta.source !== 'builtin',
        installedAt: Date.now(),
        ...(meta.category ? { category: meta.category } : {}),
        ...(meta.tags ? { tags: meta.tags } : {}),
      })
      changed = true
    }

    if (changed) this.writeIndex({ version: 1, entries })
  }

  private readIndex(): IndexShape {
    let parsed: unknown
    if (this.storage) {
      parsed = this.storage.readJsonOrNull<unknown>('skills-index.json')
      if (parsed === null) return { version: 1, entries: [] }
      if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as Partial<IndexShape>).entries)) {
        throw new Error('加密技能索引结构无效，拒绝按空索引覆盖')
      }
    } else {
      if (!existsSync(this.indexPath)) return { version: 1, entries: [] }
      try {
        parsed = JSON.parse(readFileSync(this.indexPath, 'utf8')) as unknown
      } catch {
        return { version: 1, entries: [] }
      }
      if (typeof parsed !== 'object' || parsed === null) return { version: 1, entries: [] }
    }
    const record = parsed as Partial<IndexShape>
    const entries = Array.isArray(record.entries)
      ? record.entries.filter(
          (entry): entry is SkillIndexEntry =>
            typeof entry === 'object' &&
            entry !== null &&
            typeof entry.name === 'string' &&
            (entry.source === 'user' || entry.source === 'builtin') &&
            typeof entry.global === 'boolean',
        )
      : []
    return { version: 1, entries }
  }

  private writeIndex(index: IndexShape): void {
    if (this.storage) {
      this.storage.writeJson('skills-index.json', index)
      return
    }
    writeJsonFileAtomic(this.indexPath, index)
  }
}