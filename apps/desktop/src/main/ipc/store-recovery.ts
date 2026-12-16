import { BrowserWindow, ipcMain } from 'electron'
import {
  STORE_RECOVERY_IPC,
  type StoreRebuildCandidate,
  type StoreRecoveryStatus,
} from '@nioma/protocol'
import type { ProjectSessionStore } from '../services/project-session-store'

function notifyChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(STORE_RECOVERY_IPC.CHANGED)
  }
}

/**
 * 项目/会话索引损坏后的恢复入口。
 *
 * 损坏时 store 处于只读状态，原件已被保留；这里的恢复动作都必须来自用户的
 * 显式选择。重建结果先在主进程缓存，应用时使用缓存而不是渲染层回传的数据，
 * 避免渲染层构造任意索引。
 */
export function registerStoreRecoveryIpc(
  store: ProjectSessionStore,
  onProjectsChanged?: () => void,
  /** 索引恢复后的终端校验：失效实例停止接受输入并清理。 */
  onIndexRecovered?: () => void,
): void {
  let pendingRebuild: StoreRebuildCandidate | null = null

  ipcMain.handle(STORE_RECOVERY_IPC.STATUS, (): StoreRecoveryStatus => store.getRecoveryStatus())

  ipcMain.handle(STORE_RECOVERY_IPC.RESTORE_BACKUP, (): StoreRecoveryStatus => {
    const status = store.restoreFromBackup()
    notifyChanged()
    onProjectsChanged?.()
    onIndexRecovered?.()
    return status
  })

  ipcMain.handle(STORE_RECOVERY_IPC.PREVIEW_REBUILD, (): StoreRebuildCandidate => {
    pendingRebuild = store.previewRebuild()
    return pendingRebuild
  })

  ipcMain.handle(STORE_RECOVERY_IPC.APPLY_REBUILD, (): StoreRecoveryStatus => {
    if (!pendingRebuild) throw new Error('请先生成重建预览')
    const status = store.applyRebuild(pendingRebuild)
    pendingRebuild = null
    notifyChanged()
    onProjectsChanged?.()
    onIndexRecovered?.()
    return status
  })
}
