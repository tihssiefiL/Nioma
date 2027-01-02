import { describe, expect, it, vi } from 'vitest'
import { createMemoryIpcRouter } from './ipc-router'

const { handle, on, send, windows } = vi.hoisted(() => {
  const send = vi.fn()
  const windows: Array<{ isDestroyed: () => boolean; webContents: { send: typeof send } }> = []
  return {
    handle: vi.fn(),
    on: vi.fn(),
    send,
    windows,
  }
})

vi.mock('electron', () => ({
  ipcMain: { handle, on },
  BrowserWindow: { getAllWindows: () => windows },
}))

import { createElectronIpcRouter } from '../ipc/electron-router'

describe('CoreIpcRouter（H0 传输无关 IPC 路由）', () => {
  it('内存适配器注册/调用 handler、事件监听与广播，并拒绝重复注册', () => {
    const router = createMemoryIpcRouter()
    router.handle('demo:add', (event, a: unknown, b: unknown) => {
      expect(event).toBeNull()
      return Number(a) + Number(b)
    })
    expect(router.invoke('demo:add', 2, 3)).toBe(5)
    expect(() => router.handle('demo:add', () => 0)).toThrow('重复注册')

    let got: unknown
    router.on('demo:event', (_event, payload: unknown) => {
      got = payload
    })
    router.emit('demo:event', { ok: true })
    expect(got).toEqual({ ok: true })
    router.broadcast('demo:push', 42)
    expect(router.broadcasts()).toEqual([{ channel: 'demo:push', payload: 42 }])
    expect(() => router.invoke('missing')).toThrow('未注册')
  })

  it('Electron 适配器映射 ipcMain.handle/on 与窗口广播', () => {
    const router = createElectronIpcRouter()
    router.handle('demo:handle', (event, value) => [event, value])
    const handler = handle.mock.calls.find(([channel]) => channel === 'demo:handle')![1] as (
      event: unknown,
      value: unknown,
    ) => unknown
    expect(handler('raw-event', 7)).toEqual(['raw-event', 7])

    let listened: unknown
    router.on('demo:on', (_event, value: unknown) => {
      listened = value
    })
    const listener = on.mock.calls.find(([channel]) => channel === 'demo:on')![1] as (
      event: unknown,
      value: unknown,
    ) => void
    listener('raw', 'hello')
    expect(listened).toBe('hello')

    const active = { isDestroyed: () => false, webContents: { send } }
    const destroyed = { isDestroyed: () => true, webContents: { send } }
    windows.push(active, destroyed)
    router.broadcast('demo:push', { n: 1 })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith('demo:push', { n: 1 })
    windows.splice(0)
  })
})
