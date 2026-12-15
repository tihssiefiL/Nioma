import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  WORKER_ACCESS_LOG_LIMIT,
  WORKER_TASK_STATUS_LABELS,
  isTerminalWorkerStatus,
  isWorkerTaskStatus,
  type WorkerAccessEntry,
  type WorkerAccessEvent,
  type WorkerTask,
} from '@nioma/protocol'
import type { WorkerService } from './worker-service'

/** 单次请求体上限：任务描述、diff 等都在此之内。 */
const MAX_BODY_BYTES = 1024 * 1024

const SERVER_NAME = 'nioma-worker'

// 错误详情可能带有项目路径、参数或其他客户端输入，接入日志只接受固定错误码。
function toolFailure(error: unknown) {
  const code = error instanceof Error ? error.message.split(':', 1)[0] : undefined
  switch (code) {
    case 'WORKER_INVALID_INPUT':
    case 'WORKER_TASK_NOT_FOUND':
    case 'WORKER_PROJECT_NOT_ALLOWED':
    case 'WORKER_DISABLED':
    case 'WORKER_BUSY':
      return code
    default:
      return 'tool_failed'
  }
}

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'list_projects',
    description: '列出已授权给外部接管、可用于下发任务的 Nioma 项目。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_workers',
    description: '查看 Nioma Worker 的默认模型、并发上限、队列长度与审批策略。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'create_task',
    description:
      '向 Nioma 下发一个开发任务。立即返回 taskId，任务在后台排队执行；请用 get_task / get_task_result 轮询进度与结果。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'list_projects 返回的项目 id' },
        title: { type: 'string', description: '任务标题（≤120 字）' },
        description: { type: 'string', description: '任务描述：要做什么、上下文与约束' },
        acceptanceCriteria: {
          type: 'array',
          items: { type: 'string' },
          description: '验收标准列表（可选）',
        },
        channelId: { type: 'string', description: '可选：指定模型渠道' },
        modelId: { type: 'string', description: '可选：指定模型' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'], description: '调度优先级' },
        mode: {
          type: 'string',
          enum: ['write', 'readonly'],
          description: 'write（默认）会修改文件且同项目串行；readonly 只分析不改文件，可并行',
        },
        timeoutSeconds: { type: 'number', description: '可选：本任务超时秒数' },
      },
      required: ['projectId', 'title', 'description'],
    },
  },
  {
    name: 'list_tasks',
    description: '列出外部任务及其状态。',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '按状态筛选（queued/running/waiting_approval/completed/...）' },
        projectId: { type: 'string', description: '按项目筛选' },
        limit: { type: 'number', description: '最多返回条数（默认 50，上限 100）' },
      },
    },
  },
  {
    name: 'get_task',
    description: '查询单个任务的状态、进度、待审批项与失败原因。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'get_task_result',
    description: '获取任务的结构化执行结果：摘要、变更文件、验证结果与耗时。未完成时返回当前状态。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'send_message',
    description:
      '追加要求或要求返工。任务运行中会在当前轮结束后开启新尝试；已结束的任务会立即重新排队。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        content: { type: 'string', description: '补充要求或返工意见' },
      },
      required: ['taskId', 'content'],
    },
  },
  {
    name: 'cancel_task',
    description: '取消排队中或执行中的任务。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'retry_task',
    description: '对已结束的任务按原输入重新执行一次尝试（同一会话继续）。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'get_changes',
    description: '获取任务最近一轮的代码变更详情（文件、增删行数与 diff），供控制端 Review。',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
]

function summarizeTask(task: WorkerTask): Record<string, unknown> {
  return {
    taskId: task.id,
    projectId: task.projectId,
    title: task.input.title,
    status: task.status,
    statusLabel: WORKER_TASK_STATUS_LABELS[task.status],
    attempt: task.attempt,
    mode: task.input.mode ?? 'write',
    priority: task.input.priority ?? 'normal',
    sessionId: task.sessionId ?? null,
    createdAt: task.createdAt,
    ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
    ...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
    ...(task.error ? { error: task.error } : {}),
    ...(task.awaitingApproval ? { awaitingApproval: task.awaitingApproval } : {}),
  }
}

