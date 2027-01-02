import { hangLogEnabled, tracePhase } from '../services/hang-log'
import { AgentIdleController } from '../services/agent-idle-controller'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { RuntimePort, RuntimeProcessHandle, RuntimeTransport } from '../../runtime/transport'
import {
  createRuntimeRequest,
  createRuntimeResponse,
  isHostRequest,
  isRuntimeEvent,
  isRuntimeExecutionRecordMessage,
  isRuntimeResponse,
  type AgentChannel,
  type ExecutionCapturePolicy,
  type ContextUsage,
  type HostRequest,
  type RuntimeEvent,
  type RuntimeExecutionRecordMessage,
  type RuntimeMethod,
  type RuntimePayloadMap,
  type RuntimeResponse,
} from '@nioma/protocol'

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const REQUEST_TIMEOUT_MS = 10_000
/** 默认空闲退出时间：5 分钟无活动且无运行中任务时退出运行时进程。 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000

function idleTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.NIOMA_AGENT_IDLE_TIMEOUT_MS
  if (raw === undefined || raw.trim() === '') return DEFAULT_IDLE_TIMEOUT_MS
  const value = Number(raw)
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : DEFAULT_IDLE_TIMEOUT_MS
}

export interface AgentRuntimeClientOptions {
  /** 空闲退出时间（毫秒）；0 表示禁用空闲退出。缺省读 NIOMA_AGENT_IDLE_TIMEOUT_MS 或 5 分钟。 */
  idleTimeoutMs?: number
  /** 进程/消息传输实现（Electron utilityProcess 或独立 Node fork）。 */
  transport: RuntimeTransport
  /** 运行时入口脚本，缺省为同目录 agent-runtime.js。 */
  entry?: string
  /** 启动参数（如 --nioma-inspect-prompts / --nioma-hang-log）。 */
  args?: string[]
}

export class AgentRuntimeClient {
  private child: RuntimeProcessHandle | null = null
  /** 单飞启动：并发 startRun / start 不会 fork 出两个运行时进程。 */
  private starting: Promise<void> | null = null
  private port: RuntimePort | null = null
  private readonly transport: RuntimeTransport
  private readonly entry: string
  private readonly args: string[]
  private readonly pending = new Map<string, PendingRequest>()
  private readonly bootId = randomUUID()
  private eventHandler: ((event: RuntimeEvent) => void) | null = null
  private executionRecordHandler: ((message: RuntimeExecutionRecordMessage) => void) | null = null
  private executionRecordPolicy: (() => ExecutionCapturePolicy | undefined) | null = null
  private hostHandler: ((request: HostRequest) => Promise<unknown>) | null = null
  private exitHandler: ((activeRuns: Array<{ runId: string; sessionId: string }>) => void) | null = null
  /** Runs in flight, so a stop can target one conversation instead of "last". */
  private readonly runSessions = new Map<string, string>()
  private readonly sessionRuns = new Map<string, string>()
  private readonly idle: AgentIdleController
  private stopping = false

  constructor(options: AgentRuntimeClientOptions) {
    this.transport = options.transport
    this.entry = options.entry ?? join(__dirname, 'agent-runtime.js')
    this.args = options.args ?? []
    this.idle = new AgentIdleController({
      timeoutMs: options.idleTimeoutMs ?? idleTimeoutFromEnv(),
      canStop: () =>
        this.child !== null &&
        !this.starting &&
        !this.stopping &&
        this.runSessions.size === 0 &&
        this.sessionRuns.size === 0 &&
        this.pending.size === 0,
      stop: () => {
        tracePhase('agent.idleStop', undefined, {})
        void this.stop().catch(() => undefined)
      },
    })
  }

  onEvent(handler: (event: RuntimeEvent) => void): void {
    this.eventHandler = handler
  }

