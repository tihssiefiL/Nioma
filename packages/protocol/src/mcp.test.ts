import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MCP_TIMEOUT_SECONDS,
  describeMcpServer,
  isMcpSessionChoice,
  mcpToolNamespace,
  mcpToolPattern,
  normalizeMcpSessionChoice,
  parseMcpServersJson,
  parseStoredMcpServer,
  sharesMcpToolNamespace,
  toStoredMcpServer,
  validateMcpServerConfig,
  type McpServerConfig,
} from './mcp'

describe('validateMcpServerConfig', () => {
  it('accepts a stdio server and keeps optional fields', () => {
    const config = validateMcpServerConfig({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      env: { TOKEN: '${TOKEN}' },
      cwd: ' /tmp ',
      description: ' 本地记忆 ',
      timeout: 12.4,
    })

    expect(config).toEqual({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      env: { TOKEN: '${TOKEN}' },
      cwd: '/tmp',
      description: '本地记忆',
      enabled: true,
      timeout: 12,
    })
  })

  it('accepts an HTTP server and normalizes the URL', () => {
    const config = validateMcpServerConfig({
      name: 'docs',
      url: 'https://example.com/mcp/',
      headers: { Authorization: 'Bearer ${DOCS_TOKEN}' },
      enabled: false,
    })

    expect(config.transport).toBe('http')
    expect(config.url).toBe('https://example.com/mcp/')
    expect(config.headers).toEqual({ Authorization: 'Bearer ${DOCS_TOKEN}' })
    expect(config.enabled).toBe(false)
    expect(config.timeout).toBe(DEFAULT_MCP_TIMEOUT_SECONDS)
  })

  it('infers the transport from the fields when it is not declared', () => {
    expect(validateMcpServerConfig({ name: 'local', command: 'node' }).transport).toBe('stdio')
    expect(validateMcpServerConfig({ name: 'remote', url: 'http://localhost:3000' }).transport).toBe(
      'http',
    )
  })

  it('rejects names that would break the mcp__<name>__<tool> tool name', () => {
    for (const name of ['', ' Memory ', 'mémory', 'memo ry', '-memory', 'a'.repeat(41)]) {
      expect(() => validateMcpServerConfig({ name, command: 'node' })).toThrow()
    }
    expect(validateMcpServerConfig({ name: 'mem-ory_2', command: 'node' }).name).toBe('mem-ory_2')
  })

  it('requires the transport specific field', () => {
    expect(() => validateMcpServerConfig({ name: 'x' })).toThrow('请选择传输方式')
    expect(() => validateMcpServerConfig({ name: 'x', transport: 'stdio' })).toThrow('启动命令')
    expect(() => validateMcpServerConfig({ name: 'x', transport: 'http' })).toThrow('URL')
  })

  it('rejects non-http URLs and the retired SSE transport', () => {
    expect(() => validateMcpServerConfig({ name: 'x', url: 'ftp://example.com' })).toThrow()
    expect(() => validateMcpServerConfig({ name: 'x', url: 'not a url' })).toThrow('URL 格式')
    expect(() => validateMcpServerConfig({ name: 'x', type: 'sse', url: 'https://a/b' })).toThrow(
      'SSE',
    )
  })

  it('clamps the timeout into the supported range', () => {
    expect(validateMcpServerConfig({ name: 'x', command: 'n' , timeout: 0 }).timeout).toBe(1)
    expect(validateMcpServerConfig({ name: 'x', command: 'n', timeout: 99_999 }).timeout).toBe(600)
    expect(validateMcpServerConfig({ name: 'x', command: 'n', timeout: 'abc' }).timeout).toBe(
      DEFAULT_MCP_TIMEOUT_SECONDS,
    )
  })

  it('drops blank and non-string env/header entries', () => {
    const config = validateMcpServerConfig({
      name: 'x',
      command: 'n',
      env: { ' ': 'dropped', KEEP: 'yes', NUMBER: 1 },
      args: ['', '  ', '-y'],
    })
    expect(config.env).toEqual({ KEEP: 'yes' })
    expect(config.args).toEqual(['-y'])
  })
})

describe('stored server shape', () => {
  const stdio: McpServerConfig = {
    name: 'memory',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'server-memory'],
    description: '记忆服务器',
    enabled: true,
    timeout: 30,
  }

  it('writes the portable mcpServers shape and reads it back', () => {
    const stored = toStoredMcpServer(stdio)
    expect(stored).toMatchObject({
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      description: '记忆服务器',
      timeout: 30,
    })
    expect(parseStoredMcpServer('memory', stored)).toEqual(stdio)
  })

  it('round-trips an HTTP server', () => {
    const http: McpServerConfig = {
      name: 'docs',
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: { 'X-Token': '${TOKEN}' },
      enabled: false,
      timeout: 60,
    }
    expect(parseStoredMcpServer('docs', toStoredMcpServer(http))).toEqual(http)
  })

  it('reports a broken entry as a message instead of throwing', () => {
    expect(typeof parseStoredMcpServer('broken', { transport: 'stdio' })).toBe('string')
  })
})

