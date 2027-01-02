/**
 * 传输无关的核心 IPC 路由抽象（H0/H1）。
 *
 * 核心业务路由只依赖该接口注册与广播，不直接 import electron；
 * Electron 壳用 ipcMain/BrowserWindow 实现适配器，Headless 侧可用内存/HTTP 适配器。
 */
export type CoreIpcHandler = (event: unknown, ...args: unknown[]) => unknown | Promise<unknown>
export type CoreIpcListener = (event: unknown, ...args: unknown[]) => void

export interface CoreIpcRouter {
  handle(channel: string, handler: CoreIpcHandler): void
  on(channel: string, listener: CoreIpcListener): void
  /** 推送事件给所有已连接客户端；桌面为 webContents.send，Headless 可接 SSE/WebSocket。 */
  broadcast(channel: string, payload: unknown): void
}

export interface MemoryIpcRouter extends CoreIpcRouter {
  channels(): string[]
  invoke(channel: string, ...args: unknown[]): unknown | Promise<unknown>
  emit(channel: string, ...args: unknown[]): void
  broadcasts(): Array<{ channel: string; payload: unknown }>
}

/** 测试/Headless 进程内适配器：记录注册的 handler 与广播事件。 */
export function createMemoryIpcRouter(): MemoryIpcRouter {
  const handlers = new Map<string, CoreIpcHandler>()
  const listeners = new Map<string, CoreIpcListener[]>()
  const events: Array<{ channel: string; payload: unknown }> = []
  return {
    handle(channel, handler) {
      if (handlers.has(channel)) throw new Error(`IPC 通道重复注册：${channel}`)
      handlers.set(channel, handler)
    },
    channels() {
      return [...handlers.keys()]
    },
    on(channel, listener) {
      const list = listeners.get(channel) ?? []
      list.push(listener)
      listeners.set(channel, list)
    },
    broadcast(channel, payload) {
      events.push({ channel, payload })
    },
    invoke(channel, ...args) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`未注册的 IPC 通道：${channel}`)
      return handler(null, ...args)
    },
    emit(channel, ...args) {
      for (const listener of listeners.get(channel) ?? []) listener(null, ...args)
    },
    broadcasts() {
      return [...events]
    },
  }
}
