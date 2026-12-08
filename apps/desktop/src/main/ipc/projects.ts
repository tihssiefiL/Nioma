import { ipcMain, dialog } from 'electron'
import { PROJECT_IPC } from '@nioma/protocol'
import type { ProjectSessionStore } from '../services/project-session-store'

export function registerProjectIpc(
  store: ProjectSessionStore,
  /** 项目列表变化后通知上层（目录监听要跟着挂上/释放）。 */
  onProjectsChanged?: () => void,
): void {
  ipcMain.handle(PROJECT_IPC.LIST, () => store.listProjects())

  ipcMain.handle(PROJECT_IPC.ADD, async () => {
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: '选择项目目录',
    })

    if (result.canceled || !result.filePaths[0]) return null
    const project = store.createProject({ name: '', root: result.filePaths[0] })
    onProjectsChanged?.()
    return project
  })

  ipcMain.handle(PROJECT_IPC.REMOVE, (_event, id: unknown) => {
    if (typeof id !== 'string') throw new Error('参数错误')
    store.removeProject(id)
    onProjectsChanged?.()
  })

  ipcMain.handle(PROJECT_IPC.SET_CONTEXT_FILES, (_event, id: unknown, files: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (!Array.isArray(files) || files.some((file) => typeof file !== 'string')) {
      throw new Error('文件列表参数错误')
    }
    return store.setContextFiles(id, files as string[])
  })

  ipcMain.handle(PROJECT_IPC.SET_SKILL_REFS, (_event, id: unknown, names: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
      throw new Error('技能列表参数错误')
    }
    return store.setSkillRefs(id, names as string[])
  })

  // 归档只改侧栏分组，不动 root：目录监听与文件授权都保持原样，所以这里
  // 不触发 onProjectsChanged。
  ipcMain.handle(PROJECT_IPC.SET_ARCHIVED, (_event, id: unknown, archived: unknown) => {
    if (typeof id !== 'string' || !id) throw new Error('参数错误')
    if (typeof archived !== 'boolean') throw new Error('归档状态参数错误')
    return store.setProjectArchived(id, archived)
  })
}
