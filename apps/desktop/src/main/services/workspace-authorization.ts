import { existsSync, lstatSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  LinkedRootMode,
  ProjectLinkedRoot,
  ProjectWorkspaceBinding,
} from '@nioma/protocol'
import { describeError } from '@nioma/protocol'
import { isForbiddenRootPath, isInsideBase, toReal } from './workspace'

/**
 * 当前安装的工作区绑定与授权（第二十五轮 P0）。
 *
 * 历史项目记录、原始项目路径、当前设备上的项目绑定、当前安装获得的 WorkspaceGrant
 * 是四个不同概念，这里只做唯一一处判定：
 * - `workspaceBinding.status === 'requires-rebind'`（或安装实例不匹配）时，
 *   项目根与全部外部引用都不产生 WorkspaceGrant；
 * - `linkedRoot.authorizationPending === true`（或授权安装不匹配）时，
 *   该外部引用不产生 WorkspaceGrant；
 * - 普通应用重启/同一安装内旧记录（缺少 binding）保持既有授权语义兼容。
 */

export interface WorkspaceAuthorityProject {
  id?: string
  root: string
  createdAt?: number
  linkedRoots?: ProjectLinkedRoot[]
  workspaceBinding?: ProjectWorkspaceBinding
}

export function isWorkspacePending(project: WorkspaceAuthorityProject): boolean {
  return project.workspaceBinding?.status === 'requires-rebind'
}

/** 当前安装可见的项目根（仅 active 时有效；pending 时返回原始记录路径用于展示）。 */
export function workspaceRootOf(project: WorkspaceAuthorityProject): string {
  return project.workspaceBinding?.boundRoot ?? project.root
}

export function workspaceRootModeOf(project: WorkspaceAuthorityProject): LinkedRootMode {
  return project.workspaceBinding?.rootMode === 'read' ? 'read' : 'write'
}

export function assertWorkspaceActive(
  project: WorkspaceAuthorityProject,
  action?: string,
): void {
  if (!isWorkspacePending(project)) return
  throw new Error(
    describeError(
      'WORKSPACE_REAUTH_REQUIRED',
      action ? `无法${action}：工作区待重新绑定/授权` : undefined,
    ),
  )
}

export type WorkspacePermission = 'read' | 'write'

export type WorkspaceLinkAuthorizationState =
  | 'authorized-read'
  | 'authorized-write'
  | 'pending'
  | 'missing'

export interface WorkspaceAuthorizationSnapshot {
  /** 项目根是否处于当前安装的 active 绑定。 */
  bound: boolean
  /** 跨安装恢复后待重新绑定/授权。 */
  pending: boolean
  /** 项目根是否可读。 */
  readable: boolean
  /** 项目根是否可写。 */
  writable: boolean
  /** 当前安装可见的项目根（pending 时可能为历史原始路径）。 */
  root: string
  /** 项目根授权档位。 */
  rootMode: LinkedRootMode
  /** 项目根目录是否真实存在且为目录。 */
  rootAvailable: boolean
}

/**
 * 统一授权判定：所有业务入口都从这里回答「是否已绑定 / 是否可读 / 是否可写」，
 * 不复用相邻模块各自拼装的布尔判断。
 */
export function workspaceAuthorization(
  project: WorkspaceAuthorityProject,
): WorkspaceAuthorizationSnapshot {
  const binding = project.workspaceBinding
  const pending = isWorkspacePending(project)
  const bound = !pending && Boolean(binding?.status === 'active' || binding === undefined)
  const root = workspaceRootOf(project)
  const rootMode = workspaceRootModeOf(project)
  let rootAvailable = false
  if (bound && root) {
    try {
      rootAvailable = existsSync(root) && lstatSync(root).isDirectory()
    } catch {
      rootAvailable = false
    }
  }
  return {
    bound,
    pending,
    readable: bound && rootAvailable,
    writable: bound && rootAvailable && rootMode === 'write',
    root,
    rootMode,
    rootAvailable,
  }
}

export function isWorkspaceBound(project: WorkspaceAuthorityProject): boolean {
  return workspaceAuthorization(project).bound
}

