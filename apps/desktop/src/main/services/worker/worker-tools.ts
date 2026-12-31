import { setTimeout as delay } from 'node:timers/promises'
import {
  WORKER_CAPABILITIES,
  WORKER_EVENT_TYPES,
  WORKER_TASK_STATUS_LABELS,
  isTerminalWorkerStatus,
  workerClientCapabilities,
  workerClientHasCapability,
  type WorkerCapability,
  type WorkerClient,
  type WorkerEventType,
  type WorkerTask,
} from '@nioma/protocol'
import type { WorkerService } from './worker-service'

export interface WorkerToolDefinition {
  name: string
  description: string
  /** 所需能力；缺省表示任意已认证客户端可调用（仍受项目范围约束）。 */
  capability?: WorkerCapability
  /** 满足任一能力即可（用于列表 / 查询类工具）。 */
  anyOf?: WorkerCapability[]
  inputSchema: Record<string, unknown>
  run: (args: Record<string, unknown>, ctx: WorkerToolContext) => Promise<unknown> | unknown
}

export interface WorkerToolContext {
  service: WorkerService
  client: WorkerClient
  connected: () => boolean
  authorized: () => boolean
  signal?: AbortSignal
}

type UnknownRecord = Record<string, unknown>

const waitSeconds = {
  type: 'integer',
  minimum: 0,
  maximum: 30,
  description: '单次服务端等待秒数（0-30）。创建/追加/重试默认 20，查询默认 0。',
}

const taskSelector = {
  taskId: { type: 'string', description: '外部任务 ID，与 sessionId 至少提供一个' },
  sessionId: { type: 'string', description: '外部任务对应的会话 ID' },
}

/** 控制端自报的来源名/缩写：仅用于桌面端会话标签与「XX 下发」标注。 */
const sourceLabel = {
  type: 'string',
  description:
    '可选：你自己的名字或缩写（≤12 字，如 codex / claude / cursor / 手机），用于桌面端标识任务来源；不传时按接入客户端名称，仍为空则显示「外部」。',
}

