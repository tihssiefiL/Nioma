import { randomUUID } from 'node:crypto'
import { PROJECT_IPC, PROJECT_PUSH } from '@nioma/protocol'
import type {
  LinkedRootCandidate,
  LinkedRootMode,
  ProjectParentPick,
  TerminalRemoveProjectResult,
} from '@nioma/protocol'
import type { TerminalCloseCoordinator } from '../services/terminal-close-coordinator'
import { defaultProjectsRoot, resolveBlankProjectTarget } from '../services/project-creation'
import {
  addLinkedRoots,
  inspectLinkPaths,
  removeLinkedRoot,
  setLinkedRootMode,
} from '../services/project-workspace'
import { openInFileManager } from '../services/file-manager'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs, PlatformOpener } from '../core/platform'
import { assertWorkspaceReadable, workspaceRootOf } from '../services/workspace-authorization'
import type { ProjectSessionStore, ProjectRecord } from '../services/project-session-store'

/** 选中的位置一次有效 15 分钟：够用户慢慢想名字，又不至于长期留着一个可写位置。 */
const PARENT_PICK_TTL_MS = 15 * 60 * 1000

export function registerProjectIpc(
  store: ProjectSessionStore,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  opener: PlatformOpener,
  /** 项目列表变化后通知上层（目录监听要跟着挂上/释放）。 */
  onProjectsChanged?: () => void,
  /** 终端关闭协调器：移除项目前先协调结束该项目终端。 */
  coordinator?: TerminalCloseCoordinator,
  /**
   * 项目移除后回调（P1 搜索索引）：参数为该项目名下被一并移除的会话 id。
   * 索引是派生缓存，失败/异常不得影响项目移除本身。
   */
  onProjectRemoved?: (removedSessionIds: string[], projectId: string) => void,
): void {
  /**
   * 「创建空白项目」中选择的项目文件夹。
   *
   * 渲染层拿到的只有展示用路径与 token，建项目时只认 token：文件与命令 IPC 都不接受
   * 渲染层传来的绝对路径，新建项目这一条也保持同一口径。
   */
  const pickedParents = new Map<string, { path: string; pickedAt: number }>()

  function prunePickedParents(): void {
    const deadline = Date.now() - PARENT_PICK_TTL_MS
    for (const [token, pick] of pickedParents) {
      if (pick.pickedAt < deadline) pickedParents.delete(token)
    }
  }

  router.handle(PROJECT_IPC.LIST, () => store.listProjects())

  router.handle(PROJECT_IPC.ADD, async () => {
    const result = await dialogs.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择已有项目文件夹',
    })

    if (result.canceled || !result.filePaths[0]) return null
    const project = store.createProject({ name: '', root: result.filePaths[0] })
    onProjectsChanged?.()
    return project
  })

  // 默认位置的展示值：不选位置时项目就建在这里，对话框要如实告诉用户。
  router.handle(PROJECT_IPC.DEFAULT_PARENT, () => defaultProjectsRoot())

  // 「创建空白项目」第一步：只挑项目文件夹，不建任何东西，用户取消就什么都不发生。
  router.handle(PROJECT_IPC.PICK_PARENT, async (): Promise<ProjectParentPick | null> => {
    const result = await dialogs.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择新项目的文件夹',
      buttonLabel: '使用此文件夹',
    })
    const parent = result.filePaths[0]
    if (result.canceled || !parent) return null

    prunePickedParents()
    const token = randomUUID()
    pickedParents.set(token, { path: parent, pickedAt: Date.now() })
    return { token, path: parent }
  })

  // 重新绑定工作区第一步：选新目录（原生选择框），只回传展示路径与一次性 token。
  router.handle(PROJECT_IPC.PICK_WORKSPACE, async (): Promise<ProjectParentPick | null> => {
    const result = await dialogs.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '重新绑定项目工作区目录',
      buttonLabel: '使用此文件夹',
    })
    const parent = result.filePaths[0]
    if (result.canceled || !parent) return null
    prunePickedParents()
    const token = randomUUID()
    pickedParents.set(token, { path: parent, pickedAt: Date.now() })
    return { token, path: parent }
  })

  // 重新绑定 / 重新授权：只在当前安装由用户明确动作触发；取消不改变待授权状态。
  router.handle(PROJECT_IPC.REBIND_WORKSPACE, (_event, id: unknown, input: unknown) => {
    const project = requireProject(id)
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const raw = input as { token?: unknown; useOriginal?: unknown; mode?: unknown }
    if (raw.mode !== 'read' && raw.mode !== 'write') throw new Error('无效的权限参数')
    const pending = project.workspaceBinding?.status === 'requires-rebind'
    const upgradeReadToWrite =
      !pending &&
      project.workspaceBinding?.status === 'active' &&
      project.workspaceBinding?.rootMode === 'read' &&
      raw.mode === 'write' &&
      raw.useOriginal === true
    if (!pending && !upgradeReadToWrite) {
      throw new Error(
        project.workspaceBinding?.rootMode === 'read'
          ? '当前项目工作区为只读授权；重新授予读写请显式使用原目录升级权限'
          : '当前项目工作区已绑定；重新绑定仅用于跨安装恢复后的待授权项目',
      )
    }
    prunePickedParents()
    let candidate: string
    if (raw.useOriginal === true) {
      candidate = pending
        ? (project.workspaceBinding?.originalRoot ?? project.root)
        : (project.workspaceBinding?.boundRoot ?? project.root)
    } else {
      if (typeof raw.token !== 'string' || !raw.token) {
        throw new Error('已取消重新绑定或未选择目录')
      }
      const pick = pickedParents.get(raw.token)
      if (!pick) throw new Error('选择的位置已失效，请重新选择位置')
      candidate = pick.path
    }
    const updated = store.rebindWorkspace(project.id, { root: candidate, mode: raw.mode })
    if (typeof raw.token === 'string') pickedParents.delete(raw.token)
    onProjectsChanged?.()
    return updated
  })

  router.handle(
    PROJECT_IPC.AUTHORIZE_LINK,
    (_event, id: unknown, linkId: unknown, mode: unknown) => {
      const project = requireProject(id)
      if (typeof linkId !== 'string' || !linkId) throw new Error('参数错误')
      if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
      const target = project.linkedRoots?.find((item) => item.id === linkId)
      if (!target) throw new Error('引用不存在')
      if (target.authorizationPending !== true) {
        throw new Error('该引用已授权；修改权限请使用普通引用权限操作')
      }
      const updated = store.authorizeLinkedRoot(project.id, linkId, mode)
      onProjectsChanged?.()
      return updated
    },
  )

  router.handle(PROJECT_IPC.DENY_LINK, (_event, id: unknown, linkId: unknown) => {
    const project = requireProject(id)
    if (typeof linkId !== 'string' || !linkId) throw new Error('参数错误')
    const target = project.linkedRoots?.find((item) => item.id === linkId)
    if (!target) throw new Error('引用不存在')
    if (target.authorizationPending !== true) {
      throw new Error('该引用未处于待重新授权状态')
    }
    const updated = store.denyRestoredLinkedRoot(project.id, linkId)
    onProjectsChanged?.()
    return updated
  })

  // 第二步：登记项目。选了位置（带 token）时直接使用所选文件夹作为项目目录；
  // 不选位置才在默认目录下新建同名文件夹。失败（位置被删、默认位置同名已存在）
  // 时 token 保留，用户改个名称就能重试。
  router.handle(PROJECT_IPC.CREATE, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const { name, token } = input as { name?: unknown; token?: unknown }
    if (token !== undefined && (typeof token !== 'string' || !token)) throw new Error('参数错误')

    // 先清过期 token：否则超过 15 分钟的一次性句柄仍能建项目，与声明的有效期不一致。
    prunePickedParents()
    const pick = typeof token === 'string' ? pickedParents.get(token) : undefined
    if (typeof token === 'string' && !pick) throw new Error('选择的位置已失效，请重新选择位置')

    const target = resolveBlankProjectTarget(name, pick?.path)
    const project = store.createProject({ name: target.name, root: target.root })
    if (typeof token === 'string') pickedParents.delete(token)
    onProjectsChanged?.()
    return project
  })

  router.handle(PROJECT_IPC.REMOVE, async (_event, id: unknown): Promise<TerminalRemoveProjectResult> => {
    if (typeof id !== 'string') throw new Error('参数错误')
    if (!store.getProject(id)) throw new Error('项目不存在')
    let released = 0
    let failed = 0
    if (coordinator) {
      // 冻结新建 → 需要时定向确认 → 并行结束 → 全部确认结束才移除项目索引。
      const outcome = await coordinator.request({ operation: 'remove-project', projectId: id })
      released = outcome.released
      failed = outcome.failed
      if (!outcome.approved) {
        return {
          removed: false,
          released,
          failed,
          ...(outcome.canceled ? { canceled: true } : {}),
        }
      }
    }
    // removeProject 会一并移除该项目名下的会话索引：先收集 id，移除后通知搜索索引清行并同步成员。
    const removedSessionIds = store
      .listAllSessions()
      .filter((session) => session.projectId === id)
      .map((session) => session.id)
    store.removeProject(id)
    try {
      onProjectRemoved?.(removedSessionIds, id)
    } catch {
      // 索引失效通知失败不影响项目移除。
    }
    onProjectsChanged?.()
    return { removed: true, released, failed }
  })

  // 项目根目录直接打开：不来文件 IPC，那边要相对路径与授权解析；这里路径就是项目根。
  router.handle(PROJECT_IPC.OPEN_IN_FILE_MANAGER, async (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    const project = store.getProject(id)
    if (!project) throw new Error('项目不存在')
    assertWorkspaceReadable(project, '打开项目目录')
    await openInFileManager(workspaceRootOf(project), opener)
    return true
  })

  router.handle(PROJECT_IPC.SET_SKILL_REFS, (_event, id: unknown, names: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
      throw new Error('技能列表参数错误')
    }
    return store.setSkillRefs(id, names as string[])
  })

  // 归档只改侧栏分组，不动 root：目录监听与文件授权都保持原样，所以这里
  // 不触发 onProjectsChanged。
  router.handle(PROJECT_IPC.SET_ARCHIVED, (_event, id: unknown, archived: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (typeof archived !== 'boolean') throw new Error('归档状态参数错误')
    return store.setProjectArchived(id, archived)
  })

  // 改名只改显示名：root、授权与目录监听都不变（不触发 onProjectsChanged）；
  // 手机端下次拉 projects/list 拿到的就是新名字。
  router.handle(PROJECT_IPC.RENAME, (_event, id: unknown, name: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (typeof name !== 'string') throw new Error('项目名称无效')
    const updated = store.renameProject(id, name)
    // 推给所有窗口：手机端改名时桌面侧栏也要立刻显示新名字（本地改名重复一次无害）。
    router.broadcast(PROJECT_PUSH.RENAMED, updated)
    return updated
  })

  /* ------------------------------------------------------------------ */
  /* 项目引用工作区（linked roots）                                      */
  /* ------------------------------------------------------------------ */

  function requireProject(id: unknown): ProjectRecord {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    const project = store.getProject(id)
    if (!project) throw new Error('项目不存在')
    return project
  }

  function requirePaths(paths: unknown): string[] {
    if (!Array.isArray(paths) || paths.some((item) => typeof item !== 'string')) {
      throw new Error('路径参数错误')
    }
    return paths as string[]
  }

  // 只校验不落盘：授权确认框展示候选清单与拒绝原因。
  router.handle(
    PROJECT_IPC.INSPECT_LINKS,
    (_event, id: unknown, paths: unknown): LinkedRootCandidate[] => {
      const project = requireProject(id)
      return inspectLinkPaths(project, requirePaths(paths))
    },
  )

  // 原生选择器选文件/文件夹，返回候选清单（同 inspect）；取消返回空数组。
  router.handle(
    PROJECT_IPC.PICK_LINKS,
    async (_event, id: unknown, kind: unknown): Promise<LinkedRootCandidate[]> => {
      const project = requireProject(id)
      if (kind !== 'file' && kind !== 'dir') throw new Error('参数错误')
      const result = await dialogs.showOpenDialog({
        title: kind === 'dir' ? '引用文件夹' : '引用文件',
        buttonLabel: '选择',
        properties:
          kind === 'dir' ? ['openDirectory', 'multiSelections'] : ['openFile', 'multiSelections'],
      })
      if (result.canceled || result.filePaths.length === 0) return []
      return inspectLinkPaths(project, result.filePaths)
    },
  )

  // 用户确认后加入引用：mode=write 即人工授权读写，只读引用仅给读授权。
  router.handle(
    PROJECT_IPC.ADD_LINKS,
    (_event, id: unknown, paths: unknown, mode: unknown) => {
      const project = requireProject(id)
      if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
      const roots = addLinkedRoots(project, requirePaths(paths), mode as LinkedRootMode)
      const updated = store.setLinkedRoots(project.id, roots)
      onProjectsChanged?.()
      return updated
    },
  )

  router.handle(
    PROJECT_IPC.SET_LINK_MODE,
    (_event, id: unknown, linkId: unknown, mode: unknown) => {
      const project = requireProject(id)
      if (typeof linkId !== 'string' || !linkId) throw new Error('参数错误')
      if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
      const target = project.linkedRoots?.find((item) => item.id === linkId)
      const updated = target?.authorizationPending
        ? store.authorizeLinkedRoot(project.id, linkId, mode as LinkedRootMode)
        : store.setLinkedRoots(
            project.id,
            setLinkedRootMode(project.linkedRoots, linkId, mode as LinkedRootMode),
          )
      onProjectsChanged?.()
      return updated
    },
  )

  router.handle(PROJECT_IPC.REMOVE_LINK, (_event, id: unknown, linkId: unknown) => {
    const project = requireProject(id)
    if (typeof linkId !== 'string' || !linkId) throw new Error('参数错误')
    const roots = removeLinkedRoot(project.linkedRoots, linkId)
    const updated = store.setLinkedRoots(project.id, roots)
    onProjectsChanged?.()
    return updated
  })
}
