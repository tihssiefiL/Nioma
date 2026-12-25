import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export function getConfigDir(): string {
  const override = process.env.NIOMA_HOME
  if (override) return override

  const dev = process.env.NIOMA_DEV === '1'
  return join(homedir(), dev ? '.nioma-dev' : '.nioma')
}

/**
 * Electron userData 目录：按业务数据目录隔离。
 *
 * Electron 的单实例锁（`app.requestSingleInstanceLock()`）作用域是 userData
 * 目录（Windows 还包含可执行文件名）。此前 userData 固定为 `appData/Nioma`，
 * 导致开发态 `~/.nioma-dev`、正式态 `~/.nioma` 与隔离测试目录不能同时运行。
 *
 * - 正式默认目录 `~/.nioma` 继续映射到旧的 `appData/Nioma`，保留既有浏览器
 *   存储（localStorage 等）不迁移；
 * - 其余数据目录（开发 `~/.nioma-dev`、NIOMA_HOME 隔离目录）按规范化绝对
 *   路径的 sha256 取 12 位十六进制，映射到独立目录，从而锁、缓存和渲染层
 *   存储都互不干扰。同一路径的显式 NIOMA_HOME 与默认路径映射同一目录。
 */
export function resolveElectronUserDataDir(
  appDataDir: string,
  configDir: string = getConfigDir(),
): string {
  const normalized = resolve(configDir)
  if (normalized === resolve(homedir(), '.nioma')) {
    return join(appDataDir, 'Nioma')
  }
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12)
  return join(appDataDir, `Nioma-${digest}`)
}

export function getChannelsPath(): string {
  return join(getConfigDir(), 'channels.json')
}

/** 凭据存储链路：旧版 FileSecretStore 的密文文件，只读迁移后清理。 */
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
