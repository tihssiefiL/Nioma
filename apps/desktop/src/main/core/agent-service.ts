/**
 * H2-2b：Headless Agent 运行时服务（第一版：无工具 Chat 链路）。
 *
 * - 通过注入的 AgentRuntimeLike（生产为 Node transport 驱动的 AgentRuntimeClient）启动/停止运行；
 * - HostRequest 走 Headless 能力白名单（memory/todo/task），其余拒绝；
 * - 事件写入 CoreEventBus，并在 run.finished 时把一轮持久化到 SessionLog；
 * - 第一版固定 mode='chat' + tools='off'，不开放工具审批/页面/系统操作。
 */
import type {
  AgentChannel,
  HostRequest,
  RuntimeEvent,
  RuntimePayloadMap,
} from '@nioma/protocol'
import type { SessionLog } from '../services/session-log'
import { assertWorkspaceActive } from '../services/workspace-authorization'
import { workspaceGrants } from '../services/project-workspace'
import type { ProjectSessionStore } from '../services/project-session-store'
import type { ProjectTodoStore } from '../services/project-todo-store'
import type { SessionTaskStore } from '../services/session-task-store'
import type { CoreEventBus } from './event-bus'
import type { InteractionBroker } from '../services/interaction-broker'

export interface AgentRuntimeLike {
  startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }>
  cancelSession(sessionId: string): Promise<string | null>
  onEvent(handler: (event: RuntimeEvent) => void): void
  onHostRequest(handler: (request: HostRequest) => Promise<unknown>): void
  onExit(handler: (activeRuns: Array<{ runId: string; sessionId: string }>) => void): void
  stop(): Promise<void>
  getChildPid?(): number | undefined
  getContext?(input: { sessionId: string; channel: AgentChannel; cwd?: string }): Promise<{ context?: unknown }>
  compactContext?(input: { sessionId: string; channel: AgentChannel; cwd?: string }): Promise<{ accepted: boolean }>
}

export interface HeadlessAgentSendInput {
  sessionId: string
  input: string
  channel: AgentChannel
  /** 'off'（默认）= 无工具 Chat；'auto' = 启用项目工具（受项目 grants 与审批约束）。 */
  tools?: 'off' | 'auto'
}

interface ActiveRun {
  sessionId: string
  runId: string
  startedAt: number
  modelId: string
  ended: boolean
}

export interface HeadlessAgentRunSummary {
  sessionId: string
  runId: string
  startedAt: number
  modelId: string
}

export interface HeadlessAgentServiceOptions {
  store: ProjectSessionStore
  sessionLog: SessionLog
  events: CoreEventBus
  runtime: AgentRuntimeLike
  hostHandler: (request: HostRequest) => unknown
  interactions?: InteractionBroker
  todoStore?: ProjectTodoStore
  taskStore?: SessionTaskStore
}

export class HeadlessAgentService {
  private readonly runBySession = new Map<string, ActiveRun>()
  private readonly runById = new Map<string, ActiveRun>()
  /** 并发 send 的单飞占位：startRun 等待期间也阻止同会话重复启动。 */
  private readonly startingSessions = new Set<string>()
  private disposed = false

  constructor(private readonly options: HeadlessAgentServiceOptions) {
    options.runtime.onEvent((event) => this.handleEvent(event))
    options.runtime.onHostRequest(async (request) => {
      try {
        return await options.hostHandler(request)
      } catch (error) {
        throw error instanceof Error ? error : new Error(String(error))
      }
    })
    options.runtime.onExit((activeRuns) => this.handleExit(activeRuns))
  }

  listInteractions(): unknown[] {
    return this.options.interactions?.listPending() ?? []
  }

  activateInteraction(interactionId: string): unknown {
    if (!this.options.interactions) throw new Error('Headless 交互协议未启用')
    return this.options.interactions.activate(interactionId)
  }

  respondInteraction(interactionId: string, payload: unknown, source: 'user' | 'controller' = 'user'): boolean {
    if (!this.options.interactions) throw new Error('Headless 交互协议未启用')
    return this.options.interactions.respond(interactionId, payload, source)
  }

