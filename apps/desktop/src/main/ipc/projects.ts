import { ipcMain, dialog } from 'electron'
import { PROJECT_IPC } from '@nioma/protocol'
import type { ProjectSessionStore } from '../services/project-session-store'

export function registerProjectIpc(store: ProjectSessionStore): void {
  ipcMain.handle(PROJECT_IPC.LIST, () => store.listProjects())

  ipcMain.handle(PROJECT_IPC.ADD, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择项目目录',
    })

    if (result.canceled || !result.filePaths[0]) return null
    return store.createProject({ name: '', root: result.filePaths[0] })
  })

  ipcMain.handle(PROJECT_IPC.REMOVE, (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    store.removeProject(id)
  })

  ipcMain.handle(PROJECT_IPC.SET_CONTEXT_FILES, (_event, id: unknown, files: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) {
      throw new Error('文件列表参数错误')
    }
    return store.setContextFiles(id, files as string[])
  })
}
