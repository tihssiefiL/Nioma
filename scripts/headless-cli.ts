/**
 * Nioma Headless CLI 客户端（H1）：
 * 通过 HTTP 或 Unix domain socket 调用 Headless Core 的 JSON-RPC。
 *
 * 用法：
 *   bun run headless:cli [--url=http://127.0.0.1:PORT | --socket=/path] [--token=TOKEN] <command> [...args]
 *
 * 命令：
 *   health                                   GET /health
 *   projects                                 projects.list
 *   sessions <projectId>                     sessions.list
 *   search <query>                           sessions.search
 *   read <projectId> <path>                  files.read
 *   export <sessionId> [markdown|json]       sessions.export（输出正文内容）
 *   call <method> [jsonParams]               通用 JSON-RPC 调用
 */
import { request as httpRequest } from 'node:http'

interface CliOptions {
  url?: string
  socket?: string
  token?: string
  since?: string
}

function usage(): string {
  return [
    '用法: headless-cli [--url=URL | --socket=PATH] [--token=TOKEN] <command> [...args]',
    '命令: health | projects | sessions <projectId> | search <query> | read <projectId> <path> | write <projectId> <path> <content> | stat <projectId> <path> | export <sessionId> [markdown|json] | call <method> [jsonParams] | events [--since=N]',
    '环境变量: NIOMA_HEADLESS_URL / NIOMA_HEADLESS_SOCKET / NIOMA_HEADLESS_TOKEN',
  ].join('\n')
}

function parseArgs(argv: string[]): { options: CliOptions; positional: string[] } {
  const options: CliOptions = {
    ...(process.env.NIOMA_HEADLESS_URL ? { url: process.env.NIOMA_HEADLESS_URL } : {}),
    ...(process.env.NIOMA_HEADLESS_SOCKET ? { socket: process.env.NIOMA_HEADLESS_SOCKET } : {}),
    ...(process.env.NIOMA_HEADLESS_TOKEN ? { token: process.env.NIOMA_HEADLESS_TOKEN } : {}),
  }
  const positional: string[] = []
  for (const arg of argv) {
    if (arg.startsWith('--url=')) options.url = arg.slice('--url='.length)
    else if (arg.startsWith('--socket=')) options.socket = arg.slice('--socket='.length)
    else if (arg.startsWith('--token=')) options.token = arg.slice('--token='.length)
    else if (arg.startsWith('--since=')) options.since = arg.slice('--since='.length)
    else positional.push(arg)
  }
  return { options, positional }
}

