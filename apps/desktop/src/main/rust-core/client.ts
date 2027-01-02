/**
 * R1：TypeScript 侧 Rust Core 客户端。
 *
 * - 支持 stdio（行分隔 JSON，与现有 Headless stdio 兼容）与 UDS（长度前缀帧）两种传输；
 * - 负责请求关联（id）、超时（deadlineMs + 本地超时）、取消（core.cancel / AbortSignal）、
 *   异常退出检测（pending 全部以结构化错误拒绝）与资源清理（stop 时优雅关闭→SIGTERM→SIGKILL）；
 * - 只支持显式实验开关启用，不改变桌面默认运行方式。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { connect, type Socket } from 'node:net'
import {
  RUST_CORE_METHODS,
  RUST_CORE_PROTOCOL_VERSION,
  isRustCoreReadOnlyMethod,
  type RustCoreDiagnostics,
  type RustCoreErrorPayload,
  type RustCoreEvent,
  type RustCoreHandshake,
  type RustCoreHealth,
} from '@nioma/protocol'

export type RustCoreTransport = 'stdio' | 'uds'

export interface RustCoreClientOptions {
  transport?: RustCoreTransport
  /** nioma-core 可执行文件（stdio 模式）。 */
  binary?: string
  /** 额外启动参数（stdio 模式）。 */
  args?: string[]
  /** UDS 模式 socket 路径。 */
  socketPath?: string
  configDir?: string
  nodeEntry?: string
  nodeBinary?: string
  agentIdleMs?: number
  token?: string
  logLevel?: 'error' | 'warn' | 'info' | 'debug'
  /** 单请求默认超时（毫秒，默认 30_000）。 */
  requestTimeoutMs?: number
  /** 握手超时（毫秒，默认 10_000）。 */
  handshakeTimeoutMs?: number
  /** 额外环境变量（stdio 子进程）。 */
  env?: Record<string, string>
  /** 子进程 stderr 行回调（默认收集环形缓冲，不打印）。 */
  onStderr?: (line: string) => void
}

export interface RustCoreRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
  idempotencyKey?: string
  traceId?: string
}

export class RustCoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly details?: unknown

  constructor(payload: RustCoreErrorPayload) {
    super(payload.message)
    this.name = 'RustCoreError'
    this.code = payload.code
    this.retryable = payload.retryable
    if (payload.details !== undefined) this.details = payload.details
  }

  toPayload(): RustCoreErrorPayload {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details !== undefined ? { details: this.details } : {}),
    }
  }
}

interface PendingRequest {
  id: string
  method: string
  resolve: (value: unknown) => void
  reject: (error: RustCoreError) => void
  timer?: NodeJS.Timeout
  abortCleanup?: () => void
}

const MAX_FRAME_BYTES = 8 * 1024 * 1024
const STDERR_HISTORY = 50

export class RustCoreClient {
  private readonly options: RustCoreClientOptions
  private readonly transport: RustCoreTransport
  private child: ChildProcessWithoutNullStreams | null = null
  private socket: Socket | null = null
  private lineBuffer = ''
  private frameBuffer: Buffer = Buffer.alloc(0)
  private pending = new Map<string, PendingRequest>()
  private eventListeners = new Set<(event: RustCoreEvent) => void>()
  private exitListeners = new Set<(info: { code: number | null; signal: string | null; unexpected: boolean }) => void>()
  private seq = 0
  private started = false
  private stopping = false
  private exitedFlag = false
  private handshakeResult: RustCoreHandshake | null = null
  private stderrLines: string[] = []
  private childPid: number | undefined

  constructor(options: RustCoreClientOptions = {}) {
    this.options = options
    this.transport = options.transport ?? (options.socketPath ? 'uds' : 'stdio')
  }

  get isRunning(): boolean {
    return this.started && !this.exitedFlag
  }

  get pid(): number | undefined {
    return this.childPid ?? this.handshakeResult?.pid
  }

