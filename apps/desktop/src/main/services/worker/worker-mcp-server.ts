import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  WORKER_ACCESS_LOG_LIMIT,
  isWorkerTaskStatus,
  type WorkerAccessEntry,
  type WorkerAccessEvent,
  type WorkerTaskEvent,
} from '@nioma/protocol'
import type { WorkerService } from './worker-service'
import { WORKER_TOOLS, findWorkerTool, toolAllowedForClient, toolsForClient } from './worker-tools'

/** 单次请求体上限：任务描述、diff、文件内容等都在此之内。 */
const MAX_BODY_BYTES = 4 * 1024 * 1024
const SERVER_NAME = 'nioma-worker'
const HEARTBEAT_MS = 15_000

// 错误详情可能带有项目路径、参数或其他客户端输入，接入日志只接受固定错误码。
type ToolFailureCode =
  | 'WORKER_INVALID_INPUT'
  | 'WORKER_TASK_NOT_FOUND'
  | 'WORKER_PROJECT_NOT_ALLOWED'
  | 'WORKER_DISABLED'
  | 'WORKER_BUSY'
  | 'WORKER_PERMISSION_DENIED'
  | 'WORKER_FORBIDDEN'
  | 'WORKER_INTERACTION_INVALID'
  | 'WORKER_CONFLICT'
  | 'WORKER_TOOL_DISABLED'
  | 'tool_failed'