export function canReadWorkspace(project: WorkspaceAuthorityProject): boolean {
  return workspaceAuthorization(project).readable
}

export function canWriteWorkspace(project: WorkspaceAuthorityProject): boolean {
  return workspaceAuthorization(project).writable
}

/** 需要读取工作区时的统一断言。 */
export function assertWorkspaceReadable(
  project: WorkspaceAuthorityProject,
  action?: string,
): void {
  assertWorkspaceActive(project, action)
  const auth = workspaceAuthorization(project)
  if (!auth.rootAvailable) {
    throw new Error(
      describeError(
        'WORKSPACE_DIR_MISSING',
        action ? `无法${action}：项目目录不存在` : undefined,
      ),
    )
  }
}

/** 需要修改工作区（或执行会产生工作区副作用的操作）时的统一断言。 */
export function assertWorkspaceWritable(
  project: WorkspaceAuthorityProject,
  action?: string,
): void {
  assertWorkspaceActive(project, action)
  const auth = workspaceAuthorization(project)
  if (auth.rootMode !== 'write') {
    throw new Error(
      describeError(
        'WORKSPACE_READ_ONLY',
        action ? `无法${action}：项目工作区当前为只读授权` : undefined,
      ),
    )
  }
  if (!auth.rootAvailable) {
    throw new Error(
      describeError(
        'WORKSPACE_DIR_MISSING',
        action ? `无法${action}：项目目录不存在` : undefined,
      ),
    )
  }
}

/** 单条外部引用在给定权限需求下的统一授权判定。 */
export function isWorkspacePathAllowed(
  project: WorkspaceAuthorityProject,
  path: string,
  need: WorkspacePermission,
): boolean {
  const auth = workspaceAuthorization(project)
  if (!auth.readable) return false
  const root = auth.root
  if (!root) return false
  let insideRoot = false
  let insideLink: ProjectLinkedRoot | undefined
  try {
    const real = toReal(path)
    insideRoot = isInsideBase(real, toReal(root))
    if (!insideRoot) {
      insideLink = effectiveLinkedRoots(project).find((link) => {
        try {
          return isInsideBase(real, toReal(link.path))
        } catch {
          return false
        }
      })
    }
  } catch {
    return false
  }
  if (insideRoot) return need === 'read' || auth.rootMode === 'write'
  if (!insideLink) return false
  if (need === 'read') return true
  return insideLink.mode === 'write'
}

/** 外部引用的授权状态（含待授权/不存在）。 */
export function linkedRootAuthorizationState(
  project: WorkspaceAuthorityProject,
  linkId: string,
): WorkspaceLinkAuthorizationState {
  const link = (project.linkedRoots ?? []).find((item) => item.id === linkId)
  if (!link) return 'missing'
  if (
    isWorkspacePending(project) ||
    !isLinkedRootAuthorized(link, project.workspaceBinding)
  ) {
    return 'pending'
  }
  return link.mode === 'write' ? 'authorized-write' : 'authorized-read'
}

/** 一条外部引用在当前安装是否有效（已明确授权且安装实例匹配）。 */
export function isLinkedRootAuthorized(
  link: ProjectLinkedRoot,
  binding?: ProjectWorkspaceBinding,
): boolean {
  if (link.authorizationPending === true) return false
  if (
    binding?.installationId &&
    link.authorizedInstallationId &&
    link.authorizedInstallationId !== binding.installationId
  ) {
    return false
  }
  return true
}

/** 当前安装有效的外部引用授权列表（过滤待授权/安装不匹配项）。 */
export function effectiveLinkedRoots(project: WorkspaceAuthorityProject): ProjectLinkedRoot[] {
  if (isWorkspacePending(project)) return []
  return (project.linkedRoots ?? []).filter((link) =>
    isLinkedRootAuthorized(link, project.workspaceBinding),
  )
}

export interface NormalizeWorkspaceOptions {
  /** 当前加密实验安装实例 id；明文/普通模式为空。 */
  installationId?: string | null
  /** 同一安装内缺失 binding 的旧记录自动视为 active（兼容普通升级）。 */
  legacyActive?: boolean
  now?: () => number
}