function requestJson(options: CliOptions, path: string, body?: unknown): Promise<any> {
  const payload = body === undefined ? null : JSON.stringify(body)
  const headers: Record<string, string> = {
    ...(payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {}),
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
  }
  return new Promise((resolve, reject) => {
    const onResponse = (res: import('node:http').IncomingMessage): void => {
      let text = ''
      res.on('data', (chunk) => { text += String(chunk) })
      res.on('end', () => {
        let parsed: unknown
        try {
          parsed = text ? JSON.parse(text) : {}
        } catch {
          reject(new Error(`响应不是有效 JSON（HTTP ${res.statusCode ?? 0}）`))
          return
        }
        if ((res.statusCode ?? 0) >= 400) {
          const message = (parsed as { error?: { message?: string } }).error?.message ?? `HTTP ${res.statusCode ?? 0}`
          reject(new Error(message))
          return
        }
        if (parsed && typeof parsed === 'object' && 'ok' in parsed && (parsed as { ok?: boolean }).ok === false) {
          const message = (parsed as { error?: { message?: string } }).error?.message ?? '请求失败'
          reject(new Error(message))
          return
        }
        resolve((parsed as { result?: unknown }).result ?? parsed)
      })
    }
    let req: import('node:http').ClientRequest
    if (options.socket) {
      req = httpRequest(
        { socketPath: options.socket, path, method: body === undefined ? 'GET' : 'POST', headers },
        onResponse,
      )
    } else if (options.url) {
      const url = new URL(options.url)
      req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: path,
          method: body === undefined ? 'GET' : 'POST',
          headers,
        },
        onResponse,
      )
    } else {
      reject(new Error('缺少 --url 或 --socket（或用 NIOMA_HEADLESS_URL / NIOMA_HEADLESS_SOCKET 指定）'))
      return
    }
    req.setTimeout(15_000, () => {
      req.destroy(new Error('请求超时'))
    })
    req.once('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

function streamEvents(options: CliOptions): Promise<void> {
  const path = options.since !== undefined ? `/events?since=${encodeURIComponent(options.since)}` : '/events'
  const headers: Record<string, string> = {
    accept: 'text/event-stream',
    ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
  }
  return new Promise((resolve, reject) => {
    const onResponse = (res: import('node:http').IncomingMessage): void => {
      if ((res.statusCode ?? 0) >= 400) {
        res.resume()
        reject(new Error(`HTTP ${res.statusCode ?? 0}`))
        return
      }
      let buffer = ''
      res.on('data', (chunk) => {
        buffer += String(chunk)
        let cut = buffer.indexOf('\n\n')
        while (cut >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          for (const line of block.split('\n')) {
            if (line.startsWith('data: ')) console.log(line.slice(6))
          }
          cut = buffer.indexOf('\n\n')
        }
      })
      res.on('end', () => resolve())
      res.on('error', reject)
    }
    let req: import('node:http').ClientRequest
    if (options.socket) {
      req = httpRequest({ socketPath: options.socket, path, method: 'GET', headers }, onResponse)
    } else if (options.url) {
      const url = new URL(options.url)
      req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path,
          method: 'GET',
          headers,
        },
        onResponse,
      )
    } else {
      reject(new Error('缺少 --url 或 --socket（或用 NIOMA_HEADLESS_URL / NIOMA_HEADLESS_SOCKET 指定）'))
      return
    }
    const stop = (): void => {
      req.destroy()
      resolve()
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    req.once('error', (error) => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve()
      else reject(error)
    })
    req.end()
  })
}

function call(options: CliOptions, method: string, params?: unknown): Promise<any> {
  return requestJson(options, '/rpc', { method, params: params ?? {} })
}

async function main(): Promise<void> {
  const { options, positional } = parseArgs(process.argv.slice(2))
  const [command, ...args] = positional
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(usage())
    return
  }
  let result: unknown
  switch (command) {
    case 'health':
      result = await requestJson(options, '/health')
      break
    case 'projects':
      result = await call(options, 'projects.list', {})
      break
    case 'sessions':
      if (!args[0]) throw new Error('sessions 需要 projectId')
      result = await call(options, 'sessions.list', { projectId: args[0] })
      break
    case 'search':
      if (!args[0]) throw new Error('search 需要 query')
      result = await call(options, 'sessions.search', { query: args[0] })
      break
    case 'read':
      if (!args[0] || !args[1]) throw new Error('read 需要 projectId 与 path')
      result = await call(options, 'files.read', { projectId: args[0], path: args[1] })
      break
    case 'write':
      if (!args[0] || !args[1] || args[2] === undefined) throw new Error('write 需要 projectId、path 与 content')
      result = await call(options, 'files.write', { projectId: args[0], path: args[1], content: args[2] })
      break
    case 'stat':
      if (!args[0] || !args[1]) throw new Error('stat 需要 projectId 与 path')
      result = await call(options, 'files.stat', { projectId: args[0], path: args[1] })
      break
    case 'export': {
      if (!args[0]) throw new Error('export 需要 sessionId')
      const format = args[1] === 'json' ? 'json' : 'markdown'
      result = await call(options, 'sessions.export', { sessionId: args[0], format })
      const content = (result as { content?: unknown }).content
      if (typeof content === 'string') {
        process.stdout.write(content.endsWith('\n') ? content : `${content}\n`)
        return
      }
      break
    }
    case 'events':
      await streamEvents(options)
      return
    case 'call': {
      if (!args[0]) throw new Error('call 需要 method')
      let params: unknown = {}
      if (args[1]) {
        try {
          params = JSON.parse(args[1])
        } catch {
          throw new Error('params 必须是 JSON')
        }
      }
      result = await call(options, args[0], params)
      break
    }
    default:
      throw new Error(`未知命令：${command}\n${usage()}`)
  }
  console.log(JSON.stringify(result, null, 2))
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