function asArgs(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function toolError(message: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function toolResult(payload: unknown, text: string): Record<string, unknown> {
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  }
}

function runTool(service: WorkerService, name: string, args: Record<string, unknown>): Record<string, unknown> {
  switch (name) {
    case 'list_projects': {
      const projects = service.listAllowedProjects()
      return toolResult({ projects }, JSON.stringify({ projects }, null, 2))
    }
    case 'list_workers': {
      const snapshot = service.snapshot()
      const payload = {
        running: snapshot.running,
        defaultChannelId: snapshot.config.channelId ?? null,
        defaultModelId: snapshot.config.modelId ?? null,
        approvalPolicy: snapshot.config.approvalPolicy,
        allowFileWrite: snapshot.config.allowFileWrite,
        allowCommands: snapshot.config.allowCommands,
        allowExternalMcp: snapshot.config.allowExternalMcp,
        queue: snapshot.queue,
      }
      return toolResult(payload, JSON.stringify(payload, null, 2))
    }
    case 'create_task': {
      const task = service.createTask(args)
      const payload = { taskId: task.id, sessionId: task.sessionId ?? null, status: task.status }
      return toolResult(
        payload,
        `任务已创建：${task.id}（状态：${WORKER_TASK_STATUS_LABELS[task.status]}）。请用 get_task 轮询进度。`,
      )
    }
    case 'list_tasks': {
      const tasks = service
        .listTasks({
          ...(typeof args.status === 'string' && args.status ? { status: args.status } : {}),
          ...(typeof args.projectId === 'string' && args.projectId ? { projectId: args.projectId } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
        .map(summarizeTask)
      const payload = { tasks }
      return toolResult(payload, JSON.stringify(payload, null, 2))
    }
    case 'get_task': {
      const task = service.getTask(str(args.taskId))
      const payload = {
        ...summarizeTask(task),
        description: task.input.description,
        ...(task.input.acceptanceCriteria ? { acceptanceCriteria: task.input.acceptanceCriteria } : {}),
        messages: task.messages.length,
        ...(task.result ? { result: task.result } : {}),
      }
      return toolResult(payload, JSON.stringify(payload, null, 2))
    }
    case 'get_task_result': {
      const task = service.getTask(str(args.taskId))
      if (task.result) {
        const payload = { taskId: task.id, status: task.status, ...task.result }
        return toolResult(payload, JSON.stringify(payload, null, 2))
      }
      const payload = {
        taskId: task.id,
        status: task.status,
        statusLabel: WORKER_TASK_STATUS_LABELS[task.status],
        ...(task.error ? { error: task.error } : {}),
        ...(task.awaitingApproval ? { awaitingApproval: task.awaitingApproval } : {}),
        ...(isTerminalWorkerStatus(task.status) ? {} : { message: '任务尚未完成，请继续轮询 get_task' }),
      }
      return toolResult(payload, JSON.stringify(payload, null, 2))
    }
    case 'send_message': {
      const task = service.sendMessage(str(args.taskId), args.content)
      const payload = { taskId: task.id, status: task.status, attempt: task.attempt }
      return toolResult(payload, `已追加要求，任务 ${task.id} 当前状态：${WORKER_TASK_STATUS_LABELS[task.status]}`)
    }
    case 'cancel_task': {
      const task = service.cancelTask(str(args.taskId))
      const payload = { taskId: task.id, status: task.status }
      return toolResult(payload, `任务 ${task.id} 已取消`)
    }
    case 'retry_task': {
      const task = service.retryTask(str(args.taskId))
      const payload = { taskId: task.id, status: task.status, attempt: task.attempt }
      return toolResult(payload, `任务 ${task.id} 已重新排队（第 ${task.attempt} 次尝试）`)
    }
    case 'get_changes': {
      const payload = service.getChanges(str(args.taskId))
      return toolResult(payload, JSON.stringify(payload, null, 2))
    }
    default:
      return toolError(`未知工具：${name}`)
  }
}

/**
 * MCP Streamable HTTP 服务端（无状态 JSON-RPC 2.0）。
 *
 * 只监听 127.0.0.1，校验 Host 头（防 DNS rebinding）与 Bearer Token；
 * 不实现 SSE 推送：所有工具都是「立即返回 + 轮询」，V1 没有服务端主动通知。
 */
export class WorkerMcpServer {
  private server: Server | null = null
  private boundPort: number | undefined
  private lastError: string | undefined
  private readonly accessLog: WorkerAccessEntry[] = []
  private accessSeq = 0
  private accessTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly service: WorkerService,
    private readonly version: string,
    private readonly onAccess?: (log: WorkerAccessEntry[]) => void,
  ) {}

  get running(): boolean {
    return this.server !== null
  }

  status(): { running: boolean; address: string; error?: string; accessLog: WorkerAccessEntry[] } {
    const port = this.boundPort ?? this.service.getConfig().port
    return {
      running: this.running,
      accessLog: [...this.accessLog],
      address: `http://127.0.0.1:${port}/mcp`,
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  private record(event: WorkerAccessEvent): void {
    this.accessLog.unshift({ ...event, id: ++this.accessSeq, at: Date.now() })
    if (this.accessLog.length > WORKER_ACCESS_LOG_LIMIT) this.accessLog.pop()
    this.scheduleAccessUpdate()
  }

  /** 同一批握手、工具发现和轮询合并推送，避免逐请求刷新整个设置页。 */
  private scheduleAccessUpdate(): void {
    if (!this.onAccess || this.accessTimer) return
    this.accessTimer = setTimeout(() => {
      this.accessTimer = undefined
      this.onAccess?.([...this.accessLog])
    }, 100)
  }

  async start(port: number): Promise<void> {
    if (this.server?.listening && this.boundPort === port) return
    if (this.server) await this.stop()
    this.lastError = undefined
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32603, message: error instanceof Error ? error.message : 'internal error' },
          }),
        )
      })
    })
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.lastError =
          error.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : `服务启动失败：${error.message}`
        server.removeListener('listening', onListening)
        reject(new Error(this.lastError))
      }
      const onListening = (): void => {
        server.removeListener('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, '127.0.0.1')
    }).catch((error: unknown) => {
      this.server = null
      this.boundPort = undefined
      throw error
    })
    server.on('error', (error: Error) => {
      this.lastError = error.message
    })
    this.server = server
    this.accessLog.length = 0
    const address = server.address()
    this.boundPort = typeof address === 'object' && address ? address.port : port
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    this.boundPort = undefined
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // 已有的 keep-alive 连接可能让 close 一直等待；断开空闲连接避免退出卡住。
      server.closeIdleConnections?.()
    })
    clearTimeout(this.accessTimer)
    this.accessTimer = undefined
  }

  private hostAllowed(req: IncomingMessage, port: number): boolean {
    const host = (req.headers.host ?? '').toLowerCase()
    return (
      host === `127.0.0.1:${port}` ||
      host === `localhost:${port}` ||
      host === `[::1]:${port}` ||
      host === '127.0.0.1' ||
      host === 'localhost'
    )
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          reject(new Error('请求体超过大小上限'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', (error) => reject(error))
    })
  }

  private writeJson(res: ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  private writeRpcError(
    res: ServerResponse,
    httpStatus: number,
    id: unknown,
    code: number,
    message: string,
  ): void {
    this.writeJson(res, httpStatus, {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message },
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = this.boundPort ?? this.service.getConfig().port
    if (!this.hostAllowed(req, port)) {
      this.writeRpcError(res, 403, null, -32600, 'Host 不被允许')
      return
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    if (url.pathname !== '/mcp') {
      this.writeRpcError(res, 404, null, -32600, 'Not found')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (!this.service.getConfig().enabled) {
      this.writeRpcError(res, 503, null, -32000, '外部接管未启用')
      return
    }
    const authorization = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(authorization)
    const token = match?.[1]?.trim() ?? ''
    const client = token ? this.service.verifyToken(token) : undefined
    if (!client) {
      this.record({ kind: 'auth', error: token ? 'invalid_token' : 'missing_token' })
      res.setHeader('www-authenticate', 'Bearer')
      this.writeRpcError(res, 401, null, -32001, '接入凭据无效或已撤销')
      return
    }
    // ping 和通知不占用日志行，但仍需刷新客户端的最近使用时间。
    this.scheduleAccessUpdate()

    let raw: string
    try {
      raw = await this.readBody(req)
    } catch (error) {
      this.record({ kind: 'request', clientId: client.id, error: 'read_failed' })
      this.writeRpcError(res, 413, null, -32700, error instanceof Error ? error.message : '请求读取失败')
      return
    }

    let parsed: JsonRpcRequest
    try {
      const value: unknown = JSON.parse(raw)
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('请求体必须是单个 JSON-RPC 对象')
      }
      parsed = value as JsonRpcRequest
    } catch {
      this.record({ kind: 'request', clientId: client.id, error: 'invalid_request' })
      this.writeRpcError(res, 400, null, -32700, '无法解析 JSON-RPC 请求')
      return
    }

    const id = parsed.id
    const method = typeof parsed.method === 'string' ? parsed.method : ''
    const params = asArgs(parsed.params)
    const isNotification = id === undefined

    if (method === 'notifications/initialized' || (method === 'notifications/cancelled' && isNotification)) {
      res.writeHead(202)
      res.end()
      return
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : undefined
      this.record({ kind: method, clientId: client.id })
      this.writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: this.version },
          instructions: [
            'Nioma 外部接管：通过 create_task 下发任务并用 get_task / get_task_result 轮询。',
            '任务级工具只接收项目与描述，文件读写、命令与验证由 Nioma 在授权范围内执行。',
          ].join('\n'),
        },
      })
      return
    }

    if (method === 'ping') {
      this.writeJson(res, 200, { jsonrpc: '2.0', id, result: {} })
      return
    }

    // Codex 完整刷新时即使只声明了 tools，也会查询两份资源清单。
    // Nioma 不发布资源，返回空清单，避免覆盖最近一次工具发现的结果。
    if (method === 'resources/list' || method === 'resources/templates/list') {
      const result = method === 'resources/list' ? { resources: [] } : { resourceTemplates: [] }
      this.writeJson(res, 200, { jsonrpc: '2.0', id, result })
      return
    }

    if (method === 'tools/list') {
      this.record({ kind: method, clientId: client.id, count: TOOL_DEFINITIONS.length })
      this.writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: TOOL_DEFINITIONS },
      })
      return
    }

    if (method === 'tools/call') {
      const name = TOOL_DEFINITIONS.find((tool) => tool.name === params.name)?.name
      if (!name) {
        this.record({ kind: method, clientId: client.id, error: 'unknown_tool' })
        this.writeJson(res, 200, { jsonrpc: '2.0', id, result: toolError('未知工具') })
        return
      }
      const args = asArgs(params.arguments)
      try {
        const result = runTool(this.service, name, args)
        this.writeJson(res, 200, { jsonrpc: '2.0', id, result })
        this.record({ kind: method, clientId: client.id, tool: name })
      } catch (error) {
        this.record({ kind: method, clientId: client.id, tool: name, error: toolFailure(error) })
        this.writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: toolError(error instanceof Error ? error.message : String(error)),
        })
      }
      return
    }

    this.record({ kind: 'request', clientId: client.id, error: 'unknown_method' })
    this.writeRpcError(res, 200, id, -32601, `未知方法：${method}`)
  }
}

export function isWorkerTaskStatusArgument(value: unknown): boolean {
  return isWorkerTaskStatus(value)
}