function cleanBinding(value: unknown): ProjectWorkspaceBinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Partial<ProjectWorkspaceBinding>
  if (raw.status !== 'active' && raw.status !== 'requires-rebind') return undefined
  const binding: ProjectWorkspaceBinding = { status: raw.status }
  if (typeof raw.installationId === 'string' && raw.installationId) {
    binding.installationId = raw.installationId
  }
  if (typeof raw.boundRoot === 'string' && raw.boundRoot) binding.boundRoot = raw.boundRoot
  if (raw.rootMode === 'read' || raw.rootMode === 'write') binding.rootMode = raw.rootMode
  if (typeof raw.boundAt === 'number' && Number.isFinite(raw.boundAt)) binding.boundAt = raw.boundAt
  if (typeof raw.originalRoot === 'string' && raw.originalRoot) {
    binding.originalRoot = raw.originalRoot
  }
  return binding
}

/**
 * 读取时的授权态归一化：
 * - 已有 binding 但安装实例与当前安装不一致 -> 强制待重新绑定；
 * - 缺少 binding 且当前为加密实验安装 -> 同一安装旧记录补成 active 绑定；
 * - 缺少 binding 且明文/普通模式 -> 继续按旧语义 active。
 */
export function normalizeProjectWorkspaceBinding<T extends WorkspaceAuthorityProject>(
  project: T,
  options: NormalizeWorkspaceOptions = {},
): T {
  const now = options.now ?? Date.now
  const installationId = options.installationId ?? null
  const parsed = cleanBinding(project.workspaceBinding)
  let binding: ProjectWorkspaceBinding | undefined
  if (parsed) {
    binding = { ...parsed }
    if (installationId && binding.installationId && binding.installationId !== installationId) {
      binding = {
        ...binding,
        status: 'requires-rebind',
        originalRoot: binding.originalRoot ?? binding.boundRoot ?? project.root,
      }
      delete binding.boundRoot
    }
    if (binding.status === 'requires-rebind') {
      binding = {
        ...binding,
        originalRoot: binding.originalRoot ?? project.root,
      }
      delete binding.boundRoot
      if (installationId) binding.installationId = installationId
    }
  } else if (options.legacyActive !== false && project.root) {
    binding = {
      status: 'active',
      ...(installationId ? { installationId } : {}),
      boundRoot: project.root,
      rootMode: 'write',
      boundAt: project.createdAt ?? now(),
    }
  }

  const linkedRoots = (project.linkedRoots ?? []).map((link) => {
    const next: ProjectLinkedRoot = { ...link }
    if (binding?.status === 'requires-rebind') {
      next.authorizationPending = true
      delete next.authorizedAt
      delete next.authorizedInstallationId
      return next
    }
    if (
      installationId &&
      next.authorizationPending !== true &&
      next.authorizedInstallationId &&
      next.authorizedInstallationId !== installationId
    ) {
      next.authorizationPending = true
      delete next.authorizedAt
      delete next.authorizedInstallationId
    }
    return next
  })

  return {
    ...project,
    ...(linkedRoots.length > 0 ? { linkedRoots } : {}),
    ...(binding ? { workspaceBinding: binding } : {}),
  }
}

export interface MarkRestoredWorkspaceOptions {
  targetInstallationId: string
  restoredAt: number
}

/**
 * 跨安装恢复：保留项目 id/名称/历史记录与原始路径，但项目根与全部外部引用
 * 一律进入待重新绑定/待逐项重新授权状态（绝不因同名路径存在自动授权）。
 */
