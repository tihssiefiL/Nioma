import { BrowserWindow, ipcMain } from 'electron'
import type { CoreIpcRouter } from '../core/ipc-router'

/** H0：把传输无关路由映射到 Electron ipcMain / 窗口广播。 */
export function createElectronIpcRouter(): CoreIpcRouter {
  return {
    handle(channel, handler) {
      ipcMain.handle(channel, (event, ...args) => handler(event, ...args))
    },
    on(channel, listener) {
      ipcMain.on(channel, (event, ...args) => listener(event, ...args))
    },
    broadcast(channel, payload) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, payload)
      }
    },
  }
}
