/**
 * Agent Runtime 传输抽象（H2）：
 * 运行时进程只关心消息收发，不直接依赖 Electron utilityProcess/MessageChannelMain。
 * Electron 壳与独立 Node 进程分别提供 RuntimeTransport 实现。
 */
export interface RuntimePort {
  postMessage(message: unknown): void
  onMessage(listener: (message: unknown) => void): void
  start?(): void
  close?(): void
}

export interface RuntimeProcessHandle {
  readonly pid: number | undefined
  readonly port: RuntimePort
  kill(): void
  onExit(listener: (code: number | null) => void): void
}

export interface RuntimeTransportSpawnOptions {
  entry: string
  args: string[]
  serviceName: string
  bootId: string
}

export interface RuntimeTransport {
  spawn(options: RuntimeTransportSpawnOptions): RuntimeProcessHandle
}

/** 运行时进程侧的消息通道（bootstrap 建立后使用）。 */
export interface RuntimeSideChannel {
  postMessage(message: unknown): void
  onMessage(listener: (message: unknown) => void): void
}

interface ParentPortLike {
  on(event: 'message', listener: (event: { data?: unknown; ports?: unknown[] }) => void): void
}

interface MessagePortLike {
  postMessage(message: unknown, transfer?: unknown[]): void
  on(event: 'message', listener: (event: unknown) => void): void
  start?(): void
}

export interface RuntimeProcessLike {
  parentPort?: ParentPortLike
  send?: (message: unknown) => unknown
  on?(event: 'message', listener: (message: unknown) => void): void
}

function messageEventData(event: unknown): unknown {
  return typeof event === 'object' && event !== null && 'data' in event
    ? (event as { data: unknown }).data
    : event
}

/**
 * 运行时侧 bootstrap 监听：
 * - Electron utilityProcess：`process.parentPort` 收到带 MessagePort 的 bootstrap；
 * - Node child_process.fork：标准 IPC 收到 `{ type: 'bootstrap' }` 后直接用 process.send/on。
 *
 * 返回是否成功安装监听（两者都不存在时为 false，调用方可记录错误）。
 */
export function attachRuntimeBootstrap(
  proc: RuntimeProcessLike,
  onReady: (channel: RuntimeSideChannel) => void,
): boolean {
  if (proc.parentPort) {
    proc.parentPort.on('message', (event) => {
      const data = event.data as { type?: unknown } | undefined
      if (data?.type !== 'bootstrap') return
      const nextPort = event.ports?.[0] as MessagePortLike | undefined
      if (!nextPort) return
      const channel: RuntimeSideChannel = {
        postMessage: (message) => nextPort.postMessage(message),
        onMessage: (listener) => nextPort.on('message', (messageEvent) => listener(messageEventData(messageEvent))),
      }
      nextPort.start?.()
      onReady(channel)
    })
    return true
  }
  if (typeof proc.send === 'function' && typeof proc.on === 'function') {
    proc.on('message', (message) => {
      const data = message as { type?: unknown } | undefined
      if (data?.type !== 'bootstrap') return
      const send = proc.send!
      const on = proc.on!
      onReady({
        postMessage: (payload) => send.call(proc, payload),
        onMessage: (listener) => on.call(proc, 'message', listener),
      })
    })
    return true
  }
  return false
}
