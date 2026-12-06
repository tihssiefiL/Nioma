import { homedir } from 'node:os'
import { join } from 'node:path'

export function getConfigDir(): string {
  const override = process.env.NIOMA_HOME
  if (override) return override

  const dev = process.env.NIOMA_DEV === '1'
  return join(homedir(), dev ? '.nioma-dev' : '.nioma')
}

export function getChannelsPath(): string {
  return join(getConfigDir(), 'channels.json')
}

export function getSecretsPath(): string {
  return join(getConfigDir(), 'secrets.json')
}

/** MCP servers Nioma manages, in the portable `mcpServers` shape. */
export function getMcpPath(): string {
  return join(getConfigDir(), 'mcp.json')
}

/**
 * Pi's runtime home inside Nioma's config dir. The Agent process points
 * `PI_CODING_AGENT_DIR` here so the Pi CLI's own `~/.pi/agent` (mcp.json,
 * settings, skills, crash log) can never leak into or be written by Nioma.
 */
export function getPiAgentDir(): string {
  return join(getConfigDir(), 'pi')
}
