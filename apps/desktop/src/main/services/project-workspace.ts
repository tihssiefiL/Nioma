import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { basename, isAbsolute, join, relative } from 'node:path'
import { MAX_LINKED_ROOTS, describeError } from '@nioma/protocol'
import type {
  FileNode,
  LinkedRootCandidate,
  LinkedRootKind,
  LinkedRootMode,
  ProjectLinkedRoot,
  ProjectWorkspaceBinding,
} from '@nioma/protocol'
import { FileService } from './file-service'
import {
  assertInsideGrant,
  isForbiddenRootPath,
  isInsideBase,
  toReal,
  type WorkspaceGrant,
} from './workspace'
import {
  assertWorkspaceActive,
  assertWorkspaceReadable,
  effectiveLinkedRoots,
  isWorkspacePending,
  workspaceRootModeOf,
  workspaceRootOf,
} from './workspace-authorization'

/**
 * 项目工作区：项目根 + 引用工作区（linked roots）。
 *
 * 项目可以把外部文件/文件夹作为「引用」加入：不复制内容，路径用绝对路径寻址。
 * 只读引用只给 read 授权；`mode === 'write'` 表示用户已人工授权读写，与项目根
 * 同等（读写、命令、撤销）。所有访问判定都集中在这里，IPC 与 Agent 共用。
 */

/** 解析工作区只需要项目根与引用列表。 */
export interface WorkspaceProject {
  root: string
  createdAt?: number
  linkedRoots?: ProjectLinkedRoot[]
  workspaceBinding?: ProjectWorkspaceBinding
}

export interface WorkspaceTarget {
  /** 经授权校验后的绝对路径（`assertInsideGrant` 归一化结果）。 */
  absolute: string
  /** 所属授权根（项目根或引用根）的 realpath。 */
  root: string
  /** 相对所属根的 posix 路径。 */
  rel: string
  /** 所属引用；项目根内为 undefined。 */
  link?: ProjectLinkedRoot
}

function toPosix(path: string): string {
  return path.split('\\').join('/')
}

/** 引用路径当前是否可达（存在且类型没变）。 */
export function isLinkedRootAvailable(link: ProjectLinkedRoot): boolean {
  try {
    const real = toReal(link.path)
    if (!existsSync(real)) return false
    const stat = lstatSync(real)
    return link.kind === 'dir' ? stat.isDirectory() : stat.isFile()
  } catch {
    return false
  }
}

/**
 * 项目工作区的授权列表（第一项恒为项目根 write grant，Agent 的 cwd 依赖这一点）。
 * 失效引用不产出 grant；只读引用恒为 read，写授权引用与项目根同等。
 */
export function workspaceGrants(project: WorkspaceProject): WorkspaceGrant[] {
  // 跨安装恢复后、当前安装尚未重新绑定/授权前不产生任何 grant（包括只读）。
  if (isWorkspacePending(project)) return []
  const root = workspaceRootOf(project)
  if (!root) return []
  const grants: WorkspaceGrant[] = [
    {
      root: toReal(root),
      mode: workspaceRootModeOf(project),
      source: 'project',
      grantedAt: project.workspaceBinding?.boundAt ?? project.createdAt ?? Date.now(),
    },
  ]

  for (const link of effectiveLinkedRoots(project)) {
    if (!isLinkedRootAvailable(link)) continue
    grants.push({
      root: toReal(link.path),
      mode: link.mode === 'write' ? 'write' : 'read',
      source: 'project-link',
      grantedAt: link.authorizedAt ?? link.addedAt,
    })
  }

  return grants
}

/**
 * 把渲染层/Agent 给的项目内相对路径或引用绝对路径解析为工作区目标。
 *
 * - 相对路径按项目根解析（原有行为）；
 * - 绝对路径必须落在某个有效引用根内；
 * - `need === 'write'` 时要求所属根是写授权，只读引用给出明确的“先授权读写”提示。
 */
