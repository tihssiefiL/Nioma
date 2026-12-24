import { ipcMain } from 'electron'
import { MEMORY_IPC } from '@nioma/protocol'
import type { MemoryInput, MemoryItem } from '@nioma/protocol'
import type { MemoryStore } from '../services/memory-store'

export function registerMemoryIpc(store: MemoryStore): void {
  ipcMain.handle(MEMORY_IPC.LIST, (_event, sessionId?: string): MemoryItem[] => store.list(sessionId))

  ipcMain.handle(MEMORY_IPC.ADD, (_event, input: unknown): MemoryItem => {
    if (typeof input !== 'object' || input === null) throw new Error('记忆参数无效')
    return store.add(input as MemoryInput)
  })

  ipcMain.handle(
    MEMORY_IPC.UPDATE,
    (_event, id: unknown, patch: unknown): MemoryItem => {
      if (typeof id !== 'string' || !id) throw new Error('记忆 ID 无效')
      if (typeof patch !== 'object' || patch === null) throw new Error('更新参数无效')
      return store.update(id, patch as Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence'>>)
    },
  )

  ipcMain.handle(MEMORY_IPC.REMOVE, (_event, id: unknown): void => {
    if (typeof id !== 'string' || !id) throw new Error('记忆 ID 无效')
    store.remove(id)
  })
}