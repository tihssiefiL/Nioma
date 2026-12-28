import {
  WORKER_MESSAGE_LIMIT,
  describeError,
  isTerminalWorkerStatus,
  resolveTaskResult,
  isWorkerClientKind,
  validateWorkerTaskInput,
  type ChangedFile,
  type RuntimeEvent,
  type RuntimePayloadMap,
  type TaskResult,
  type ToolStep,
  type WorkerAccessEntry,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
  type WorkerConfigSnapshot,
  type WorkerMessage,
  type WorkerTask,
  type WorkerTaskInput,
  type WorkerTaskResult,
  type WorkerVerificationCheck,
} from '@nioma/protocol'
import type { ChannelService } from '../channel-service'
import type { McpStore } from '../mcp-store'
import type { MemoryStore } from '../memory-store'
import type { ProjectSessionStore } from '../project-session-store'
import type { ProjectTodoStore } from '../project-todo-store'
import type { SessionLog } from '../session-log'
import type { SessionTaskStore } from '../session-task-store'
import type { SkillStore } from '../skill-store'
import type { PluginManager } from '../plugins/plugin-manager'
import { isWorkspacePending, workspaceRootOf } from '../workspace-authorization'
import { WorkerAuth } from './worker-auth'
import type { WorkerConfigStore } from './worker-config-store'
import { pickNextQueued } from './worker-queue'
import { startWorkerTaskRun } from './worker-runner'
import type { WorkerTaskStore } from './worker-task-store'

export interface WorkerRuntime {
  startRun(input: RuntimePayloadMap['startRun']): Promise<{ runId: string }>
  cancelRun(runId: string): Promise<void>
}

export interface WorkerInteractions {
  isAutoMode(sessionId: string): boolean
  setAutoMode(sessionId: string, enabled: boolean): boolean
}

export interface WorkerServiceDeps {
  configStore: WorkerConfigStore
  tasks: WorkerTaskStore
  auth: WorkerAuth
  store: ProjectSessionStore
  channelService: ChannelService
  sessionLog: SessionLog
  memoryStore: MemoryStore
  skillStore: SkillStore
  /** 插件系统：透传给 worker-runner 解析生效插件能力。 */
  plugins?: PluginManager
  mcpStore?: McpStore
  todoStore?: ProjectTodoStore
  taskStore?: SessionTaskStore
  runtime: WorkerRuntime
  interactions: WorkerInteractions
  /** 由 index.ts 提供的 HTTP 服务实时状态（监听中 / 地址 / 启动失败原因）。 */
  serverStatus?: () => { running: boolean; address?: string; error?: string; accessLog?: WorkerAccessEntry[] }
  now?: () => number
  onChanged?: () => void
}

const MAX_SUMMARY_CHARS = 8000
const MAX_DIFF_CHARS = 6000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 从命令类步骤中提取验证结果（test / typecheck / build / lint）。 */
export function extractVerification(steps: readonly ToolStep[] | undefined): WorkerVerificationCheck[] {
  if (!steps?.length) return []
  const found = new Map<string, WorkerVerificationCheck>()
  for (const step of steps) {
    if (step.name !== 'bash' && step.name !== 'shell_run' && step.name !== 'bash_background') continue
    const input = step.input as { command?: unknown } | null
    const command = typeof input?.command === 'string' ? input.command : ''
    if (!command) continue
    const kinds: Array<[string, RegExp]> = [
      ['typecheck', /\b(tsc|typecheck|type-check)\b/i],
      ['test', /\b(test|vitest|jest|pytest)\b/i],
      ['build', /\b(build|electron-vite build|vite build)\b/i],
      ['lint', /\b(lint|eslint)\b/i],
    ]
    for (const [name, pattern] of kinds) {
      if (!pattern.test(command)) continue
      const status: WorkerVerificationCheck['status'] =
        step.status === 'ok' ? 'passed' : step.status === 'error' ? 'failed' : 'unknown'
      // 同一类命令跑多次时以最后一次为准。
      found.set(name, { name, status, detail: command.replace(/\s+/g, ' ').slice(0, 200) })
    }
  }
  return [...found.values()]
}