function asArgs(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function requireStr(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} 不能为空`)
  return value.trim()
}

function taskEventTypes(value: unknown): WorkerEventType[] | undefined {
  if (!Array.isArray(value)) return undefined
  const list = value.filter((item): item is WorkerEventType =>
    typeof item === 'string' && (WORKER_EVENT_TYPES as readonly string[]).includes(item),
  )
  return list.length > 0 ? list : undefined
}

export function summarizeTask(task: WorkerTask): UnknownRecord {
  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.input.title,
    status: task.status,
    statusLabel: WORKER_TASK_STATUS_LABELS[task.status],
    attempt: task.attempt,
    runId: task.runId ?? null,
    mode: task.input.mode ?? 'write',
    priority: task.input.priority ?? 'normal',
    sessionId: task.sessionId ?? null,
    createdAt: task.createdAt,
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.pausedAt !== undefined ? { pausedAt: task.pausedAt } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.awaitingApproval ? { awaitingApproval: task.awaitingApproval } : {}),
    progress: task.progress ?? {},
    ...(task.checkpoint ? { hasCheckpoint: true } : {}),
  }
}

function replyFor(
  service: WorkerService,
  task: WorkerTask,
  options: { runId?: string; offset?: number },
): UnknownRecord | undefined {
  const offset = Math.max(Math.floor(options.offset ?? 0), 0)
  const runId = options.runId ?? task.runId
  const turns = service.externalTurns(task)
  const turn = runId ? turns.find((item) => item.id === runId) : turns.at(-1)
  const resultText = !turn && !options.runId ? task.result?.summary : undefined
  const text = turn?.text ?? resultText
  if (text === undefined) return undefined
  const end = offset + 6000
  return {
    text: text.slice(offset, end),
    offset,
    totalLength: text.length,
    status: turn?.status ?? task.status,
    ...(end < text.length ? { nextOffset: end } : {}),
    ...(runId && turn ? { runId } : {}),
  }
}

function waitingKind(task: WorkerTask): boolean {
  return (
    task.status === 'waiting_approval' ||
    task.status === 'waiting_input' ||
    task.status === 'paused' ||
    isTerminalWorkerStatus(task.status)
  )
}

/** 轮询等待任务进入终态、暂停或需要人工/控制端处理；单次等待不是任务超时。 */
async function pollTask(
  ctx: WorkerToolContext,
  taskId: string,
  seconds: number,
): Promise<WorkerTask> {
  let task = ctx.service.getTask(taskId)
  const deadline = Date.now() + seconds * 1000
  while (!waitingKind(task) && Date.now() < deadline) {
    await delay(Math.min(200, Math.max(1, deadline - Date.now())))
    if (!ctx.connected()) throw new Error('等待已中断')
    if (!ctx.authorized()) throw new Error('外部接管已关闭或凭据已撤销')
    task = ctx.service.getTask(taskId)
  }
  return task
}

function resultPayload(
  service: WorkerService,
  task: WorkerTask,
  options: { runId?: string; offset?: number } = {},
): UnknownRecord {
  const base = summarizeTask(task)
  const reply = replyFor(service, task, options)
  const terminal = isTerminalWorkerStatus(task.status)
  const payload: UnknownRecord = {
    ...base,
    ...(reply ? { reply } : {}),
    ...(task.result
      ? {
          summary: task.result.summary,
          changedFiles: task.result.changedFiles,
          verification: task.result.verification,
          durationSeconds: task.result.durationSeconds,
          ...(task.result.usage ? { usage: task.result.usage } : {}),
          ...(task.result.delivery ? { deliverables: task.result.delivery } : {}),
          ...(task.result.outcome ? { outcome: task.result.outcome } : {}),
        }
      : {}),
  }
  if (terminal) return payload
  if (task.status === 'paused') {
    return {
      ...payload,
      message: '任务已暂停，可用 resume_task 从检查点继续，或 get_task_checkpoint 查看进度。',
    }
  }
  if (task.status === 'waiting_approval' || task.status === 'waiting_input') {
    return {
      ...payload,
      message:
        task.status === 'waiting_approval'
          ? '任务等待审批：有权限时用 list_pending_interactions 查看并审批，否则提醒用户在 Nioma 处理。'
          : '任务等待回答：有权限时用 list_pending_interactions 与 answer_question 处理，否则提醒用户在 Nioma 处理。',
    }
  }
  return {
    ...payload,
    message: '任务仍在执行，请在当前轮立即调用 nextCall，直到终态、暂停或需要交互。不要重复下发。',
    nextCall: { name: 'wait_task', arguments: { taskId: task.id, waitSeconds: 20 } },
  }
}

function taskRef(args: Record<string, unknown>): { taskId: string; sessionId: string } {
  return { taskId: str(args.taskId), sessionId: str(args.sessionId) }
}

const noArgs = { type: 'object', properties: {}, additionalProperties: false }

function projectArg(): Record<string, unknown> {
  return { type: 'string', description: '已授权的项目 ID' }
}

export const WORKER_TOOLS: WorkerToolDefinition[] = [
  /* ------------------------------ 基础信息 ------------------------------ */
  {
    name: 'list_projects',
    description: '列出当前客户端可访问、已授权给外部接管的 Nioma 项目。',
    inputSchema: noArgs,
    run: (_, ctx) => ({ projects: ctx.service.listAllowedProjectsForClient(ctx.client) }),
  },
  {
    name: 'list_workers',
    description: '查看默认模型、并发上限、队列长度、审批与交互策略。',
    inputSchema: noArgs,
    run: (_, ctx) => {
      const snapshot = ctx.service.snapshot()
      return {
        running: snapshot.running,
        defaultChannelId: snapshot.config.channelId ?? null,
        defaultModelId: snapshot.config.modelId ?? null,
        approvalPolicy: snapshot.config.approvalPolicy,
        interactionPolicy: snapshot.config.interactionPolicy,
        allowFileWrite: snapshot.config.allowFileWrite,
        allowCommands: snapshot.config.allowCommands,
        allowExternalMcp: snapshot.config.allowExternalMcp,
        allowDirectFileWrite: snapshot.config.allowDirectFileWrite,
        allowDirectCommands: snapshot.config.allowDirectCommands,
        queue: snapshot.queue,
        capabilities: workerClientCapabilities(ctx.client),
      }
    },
  },
  {
    name: 'get_worker_capabilities',
    description: '查询服务协议版本、当前 Token 的能力授权、项目范围与限制。',
    inputSchema: noArgs,
    run: (_, ctx) => ctx.service.workerCapabilities(ctx.client),
  },

  /* -------------------------------- 任务 -------------------------------- */
  {
    name: 'create_task',
    description:
      '向 Nioma 下发开发任务。默认服务端等待 20 秒；未结束时返回 nextCall，请立即按 nextCall 继续等待，不要重复创建。',
    capability: 'task.create',
    inputSchema: {
      type: 'object',
      properties: {
        waitSeconds,
        projectId: { type: 'string', description: 'list_projects 返回的项目 id' },
        title: { type: 'string', description: '任务标题（≤120 字）' },
        description: { type: 'string', description: '任务描述：目标、上下文与约束' },
        acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: '验收标准（可选）' },
        channelId: { type: 'string', description: '可选：指定渠道（需可用）' },
        modelId: { type: 'string', description: '可选：指定模型（需属于该渠道）' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        mode: { type: 'string', enum: ['write', 'readonly'] },
        timeoutSeconds: { type: 'number' },
        sourceLabel,
      },
      required: ['projectId', 'title', 'description'],
    },
    run: async (args, ctx) => {
      ctx.service.assertClientProject(ctx.client, str(args.projectId))
      const seconds = parseWait(args.waitSeconds, 20)
      const task = ctx.service.createTask(
        args,
        ctx.service.sourceLabelForClient(ctx.client, args.sourceLabel),
      )
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const finalTask = seconds > 0 ? await pollTask(ctx, task.id, seconds) : ctx.service.getTask(task.id)
      return resultPayload(ctx.service, finalTask)
    },
  },
  {
    name: 'list_tasks',
    description: '列出当前客户端有权访问的外部任务及状态。',
    capability: 'task.read',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '按状态筛选' },
        projectId: { type: 'string', description: '按项目筛选' },
        limit: { type: 'number', description: '最多返回条数（默认 50，上限 100）' },
      },
    },
    run: (args, ctx) => {
      const projectId = str(args.projectId)
      if (projectId) ctx.service.assertClientProject(ctx.client, projectId)
      const tasks = ctx.service
        .listTasks({
          ...(typeof args.status === 'string' && args.status ? { status: args.status } : {}),
          ...(projectId ? { projectId } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
        .filter((task) => ctx.service.projectAllowedForClient(ctx.client, task.projectId))
        .map(summarizeTask)
      return { tasks }
    },
  },
  {
    name: 'get_task',
    description: '查询单个任务状态、进度、检查点、待审批项、失败原因与历史轮次。',
    capability: 'task.read',
    inputSchema: {
      type: 'object',
      properties: { ...taskSelector, includeHistory: { type: 'boolean' } },
    },
    run: (args, ctx) => {
      const task = ctx.service.resolveExternalTask(str(args.taskId), str(args.sessionId))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return {
        ...summarizeTask(task),
        description: task.input.description,
        ...(task.input.acceptanceCriteria ? { acceptanceCriteria: task.input.acceptanceCriteria } : {}),
        messages: task.messages.length,
        ...(args.includeHistory === true
          ? { runs: ctx.service.externalTurns(task).map(({ id, status }) => ({ runId: id, status })) }
          : {}),
        ...(task.result ? { result: task.result } : {}),
        ...(task.checkpoint ? { checkpoint: task.checkpoint } : {}),
      }
    },
  },
  {
    name: 'get_task_result',
    description:
      '获取任务回复（支持 offset 分页）与结构化结果：摘要、变更文件、验证、交付物、Token 用量、耗时与错误。未完成时返回状态与 nextCall。',
    capability: 'task.read',
    inputSchema: {
      type: 'object',
      properties: {
        ...taskSelector,
        waitSeconds,
        runId: { type: 'string', description: '历史轮次 ID（从 get_task(includeHistory=true) 获取）' },
        offset: { type: 'integer', minimum: 0, description: '回复分页偏移' },
      },
    },
    run: async (args, ctx) => {
      const ref = taskRef(args)
      let task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const seconds = parseWait(args.waitSeconds, 0)
      const runId = str(args.runId) || undefined
      if (runId && runId !== task.runId) {
        const turn = ctx.service.externalTurns(task).find((item) => item.id === runId)
        if (!turn) throw new Error('未找到该任务的外部执行轮次')
        return resultPayload(ctx.service, task, { runId, offset: num(args.offset) ?? 0 })
      }
      if (seconds > 0 && !waitingKind(task)) task = await pollTask(ctx, task.id, seconds)
      return resultPayload(ctx.service, task, {
        ...(runId ? { runId } : {}),
        offset: num(args.offset) ?? 0,
      })
    },
  },
  {
    name: 'get_changes',
    description: '获取任务最近一轮的代码变更详情（文件、增删行数与 diff），供控制端审查。',
    capability: 'task.read',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
    run: (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return ctx.service.getChanges(task.id)
    },
  },
  {
    name: 'send_message',
    description:
      '追加要求或返工：运行中排到本轮之后执行，已结束任务会重新排队。默认等待 20 秒并返回 nextCall。',
    capability: 'task.control',
    inputSchema: {
      type: 'object',
      properties: { ...taskSelector, waitSeconds, content: { type: 'string', description: '补充要求或返工意见' } },
      required: ['content'],
    },
    run: async (args, ctx) => {
      const ref = taskRef(args)
      const task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const updated = ctx.service.sendMessage(task.id, args.content)
      const targetAttempt = task.attempt + 1
      const seconds = parseWait(args.waitSeconds, 20)
      const finalTask = seconds > 0 ? await pollTask(ctx, updated.id, seconds) : ctx.service.getTask(updated.id)
      return { ...resultPayload(ctx.service, finalTask), targetAttempt }
    },
  },
  {
    name: 'cancel_task',
    description: '取消排队中或执行中的任务。',
    capability: 'task.control',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    run: (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const cancelled = ctx.service.cancelTask(task.id)
      return { taskId: cancelled.id, status: cancelled.status }
    },
  },
  {
    name: 'retry_task',
    description: '对已结束的任务按原输入重新执行一次尝试（同一会话继续）。默认等待 20 秒。',
    capability: 'task.control',
    inputSchema: { type: 'object', properties: { waitSeconds, taskId: { type: 'string' } }, required: ['taskId'] },
    run: async (args, ctx) => {
      const seconds = parseWait(args.waitSeconds, 20)
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const retried = ctx.service.retryTask(task.id)
      const finalTask = seconds > 0 ? await pollTask(ctx, retried.id, seconds) : ctx.service.getTask(retried.id)
      return resultPayload(ctx.service, finalTask)
    },
  },
  {
    name: 'report_progress',
    description: '为运行中的任务上报阶段性进度对象（随后继续等待）。',
    capability: 'task.control',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        progress: { type: 'object', description: '进度信息，例如 { stage, percent, note }' },
      },
      required: ['taskId', 'progress'],
    },
    run: (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return summarizeTask(ctx.service.reportProgress(task.id, asArgs(args.progress)))
    },
  },

  /* ---------------------------- 事件 / 日志 / 等待 ---------------------------- */
  {
    name: 'watch_task',
    description:
      '按 cursor（after）增量读取任务实时事件，可长轮询等待指定秒数。支持断线重连与 Last-Event-ID 去重。',
    capability: 'task.observe',
    inputSchema: {
      type: 'object',
      properties: {
        ...taskSelector,
        after: { type: 'integer', minimum: 0, description: '上次返回的 nextCursor' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        waitSeconds,
        types: { type: 'array', items: { type: 'string' } },
      },
    },
    run: async (args, ctx) => {
      const ref = taskRef(args)
      const task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const after = num(args.after) ?? 0
      const seconds = parseWait(args.waitSeconds, 20)
      const page =
        seconds > 0
          ? await ctx.service.waitTaskEvents(
              task.id,
              {
                after,
                ...(num(args.limit) ? { limit: num(args.limit) } : {}),
                ...(taskEventTypes(args.types) ? { types: taskEventTypes(args.types) } : {}),
                waitSeconds: seconds,
              },
              ctx.signal,
            )
          : ctx.service.taskEvents(task.id, {
              after,
              ...(num(args.limit) ? { limit: num(args.limit) } : {}),
              ...(taskEventTypes(args.types) ? { types: taskEventTypes(args.types) } : {}),
            })
      const current = ctx.service.getTask(task.id)
      return {
        ...page,
        status: current.status,
        ...(page.events.length === 0 && !waitingKind(current)
          ? { nextCall: { name: 'watch_task', arguments: { taskId: task.id, after: page.nextCursor, waitSeconds: 20 } } }
          : {}),
      }
    },
  },
  {
    name: 'get_task_events',
    description: '立即读取任务事件（支持 after 游标、类型过滤与分页）。',
    capability: 'task.observe',
    inputSchema: {
      type: 'object',
      properties: {
        ...taskSelector,
        after: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        types: { type: 'array', items: { type: 'string' } },
      },
    },
    run: (args, ctx) => {
      const ref = taskRef(args)
      const task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return ctx.service.taskEvents(task.id, {
        after: num(args.after) ?? 0,
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
        ...(taskEventTypes(args.types) ? { types: taskEventTypes(args.types) } : {}),
      })
    },
  },
  {
    name: 'get_task_logs',
    description: '读取任务执行日志（工具调用、命令输出、文件变更、错误与状态），按游标分页。',
    capability: 'task.observe',
    inputSchema: {
      type: 'object',
      properties: {
        ...taskSelector,
        after: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        level: { type: 'string', enum: ['all', 'error', 'tool', 'command', 'file'] },
      },
    },
    run: (args, ctx) => {
      const ref = taskRef(args)
      const task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const level = str(args.level) || 'all'
      const typesByLevel: Record<string, WorkerEventType[] | undefined> = {
        error: ['task.failed', 'task.timeout', 'run.error', 'interaction.requested'],
        tool: ['tool.call', 'tool.result', 'run.retry'],
        command: ['tool.call', 'command.output', 'command.end'],
        file: ['file.change'],
      }
      const page = ctx.service.taskEvents(task.id, {
        after: num(args.after) ?? 0,
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
        ...(typesByLevel[level] ? { types: typesByLevel[level] } : {}),
      })
      return {
        taskId: task.id,
        level,
        nextCursor: page.nextCursor,
        latestSequence: page.latestSequence,
        hasMore: page.hasMore,
        logs: page.events.map((event) => ({
          sequence: event.sequence,
          timestamp: event.timestamp,
          type: event.type,
          level: event.type.includes('failed') || event.type.includes('error') ? 'error' : 'info',
          message: `${event.type} ${JSON.stringify(event.payload).slice(0, 500)}`,
          payload: event.payload,
        })),
      }
    },
  },
  {
    name: 'wait_task',
    description:
      '等待任务进入终态、暂停、等待审批/回答或本次等待超时。单次等待超时不是任务超时；返回 nextCall 时立即继续调用。',
    capability: 'task.observe',
    inputSchema: {
      type: 'object',
      properties: { ...taskSelector, waitSeconds, runId: { type: 'string' }, offset: { type: 'integer', minimum: 0 } },
    },
    run: async (args, ctx) => {
      const ref = taskRef(args)
      const task = ctx.service.resolveExternalTask(ref.taskId, ref.sessionId)
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const seconds = parseWait(args.waitSeconds, 20)
      const finalTask = await pollTask(ctx, task.id, seconds)
      return resultPayload(ctx.service, finalTask, {
        ...(str(args.runId) ? { runId: str(args.runId) } : {}),
        offset: num(args.offset) ?? 0,
      })
    },
  },

  /* ---------------------------- 暂停 / 恢复 / 检查点 ---------------------------- */
  {
    name: 'pause_task',
    description: '暂停任务：排队中直接暂停；运行中在安全执行边界保存检查点后暂停。',
    capability: 'task.control',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    run: (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return summarizeTask(ctx.service.pauseTask(task.id))
    },
  },
  {
    name: 'resume_task',
    description: '从检查点恢复已暂停任务，沿用原会话与进度继续执行。',
    capability: 'task.control',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' }, waitSeconds } },
    run: async (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      const resumed = ctx.service.resumeTask(task.id)
      const seconds = parseWait(args.waitSeconds, 0)
      const finalTask = seconds > 0 ? await pollTask(ctx, resumed.id, seconds) : resumed
      return resultPayload(ctx.service, finalTask)
    },
  },
  {
    name: 'get_task_checkpoint',
    description: '查看任务暂停检查点（进度摘要、已变更文件、已执行步骤数、恢复提示）。',
    capability: 'task.read',
    inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
    run: (args, ctx) => {
      const task = ctx.service.getTask(requireStr(args, 'taskId'))
      ctx.service.assertClientProject(ctx.client, task.projectId)
      return ctx.service.getTaskCheckpoint(task.id)
    },
  },

  /* ------------------------------ 会话与历史 ------------------------------ */
  {
    name: 'list_sessions',
    description: '列出本项目下有权访问的会话（默认仅外部任务会话），支持关键词、状态与分页。',
    capability: 'session.read',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string', description: '按标题关键词筛选' },
        status: { type: 'string', enum: ['idle', 'running'] },
        workerOnly: { type: 'boolean', description: '默认 true，仅外部任务会话' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        offset: { type: 'integer', minimum: 0 },
      },
    },
    run: (args, ctx) => {
      if (str(args.projectId)) ctx.service.assertClientProject(ctx.client, str(args.projectId))
      return ctx.service.listSessions(ctx.client, {
        ...(str(args.projectId) ? { projectId: str(args.projectId) } : {}),
        ...(str(args.query) ? { query: str(args.query) } : {}),
        ...(str(args.status) ? { status: str(args.status) } : {}),
        ...(args.workerOnly === false ? { workerOnly: false } : {}),
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
        ...(num(args.offset) ? { offset: num(args.offset) } : {}),
      })
    },
  },
  {
    name: 'get_session',
    description: '查询会话详情：项目绑定、模型、任务状态与最近轮次。',
    capability: 'session.read',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
    run: (args, ctx) => ctx.service.getSessionDetail(ctx.client, requireStr(args, 'sessionId')),
  },
  {
    name: 'get_session_history',
    description: '分页读取会话完整历史轮次（用户消息、公开回复、工具调用、审批记录、文件变更、用量）。',
    capability: 'session.read',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['sessionId'],
    },
    run: (args, ctx) =>
      ctx.service.getSessionHistory(ctx.client, {
        sessionId: requireStr(args, 'sessionId'),
        ...(num(args.offset) ? { offset: num(args.offset) } : {}),
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
      }),
  },
  {
    name: 'get_turn',
    description: '获取指定轮次的完整结果：回复（支持 offset/limit 分页）、工具调用、变更、交互与错误。',
    capability: 'session.read',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        turnId: { type: 'string', description: '轮次/运行 ID' },
        runId: { type: 'string', description: 'turnId 的别名' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 20000 },
      },
      required: ['sessionId'],
    },
    run: (args, ctx) =>
      ctx.service.getTurn(ctx.client, {
        sessionId: requireStr(args, 'sessionId'),
        ...(str(args.turnId) ? { turnId: str(args.turnId) } : {}),
        ...(str(args.runId) ? { runId: str(args.runId) } : {}),
        ...(num(args.offset) ? { offset: num(args.offset) } : {}),
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
      }),
  },
  {
    name: 'get_session_messages',
    description: '分页读取会话消息（用户与模型公开回复），不含隐藏推理与系统提示词。',
    capability: 'session.read',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        offset: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['sessionId'],
    },
    run: (args, ctx) =>
      ctx.service.getSessionMessages(ctx.client, {
        sessionId: requireStr(args, 'sessionId'),
        ...(num(args.offset) ? { offset: num(args.offset) } : {}),
        ...(num(args.limit) ? { limit: num(args.limit) } : {}),
      }),
  },
  {
    name: 'continue_session',
    description: '在原会话继续对话（外部任务会话直接追加；普通会话需用户显式授权）。默认等待 20 秒。',
    capability: 'session.continue',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        content: { type: 'string' },
        sourceLabel,
        waitSeconds,
      },
      required: ['sessionId', 'content'],
    },
    run: async (args, ctx) => {
      const task = ctx.service.continueSession(ctx.client, {
        sessionId: requireStr(args, 'sessionId'),
        content: str(args.content),
        ...(str(args.sourceLabel) ? { sourceLabel: str(args.sourceLabel) } : {}),
      })
      const seconds = parseWait(args.waitSeconds, 20)
      const finalTask = seconds > 0 ? await pollTask(ctx, task.id, seconds) : task
      return resultPayload(ctx.service, finalTask)
    },
  },

  /* ------------------------------ 远程交互 ------------------------------ */
  {
    name: 'list_pending_interactions',
    description: '列出当前客户端可处理的待审批/待回答/待确认方案交互。',
    anyOf: ['interaction.answer', 'interaction.approve'],
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' }, sessionId: { type: 'string' } },
    },
    run: (args, ctx) =>
      ({
        interactions: ctx.service.listPendingInteractions(ctx.client, {
          ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}),
          ...(str(args.sessionId) ? { sessionId: str(args.sessionId) } : {}),
        }),
      }),
  },
  {
    name: 'get_interaction',
    description: '查询单个待处理交互的详情（任务绑定、类型、操作内容与剩余超时）。',
    anyOf: ['interaction.answer', 'interaction.approve'],
    inputSchema: {
      type: 'object',
      properties: { interactionId: { type: 'string' } },
      required: ['interactionId'],
    },
    run: (args, ctx) => ctx.service.getInteraction(ctx.client, requireStr(args, 'interactionId')),
  },
  {
    name: 'approve_action',
    description: '批准一次待处理的操作审批；只生效一次，重复/过期/跨任务审批会被拒绝。',
    capability: 'interaction.approve',
    inputSchema: {
      type: 'object',
      properties: { interactionId: { type: 'string' }, taskId: { type: 'string' } },
      required: ['interactionId'],
    },
    run: (args, ctx) =>
      ctx.service.respondInteraction(
        ctx.client,
        requireStr(args, 'interactionId'),
        'approval',
        { decision: 'once' },
        { ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}), source: 'controller' },
      ),
  },
  {
    name: 'reject_action',
    description: '拒绝一次待处理的操作审批，可附带原因。',
    capability: 'interaction.approve',
    inputSchema: {
      type: 'object',
      properties: {
        interactionId: { type: 'string' },
        taskId: { type: 'string' },
        feedback: { type: 'string' },
      },
      required: ['interactionId'],
    },
    run: (args, ctx) =>
      ctx.service.respondInteraction(
        ctx.client,
        requireStr(args, 'interactionId'),
        'approval',
        { decision: 'deny', ...(str(args.feedback) ? { feedback: str(args.feedback) } : {}) },
        { ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}), source: 'controller' },
      ),
  },
  {
    name: 'answer_question',
    description: '回答 Agent 的主动提问：answers 为二维字符串数组（与问题一一对应，可含选项与自由文本）。',
    capability: 'interaction.answer',
    inputSchema: {
      type: 'object',
      properties: {
        interactionId: { type: 'string' },
        taskId: { type: 'string' },
        answers: {
          type: 'array',
          items: { type: 'array', items: { type: 'string' } },
          description: '每个问题对应的答案数组',
        },
      },
      required: ['interactionId', 'answers'],
    },
    run: (args, ctx) =>
      ctx.service.respondInteraction(
        ctx.client,
        requireStr(args, 'interactionId'),
        'ask_user',
        { answers: args.answers },
        { ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}), source: 'controller' },
      ),
  },
  {
    name: 'approve_plan',
    description: '批准 Agent 提交的执行方案。',
    capability: 'interaction.approve',
    inputSchema: {
      type: 'object',
      properties: { interactionId: { type: 'string' }, taskId: { type: 'string' } },
      required: ['interactionId'],
    },
    run: (args, ctx) =>
      ctx.service.respondInteraction(
        ctx.client,
        requireStr(args, 'interactionId'),
        'plan',
        { decision: 'approve' },
        { ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}), source: 'controller' },
      ),
  },
  {
    name: 'reject_plan',
    description: '拒绝方案并要求修改，feedback 会回给模型重新提交。',
    capability: 'interaction.approve',
    inputSchema: {
      type: 'object',
      properties: {
        interactionId: { type: 'string' },
        taskId: { type: 'string' },
        feedback: { type: 'string' },
      },
      required: ['interactionId'],
    },
    run: (args, ctx) =>
      ctx.service.respondInteraction(
        ctx.client,
        requireStr(args, 'interactionId'),
        'plan',
        { decision: 'reject', ...(str(args.feedback) ? { feedback: str(args.feedback) } : {}) },
        { ...(str(args.taskId) ? { taskId: str(args.taskId) } : {}), source: 'controller' },
      ),
  },

  /* ------------------------------ 模型与渠道 ------------------------------ */
  {
    name: 'list_channels',
    description: '列出已配置渠道（ID、名称、服务类型、模型列表、可用状态与默认渠道），不返回密钥。',
    capability: 'model.read',
    inputSchema: noArgs,
    run: (_, ctx) => ({ channels: ctx.service.listChannels(ctx.client) }),
  },
  {
    name: 'list_models',
    description: '列出可用模型及系统已知能力；未知能力明确标记 unknown/null。',
    capability: 'model.read',
    inputSchema: noArgs,
    run: (_, ctx) => ({ models: ctx.service.listModels(ctx.client) }),
  },
  {
    name: 'get_model_info',
    description: '查询指定渠道/模型的详细信息与可用性，不返回 API Key。',
    capability: 'model.read',
    inputSchema: {
      type: 'object',
      properties: { channelId: { type: 'string' }, modelId: { type: 'string' } },
    },
    run: (args, ctx) =>
      ctx.service.getModelInfo(ctx.client, {
        ...(str(args.channelId) ? { channelId: str(args.channelId) } : {}),
        ...(str(args.modelId) ? { modelId: str(args.modelId) } : {}),
      }),
  },

  /* ------------------------------ 受控文件工具 ------------------------------ */
  ...fileTool('list_files', '列出项目目录内容（受限深度与条数）。', 'file.read', {
    projectId: projectArg(),
    path: { type: 'string', description: '项目内相对路径，默认根目录' },
    depth: { type: 'number' },
    limit: { type: 'number' },
  }),
  ...fileTool('read_file', '读取项目文件文本（支持行号分页与大小限制）。', 'file.read', {
    projectId: projectArg(),
    path: { type: 'string' },
    offset: { type: 'number' },
    limit: { type: 'number' },
  }),
  ...fileTool('search_files', '在项目内按文本搜索文件内容。', 'file.read', {
    projectId: projectArg(),
    query: { type: 'string' },
    path: { type: 'string' },
    maxResults: { type: 'number' },
    ignoreCase: { type: 'boolean' },
  }),
  ...fileTool('get_file_info', '获取项目内文件/目录的元信息与 sha256。', 'file.read', {
    projectId: projectArg(),
    path: { type: 'string' },
  }),
  ...fileTool('write_file', '写入项目内文件（需显式开启直接写入权限，支持 expectedSha256 版本校验与备份）。', 'file.write', {
    projectId: projectArg(),
    path: { type: 'string' },
    content: { type: 'string' },
    expectedSha256: { type: 'string' },
  }),
  ...fileTool('apply_patch', '按文本替换修改项目文件（需显式开启直接写入权限，支持版本校验）。', 'file.write', {
    projectId: projectArg(),
    path: { type: 'string' },
    oldText: { type: 'string' },
    newText: { type: 'string' },
    edits: { type: 'array', items: { type: 'object' } },
    expectedSha256: { type: 'string' },
  }),
  ...fileTool('create_directory', '在项目内创建目录（需显式开启直接写入权限）。', 'file.write', {
    projectId: projectArg(),
    path: { type: 'string' },
  }),
  ...fileTool('move_file', '移动项目内文件/目录（破坏性操作需本地审批）。', 'file.delete', {
    projectId: projectArg(),
    path: { type: 'string' },
    to: { type: 'string' },
  }),
  ...fileTool('delete_file', '删除项目内文件/目录（破坏性操作需本地审批）。', 'file.delete', {
    projectId: projectArg(),
    path: { type: 'string' },
    recursive: { type: 'boolean' },
  }),
  ...fileTool('rollback_file', '按备份 ID 回滚受控写入/补丁操作（需显式开启直接写入权限）。', 'file.write', {
    projectId: projectArg(),
    backupId: { type: 'string' },
  }),

  /* ------------------------------ 受控命令工具 ------------------------------ */
  ...commandTool('execute_command', '在项目内执行受控命令（需显式开启；支持工作目录、超时、输出分页与取消）。', {
    projectId: projectArg(),
    command: { type: 'string' },
    cwd: { type: 'string' },
    timeoutSeconds: { type: 'number' },
    waitSeconds,
  }),
  ...commandTool('get_command_output', '按偏移增量读取命令输出与退出码。', {
    projectId: projectArg(),
    jobId: { type: 'string' },
    offset: { type: 'number' },
  }),
  ...commandTool('cancel_command', '取消运行中的受控命令。', {
    projectId: projectArg(),
    jobId: { type: 'string' },
  }),

  /* -------------------------------- Git -------------------------------- */
  ...gitTool('git_status', '查看项目 Git 状态（工作区与暂存区）。', 'git.read', {
    projectId: projectArg(),
  }),
  ...gitTool('git_diff', '查看指定文件的 Diff（可指定暂存区）。', 'git.read', {
    projectId: projectArg(),
    path: { type: 'string' },
    staged: { type: 'boolean' },
  }),
  ...gitTool('git_log', '查看提交历史。', 'git.read', {
    projectId: projectArg(),
    limit: { type: 'number' },
    allBranches: { type: 'boolean' },
  }),
  ...gitTool('git_show', '查看指定提交的详情与补丁。', 'git.read', {
    projectId: projectArg(),
    commit: { type: 'string' },
  }),
  ...gitTool('git_list_branches', '列出本地分支与当前分支。', 'git.read', {
    projectId: projectArg(),
  }),
  ...gitTool('git_create_branch', '创建并切换到新分支。', 'git.write', {
    projectId: projectArg(),
    name: { type: 'string' },
    from: { type: 'string' },
  }),
  ...gitTool('git_switch_branch', '切换到已有分支。', 'git.write', {
    projectId: projectArg(),
    name: { type: 'string' },
  }),
  ...gitTool('git_stage', '暂存指定文件（必须显式 paths）。', 'git.write', {
    projectId: projectArg(),
    paths: { type: 'array', items: { type: 'string' } },
  }),
  ...gitTool('git_unstage', '取消暂存指定文件。', 'git.write', {
    projectId: projectArg(),
    paths: { type: 'array', items: { type: 'string' } },
  }),
  ...gitTool('git_commit', '提交指定文件（必须显式 paths，禁止提交整个工作区）。', 'git.write', {
    projectId: projectArg(),
    message: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
    amend: { type: 'boolean' },
    signOff: { type: 'boolean' },
  }),
  ...gitTool('git_restore', '还原指定文件的工作区改动（破坏性，需本地审批）。', 'git.write', {
    projectId: projectArg(),
    paths: { type: 'array', items: { type: 'string' } },
    staged: { type: 'boolean' },
  }),
  ...gitTool('git_revert', '将指定文件回退到历史提交版本（破坏性，需本地审批）。', 'git.write', {
    projectId: projectArg(),
    commit: { type: 'string' },
    paths: { type: 'array', items: { type: 'string' } },
  }),

  /* --------------------------- 项目 / 插件 / 技能 --------------------------- */
  {
    name: 'list_project_grants',
    description: '查看项目授权状态（全局授权、当前客户端范围与待处理申请）。',
    capability: 'task.read',
    inputSchema: noArgs,
    run: (_, ctx) => ctx.service.listProjectGrants(ctx.client),
  },
  {
    name: 'get_project_info',
    description: '查看已授权项目详情。',
    capability: 'task.read',
    inputSchema: { type: 'object', properties: { projectId: projectArg() }, required: ['projectId'] },
    run: (args, ctx) => ctx.service.getProjectInfo(ctx.client, requireStr(args, 'projectId')),
  },
  {
    name: 'request_project_access',
    description: '申请项目授权，最终由本地用户在 Nioma 设置中批准。',
    capability: 'project.access.request',
    inputSchema: {
      type: 'object',
      properties: { projectId: projectArg(), reason: { type: 'string' } },
      required: ['projectId'],
    },
    run: (args, ctx) =>
      ctx.service.requestProjectAccess(ctx.client, {
        projectId: requireStr(args, 'projectId'),
        action: 'grant',
        ...(str(args.reason) ? { reason: str(args.reason) } : {}),
      }),
  },
  {
    name: 'request_project_revoke',
    description: '申请撤销某个项目的授权，最终由本地用户确认。',
    capability: 'project.access.request',
    inputSchema: {
      type: 'object',
      properties: { projectId: projectArg(), reason: { type: 'string' } },
      required: ['projectId'],
    },
    run: (args, ctx) =>
      ctx.service.requestProjectAccess(ctx.client, {
        projectId: requireStr(args, 'projectId'),
        action: 'revoke',
        ...(str(args.reason) ? { reason: str(args.reason) } : {}),
      }),
  },
  {
    name: 'list_plugins',
    description: '列出已安装插件及启用状态与声明权限（不返回配置密钥）。',
    capability: 'plugin.read',
    inputSchema: noArgs,
    run: (_, ctx) => ctx.service.adminTools().listPlugins(),
  },
  {
    name: 'get_plugin_info',
    description: '查看单个插件详情、声明权限与配置字段。',
    capability: 'plugin.read',
    inputSchema: { type: 'object', properties: { pluginId: { type: 'string' } }, required: ['pluginId'] },
    run: (args, ctx) => ctx.service.adminTools().getPlugin(requireStr(args, 'pluginId')),
  },
  {
    name: 'list_plugin_permissions',
    description: '查看插件声明的权限（workspace/network）与配置字段（不返回密钥）。',
    capability: 'plugin.read',
    inputSchema: { type: 'object', properties: { pluginId: { type: 'string' } } },
    run: (args, ctx) =>
      ctx.service.adminTools().listPluginPermissions(str(args.pluginId) || undefined),
  },
  {
    name: 'enable_plugin',
    description: '启用插件（记录审计；新增权限需用户在本地确认）。',
    capability: 'plugin.manage',
    inputSchema: { type: 'object', properties: { pluginId: { type: 'string' } }, required: ['pluginId'] },
    run: async (args, ctx) => {
      const pluginId = requireStr(args, 'pluginId')
      const permissions = ctx.service.adminTools().listPluginPermissions(pluginId).plugins[0]?.permissions as
        | { workspace?: string[]; network?: string[] }
        | undefined
      const declared = [
        ...(permissions?.workspace ?? []).map((item) => `workspace:${item}`),
        ...(permissions?.network ?? []).map((item) => `network:${item}`),
      ]
      if (declared.length > 0) {
        await ctx.service.confirmAction(
          ctx.client,
          'enable_plugin',
          `${pluginId} 声明权限：${declared.join(', ')}`,
          '启用插件（涉及声明权限）',
        )
      }
      const result = ctx.service.adminTools().setPluginEnabled(pluginId, true)
      ctx.service.audit.append({
        clientId: ctx.client.id,
        action: 'enable_plugin',
        target: pluginId,
        result: 'ok',
        ...(declared.length ? { detail: declared.join(',') } : {}),
      })
      return result
    },
  },
  {
    name: 'disable_plugin',
    description: '禁用插件。',
    capability: 'plugin.manage',
    inputSchema: { type: 'object', properties: { pluginId: { type: 'string' } }, required: ['pluginId'] },
    run: (args, ctx) => {
      const result = ctx.service.adminTools().setPluginEnabled(requireStr(args, 'pluginId'), false)
      ctx.service.audit.append({ clientId: ctx.client.id, action: 'disable_plugin', target: str(args.pluginId), result: 'ok' })
      return result
    },
  },
  {
    name: 'list_skills',
    description: '列出技能库及全局启用状态。',
    capability: 'skill.read',
    inputSchema: noArgs,
    run: (_, ctx) => ctx.service.adminTools().listSkills(),
  },
  {
    name: 'get_skill',
    description: '查看技能详情与正文。',
    capability: 'skill.read',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: (args, ctx) => ctx.service.adminTools().getSkill(requireStr(args, 'name')),
  },
  {
    name: 'enable_skill',
    description: '全局启用技能（写入技能库索引，记录审计）。',
    capability: 'skill.manage',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: (args, ctx) => {
      const result = ctx.service.adminTools().setSkillEnabled(requireStr(args, 'name'), true)
      ctx.service.audit.append({ clientId: ctx.client.id, action: 'enable_skill', target: str(args.name), result: 'ok' })
      return result
    },
  },
  {
    name: 'disable_skill',
    description: '全局禁用技能。',
    capability: 'skill.manage',
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    run: (args, ctx) => {
      const result = ctx.service.adminTools().setSkillEnabled(requireStr(args, 'name'), false)
      ctx.service.audit.append({ clientId: ctx.client.id, action: 'disable_skill', target: str(args.name), result: 'ok' })
      return result
    },
  },
  {
    name: 'set_session_skills',
    description: '设置会话临时使用的技能（对话级配置，不改全局启用状态）。',
    capability: 'skill.manage',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, skills: { type: 'array', items: { type: 'string' } } },
      required: ['sessionId', 'skills'],
    },
    run: (args, ctx) => {
      const sessionId = requireStr(args, 'sessionId')
      ctx.service.assertSessionReadableForTool(ctx.client, sessionId)
      const result = ctx.service.adminTools().setSessionSkills(sessionId, args.skills)
      ctx.service.audit.append({
        clientId: ctx.client.id,
        action: 'set_session_skills',
        target: sessionId,
        result: 'ok',
      })
      return result
    },
  },
]

function fileTool(
  name: string,
  description: string,
  capability: WorkerCapability,
  properties: Record<string, unknown>,
): WorkerToolDefinition[] {
  return [
    {
      name,
      description,
      capability,
      inputSchema: { type: 'object', properties, required: ['projectId'] },
      run: (args, ctx) => ctx.service.runFileTool(ctx.client, name, args),
    },
  ]
}

function commandTool(name: string, description: string, properties: Record<string, unknown>): WorkerToolDefinition[] {
  return [
    {
      name,
      description,
      capability: 'command.execute',
      inputSchema: { type: 'object', properties, required: ['projectId'] },
      run: (args, ctx) => ctx.service.runCommandTool(ctx.client, name, args),
    },
  ]
}

function gitTool(
  name: string,
  description: string,
  capability: WorkerCapability,
  properties: Record<string, unknown>,
): WorkerToolDefinition[] {
  return [
    {
      name,
      description,
      capability,
      inputSchema: { type: 'object', properties, required: ['projectId'] },
      run: (args, ctx) => ctx.service.runGitTool(ctx.client, name, args),
    },
  ]
}

function parseWait(value: unknown, fallback: number): number {
  const seconds = value === undefined ? fallback : value
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > 30) {
    throw new Error('waitSeconds 必须是 0 到 30 的整数')
  }
  return seconds
}

export function workerToolDefinitions(): WorkerToolDefinition[] {
  return WORKER_TOOLS
}

/** 发现阶段按能力过滤工具列表（执行阶段仍会再次校验）。 */
export function toolAllowedForClient(tool: WorkerToolDefinition, client: WorkerClient): boolean {
  if (tool.anyOf?.length) return tool.anyOf.some((cap) => workerClientHasCapability(client, cap))
  if (!tool.capability) return true
  return workerClientHasCapability(client, tool.capability)
}

export function toolsForClient(client: WorkerClient): Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> {
  return WORKER_TOOLS.filter((tool) => toolAllowedForClient(tool, client)).map(
    ({ name, description, inputSchema }) => ({ name, description, inputSchema }),
  )
}

export function findWorkerTool(name: string): WorkerToolDefinition | undefined {
  return WORKER_TOOLS.find((tool) => tool.name === name)
}

export function allWorkerCapabilities(): readonly WorkerCapability[] {
  return WORKER_CAPABILITIES
}
