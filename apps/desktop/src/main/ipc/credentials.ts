import { BrowserWindow, ipcMain } from 'electron'
import { CREDENTIALS_IPC } from '@nioma/protocol'
import type { CredentialProtectionStatus } from '@nioma/protocol'
import type { CredentialStore } from '../storage/credential-store'

/**
 * 凭据保护状态与重试入口。
 *
 * 只传出状态（后端、可用性、版本、是否仅内存、错误说明），不传密钥或密文。
 * 状态变化时推送完整状态，界面无需轮询。
 */
export function registerCredentialIpc(store: CredentialStore): void {
  ipcMain.handle(CREDENTIALS_IPC.STATUS, (): CredentialProtectionStatus => store.getStatus())
  ipcMain.handle(CREDENTIALS_IPC.RETRY, (): Promise<CredentialProtectionStatus> => store.retryAsync())
  store.subscribe((status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(CREDENTIALS_IPC.CHANGED, status)
    }
  })
}
