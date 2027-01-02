import { describe, expect, it, vi } from 'vitest'
import { SEARCH_INDEX_IPC, SEARCH_INDEX_PUSH, type SearchIndexStatus } from '@nioma/protocol'
import type { SearchIndexService } from '../services/search-index-service'
import { createMemoryIpcRouter } from '../core/ipc-router'
import { registerSearchIndexIpc } from './search-index'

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
    const router = createMemoryIpcRouter()
    registerSearchIndexIpc(
      {
        status: () => status,
        rebuild,
        onStatus: (next: (value: SearchIndexStatus) => void) => {
          listener = next
          return () => undefined
        },
      } as unknown as SearchIndexService,
      router,
    )

    expect(router.invoke(SEARCH_INDEX_IPC.STATUS)).toEqual(status)
    await router.invoke(SEARCH_INDEX_IPC.REBUILD)
    expect(rebuild).toHaveBeenCalledOnce()

    listener?.(status)
    expect(router.broadcasts()).toEqual([{ channel: SEARCH_INDEX_PUSH.STATUS, payload: status }])
  })
})
