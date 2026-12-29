/**
 * 本地测试/离线评测 HTTP 服务适配器：Bun 运行时优先使用 Bun.serve，
 * 默认 Node 运行时（如 `bun run test` 启动的 Node Vitest）使用 node:http 实现
 * 等价的 Request/Response 桥接，保留真实 TCP/HTTP 请求、流式响应与中断取消。
 *
 * 监听失败（端口占用、参数错误等）在启动阶段同步抛出，和 Bun.serve 的行为一致，
 * 便于调用方快速失败并释放已创建资源。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'

export interface LocalHttpServeOptions {
  hostname: string
  port: number
  fetch: (req: Request) => Promise<Response> | Response
}

export interface LocalHttpServerHandle {
  url: URL
  stop(closeActiveConnections?: boolean): void
}

interface BunLike {
  serve?: (options: LocalHttpServeOptions) => LocalHttpServerHandle
}

function formatHost(hostname: string): string {
  if (hostname.includes(':') && !hostname.startsWith('[')) return `[${hostname}]`
  return hostname
}

function abortableDrain(res: ServerResponse, isClosed: () => boolean): Promise<void> {
  if (isClosed()) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const cleanup = (): void => {
      res.removeListener('drain', onDone)
      res.removeListener('close', onDone)
      res.removeListener('error', onDone)
    }
    const onDone = (): void => {
      cleanup()
      resolve()
    }
    res.once('drain', onDone)
    res.once('close', onDone)
    res.once('error', onDone)
  })
}

async function dispatchNodeFetch(
  options: LocalHttpServeOptions,
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  const controller = new AbortController()
  let clientClosed = false
  const onResClose = (): void => {
    if (!res.writableEnded) {
      clientClosed = true
      controller.abort()
    }
  }
  res.on('close', onResClose)
  res.on('error', () => {
    // 客户端断开或连接重置时避免未处理异常；由 close/cancel 流程释放资源。
  })

  try {
    const host = req.headers.host ?? `${options.hostname}:${port}`
    const url = new URL(req.url ?? '/', `http://${host}`)
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item)
      } else {
        headers.set(key, value)
      }
    }
    const method = req.method ?? 'GET'
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      signal: controller.signal,
    }
    if (method !== 'GET' && method !== 'HEAD') {
      init.body = Readable.toWeb(req) as unknown as BodyInit
      init.duplex = 'half'
    }
    const webRequest = new Request(url, init)
    let response: Response
    try {
      response = await options.fetch(webRequest)
    } catch (error) {
      if (clientClosed || res.destroyed) return
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `LOCAL_HTTP_HANDLER_ERROR: ${message}` } }))
      } else {
        res.destroy()
      }
      return
    }

    if (clientClosed || res.destroyed) {
      try {
        await response.body?.cancel('client-closed')
      } catch {
        // 响应体已关闭。
      }
      return
    }

    res.statusCode = response.status
    if (response.statusText && !/[\r\n]/.test(response.statusText)) {
      res.statusMessage = response.statusText
    }
    const cookies =
      typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie' && cookies.length > 0) return
      res.setHeader(key, value)
    })
    if (cookies.length > 0) res.setHeader('set-cookie', cookies)

    if (!response.body) {
      res.end()
      return
    }

    const reader = response.body.getReader()
    let bodyFailed = false
    try {
      while (!clientClosed && !res.destroyed) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.length === 0) continue
        if (!res.write(value)) {
          await abortableDrain(res, () => clientClosed || res.destroyed)
        }
      }
    } catch (error) {
      bodyFailed = true
      if (!clientClosed && !res.destroyed) {
        res.destroy(error instanceof Error ? error : undefined)
      } else {
        try {
          await reader.cancel(error)
        } catch {
          // 已取消。
        }
      }
    } finally {
      if (clientClosed || res.destroyed) {
        try {
          await reader.cancel('client-closed')
        } catch {
          // 响应流已关闭或已取消。
        }
      }
      if (!clientClosed && !res.destroyed && !bodyFailed && !res.writableEnded) {
        res.end()
      }
      res.removeListener('close', onResClose)
    }
  } catch (error) {
    if (!clientClosed && !res.destroyed) {
      const message = error instanceof Error ? error.message : String(error)
      if (!res.headersSent) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `LOCAL_HTTP_REQUEST_ERROR: ${message}` } }))
      } else {
        res.destroy()
      }
    }
  }
}

function serveNodeHttp(options: LocalHttpServeOptions): LocalHttpServerHandle {
  const hostname = options.hostname || '127.0.0.1'
  let listenError: Error | undefined
  let boundPort = options.port
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void dispatchNodeFetch(options, req, res, boundPort)
  })
  const onListenError = (error: Error): void => {
    listenError = error
  }
  server.once('error', onListenError)
  try {
    server.listen(options.port, hostname)
    // Node 对带 host 的 listen 会把内部绑定排到 nextTick；像 Bun.serve 一样同步完成
    // 绑定后才能立刻拿到端口/捕获 EADDRINUSE，保持调用方同步启动契约。
    const tick = (process as unknown as { _tickCallback?: () => void })._tickCallback
    if (typeof tick === 'function') tick.call(process)
    if (listenError) throw listenError
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('本地 HTTP 服务未能获得监听端口')
    }
    boundPort = address.port
    server.removeListener('error', onListenError)
    // 保留一个空错误监听，避免运行期间套接字错误成为未捕获异常。
    server.on('error', () => undefined)
    let stopped = false
    return {
      url: new URL(`http://${formatHost(hostname)}:${boundPort}`),
      stop(closeActiveConnections = true) {
        if (stopped) return
        stopped = true
        try {
          if (closeActiveConnections && typeof server.closeAllConnections === 'function') {
            server.closeAllConnections()
          }
        } catch {
          // 已关闭。
        }
        try {
          server.close()
        } catch {
          // 已关闭。
        }
      },
    }
  } catch (error) {
    server.removeListener('error', onListenError)
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    } catch {
      // 未监听或已关闭。
    }
    try {
      server.close()
    } catch {
      // 未监听或已关闭。
    }
    throw error
  }
}

/** 启动本地 HTTP 服务：Bun 运行时用 Bun.serve，其他运行时（Node）用 node:http。 */
export function serveLocalHttp(options: LocalHttpServeOptions): LocalHttpServerHandle {
  const bun = (globalThis as unknown as { Bun?: BunLike }).Bun
  if (typeof bun?.serve === 'function') return bun.serve(options)
  return serveNodeHttp(options)
}
