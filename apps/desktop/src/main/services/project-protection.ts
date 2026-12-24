import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  describeError,
  type DirectoryGrantMode,
  type DirectoryGrantProjectHit,
  type DirectoryGrantProtection,
  type ProtectedWriteOperation,
} from '@nioma/protocol'
import { toReal } from './workspace'

/**
 * B1.1 项目保护优先于目录授权。
 *
 * 两份能力都在这里：
 *
 * 1. 授权时裁决（`resolveDirectoryGrantVerdict`）：用户申请写入某个目录根时，
 *    按**最新项目登记表**判断它相对已登记项目（含归档项目）的位置。
 *    项目根 / 子目录只授只读；包含项目的父目录只授只读，并列出受保护子树；
 *    未登记 Git 仓库需要用户显式确认；普通外部目录照旧可写。
 * 2. 写入前复核（`evaluateWriteProtection` / `assertWriteProtection`）：
 *    每一次实际写入、删除、移动都重新按最新登记表判断，避免「目录先获写授权、
 *    之后才被导入为项目」或「先授权父目录、事后新增项目」继续写入。
 *
 * 两份能力都不缓存项目快照：调用方每次现取 `listProjects()`，判断完全由真实路径
 * 和项目根的位置关系得出。
 */

/** 项目登记表里的最小信息（`ProjectRecord` 结构兼容）。 */
export interface RegisteredProject {
  id: string
  name: string
  root: string
  /** 已归档项目仍然受保护（保留登记）。 */
  archived?: boolean
}

/** 目标路径相对某个项目根的位置关系。 */
export type ProjectPathRelation = 'root' | 'child' | 'ancestor'

export interface ProjectProtectionHit {
  project: RegisteredProject
  /** 项目根的 realpath 归一化结果。 */
  realRoot: string
  relation: ProjectPathRelation
  /** `child` 时为目标在项目内的相对路径（POSIX 分隔）。 */
  relativePath?: string
}

export interface ProtectionPathOptions {
  /**
   * 是否按不区分大小写比较路径段。
   *
   * 缺省按平台：Windows 与 macOS 的默认卷不区分大小写，Linux 区分。
   * 保守方向：把两个不同大小写的路径视为同一位置，宁可多保护也不漏判。
   */
  caseInsensitive?: boolean
}

/**
 * 路径段比较（B1.1）。
 *
 * 按段比较而不是字符串前缀：`/work/project-2` 不是 `/work/project` 的子目录。
 * 比较前两条路径都已经过 `toReal`（展开符号链接 / Windows junction / 8.3 短名，
 * 不存在的尾部向上找最近存在的祖先再拼回），所以别名与尚不存在的目标也落在
 * 同一套真实路径上。
 */
export function classifyPathAgainstProjects(
  targetPath: string,
  projects: readonly RegisteredProject[],
  options: ProtectionPathOptions = {},
): ProjectProtectionHit[] {
  const caseInsensitive = options.caseInsensitive ?? defaultCaseInsensitive()
  const target = toReal(targetPath)
  const targetSegments = pathSegments(target, caseInsensitive)
  const hits: ProjectProtectionHit[] = []

  for (const project of projects) {
    if (!project || typeof project.root !== 'string' || project.root === '') continue
    const realRoot = toReal(project.root)
    const rootSegments = pathSegments(realRoot, caseInsensitive)
    const relation = relationBetween(targetSegments.normalized, rootSegments.normalized)
    if (!relation) continue
    hits.push({
      project,
      realRoot,
      relation: relation.relation,
      ...(relation.relation === 'child'
        ? { relativePath: relativeSegments(targetSegments.original, rootSegments.original) }
        : {}),
    })
  }

  // 命中项目根 / 子目录的排在祖先目录之前：裁决时最先看「目标就在项目里」。
  const order: Record<ProjectPathRelation, number> = { root: 0, child: 1, ancestor: 2 }
  return hits.sort((a, b) => order[a.relation] - order[b.relation])
}

/** 授权时裁决结果（主进程是唯一裁决者，渲染层与模型都不能绕过）。 */
export interface DirectoryGrantVerdict {
  /** 归一化后的真实路径。 */
  root: string
  requestedMode: DirectoryGrantMode
  /** 实际生效的读写级别（可能被降级为只读）。 */
  mode: DirectoryGrantMode
  /** 命中的受保护项目（即使最终是只读也给，用于授权卡片展示）。 */
  projects: DirectoryGrantProjectHit[]
  /** 请求写但被降级 / 需确认时的原因；未命中任何保护规则时缺省。 */
  protection?: DirectoryGrantProtection
}

