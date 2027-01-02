import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createInterface } from 'node:readline'
import { timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../main/config-paths'
import { CoreApp } from '../main/core/core-app'
import { HEADLESS_WEB_UI_HTML } from './web-ui'
import type { CoreEventBus } from '../main/core/event-bus'
import type { AgentRuntimeLike } from '../main/core/agent-service'

/**
 * H1 最小 Node Headless Core：不 import Electron，直接组合纯 TS 核心服务，
 * 通过本机 HTTP JSON-RPC 暴露基础读写能力（项目/会话/历史/搜索/文件/Git）。
 *
 * 仅默认监听 127.0.0.1；如设置 NIOMA_HEADLESS_TOKEN 则要求 Bearer 校验。
 * 不修改权威数据格式，不初始化桌面能力（窗口/托盘/浏览器/加密实验存储）。
 */
export interface HeadlessServerOptions {
  configDir?: string
  host?: string
  port?: number
  /** Unix domain socket 路径（POSIX）；设置后不使用 TCP 端口。 */
  socketPath?: string
  token?: string
  version?: string
  /** Headless Agent 运行时（生产由 entry 创建 Node transport 客户端；测试可注入替身）。 */
  agentRuntime?: AgentRuntimeLike
  /**
   * stdio 模式下把 CoreEventBus 事件以 `{"event":{...}}` 行写出（R1：供 Rust Core 转发给客户端）。
   * 默认关闭，保持既有 H1 stdio 响应逐行语义不变。
   */
  emitEvents?: boolean
}

export interface HeadlessServer {
  server: Server
  url: string
  port: number
  socketPath?: string
  close(): Promise<void>
}

const MAX_BODY_BYTES = 2 * 1024 * 1024

function tokenEquals(value: string | undefined, expectedValue: string): boolean {
  if (typeof value !== 'string') return false
  const actual = Buffer.from(value, 'utf8')
  const expected = Buffer.from(expectedValue, 'utf8')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function bearerMatches(header: string | undefined, token: string): boolean {
  return typeof header === 'string' && tokenEquals(header, `Bearer ${token}`)
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('参数必须是对象')
  }
  return value as Record<string, unknown>
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.trim() ? JSON.parse(text) : {})
      } catch {
        reject(new Error('请求 JSON 无效'))
      }
    })
    req.on('error', () => reject(new Error('读取请求失败')))
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

export interface HeadlessCore {
  dispatch(method: string, params?: unknown): Promise<unknown>
  configDir: string
  events: CoreEventBus
  dispose(): Promise<void>
}

export function createHeadlessCore(options: HeadlessServerOptions = {}): HeadlessCore {
  const app = new CoreApp({
    configDir: options.configDir ?? getConfigDir(),
    ...(options.version !== undefined ? { version: options.version } : {}),
    ...(options.agentRuntime ? { agentRuntime: options.agentRuntime } : {}),
  })
  return {
    dispatch: (method, params) => app.dispatch(method, params),
    configDir: app.configDir,
    events: app.events,
    dispose: () => app.dispose(),
  }
}

