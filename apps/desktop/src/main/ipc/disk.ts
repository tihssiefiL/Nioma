import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ipcMain, shell } from 'electron'
import { DISK_IPC } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { DiskService } from '../services/disk-service'
import type { ProjectSessionStore } from '../services/project-session-store'

export function registerDiskIpc(store: ProjectSessionStore): void {
  const service = new DiskService(getConfigDir(), store, path => shell.trashItem(path))
  ipcMain.handle(DISK_IPC.scan, () => service.scan())
  ipcMain.handle(DISK_IPC.open, async (_, id: unknown) => {
    const path = await service.resolveFile(id)
    if (!path) return false
    const error = await shell.openPath(path)
    if (error) throw new Error(error)
    return true
  })
  ipcMain.handle(DISK_IPC.reveal, async (_, id: unknown) => {
    const path = await service.resolveFile(id)
    if (!path) return false
    shell.showItemInFolder(path)
    return true
  })
  ipcMain.handle(DISK_IPC.undo, (_, id: unknown) => service.undo(id))
  // 撤回过期后的兜底：打开系统废纸篓让用户手动恢复。
  // macOS 没有 trash:// scheme（openExternal 报 No application found to open URL），
  // 用 file:// 让 Finder 打开当前用户的废纸篓，失败再退回 open 命令；Windows 打开回收站。
  ipcMain.handle(DISK_IPC.openTrash, () => {
    if (process.platform === 'win32') return shell.openExternal('shell:RecycleBinFolder')
    if (process.platform === 'darwin') {
      const trash = join(homedir(), '.Trash')
      return shell.openExternal('file://' + trash)
        .catch(() => new Promise<void>((resolve, reject) =>
          execFile('open', [trash], error => (error ? reject(error) : resolve()))))
    }
    return shell.openExternal('trash:///')
  })
  ipcMain.handle(DISK_IPC.trash, (_, ids: unknown) => service.trash(ids))
}