  /** 接收运行时执行记录增量（高频、可丢弃；绝不进渲染轮询队列）。 */
  onExecutionRecord(handler: (message: RuntimeExecutionRecordMessage) => void): void {
    this.executionRecordHandler = handler
  }

  /**
   * 主进程执行记录策略提供者：所有 startRun 入口（对话、委派、定时任务）
   * 无需各自传参，统一由这里注入当前设置与开发/正式模式差异。
   */
  setExecutionRecordPolicyProvider(provider: () => ExecutionCapturePolicy | undefined): void {
    this.executionRecordPolicy = provider
  }

  /** Handle reverse RPC from the runtime (e.g. webSearch via hidden window). */
  onHostRequest(handler: (request: HostRequest) => Promise<unknown>): void {
    this.hostHandler = handler
  }

  /**
   * 运行时进程异常退出（Worker 崩溃 / 被杀）：通知主进程作废依赖该进程的
   * 运行级状态（如运行级记忆写入上限），避免旧 runId 仍被当作有效。
   * 正常运行结束不走这里（由 run.finished 逐轮清理）。
   */
  onExit(handler: (activeRuns: Array<{ runId: string; sessionId: string }>) => void): void {
    this.exitHandler = handler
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
    const child = this.transport.spawn({
      entry: this.entry,
      args: [...this.args],
      serviceName: 'Nioma Agent Runtime',
      bootId: this.bootId,
    })
    this.child = child
    this.port = child.port

    child.port.onMessage((message) => this.handleMessage(message))
    child.port.start?.()

    // 只接受当前子进程的退出事件：stop() 后旧 child 的迟到 exit 不得清掉重启后的新进程。
    child.onExit((code) => {
      tracePhase('agent.exit', undefined, { code: code ?? -1 })
      if (this.child === child) this.handleExit(code)
    })

    try {
      await this.request('handshake', {
        protocolVersion: 1,
        clientId: this.bootId,
      })
    } catch (error) {
      // 握手失败时清掉半启动状态，下一次 startRun 可重新拉起运行时。
      if (this.child === child) {
        this.cleanup()
        child.kill()
      }
      throw error
    }
    this.idle.noteActivity()
  }

  /** 当前 runtime 进程 PID，仅供主进程资源归类和隔离 E2E 钩子读取。 */
  getChildPid(): number | undefined {
    return this.child?.pid
  }

  /**
   * 严格隔离测试入口：只终止本实例自己创建并持有的 utilityProcess，
   * 不按进程名匹配、不影响其他进程。
   */
  killFixtureChildForTest(): number | undefined {
    const child = this.child
    const pid = child?.pid
    if (!child) return undefined
    child.kill()
    return pid
  }

