import { describe, expect, it, vi } from 'vitest'
import { SEARCH_INDEX_IPC, SEARCH_INDEX_PUSH, type SearchIndexStatus } from '@nioma/protocol'
import type { SearchIndexService } from '../services/search-index-service'
import { registerSearchIndexIpc } from './search-index'

const { handle, windows } = vi.hoisted(() => ({
  handle: vi.fn(),
  windows: [] as Array<{ isDestroyed(): boolean; webContents: { send: ReturnType<typeof vi.fn> } }>,
}))
vi.mock('electron', () => ({
  ipcMain: { handle },
  BrowserWindow: { getAllWindows: () => windows },
}))

describe('registerSearchIndexIpc', () => {
  it('serves status, triggers rebuild, and pushes status changes to live windows', async () => {
    const status: SearchIndexStatus = {
      state: 'ready',
      indexedSessions: 2,
      staleSessions: 0,
      pendingJobs: 0,
    }
    let listener: ((next: SearchIndexStatus) => void) | undefined
    const rebuild = vi.fn(async () => undefined)
    registerSearchIndexIpc({
      status: () => status,
      rebuild,
      onStatus: (next: (value: SearchIndexStatus) => void) => {
        listener = next
        return () => undefined
      },
    } as unknown as SearchIndexService)

    const statusHandler = handle.mock.calls.find(
      ([channel]) => channel === SEARCH_INDEX_IPC.STATUS,
    )![1] as (event: unknown) => SearchIndexStatus
    expect(statusHandler(null)).toEqual(status)

    const rebuildHandler = handle.mock.calls.find(
      ([channel]) => channel === SEARCH_INDEX_IPC.REBUILD,
    )![1] as (event: unknown) => Promise<void>
    await rebuildHandler(null)
    expect(rebuild).toHaveBeenCalledOnce()

    const send = vi.fn()
    windows.push({ isDestroyed: () => false, webContents: { send } })
    listener?.(status)
    expect(send).toHaveBeenCalledWith(SEARCH_INDEX_PUSH.STATUS, status)
  })
})
