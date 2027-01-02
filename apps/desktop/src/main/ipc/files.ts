import { FILE_IPC } from '@nioma/protocol'
import type { FileService } from '../services/file-service'
import { trackIpcResult } from '../services/ipc-metrics'
import { openInFileManager } from '../services/file-manager'
import {
  buildPageFileUrl,
  registerPageDirectory,
  resolveLocalPageFile,
} from '../services/page-local'
import type { ProjectSessionStore, ProjectRecord } from '../services/project-session-store'
import {
  listWorkspaceTree,
  resolveWorkspacePath,
  type WorkspaceTarget,
} from '../services/project-workspace'
import { assertWorkspaceWritable } from '../services/workspace-authorization'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs, PlatformOpener } from '../core/platform'

export function registerFileIpc(
  store: ProjectSessionStore,
  files: FileService,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  opener: PlatformOpener,
): void {
  function requireProject(projectId: unknown): ProjectRecord {
    if (typeof projectId !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return project
  }

  /**
   * 渲染层只给项目 id 与路径（项目内相对路径，或引用工作区的绝对路径）；
   * 真实路径与权限在主进程按项目工作区解析，越界与只读引用都由这里拦住。
   */
  function resolveTarget(
    projectId: unknown,
    path: unknown,
    need: 'read' | 'write',
  ): { project: ProjectRecord; target: WorkspaceTarget } {
    if (typeof path !== 'string') throw new Error('参数错误')
    const project = requireProject(projectId)
    return { project, target: resolveWorkspacePath(project, path, need) }
  }

  router.handle(FILE_IPC.TREE, (_event, projectId: unknown) => {
    const project = requireProject(projectId)
    return listWorkspaceTree(project, files)
  })

  router.handle(FILE_IPC.READ, (_event, projectId: unknown, path: unknown) => {
    const { target } = resolveTarget(projectId, path, 'read')
    return trackIpcResult(FILE_IPC.READ, files.read(target.root, target.rel))
  })

  router.handle(FILE_IPC.CREATE, (_event, projectId: unknown, path: unknown) => {
    const { target } = resolveTarget(projectId, path, 'write')
    return files.create(target.root, target.rel)
  })

  router.handle(FILE_IPC.DELETE, (_event, projectId: unknown, path: unknown) => {
    const { target } = resolveTarget(projectId, path, 'write')
    files.delete(target.root, target.rel)
    return true
  })

  router.handle(FILE_IPC.MOVE, (_event, projectId: unknown, from: unknown, to: unknown) => {
    const { target: fromTarget } = resolveTarget(projectId, from, 'write')
    const { target: toTarget } = resolveTarget(projectId, to, 'write')
    // 项目根与各引用根是各自独立的授权根：跨根移动等于把它们混在一起，不做。
    if (fromTarget.root !== toTarget.root) throw new Error('不能跨工作区移动文件')
    return files.move(fromTarget.root, fromTarget.rel, toTarget.rel)
  })

  // 用系统默认程序打开：路径由主进程在工作区内解析，不接受渲染层传来的绝对路径。
  router.handle(FILE_IPC.OPEN, async (_event, projectId: unknown, path: unknown) => {
    const { target } = resolveTarget(projectId, path, 'read')
    const message = await opener.openPath(target.absolute)
    return { ok: message === '', message }
  })

  // HTML 页面预览：把项目里的 .html/.htm 交给 `nioma-page://` 协议，
  // 相对 CSS/JS 才能正常解析。token 是一次性的、1 小时过期，重读时再取。
  router.handle(FILE_IPC.PAGE_URL, (_event, projectId: unknown, path: unknown) => {
    const { target } = resolveTarget(projectId, path, 'read')
    const { htmlPath, directory } = resolveLocalPageFile(target.absolute)
    return buildPageFileUrl(registerPageDirectory(directory), htmlPath)
  })

  // 在文件管理器里定位：文件选中它，文件夹直接打开（与 OPEN 的分工见 README）。
  router.handle(
    FILE_IPC.OPEN_IN_FILE_MANAGER,
    async (_event, projectId: unknown, path: unknown) => {
      const { target } = resolveTarget(projectId, path, 'read')
      await openInFileManager(target.absolute, opener)
      return true
    },
  )

  /** 导入类操作会真实写入项目根：必须取得当前安装的读写授权，只读项目拒绝。 */
  function writableProjectRoot(project: ProjectRecord, action: string): string {
    assertWorkspaceWritable(project, action)
    // 通过统一路径解析再取真实根，保证符号链接/移动后的目录仍按授权根计算。
    return resolveWorkspacePath(project, '.', 'write').root
  }

  router.handle(FILE_IPC.IMPORT, async (_event, projectId: unknown) => {
    const project = requireProject(projectId)
    // 先校验写授权再弹选择框：只读项目不给用户“选完才知道失败”的假入口。
    writableProjectRoot(project, '导入项目文件')
    const result = await dialogs.showOpenDialog({
      title: '导入项目文件',
      buttonLabel: '导入',
      properties: ['openFile', 'multiSelections'],
    })
    if (result.canceled || result.filePaths.length === 0) return []
    // 异步选择期间授权可能已变化：落盘前按最新项目记录重新确认。
    const latest = requireProject(projectId)
    return files.importPaths(writableProjectRoot(latest, '导入项目文件'), result.filePaths)
  })

  router.handle(FILE_IPC.IMPORT_DIR, async (_event, projectId: unknown) => {
    const project = requireProject(projectId)
    writableProjectRoot(project, '导入项目文件夹')
    const result = await dialogs.showOpenDialog({
      title: '导入文件夹',
      buttonLabel: '导入',
      properties: ['openDirectory', 'multiSelections'],
    })
    if (result.canceled || result.filePaths.length === 0) return []
    const latest = requireProject(projectId)
    return files.importFolders(writableProjectRoot(latest, '导入项目文件夹'), result.filePaths)
  })

  router.handle(FILE_IPC.IMPORT_PATHS, (_event, projectId: unknown, paths: unknown) => {
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string')) {
      throw new Error('参数错误')
    }
    const project = requireProject(projectId)
    return files.importDropped(writableProjectRoot(project, '导入项目文件'), paths as string[])
  })
}
