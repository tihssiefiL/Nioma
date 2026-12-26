import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, parse, sep } from 'node:path'

export function getConfigDir(): string {
  const override = process.env.NIOMA_HOME
  if (override) return override

  const dev = process.env.NIOMA_DEV === '1'
  return join(homedir(), dev ? '.nioma-dev' : '.nioma')
}

/**
 * 解析数据目录的物理路径标识：符号链接、父目录链接、相对路径、`.`、`..`、
 * 尾部斜杠以及 macOS `/tmp`→`/private/tmp` 等别名都归一到同一真实路径。
 *
 * - 已存在部分用 `realpathSync.native` 解析（Windows 同时解析 junction 与
 *   实际大小写，并去掉 `\\?\` 前缀、归一化盘符大写）；
 * - 目录尚未创建时，递归解析最近已存在的父目录真实路径再拼回缺失段，
 *   使「首次创建前/后」得到同一标识；
 * - 非「不存在」类错误（权限不足、链接循环、非法路径等）直接抛错，
 *   绝不静默退回一个全新的锁作用域。
 */
export function canonicalizeDataDirPath(input: string): string {
  if (!input) throw new Error('数据目录路径为空')
  try {
    return normalizeIdentityPath(realpathSync.native(input))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      throw new Error(
        `无法解析数据目录的真实路径：${input}（${code ?? (error instanceof Error ? error.message : 'unknown')}）`,
      )
    }
  }
  const trimmed = stripTrailingSeparators(input)
  const parent = dirname(trimmed)
  const base = basename(trimmed)
  if (!base || parent === trimmed) {
    throw new Error(`无法解析数据目录的真实路径：${input}`)
  }
  return normalizeIdentityPath(join(canonicalizeDataDirPath(parent), base))
}

function stripTrailingSeparators(input: string): string {
  const root = parse(input).root
  const separators = process.platform === 'win32' ? ['\\', '/'] : [sep]
  let result = input
  while (result.length > root.length && separators.includes(result[result.length - 1]!)) {
    result = result.slice(0, -1)
  }
  return result
}

function normalizeIdentityPath(pathValue: string): string {
  if (process.platform !== 'win32') return pathValue
  let value = pathValue
  if (value.startsWith('\\\\?\\UNC\\')) value = `\\\\${value.slice(8)}`
  else if (value.startsWith('\\\\?\\')) value = value.slice(4)
  if (/^[a-z]:/.test(value)) value = `${value[0]!.toUpperCase()}${value.slice(1)}`
  return value
}


/**
 * 自动化评测环境变量的生产边界（第九轮）。
 *
 * 打包后的正式安装版本必须忽略 NIOMA_E2E_* 隔离开关：普通环境变量误配置
 * 不能切换 userData / 单实例锁身份，也不能恢复 Playwright 注入的 mock 钥匙串
 * 行为。仅未打包的开发态与自动化评测夹具允许这些开关生效。
 */
export function resolveAutomationUserDataDir(
  env: Record<string, string | undefined>,
  packaged: boolean,
): string | undefined {
  if (packaged) return undefined
  const value = env.NIOMA_E2E_USER_DATA_DIR?.trim()
  return value || undefined
}

export function shouldRestoreRealKeychain(
  env: Record<string, string | undefined>,
  packaged: boolean,
): boolean {
  return !packaged && env.NIOMA_E2E_REAL_KEYCHAIN === '1'
}

/**
 * Electron userData 目录：按业务数据目录隔离。
 *
 * Electron 的单实例锁（`app.requestSingleInstanceLock()`）作用域是 userData
 * 目录（Windows 还包含可执行文件名）。此前 userData 固定为 `appData/Nioma`，
 * 导致开发态 `~/.nioma-dev`、正式态 `~/.nioma` 与隔离测试目录不能同时运行。
 *
 * - 正式默认目录 `~/.nioma`（按物理路径比较，兼容其本身是链接的情况）继续
 *   映射到旧的 `appData/Nioma`，保留既有浏览器存储（localStorage 等）不迁移；
 * - 其余数据目录（开发 `~/.nioma-dev`、NIOMA_HOME 隔离目录、其符号链接别名）
 *   按物理路径（`realpathSync.native`，未创建时解析最近父目录）的 sha256
 *   取 12 位十六进制，同一物理目录的不同路径访问得到同一把单实例锁；不同
 *   物理目录保持独立。
 */
export function resolveElectronUserDataDir(
  appDataDir: string,
  configDir: string = getConfigDir(),
): string {
  const canonical = canonicalizeDataDirPath(configDir)
  if (canonical === canonicalizeDataDirPath(join(homedir(), '.nioma'))) {
    return join(appDataDir, 'Nioma')
  }
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 12)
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
