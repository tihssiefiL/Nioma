import { mkdir } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import {
  UPDATE_IPC,
  RELEASES_URL,
  type UpdateCheckResult,
  type UpdateDownloadPush,
} from '@nioma/protocol'
import { checkForUpdate, updateCheckDisabled } from '../services/update-check'
import { activeDownload, startDownload } from '../services/update-download'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformOpener } from '../core/platform'

/**
 * 检查更新 IPC。
 *
 * 主进程统一做四件事：拉 GitHub latest release 做比较；下载匹配平台的安装包到
 * Downloads；把下载进度推给渲染层；用系统浏览器打开 https 链接。渲染层不直接发
 * 网络请求，避免把 GitHub 的返回体暴露给渲染层。打开的地址只放行 https。
 */
export interface UpdateIpcDeps {
  version: string
  downloadsDir: string
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  opener: Pick<PlatformOpener, 'openExternal' | 'showItemInFolder' | 'openPath'>
}

export function registerUpdateIpc(router: CoreIpcRouter, deps: UpdateIpcDeps): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as never)
  }
  /** 下载进度推给所有窗口；窗口重载后由渲染层重新拉状态，不重放历史。 */
  const broadcastPush = (push: UpdateDownloadPush): void => {
    router.broadcast(UPDATE_IPC.PUSH, push)
  }
  handle(UPDATE_IPC.CHECK, async (): Promise<UpdateCheckResult> => {
    const currentVersion = deps.version
    // 自动化脚本（smoke / e2e）走这条分支：不联网，也不会因为真发了新版把
    // 界面顶到「设置 → 关于」。见 update-check.ts 的 updateCheckDisabled。
    if (updateCheckDisabled()) {
      return { status: 'up-to-date', currentVersion, latestVersion: currentVersion, releasesUrl: RELEASES_URL.page }
    }
    return checkForUpdate({ currentVersion })
  })

  handle(UPDATE_IPC.OPEN, (_event, url: unknown): boolean => {
    if (typeof url === 'string' && url.startsWith('https://')) {
      void deps.opener.openExternal(url)
      return true
    }
    return false
  })

  handle(
    UPDATE_IPC.DOWNLOAD,
    async (_event, input: { url?: unknown; assetName?: unknown }): Promise<string | null> => {
      if (typeof input?.url !== 'string' || !input.url.startsWith('https://')) return null
      if (typeof input?.assetName !== 'string') return null
      const handle = startDownload({
        url: input.url,
        assetName: input.assetName,
        push: broadcastPush,
        runtime: {
          fetch: (url, init) => deps.fetch(url, init),
          downloadsDir: deps.downloadsDir,
        },
      })
      return handle?.downloadId ?? null
    },
  )

  // 在文件管理器里定位下载完的安装包。路径必须落在 Downloads 目录内：渲染层
  // 只传「done 推送里的 path」，但这条通道本身不允许被当成任意路径打开器用。
  handle(UPDATE_IPC.REVEAL, (_event, path: unknown): boolean => {
    if (typeof path !== 'string' || !isAbsolute(path)) return false
    const downloadsDir = deps.downloadsDir
    const rel = relative(downloadsDir, path)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return false
    deps.opener.showItemInFolder(path)
    return true
  })

  // 打开 Downloads 目录本身。目录由主进程解析，不接受渲染层传路径；目录不存在时
  // 先建出来，避免刚装好还没用过下载目录时打开失败。
  handle(UPDATE_IPC.OPEN_DOWNLOADS, async (): Promise<boolean> => {
    const downloadsDir = deps.downloadsDir
    await mkdir(downloadsDir, { recursive: true })
    const message = await deps.opener.openPath(downloadsDir)
    return message === ''
  })
}

/** 「去 Release 页」按钮的默认地址；没有具体 release 时退回列表页。 */
export function defaultReleasesUrl(): string {
  return RELEASES_URL.page
}

export function isDownloadActive(): boolean {
  return activeDownload() !== null
}
