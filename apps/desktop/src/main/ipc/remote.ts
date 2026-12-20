import { BrowserWindow, ipcMain } from 'electron'
import {
  REMOTE_IPC,
  REMOTE_PUSH,
  type RemoteBridgeCreateResult,
  type RemoteConfigSnapshot,
  type RemoteDeviceUpdateInput,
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

export function registerRemoteIpc(service: RemoteService, syncServer: () => Promise<void>): void {
  ipcMain.handle(REMOTE_IPC.STATUS, (): RemoteConfigSnapshot => service.snapshot())

  ipcMain.handle(REMOTE_IPC.SAVE_CONFIG, async (_event, config: unknown): Promise<RemoteConfigSnapshot> => {
    // 保存后立刻同步监听状态；失败原因由 serverStatus 写回快照的 error 字段。
    service.saveConfig(config)
    await syncServer()
    return service.snapshot()
  })

  ipcMain.handle(REMOTE_IPC.START_PAIRING, (): RemoteConfigSnapshot => service.startPairing())
  ipcMain.handle(REMOTE_IPC.CANCEL_PAIRING, (): RemoteConfigSnapshot => service.cancelPairing())

  ipcMain.handle(REMOTE_IPC.CONFIRM_PAIRING, (_event, input: unknown): RemoteConfigSnapshot =>
    service.confirmPairing((input ?? {}) as RemotePairingConfirmInput),
  )

  ipcMain.handle(REMOTE_IPC.UPDATE_DEVICE, (_event, input: unknown): RemoteConfigSnapshot =>
    service.updateDevice((input ?? {}) as RemoteDeviceUpdateInput),
  )

  ipcMain.handle(REMOTE_IPC.REVOKE_DEVICE, (_event, deviceId: unknown): RemoteConfigSnapshot =>
    service.revokeDevice(assertId(deviceId, '设备 ID')),
  )

  ipcMain.handle(REMOTE_IPC.CREATE_BRIDGE, (_event, name: unknown): RemoteBridgeCreateResult =>
    service.createBridge(name),
  )

  ipcMain.handle(REMOTE_IPC.REVOKE_BRIDGE, (_event, bridgeId: unknown): RemoteConfigSnapshot =>
    service.revokeBridge(assertId(bridgeId, 'Bridge ID')),
  )
}