  /** The whole payload type comes from the protocol, so it cannot drift. */
  async startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }> {
    // 第十六轮：异常退出后运行时按需自恢复（R14/R15），避免下一轮永久报 not started。
    if (!this.child) await this.start()
    const policy = input.executionRecord ?? this.executionRecordPolicy?.()
    const payload = policy ? { ...input, executionRecord: policy } : input
    const result = (await this.request('startRun', payload)) as { runId: string }
    this.runSessions.set(result.runId, input.sessionId)
    this.sessionRuns.set(input.sessionId, result.runId)
    this.idle.noteActivity()
    return result
  }

  /** 会话删除：通知运行时释放该会话的持久 shell、进程登记表与后台作业（失败忽略）。 */
  async releaseSession(sessionId: string): Promise<void> {
    if (!this.child) return
    try {
      await this.request('releaseSession', { sessionId })
    } catch {
      // 运行时可能正在退出或重启；资源随进程退出自然释放。
    }
  }

  /** Cancel one run by id (children are cancelled by their own owners). */
  async steerRun(sessionId: string, runId: string, text: string): Promise<void> {
    if (this.sessionRuns.get(sessionId) !== runId) throw new Error('该轮已结束，请重新发送')
    await this.request('steerRun', { sessionId, runId, text })
  }

  async cancelRun(runId: string): Promise<void> {
    // 映射保留到终态事件：启动中的任务也要能找到 runId 才能被取消/再次停止。
    await this.request('cancelRun', { runId })
  }

  /**
   * Cancel whatever this conversation is running right now.
   * Returns the run id so the caller can also stop that run's children.
   */
  async cancelSession(sessionId: string): Promise<string | null> {
    const runId = this.sessionRuns.get(sessionId)
    if (!runId) return null
    await this.cancelRun(runId)
    return runId
  }

  /**
   * 撤销临时目录授权：把 grantId 推给运行时，正在执行的旧工具调用也会立刻失效。
   * 运行时可能已退出或正在重启：失败不抛，授权在主进程侧已标记撤销。
   */
  async revokeGrants(sessionId: string, grantIds: string[]): Promise<void> {
    if (grantIds.length === 0) return
    try {
      await this.request('revokeGrants', { sessionId, grantIds })
    } catch {
      // 运行时不可用：主进程侧的授权已撤销，下一轮不会再带上这些 grant。
    }
  }

  /** Whether this conversation currently owns a run in flight. */
  isSessionRunning(sessionId: string): boolean {
    return this.sessionRuns.has(sessionId)
  }

  /** Cancel every run this process knows about (Esc = stop everything). */
  async cancelAllRuns(): Promise<string[]> {
    const runIds = [...this.runSessions.keys()]
    await Promise.all(runIds.map((runId) => this.cancelRun(runId).catch(() => undefined)))
    return runIds
  }

  private forget(sessionId: string, runId: string): void {
    this.runSessions.delete(runId)
    // Only clear the session pointer when it still points at this run; a newer
    // run for the same session must keep its own mapping.
    if (this.sessionRuns.get(sessionId) === runId) this.sessionRuns.delete(sessionId)
    this.idle.noteActivity()
  }

  async inspectPrompt(input: RuntimePayloadMap['inspectPrompt']): Promise<import('@nioma/protocol').PromptInspection> {
    if (!this.child) return { requests: [] }
    return await this.request('inspectPrompt', input) as import('@nioma/protocol').PromptInspection
  }

  /** 开发模式执行时间线：只在 runtime 进程内存中保留，重启即消失。 */
  async getExecutionTimeline(
    input: RuntimePayloadMap['getExecutionTimeline'],
  ): Promise<import('@nioma/protocol').ExecutionTimeline | null> {
    if (!this.child) return null
    return await this.request('getExecutionTimeline', input) as import('@nioma/protocol').ExecutionTimeline | null
  }

  async getTimelineEvent(
    input: RuntimePayloadMap['getTimelineEvent'],
  ): Promise<import('@nioma/protocol').TimelineEventDetail | null> {
    if (!this.child) return null
    return await this.request('getTimelineEvent', input) as import('@nioma/protocol').TimelineEventDetail | null
  }

  async getTimelineRequest(
    input: RuntimePayloadMap['getTimelineRequest'],
  ): Promise<import('@nioma/protocol').TimelineRequestDetail | null> {
    if (!this.child) return null
    return await this.request('getTimelineRequest', input) as import('@nioma/protocol').TimelineRequestDetail | null
  }

  async getTimelineDiff(
    input: RuntimePayloadMap['getTimelineDiff'],
  ): Promise<import('@nioma/protocol').TimelineRequestDiff> {
    if (!this.child) throw new Error('Agent 运行时尚未启动')
    return await this.request('getTimelineDiff', input) as import('@nioma/protocol').TimelineRequestDiff
  }

  /** 设置变化后立刻同步到运行中任务；运行时未启动时忽略。 */
  async setExecutionPolicy(policy: ExecutionCapturePolicy): Promise<void> {
    if (!this.child) return
    await this.request('setExecutionPolicy', { policy })
  }

  /** Live context occupancy of one session (no model call). */
  async getContext(input: {
    sessionId: string
    channel: AgentChannel
    cwd?: string
  }): Promise<{ context?: ContextUsage }> {
    if (!this.child) await this.start()
    return (await this.request('getContext', input)) as { context?: ContextUsage }
  }

  /**
   * Start a manual compaction. Resolves once the runtime accepted it; the
   * summary itself arrives later as a `context.compacted` event because it is
   * an LLM call of unbounded length.
   */
  async compactContext(input: {
    sessionId: string
    channel: AgentChannel
    cwd?: string
  }): Promise<{ accepted: boolean }> {
    if (!this.child) await this.start()
    return (await this.request('compactContext', input)) as { accepted: boolean }
  }

  /** 运行时进程内的资源计数；诊断用，不含命令或输出内容。 */
  async listJobs(sessionIds: string[]): Promise<import('@nioma/protocol').ProjectJob[]> {
    if (!this.child || !sessionIds.length) return []
    return await this.request('listJobs', { sessionIds }) as import('@nioma/protocol').ProjectJob[]
  }

  async cancelJob(sessionId: string, id: string): Promise<void> {
    await this.request('cancelJob', { sessionId, id })
  }

  async getResources(): Promise<import('@nioma/protocol').RuntimeResourceSnapshot> {
    return (await this.request('getResources', {} as never)) as import('@nioma/protocol').RuntimeResourceSnapshot
  }

  async getState(): Promise<{ status: string; pid: number }> {
    if (!this.child) await this.start()
    return (await this.request('getState', {})) as { status: string; pid: number }
  }

  /**
   * Copy one session's transcript up to a leaf into another session directory.
   * Longer timeout than the control requests: the runtime rewrites the whole
   * retained path into a fresh file, which grows with the conversation.
   */
  async forkSession(input: {
    sessionId: string
    targetSessionId: string
    leafId?: string
    beforeIndex?: number
    cwd?: string
  }): Promise<{ file?: string }> {
    if (!this.child) await this.start()
    return (await this.request('forkSession', input, 30_000)) as {
      file?: string
      transcript?: 'encrypted'
    }
  }

  async stop(): Promise<void> {
    this.stopping = true
    this.idle.cancel()
    try {
      await this.request('shutdown', {})
    } catch {
      // Runtime may already be gone.
    }
    this.child?.kill()
    this.cleanup()
    this.stopping = false
  }

  private request<M extends RuntimeMethod>(
    method: M,
    payload: RuntimePayloadMap[M],
    timeoutMs: number = REQUEST_TIMEOUT_MS,
  ): Promise<unknown> {
    const port = this.port
    if (!port) return Promise.reject(new Error('Agent Runtime is not started'))

    const id = randomUUID()
    const request = createRuntimeRequest(id, method, payload)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Runtime request timed out: ${method}`))
      }, timeoutMs)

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

    if (isRuntimeExecutionRecordMessage(value)) {
      this.executionRecordHandler?.(value)
      return
    }

    if (isRuntimeEvent(value)) {
      if (value.type === 'run.finished') this.forget(value.sessionId, value.runId)
      this.idle.noteActivity()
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

  private handleExit(code: number | null): void {
    if (code !== 0) {
      console.error(`[AgentRuntime] exited with code ${code}`)
    }
    // 进程异常退出时，仍在途的 run 不会再有 run.finished：把活跃 run 列表交给
    // 主进程合成失败终态并清理会话/调度/Worker/子 Agent 状态。
    const activeRuns = [...this.runSessions.entries()].map(([runId, sessionId]) => ({
      runId,
      sessionId,
    }))
    this.cleanup()
    this.exitHandler?.(activeRuns)
  }

  private cleanup(): void {
    this.idle.cancel()
    this.child = null
    try { this.port?.close?.() } catch { /* ignore */ }
    this.port = null
    this.runSessions.clear()
    this.sessionRuns.clear()

    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Agent Runtime stopped'))
      this.pending.delete(id)
    }
  }
}
