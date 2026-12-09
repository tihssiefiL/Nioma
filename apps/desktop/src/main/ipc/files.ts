import { join } from 'node:path'
import { dialog, ipcMain, shell } from 'electron'
import { FILE_IPC } from '@nioma/protocol'
import type { FileService } from '../services/file-service'
import { openInFileManager } from '../services/file-manager'
import {
  buildPageFileUrl,
  registerPageDirectory,
  resolveLocalPageFile,
} from '../services/page-local'
import type { ProjectSessionStore } from '../services/project-session-store'
import { assertInsideGrant } from '../services/workspace'

export function registerFileIpc(store: ProjectSessionStore, files: FileService): void {
  /**
   * 渲染层只给项目 id 与项目内相对路径；绝对路径在主进程解析，
   * 越界、不存在都由 `assertInsideGrant` 拦住，不接受渲染层传来的绝对路径。
   */
  function resolveInProject(projectId: unknown, path: unknown): string {
    if (typeof projectId !== 'string' || typeof path !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    const grant = {
      root: project.root,
      mode: 'read' as const,
      source: 'project' as const,
      grantedAt: project.createdAt,
    }
    return assertInsideGrant(join(project.root, path), [grant]).absolute
  }

  ipcMain.handle(FILE_IPC.TREE, (_event, projectId: unknown) => {
    if (typeof projectId !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return files.list(project.root)
  })

  ipcMain.handle(FILE_IPC.READ, (_event, projectId: unknown, path: unknown) => {
    if (typeof projectId !== 'string' || typeof path !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return files.read(project.root, path)
  })

  ipcMain.handle(FILE_IPC.CREATE, (_event, projectId: unknown, path: unknown) => {
    if (typeof projectId !== 'string' || typeof path !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return files.create(project.root, path)
  })

  ipcMain.handle(FILE_IPC.DELETE, (_event, projectId: unknown, path: unknown) => {
    if (typeof projectId !== 'string' || typeof path !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    files.delete(project.root, path)
    return true
  })

  ipcMain.handle(FILE_IPC.MOVE, (_event, projectId: unknown, from: unknown, to: unknown) => {
    if (typeof projectId !== 'string' || typeof from !== 'string' || typeof to !== 'string') {
      throw new Error('参数错误')
    }
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return files.move(project.root, from, to)
  })

  // 用系统默认程序打开：路径由主进程在授权目录内解析，不接受渲染层传来的绝对路径。
  ipcMain.handle(FILE_IPC.OPEN, async (_event, projectId: unknown, path: unknown) => {
    const absolute = resolveInProject(projectId, path)
    const message = await shell.openPath(absolute)
    return { ok: message === '', message }
  })

  // HTML 页面预览：把项目里的 .html/.htm 交给 `nioma-page://` 协议，
  // 相对 CSS/JS 才能正常解析。token 是一次性的、1 小时过期，重读时再取。
  ipcMain.handle(FILE_IPC.PAGE_URL, (_event, projectId: unknown, path: unknown) => {
    const { htmlPath, directory } = resolveLocalPageFile(resolveInProject(projectId, path))
    return buildPageFileUrl(registerPageDirectory(directory), htmlPath)
  })

  // 在文件管理器里定位：文件选中它，文件夹直接打开（与 OPEN 的分工见 README）。
  ipcMain.handle(
    FILE_IPC.OPEN_IN_FILE_MANAGER,
    async (_event, projectId: unknown, path: unknown) => {
      await openInFileManager(resolveInProject(projectId, path))
      return true
    },
  )

  ipcMain.handle(FILE_IPC.IMPORT, async (_event, projectId: unknown) => {
    if (typeof projectId !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    const result = await dialog.showOpenDialog({
      title: '导入项目文件',
      buttonLabel: '导入',
      properties: ['openFile', 'multiSelections'],
    })
    if (result.canceled || result.filePaths.length === 0) return []
    return files.importPaths(project.root, result.filePaths)
  })

  ipcMain.handle(FILE_IPC.IMPORT_DIR, async (_event, projectId: unknown) => {
    if (typeof projectId !== 'string') throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    const result = await dialog.showOpenDialog({
      title: '导入文件夹',
      buttonLabel: '导入',
      properties: ['openDirectory', 'multiSelections'],
    })
    if (result.canceled || result.filePaths.length === 0) return []
    return files.importFolders(project.root, result.filePaths)
  })

  ipcMain.handle(FILE_IPC.IMPORT_PATHS, (_event, projectId: unknown, paths: unknown) => {
    if (
      typeof projectId !== 'string' ||
      !Array.isArray(paths) ||
      paths.some((path) => typeof path !== 'string')
    ) {
      throw new Error('参数错误')
    }
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return files.importDropped(project.root, paths as string[])
  })
}