describe('tool naming', () => {
  it('maps dashes to the Pi namespace separator', () => {
    expect(mcpToolNamespace('memory')).toBe('mcp__memory')
    expect(mcpToolNamespace('my-server')).toBe('mcp__my_server')
    expect(mcpToolPattern('my-server')).toBe('mcp__my_server__*')
  })

  it('detects names that would share one namespace', () => {
    expect(sharesMcpToolNamespace('a-b', 'a_b')).toBe(true)
    expect(sharesMcpToolNamespace('a', 'b')).toBe(false)
  })
})

describe('describeMcpServer', () => {
  it('summarizes both transports', () => {
    expect(describeMcpServer({ name: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'x'] })).toBe(
      'npx -y x',
    )
    expect(describeMcpServer({ name: 'b', transport: 'http', url: 'https://a/mcp' })).toBe(
      'https://a/mcp',
    )
  })
})

describe('parseMcpServersJson', () => {
  it('parses the portable mcpServers wrapper and keeps entry fields', () => {
    const servers = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
          docs: { type: 'http', url: 'https://docs.example/mcp', headers: { Authorization: 'Bearer ${TOKEN}' } },
        },
      }),
    )

    expect(servers.map((server) => server.name)).toEqual(['memory', 'docs'])
    expect(servers[0]).toMatchObject({ transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], enabled: true })
    expect(servers[1]).toMatchObject({
      transport: 'http',
      url: 'https://docs.example/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}' },
    })
  })

  it('accepts a bare name→entry map and a single server object', () => {
    expect(parseMcpServersJson('{ "local": { "command": "node" } }').map((s) => s.name)).toEqual(['local'])
    expect(
      parseMcpServersJson('{ "name": "solo", "url": "http://localhost:3000/mcp" }'),
    ).toEqual([
      expect.objectContaining({ name: 'solo', transport: 'http', url: 'http://localhost:3000/mcp' }),
    ])
  })

  it('rejects blank, malformed and non-object input with user-facing messages', () => {
    expect(() => parseMcpServersJson('   ')).toThrow('请粘贴')
    expect(() => parseMcpServersJson('{ not json')).toThrow('JSON 解析失败')
    expect(() => parseMcpServersJson('[]')).toThrow('对象')
    expect(() => parseMcpServersJson('{ "mcpServers": [] }')).toThrow('mcpServers')
    expect(() => parseMcpServersJson('{}')).toThrow('没有 MCP 服务器')
  })

  it('names the entry that failed and refuses a partially valid paste', () => {
    expect(() =>
      parseMcpServersJson('{ "mcpServers": { "good": { "command": "node" }, "broken": { "type": "stdio" } } }'),
    ).toThrow('broken：stdio 服务器需要填写启动命令')
    expect(() =>
      parseMcpServersJson('{ "a": {}, "b": {} }'),
    ).toThrow('有 2 项无法识别')
  })

  it('refuses two entries that would share one tool namespace', () => {
    expect(() =>
      parseMcpServersJson('{ "mcpServers": { "my-docs": { "command": "a" }, "my_docs": { "command": "b" } } }'),
    ).toThrow('共享同一套工具命名')
  })
})

describe('normalizeMcpSessionChoice', () => {
  it('defaults to auto for missing or malformed input', () => {
    expect(normalizeMcpSessionChoice(undefined)).toEqual({ mode: 'auto' })
    expect(normalizeMcpSessionChoice({ mode: 'nope' })).toEqual({ mode: 'auto' })
    expect(normalizeMcpSessionChoice('off')).toEqual({ mode: 'auto' })
  })

  it('keeps off and auto as they are', () => {
    expect(normalizeMcpSessionChoice({ mode: 'off' })).toEqual({ mode: 'off' })
    expect(normalizeMcpSessionChoice({ mode: 'auto' })).toEqual({ mode: 'auto' })
  })

  it('drops servers that no longer exist and de-duplicates the rest', () => {
    expect(
      normalizeMcpSessionChoice({ mode: 'picked', servers: ['a', 'a', 'gone', 3] }, ['a', 'b']),
    ).toEqual({ mode: 'picked', servers: ['a'] })
  })

  it('falls back to auto when nothing pickable is left', () => {
    expect(normalizeMcpSessionChoice({ mode: 'picked', servers: ['gone'] }, ['a'])).toEqual({
      mode: 'auto',
    })
    expect(normalizeMcpSessionChoice({ mode: 'picked', servers: [] })).toEqual({ mode: 'auto' })
  })

  it('accepts every known server when no catalog is supplied', () => {
    expect(normalizeMcpSessionChoice({ mode: 'picked', servers: ['a', 'b'] })).toEqual({
      mode: 'picked',
      servers: ['a', 'b'],
    })
  })

  it('recognizes only structurally valid choices', () => {
    expect(isMcpSessionChoice({ mode: 'off' })).toBe(true)
    expect(isMcpSessionChoice({ mode: 'picked', servers: ['a'] })).toBe(true)
    expect(isMcpSessionChoice({ mode: 'picked' })).toBe(false)
    expect(isMcpSessionChoice(null)).toBe(false)
  })
})