  runtimePid(): number | undefined {
    return this.options.runtime.getChildPid?.()
  }

  activeRuns(): HeadlessAgentRunSummary[] {
    return [...this.runBySession.values()].map((run) => ({
      sessionId: run.sessionId,
      runId: run.runId,
      startedAt: run.startedAt,
      modelId: run.modelId,
    }))
  }

  async send(input: HeadlessAgentSendInput): Promise<{ runId: string }> {
    if (this.disposed) throw new Error('Agent 运行时已关闭')
    if (!this.options.store.getSession(input.sessionId)) throw new Error('会话不存在')
    if (this.runBySession.has(input.sessionId) || this.startingSessions.has(input.sessionId)) {
      throw new Error('该会话已有运行中的任务')
    }
    if (!input.input.trim()) throw new Error('消息不能为空')

    const session = this.options.store.getSession(input.sessionId)
    if (!session) throw new Error('会话不存在')
    const enableTools = input.tools === 'auto'
    let grants: RuntimePayloadMap['startRun']['grants'] = []
    let runPayload: RuntimePayloadMap['startRun']
    if (enableTools) {
      if (session.mode !== 'agent') throw new Error('Chat 会话不能启用工具')
      const project = this.options.store.getProject(session.projectId)
      if (!project) throw new Error('会话绑定的项目已不存在，请重新导入项目或新建会话')
      assertWorkspaceActive(project, '运行项目会话')
      const workspace = workspaceGrants(project)
      if (workspace.length === 0) {
        throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝启动项目会话')
      }
      grants = workspace.map((grant) => ({
        root: grant.root,
        mode: grant.mode,
        source: 'project' as const,
      }))
      runPayload = {
        interactive: true,
        sessionId: input.sessionId,
        input: input.input,
        channel: input.channel,
        grants,
        mode: 'agent',
        scope: 'project',
        tools: 'auto',
        mcp: { mode: 'off', servers: [] },
        planApproval: true,
        context: {
          todos: this.options.todoStore?.list(project.id) ?? [],
          tasks: this.options.taskStore?.list(input.sessionId) ?? [],
        },
      }
    } else {
      runPayload = {
        interactive: false,
        sessionId: input.sessionId,
        input: input.input,
        channel: input.channel,
        grants: [],
        mode: 'chat',
        tools: 'off',
        mcp: { mode: 'off', servers: [] },
      }
    }
    this.startingSessions.add(input.sessionId)
    let result: { runId: string }
    try {
      result = await this.options.runtime.startRun(runPayload)
    } finally {
      this.startingSessions.delete(input.sessionId)
    }

    const run: ActiveRun = {
      sessionId: input.sessionId,
      runId: result.runId,
      startedAt: Date.now(),
      modelId: input.channel.modelId,
      ended: false,
    }
    this.runBySession.set(input.sessionId, run)
    this.runById.set(result.runId, run)
    try {
      this.options.sessionLog.appendTurnStart(
        input.sessionId,
        result.runId,
        input.input,
        [],
        [],
        { modelId: input.channel.modelId },
      )
    } catch (error) {
      this.runById.delete(result.runId)
      this.runBySession.delete(input.sessionId)
      await this.options.runtime.cancelSession(input.sessionId).catch(() => null)
      throw error
    }
    this.options.events.emit('agent.started', { sessionId: input.sessionId, runId: result.runId })
    return { runId: result.runId }
  }

  async context(sessionId: string, channel: AgentChannel): Promise<{ context?: unknown }> {
    if (!this.options.runtime.getContext) throw new Error('当前运行时未实现上下文查询')
    return this.options.runtime.getContext({ sessionId, channel })
  }

  async compact(sessionId: string, channel: AgentChannel): Promise<{ accepted: boolean }> {
    if (!this.options.runtime.compactContext) throw new Error('当前运行时未实现上下文压缩')
    return this.options.runtime.compactContext({ sessionId, channel })
  }

  async stop(sessionId: string): Promise<{ stopped: boolean; runId?: string }> {
    const run = this.runBySession.get(sessionId)
    if (!run) return { stopped: false }
    this.options.interactions?.cancelRun(run.runId)
    const cancelled = await this.options.runtime.cancelSession(sessionId)
    const runId = cancelled ?? run.runId
    return { stopped: true, runId }
  }

