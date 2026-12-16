/**
 * 主进程侧的终端宿主客户端：启动 utilityProcess、握手、请求/响应与事件路由。
 *
 * 通信模式复用 `AgentRuntimeClient`：`utilityProcess.fork` +
 * `MessageChannelMain` + `bootId` + 请求超时。每个宿主代次生成新的 `bootId`，
 * 回包与事件带同一个 `bootId`；旧宿主、旧页面的迟到消息据此丢弃。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { MessageChannelMain, utilityProcess } from 'electron'
import type { MessagePortMain, UtilityProcess } from 'electron'
import {
  createTerminalRuntimeRequest,
  isTerminalRuntimeEvent,
  isTerminalRuntimeResponse,
  TERMINAL_RUNTIME_PROTOCOL_VERSION,
  type TerminalEvent,
  type TerminalRuntimeMethod,
  type TerminalRuntimePayloadMap,
} from '@nioma/protocol'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TIMEOUT_MS = 10_000

/** 宿主返回的结构化失败：保留错误码，供服务层映射为 TERMINAL_* 码。 */
export class TerminalRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'TerminalRuntimeError'
  }
}

export class TerminalRuntimeClient {
  private child: UtilityProcess | null = null
  private port: MessagePortMain | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private bootId = randomUUID()
  private starting: Promise<void> | null = null
  private eventHandler: ((event: TerminalEvent) => void) | null = null
  private exitHandler: ((code: number) => void) | null = null

  onEvent(handler: (event: TerminalEvent) => void): void {
    this.eventHandler = handler
  }

  /** 宿主意外退出（非主动 stop）时通知上层；code 为宿主进程退出码。 */
  onExit(handler: (code: number) => void): void {
    this.exitHandler = handler
  }

  isRunning(): boolean {
    return this.child !== null
  }

  async start(): Promise<void> {
    if (this.child) return
    if (this.starting) return this.starting
    this.starting = this.doStart().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private async doStart(): Promise<void> {
    const entry = join(__dirname, 'terminal-runtime.js')
    const child = utilityProcess.fork(entry, [], { serviceName: 'Nioma Terminal Runtime' })
    const { port1, port2 } = new MessageChannelMain()
    const bootId = randomUUID()

    this.bootId = bootId
    this.child = child
    this.port = port1

    port1.on('message', (event) => this.handleMessage(event.data))
    port1.start()

    child.on('exit', (code) => this.handleExit(child, code))
    child.postMessage({ type: 'bootstrap', bootId }, [port2])

    try {
      await this.request('handshake', {
        protocolVersion: TERMINAL_RUNTIME_PROTOCOL_VERSION,
        bootId,
      })
    } catch (error) {
      // 握手失败：结束子进程并清理，避免留下半死不活的宿主。
      try {
        child.kill()
      } catch {
        // ignore
      }
      this.cleanup(child)
      throw error
    }
  }

  request<M extends TerminalRuntimeMethod>(
    method: M,
    payload: TerminalRuntimePayloadMap[M],
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const port = this.port
    if (!port) return Promise.reject(new Error('Terminal Runtime is not started'))

    const id = randomUUID()
    const request = createTerminalRuntimeRequest(this.bootId, id, method, payload)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Terminal Runtime request timed out: ${method}`))
      }, timeoutMs)

      this.pending.set(id, { resolve, reject, timer })
      port.postMessage(request)
    })
  }

  /** 主动停止宿主：先请求 shutdown，再兜底 kill。 */
  async stop(): Promise<void> {
    const child = this.child
    if (!child) return
    try {
      await this.request('shutdown', {}, 3_000)
    } catch {
      // 宿主可能已经退出或卡住，交给 kill 兜底。
    }
    try {
      child.kill()
    } catch {
      // ignore
    }
    this.cleanup(child)
  }

  private handleMessage(value: unknown): void {
    if (isTerminalRuntimeResponse(value)) {
      if (value.bootId !== this.bootId) return
      this.handleResponse(value)
      return
    }
    if (isTerminalRuntimeEvent(value)) {
      if (value.bootId !== this.bootId) return
      this.eventHandler?.(value.event)
    }
  }

  private handleResponse(response: {
    id: string
    ok: boolean
    result?: unknown
    error?: { code: string; message: string }
  }): void {
    const pending = this.pending.get(response.id)
    if (!pending) return

    this.pending.delete(response.id)
    clearTimeout(pending.timer)

    if (response.ok) {
      pending.resolve(response.result)
    } else {
      pending.reject(
        new TerminalRuntimeError(
          response.error?.code ?? 'TERMINAL_START_FAILED',
          response.error?.message ?? 'Terminal request failed',
        ),
      )
    }
  }

  private handleExit(child: UtilityProcess, code: number): void {
    // 主动 stop 或握手失败清理时 child 已被置空，这里只处理意外退出。
    if (this.child !== child) return
    this.cleanup(child)
    if (code !== 0) {
      console.error(`[TerminalRuntime] exited with code ${code}`)
    }
    this.exitHandler?.(code)
  }

  private cleanup(child: UtilityProcess | null = this.child): void {
    if (child !== null && this.child !== child) return
    this.child = null
    this.port = null

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Terminal Runtime stopped'))
      this.pending.delete(id)
    }
  }
}
