import {
  DEFAULT_MCP_TIMEOUT_SECONDS,
  mcpToolPattern,
  type McpRunPlan,
  type McpServerConfig,
} from '@nioma/protocol'

/** How Pi registers one server for the run (`pi.registerMcpServer` config). */
export interface McpRegistrationConfig {
  // stdio
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  // http
  url?: string
  headers?: Record<string, string>
  description?: string
  enabled: boolean
  timeout: number
  /** `direct` declares the tools to the model, `deferred` waits for tool_search. */
  exposure: 'direct' | 'deferred'
}

export interface McpServerRegistration {
  name: string
  config: McpRegistrationConfig
}

export interface McpRuntimePlan {
  registrations: McpServerRegistration[]
  /**
   * Entries to append to the session's tool allowlist. Naming an `mcp__` tool
   * also tells Pi that this allowlist should filter MCP tools at all.
   */
  toolEntries: string[]
  /**
   * Whether the run also needs the `tool_search` extension. Deferred MCP tools
   * are only reachable through it, and Pi's MCP extension activates the tool
   * solely when some extension registered it.
   */
  needsToolSearch: boolean
}

/** The allowlist entry that matches every MCP tool of every server. */
export const MCP_ALL_SERVERS_PATTERN = 'mcp__*'

/** The tool that exposes deferred tools on demand. */
export const MCP_TOOL_SEARCH = 'tool_search'

function registrationFor(
  server: McpServerConfig,
  exposure: McpRegistrationConfig['exposure'],
): McpServerRegistration {
  const base = {
    enabled: true,
    timeout: server.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS,
    exposure,
    ...(server.description ? { description: server.description } : {}),
  }

  const config: McpRegistrationConfig =
    server.transport === 'http'
      ? {
          ...base,
          url: server.url ?? '',
          ...(server.headers ? { headers: server.headers } : {}),
        }
      : {
          ...base,
          command: server.command ?? '',
          ...(server.args ? { args: server.args } : {}),
          ...(server.env ? { env: server.env } : {}),
          ...(server.cwd ? { cwd: server.cwd } : {}),
        }

  return { name: server.name, config }
}

/**
 * Turn the session's MCP choice into the two things the runtime needs: the
 * servers to register and the allowlist entries that make their tools reachable.
 *
 * - `off`: nothing is registered, so no connection is attempted at all.
 * - `auto`: servers are registered deferred and `tool_search` is enabled, so the
 *   model searches for the tools it needs instead of receiving every schema.
 * - `picked`: the picked servers are registered direct and each contributes an
 *   `mcp__<server>__*` allowlist entry, so only their tools are declared.
 */
export function buildMcpRuntimePlan(plan: McpRunPlan | undefined): McpRuntimePlan {
  const empty: McpRuntimePlan = { registrations: [], toolEntries: [], needsToolSearch: false }
  if (!plan || plan.mode === 'off') return empty

  const seen = new Set<string>()
  const servers = plan.servers.filter((server) => {
    if (server.enabled === false || seen.has(server.name)) return false
    seen.add(server.name)
    return true
  })
  if (servers.length === 0) return empty

  if (plan.mode === 'auto') {
    return {
      registrations: servers.map((server) => registrationFor(server, 'deferred')),
      toolEntries: [MCP_TOOL_SEARCH, MCP_ALL_SERVERS_PATTERN],
      needsToolSearch: true,
    }
  }

  return {
    registrations: servers.map((server) => registrationFor(server, 'direct')),
    toolEntries: servers.map((server) => mcpToolPattern(server.name)),
    needsToolSearch: false,
  }
}