export function buildWorkerResult(
  event: Extract<RuntimeEvent, { type: 'run.finished' }>,
  task: WorkerTask,
  finishedAt: number,
  delivery?: TaskResult,
): WorkerTaskResult {
  const summary = (event.text ?? '').trim().slice(0, MAX_SUMMARY_CHARS)
  const changedFiles = (event.changes ?? [])
    .filter((change) => !change.reverted)
    .map((change) => change.path)
  const durationMs =
    typeof event.durationMs === 'number'
      ? event.durationMs
      : task.startedAt !== undefined
        ? Math.max(0, finishedAt - task.startedAt)
        : 0
  return {
    summary,
    changedFiles,
    verification: extractVerification(event.steps),
    durationSeconds: Math.round(durationMs / 1000),
    ...(delivery ? { delivery } : {}),
    ...(event.outcome ? { outcome: event.outcome } : {}),
    ...(event.usage
      ? {
          usage: {
            inputTokens: event.usage.input,
            outputTokens: event.usage.output,
          },
        }
      : {}),
  }
}

export class WorkerService {
  private readonly now: () => number
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly autoModeSessions = new Set<string>()
  private pumping = false

  constructor(private readonly deps: WorkerServiceDeps) {
    this.now = deps.now ?? Date.now
  }

  /* ---------------------------- 配置与客户端 ---------------------------- */

  getConfig(): WorkerConfig {
    return this.deps.configStore.getConfig()
  }

  saveConfig(input: unknown): WorkerConfigSnapshot {
    this.deps.configStore.saveConfig(input)
    this.emitChanged()
    return this.snapshot()
  }

  snapshot(): WorkerConfigSnapshot {
    const config = this.getConfig()
    const tasks = this.deps.tasks.list()
    const running = tasks.filter((task) => task.status === 'running' || task.status === 'waiting_approval').length
    const queued = tasks.filter((task) => task.status === 'queued').length
    const status = this.deps.serverStatus?.()
    return {
      config,
      running: status?.running === true,
      address: status?.address ?? `http://127.0.0.1:${config.port}/mcp`,
      ...(status?.error ? { error: status.error } : {}),
      clients: this.deps.configStore.listClients(),
      accessLog: status?.accessLog ?? [],
      queue: { running, queued, maxConcurrent: config.maxConcurrentTasks },
    }
  }

  createClient(kindInput: unknown, nameInput?: unknown): { client: WorkerClient; token: string } {
    const kind: WorkerClientKind = isWorkerClientKind(kindInput) ? kindInput : 'generic'
    const name = typeof nameInput === 'string' ? nameInput : undefined
    const client = this.deps.configStore.addClient(kind, name, this.now())
    const token = this.deps.auth.setToken(client.id)
    this.emitChanged()
    return { client, token }
  }

  revokeClient(clientId: string): boolean {
    const revoked = this.deps.configStore.revokeClient(clientId)
    this.deps.auth.revokeToken(clientId)
    if (revoked) this.emitChanged()
    return revoked
  }

  regenerateToken(clientId: string): { client: WorkerClient; token: string } | undefined {
    const client = this.deps.configStore.getClient(clientId)
    if (!client) return undefined
    const token = this.deps.auth.setToken(clientId)
    this.emitChanged()
    return { client, token }
  }

  /** MCP 请求鉴权：返回 token 对应的客户端，并刷新 lastUsedAt。 */
  verifyToken(token: string): WorkerClient | undefined {
    const clients = this.deps.configStore.listClients()
    const matchedId = this.deps.auth.verify(token, clients.map((client) => client.id))
    if (!matchedId) return undefined
    this.deps.configStore.touchClient(matchedId, this.now())
    return this.deps.configStore.getClient(matchedId)
  }

  /* ------------------------------- 任务 API ------------------------------ */

  /** list_projects：只暴露已授权且仍存在的项目。 */
  listAllowedProjects(): Array<{ id: string; name: string; root: string }> {
    const config = this.getConfig()
    return this.deps.store
      .listProjects()
      .filter(
        (project) => config.allowedProjectIds.includes(project.id) && !isWorkspacePending(project),
      )
      .map((project) => ({ id: project.id, name: project.name, root: workspaceRootOf(project) }))
  }

  /** 电脑上的所有项目（含之后新增的）：供已配对手机共享项目与对话，不受外部接管授权限制。 */
  listProjects(): Array<{ id: string; name: string; root: string }> {
    return this.deps.store
      .listProjects()
      .map((project) => ({ id: project.id, name: project.name, root: workspaceRootOf(project) }))
  }

  listTasks(filter: { status?: string; projectId?: string; limit?: number } = {}): WorkerTask[] {
    let tasks = this.deps.tasks.list()
    if (filter.status) tasks = tasks.filter((task) => task.status === filter.status)
    if (filter.projectId) tasks = tasks.filter((task) => task.projectId === filter.projectId)
    const limit = typeof filter.limit === 'number' && filter.limit > 0 ? Math.min(filter.limit, 100) : 50
    return tasks.slice(0, limit)
  }

