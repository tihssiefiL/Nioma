import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { describeError, type ProjectHandoff, type ProjectHandoffInput } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { assertGeneralSessionId, generalWorkspacePath } from './general-workspace'
import { isInsideBase, toReal } from './workspace'

/**
 * 项目转交结构化记录（ProjectHandoff）。
 *
 * 存在宿主管理的会话数据目录 `<配置根>/sessions/<sessionId>/handoffs.json`
 * （与 events.jsonl 同一个会话目录），**不放在 Agent 可写的通用工作目录里**，
 * 避免普通文件工具直接改动这份内部元数据。
 *
 * 项目身份（projectId / projectName）由主进程按**最新项目登记表**补全：模型只能
 * 给出项目根，不能自己填 ID。项目根的归属按「精确根目录 → 最深包含目录」解析，
 * 与项目登记顺序无关；父子项目嵌套时子项目不会被认成父项目。
 */

export interface HandoffRegistryProject {
  id: string
  name: string
  root: string
}

export interface ProjectHandoffStoreOptions {
  /** 最新项目登记表（每次现取，不缓存快照）。 */
  listProjects: () => HandoffRegistryProject[]
  /**
   * 复核目标目录是否属于当前会话的有效目录授权（或来自可信扫描记录）。
   * 缺省不做限制（测试用）；主进程构造时必须传入。
   */
  isRootAuthorized?: (sessionId: string, realRoot: string) => boolean
  now?: () => number
}

const FILE_NAME = 'handoffs.json'
const MAX_ENTRIES = 50
const MAX_TITLE_CHARS = 300
const MAX_SUMMARY_CHARS = 8000
const MAX_ITEMS = 50
const MAX_ITEM_CHARS = 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function sanitizeList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    const text = clampText(item, MAX_ITEM_CHARS)
    if (!text) continue
    if (out.includes(text)) continue
    out.push(text)
    if (out.length >= MAX_ITEMS) break
  }
  return out
}

function isHandoff(value: unknown): value is ProjectHandoff {
  if (!isRecord(value)) return false
  return (
    typeof value.projectRoot === 'string' &&
    typeof value.projectName === 'string' &&
    typeof value.title === 'string' &&
    typeof value.summary === 'string' &&
    typeof value.sourceSessionId === 'string' &&
    typeof value.createdAt === 'number' &&
    (value.projectId === undefined || typeof value.projectId === 'string')
  )
}

interface ProjectRootEntry {
  project: HandoffRegistryProject
  realRoot: string
  /** 根路径段数：越深说明是越贴身的包含项目。 */
  depth: number
}

/**
 * 把目标真实路径解析成「已登记项目」。
 *
 * 顺序：精确命中项目根 → 包含目标路径的最深项目（同深度按 id 字典序兜底）→ 无。
 * 完全不依赖项目登记表的排列顺序，父子项目嵌套时返回最内层的那个。
 */
export function resolveRegisteredProject(
  projects: readonly HandoffRegistryProject[],
  realRoot: string,
): HandoffRegistryProject | undefined {
  const entries: ProjectRootEntry[] = []
  for (const project of projects) {
    let root: string
    try {
      root = toReal(project.root)
    } catch {
      continue
    }
    entries.push({
      project,
      realRoot: root,
      depth: root.split(/[\\/]+/).filter(Boolean).length,
    })
  }

  const exact = entries
    .filter((entry) => entry.realRoot === realRoot)
    .sort((a, b) => a.project.id.localeCompare(b.project.id))[0]
  if (exact) return exact.project

  const containing = entries
    .filter((entry) => isInsideBase(realRoot, entry.realRoot))
    .sort(
      (a, b) =>
        b.depth - a.depth ||
        b.realRoot.length - a.realRoot.length ||
        a.project.id.localeCompare(b.project.id),
    )[0]
  return containing?.project
}

