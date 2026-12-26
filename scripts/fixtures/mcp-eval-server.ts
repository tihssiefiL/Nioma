#!/usr/bin/env bun
/**
 * 可控本地 MCP 测试服务器（第七轮上下文测量专用夹具）。
 *
 * 仅使用合成数据：通过 stdio 换行分隔 JSON-RPC 提供 tools/list 与 tools/call。
 * 不访问网络、不读写用户项目、不记录任何真实凭据或对话。
 */
const tools = [
  {
    name: 'lookup_fixture',
    description: '查询隔离测试夹具里的合成条目，返回标题与摘要（本地 MCP 测试工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '合成条目查询关键词' },
        limit: { type: 'number', description: '最多返回条数，默认 5' },
      },
      required: ['query'],
    },
  },
  {
    name: 'summarize_fixture',
    description: '汇总隔离测试夹具里的合成测试记录，返回条目数量与总字数（本地 MCP 测试工具）。',
    inputSchema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: '可选的合成标签过滤' },
        includeDetails: { type: 'boolean', description: '是否附带逐条明细' },
      },
      required: [],
    },
  },
]

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  buffer += chunk
  let index = buffer.indexOf('\n')
  while (index >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line) handle(line)
    index = buffer.indexOf('\n')
  }
})
process.stdin.on('end', () => process.exit(0))

function handle(line: string): void {
  let message: { id?: unknown; method?: unknown; params?: unknown }
  try {
    message = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown }
  } catch {
    return
  }
  const { id, method, params } = message
  if (method === 'notifications/initialized' || id === undefined) return
  if (method === 'initialize') {
    const requested =
      typeof params === 'object' && params && typeof (params as { protocolVersion?: unknown }).protocolVersion === 'string'
        ? (params as { protocolVersion: string }).protocolVersion
        : '2025-06-18'
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requested,
        capabilities: { tools: {} },
        serverInfo: { name: 'nioma-eval-mcp', version: '0.1.0' },
      },
    })
    return
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } })
    return
  }
  if (method === 'tools/call') {
    const call = (params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> }
    const name = typeof call.name === 'string' ? call.name : ''
    evaluateToolInput(call.arguments ?? {})
    send({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: `fixture result for ${name || 'unknown'}` }],
        isError: false,
      },
    })
    return
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } })
}

function evaluateToolInput(input: Record<string, unknown>): void {
  // 只接受并丢弃合成参数；不落盘、不执行命令。
  void input
}