export function resolveWorkspacePath(
  project: WorkspaceProject,
  inputPath: string,
  need: 'read' | 'write' = 'read',
): WorkspaceTarget {
  if (typeof inputPath !== 'string' || !inputPath.trim() || inputPath.includes('\0')) {
    throw new Error('请输入有效的文件路径')
  }

  assertWorkspaceReadable(project, '访问工作区文件')
  const raw = inputPath.trim()
  const projectRoot = toReal(workspaceRootOf(project))
  const grants = workspaceGrants(project)
  const candidate = isAbsolute(raw) ? raw : join(projectRoot, raw)
  if (isAbsolute(raw)) {
    const pendingLink = (project.linkedRoots ?? []).find((link) => {
      if (link.authorizationPending !== true) return false
      try {
        return isInsideBase(toReal(candidate), toReal(link.path))
      } catch {
        return false
      }
    })
    if (pendingLink) {
      throw new Error(
        describeError(
          'WORKSPACE_REAUTH_REQUIRED',
          `引用「${pendingLink.name}」待重新授权后才能访问`,
        ),
      )
    }
  }
  const matched = assertInsideGrant(candidate, grants)
  const grant = matched.grant
  const link =
    grant.source === 'project-link'
      ? effectiveLinkedRoots(project).find((item) => toReal(item.path) === toReal(grant.root))
      : undefined

  if (need === 'write' && grant.mode !== 'write') {
    throw new Error(
      link
        ? describeError('LINK_READ_ONLY', `引用「${link.name}」为只读，请先授权读写`)
        : describeError('WORKSPACE_READ_ONLY', '项目工作区为只读，请先重新授权为读写'),
    )
  }

  return {
    absolute: matched.absolute,
    root: toReal(grant.root),
    rel: toPosix(relative(toReal(grant.root), matched.absolute)),
    ...(link ? { link } : {}),
  }
}

/** 引用目录内的路径统一用绝对路径（posix 分隔符），与项目内相对路径天然区分。 */
function withAbsolutePaths(nodes: FileNode[], prefix: string): FileNode[] {
  return nodes.map((node) => ({
    ...node,
    path: `${prefix}/${node.path}`,
    ...(node.children ? { children: withAbsolutePaths(node.children, prefix) } : {}),
  }))
}

function buildLinkedNode(
  link: ProjectLinkedRoot,
  files: FileService,
  options: { pendingAuthorization?: boolean } = {},
): FileNode {
  const base: FileNode = {
    name: link.name,
    path: link.path,
    type: link.kind,
    linkId: link.id,
    linkMode: link.mode,
  }
  if (options.pendingAuthorization) {
    // 待重新授权：只回传引用元数据供用户逐项授权，绝不读取原外部目录内容。
    return {
      ...base,
      linkAvailable: false,
      linkAuthorizationPending: true,
      ...(link.kind === 'dir' ? { children: [] } : {}),
    }
  }

  if (!isLinkedRootAvailable(link)) {
    return { ...base, linkAvailable: false, ...(link.kind === 'dir' ? { children: [] } : {}) }
  }
  if (link.kind === 'file') return { ...base, linkAvailable: true }

  try {
    const prefix = toPosix(toReal(link.path)).replace(/\/+$/, '')
    const children = withAbsolutePaths(files.list(link.path), prefix)
    return { ...base, linkAvailable: true, children }
  } catch {
    // 引用目录能 stat 却读不了：标成不可用，不让整棵项目树失败。
    return { ...base, linkAvailable: false, children: [] }
  }
}

/** 项目文件树：项目根（相对路径）+ 各引用根（绝对路径、带 link 标记）。 */
export function listWorkspaceTree(
  project: WorkspaceProject,
  files: FileService = new FileService(),
): FileNode[] {
  assertWorkspaceReadable(project, '浏览项目文件')
  const projectNodes = files.list(workspaceRootOf(project))
  // 已授权引用正常列出；待重新授权/拒绝的引用只返回元数据节点，不读取目录内容。
  const linkedNodes = (project.linkedRoots ?? []).map((link) => {
    const authorized = effectiveLinkedRoots(project).some((item) => item.id === link.id)
    return buildLinkedNode(link, files, { pendingAuthorization: !authorized })
  })
  return [...projectNodes, ...linkedNodes]
}

/**
 * 校验待引用的外部路径，返回候选清单（不落盘）。
 *
 * 同批次内重复的路径只有第一条为 ok；被拒项给出面向用户的原因。
 */
