import type { McpServerConfig, McpSessionChoice, SessionMode } from '@nioma/protocol'

/** MCP default for a session that never chose one. */
export function defaultMcpChoiceFor(mode: SessionMode): McpSessionChoice {
  return mode === 'chat' ? { mode: 'off' } : { mode: 'auto' }
}

/** Server names a picked choice points at, filtered to servers that exist now. */
export function mcpActiveServerNames(
  choice: McpSessionChoice,
  servers: McpServerConfig[],
): string[] {
  if (choice.mode !== 'picked') return []
  const known = new Set(servers.map((server) => server.name))
  return choice.servers.filter((name) => known.has(name))
}

/** Short trigger label for the composer control. */
export function mcpTriggerLabel(choice: McpSessionChoice, servers: McpServerConfig[]): string {
  if (choice.mode === 'off') return 'MCP 关'
  if (choice.mode === 'auto') return 'MCP 自动'
  const active = mcpActiveServerNames(choice, servers)
  return active.length === 0 ? 'MCP 未选' : `MCP · ${active.length}`
}

/**
 * Toggle one server inside a picked choice. Removing the last picked server
 * falls back to `auto`, which is exactly what the main process would normalize
 * an empty pick to — the control never shows a state saving would change.
 */
export function withMcpServerToggled(
  choice: McpSessionChoice,
  name: string,
  enabled: boolean,
): McpSessionChoice {
  const current = new Set(choice.mode === 'picked' ? choice.servers : [])
  if (enabled) current.add(name)
  else current.delete(name)

  const servers = [...current]
  if (servers.length === 0) return { mode: 'auto' }
  return { mode: 'picked', servers }
}

export function isMcpChoiceEqual(left: McpSessionChoice, right: McpSessionChoice): boolean {
  if (left.mode !== right.mode) return false
  if (left.mode !== 'picked' || right.mode !== 'picked') return true
  if (left.servers.length !== right.servers.length) return false
  const rightSet = new Set(right.servers)
  return left.servers.every((name) => rightSet.has(name))
}