  get handshake(): RustCoreHandshake | null {
    return this.handshakeResult
  }

  /** 最近收集的子进程 stderr 行（诊断用，不含敏感内容）。 */
  get stderrTail(): string[] {
    return [...this.stderrLines]
  }

  /** 启动传输并完成 core.hello 握手。 */
  async start(): Promise<RustCoreHandshake> {
    if (this.started && !this.exitedFlag && this.handshakeResult) return this.handshakeResult
    if (this.started && this.exitedFlag) throw this.unavailableError('客户端已退出，不能重复启动')
    if (this.transport === 'stdio') this.connectStdio()
    else await this.connectUds()
    this.started = true
    try {
      const handshake = await this.performHandshake()
      this.handshakeResult = handshake
      return handshake
    } catch (error) {
      await this.stop({ force: true }).catch(() => undefined)
      throw error
    }
  }

  /** 发送请求：按 id 关联响应，支持超时与取消。 */
  async request<T = unknown>(method: string, params?: unknown, options: RustCoreRequestOptions = {}): Promise<T> {
    if (!this.isRunning) throw this.unavailableError('核心服务未启动或已退出')
    const id = `c${++this.seq}`
    const timeoutMs = Math.max(1, options.timeoutMs ?? this.options.requestTimeoutMs ?? 30_000)
    return new Promise<T>((resolve, reject) => {
      const pending: PendingRequest = {
        id,
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
      }
      const fail = (error: RustCoreError): void => {
        this.pending.delete(id)
        if (pending.timer) clearTimeout(pending.timer)
        pending.abortCleanup?.()
        reject(error)
      }
      pending.reject = fail
      if (options.signal?.aborted) {
        reject(new RustCoreError({
          code: 'CORE_CANCELLED',
          message: `CORE_CANCELLED: 请求已取消（${method}）`,
          retryable: false,
        }))
        return
      }
      pending.timer = setTimeout(() => {
        if (!this.pending.has(id)) return
        fail(new RustCoreError({
          code: 'CORE_TIMEOUT',
          message: `CORE_TIMEOUT: 请求超时（${method}，${timeoutMs}ms）`,
          retryable: isRustCoreReadOnlyMethod(method),
        }))
        this.sendCancel(id, 'timeout')
      }, timeoutMs)
      pending.timer.unref?.()
      if (options.signal) {
        const onAbort = (): void => {
          if (!this.pending.has(id)) return
          fail(new RustCoreError({
            code: 'CORE_CANCELLED',
            message: `CORE_CANCELLED: 请求已取消（${method}）`,
            retryable: false,
          }))
          this.sendCancel(id, 'abort')
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
        pending.abortCleanup = () => options.signal?.removeEventListener('abort', onAbort)
      }
      this.pending.set(id, pending)
      const payload = JSON.stringify({
        id,
        method,
        params: params ?? {},
        deadlineMs: timeoutMs,
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
        ...(options.traceId ? { traceId: options.traceId } : {}),
      })
      try {
        this.writeMessage(payload)
      } catch (error) {
        fail(this.unavailableError(`写入请求失败：${error instanceof Error ? error.message : String(error)}`))
      }
    })
  }

  /** 取消指定请求（发送 core.cancel，不等待结果）。 */
  async cancel(targetId: string): Promise<boolean> {
    if (!this.isRunning) return false
    try {
      const result = await this.request<{ cancelled: boolean }>(
        RUST_CORE_METHODS.cancel,
        { targetId },
        { timeoutMs: 2000 },
      )
      return result?.cancelled === true
    } catch {
      return false
    }
  }

  onEvent(listener: (event: RustCoreEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onExit(listener: (info: { code: number | null; signal: string | null; unexpected: boolean }) => void): () => void {
    this.exitListeners.add(listener)
    return () => this.exitListeners.delete(listener)
  }

  async health(): Promise<RustCoreHealth> {
    return this.request<RustCoreHealth>(RUST_CORE_METHODS.health, {})
  }

  async diagnostics(): Promise<RustCoreDiagnostics> {
    return this.request<RustCoreDiagnostics>(RUST_CORE_METHODS.diagnostics, {})
  }

  /** 优雅关闭：core.shutdown → 等待退出 → 超时 SIGTERM → SIGKILL；清理 socket/子进程。 */
  async stop(options: { gracefulMs?: number; force?: boolean } = {}): Promise<void> {
    if (!this.started) return
    this.stopping = true
    const gracefulMs = options.gracefulMs ?? 2000
    if (this.transport === 'stdio' && this.child && !this.exitedFlag) {
      if (!options.force) {
        await this.request(RUST_CORE_METHODS.shutdown, { gracefulMs }, { timeoutMs: 1500 }).catch(() => undefined)
        await this.waitExit(gracefulMs + 500)
      }
      if (!this.exitedFlag) {
        this.child.kill('SIGTERM')
        await this.waitExit(500)
      }
      if (!this.exitedFlag) {
        this.child.kill('SIGKILL')
        await this.waitExit(300)
      }
    } else if (this.transport === 'uds' && this.socket && !this.socket.destroyed) {
      if (!options.force) {
        await this.request(RUST_CORE_METHODS.shutdown, { gracefulMs }, { timeoutMs: 1500 }).catch(() => undefined)
        await this.waitTransportClosed(gracefulMs + 300)
      }
      this.socket?.destroy()
    }
    this.cleanupAfterExit({ code: 0, signal: null, unexpected: false })
  }

  private unavailableError(detail: string): RustCoreError {
    return new RustCoreError({
      code: 'CORE_UNAVAILABLE',
      message: `CORE_UNAVAILABLE: 核心服务不可用（${detail}）`,
      retryable: true,
    })
  }

  private connectStdio(): void {
    const binary = this.options.binary
    if (!binary) throw new RustCoreError({
      code: 'CORE_UNAVAILABLE',
      message: 'CORE_UNAVAILABLE: 缺少 nioma-core 可执行文件路径',
      retryable: false,
    })
    const args = [...(this.options.args ?? [])]
    if (!args.includes('--stdio') && !args.includes('--socket')) args.push('--stdio')
    if (this.options.configDir) args.push('--config-dir', this.options.configDir)
    if (this.options.nodeEntry) args.push('--node-entry', this.options.nodeEntry)
    if (this.options.nodeBinary) args.push('--node-binary', this.options.nodeBinary)
    if (this.options.agentIdleMs !== undefined) args.push('--agent-idle-ms', String(this.options.agentIdleMs))
    if (this.options.logLevel) args.push('--log-level', this.options.logLevel)
    // 令牌只经握手参数传递，不放进命令行参数（避免出现在进程列表中）。
    const child = spawn(binary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...(this.options.env ?? {}) },
    })
    this.child = child
    this.childPid = child.pid
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.lineBuffer += chunk
      let newline = this.lineBuffer.indexOf('\n')
      while (newline >= 0) {
        const line = this.lineBuffer.slice(0, newline).trim()
        this.lineBuffer = this.lineBuffer.slice(newline + 1)
        if (line) this.handleIncoming(line)
        newline = this.lineBuffer.indexOf('\n')
      }
    })
    let stderrBuffer = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk
      let newline = stderrBuffer.indexOf('\n')
      while (newline >= 0) {
        const line = stderrBuffer.slice(0, newline)
        stderrBuffer = stderrBuffer.slice(newline + 1)
        if (line) this.handleStderr(line)
        newline = stderrBuffer.indexOf('\n')
      }
    })
    child.on('error', (error) => {
      this.failAll(new RustCoreError({
        code: 'CORE_UNAVAILABLE',
        message: `CORE_UNAVAILABLE: 无法启动 nioma-core（${error.message}）`,
        retryable: true,
      }))
      this.cleanupAfterExit({ code: null, signal: null, unexpected: true })
    })
    child.on('exit', (code, signal) => {
      if (this.exitedFlag) return
      const unexpected = !this.stopping
      this.failAll(new RustCoreError({
        code: 'CORE_UNAVAILABLE',
        message: `CORE_UNAVAILABLE: nioma-core 已退出（code=${code ?? 'null'} signal=${signal ?? 'null'}）`,
        retryable: true,
      }))
      this.cleanupAfterExit({ code, signal, unexpected })
    })
  }

  private async connectUds(): Promise<void> {
    const socketPath = this.options.socketPath
    if (!socketPath) throw new RustCoreError({
      code: 'CORE_UNAVAILABLE',
      message: 'CORE_UNAVAILABLE: 缺少 socket 路径',
      retryable: false,
    })
    await new Promise<void>((resolve, reject) => {
      const socket = connect(socketPath)
      const onError = (error: Error): void => {
        socket.destroy()
        reject(new RustCoreError({
          code: 'CORE_UNAVAILABLE',
          message: `CORE_UNAVAILABLE: 无法连接 socket（${error.message}）`,
          retryable: true,
        }))
      }
      socket.once('error', onError)
      socket.once('connect', () => {
        socket.off('error', onError)
        this.socket = socket
        socket.on('data', (chunk: Buffer) => this.consumeFrames(chunk))
        socket.on('error', (error: Error) => {
          this.failAll(new RustCoreError({
            code: 'CORE_UNAVAILABLE',
            message: `CORE_UNAVAILABLE: socket 错误（${error.message}）`,
            retryable: true,
          }))
        })
        socket.on('close', () => {
          if (this.exitedFlag) return
          const unexpected = !this.stopping
          this.failAll(new RustCoreError({
            code: 'CORE_UNAVAILABLE',
            message: 'CORE_UNAVAILABLE: 与核心服务的连接已关闭',
            retryable: true,
          }))
          this.cleanupAfterExit({ code: null, signal: null, unexpected })
        })
        resolve()
      })
    })
  }

  private async performHandshake(): Promise<RustCoreHandshake> {
    const timeoutMs = this.options.handshakeTimeoutMs ?? 10_000
    const result = await this.request<RustCoreHandshake>(
      RUST_CORE_METHODS.hello,
      {
        protocolVersion: RUST_CORE_PROTOCOL_VERSION,
        clientVersion: 'desktop',
        ...(this.options.token ? { token: this.options.token } : {}),
      },
      { timeoutMs },
    )
    if (!result || result.ok !== true || result.protocolVersion !== RUST_CORE_PROTOCOL_VERSION) {
      throw new RustCoreError({
        code: 'CORE_VERSION_UNSUPPORTED',
        message: `CORE_VERSION_UNSUPPORTED: 核心协议版本不兼容（期望 ${RUST_CORE_PROTOCOL_VERSION}，收到 ${result?.protocolVersion ?? '未知'}）`,
        retryable: false,
      })
    }
    if (typeof result.pid === 'number') this.childPid = result.pid
    return result
  }

  private writeMessage(payload: string): void {
    if (this.transport === 'stdio') {
      if (!this.child || this.exitedFlag) throw new Error('stdio 子进程不可用')
      this.child.stdin.write(`${payload}\n`)
      return
    }
    if (!this.socket || this.socket.destroyed) throw new Error('socket 不可用')
    const body = Buffer.from(payload, 'utf8')
    if (body.length > MAX_FRAME_BYTES) throw new Error('消息帧超过上限')
    const header = Buffer.alloc(5)
    header.writeUInt32BE(body.length, 0)
    header.writeUInt8(0, 4)
    this.socket.write(Buffer.concat([header, body]))
  }

  private consumeFrames(chunk: Buffer): void {
    this.frameBuffer = this.frameBuffer.length === 0 ? chunk : Buffer.concat([this.frameBuffer, chunk])
    while (this.frameBuffer.length >= 5) {
      const length = this.frameBuffer.readUInt32BE(0)
      const flags = this.frameBuffer.readUInt8(4)
      if (length > MAX_FRAME_BYTES || flags !== 0) {
        this.failAll(new RustCoreError({
          code: 'CORE_INVALID_REQUEST',
          message: 'CORE_INVALID_REQUEST: 收到非法帧头',
          retryable: false,
        }))
        this.socket?.destroy()
        return
      }
      if (this.frameBuffer.length < 5 + length) return
      const body = this.frameBuffer.subarray(5, 5 + length).toString('utf8')
      this.frameBuffer = this.frameBuffer.subarray(5 + length)
      this.handleIncoming(body)
    }
  }

  private handleIncoming(raw: string): void {
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw) as unknown
      if (typeof parsed !== 'object' || parsed === null) return
      message = parsed as Record<string, unknown>
    } catch {
      return
    }
    if (message.event && typeof message.event === 'object') {
      const event = message.event as RustCoreEvent
      for (const listener of this.eventListeners) listener(event)
      return
    }
    const id = message.id
    if (typeof id !== 'string' && typeof id !== 'number') return
    const pending = this.pending.get(String(id))
    if (!pending) return
    this.pending.delete(String(id))
    if (pending.timer) clearTimeout(pending.timer)
    pending.abortCleanup?.()
    if (message.ok === true) {
      pending.resolve(message.result)
      return
    }
    const errorPayload = (message.error ?? {}) as Partial<RustCoreErrorPayload>
    pending.reject(new RustCoreError({
      code: typeof errorPayload.code === 'string' ? errorPayload.code : 'CORE_UNAVAILABLE',
      message: typeof errorPayload.message === 'string' ? errorPayload.message : '核心服务返回错误',
      retryable: errorPayload.retryable === true,
      ...(errorPayload.details !== undefined ? { details: errorPayload.details } : {}),
    }))
  }

  private handleStderr(line: string): void {
    this.stderrLines.push(line)
    if (this.stderrLines.length > STDERR_HISTORY) this.stderrLines.shift()
    this.options.onStderr?.(line)
  }

  private sendCancel(targetId: string, reason: string): void {
    if (!this.isRunning) return
    const id = `c${++this.seq}`
    try {
      this.writeMessage(JSON.stringify({ id, method: RUST_CORE_METHODS.cancel, params: { targetId, reason } }))
      // 取消应答直接丢弃：目标请求已由本地按超时/取消收尾。
    } catch {
      // 传输已断，忽略。
    }
  }

  private failAll(error: RustCoreError): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const pending of entries) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.abortCleanup?.()
      const retryable = isRustCoreReadOnlyMethod(pending.method)
      pending.reject(new RustCoreError({
        code: error.code,
        message: error.message,
        retryable,
      }))
    }
  }

  private cleanupAfterExit(info: { code: number | null; signal: string | null; unexpected: boolean }): void {
    if (this.exitedFlag) return
    this.exitedFlag = true
    this.started = false
    this.stopping = false
    const child = this.child
    this.child = null
    if (child && child.exitCode === null && info.code === null && info.signal === null) {
      child.kill('SIGKILL')
    }
    if (child) {
      child.stdout.removeAllListeners()
      child.stderr.removeAllListeners()
    }
    const socket = this.socket
    this.socket = null
    if (socket && !socket.destroyed) socket.destroy()
    if (info.unexpected) {
      for (const listener of this.exitListeners) listener(info)
    }
    this.exitListeners.clear()
  }

  private waitExit(timeoutMs: number): Promise<void> {
    if (this.exitedFlag) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const child = this.child
      if (!child) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        child.off('exit', onExit)
        resolve()
      }, timeoutMs)
      timer.unref?.()
      const onExit = (): void => {
        clearTimeout(timer)
        resolve()
      }
      child.once('exit', onExit)
    })
  }

  private waitTransportClosed(timeoutMs: number): Promise<void> {
    if (this.exitedFlag) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const socket = this.socket
      if (!socket || socket.destroyed) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, timeoutMs)
      timer.unref?.()
      socket.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }
}
