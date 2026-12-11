import { app, ipcMain, shell } from 'electron'
import { UPDATE_IPC, RELEASES_URL, type UpdateCheckResult } from '@nioma/protocol'
import { checkForUpdate } from '../services/update-check'

/**
 * 检查更新 IPC。
 *
 * 主进程统一做两件事：拉 GitHub latest release 做比较；用系统浏览器打开
 * Release 页。渲染层不直接发网络请求，避免把 GitHub 的返回体暴露给渲染层。
 * 打开的地址只放行 https（GitHub 返回的 html_url 一定是 https），
 * 渲染层传来的任意字符串不进 openExternal。
 */
export function registerUpdateIpc(): void {
  ipcMain.handle(UPDATE_IPC.CHECK, async (): Promise<UpdateCheckResult> =>
    checkForUpdate({ currentVersion: app.getVersion() }),
  )

  ipcMain.handle(UPDATE_IPC.OPEN, (_event, url: unknown): boolean => {
    if (typeof url === 'string' && url.startsWith('https://')) {
      void shell.openExternal(url)
      return true
    }
    return false
  })
}

/** 渲染层「去 Release 页」按钮的默认地址；没有具体 release 时退回列表页。 */
export function defaultReleasesUrl(): string {
  return RELEASES_URL.page
}
