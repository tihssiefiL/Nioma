import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DISK_IPC } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { DiskService } from '../services/disk-service'
import type { ProjectSessionStore } from '../services/project-session-store'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformOpener } from '../core/platform'

export function registerDiskIpc(store: ProjectSessionStore, router: CoreIpcRouter, opener: PlatformOpener): void {
  const service = new DiskService(getConfigDir(), store, path => opener.trashItem(path))
  router.handle(DISK_IPC.scan, () => service.scan())
  router.handle(DISK_IPC.open, async (_event, id: unknown) => {
    const path = await service.resolveFile(id)
    if (!path) return false
    const error = await opener.openPath(path)
    if (error) throw new Error(error)
    return true
  })
  router.handle(DISK_IPC.reveal, async (_event, id: unknown) => {
    const path = await service.resolveFile(id)
    if (!path) return false
    opener.showItemInFolder(path)
    return true
  })
  router.handle(DISK_IPC.undo, (_event, id: unknown) => service.undo(id))
  // 撤回过期后的兜底：打开系统废纸篓让用户手动恢复。
  // macOS 没有 trash:// scheme（openExternal 报 No application found to open URL），
  // 用 file:// 让 Finder 打开当前用户的废纸篓，失败再退回 open 命令；Windows 打开回收站。
  router.handle(DISK_IPC.openTrash, () => {
    if (process.platform === 'win32') return opener.openExternal('shell:RecycleBinFolder')
    if (process.platform === 'darwin') {
      const trash = join(homedir(), '.Trash')
      return opener.openExternal('file://' + trash)
        .catch(() => new Promise<void>((resolve, reject) =>
          execFile('open', [trash], error => (error ? reject(error) : resolve()))))
    }
    return opener.openExternal('trash:///')
  })
  router.handle(DISK_IPC.trash, (_event, ids: unknown) => service.trash(ids))
}
