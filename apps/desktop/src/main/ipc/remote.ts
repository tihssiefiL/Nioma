import { BrowserWindow, ipcMain, shell } from 'electron'
import {
  REMOTE_IPC,
  REMOTE_PUSH,
  type RemoteConfigSnapshot,
  type RemotePairingConfirmInput,
} from '@nioma/protocol'
import type { RemoteService } from '../services/remote/remote-service'

/** 配置、设备、配对或监听状态变化时通知所有窗口刷新。 */
export function broadcastRemoteChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(REMOTE_PUSH.CHANGED)
  }
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}无效`)
  return value.trim()
}

export function registerRemoteIpc(
  service: RemoteService,
  syncServer: () => Promise<void>,
  loginURL: () => string,
): void {
  ipcMain.handle(REMOTE_IPC.STATUS, (): RemoteConfigSnapshot => service.snapshot())

  ipcMain.handle(REMOTE_IPC.SAVE_CONFIG, async (_event, config: unknown): Promise<RemoteConfigSnapshot> => {
    service.saveConfig(config)
    await syncServer()
    return service.snapshot()
  })

  ipcMain.handle(REMOTE_IPC.START_PAIRING, (): RemoteConfigSnapshot => service.startPairing())
  ipcMain.handle(REMOTE_IPC.CANCEL_PAIRING, (): RemoteConfigSnapshot => service.cancelPairing())

  ipcMain.handle(REMOTE_IPC.CONFIRM_PAIRING, (_event, input: unknown): RemoteConfigSnapshot =>
    service.confirmPairing((input ?? {}) as RemotePairingConfirmInput),
  )

  ipcMain.handle(REMOTE_IPC.REVOKE_DEVICE, (_event, deviceId: unknown): RemoteConfigSnapshot =>
    service.revokeDevice(assertId(deviceId, '设备 ID')),
  )

  ipcMain.handle(
    REMOTE_IPC.RENAME_DEVICE,
    (_event, deviceId: unknown, name: unknown): RemoteConfigSnapshot =>
      service.renameDevice(assertId(deviceId, '设备 ID'), name),
  )

  ipcMain.handle(REMOTE_IPC.TAILSCALE, async (): Promise<RemoteConfigSnapshot> => {
    await shell.openExternal(loginURL())
    return service.snapshot()
  })
}
