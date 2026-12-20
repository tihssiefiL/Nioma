import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { RemotePairRequestParams, RemotePairStatusParams, RemoteRpcResponse } from '@nioma/protocol'
import { RemoteError, type RemoteService } from './remote-service'

const MAX_BODY_BYTES = 64 * 1024

/**
 * 本机远程接入 HTTP 服务：只监听 127.0.0.1，只信任带有效 Bridge token 的请求。
 *
 * - `POST /remote`：Bridge 转发已配对设备的签名信封（RemoteRequestEnvelope）；
 * - `POST /remote/pair`：Bridge 转发未配对手机的配对请求（一次性码 + 新公钥签名）。
 *
 * 无 Bridge token / 未启用时不接受任何请求；config.enabled 为 false 时服务本身不监听。
 */
export class RemoteHttpServer {
  private server: Server | null = null
  private boundPort: number | undefined
  private lastError: string | undefined

  constructor(private readonly service: RemoteService) {}

  get running(): boolean {
    return this.server !== null
  }

  status(): { running: boolean; address: string; error?: string } {
    const port = this.boundPort ?? this.service.getConfig().port
    return {
      running: this.running,
      address: `http://127.0.0.1:${port}/remote`,
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  async start(port: number): Promise<void> {
    if (this.server?.listening && this.boundPort === port) return
    if (this.server) await this.stop()
    this.lastError = undefined
    const server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(
          JSON.stringify({
            ok: false,
            error: {
              code: 'REMOTE_INVALID_INPUT',
              message: error instanceof Error ? error.message : 'internal error',
            },
          } satisfies RemoteRpcResponse),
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
      server.closeIdleConnections?.()
    })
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

  private readBody(req: IncomingMessage): Promise<string> {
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

  private writeError(res: ServerResponse, status: number, code: string, message: string): void {
    this.writeJson(res, status, { ok: false, error: { code, message } })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = this.boundPort ?? this.service.getConfig().port
    if (!this.hostAllowed(req, port)) {
      this.writeError(res, 403, 'REMOTE_INVALID_INPUT', 'Host 不被允许')
      return
    }
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
    const paths = new Set([
      '/remote',
      '/remote/pair',
      '/remote/pair/status',
      '/remote/bridge/heartbeat',
    ])
    if (!paths.has(url.pathname)) {
      this.writeError(res, 404, 'REMOTE_INVALID_INPUT', 'Not found')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (!this.service.getConfig().enabled) {
      this.writeError(res, 503, 'REMOTE_DISABLED', '远程连接未启用')
      return
    }
    const authorization = req.headers.authorization ?? ''
    const match = /^Bearer\s+(.+)$/i.exec(authorization)
    const token = match?.[1]?.trim() ?? ''
    const bridgeId = token ? this.service.verifyBridgeToken(token) : undefined
    if (!bridgeId) {
      this.writeError(res, 401, 'REMOTE_AUTH_FAILED', 'Bridge 凭据无效或已撤销')
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(await this.readBody(req))
    } catch {
      this.writeError(res, 400, 'REMOTE_INVALID_INPUT', '请求体不是合法 JSON')
      return
    }

    if (url.pathname === '/remote/pair') {
      try {
        const result = this.service.submitPairRequest((parsed ?? {}) as RemotePairRequestParams)
        this.writeJson(res, 200, { ok: true, result })
      } catch (error) {
        if (error instanceof RemoteError) {
          const status = error.code === 'REMOTE_PAIRING_LOCKED' ? 429 : 400
          this.writeError(res, status, error.code, error.message)
        } else {
          throw error
        }
      }
      return
    }

    // 手机轮询桌面确认结果，以及 Bridge 周期心跳：均只信任带有效 Bridge token 的请求。
    if (url.pathname === '/remote/pair/status') {
      try {
        const result = this.service.pairStatus((parsed ?? {}) as RemotePairStatusParams)
        this.writeJson(res, 200, { ok: true, result })
      } catch (error) {
        if (error instanceof RemoteError) this.writeError(res, 400, error.code, error.message)
        else throw error
      }
      return
    }
    if (url.pathname === '/remote/bridge/heartbeat') {
      const result = this.service.bridgeHeartbeat(bridgeId, parsed)
      this.writeJson(res, 200, { ok: true, result })
      return
    }

    const response = this.service.handleRpc(parsed)
    // 协议层错误统一 200 + ok:false，HTTP 层只表达传输 / 认证 / 开关。
    this.writeJson(res, 200, response)
  }
}