export interface DirectoryGrantVerdictInput {
  /** 用户选中的目录根（原始路径即可，这里会做真实路径归一化）。 */
  root: string
  requestedMode: DirectoryGrantMode
  /** 最新项目登记表（调用方每次现取，不能传缓存快照）。 */
  projects: readonly RegisteredProject[]
  /** 用户是否已明确确认对未登记 Git 仓库授予写权限。 */
  confirmUnregisteredGit?: boolean
  caseInsensitive?: boolean
}

/**
 * 授权时裁决（纯函数）。
 *
 * | 用户选择 | 裁决 |
 * | --- | --- |
 * | 项目根或其子目录 | 只授只读（不提供强制写入） |
 * | 包含项目的父目录 | 只授只读并列出受保护子树，引导缩小选择 |
 * | 未登记 Git 仓库 | 未确认写时只授只读并提示可能存在未提交工作 |
 * | 普通外部目录 | 按请求授予读 / 写 |
 *
 * 读取在任何情况下都需要先有这份授权（本函数只决定权限级别，不代替用户确认）。
 */
export function resolveDirectoryGrantVerdict(input: DirectoryGrantVerdictInput): DirectoryGrantVerdict {
  const root = toReal(input.root)
  const hits = classifyPathAgainstProjects(root, input.projects, {
    ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
  })
  const inside = hits.filter((hit) => hit.relation === 'root' || hit.relation === 'child')
  const ancestors = hits.filter((hit) => hit.relation === 'ancestor')

  if (inside.length > 0) {
    const reason = inside.some((hit) => hit.relation === 'root') ? 'project-root' : 'project-child'
    const projects = toProjectHits(inside)
    const primary = inside.find((hit) => hit.relation === 'root') ?? inside[0]!
    return {
      root,
      requestedMode: input.requestedMode,
      mode: 'read',
      projects,
      ...(input.requestedMode === 'write'
        ? {
            protection: {
              reason,
              projects,
              confirmable: false,
              message: describeError(
                'PROJECT_PROTECTED',
                `命中已登记项目「${primary.project.name}」（${primary.realRoot}），Chat 对已登记项目最多只读；需要修改请转交项目会话`,
              ),
            },
          }
        : {}),
    }
  }

  if (ancestors.length > 0) {
    const projects = toProjectHits(ancestors)
    const subtrees = ancestors.map((hit) => `${hit.project.name}（${hit.realRoot}）`).join('、')
    return {
      root,
      requestedMode: input.requestedMode,
      mode: 'read',
      projects,
      ...(input.requestedMode === 'write'
        ? {
            protection: {
              reason: 'project-ancestor',
              projects,
              confirmable: false,
              message: describeError(
                'PROJECT_PROTECTED',
                `所选目录包含受保护项目：${subtrees}；无法可靠排除这些子树，本次只授只读，请缩小选择到不受保护的子目录`,
              ),
            },
          }
        : {}),
    }
  }

  if (input.requestedMode === 'write' && looksLikeGitRepository(root)) {
    if (input.confirmUnregisteredGit !== true) {
      return {
        root,
        requestedMode: input.requestedMode,
        mode: 'read',
        projects: [],
        protection: {
          reason: 'unregistered-git-repo',
          projects: [],
          confirmable: true,
          message: describeError(
            'PROJECT_PROTECTED',
            `「${root}」是未登记的 Git 仓库，可能存在未提交的工作；确认后才能授予写权限，本次只授只读`,
          ),
        },
      }
    }
  }

  return { root, requestedMode: input.requestedMode, mode: input.requestedMode, projects: [] }
}

export interface WriteProtectionInput {
  /**
   * 本次操作涉及的全部路径：写入 / 创建 / 编辑的目标，删除的目标，
   * 移动 / 重命名的源与目标。
   */
  paths: readonly string[]
  operation: ProtectedWriteOperation
  /** 最新项目登记表（调用方每次现取，不能传缓存快照）。 */
  projects: readonly RegisteredProject[]
  /**
   * 本会话自己绑定的项目 id；通用（Chat）会话没有。
   * 只有这个项目自己的路径允许写入——其余受保护项目一律拒绝。
   */
  ownProjectId?: string
  caseInsensitive?: boolean
}

