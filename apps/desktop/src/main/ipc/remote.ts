import {
  REMOTE_IPC,
  REMOTE_PUSH,
  type RemoteConfigSnapshot,
  type RemotePairingConfirmInput,
} from '@nioma/protocol'
import type { RemoteService } from '../services/remote/remote-service'
import type { CoreIpcRouter } from '../core/ipc-router'

/** 配置、设备、配对或监听状态变化时通知所有窗口刷新。 */
export function broadcastRemoteChanged(router: CoreIpcRouter): void {
  router.broadcast(REMOTE_PUSH.CHANGED, undefined)
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}无效`)
  return value.trim()
}

export function registerRemoteIpc(
  service: RemoteService,
  syncServer: () => Promise<void>,
  router: CoreIpcRouter,
): void {
  router.handle(REMOTE_IPC.STATUS, (): RemoteConfigSnapshot => service.snapshot())

  router.handle(REMOTE_IPC.SAVE_CONFIG, async (_event, config: unknown): Promise<RemoteConfigSnapshot> => {
    service.saveConfig(config)
    await syncServer()
    return service.snapshot()
  })

  router.handle(REMOTE_IPC.START_PAIRING, (): RemoteConfigSnapshot => service.startPairing())
  router.handle(REMOTE_IPC.CANCEL_PAIRING, (): RemoteConfigSnapshot => service.cancelPairing())

  router.handle(REMOTE_IPC.CONFIRM_PAIRING, (_event, input: unknown): RemoteConfigSnapshot =>
    service.confirmPairing((input ?? {}) as RemotePairingConfirmInput),
  )

  router.handle(REMOTE_IPC.REVOKE_DEVICE, (_event, deviceId: unknown): RemoteConfigSnapshot =>
    service.revokeDevice(assertId(deviceId, '设备 ID')),
  )

  router.handle(
    REMOTE_IPC.RENAME_DEVICE,
    (_event, deviceId: unknown, name: unknown): RemoteConfigSnapshot =>
      service.renameDevice(assertId(deviceId, '设备 ID'), name),
  )
}