export function markRestoredProjectForReauthorization(
  project: Record<string, unknown>,
  options: MarkRestoredWorkspaceOptions,
): Record<string, unknown> {
  if (typeof project !== 'object' || project === null || Array.isArray(project)) return project
  const root = typeof project.root === 'string' ? project.root : ''
  const linked = Array.isArray(project.linkedRoots) ? project.linkedRoots : []
  return {
    ...project,
    workspaceBinding: {
      status: 'requires-rebind',
      installationId: options.targetInstallationId,
      originalRoot: root,
      boundAt: options.restoredAt,
    } satisfies ProjectWorkspaceBinding,
    ...(linked.length > 0
      ? {
          linkedRoots: linked.map((item) => {
            if (typeof item !== 'object' || item === null || Array.isArray(item)) return item
            const link = { ...(item as Record<string, unknown>) }
            delete link.authorizedAt
            delete link.authorizedInstallationId
            link.authorizationPending = true
            return link
          }),
        }
      : {}),
  }
}

/** 对整份 projects.json 文本执行跨安装恢复降级；返回新文本。 */
export function markRestoredProjectsMetaForReauthorization(
  metaText: string,
  options: MarkRestoredWorkspaceOptions,
): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(metaText)
  } catch {
    return metaText
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return metaText
  const store = parsed as { projects?: unknown }
  if (!Array.isArray(store.projects)) return metaText
  return JSON.stringify({
    ...(parsed as Record<string, unknown>),
    projects: store.projects.map((project) =>
      typeof project === 'object' && project !== null && !Array.isArray(project)
        ? markRestoredProjectForReauthorization(project as Record<string, unknown>, options)
        : project,
    ),
  })
}

/** 校验可绑定的项目根目录：真实路径规范化、类型、受限根、符号链接目标。 */
export function validateBindableWorkspaceRoot(input: string): {
  real: string
  wasSymlink: boolean
} {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw new Error(describeError('WORKSPACE_BINDING_INVALID', '路径为空或包含非法字符'))
  }
  let wasSymlink = false
  try {
    const rawStat = lstatSync(input)
    wasSymlink = rawStat.isSymbolicLink()
  } catch {
    throw new Error(describeError('WORKSPACE_BINDING_INVALID', '目录不存在或无法访问'))
  }
  const real = toReal(input)
  if (!existsSync(real)) {
    throw new Error(describeError('WORKSPACE_BINDING_INVALID', '目录不存在'))
  }
  const stat = lstatSync(real)
  if (!stat.isDirectory()) {
    throw new Error(describeError('WORKSPACE_BINDING_INVALID', '所选位置不是文件夹'))
  }
  if (isForbiddenRootPath(real)) {
    throw new Error(describeError('WORKSPACE_BINDING_INVALID', '不能把系统根目录或用户主目录绑定为项目'))
  }
  return { real, wasSymlink }
}

/** 路径是否位于给定根内（按真实路径比较，不按字符串前缀）。 */
export function isPathInsideWorkspaceRoot(path: string, root: string): boolean {
  try {
    return isInsideBase(toReal(path), toReal(root))
  } catch {
    return false
  }
}

/**
 * 项目目录移动/重新绑定后，把旧根下的录制路径映射到当前绑定根。
 *
 * 仅用于文件撤销历史等「已在本项目授权内的旧路径」；新根仍需当前安装的有效
 * 写授权（调用方在映射后再走 assertWriteGrant）。不把路径字符串相等当授权依据。
 */
export function remapWorkspacePath(
  path: string,
  fromRoot: string | undefined,
  toRoot: string,
): string | null {
  if (!fromRoot) return null
  if (!isAbsolute(path)) return null
  const lexicalPath = resolve(path)
  const lexicalFrom = resolve(fromRoot)
  const realTo = toReal(toRoot)
  const pairs: Array<[string, string]> = []
  try {
    pairs.push([toReal(path), toReal(fromRoot)])
  } catch {
    /* 旧路径可能已随目录移动而消失，继续用词法路径兜底 */
  }
  pairs.push([lexicalPath, lexicalFrom])
  for (const [candidate, base] of pairs) {
    let inside = false
    try {
      inside = isInsideBase(candidate, base)
    } catch {
      inside = false
    }
    if (!inside) continue
    const rel = relative(base, candidate)
    if (rel.startsWith('..') || isAbsolute(rel)) continue
    return rel ? resolve(realTo, rel) : realTo
  }
  return null
}