export interface WriteProtectionDecision {
  allowed: boolean
  /** 命中并导致拒绝的受保护项目与位置关系。 */
  hits: ProjectProtectionHit[]
  /** 拒绝时的中文说明。 */
  message?: string
}

/**
 * 写入前复核（纯函数）。
 *
 * - 目标在受保护项目内（项目根或其子目录）：只有该会话自己绑定的项目可写，
 *   其余一律拒绝（Chat 没有绑定项目，所以任何受保护项目都只读）。
 * - 目标是包含受保护项目的祖先目录：永远拒绝——删除 / 移动祖先目录会连带
 *   动到受保护项目，即使它是自己的项目也不行。
 * - 任何无法确定的位置（路径解析失败、项目根为空）不在这里放行：调用方拿到
 *   `allowed: false` 就拒绝。
 */
export function evaluateWriteProtection(input: WriteProtectionInput): WriteProtectionDecision {
  const blocked: ProjectProtectionHit[] = []
  const seen = new Set<string>()

  for (const path of input.paths) {
    if (typeof path !== 'string' || path.trim() === '') continue
    for (const hit of classifyPathAgainstProjects(path, input.projects, {
      ...(input.caseInsensitive !== undefined ? { caseInsensitive: input.caseInsensitive } : {}),
    })) {
      const block =
        hit.relation === 'ancestor' ||
        input.ownProjectId === undefined ||
        hit.project.id !== input.ownProjectId
      if (!block) continue
      const key = `${hit.project.id}:${hit.relation}`
      if (seen.has(key)) continue
      seen.add(key)
      blocked.push(hit)
    }
  }

  if (blocked.length === 0) return { allowed: true, hits: [] }

  const detail = blocked
    .map((hit) => {
      const where = hit.relation === 'ancestor' ? '包含受保护项目' : hit.relation === 'root' ? '项目根' : '项目子目录'
      return `「${hit.project.name}」${hit.relation === 'ancestor' ? '' : `${where} `}（${hit.realRoot}）`
    })
    .join('、')
  const ancestor = blocked.some((hit) => hit.relation === 'ancestor')
  return {
    allowed: false,
    hits: blocked,
    message: describeError(
      'PROJECT_PROTECTED',
      ancestor
        ? `操作涉及包含受保护项目的祖先目录：${detail}，拒绝删除或移动`
        : `目标位于受保护项目内：${detail}，Chat 对已登记项目最多只读`,
    ),
  }
}

/** 写入前复核，拒绝时抛错（错误信息带 PROJECT_PROTECTED 码与命中的项目）。 */
export function assertWriteProtection(input: WriteProtectionInput): void {
  const decision = evaluateWriteProtection(input)
  if (!decision.allowed) {
    throw new Error(decision.message ?? describeError('PROJECT_PROTECTED'))
  }
}

/** 目标目录是否是未登记的 Git 仓库（`.git` 目录，或 worktree / submodule 的 `.git` 文件）。 */
export function looksLikeGitRepository(realPath: string): boolean {
  try {
    return existsSync(join(realPath, '.git'))
  } catch {
    return false
  }
}

/** 命中项目转成协议里的展示结构（真实路径与关系）。 */
function toProjectHits(hits: readonly ProjectProtectionHit[]): DirectoryGrantProjectHit[] {
  return hits.map((hit) => ({
    id: hit.project.id,
    name: hit.project.name,
    root: hit.realRoot,
    relation: hit.relation,
    ...(hit.project.archived !== undefined ? { archived: hit.project.archived } : {}),
  }))
}

/** Windows 与 macOS 的默认卷不区分大小写；Linux 区分。 */
function defaultCaseInsensitive(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
}

function pathSegments(
  realPath: string,
  caseInsensitive: boolean,
): { normalized: string[]; original: string[] } {
  const original = realPath.split(/[\\/]+/).filter((segment) => segment.length > 0)
  const normalized = caseInsensitive ? original.map((segment) => segment.toLowerCase()) : original
  return { normalized, original }
}

function relativeSegments(target: readonly string[], root: readonly string[]): string {
  return target.slice(root.length).join('/')
}

function relationBetween(
  target: readonly string[],
  root: readonly string[],
): { relation: ProjectPathRelation } | null {
  if (root.length === 0) return null
  const shared = Math.min(target.length, root.length)
  for (let index = 0; index < shared; index += 1) {
    if (target[index] !== root[index]) return null
  }
  if (target.length === root.length) return { relation: 'root' }
  if (target.length < root.length) return { relation: 'ancestor' }
  return { relation: 'child' }
}