export async function startHeadlessServer(options: HeadlessServerOptions = {}): Promise<HeadlessServer> {
  const core = createHeadlessCore(options)
  const host = options.host ?? '127.0.0.1'
  const token = options.token ?? process.env.NIOMA_HEADLESS_TOKEN
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          const payload = HEADLESS_WEB_UI_HTML
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-length': Buffer.byteLength(payload),
            'x-content-type-options': 'nosniff',
          })
          res.end(payload)
          return
        }
        if (req.method === 'GET' && url.pathname === '/health') {
          sendJson(res, 200, await core.dispatch('health', {}))
          return
        }
        if (req.method === 'GET' && url.pathname === '/events') {
          const queryToken = url.searchParams.get('token') ?? undefined
          if (token && !bearerMatches(req.headers.authorization, token) && !tokenEquals(queryToken, token)) {
            sendJson(res, 401, { ok: false, error: { message: '未授权' } })
            return
          }
          const sinceRaw = url.searchParams.get('since') ?? (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : undefined)
          const since = sinceRaw !== undefined && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          })
          res.write(': connected\n\n')
          const writeEvent = (event: { id: number; method: string; params: unknown; ts: number }): void => {
            res.write(`id: ${event.id}\nevent: core\ndata: ${JSON.stringify(event)}\n\n`)
          }
          if (since !== undefined) {
            const replay = core.events.replaySince(since)
            if (replay.gap) res.write(`event: gap\ndata: ${JSON.stringify({ since, oldest: replay.oldest })}\n\n`)
            for (const event of replay.events) writeEvent(event)
          }
          const unsubscribe = core.events.subscribe(writeEvent)
          const heartbeat = setInterval(() => { res.write(': ping\n\n') }, 15_000)
          heartbeat.unref?.()
          req.on('close', () => {
            clearInterval(heartbeat)
            unsubscribe()
          })
          return
        }
        if (req.method !== 'POST' || url.pathname !== '/rpc') {
          sendJson(res, 404, { ok: false, error: { message: '未找到路由' } })
          return
        }
        if (token && !bearerMatches(req.headers.authorization, token)) {
          sendJson(res, 401, { ok: false, error: { message: '未授权' } })
          return
        }
        const body = asRecord(await readBody(req))
        const method = typeof body.method === 'string' ? body.method : ''
        if (!method) throw new Error('缺少 method')
        const result = await core.dispatch(method, body.params)
        sendJson(res, 200, { ok: true, result })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { message: error instanceof Error ? error.message : String(error) } })
      }
    })()
  })

  const socketPath = options.socketPath
  if (socketPath) {
    if (process.platform === 'win32') throw new Error('当前平台不支持 Unix domain socket')
    try {
      const info = lstatSync(socketPath)
      if (!info.isSocket()) throw new Error('socket 路径已存在且不是 socket 文件')
      unlinkSync(socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    const onListening = (): void => {
      server.off('error', reject)
      resolve()
    }
    if (socketPath) server.listen(socketPath, onListening)
    else server.listen(options.port ?? 0, host, onListening)
  })
  if (socketPath) {
    try {
      chmodSync(socketPath, 0o600)
    } catch {
      // 权限收紧失败不阻断本机监听；生产由上层确保目录 0700。
    }
  }
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    server,
    url: socketPath ? `unix:${socketPath}` : `http://${host}:${port}`,
    port: socketPath ? 0 : port,
    ...(socketPath ? { socketPath } : {}),
    close: async () => {
      await core.dispose()
      await new Promise<void>((resolve) => {
        server.close(() => {
          if (socketPath) {
            try {
              unlinkSync(socketPath)
            } catch {
              // socket 可能已被外部清理。
            }
          }
          resolve()
        })
      })
    },
  }
}

/**
 * stdio 传输（每行一个 JSON 请求/响应）：用于 CLI、容器和无法开放本地端口的自动化环境。
 * 请求 { id?, method, params }；响应 { id, ok, result } 或 { id, ok:false, error:{message} }。
 */
export async function runHeadlessStdio(
  input: IncomingMessage | NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: HeadlessServerOptions = {},
): Promise<void> {
  const core = createHeadlessCore(options)
  const unsubscribeEvents = options.emitEvents
    ? core.events.subscribe((event) => {
        output.write(`${JSON.stringify({ event })}\n`)
      })
    : undefined
  const rl = createInterface({ input: input as NodeJS.ReadableStream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
    if (!line.trim()) continue
    let request: Record<string, unknown>
    try {
      request = asRecord(JSON.parse(line))
    } catch {
      output.write(`${JSON.stringify({ id: null, ok: false, error: { message: '请求 JSON 无效' } })}\n`)
      continue
    }
    const id = request.id ?? null
    const method = typeof request.method === 'string' ? request.method : ''
    try {
      if (!method) throw new Error('缺少 method')
      const result = await core.dispatch(method, request.params)
      output.write(`${JSON.stringify({ id, ok: true, result })}\n`)
    } catch (error) {
      output.write(
        `${JSON.stringify({ id, ok: false, error: { message: error instanceof Error ? error.message : String(error) } })}\n`,
      )
    }
    }
  } finally {
    unsubscribeEvents?.()
    await core.dispose()
  }
}