function toolFailure(error: unknown): ToolFailureCode {
  const code = error instanceof Error ? error.message.split(':', 1)[0] : undefined
  switch (code) {
    case 'WORKER_INVALID_INPUT':
    case 'WORKER_TASK_NOT_FOUND':
    case 'WORKER_PROJECT_NOT_ALLOWED':
    case 'WORKER_DISABLED':
    case 'WORKER_BUSY':
    case 'WORKER_PERMISSION_DENIED':
    case 'WORKER_FORBIDDEN':
    case 'WORKER_INTERACTION_INVALID':
    case 'WORKER_CONFLICT':
    case 'WORKER_TOOL_DISABLED':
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

function asArgs(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function toolError(message: string): { content: Array<{ type: 'text'; text: string }>; isError: true } {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function toolResult(payload: unknown): Record<string, unknown> {
  let text: string
  try {
    text = JSON.stringify(payload, null, 2) ?? String(payload)
  } catch {
    text = String(payload)
  }
  return {
    content: [{ type: 'text', text }],
    structuredContent: payload,
  }
}

/**
 * MCP Streamable HTTP 服务端（JSON-RPC 2.0）。
 *
 * - POST /mcp：无状态请求-响应（工具调用、事件游标长轮询）；
 * - GET /mcp：SSE 实时事件通道（Last-Event-ID / ?after= 断线补读）；
 * - 只监听 127.0.0.1，校验 Host 头（防 DNS rebinding）与 Bearer Token；
 * - 工具按客户端能力过滤，执行时再次校验能力。
 */
export class WorkerMcpServer {
  private server: Server | null = null
  private boundPort: number | undefined
  private lastError: string | undefined
  private readonly accessLog: WorkerAccessEntry[] = []
  private accessSeq = 0
  private accessTimer?: ReturnType<typeof setTimeout>
  private readonly sseConnections = new Set<ServerResponse>()

  constructor(
    private readonly service: WorkerService,
    private readonly version: string,
    private readonly onAccess?: (log: WorkerAccessEntry[]) => void,
  ) {}

  get running(): boolean {
    return this.server !== null
  }

  status(): {
    running: boolean
    address: string
    error?: string
    accessLog: WorkerAccessEntry[]
    version: string
    capabilitiesVersion: string
    toolCount: number
  } {
    const port = this.boundPort ?? this.service.getConfig().port
    return {
      running: this.running,
      accessLog: [...this.accessLog],
      address: `http://127.0.0.1:${port}/mcp`,
      version: this.version,
      capabilitiesVersion: 'worker-v2',
      toolCount: WORKER_TOOLS.length,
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
    for (const response of this.sseConnections) {
      try {
        response.end()
      } catch {
        // 连接已断开。
      }
    }
    this.sseConnections.clear()
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      // 已有的 keep-alive 连接可能让 close 一直等待；断开空闲连接避免退出卡住。
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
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

  private authenticate(req: IncomingMessage, res: ServerResponse): string | null {
    const authorization = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(authorization)
    const token = match?.[1]?.trim() ?? ''
    const client = token ? this.service.verifyToken(token) : undefined
    if (!client) {
      this.record({ kind: 'auth', error: token ? 'invalid_token' : 'missing_token' })
      res.setHeader('www-authenticate', 'Bearer')
      this.writeRpcError(res, 401, null, -32001, '接入凭据无效或已撤销')
      return null
    }
    return token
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
    if (req.method === 'GET') {
      await this.handleSse(req, res, url)
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'GET, POST' })
      res.end()
      return
    }
    if (!this.service.getConfig().enabled) {
      this.writeRpcError(res, 503, null, -32000, '外部接管未启用')
      return
    }
    const token = this.authenticate(req, res)
    if (!token) return
    const client = this.service.verifyToken(token)
    if (!client) {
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
      // 自报名字/缩写：标准 clientInfo.name（客户端自带的，不需额外配置），仅用于来源标注。
      const clientInfo = asArgs(params.clientInfo)
      if (typeof clientInfo.name === 'string' && clientInfo.name.trim()) {
        this.service.noteClientSelfName(client.id, clientInfo.name)
      }
      this.record({ kind: method, clientId: client.id })
      this.writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requested ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: this.version },
          instructions: [
            '外部接管 V2：创建、追加、重试后若返回 nextCall，必须在当前对话轮次按其参数持续调用 wait_task（或 get_task_result），直到终态、暂停或待交互。',
            '来源标注：调用 create_task / continue_session 时请通过 sourceLabel 传你自己的名字或缩写（≤12 字，如 codex / claude / cursor）；不传时桌面端按接入客户端名称标注，仍为空则显示「外部」。',
            '单次等待超时不是任务执行超时；不要重复创建任务。MCP 不能主动唤醒已结束的对话。',
            '实时事件可用 GET /mcp（Accept: text/event-stream，支持 Last-Event-ID）或 watch_task/get_task_events 按 cursor 读取。',
            '文件/命令/Git 等受控工具默认关闭，且按客户端能力授权；未授权工具不会出现，调用也会被拒绝。',
            '待审批/提问可用 list_pending_interactions 查看，并按授权用 approve_action / reject_action / answer_question / approve_plan / reject_plan 处理。',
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
      const tools = toolsForClient(client)
      this.record({ kind: method, clientId: client.id, count: tools.length })
      this.writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools },
      })
      return
    }

    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : ''
      const tool = findWorkerTool(name)
      if (!tool) {
        this.record({ kind: method, clientId: client.id, error: 'unknown_tool' })
        this.writeJson(res, 200, { jsonrpc: '2.0', id, result: toolError('未知工具') })
        return
      }
      if (!toolAllowedForClient(tool, client)) {
        this.record({ kind: method, clientId: client.id, tool: name, error: 'WORKER_PERMISSION_DENIED' })
        this.service.audit.append({
          clientId: client.id,
          action: name,
          result: 'denied',
          detail: '能力未授权',
        })
        this.writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: toolError(`WORKER_PERMISSION_DENIED: 当前客户端未被授予该能力，无法调用 ${name}`),
        })
        return
      }
      const args = asArgs(params.arguments)
      const controller = new AbortController()
      const onClose = (): void => controller.abort()
      res.once('close', onClose)
      try {
        const payload = await tool.run(args, {
          service: this.service,
          client,
          connected: () => !!this.server && !res.destroyed,
          authorized: () => {
            if (!this.service.getConfig().enabled) return false
            const current = this.service.verifyToken(token)
            if (!current || current.id !== client.id) return false
            // 执行期间权限被收回时，长轮询/等待也应立即停止。
            return toolAllowedForClient(tool, current)
          },
          signal: controller.signal,
        })
        if (res.destroyed) return
        this.writeJson(res, 200, { jsonrpc: '2.0', id, result: toolResult(payload) })
        this.record({ kind: method, clientId: client.id, tool: name })
      } catch (error) {
        this.record({ kind: method, clientId: client.id, tool: name, error: toolFailure(error) })
        if (!res.destroyed) {
          this.writeJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: toolError(error instanceof Error ? error.message : String(error)),
          })
        }
      } finally {
        res.off('close', onClose)
      }
      return
    }

    this.record({ kind: 'request', clientId: client.id, error: 'unknown_method' })
    this.writeRpcError(res, 200, id, -32601, `未知方法：${method}`)
  }

  /** SSE 实时事件通道：支持 Last-Event-ID/?after= 断线补读与资源清理。 */
  private async handleSse(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!this.service.getConfig().enabled) {
      this.writeRpcError(res, 503, null, -32000, '外部接管未启用')
      return
    }
    const token = this.authenticate(req, res)
    if (!token) return
    const client = this.service.verifyToken(token)
    if (!client) {
      this.writeRpcError(res, 401, null, -32001, '接入凭据无效或已撤销')
      return
    }
    const taskId = url.searchParams.get('taskId') || undefined
    const accept = req.headers.accept ?? ''
    if (accept && !accept.includes('text/event-stream') && !accept.includes('*/*')) {
      this.writeRpcError(res, 406, null, -32600, '需要 Accept: text/event-stream')
      return
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`retry: 3000\n\n`)
    this.sseConnections.add(res)

    const write = (event: WorkerTaskEvent): void => {
      if (res.destroyed || res.writableEnded) return
      if (taskId && event.taskId !== taskId) return
      res.write(
        `id: ${event.sequence}\nevent: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/worker/event',
          params: { event },
        })}\n\n`,
      )
    }

    const lastHeader = req.headers['last-event-id']
    const lastIdRaw = Array.isArray(lastHeader) ? lastHeader[0] : lastHeader
    const afterRaw = url.searchParams.get('after') ?? lastIdRaw ?? '0'
    const after = Number.isFinite(Number(afterRaw)) ? Math.max(Number(afterRaw), 0) : 0
    const replay = this.service.events.page({
      ...(taskId ? { taskId } : {}),
      after,
      limit: 500,
    })
    for (const event of replay.events) write(event)

    const unsubscribe = this.service.events.subscribe((event) => write(event))
    const heartbeat = setInterval(() => {
      if (res.destroyed || res.writableEnded) return
      res.write(`: heartbeat ${Date.now()}\n\n`)
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
    const cleanup = (): void => {
      clearInterval(heartbeat)
      unsubscribe()
      this.sseConnections.delete(res)
    }
    req.once('close', cleanup)
    res.once('close', cleanup)
    res.once('error', cleanup)
  }
}

export function isWorkerTaskStatusArgument(value: unknown): boolean {
  return isWorkerTaskStatus(value)
}