/** 宿主管理的会话目录里的一份转交记录文件（Agent 不能通过文件工具写入）。 */
function hostHandoffFile(sessionId: string): string {
  return join(getConfigDir(), 'sessions', assertGeneralSessionId(sessionId), FILE_NAME)
}

/** 旧位置：通用会话可写的工作目录。只用于兼容读取与迁移。 */
function legacyHandoffFile(sessionId: string): string | null {
  try {
    return join(generalWorkspacePath(sessionId), FILE_NAME)
  } catch {
    return null
  }
}

function normalizeStored(item: ProjectHandoff): ProjectHandoff {
  return {
    ...item,
    evidence: Array.isArray(item.evidence) ? item.evidence.filter((e) => typeof e === 'string') : [],
    suggestions: Array.isArray(item.suggestions)
      ? item.suggestions.filter((s) => typeof s === 'string')
      : [],
  }
}

function readHandoffFile(file: string): ProjectHandoff[] {
  if (!existsSync(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isHandoff).map(normalizeStored)
  } catch {
    return []
  }
}

/**
 * 旧位置（Agent 可写工作目录）里的历史迁移来源。
 *
 * 只有整份文件**严格符合历史转交记录格式**——非空数组、每条结构完整、
 * `sourceSessionId` 与当前会话一致、项目根可解析——才认定为 Nioma 的历史数据；
 * 否则一律视为普通用户文件，保持原样不动。
 */
interface LegacyMigrationSource {
  file: string
  /** 校验时读到的原始文本：删除前再比对一次，内容被改过就保留。 */
  raw: string
  /** 重新按最新项目登记表解析身份后的记录（不信任旧文件里的 projectId）。 */
  records: ProjectHandoff[]
}

function hasCompleteShape(value: unknown): value is ProjectHandoff {
  if (!isHandoff(value)) return false
  return (
    Array.isArray(value.evidence) &&
    value.evidence.every((item) => typeof item === 'string') &&
    Array.isArray(value.suggestions) &&
    value.suggestions.every((item) => typeof item === 'string') &&
    Number.isFinite(value.createdAt) &&
    value.title.trim().length > 0 &&
    value.summary.trim().length > 0 &&
    isAbsolute(value.projectRoot)
  )
}

function readLegacyMigrationSource(
  projects: readonly HandoffRegistryProject[],
  sessionId: string,
): LegacyMigrationSource | null {
  const file = legacyHandoffFile(sessionId)
  if (!file || !existsSync(file)) return null
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_ENTRIES) return null
  if (!parsed.every(hasCompleteShape)) return null
  if (!parsed.every((item) => item.sourceSessionId === sessionId)) return null

  const records: ProjectHandoff[] = []
  for (const item of parsed) {
    let root: string
    try {
      root = toReal(item.projectRoot)
    } catch {
      return null
    }
    // 旧文件在 Agent 可写目录里：项目身份不直接信任，按真实路径从登记表重新解析。
    const registered = resolveRegisteredProject(projects, root)
    records.push(
      normalizeStored({
        ...(registered ? { projectId: registered.id } : {}),
        projectRoot: registered ? toReal(registered.root) : root,
        projectName: registered ? registered.name : basename(root) || root,
        title: item.title,
        summary: item.summary,
        evidence: item.evidence,
        suggestions: item.suggestions,
        sourceSessionId: item.sourceSessionId,
        ...(typeof item.source === 'string' && item.source.trim()
          ? { source: item.source.trim().slice(0, 120) }
          : {}),
        createdAt: item.createdAt,
      }),
    )
  }
  return { file, raw, records }
}

export class ProjectHandoffStore {
  private readonly now: () => number

  constructor(private readonly options: ProjectHandoffStoreOptions) {
    this.now = options.now ?? (() => Date.now())
  }

  /**
   * 某个通用会话名下的全部结构化转交记录。
   *
   * 新位置已有文件时只看新位置（不再碰旧位置）；新位置还没有文件时，才按严格
   * 校验兼容读取旧位置的历史记录。
   */
  list(sessionId: string): ProjectHandoff[] {
    let file: string
    try {
      file = hostHandoffFile(sessionId)
    } catch {
      return []
    }
    if (existsSync(file)) return readHandoffFile(file)
    return readLegacyMigrationSource(this.options.listProjects(), sessionId)?.records ?? []
  }