  private handleEvent(event: RuntimeEvent): void {
    if (!event || (event as { type?: string }).type === 'runtime.ready') return
    this.options.events.emit('agent.event', event)
    if (event.type !== 'run.finished') return
    this.options.interactions?.cancelRun(event.runId)
    const run = this.runById.get(event.runId) ?? {
      sessionId: event.sessionId,
      runId: event.runId,
      startedAt: event.startedAt ?? Date.now(),
      modelId: '',
      ended: false,
    }
    this.finish(run, event)
  }

  private finish(run: ActiveRun, event?: Extract<RuntimeEvent, { type: 'run.finished' }>): void {
    if (run.ended) return
    run.ended = true
    this.runById.delete(run.runId)
    if (this.runBySession.get(run.sessionId)?.runId === run.runId) {
      this.runBySession.delete(run.sessionId)
    }
    if (run.sessionId) {
      try {
        if (!event) {
          this.options.sessionLog.appendTurnEnd(run.sessionId, {
            id: run.runId,
            text: '',
            status: 'failed',
            changes: [],
            startedAt: run.startedAt,
            durationMs: Math.max(0, Date.now() - run.startedAt),
          })
          this.options.events.emit('agent.exit', { sessionId: run.sessionId, runId: run.runId })
          return
        }
        const status = event.status === 'done' || event.status === 'stopped' ? event.status : 'failed'
        this.options.sessionLog.appendTurnEnd(run.sessionId, {
          id: event.runId,
          text: event.text ?? '',
          status,
          changes: event.changes ?? [],
          ...(event.steps ? { steps: event.steps } : {}),
          ...(event.deliverables ? { deliverables: event.deliverables } : {}),
          ...(event.usage ? { usage: event.usage } : {}),
          ...(event.thinking ? { thinking: event.thinking } : {}),
          ...(event.thinkingRedacted !== undefined ? { thinkingRedacted: event.thinkingRedacted } : {}),
          ...(event.piLeafId ? { piLeafId: event.piLeafId } : {}),
          ...(event.piLeafIdBefore ? { piLeafIdBefore: event.piLeafIdBefore } : {}),
          ...(event.outcome ? { outcome: event.outcome } : {}),
          ...(event.delegation ? { delegation: event.delegation } : {}),
          ...(event.error ? { error: event.error } : {}),
          startedAt: event.startedAt ?? run.startedAt,
          durationMs: event.durationMs ?? Math.max(0, Date.now() - run.startedAt),
        })
        this.options.events.emit('agent.finished', {
          sessionId: event.sessionId,
          runId: event.runId,
          status,
          text: event.text ?? '',
        })
      } catch {
        // 持久化失败不影响运行时退出清理；事件仍会通知给订阅方。
        this.options.events.emit('agent.finished', {
          sessionId: run.sessionId,
          runId: run.runId,
          status: event?.status === 'done' ? 'done' : 'failed',
          text: event?.text ?? '',
        })
      }
    } else if (!event) {
      this.options.events.emit('agent.finished', {
        sessionId: run.sessionId,
        runId: run.runId,
        status: 'failed',
        text: '',
      })
    }
  }

  private handleExit(activeRuns: Array<{ runId: string; sessionId: string }>): void {
    const seen = new Set<string>()
    for (const active of activeRuns) {
      this.options.interactions?.cancelRun(active.runId)
      const run = this.runById.get(active.runId) ?? {
        sessionId: active.sessionId,
        runId: active.runId,
        startedAt: Date.now(),
        modelId: '',
        ended: false,
      }
      seen.add(run.runId)
      this.finish(run)
    }
    for (const run of [...this.runById.values()]) {
      if (!seen.has(run.runId)) this.finish(run)
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    try {
      await this.options.runtime.stop()
    } catch {
      // 运行时可能已经退出。
    }
    for (const run of [...this.runById.values()]) this.finish(run)
    this.options.interactions?.cancelAll()
  }
}
