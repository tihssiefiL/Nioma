import { PI_SDK_IPC, type PiRequest } from '@nioma/protocol'
import { PiManager } from '../services/pi-manager'
import { compareVersions, updateCheckDisabled } from '../services/update-check'
import type { CoreIpcRouter } from '../core/ipc-router'

export interface PiSdkIpcEnv {
  cliPath: string
  notify: (title: string, body: string) => void
}

export function registerPiSdk(manager: PiManager, router: CoreIpcRouter, env: PiSdkIpcEnv) {
  router.handle(PI_SDK_IPC, (_, request: unknown) => manager.manage(request as PiRequest, env.cliPath))
  if (updateCheckDisabled()) return
  async function check() {
    const before = manager.status()
    if (before.policy === 'off' || before.selected !== before.current || before.busy) return
    const result = await manager.manage({ action: 'check' }, env.cliPath, true)
    if (!result.error && result.latest && compareVersions(result.latest, result.current) > 0 &&
        (result.latest !== before.latest || result.selected !== result.current)) {
      const body = result.selected !== result.current ? '下次启动时生效' : '可在设置 → 关于中安装'
      env.notify('Pi SDK ' + result.latest, body)
    }
  }
  setTimeout(() => void check(), 30000).unref()
  setInterval(() => void check(), 24 * 3600000).unref()
}