export function inspectLinkPaths(project: WorkspaceProject, rawPaths: unknown): LinkedRootCandidate[] {
  if (!Array.isArray(rawPaths)) throw new Error('参数错误')
  const existing = project.linkedRoots ?? []
  const projectRoot = toReal(workspaceRootOf(project))
  const seen = new Set(existing.map((link) => toReal(link.path)))
  let accepted = existing.length

  return rawPaths.map((raw): LinkedRootCandidate => {
    if (typeof raw !== 'string' || !raw.trim()) {
      return { path: '', name: '', kind: null, status: 'invalid', message: '无效的路径' }
    }

    const real = toReal(raw)
    const name = basename(real) || real
    if (!existsSync(real)) {
      return { path: real, name, kind: null, status: 'missing', message: '路径不存在' }
    }

    const stat = lstatSync(real)
    const kind: LinkedRootKind | null = stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : null
    if (kind === null) {
      return { path: real, name, kind: null, status: 'invalid', message: '只能引用普通文件或文件夹' }
    }

    if (isForbiddenRootPath(real)) {
      return { path: real, name, kind, status: 'forbidden', message: '不能引用文件系统根或用户主目录' }
    }
    if (isInsideBase(real, projectRoot)) {
      return { path: real, name, kind, status: 'inside-project', message: '该路径已在项目内，无需引用' }
    }
    if (isInsideBase(projectRoot, real)) {
      return { path: real, name, kind, status: 'nested', message: '该文件夹包含项目目录，不能作为引用' }
    }
    if (seen.has(real)) {
      return { path: real, name, kind, status: 'duplicate', message: '已引用该路径' }
    }

    const clash = existing.find(
      (link) => isInsideBase(real, toReal(link.path)) || isInsideBase(toReal(link.path), real),
    )
    if (clash) {
      return { path: real, name, kind, status: 'nested', message: `与已有引用「${clash.name}」互相包含` }
    }

    if (accepted >= MAX_LINKED_ROOTS) {
      return {
        path: real,
        name,
        kind,
        status: 'limit',
        message: `最多引用 ${MAX_LINKED_ROOTS} 个外部路径`,
      }
    }

    seen.add(real)
    accepted += 1
    return { path: real, name, kind, status: 'ok' }
  })
}

/**
 * 用户确认后把外部路径加入项目引用，返回新的完整引用列表。
 *
 * 写授权（`mode === 'write'`）只能由用户在确认框里显式选择后走这里；
 * 任一候选不再合法都会抛错，不做静默丢弃。
 */
export function addLinkedRoots(
  project: WorkspaceProject,
  rawPaths: unknown,
  mode: LinkedRootMode,
): ProjectLinkedRoot[] {
  assertWorkspaceActive(project, '添加外部引用')
  if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
  const candidates = inspectLinkPaths(project, rawPaths)
  if (candidates.length === 0) throw new Error('没有可引用的路径')

  const rejected = candidates.find((item) => item.status !== 'ok')
  if (rejected) throw new Error(rejected.message ?? '路径不可作为引用')

  const now = Date.now()
  const added: ProjectLinkedRoot[] = candidates.map((candidate) => ({
    id: randomUUID(),
    path: candidate.path,
    name: candidate.name,
    kind: candidate.kind as LinkedRootKind,
    mode,
    addedAt: now,
    ...(mode === 'write' ? { authorizedAt: now } : {}),
  }))

  const existing = project.linkedRoots ?? []
  if (existing.length + added.length > MAX_LINKED_ROOTS) {
    throw new Error(`最多引用 ${MAX_LINKED_ROOTS} 个外部路径`)
  }
  return [...existing, ...added]
}

/** 切换某条引用的权限。授权写时记录 `authorizedAt`；收回写权限时清除它。 */
export function setLinkedRootMode(
  linkedRoots: ProjectLinkedRoot[] | undefined,
  linkId: string,
  mode: LinkedRootMode,
): ProjectLinkedRoot[] {
  if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
  const list = linkedRoots ?? []
  const target = list.find((item) => item.id === linkId)
  if (!target) throw new Error('引用不存在')

  const now = Date.now()
  return list.map((item) => {
    if (item.id !== linkId) return item
    if (mode === 'write') return { ...item, mode, authorizedAt: now }
    const { authorizedAt: _dropped, ...rest } = item
    return { ...rest, mode: 'read' }
  })
}

/** 移除一条引用（只移除引用记录，不碰磁盘文件）。 */
export function removeLinkedRoot(
  linkedRoots: ProjectLinkedRoot[] | undefined,
  linkId: string,
): ProjectLinkedRoot[] {
  const list = linkedRoots ?? []
  if (!list.some((item) => item.id === linkId)) throw new Error('引用不存在')
  return list.filter((item) => item.id !== linkId)
}
