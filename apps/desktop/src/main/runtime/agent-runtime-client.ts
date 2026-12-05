import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { MessageChannelMain, utilityProcess } from 'electron'
import type { MessagePortMain, UtilityProcess } from 'electron'
import {
  createRuntimeRequest,
  createRuntimeResponse,
  isHostRequest,
  isRuntimeEvent,
  isRuntimeResponse,
  type AgentChannel,
  type AgentContext,
  type AgentGrant,
  type HostRequest,
  type RuntimeEvent,
  type RuntimeMethod,
  type RuntimeAttachment,
  type RuntimePayloadMap,
  type RuntimeResponse,
  type SessionMode,
} from '@nioma/protocol'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TIMEOUT_MS = 10_000

export class AgentRuntimeClient {
  private child: UtilityProcess | null = null
  private port: MessagePortMain | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private readonly bootId = randomUUID()
  private eventHandler: ((event: RuntimeEvent) => void) | null = null
  private hostHandler: ((request: HostRequest) => Promise<unknown>) | null = null
  private lastRunId: string | null = null

  onEvent(handler: (event: RuntimeEvent) => void): void {
    this.eventHandler = handler
  }

  /** Handle reverse RPC from the runtime (e.g. webSearch via hidden window). */
  onHostRequest(handler: (request: HostRequest) => Promise<unknown>): void {
    this.hostHandler = handler
  }

  async start(): Promise<void> {
    if (this.child) return

    const entry = join(__dirname, 'agent-runtime.js')
    const child = utilityProcess.fork(entry, [], { serviceName: 'Nioma Agent Runtime' })
    const { port1, port2 } = new MessageChannelMain()

    this.child = child
    this.port = port1

    port1.on('message', (event) => this.handleMessage(event.data))
    port1.start()

    child.on('exit', (code) => this.handleExit(code))
    child.postMessage({ type: 'bootstrap', bootId: this.bootId }, [port2])

    await this.request('handshake', {
      protocolVersion: 1,
      clientId: this.bootId,
    })
  }

  async startRun(input: {
    sessionId: string
    input: string
    channel: AgentChannel
    grants: AgentGrant[]
    attachments?: RuntimeAttachment[]
    context?: AgentContext
    mode?: SessionMode
  }): Promise<{ runId: string }> {
    const result = (await this.request('startRun', input)) as { runId: string }
    this.lastRunId = result.runId
    return result
  }

  async cancelRun(): Promise<void> {
    if (!this.lastRunId) return
    await this.request('cancelRun', { runId: this.lastRunId })
    this.lastRunId = null
  }

  async getState(): Promise<{ status: string; pid: number }> {
    if (!this.child) await this.start()
    return (await this.request('getState', {})) as { status: string; pid: number }
  }

  async stop(): Promise<void> {
    try {
      await this.request('shutdown', {})
    } catch {
      // Runtime may already be gone.
    }
    this.child?.kill()
    this.cleanup()
  }

  private request<M extends RuntimeMethod>(
    method: M,
    payload: RuntimePayloadMap[M],
  ): Promise<unknown> {
    const port = this.port
    if (!port) return Promise.reject(new Error('Agent Runtime is not started'))

    const id = randomUUID()
    const request = createRuntimeRequest(id, method, payload)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Runtime request timed out: ${method}`))
      }, REQUEST_TIMEOUT_MS)

      this.pending.set(id, { resolve, reject, timer })
      port.postMessage(request)
    })
  }

  private handleMessage(value: unknown): void {
    if (isRuntimeResponse(value)) {
      this.handleResponse(value)
      return
    }

    if (isHostRequest(value)) {
      void this.handleHostRequest(value)
      return
    }

    if (isRuntimeEvent(value)) {
      if (value.type === 'run.finished') this.lastRunId = null
      this.eventHandler?.(value)
    }
  }

  private async handleHostRequest(request: HostRequest): Promise<void> {
    const port = this.port
    if (!port) return

    try {
      if (!this.hostHandler) throw new Error('No host handler registered')
      const result = await this.hostHandler(request)
      port.postMessage(createRuntimeResponse(request.id, true, result))
    } catch (error) {
      port.postMessage(
        createRuntimeResponse(request.id, false, undefined, {
          code: 'HOST_REQUEST_FAILED',
          message: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  }

  private handleResponse(response: RuntimeResponse): void {
    const pending = this.pending.get(response.id)
    if (!pending) return

    this.pending.delete(response.id)
    clearTimeout(pending.timer)

    if (response.ok) {
      pending.resolve(response.result)
    } else {
      const error = new Error(response.error?.message ?? 'Runtime request failed')
      pending.reject(error)
    }
  }

  private handleExit(code: number): void {
    if (code !== 0) {
      console.error(`[AgentRuntime] exited with code ${code}`)
    }
    this.cleanup()
  }

  private cleanup(): void {
    this.child = null
    this.port = null

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Agent Runtime stopped'))
      this.pending.delete(id)
    }
  }
}
