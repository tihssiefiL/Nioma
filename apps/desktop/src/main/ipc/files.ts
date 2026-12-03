import { ipcMain } from 'electron'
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
}
