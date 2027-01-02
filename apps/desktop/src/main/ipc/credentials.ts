import { CREDENTIALS_IPC } from '@nioma/protocol'
import type { CredentialProtectionStatus } from '@nioma/protocol'
import type { CredentialStore } from '../storage/credential-store'
import type { CoreIpcRouter } from '../core/ipc-router'

/**
 * 凭据保护状态与重试入口。
 *
 * 只传出状态（后端、可用性、版本、是否仅内存、错误说明），不传密钥或密文。
 * 状态变化时推送完整状态，界面无需轮询。
 */
export function registerCredentialIpc(store: CredentialStore, router: CoreIpcRouter): void {
  router.handle(CREDENTIALS_IPC.STATUS, (): CredentialProtectionStatus => store.getStatus())
  router.handle(CREDENTIALS_IPC.RETRY, (): Promise<CredentialProtectionStatus> => store.retryAsync())
  store.subscribe((status) => {
    router.broadcast(CREDENTIALS_IPC.CHANGED, status)
  })
}
