import { app, ipcMain, Notification } from 'electron'
import { join } from 'node:path'
import { PI_SDK_IPC, type PiRequest } from '@nioma/protocol'
import { PiManager } from '../services/pi-manager'
import { compareVersions, updateCheckDisabled } from '../services/update-check'

export function registerPiSdk(manager: PiManager) {
  const cli = app.isPackaged
    ? join(process.resourcesPath, 'pi-npm', 'bin', 'npm-cli.js')
    : join(__dirname, '../..', 'node_modules', 'npm', 'bin', 'npm-cli.js')
  ipcMain.handle(PI_SDK_IPC, (_, request: PiRequest) => manager.manage(request, cli))
  if (updateCheckDisabled()) return
  async function check() {
    const before = manager.status()
    if (before.policy === 'off' || before.selected !== before.current || before.busy) return
    const result = await manager.manage({ action: 'check' }, cli, true)
    if (!result.error && result.latest && compareVersions(result.latest, result.current) > 0 &&
        (result.latest !== before.latest || result.selected !== result.current) && Notification.isSupported()) {
      const body = result.selected !== result.current ? '下次启动时生效' : '可在设置 → 关于中安装'
      new Notification({ title: 'Pi SDK ' + result.latest, body }).show()
    }
  }
  setTimeout(() => void check(), 30000).unref()
  setInterval(() => void check(), 24 * 3600000).unref()
}
