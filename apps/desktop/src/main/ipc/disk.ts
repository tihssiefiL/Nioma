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
  ipcMain.handle(DISK_IPC.trash, (_, ids: unknown) => service.trash(ids))
}