  getTask(taskId: string): WorkerTask {
    const task = this.deps.tasks.get(taskId)
    if (!task) throw new Error(describeError('WORKER_TASK_NOT_FOUND', taskId))
    return task
  }

  /** 按运行 id 找任务：远程审批项只带 runId，不暴露 taskId。 */
  findTaskByRunId(runId: string): WorkerTask | undefined {
    return this.deps.tasks.findByRunId(runId)
  }

  /** MCP create_task：必须先启用服务且项目已授权。 */
  createTask(input: unknown): WorkerTask {
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    const error = validateWorkerTaskInput(input)
    if (error) throw new Error(describeError('WORKER_INVALID_INPUT', error))
    const raw = input as WorkerTaskInput
    this.assertProjectAllowed(raw.projectId, config)
    const task = this.deps.tasks.create(raw, this.now())
    this.emitChanged()
    void this.pump()
    return task
  }

  /** 追加要求 / 返工：活跃任务排到下一轮尝试，已结束任务立即开启新尝试。 */
  sendMessage(taskId: string, contentInput: unknown): WorkerTask {
    const content = typeof contentInput === 'string' ? contentInput.trim() : ''
    if (!content) throw new Error(describeError('WORKER_INVALID_INPUT', '消息内容不能为空'))
    if (content.length > WORKER_MESSAGE_LIMIT) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `消息不能超过 ${WORKER_MESSAGE_LIMIT} 字`))
    }
    const task = this.getTask(taskId)
    const active = !isTerminalWorkerStatus(task.status)
    const message: WorkerMessage = {
      id: `wm-${this.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: this.now(),
      content,
      attempt: task.attempt + 1,
    }
    if (active) {
      const updated = this.deps.tasks.appendMessage(taskId, message)
      if (!updated) throw new Error(describeError('WORKER_TASK_NOT_FOUND', taskId))
      this.emitChanged()
      return updated
    }
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    this.assertProjectAllowed(task.projectId, config)
    const updated = this.deps.tasks.update(taskId, {
      messages: [...task.messages, message],
      attempt: task.attempt + 1,
      status: 'queued',
      runId: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
      result: undefined,
      awaitingApproval: undefined,
    })
    this.emitChanged()
    void this.pump()
    return updated ?? task
  }

  cancelTask(taskId: string): WorkerTask {
    const task = this.getTask(taskId)
    if (isTerminalWorkerStatus(task.status)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', '任务已经结束，无法取消'))
    }
    this.clearTimer(taskId)
    this.cleanupAutoMode(task.sessionId)
    const updated = this.deps.tasks.update(taskId, {
      status: 'cancelled',
      finishedAt: this.now(),
      error: '任务已被外部控制端取消',
      awaitingApproval: undefined,
    })
    if (task.runId) {
      void this.deps.runtime.cancelRun(task.runId).catch(() => undefined)
    }
    this.emitChanged()
    void this.pump()
    return updated ?? task
  }

  retryTask(taskId: string): WorkerTask {
    const task = this.getTask(taskId)
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    this.assertProjectAllowed(task.projectId, config)
    if (!isTerminalWorkerStatus(task.status)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', '任务仍在进行中，无需重试'))
    }
    const updated = this.deps.tasks.update(taskId, {
      status: 'queued',
      attempt: task.attempt + 1,
      runId: undefined,
      startedAt: undefined,
      finishedAt: undefined,
      error: undefined,
      result: undefined,
      awaitingApproval: undefined,
    })
    this.emitChanged()
    void this.pump()
    return updated ?? task
  }

  getResult(taskId: string): WorkerTaskResult {
    const task = this.getTask(taskId)
    if (!task.result) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `任务尚未完成（当前状态：${task.status}）`))
    }
    return task.result
  }

  getChanges(taskId: string): {
    taskId: string
    sessionId?: string
    files: Array<Pick<ChangedFile, 'path' | 'added' | 'removed' | 'isNew' | 'diff' | 'diffTruncated'>>
  } {
    const task = this.getTask(taskId)
    if (!task.sessionId) return { taskId, files: [] }
    const turns = this.deps.sessionLog.readTurns(task.sessionId)
    const turn = task.runId
      ? turns.find((item) => item.id === task.runId) ?? turns[turns.length - 1]
      : turns[turns.length - 1]
    const files = (turn?.changes ?? [])
      .filter((change) => !change.reverted)
      .map((change) => ({
        path: change.path,
        added: change.added,
        removed: change.removed,
        ...(change.isNew ? { isNew: true } : {}),
        ...(change.diff ? { diff: change.diff.slice(0, MAX_DIFF_CHARS) } : {}),
        ...(change.diffTruncated ? { diffTruncated: true } : {}),
      }))
    return { taskId, ...(task.sessionId ? { sessionId: task.sessionId } : {}), files }
  }

  /* ----------------------------- 运行时事件 ------------------------------ */

  /** 处理交互事件：任务停在等待审批时把状态透出给控制端。 */
  handleRunEvent(event: RuntimeEvent): void {
    if (event.type === 'interaction.requested') {
      const task = this.deps.tasks.findByRunId(event.runId)
      if (!task || isTerminalWorkerStatus(task.status)) return
      const interaction = event.interaction
      const tool =
        interaction.kind === 'approval'
          ? interaction.approval.toolName
          : interaction.kind === 'plan'
            ? 'propose_plan'
            : 'ask_user'
      const ruleTitle =
        interaction.kind === 'approval'
          ? interaction.approval.rule.title
          : interaction.kind === 'plan'
            ? interaction.plan.goal
            : undefined
      this.deps.tasks.update(task.id, {
        status: 'waiting_approval',
        awaitingApproval: {
          tool,
          ...(ruleTitle ? { ruleTitle: ruleTitle.slice(0, 120) } : {}),
          at: this.now(),
        },
      })
      this.emitChanged()
      return
    }
    if (event.type === 'interaction.resolved') {
      const task = this.deps.tasks.findByRunId(event.runId)
      if (!task || task.status !== 'waiting_approval') return
      this.deps.tasks.update(task.id, { status: 'running', awaitingApproval: undefined })
      this.emitChanged()
    }
  }

  /** run.finished：结算任务结果。返回是否结算了一个外部任务。 */
  settleRun(event: Extract<RuntimeEvent, { type: 'run.finished' }>): boolean {
    const task = this.deps.tasks.findByRunId(event.runId)
    if (!task) return false
    this.clearTimer(task.id)
    this.cleanupAutoMode(task.sessionId)
    // 已经由取消 / 超时先落终态的任务不再被运行结束事件改写。
    if (task.status === 'cancelled' || task.status === 'timeout' || task.status === 'interrupted') {
      this.emitChanged()
      return true
    }
    // 每个 runId 只结算一次：重复 run.finished 不能改写已完成/已失败任务。
    if (task.status === 'completed' || task.status === 'failed') return true
    const finishedAt = this.now()
    const lifecycle =
      event.status === 'done' ? 'done' : event.status === 'stopped' ? 'stopped' : 'failed'
    const delivery = resolveTaskResult({
      status: lifecycle,
      ...(event.outcome ? { outcome: event.outcome } : {}),
      text: event.text ?? '',
      ...(event.changes ? { changes: event.changes } : {}),
      ...(event.deliverables ? { deliverables: event.deliverables } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.status === 'failed'
        ? {
            failureReason:
              event.error?.message ?? (event.text?.trim() || undefined),
          }
        : {}),
    })
    if (lifecycle === 'done' && delivery.succeeded) {
      const result = buildWorkerResult(event, task, finishedAt, delivery)
      const nextAttempt = task.attempt + 1
      const hasPendingRework = task.messages.some((message) => message.attempt >= nextAttempt)
      if (hasPendingRework) {
        this.deps.tasks.update(task.id, {
          status: 'queued',
          attempt: nextAttempt,
          runId: undefined,
          startedAt: undefined,
          finishedAt: undefined,
          error: undefined,
          awaitingApproval: undefined,
          result,
        })
      } else {
        this.deps.tasks.update(task.id, {
          status: 'completed',
          finishedAt,
          error: undefined,
          awaitingApproval: undefined,
          result,
        })
      }
    } else {
      const note =
        lifecycle === 'stopped'
          ? '运行已被停止'
          : lifecycle === 'done'
            ? delivery.reason
            : (event.text ?? '').trim().slice(0, 500) || '运行失败'
      this.deps.tasks.update(task.id, {
        status: lifecycle === 'stopped' ? 'cancelled' : 'failed',
        finishedAt,
        error: note,
        awaitingApproval: undefined,
      })
    }
    this.emitChanged()
    void this.pump()
    return true
  }

  /* ------------------------------ 调度执行 ------------------------------- */

  /** 按队列规则启动排队的任务；串行启动避免同一毫秒内绕过并发限制。 */
  async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      for (;;) {
        const config = this.getConfig()
        if (!config.enabled) break
        const tasks = this.deps.tasks.list()
        const active = tasks.filter(
          (task) => task.status === 'running' || task.status === 'waiting_approval',
        )
        const queued = tasks.filter((task) => task.status === 'queued')
        const next = pickNextQueued(queued, active, config.maxConcurrentTasks)
        if (!next) break
        await this.startTask(next, config)
      }
    } finally {
      this.pumping = false
    }
  }

  private async startTask(task: WorkerTask, config: WorkerConfig): Promise<void> {
    const startedAt = this.now()
    this.deps.tasks.update(task.id, {
      status: 'running',
      startedAt,
      finishedAt: undefined,
      error: undefined,
      awaitingApproval: undefined,
      result: undefined,
    })
    this.emitChanged()
    const fullAuto = config.approvalPolicy === 'full_auto'
    try {
      const started = await startWorkerTaskRun(
        {
          store: this.deps.store,
          channelService: this.deps.channelService,
          sessionLog: this.deps.sessionLog,
          memoryStore: this.deps.memoryStore,
          skillStore: this.deps.skillStore,
          ...(this.deps.plugins ? { plugins: this.deps.plugins } : {}),
          ...(this.deps.mcpStore ? { mcpStore: this.deps.mcpStore } : {}),
          ...(this.deps.todoStore ? { todoStore: this.deps.todoStore } : {}),
          ...(this.deps.taskStore ? { taskStore: this.deps.taskStore } : {}),
          runtime: this.deps.runtime,
          config: () => this.getConfig(),
        },
        { ...task, status: 'running', startedAt },
        {
          autoApprove: fullAuto,
          beforeStart: (sessionId) => {
            if (!fullAuto) return
            this.deps.interactions.setAutoMode(sessionId, true)
            this.autoModeSessions.add(sessionId)
          },
        },
      )
      this.deps.tasks.update(task.id, {
        sessionId: started.sessionId,
        runId: started.runId,
        startedAt,
      })
      const timeoutSeconds = task.input.timeoutSeconds ?? config.timeoutSeconds
      const timer = setTimeout(() => this.timeoutTask(task.id), timeoutSeconds * 1000)
      timer.unref?.()
      this.timers.set(task.id, timer)
      this.emitChanged()
    } catch (error) {
      this.deps.tasks.update(task.id, {
        status: 'failed',
        finishedAt: this.now(),
        error: errorMessage(error),
      })
      this.emitChanged()
    }
  }

  private timeoutTask(taskId: string): void {
    this.timers.delete(taskId)
    const task = this.deps.tasks.get(taskId)
    if (!task || isTerminalWorkerStatus(task.status)) return
    const config = this.getConfig()
    const timeoutSeconds = task.input.timeoutSeconds ?? config.timeoutSeconds
    this.cleanupAutoMode(task.sessionId)
    this.deps.tasks.update(taskId, {
      status: 'timeout',
      finishedAt: this.now(),
      error: `任务超过 ${timeoutSeconds} 秒未完成，已自动终止`,
      awaitingApproval: undefined,
      result: undefined,
    })
    if (task.runId) {
      void this.deps.runtime.cancelRun(task.runId).catch(() => undefined)
    }
    this.emitChanged()
    void this.pump()
  }

  private clearTimer(taskId: string): void {
    const timer = this.timers.get(taskId)
    if (!timer) return
    clearTimeout(timer)
    this.timers.delete(taskId)
  }

  private cleanupAutoMode(sessionId: string | undefined): void {
    if (!sessionId) return
    if (!this.autoModeSessions.delete(sessionId)) return
    this.deps.interactions.setAutoMode(sessionId, false)
  }

  private assertProjectAllowed(projectId: string, config: WorkerConfig): void {
    if (!config.allowedProjectIds.includes(projectId)) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', projectId))
    }
    const project = this.deps.store.getProject(projectId)
    if (!project) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', '项目不存在'))
    }
    if (isWorkspacePending(project)) {
      throw new Error(
        describeError('WORKSPACE_REAUTH_REQUIRED', '外部接管任务不能使用待重新授权的工作区'),
      )
    }
  }

  private emitChanged(): void {
    this.deps.onChanged?.()
  }
}
