import { BrowserWindow, ipcMain } from 'electron'
import { SEARCH_INDEX_IPC, SEARCH_INDEX_PUSH, type SearchIndexStatus } from '@nioma/protocol'
import type { SearchIndexService } from '../services/search-index-service'

/**
 * 搜索索引的状态 / 重建 IPC（P1）。
 *
 * 只读状态与显式重建（用户确认后走 `rebuild`，轮换索引密钥并重扫）。
 * 查询与用量默认静默回退，不依赖本入口；状态变化按服务节流后的
 * `onStatus` 推给所有窗口（`SEARCH_INDEX_PUSH.STATUS`），本轮不做 UI。
 */
export function registerSearchIndexIpc(service: SearchIndexService): void {
  ipcMain.handle(SEARCH_INDEX_IPC.STATUS, (): SearchIndexStatus => service.status())
  ipcMain.handle(SEARCH_INDEX_IPC.REBUILD, async (): Promise<void> => {
    await service.rebuild()
  })
  service.onStatus((status) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(SEARCH_INDEX_PUSH.STATUS, status)
    }
  })
}
