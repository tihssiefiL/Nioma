import { dialog, ipcMain } from 'electron'
import { FILE_IPC } from '@nioma/protocol'
import type { FileService } from '../services/file-service'
import type { ProjectSessionStore } from '../services/project-session-store'

export function registerFileIpc(store: ProjectSessionStore, files: FileService): void {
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
