import {
  WORKER_MESSAGE_LIMIT,
  composeWorkerResumePrompt,
  describeError,
  isTerminalWorkerStatus,
  isWorkerClientKind,
  resolveTaskResult,
  providerRequiresKey,
  sanitizeWorkerSourceLabel,
  validateWorkerTaskInput,
  workerClientCapabilities,
  workerClientHasCapability,
  type ApprovalAnswer,
  type ApprovalPayload,
  type ChangedFile,
  type InteractionRequest,
  type RuntimeEvent,
  type RuntimePayloadMap,
  type TaskResult,
  type ToolStep,
  type WorkerAccessEntry,
  type WorkerAuditEntry,
  type WorkerCapability,
  type WorkerClient,
  type WorkerClientKind,
  type WorkerConfig,
  type WorkerConfigSnapshot,
  type WorkerEventPage,
  type WorkerEventType,
  type WorkerMessage,
  type WorkerPendingInteraction,
  type WorkerProjectRequest,
  type WorkerTask,
  type WorkerTaskCheckpoint,
  type WorkerTaskEvent,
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
import { isWorkspacePending, workspaceAuthorization, workspaceRootOf } from '../workspace-authorization'
import { assessCommand } from '../command-policy'
import type { GitService } from '../git-service'
import { WorkerAdminTools } from './worker-admin'
import { WorkerAuditLog } from './worker-audit'
import { WorkerAuth } from './worker-auth'
import { WorkerCommandRunner } from './worker-command'
import type { WorkerConfigStore } from './worker-config-store'
import { WorkerEventStore } from './worker-events'
import { WorkerFileTools, resolveProjectPath } from './worker-fs'
import { WorkerGitTools } from './worker-git'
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
  listPending?(): InteractionRequest[]
  respond?(interactionId: string, payload: unknown, source?: 'user' | 'controller'): boolean
  requestExternalApproval?(payload: ApprovalPayload): Promise<ApprovalAnswer>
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
  /** 事件总线；缺省使用内存环形缓存。 */
  events?: WorkerEventStore
  audit?: WorkerAuditLog
  git?: GitService
  /** 由 index.ts 提供的 HTTP 服务实时状态（监听中 / 地址 / 启动失败原因）。 */
  serverStatus?: () => {
    running: boolean
    address?: string
    error?: string
    accessLog?: WorkerAccessEntry[]
    version?: string
    capabilitiesVersion?: string
    toolCount?: number
  }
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
  readonly events: WorkerEventStore
  readonly audit: WorkerAuditLog
  private readonly fs: WorkerFileTools
  private readonly commands: WorkerCommandRunner
  private readonly gitTools?: WorkerGitTools
  private readonly admin: WorkerAdminTools

  constructor(private readonly deps: WorkerServiceDeps) {
    this.now = deps.now ?? Date.now
    this.events = deps.events ?? new WorkerEventStore(null, this.now)
    this.audit = deps.audit ?? new WorkerAuditLog(null, this.now)
    const resolveRoot = (projectId: string): string => {
      const project = this.deps.store.getProject(projectId)
      if (!project) throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', '项目不存在'))
      if (isWorkspacePending(project)) {
        throw new Error(describeError('WORKSPACE_REAUTH_REQUIRED', '工作区待重新授权'))
      }
      return workspaceRootOf(project)
    }
    this.fs = new WorkerFileTools(resolveRoot, this.now)
    this.commands = new WorkerCommandRunner(resolveRoot, this.now)
    this.gitTools = deps.git ? new WorkerGitTools(deps.git) : undefined
    this.admin = new WorkerAdminTools({
      store: deps.store,
      skills: deps.skillStore,
      ...(deps.plugins ? { plugins: deps.plugins } : {}),
    })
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
    const running = tasks.filter(
      (task) =>
        task.status === 'running' ||
        task.status === 'waiting_approval' ||
        task.status === 'waiting_input' ||
        task.status === 'pausing' ||
        task.status === 'resuming',
    ).length
    const queued = tasks.filter((task) => task.status === 'queued').length
    const status = this.deps.serverStatus?.()
    return {
      config,
      running: status?.running === true,
      address: status?.address ?? `http://127.0.0.1:${config.port}/mcp`,
      ...(status?.error ? { error: status.error } : {}),
      ...(status?.version ? { version: status.version } : {}),
      ...(status?.capabilitiesVersion ? { capabilitiesVersion: status.capabilitiesVersion } : {}),
      ...(status?.toolCount !== undefined ? { toolCount: status.toolCount } : {}),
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

  /** 记录客户端在 MCP initialize 里自报的名字；仅作会话/轮次来源标注。 */
  noteClientSelfName(clientId: string, name: unknown): WorkerClient | undefined {
    return this.deps.configStore.noteClientReportedName(clientId, name)
  }

  /**
   * 外部控制端的显示名：显式自报（工具参数）> initialize 自报名 > 用户配置的客户端名。
   * 都不存在时返回 undefined，界面回退「外部」。
   */
  sourceLabelForClient(client: Pick<WorkerClient, 'name' | 'reportedName'>, explicit?: unknown): string | undefined {
    return (
      sanitizeWorkerSourceLabel(explicit) ??
      sanitizeWorkerSourceLabel(client.reportedName) ??
      sanitizeWorkerSourceLabel(client.name)
    )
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

  resolveExternalTask(taskId: string, sessionId: string): WorkerTask {
    if (!taskId && !sessionId) throw new Error('请提供 taskId 或 sessionId，可通过 list_tasks 查询')
    const task = taskId ? this.getTask(taskId) : this.deps.tasks.findBySession(sessionId)
    if (!task || (sessionId && task.sessionId !== sessionId)) {
      throw new Error('未找到匹配的外部任务，请通过 list_tasks 核对 taskId 和 sessionId')
    }
    this.assertProjectAllowed(task.projectId, this.getConfig())
    return task
  }

  externalTurns(task: WorkerTask) {
    if (!task.sessionId) return []
    return this.deps.sessionLog.readTurns(task.sessionId).filter((turn) => turn.source === 'worker')
  }

  /** 按运行 id 找任务：远程审批项只带 runId，不暴露 taskId。 */
  findTaskByRunId(runId: string): WorkerTask | undefined {
    return this.deps.tasks.findByRunId(runId)
  }

  /** MCP create_task：必须先启用服务且项目已授权。 */
  createTask(input: unknown, sourceLabel?: unknown): WorkerTask {
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    const error = validateWorkerTaskInput(input)
    if (error) throw new Error(describeError('WORKER_INVALID_INPUT', error))
    const raw = input as WorkerTaskInput
    this.assertProjectAllowed(raw.projectId, config)
    this.assertModelSelection(raw.channelId, raw.modelId)
    const task = this.deps.tasks.create(raw, this.now(), {
      ...(typeof sourceLabel === 'string' ? { sourceLabel } : {}),
    })
    this.recordEvent(task, 'task.created', {
      title: task.input.title,
      projectId: task.projectId,
      mode: task.input.mode ?? 'write',
      ...(task.sourceLabel ? { sourceLabel: task.sourceLabel } : {}),
    })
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
      this.recordEvent(updated, 'task.progress', {
        kind: 'follow_up_queued',
        messageId: message.id,
        content: message.content.slice(0, 2000),
      })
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
    if (updated) this.recordEvent(updated, 'task.queued', { reason: 'follow_up', attempt: updated.attempt })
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
    if (updated) this.recordEvent(updated, 'task.cancelled', { reason: 'cancelled_by_controller' })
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
    if (updated) this.recordEvent(updated, 'task.queued', { reason: 'retry', attempt: updated.attempt })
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

  /** 处理运行时事件：同步任务状态，并把可公开的事件写入事件总线。 */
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
      const status = interaction.kind === 'approval' ? 'waiting_approval' : 'waiting_input'
      const updated = this.deps.tasks.update(task.id, {
        status,
        awaitingApproval: {
          tool,
          ...(ruleTitle ? { ruleTitle: ruleTitle.slice(0, 120) } : {}),
          at: this.now(),
        },
      })
      if (status === 'waiting_input') {
        this.recordEvent(updated ?? task, 'task.waiting_input', {
          interactionId: interaction.interactionId,
          kind: interaction.kind,
          tool,
        })
      }
      this.recordEvent(updated ?? task, 'interaction.requested', {
        interactionId: interaction.interactionId,
        kind: interaction.kind,
        tool,
        ...(ruleTitle ? { title: ruleTitle.slice(0, 200) } : {}),
        ...(interaction.kind === 'approval'
          ? {
              rule: interaction.approval.rule,
              preview: interaction.approval.preview,
              command: interaction.approval.command,
              cwd: interaction.approval.cwd,
              expiresAt: interaction.approval.expiresAt,
            }
          : interaction.kind === 'plan'
            ? {
                goal: interaction.plan.goal,
                steps: interaction.plan.steps,
                scope: interaction.plan.scope,
                verification: interaction.plan.verification,
                risks: interaction.plan.risks,
              }
            : { questions: interaction.askUser.questions }),
      })
      this.emitChanged()
      return
    }
    if (event.type === 'interaction.resolved') {
      const task = this.deps.tasks.findByRunId(event.runId)
      if (!task || (task.status !== 'waiting_approval' && task.status !== 'waiting_input')) return
      const updated = this.deps.tasks.update(task.id, { status: 'running', awaitingApproval: undefined })
      this.recordEvent(updated ?? task, 'interaction.resolved', { interactionId: event.interactionId })
      this.emitChanged()
      return
    }
    if (!('runId' in event)) return
    const task = this.deps.tasks.findByRunId(event.runId)
    if (!task) return
    const base = {
      sessionId: event.sessionId,
      runId: event.runId,
    }
    const payload = this.mapRuntimeEvent(event)
    if (!payload) return
    this.recordEvent(task, payload.type, { ...base, ...payload.payload })
  }

  private mapRuntimeEvent(
    event: RuntimeEvent,
  ): { type: WorkerEventType; payload: Record<string, unknown> } | null {
    switch (event.type) {
      case 'run.delta':
        // 只公开可见文本增量；隐藏推理（thinking）永不进入事件总线。
        return event.delta.type === 'text'
          ? { type: 'message.delta', payload: { text: event.delta.text, seq: event.seq } }
          : null
      case 'run.tool': {
        const step = event.step
        return step.status === 'running'
          ? {
              type: 'tool.call',
              payload: {
                toolCallId: step.id,
                name: step.name,
                input: step.input,
              },
            }
          : {
              type: 'tool.result',
              payload: {
                toolCallId: step.id,
                name: step.name,
                status: step.status,
                ...(step.output !== undefined ? { output: step.output.slice(0, 4000) } : {}),
                ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
              },
            }
      }
      case 'run.change':
        return {
          type: 'file.change',
          payload: {
            changes: event.changes.map((change) => ({
              path: change.path,
              added: change.added,
              removed: change.removed,
              ...(change.isNew ? { isNew: true } : {}),
              ...(change.reverted ? { reverted: true } : {}),
            })),
          },
        }
      case 'run.usage':
        return {
          type: 'usage',
          payload: {
            input: event.usage.input,
            output: event.usage.output,
            cacheRead: event.usage.cacheRead,
            cacheWrite: event.usage.cacheWrite,
            total: event.usage.total,
            ...(event.usage.cost !== undefined ? { cost: event.usage.cost } : {}),
          },
        }
      case 'shell.command.start':
        return {
          type: 'tool.call',
          payload: {
            toolCallId: event.commandId,
            name: 'command',
            command: event.command,
            source: event.source,
            startedAt: event.startedAt,
          },
        }
      case 'shell.output':
        return {
          type: 'command.output',
          payload: {
            ...(event.commandId ? { commandId: event.commandId } : {}),
            chunk: event.chunk.slice(0, 4000),
          },
        }
      case 'shell.command.end':
        return {
          type: 'command.end',
          payload: {
            commandId: event.commandId,
            exitCode: event.exitCode,
            status: event.status,
            ...(event.cwd ? { cwd: event.cwd } : {}),
          },
        }
      case 'run.retry':
        return {
          type: 'run.retry',
          payload: {
            phase: event.phase,
            attempt: event.attempt,
            ...(event.maxAttempts ? { maxAttempts: event.maxAttempts } : {}),
            ...(event.success !== undefined ? { success: event.success } : {}),
            ...(event.finalError ? { error: event.errorMessage ?? event.finalError } : {}),
          },
        }
      default:
        return null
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
    // 暂停中的任务在安全边界（本轮结束/被取消）保存检查点并转入 paused。
    if (task.status === 'pausing') {
      const checkpoint = this.buildCheckpoint(task, {
        ...(event.text?.trim() ? { summary: event.text.trim().slice(0, 2000) } : {}),
        changedFiles: (event.changes ?? []).filter((change) => !change.reverted).map((change) => change.path),
        completedSteps: event.steps?.length ?? 0,
      })
      const updated = this.deps.tasks.update(task.id, {
        status: 'paused',
        pausedAt: this.now(),
        awaitingApproval: undefined,
        checkpoint,
      })
      this.recordEvent(updated ?? task, 'task.paused', {
        reason: 'safe_boundary',
        ...(checkpoint.summary ? { summary: checkpoint.summary } : {}),
        changedFiles: checkpoint.changedFiles,
      })
      this.emitChanged()
      void this.pump()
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
        const updated = this.deps.tasks.update(task.id, {
          status: 'completed',
          finishedAt,
          error: undefined,
          awaitingApproval: undefined,
          result,
          checkpoint: undefined,
          resumeRequestedAt: undefined,
        })
        this.recordEvent(updated ?? task, 'task.finished', {
          status: 'completed',
          durationSeconds: result.durationSeconds,
          ...(result.usage ? { usage: result.usage } : {}),
        })
      }
    } else {
      const note =
        lifecycle === 'stopped'
          ? '运行已被停止'
          : lifecycle === 'done'
            ? delivery.reason
            : (event.text ?? '').trim().slice(0, 500) || '运行失败'
      const updated = this.deps.tasks.update(task.id, {
        status: lifecycle === 'stopped' ? 'cancelled' : 'failed',
        finishedAt,
        error: note,
        awaitingApproval: undefined,
      })
      this.recordEvent(updated ?? task, lifecycle === 'stopped' ? 'task.cancelled' : 'task.failed', {
        error: note,
        ...(event.error ? { code: event.error.code, category: event.error.category } : {}),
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
          (task) =>
            task.status === 'running' ||
            task.status === 'waiting_approval' ||
            task.status === 'waiting_input',
        )
        const queued = tasks.filter((task) => task.status === 'queued' || task.status === 'resuming')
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
    const starting = this.deps.tasks.update(task.id, {
      status: 'running',
      startedAt,
      finishedAt: undefined,
      error: undefined,
      awaitingApproval: undefined,
      result: undefined,
    })
    if (starting) {
      this.recordEvent(starting, 'task.started', {
        attempt: task.attempt,
        ...(task.resumeRequestedAt ? { resumed: true } : {}),
      })
    }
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
      const running = this.deps.tasks.update(task.id, {
        sessionId: started.sessionId,
        runId: started.runId,
        startedAt,
      })
      if (running) {
        this.recordEvent(running, 'run.started', {
          runId: started.runId,
          sessionId: started.sessionId,
          modelId: started.modelId,
        })
      }
      const timeoutSeconds = task.input.timeoutSeconds ?? config.timeoutSeconds
      const timer = setTimeout(() => this.timeoutTask(task.id), timeoutSeconds * 1000)
      timer.unref?.()
      this.timers.set(task.id, timer)
      this.emitChanged()
    } catch (error) {
      const updated = this.deps.tasks.update(task.id, {
        status: 'failed',
        finishedAt: this.now(),
        error: errorMessage(error),
      })
      if (updated) this.recordEvent(updated, 'task.failed', { error: errorMessage(error) })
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
    const updated = this.deps.tasks.update(taskId, {
      status: 'timeout',
      finishedAt: this.now(),
      error: `任务超过 ${timeoutSeconds} 秒未完成，已自动终止`,
      awaitingApproval: undefined,
      result: undefined,
    })
    if (updated) this.recordEvent(updated, 'task.timeout', { timeoutSeconds })
    if (task.runId) {
      void this.deps.runtime.cancelRun(task.runId).catch(() => undefined)
    }
    this.emitChanged()
    void this.pump()
  }

  /* ----------------------------- 事件与等待 ------------------------------ */

  private recordEvent(
    task: WorkerTask | null | undefined,
    type: WorkerEventType,
    payload: Record<string, unknown> = {},
  ): WorkerTaskEvent {
    return this.events.append({
      taskId: task?.id ?? null,
      sessionId: task?.sessionId ?? null,
      runId: task?.runId ?? null,
      attempt: task?.attempt ?? null,
      type,
      payload,
      timestamp: this.now(),
    })
  }

  /** 记录不绑定具体任务的全局事件（如受控命令/文件工具）。 */
  recordStandaloneEvent(
    type: WorkerEventType,
    payload: Record<string, unknown>,
    ref: { taskId?: string; sessionId?: string; runId?: string } = {},
  ): WorkerTaskEvent {
    return this.events.append({
      taskId: ref.taskId ?? null,
      sessionId: ref.sessionId ?? null,
      runId: ref.runId ?? null,
      attempt: null,
      type,
      payload,
      timestamp: this.now(),
    })
  }

  taskEvents(
    taskId: string,
    options: { after?: number; limit?: number; types?: readonly WorkerEventType[] } = {},
  ): WorkerEventPage {
    const task = this.getTask(taskId)
    return this.events.page({ taskId: task.id, ...options })
  }

  waitTaskEvents(
    taskId: string,
    options: { after?: number; limit?: number; types?: readonly WorkerEventType[]; waitSeconds?: number },
    signal?: AbortSignal,
  ): Promise<WorkerEventPage> {
    const task = this.getTask(taskId)
    const waitMs = Math.min(Math.max((options.waitSeconds ?? 0) * 1000, 0), 30_000)
    return this.events.waitForEvents(
      { taskId: task.id, after: options.after ?? 0, limit: options.limit, types: options.types },
      waitMs,
      signal,
    )
  }

  /** 事件审计日志（设置页）。 */
  recentEvents(filter: { taskId?: string; limit?: number } = {}): WorkerTaskEvent[] {
    if (filter.taskId) return this.taskEvents(filter.taskId, { limit: filter.limit }).events
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 100), 1), 500)
    return this.events.recent(limit)
  }

  /* ------------------------------ 暂停与恢复 ------------------------------ */

  private buildCheckpoint(
    task: WorkerTask,
    info: { summary?: string; changedFiles?: string[]; completedSteps?: number; resumePrompt?: string } = {},
  ): WorkerTaskCheckpoint {
    const changedFiles = info.changedFiles ?? task.checkpoint?.changedFiles ?? []
    const checkpoint: WorkerTaskCheckpoint = {
      taskId: task.id,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.runId ? { runId: task.runId } : {}),
      attempt: task.attempt,
      savedAt: this.now(),
      ...(info.summary ?? task.result?.summary
        ? { summary: (info.summary ?? task.result?.summary ?? '').slice(0, 2000) }
        : {}),
      changedFiles: [...changedFiles],
      completedSteps: info.completedSteps ?? task.result?.verification.length ?? 0,
      resumePrompt: '',
    }
    checkpoint.resumePrompt = info.resumePrompt ?? composeWorkerResumePrompt(checkpoint)
    return checkpoint
  }

  /**
   * 暂停任务。
   *
   * - 排队中/暂停中：直接进入 paused，不占并发与项目写锁；
   * - 执行中/等待交互：进入 pausing 并请求运行时取消当前轮，在安全边界
   *   （run.finished）结算为 paused 并保存检查点。恢复时从检查点续跑同一会话，
   *   不重复已完成副作用；这不是 cancel + retry 的简单包装。
   */
  pauseTask(taskId: string): WorkerTask {
    const task = this.getTask(taskId)
    if (task.status === 'paused' || task.status === 'pausing') return task
    if (isTerminalWorkerStatus(task.status)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', '任务已经结束，无法暂停'))
    }
    if (task.status === 'queued') {
      const checkpoint = this.buildCheckpoint(task)
      const updated = this.deps.tasks.update(taskId, {
        status: 'paused',
        pausedAt: this.now(),
        checkpoint,
      })
      if (updated) this.recordEvent(updated, 'task.paused', { reason: 'queued' })
      this.emitChanged()
      void this.pump()
      return updated ?? task
    }
    const updated = this.deps.tasks.update(taskId, {
      status: 'pausing',
      awaitingApproval: undefined,
    })
    if (updated) this.recordEvent(updated, 'task.pausing', { reason: 'safe_boundary' })
    this.emitChanged()
    if (task.runId) {
      void this.deps.runtime.cancelRun(task.runId).catch(() => undefined)
      // 运行时未在合理时间内结束本轮时，兜底保存检查点并转 paused，避免卡在 pausing。
      const fallback = setTimeout(() => {
        const current = this.deps.tasks.get(taskId)
        if (!current || current.status !== 'pausing') return
        const checkpoint = this.buildCheckpoint(current)
        const paused = this.deps.tasks.update(taskId, {
          status: 'paused',
          pausedAt: this.now(),
          awaitingApproval: undefined,
          checkpoint,
          runId: undefined,
        })
        if (paused) this.recordEvent(paused, 'task.paused', { reason: 'pause_fallback' })
        this.emitChanged()
        void this.pump()
      }, 5000)
      fallback.unref?.()
    }
    // 没有活跃 run（例如极端情况下的状态残留）时直接落 paused。
    if (!task.runId) {
      const checkpoint = this.buildCheckpoint(task)
      const paused = this.deps.tasks.update(taskId, {
        status: 'paused',
        pausedAt: this.now(),
        checkpoint,
      })
      if (paused) this.recordEvent(paused, 'task.paused', { reason: 'safe_boundary' })
      this.emitChanged()
    }
    return this.getTask(taskId)
  }

  /** 从检查点恢复暂停任务：沿用原会话与原尝试轮次，不增大 attempt。 */
  resumeTask(taskId: string): WorkerTask {
    const task = this.getTask(taskId)
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    this.assertProjectAllowed(task.projectId, config)
    if (task.status !== 'paused') {
      throw new Error(describeError('WORKER_INVALID_INPUT', '只有已暂停的任务可以恢复'))
    }
    const checkpoint = task.checkpoint ?? this.buildCheckpoint(task)
    const updated = this.deps.tasks.update(taskId, {
      status: 'resuming',
      resumeRequestedAt: this.now(),
      pausedAt: undefined,
      checkpoint,
      error: undefined,
      awaitingApproval: undefined,
    })
    if (updated) this.recordEvent(updated, 'task.resumed', { checkpointSavedAt: checkpoint.savedAt })
    this.emitChanged()
    void this.pump()
    return updated ?? task
  }

  getTaskCheckpoint(taskId: string): Record<string, unknown> {
    const task = this.getTask(taskId)
    return {
      taskId: task.id,
      status: task.status,
      ...(task.sessionId ? { sessionId: task.sessionId } : {}),
      ...(task.runId ? { runId: task.runId } : {}),
      attempt: task.attempt,
      hasCheckpoint: Boolean(task.checkpoint),
      ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
    }
  }

  /** 控制端上报任务阶段性进度。 */
  reportProgress(taskId: string, progress: unknown): WorkerTask {
    const task = this.getTask(taskId)
    if (isTerminalWorkerStatus(task.status)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', '任务已结束，无法上报进度'))
    }
    if (typeof progress !== 'object' || progress === null || Array.isArray(progress)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', 'progress 应为对象'))
    }
    const updated = this.deps.tasks.update(taskId, {
      progress: progress as Record<string, unknown>,
    })
    if (updated) this.recordEvent(updated, 'task.progress', { reported: progress as Record<string, unknown> })
    this.emitChanged()
    return updated ?? task
  }

  /* --------------------------- 客户端能力与范围 --------------------------- */

  clientCan(client: WorkerClient, capability: WorkerCapability): boolean {
    return workerClientHasCapability(client, capability)
  }

  /** 有效项目范围 = 全局授权 ∩ 客户端授权范围。 */
  projectAllowedForClient(client: WorkerClient, projectId: string): boolean {
    const config = this.getConfig()
    if (!config.allowedProjectIds.includes(projectId)) return false
    if (client.projectIds && !client.projectIds.includes(projectId)) return false
    const project = this.deps.store.getProject(projectId)
    return Boolean(project) && !isWorkspacePending(project!)
  }

  assertClientProject(client: WorkerClient, projectId: string): void {
    if (typeof projectId !== 'string' || !projectId) {
      throw new Error(describeError('WORKER_INVALID_INPUT', 'projectId 不能为空'))
    }
    if (!this.getConfig().allowedProjectIds.includes(projectId)) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', projectId))
    }
    if (client.projectIds && !client.projectIds.includes(projectId)) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', '该客户端未被授权访问此项目'))
    }
    this.assertProjectAllowed(projectId, this.getConfig())
  }

  assertClientProjectWritable(client: WorkerClient, projectId: string): void {
    this.assertClientProject(client, projectId)
    const project = this.deps.store.getProject(projectId)!
    if (!workspaceAuthorization(project).writable) {
      throw new Error(describeError('WORKER_FORBIDDEN', '项目工作区当前为只读授权，禁止写入或执行副作用操作'))
    }
  }

  listAllowedProjectsForClient(client: WorkerClient): Array<{ id: string; name: string; root: string }> {
    return this.listAllowedProjects().filter(
      (project) => !client.projectIds || client.projectIds.includes(project.id),
    )
  }

  updateClientPermissions(
    clientId: string,
    patch: { permissions?: unknown; projectIds?: unknown; allowOrdinarySessions?: unknown },
  ): WorkerClient | undefined {
    const updated = this.deps.configStore.updateClientPermissions(clientId, patch)
    if (updated) {
      this.audit.append({
        clientId,
        action: 'client.permissions.update',
        result: 'ok',
        detail: `capabilities=${(updated.permissions ?? []).join(',')}`,
      })
    }
    this.emitChanged()
    return updated
  }

  listAudit(filter: { clientId?: string; action?: string; result?: string; limit?: number } = {}): WorkerAuditEntry[] {
    return this.audit.list(filter)
  }

  listProjectRequests(): WorkerProjectRequest[] {
    return this.deps.configStore.listProjectRequests()
  }

  requestProjectAccess(
    client: WorkerClient,
    input: { projectId: string; action: 'grant' | 'revoke'; reason?: string },
  ): WorkerProjectRequest {
    if (typeof input.projectId !== 'string' || !input.projectId.trim()) {
      throw new Error('WORKER_INVALID_INPUT: projectId 不能为空')
    }
    const request = this.deps.configStore.addProjectRequest({
      clientId: client.id,
      projectId: input.projectId.trim(),
      action: input.action,
      ...(typeof input.reason === 'string' && input.reason.trim()
        ? { reason: input.reason.trim().slice(0, 500) }
        : {}),
      now: this.now(),
    })
    this.audit.append({
      clientId: client.id,
      action: `project.request.${input.action}`,
      projectId: request.projectId,
      result: 'ok',
      detail: request.reason,
    })
    this.emitChanged()
    return request
  }

  decideProjectRequest(requestId: string, approve: boolean): WorkerProjectRequest {
    const decided = this.deps.configStore.decideProjectRequest(requestId, approve, this.now())
    if (!decided) throw new Error('WORKER_TASK_NOT_FOUND: 申请不存在或已处理')
    this.audit.append({
      clientId: decided.clientId,
      action: `project.request.${decided.action}.${approve ? 'approved' : 'rejected'}`,
      projectId: decided.projectId,
      result: 'ok',
    })
    this.emitChanged()
    return decided
  }

  /* ------------------------------ 会话历史 ------------------------------- */

  private assertSessionReadable(client: WorkerClient, sessionId: string) {
    const session = this.deps.store.getSession(sessionId)
    if (!session) throw new Error(describeError('WORKER_TASK_NOT_FOUND', '会话不存在'))
    const task = this.deps.tasks.findBySession(sessionId)
    const isWorkerSession = Boolean(session.workerTaskId || task)
    if (!this.projectAllowedForClient(client, session.projectId)) {
      throw new Error(describeError('WORKER_PROJECT_NOT_ALLOWED', session.projectId))
    }
    if (!isWorkerSession && !client.allowOrdinarySessions) {
      throw new Error(describeError('WORKER_FORBIDDEN', '普通用户会话需在 Nioma 设置中显式授权后才能读取'))
    }
    return { session, task }
  }

  assertSessionReadableForTool(client: WorkerClient, sessionId: string): void {
    this.assertSessionReadable(client, sessionId)
  }

  listSessions(
    client: WorkerClient,
    filter: { projectId?: string; query?: string; status?: string; workerOnly?: boolean; limit?: number; offset?: number } = {},
  ): { sessions: Array<Record<string, unknown>>; offset: number; nextOffset?: number; total: number } {
    const limit = Math.min(Math.max(Math.floor(filter.limit ?? 20), 1), 100)
    const offset = Math.max(Math.floor(filter.offset ?? 0), 0)
    const query = filter.query?.trim().toLowerCase()
    const all = this.deps.store
      .listAllSessions()
      .filter((session) => {
        if (!this.projectAllowedForClient(client, session.projectId)) return false
        const isWorker = Boolean(session.workerTaskId || this.deps.tasks.findBySession(session.id))
        if ((filter.workerOnly ?? true) && !isWorker) return false
        if (filter.projectId && session.projectId !== filter.projectId) return false
        if (filter.status && session.status !== filter.status) return false
        if (query && !session.title.toLowerCase().includes(query)) return false
        return true
      })
    const slice = all.slice(offset, offset + limit)
    return {
      sessions: slice.map((session) => this.sessionView(session)),
      offset,
      ...(offset + slice.length < all.length ? { nextOffset: offset + slice.length } : {}),
      total: all.length,
    }
  }

  private sessionView(session: ReturnType<ProjectSessionStore['getSession']> & object): Record<string, unknown> {
    const task = this.deps.tasks.findBySession(session.id)
    const turns = this.deps.sessionLog.readTurns(session.id)
    const last = turns.at(-1)
    return {
      sessionId: session.id,
      projectId: session.projectId,
      title: session.title,
      mode: session.mode,
      status: session.status,
      channelId: session.channelId,
      modelId: session.modelId,
      workerTaskId: session.workerTaskId ?? task?.id ?? null,
      ordinary: !session.workerTaskId && !task,
      turnCount: turns.length,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(last ? { lastTurnAt: last.finishedAt, lastTurnStatus: last.status } : {}),
      ...(task ? { taskStatus: task.status, attempt: task.attempt } : {}),
    }
  }

  getSessionDetail(client: WorkerClient, sessionId: string): Record<string, unknown> {
    const { session, task } = this.assertSessionReadable(client, sessionId)
    return {
      ...this.sessionView(session),
      ...(task ? { activeTaskId: task.id, taskStatus: task.status, attempt: task.attempt } : {}),
    }
  }

  getSessionHistory(
    client: WorkerClient,
    input: { sessionId: string; offset?: number; limit?: number },
  ): Record<string, unknown> {
    const { session } = this.assertSessionReadable(client, input.sessionId)
    const turns = this.deps.sessionLog.readTurns(session.id, {
      activeSession: session.status === 'running',
    })
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 20), 1), 100)
    const offset = Math.max(Math.floor(input.offset ?? 0), 0)
    const slice = turns.slice(offset, offset + limit)
    return {
      sessionId: session.id,
      totalTurns: turns.length,
      offset,
      ...(offset + slice.length < turns.length ? { nextOffset: offset + slice.length } : {}),
      turns: slice.map((turn) => ({
        turnId: turn.id,
        runId: turn.id,
        source: turn.source ?? 'user',
        status: turn.status,
        input: turn.input.slice(0, 2000),
        ...(turn.input.length > 2000 ? { inputTruncated: true } : {}),
        text: turn.text.slice(0, 2000),
        textLength: turn.text.length,
        ...(turn.text.length > 2000 ? { textNextOffset: 2000 } : {}),
        modelId: turn.modelId,
        startedAt: turn.startedAt,
        finishedAt: turn.finishedAt,
        ...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
        changes: turn.changes.filter((change) => !change.reverted).map((change) => change.path),
        steps: turn.steps.map((step) => ({
          id: step.id,
          name: step.name,
          status: step.status,
          ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
        })),
        ...(turn.interactions?.length ? { interactions: turn.interactions } : {}),
        ...(turn.usage
          ? {
              usage: {
                input: turn.usage.input,
                output: turn.usage.output,
                total: turn.usage.total,
              },
            }
          : {}),
        ...(turn.deliverables ? { deliverables: turn.deliverables } : {}),
      })),
    }
  }

  getTurn(
    client: WorkerClient,
    input: { sessionId: string; turnId?: string; runId?: string; offset?: number; limit?: number },
  ): Record<string, unknown> {
    const { session } = this.assertSessionReadable(client, input.sessionId)
    const turnId = input.turnId ?? input.runId ?? ''
    const turns = this.deps.sessionLog.readTurns(session.id, {
      activeSession: session.status === 'running',
    })
    const turn = turns.find((item) => item.id === turnId)
    if (!turn) throw new Error(describeError('WORKER_TASK_NOT_FOUND', '未找到指定轮次'))
    const offset = Math.max(Math.floor(input.offset ?? 0), 0)
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 6000), 1), 20000)
    const text = turn.text.slice(offset, offset + limit)
    const nextOffset = offset + text.length < turn.text.length ? offset + text.length : undefined
    const task = this.deps.tasks.findBySession(session.id)
    return {
      sessionId: session.id,
      turnId: turn.id,
      runId: turn.id,
      taskId: task?.id ?? null,
      status: turn.status,
      source: turn.source ?? 'user',
      input: turn.input.slice(0, 4000),
      reply: {
        text,
        offset,
        totalLength: turn.text.length,
        ...(nextOffset !== undefined ? { nextOffset } : {}),
      },
      steps: turn.steps.map((step) => ({
        id: step.id,
        name: step.name,
        status: step.status,
        input: step.input,
        ...(step.output !== undefined ? { output: step.output.slice(0, 4000) } : {}),
        ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
      })),
      changes: turn.changes.filter((change) => !change.reverted),
      ...(turn.interactions?.length ? { interactions: turn.interactions } : {}),
      ...(turn.deliverables ? { deliverables: turn.deliverables } : {}),
      ...(turn.usage ? { usage: turn.usage } : {}),
      ...(turn.outcome ? { outcome: turn.outcome } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    }
  }

  getSessionMessages(
    client: WorkerClient,
    input: { sessionId: string; offset?: number; limit?: number },
  ): Record<string, unknown> {
    const { session } = this.assertSessionReadable(client, input.sessionId)
    const turns = this.deps.sessionLog.readTurns(session.id, {
      activeSession: session.status === 'running',
    })
    const messages = turns.flatMap((turn) => [
      {
        role: 'user' as const,
        turnId: turn.id,
        at: turn.startedAt,
        content: turn.input.slice(0, 4000),
        ...(turn.input.length > 4000 ? { truncated: true } : {}),
      },
      {
        role: 'assistant' as const,
        turnId: turn.id,
        at: turn.finishedAt,
        status: turn.status,
        content: turn.text.slice(0, 4000),
        ...(turn.text.length > 4000 ? { truncated: true, nextOffset: 4000 } : {}),
      },
    ])
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 20), 1), 100)
    const offset = Math.max(Math.floor(input.offset ?? 0), 0)
    const slice = messages.slice(offset, offset + limit)
    return {
      sessionId: session.id,
      total: messages.length,
      offset,
      ...(offset + slice.length < messages.length ? { nextOffset: offset + slice.length } : {}),
      messages: slice,
    }
  }

  /** 在原会话继续对话：worker 会话直接追加；普通会话必须显式授权。 */
  continueSession(
    client: WorkerClient,
    input: { sessionId: string; content: string; wait?: boolean; sourceLabel?: string },
  ): WorkerTask {
    const { session, task: existing } = this.assertSessionReadable(client, input.sessionId)
    if (!client.allowOrdinarySessions && !session.workerTaskId && !existing) {
      throw new Error(describeError('WORKER_FORBIDDEN', '普通用户会话需显式授权后才能接管'))
    }
    if (existing) {
      return this.sendMessage(existing.id, input.content)
    }
    const config = this.getConfig()
    if (!config.enabled) throw new Error(describeError('WORKER_DISABLED'))
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (!content) throw new Error('WORKER_INVALID_INPUT: content 不能为空')
    const sourceLabel = this.sourceLabelForClient(client, input.sourceLabel)
    const task = this.deps.tasks.create(
      {
        projectId: session.projectId,
        title: `继续会话：${session.title}`.slice(0, WORKER_MESSAGE_LIMIT),
        description: content,
      },
      this.now(),
      {
        sessionId: session.id,
        origin: 'session',
        ...(sourceLabel ? { sourceLabel } : {}),
      },
    )
    this.recordEvent(task, 'task.created', {
      title: task.input.title,
      projectId: task.projectId,
      origin: 'session',
      sessionId: session.id,
      ...(task.sourceLabel ? { sourceLabel: task.sourceLabel } : {}),
    })
    this.emitChanged()
    void this.pump()
    return task
  }

  /* ------------------------------ 远程交互 ------------------------------- */

  listPendingInteractions(
    client: WorkerClient,
    filter: { taskId?: string; sessionId?: string } = {},
  ): WorkerPendingInteraction[] {
    const pending = this.deps.interactions.listPending?.() ?? []
    return pending
      .flatMap((request) => {
        const payload = request.kind === 'approval' ? request.approval : request.kind === 'plan' ? request.plan : request.askUser
        const task = this.deps.tasks.findByRunId(payload.runId)
        if (!task) return []
        if (!this.projectAllowedForClient(client, task.projectId)) return []
        if (filter.taskId && task.id !== filter.taskId) return []
        if (filter.sessionId && task.sessionId !== filter.sessionId) return []
        return [this.interactionView(request, task)]
      })
  }

  private interactionView(request: InteractionRequest, task?: WorkerTask): WorkerPendingInteraction {
    const payload =
      request.kind === 'approval'
        ? request.approval
        : request.kind === 'plan'
          ? request.plan
          : request.askUser
    const base = {
      interactionId: request.interactionId,
      taskId: task?.id ?? null,
      sessionId: payload.sessionId,
      runId: payload.runId,
      attempt: task?.attempt ?? null,
      kind: request.kind,
      createdAt: task?.awaitingApproval?.at ?? this.now(),
      ...(payload.expiresAt ? { expiresAt: payload.expiresAt } : {}),
      ...(payload.remainingMs !== undefined ? { remainingMs: payload.remainingMs } : {}),
    }
    if (request.kind === 'approval') {
      return {
        ...base,
        payload: {
          toolName: request.approval.toolName,
          command: request.approval.command,
          cwd: request.approval.cwd,
          rule: request.approval.rule,
          preview: request.approval.preview,
          noAuto: request.approval.noAuto === true,
        },
      }
    }
    if (request.kind === 'plan') {
      return {
        ...base,
        payload: {
          goal: request.plan.goal,
          steps: request.plan.steps,
          scope: request.plan.scope,
          verification: request.plan.verification,
          ...(request.plan.risks ? { risks: request.plan.risks } : {}),
        },
      }
    }
    return {
      ...base,
      payload: {
        questions: request.askUser.questions,
      },
    }
  }

  /** 设置页视角：列出全部待处理交互（含不绑定任务的受控工具审批）。 */
  listAllPendingInteractions(): WorkerPendingInteraction[] {
    const pending = this.deps.interactions.listPending?.() ?? []
    return pending.map((request) => {
      const payload =
        request.kind === 'approval'
          ? request.approval
          : request.kind === 'plan'
            ? request.plan
            : request.askUser
      return this.interactionView(request, this.deps.tasks.findByRunId(payload.runId))
    })
  }

  getInteraction(client: WorkerClient, interactionId: string): WorkerPendingInteraction {
    const found = this.listPendingInteractions(client).find((item) => item.interactionId === interactionId)
    if (!found) throw new Error(describeError('WORKER_INTERACTION_INVALID', '交互不存在、已处理或无权访问'))
    return found
  }

  respondInteraction(
    client: WorkerClient,
    interactionId: string,
    expected: 'approval' | 'ask_user' | 'plan',
    response: unknown,
    options: { taskId?: string; source: 'controller' | 'local' } = { source: 'controller' },
  ): Record<string, unknown> {
    const pending = this.deps.interactions.listPending?.() ?? []
    const request = pending.find((item) => item.interactionId === interactionId)
    if (!request) {
      this.audit.append({
        clientId: client.id,
        action: `interaction.${expected}.${options.source}`,
        result: 'denied',
        detail: '交互已失效或已由其他端处理',
      })
      throw new Error(describeError('WORKER_INTERACTION_INVALID', '交互不存在、已过期或已处理'))
    }
    if (request.kind !== expected) {
      throw new Error(describeError('WORKER_INTERACTION_INVALID', `交互类型不匹配（实际为 ${request.kind}）`))
    }
    const payload =
      request.kind === 'approval'
        ? request.approval
        : request.kind === 'plan'
          ? request.plan
          : request.askUser
    const task = this.deps.tasks.findByRunId(payload.runId)
    if (!task) {
      throw new Error(describeError('WORKER_FORBIDDEN', '该交互不属于外部任务，需由本地用户处理'))
    }
    if (options.taskId && options.taskId !== task.id) {
      throw new Error(describeError('WORKER_FORBIDDEN', '交互与任务不匹配，禁止跨任务审批'))
    }
    this.assertClientProject(client, task.projectId)
    const ok = this.deps.interactions.respond?.(
      interactionId,
      response,
      options.source === 'controller' ? 'controller' : 'user',
    )
    if (!ok) {
      throw new Error(describeError('WORKER_INTERACTION_INVALID', '交互已失效、过期或参数无效'))
    }
    this.audit.append({
      clientId: client.id,
      action: `interaction.${expected}.${options.source}`,
      projectId: task.projectId,
      target: interactionId,
      result: 'ok',
      detail: `task=${task.id} attempt=${task.attempt}`,
    })
    return {
      interactionId,
      taskId: task.id,
      sessionId: task.sessionId ?? null,
      kind: request.kind,
      status: 'resolved',
      handledBy: options.source,
      handledAt: this.now(),
    }
  }

  /* --------------------------- 模型与渠道查询 ---------------------------- */

  /** 下发前校验显式指定的渠道与模型确实可用。 */
  private assertModelSelection(channelId?: string, modelId?: string): void {
    // 未显式指定时沿用默认选择逻辑（由 runner 报告缺渠道/缺 Key），这里只校验显式选择。
    if (!channelId && !modelId) return
    const channels = this.deps.channelService.list()
    const channel = channelId
      ? channels.find((item) => item.id === channelId)
      : channels.find((item) => item.id === this.getConfig().channelId) ??
        channels.find((item) => Array.isArray(item.models) && item.models.includes(modelId ?? '')) ??
        channels[0]
    if (channelId && !channel) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `渠道不存在：${channelId}`))
    }
    if (!channel) throw new Error(describeError('WORKER_INVALID_INPUT', '尚未配置任何模型渠道'))
    if (
      channelId &&
      providerRequiresKey(channel.provider) &&
      channel.hasApiKey === false
    ) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `渠道尚未配置 API Key：${channel.label}`))
    }
    if (modelId && Array.isArray(channel.models) && !channel.models.includes(modelId)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `渠道 ${channel.label} 不支持模型 ${modelId}`))
    }
  }

  listChannels(client: WorkerClient): Array<Record<string, unknown>> {
    const config = this.getConfig()
    return this.deps.channelService.list().map((channel) => ({
      id: channel.id,
      name: channel.label,
      provider: channel.provider,
      models: channel.models,
      default: channel.id === config.channelId,
      available: channel.hasApiKey || !this.channelRequiresKey(channel.provider),
    }))
  }

  private channelRequiresKey(provider: string): boolean {
    return providerRequiresKey(provider)
  }

  listModels(client: WorkerClient): Array<Record<string, unknown>> {
    const config = this.getConfig()
    return this.listChannels(client).flatMap((channel) =>
      (channel.models as string[]).map((modelId) => ({
        channelId: channel.id,
        channelName: channel.name,
        modelId,
        displayName: modelId,
        default: channel.id === config.channelId && (!config.modelId || modelId === config.modelId),
        available: channel.available,
        contextWindow: null,
        maxOutputTokens: null,
        toolCall: 'unknown',
        imageInput: 'unknown',
        reasoning: 'unknown',
      })),
    )
  }

  getModelInfo(client: WorkerClient, input: { channelId?: string; modelId?: string }): Record<string, unknown> {
    const channels = this.listChannels(client)
    const channel = input.channelId
      ? channels.find((item) => item.id === input.channelId)
      : channels[0]
    if (!channel) throw new Error(describeError('WORKER_TASK_NOT_FOUND', '渠道不存在'))
    const models = channel.models as string[]
    const modelId = input.modelId ?? (channel.id === this.getConfig().channelId ? this.getConfig().modelId : undefined) ?? models[0]
    if (!modelId || !models.includes(modelId)) {
      throw new Error(describeError('WORKER_INVALID_INPUT', '该渠道不支持指定模型'))
    }
    return {
      channelId: channel.id,
      channelName: channel.name,
      provider: channel.provider,
      modelId,
      displayName: modelId,
      default: modelId === this.getConfig().modelId || modelId === models[0],
      available: channel.available,
      contextWindow: null,
      maxOutputTokens: null,
      toolCall: 'unknown',
      imageInput: 'unknown',
      reasoning: 'unknown',
      note: '系统未掌握该模型的完整能力元数据时标记为 unknown/null，不猜测。',
    }
  }

  workerCapabilities(client: WorkerClient): Record<string, unknown> {
    const config = this.getConfig()
    return {
      protocolVersion: 'worker-v2',
      capabilities: workerClientCapabilities(client),
      projects: this.listAllowedProjectsForClient(client).map((project) => project.id),
      limits: {
        maxConcurrentTasks: config.maxConcurrentTasks,
        timeoutSeconds: config.timeoutSeconds,
        maxWaitSeconds: 30,
        eventBufferPerTask: 500,
      },
      policies: {
        approvalPolicy: config.approvalPolicy,
        interactionPolicy: config.interactionPolicy,
        allowFileWrite: config.allowFileWrite,
        allowCommands: config.allowCommands,
        allowDirectFileWrite: config.allowDirectFileWrite,
        allowDirectCommands: config.allowDirectCommands,
      },
    }
  }

  /* -------------------------- 受控文件 / 命令 / Git ----------------------- */

  private requireDirectFileWrite(): void {
    if (!this.getConfig().allowDirectFileWrite) {
      throw new Error(describeError('WORKER_TOOL_DISABLED', '直接文件写入能力默认关闭，请在设置页显式开启'))
    }
  }

  private requireDirectCommands(): void {
    const config = this.getConfig()
    if (!config.allowDirectCommands || !config.allowCommands) {
      throw new Error(describeError('WORKER_TOOL_DISABLED', '直接命令执行能力默认关闭，请在设置页显式开启'))
    }
  }

  /** 请求本地用户确认一项敏感外部工具操作；拒绝或超时即抛错。 */
  async confirmAction(
    client: WorkerClient,
    toolName: string,
    detail: string,
    title: string,
    projectId?: string,
  ): Promise<void> {
    const approve = this.deps.interactions.requestExternalApproval
    if (!approve) {
      throw new Error(describeError('WORKER_TOOL_DISABLED', '审批通道不可用，敏感操作已拒绝'))
    }
    const task = projectId
      ? this.deps.tasks.list().find((item) => item.projectId === projectId)
      : undefined
    const answer = await approve({
      sessionId: task?.sessionId ?? `worker-tool-${projectId ?? client.id}`,
      runId: task?.runId ?? `worker-tool-${client.id}`,
      toolName,
      command: detail.slice(0, 1000),
      cwd: projectId ? this.resolveProjectRootForAudit(projectId) : '',
      signature: `worker:${toolName}:${projectId ?? 'global'}:${detail.slice(0, 200)}`,
      rule: { id: 'worker-destructive', title, reason: '外部控制端请求执行影响不可逆或高风险的受控操作' },
      preview: [detail.slice(0, 500)],
      timeoutMs: 120_000,
    })
    if (answer.decision !== 'once') {
      this.audit.append({
        clientId: client.id,
        action: toolName,
        ...(projectId ? { projectId } : {}),
        target: detail.slice(0, 200),
        result: 'denied',
        detail: '本地用户拒绝或审批超时',
      })
      throw new Error(describeError('WORKER_FORBIDDEN', '本地用户拒绝或审批超时'))
    }
  }

  private async confirmDestructive(
    client: WorkerClient,
    projectId: string,
    toolName: string,
    detail: string,
    title: string,
  ): Promise<void> {
    await this.confirmAction(client, toolName, detail, title, projectId)
  }

  private resolveProjectRootForAudit(projectId: string): string {
    const project = this.deps.store.getProject(projectId)
    return project ? workspaceRootOf(project) : ''
  }

  private auditOp(
    client: WorkerClient,
    action: string,
    projectId: string | undefined,
    target: string | undefined,
    run: () => unknown,
  ): unknown {
    try {
      const result = run()
      this.audit.append({
        clientId: client.id,
        action,
        ...(projectId ? { projectId } : {}),
        ...(target ? { target } : {}),
        result: 'ok',
      })
      return result
    } catch (error) {
      this.audit.append({
        clientId: client.id,
        action,
        ...(projectId ? { projectId } : {}),
        ...(target ? { target } : {}),
        result: error instanceof Error && error.message.startsWith('WORKER_FORBIDDEN') ? 'denied' : 'error',
        detail: errorMessage(error),
      })
      throw error
    }
  }

  async runFileTool(client: WorkerClient, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const projectId = this.requireString(args.projectId, 'projectId')
    this.assertClientProject(client, projectId)
    if (['write_file', 'apply_patch', 'create_directory', 'move_file', 'delete_file', 'rollback_file'].includes(tool)) {
      this.assertClientProjectWritable(client, projectId)
    }
    const path = typeof args.path === 'string' ? args.path : ''
    switch (tool) {
      case 'list_files':
        return this.auditOp(client, tool, projectId, path || '.', () =>
          this.fs.listFiles(projectId, {
            ...(path ? { path } : {}),
            ...(typeof args.depth === 'number' ? { depth: args.depth } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          }),
        ) as Record<string, unknown>
      case 'read_file':
        return this.auditOp(client, tool, projectId, path, () =>
          this.fs.readFile(projectId, {
            path,
            ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          }),
        ) as Record<string, unknown>
      case 'search_files':
        return this.auditOp(client, tool, projectId, path || '.', () =>
          this.fs.searchFiles(projectId, {
            query: this.requireString(args.query, 'query'),
            ...(path ? { path } : {}),
            ...(typeof args.maxResults === 'number' ? { maxResults: args.maxResults } : {}),
            ...(args.ignoreCase === true ? { ignoreCase: true } : {}),
          }),
        ) as Record<string, unknown>
      case 'get_file_info':
        return this.auditOp(client, tool, projectId, path, () => this.fs.fileInfo(projectId, path)) as Record<string, unknown>
      case 'write_file': {
        this.requireDirectFileWrite()
        const content = typeof args.content === 'string' ? args.content : ''
        if (content.length > 2 * 1024 * 1024) throw new Error('WORKER_INVALID_INPUT: content 过大')
        const result = this.auditOp(client, tool, projectId, path, () =>
          this.fs.writeFile(projectId, {
            path,
            content,
            ...(typeof args.expectedSha256 === 'string' ? { expectedSha256: args.expectedSha256 } : {}),
          }),
        ) as Record<string, unknown>
        this.recordStandaloneEvent('file.change', { path, ...result }, {})
        return result
      }
      case 'apply_patch': {
        this.requireDirectFileWrite()
        const result = this.auditOp(client, tool, projectId, path, () =>
          this.fs.applyPatch(projectId, {
            path,
            ...(typeof args.oldText === 'string' ? { oldText: args.oldText } : {}),
            ...(typeof args.newText === 'string' ? { newText: args.newText } : {}),
            ...(Array.isArray(args.edits)
              ? {
                  edits: (args.edits as unknown[])
                    .filter((edit): edit is { oldText: string; newText: string } => {
                      const item = edit as Record<string, unknown>
                      return typeof item?.oldText === 'string' && typeof item?.newText === 'string'
                    })
                    .map((edit) => ({ oldText: edit.oldText, newText: edit.newText })),
                }
              : {}),
            ...(typeof args.expectedSha256 === 'string' ? { expectedSha256: args.expectedSha256 } : {}),
          }),
        ) as Record<string, unknown>
        this.recordStandaloneEvent('file.change', { path, ...result }, {})
        return result
      }
      case 'create_directory': {
        this.requireDirectFileWrite()
        return this.auditOp(client, tool, projectId, path, () =>
          this.fs.createDirectory(projectId, path),
        ) as Record<string, unknown>
      }
      case 'move_file': {
        this.requireDirectFileWrite()
        await this.confirmDestructive(client, projectId, tool, `${path} → ${String(args.to ?? '')}`, '移动文件')
        return this.auditOp(client, tool, projectId, path, () =>
          this.fs.moveFile(projectId, path, this.requireString(args.to, 'to')),
        ) as Record<string, unknown>
      }
      case 'delete_file': {
        this.requireDirectFileWrite()
        await this.confirmDestructive(client, projectId, tool, path, '删除文件/目录')
        return this.auditOp(client, tool, projectId, path, () =>
          this.fs.deleteFile(projectId, path, args.recursive === true),
        ) as Record<string, unknown>
      }
      case 'rollback_file': {
        this.requireDirectFileWrite()
        const backupId = this.requireString(args.backupId, 'backupId')
        return this.auditOp(client, tool, projectId, backupId, () =>
          this.fs.rollback(projectId, backupId),
        ) as Record<string, unknown>
      }
      default:
        throw new Error(describeError('WORKER_INVALID_INPUT', `未知文件工具：${tool}`))
    }
  }

  private requireString(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(describeError('WORKER_INVALID_INPUT', `${label} 不能为空`))
    }
    return value.trim()
  }

  async runCommandTool(client: WorkerClient, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const projectId = this.requireString(args.projectId, 'projectId')
    this.assertClientProject(client, projectId)
    this.requireDirectCommands()
    if (tool === 'get_command_output') {
      const jobId = this.requireString(args.jobId, 'jobId')
      const job = this.commands.get(jobId)
      if (!job || job.projectId !== projectId) throw new Error('WORKER_TASK_NOT_FOUND: 命令不存在')
      return this.commands.output(jobId, typeof args.offset === 'number' ? args.offset : 0)
    }
    if (tool === 'cancel_command') {
      const jobId = this.requireString(args.jobId, 'jobId')
      const job = this.commands.get(jobId)
      if (!job || job.projectId !== projectId) throw new Error('WORKER_TASK_NOT_FOUND: 命令不存在')
      const result = this.auditOp(client, tool, projectId, jobId, () => this.commands.cancel(jobId)) as Record<string, unknown>
      return result
    }
    this.assertClientProjectWritable(client, projectId)
    const command = this.requireString(args.command, 'command')
    const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.'
    const root = this.resolveProjectRootForAudit(projectId)
    const resolvedCwd = resolveProjectPath(root, cwd)
    const assessment = assessCommand(command, { cwd: resolvedCwd, workspaceRoots: [root] })
    if (assessment.verdict === 'deny') {
      this.audit.append({
        clientId: client.id,
        action: 'execute_command',
        projectId,
        target: command.slice(0, 200),
        result: 'denied',
        detail: assessment.primary?.rule.title ?? '高风险命令',
      })
      throw new Error(describeError('WORKER_FORBIDDEN', `命令被安全策略拒绝：${assessment.primary?.rule.title ?? '高风险操作'}`))
    }
    if (assessment.verdict === 'ask') {
      await this.confirmDestructive(
        client,
        projectId,
        'execute_command',
        command,
        `执行高风险命令：${assessment.primary?.rule.title ?? '需要确认'}`,
      )
    }
    try {
      const job = await this.commands.execute(
        projectId,
        {
          command,
          ...(cwd ? { cwd } : {}),
          ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds: args.timeoutSeconds } : {}),
          ...(typeof args.waitSeconds === 'number' ? { waitSeconds: args.waitSeconds } : {}),
        },
        {
          onOutput: (current, chunk) => {
            this.recordStandaloneEvent('command.output', {
              jobId: current.id,
              command: current.command,
              chunk,
            })
          },
          onEnd: (current) => {
            this.recordStandaloneEvent('command.end', {
              jobId: current.id,
              exitCode: current.exitCode,
              status: current.status,
            })
          },
        },
      )
      this.audit.append({
        clientId: client.id,
        action: 'execute_command',
        projectId,
        target: command.slice(0, 200),
        result: 'ok',
        detail: `job=${job.id} status=${job.status} exit=${job.exitCode ?? 'running'}`,
      })
      return {
        jobId: job.id,
        status: job.status,
        exitCode: job.exitCode,
        output: job.output.slice(0, 8000),
        ...(job.output.length > 8000 ? { nextOffset: 8000 } : {}),
        done: job.status !== 'running',
        ...(job.status === 'running'
          ? {
              nextCall: {
                name: 'get_command_output',
                arguments: { projectId, jobId: job.id, offset: job.output.length },
              },
            }
          : {}),
      }
    } catch (error) {
      this.audit.append({
        clientId: client.id,
        action: 'execute_command',
        projectId,
        target: command.slice(0, 200),
        result: 'error',
        detail: errorMessage(error),
      })
      throw error
    }
  }

  async runGitTool(client: WorkerClient, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.gitTools) throw new Error(describeError('WORKER_TOOL_DISABLED', 'Git 服务不可用'))
    const projectId = this.requireString(args.projectId, 'projectId')
    this.assertClientProject(client, projectId)
    if (!['git_status', 'git_diff', 'git_log', 'git_show', 'git_list_branches'].includes(tool)) {
      this.assertClientProjectWritable(client, projectId)
    }
    const root = this.resolveProjectRootForAudit(projectId)
    const wrap = (fn: () => Promise<unknown>): Promise<Record<string, unknown>> =>
      (async () => {
        try {
          const result = await fn()
          this.audit.append({ clientId: client.id, action: tool, projectId, result: 'ok' })
          return result as Record<string, unknown>
        } catch (error) {
          this.audit.append({
            clientId: client.id,
            action: tool,
            projectId,
            result: 'error',
            detail: errorMessage(error),
          })
          throw error
        }
      })()
    switch (tool) {
      case 'git_status':
        return wrap(() => this.gitTools!.status(root))
      case 'git_diff':
        return wrap(() => this.gitTools!.diff(root, { path: this.requireString(args.path, 'path'), staged: args.staged === true }))
      case 'git_log':
        return wrap(() => this.gitTools!.log(root, typeof args.limit === 'number' ? args.limit : 20, args.allBranches === true))
      case 'git_show':
        return wrap(() => this.gitTools!.show(root, this.requireString(args.commit, 'commit')))
      case 'git_list_branches':
        return wrap(() => this.gitTools!.branches(root))
      case 'git_create_branch':
        return wrap(() => this.gitTools!.createBranch(root, this.requireString(args.name, 'name'), typeof args.from === 'string' ? args.from : undefined))
      case 'git_switch_branch':
        return wrap(() => this.gitTools!.switchBranch(root, this.requireString(args.name, 'name')))
      case 'git_stage':
        return wrap(() => this.gitTools!.stage(root, args.paths))
      case 'git_unstage':
        return wrap(() => this.gitTools!.unstage(root, args.paths))
      case 'git_commit': {
        if (!Array.isArray(args.paths) || args.paths.length === 0) {
          throw new Error('WORKER_INVALID_INPUT: git_commit 需要显式 paths，禁止提交整个工作区')
        }
        return wrap(() =>
          this.gitTools!.commit(root, {
            message: this.requireString(args.message, 'message'),
            paths: args.paths,
            ...(args.amend === true ? { amend: true } : {}),
            ...(args.signOff === true ? { signOff: true } : {}),
          }),
        )
      }
      case 'git_restore': {
        const paths = Array.isArray(args.paths) ? args.paths.join(', ') : ''
        await this.confirmDestructive(client, projectId, tool, `还原 ${paths}`, '还原工作区改动')
        return wrap(() => this.gitTools!.restore(root, args.paths, args.staged === true))
      }
      case 'git_revert': {
        const paths = Array.isArray(args.paths) ? args.paths.join(', ') : ''
        await this.confirmDestructive(
          client,
          projectId,
          tool,
          `回退 ${paths} 到 ${String(args.commit ?? '')}`,
          '回退文件到历史提交',
        )
        return wrap(() =>
          this.gitTools!.revert(root, {
            commit: this.requireString(args.commit, 'commit'),
            paths: args.paths,
          }),
        )
      }
      default:
        throw new Error(describeError('WORKER_INVALID_INPUT', `未知 Git 工具：${tool}`))
    }
  }

  /* ------------------------- 项目 / 插件 / 技能管理 ----------------------- */

  listProjectGrants(client: WorkerClient): Record<string, unknown> {
    const config = this.getConfig()
    return {
      projects: this.deps.store.listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        root: workspaceRootOf(project),
        globallyAllowed: config.allowedProjectIds.includes(project.id),
        clientAllowed: !client.projectIds || client.projectIds.includes(project.id),
        available: this.projectAllowedForClient(client, project.id),
      })),
      pendingRequests: this.deps.configStore
        .listProjectRequests()
        .filter((request) => request.clientId === client.id && request.status === 'pending'),
      allowOrdinarySessions: client.allowOrdinarySessions === true,
    }
  }

  getProjectInfo(client: WorkerClient, projectId: string): Record<string, unknown> {
    this.assertClientProject(client, projectId)
    const project = this.deps.store.getProject(projectId)!
    return {
      id: project.id,
      name: project.name,
      root: workspaceRootOf(project),
      allowed: true,
      skillRefs: project.skillRefs ?? [],
      linkedRoots: (project.linkedRoots ?? []).map((link) => ({
        id: link.id,
        name: link.name,
        path: link.path,
        kind: link.kind,
        mode: link.mode,
      })),
    }
  }

  adminTools(): WorkerAdminTools {
    return this.admin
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