  /**
   * 记录一份项目转交内容：校验授权范围与内容，按最新项目登记表补全项目身份，
   * 同一项目（同 projectId，或同真实路径）只保留最新一条。
   */
  record(sessionId: string, input: ProjectHandoffInput): ProjectHandoff {
    const title = clampText(input?.title, MAX_TITLE_CHARS)
    const summary = clampText(input?.summary, MAX_SUMMARY_CHARS)
    if (!title || !summary) {
      throw new Error(describeError('HANDOFF_INVALID', '缺少标题或摘要'))
    }
    const rawRoot = typeof input?.projectRoot === 'string' ? input.projectRoot.trim() : ''
    if (!rawRoot || !isAbsolute(rawRoot)) {
      throw new Error(describeError('HANDOFF_INVALID', '项目根必须是绝对路径'))
    }
    let realRoot: string
    try {
      realRoot = toReal(rawRoot)
    } catch {
      throw new Error(describeError('HANDOFF_INVALID', '项目根无法解析为真实路径'))
    }

    // 写入前复核：目标目录必须属于本会话当前有效的目录授权（扫描用到的根也是
    // 从这些授权里来的），不能用模型随手填的路径把内容关联到无关项目。
    if (this.options.isRootAuthorized && !this.options.isRootAuthorized(sessionId, realRoot)) {
      throw new Error(
        describeError('HANDOFF_INVALID', '目标目录不在本会话的有效目录授权范围内，不能关联到项目'),
      )
    }

    // 项目身份由主进程决定：模型只给路径，ID 与展示名从登记表里查。
    const registered = resolveRegisteredProject(this.options.listProjects(), realRoot)

    const handoff: ProjectHandoff = {
      ...(registered ? { projectId: registered.id } : {}),
      projectRoot: registered ? toReal(registered.root) : realRoot,
      projectName: registered ? registered.name : basename(realRoot) || realRoot,
      title,
      summary,
      evidence: sanitizeList(input?.evidence),
      suggestions: sanitizeList(input?.suggestions),
      sourceSessionId: sessionId,
      ...(typeof input?.source === 'string' && input.source.trim()
        ? { source: input.source.trim().slice(0, 120) }
        : {}),
      createdAt: this.now(),
    }

    const target = hostHandoffFile(sessionId)
    const hasHostFile = existsSync(target)
    // 只有新位置还没有记录时，才可能有「旧位置历史记录」需要顺带迁移；此时旧文件
    // 也必须是严格校验通过的历史转交数据，否则当作普通用户文件原样保留。
    const legacy = hasHostFile ? null : readLegacyMigrationSource(this.options.listProjects(), sessionId)
    const existing = hasHostFile ? readHandoffFile(target) : (legacy?.records ?? [])
    const sameProject = (a: ProjectHandoff, b: ProjectHandoff): boolean =>
      a.projectId !== undefined && b.projectId !== undefined
        ? a.projectId === b.projectId
        : a.projectRoot === b.projectRoot
    const next = [...existing.filter((item) => !sameProject(item, handoff)), handoff].slice(-MAX_ENTRIES)

    mkdirSync(dirname(target), { recursive: true })
    const temp = `${target}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(temp, target)

    // 一次性清理旧文件：仅在本次确实是「历史迁移」时，且内容仍与校验时一致才删。
    // 无法确认归属的普通同名文件、被改过的文件、迁移完成后再出现在旧位置的文件都不动。
    if (legacy) {
      try {
        if (readFileSync(legacy.file, 'utf8') === legacy.raw) rmSync(legacy.file, { force: true })
      } catch {
        // 旧文件删不掉不影响新记录生效
      }
    }
    return handoff
  }
}
