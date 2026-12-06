import { describe, expect, it } from 'vitest'
import type { McpServerConfig } from '@nioma/protocol'
import { buildMcpRuntimePlan, MCP_ALL_SERVERS_PATTERN } from './mcp-plan'

const memory: McpServerConfig = {
  name: 'memory',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-memory'],
  env: { TOKEN: '${TOKEN}' },
  description: '本地记忆',
  enabled: true,
  timeout: 30,
}

const docs: McpServerConfig = {
  name: 'my-docs',
  transport: 'http',
  url: 'https://example.com/mcp',
  headers: { Authorization: 'Bearer ${TOKEN}' },
  enabled: true,
  timeout: 60,
}

describe('buildMcpRuntimePlan', () => {
  it('registers nothing when MCP is off or the plan is missing', () => {
    expect(buildMcpRuntimePlan(undefined)).toEqual({
      registrations: [],
      toolEntries: [],
      needsToolSearch: false,
    })
    expect(buildMcpRuntimePlan({ mode: 'off', servers: [memory] })).toEqual({
      registrations: [],
      toolEntries: [],
      needsToolSearch: false,
    })
  })

  it('registers nothing when no server is left', () => {
    expect(buildMcpRuntimePlan({ mode: 'auto', servers: [] }).toolEntries).toEqual([])
  })

  it('keeps auto runs deferred and enables tool_search', () => {
    const plan = buildMcpRuntimePlan({ mode: 'auto', servers: [memory, docs] })

    expect(plan.registrations.map((item) => item.config.exposure)).toEqual(['deferred', 'deferred'])
    expect(plan.toolEntries).toEqual(['tool_search', MCP_ALL_SERVERS_PATTERN])
    // Deferred tools are unreachable unless the run registers tool_search too.
    expect(plan.needsToolSearch).toBe(true)
  })

  it('maps a stdio server onto the Pi registration shape', () => {
    const [registration] = buildMcpRuntimePlan({ mode: 'picked', servers: [memory] }).registrations

    expect(registration).toEqual({
      name: 'memory',
      config: {
        enabled: true,
        timeout: 30,
        exposure: 'direct',
        description: '本地记忆',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: { TOKEN: '${TOKEN}' },
      },
    })
  })

  it('maps an HTTP server and its dash-normalized allowlist pattern', () => {
    const plan = buildMcpRuntimePlan({ mode: 'picked', servers: [docs] })

    expect(plan.registrations[0]?.config).toEqual({
      enabled: true,
      timeout: 60,
      exposure: 'direct',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${TOKEN}' },
    })
    expect(plan.toolEntries).toEqual(['mcp__my_docs__*'])
    expect(plan.needsToolSearch).toBe(false)
  })

  it('skips disabled servers and duplicate names', () => {
    const plan = buildMcpRuntimePlan({
      mode: 'picked',
      servers: [memory, { ...memory, timeout: 5 }, { ...docs, enabled: false }],
    })

    expect(plan.registrations).toHaveLength(1)
    expect(plan.registrations[0]?.config.timeout).toBe(30)
    expect(plan.toolEntries).toEqual(['mcp__memory__*'])
  })

  it('falls back to the default timeout', () => {
    const [registration] = buildMcpRuntimePlan({
      mode: 'picked',
      servers: [{ name: 'bare', transport: 'stdio', command: 'node' }],
    }).registrations

    expect(registration?.config.timeout).toBe(60)
    expect(registration?.config.description).toBeUndefined()
  })
})
