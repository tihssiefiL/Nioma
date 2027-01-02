/**
 * 主进程侧的终端宿主客户端：启动 utilityProcess、握手、请求/响应与事件路由。
 *
 * 通信模式复用 `AgentRuntimeClient`：`utilityProcess.fork` +
 * `MessageChannelMain` + `bootId` + 请求超时。每个宿主代次生成新的 `bootId`，
 * 回包与事件带同一个 `bootId`；旧宿主、旧页面的迟到消息据此丢弃。
 *
 * 生命周期约定：
 * - `start()` 只有在握手完成后才算 ready；并发的 start 共享同一个进行中的握手；
 * - 宿主 stopping 期间的新建等待旧代真正退出，再启动新代；
 * - `stop()` 先请求 shutdown（宿主预算由调用方按协议给出），超时再 kill，
 *   并等待子进程退出事件，避免新旧两代重叠。
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { MessageChannelMain, utilityProcess } from 'electron'
import type { MessagePortMain, UtilityProcess } from 'electron'
import {
  createTerminalRuntimeRequest,
  isTerminalRuntimeEvent,
  isTerminalRuntimeResponse,
  TERMINAL_LIMITS,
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
/** shutdown 等待：宿主总预算加上传输余量。 */
const SHUTDOWN_TIMEOUT_MS = TERMINAL_LIMITS.hostCloseBudgetMs + 2_000
/** kill 之后等待进程退出确认的上限。 */
const EXIT_WAIT_MS = 1_500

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
  private stopping: Promise<void> | null = null
  private ready = false
  private childExited: Promise<void> | null = null
  private exitReported = false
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

  /** 当前终端宿主 PID（仅供诊断归因，不参与进程控制）。 */
  getChildPid(): number | undefined {
    return this.child?.pid
  }

  async start(): Promise<void> {
    // 宿主正在停止：等旧代真正退出，再按需启动新的一代。
    if (this.stopping) await this.stopping.catch(() => undefined)
    if (this.ready && this.child) return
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
    this.ready = false
    this.exitReported = false
    this.childExited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
    })

    port1.on('message', (event) => this.handleMessage(event.data))
    port1.start()

    child.on('exit', (code) => this.handleExit(child, code))
    child.postMessage({ type: 'bootstrap', bootId }, [port2])

    try {
      await this.request('handshake', {
        protocolVersion: TERMINAL_RUNTIME_PROTOCOL_VERSION,
        bootId,
      })
      this.ready = true
    } catch (error) {
      // 握手失败：结束子进程并清理，避免留下半死不活的宿主。
      try {
        child.kill()
      } catch {
        // ignore
      }
      this.cleanup(child)
      await this.waitChildExit()
      throw error
    }
  }

  async request<M extends TerminalRuntimeMethod>(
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

  /** 主动停止宿主：先请求 shutdown，再兜底 kill，并等待退出事件。 */
  async stop(): Promise<void> {
    if (this.stopping) return this.stopping
    const child = this.child
    if (!child) {
      // 可能正处于握手失败清理中：也等它收干净。
      if (this.starting) await this.starting.catch(() => undefined)
      return
    }
    this.stopping = (async () => {
      try {
        await this.request('shutdown', {}, SHUTDOWN_TIMEOUT_MS)
      } catch {
        // 宿主可能已经退出或卡住，交给 kill 兜底。
      }
      try {
        child.kill()
      } catch {
        // ignore
      }
      this.cleanup(child)
      await this.waitChildExit()
    })().finally(() => {
      this.stopping = null
    })
    return this.stopping
  }

  private async waitChildExit(): Promise<void> {
    const exited = this.childExited
    if (!exited) return
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, EXIT_WAIT_MS)
        timer.unref?.()
      }),
    ])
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
    if (!this.exitReported) {
      this.exitReported = true
      this.exitHandler?.(code)
    }
  }

  private cleanup(child: UtilityProcess | null = this.child): void {
    if (child !== null && this.child !== child) return
    this.child = null
    this.port = null
    this.ready = false

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Terminal Runtime stopped'))
      this.pending.delete(id)
    }
  }
}
