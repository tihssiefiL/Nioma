/**
 * Round 24.4.1：内存 MCP Transport + 可控制 MCP Server fixture。
 *
 * 通过 Pi `createMcpExtension({ createTransport })` 注入，不启动外部进程、不访问网络。
 * 支持：延迟暴露（deferred）工具、调用计数、断开/重连与工具目录变化模拟。
 */
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'
import * as pi from '@earendil-works/pi-coding-agent'

export interface FixtureMcpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
  /** 返回文本结果；默认回显参数。 */
  respond?: (args: Record<string, unknown>) => string
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number
  method?: string
  params?: Record<string, unknown>
}

type MessageListener = (message: unknown) => void
type ErrorListener = (error: Error) => void
type CloseListener = () => void

export interface FakeMcpTransport {
  start(): Promise<void>
  send(message: unknown, options?: unknown): Promise<void>
  close(): Promise<void>
  onMessage(listener: MessageListener): () => void
  onError(listener: ErrorListener): () => void
  onClose(listener: CloseListener): () => void
}

export interface FixtureMcpServerHandle {
  readonly name: string
  readonly calls: Array<{ tool: string; args: Record<string, unknown> }>
  readonly listCalls: number
  readonly connectFailureCount: number
  readonly everConnected: boolean
  setTools(tools: FixtureMcpTool[]): void
  setOnline(online: boolean): void
  disconnect(): void
  setConnectAllowed(allowed: boolean): void
  transportFactory(): FakeMcpTransport
  config: Record<string, unknown>
}

export interface FixtureMcpOptions {
  name: string
  tools: FixtureMcpTool[]
  exposure?: 'deferred' | 'direct' | 'hidden' | 'codemode'
  toolExposure?: Record<string, 'deferred' | 'direct' | 'hidden' | 'codemode'>
}

/** 创建单个内存 MCP 服务：返回 handle（含 client 侧 transport 工厂）与注册配置。 */
export function createFixtureMcpServer(options: FixtureMcpOptions): FixtureMcpServerHandle {
  let tools = [...options.tools]
  let online = true
  let connectAllowed = true
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  let listCalls = 0
  let connectFailures = 0
  let everConnected = false
  let activeTransport: FakeMcpTransport | null = null

  const config: Record<string, unknown> = {
    command: `mock-mcp-${options.name}`,
    args: [],
    exposure: options.exposure ?? 'deferred',
    ...(options.toolExposure ? { toolExposure: options.toolExposure } : {}),
  }

  const transportFactory = (): FakeMcpTransport => {
    const messageListeners = new Set<MessageListener>()
    const errorListeners = new Set<ErrorListener>()
    const closeListeners = new Set<CloseListener>()
    let started = false
    let closed = false

    const emitMessage = (message: unknown): void => {
      if (closed) return
      queueMicrotask(() => {
        for (const listener of [...messageListeners]) listener(message)
      })
    }
    const emitError = (error: Error): void => {
      for (const listener of [...errorListeners]) listener(error)
    }
    const emitClose = (): void => {
      if (closed) return
      closed = true
      for (const listener of [...closeListeners]) listener()
    }

    const transport: FakeMcpTransport = {
      async start() {
        if (!connectAllowed) {
          connectFailures += 1
          throw new Error('mock mcp connect refused')
        }
        if (!online) {
          connectFailures += 1
          throw new Error('mock mcp server offline')
        }
        started = true
        everConnected = true
      },
      async send(message) {
        if (!started || closed) throw new Error('mock mcp transport closed')
        const request = message as JsonRpcRequest
        if (request.id === undefined) return
        const reply = (result: unknown): void => {
          emitMessage({ jsonrpc: '2.0', id: request.id, result })
        }
        const replyError = (code: number, text: string): void => {
          emitMessage({ jsonrpc: '2.0', id: request.id, error: { code, message: text } })
        }
        if (!online) {
          throw new Error('mock mcp server offline')
        }
        const method = request.method ?? ''
        if (method === 'initialize') {
          reply({
            protocolVersion: '2025-11-25',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: options.name, version: '1.0.0' },
          })
          return
        }
        if (method === 'ping') {
          reply({})
          return
        }
        if (method === 'tools/list') {
          listCalls += 1
          reply({
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description ?? `fixture mcp tool ${tool.name}`,
              inputSchema: tool.inputSchema ?? {
                type: 'object',
                properties: {
                  query: { type: 'string', description: '查询关键词' },
                },
                required: [],
              },
            })),
          })
          return
        }
        if (method === 'tools/call') {
          const params = request.params ?? {}
          const toolName = String(params.name ?? '')
          const args = (params.arguments as Record<string, unknown> | undefined) ?? {}
          calls.push({ tool: toolName, args })
          const definition = tools.find((tool) => tool.name === toolName)
          if (!definition) {
            replyError(-32602, `unknown tool ${toolName}`)
            return
          }
          let text: string
          try {
            text = definition.respond
              ? definition.respond(args)
              : `mock-mcp:${options.name}:${toolName}:${JSON.stringify(args)}`
          } catch (error) {
            replyError(-32000, error instanceof Error ? error.message : String(error))
            return
          }
          reply({ content: [{ type: 'text', text }], isError: false })
          return
        }
        if (method === 'resources/list') {
          reply({ resources: [] })
          return
        }
        if (method === 'resources/templates/list') {
          reply({ resourceTemplates: [] })
          return
        }
        if (method === 'prompts/list') {
          reply({ prompts: [] })
          return
        }
        replyError(-32601, `method not found: ${method}`)
      },
      async close() {
        emitClose()
      },
      onMessage(listener) {
        messageListeners.add(listener)
        return () => messageListeners.delete(listener)
      },
      onError(listener) {
        errorListeners.add(listener)
        return () => errorListeners.delete(listener)
      },
      onClose(listener) {
        closeListeners.add(listener)
        return () => closeListeners.delete(listener)
      },
    }
    activeTransport = transport
    return transport
  }

  return {
    name: options.name,
    calls,
    get listCalls() {
      return listCalls
    },
    get connectFailureCount() {
      return connectFailures
    },
    get everConnected() {
      return everConnected
    },
    setTools(next) {
      tools = [...next]
    },
    setOnline(next) {
      online = next
    },
    disconnect() {
      const current = activeTransport
      if (!current) return
      void current.close()
    },
    setConnectAllowed(allowed) {
      connectAllowed = allowed
    },
    transportFactory,
    config,
  }
}

/**
 * 组装 MCP 扩展工厂：首个工厂连接所有内存服务，第二个工厂把服务注册进 Pi。
 * 可选附带 tool_search 扩展（D 模式 / deferred 暴露需要）。
 */
export function createFixtureMcpExtensionFactories(
  servers: readonly FixtureMcpServerHandle[],
  options: { toolSearch: boolean },
): ExtensionFactory[] {
  const byName = new Map(servers.map((server) => [server.name, server]))
  const factories: ExtensionFactory[] = []
  if (servers.length > 0) {
    factories.push(
      pi.createMcpExtension({
        createTransport: (entry) => {
          const server = byName.get(entry.name)
          if (!server) throw new Error(`unknown fixture mcp server ${entry.name}`)
          return server.transportFactory() as never
        },
        startupWaitMs: 3000,
      }),
      (extensionPi) => {
        for (const server of servers) {
          extensionPi.registerMcpServer(server.name, server.config as never)
        }
      },
    )
  }
  if (options.toolSearch) factories.push(pi.createToolSearchExtension())
  return factories
}
