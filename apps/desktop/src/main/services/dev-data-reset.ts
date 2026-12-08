import { existsSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'

/**
 * 开发期的“模拟首次安装”：把一个数据目录从磁盘上挪走，让下一次启动
 * 读不到任何渠道、项目、会话与偏好，从而走一遍真实的首次引导。
 *
 * 两条硬约束：
 *   1. 默认只动开发目录。正式安装用的 `~/.nioma` 里是用户真实的渠道与
 *      密钥，误清一次就是重新填一遍 Key，必须显式 `allowProduction` 才放行。
 *   2. 默认改名而不是删除。备份目录留在原位置旁边，反悔时改回来即可；
 *      确认不要了再走 `purge`，或者自己删备份。
 */

/** 正式安装使用的目录名；开发态是 `.nioma-dev`。 */
export const PRODUCTION_CONFIG_DIR_NAME = '.nioma'

export type DevResetMode = 'backup' | 'purge'

export interface ResetDevDataOptions {
  /** 要清理的配置目录，通常来自 `getConfigDir()`。 */
  configDir: string
  /** `backup`（默认）改名为 `<dir>.bak-<时间戳>`；`purge` 直接删除。 */
  mode?: DevResetMode
  /** 只有明确知道自己在清真实数据时才置真。 */
  allowProduction?: boolean
  /** 备份目录名里的时间戳来源，测试用。 */
  now?: Date
}

export interface ResetDevDataResult {
  /** 被移走或删除的目录；原本就不存在时为 null。 */
  cleared: string | null
  /** 备份目录；`purge`、目录不存在或清理失败回滚时为 null。 */
  backupPath: string | null
}

/** 目录名是否属于正式安装的那一份。 */
export function isProductionConfigDir(configDir: string): boolean {
  return basename(resolve(configDir)) === PRODUCTION_CONFIG_DIR_NAME
}

function assertSafeTarget(configDir: string, allowProduction: boolean): void {
  const resolved = resolve(configDir)
  // 家目录和盘符根被误传进来时，改名的后果比“首次安装”严重得多。
  if (resolved === resolve(homedir()) || dirname(resolved) === resolved) {
    throw new Error(`拒绝清理 ${resolved}：这不是应用的数据目录`)
  }
  if (!allowProduction && isProductionConfigDir(resolved)) {
    throw new Error(
      `拒绝清理 ${resolved}：这是正式安装的数据目录。确实要清就加 --force，或先用 bun run dev 让开发态改走 ~/.nioma-dev`,
    )
  }
}

/** `20261208-160530`：本地时间，便于和日志、备份目录一一对上。 */
export function backupStamp(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return [
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
  ].join('-')
}

/** 同一秒内重复执行时不能覆盖上一份备份，顺延序号。 */
function availableBackupPath(configDir: string, stamp: string): string {
  const base = `${configDir}.bak-${stamp}`
  if (!existsSync(base)) return base
  for (let index = 2; index < 100; index += 1) {
    const candidate = `${base}-${index}`
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`备份目录名已用尽：${base}`)
}

export function resetDevData(options: ResetDevDataOptions): ResetDevDataResult {
  const { configDir, mode = 'backup', allowProduction = false, now = new Date() } = options
  assertSafeTarget(configDir, allowProduction)

  if (!existsSync(configDir)) return { cleared: null, backupPath: null }

  if (mode === 'purge') {
    rmSync(configDir, { recursive: true, force: true })
    return { cleared: configDir, backupPath: null }
  }

  const backupPath = availableBackupPath(configDir, backupStamp(now))
  try {
    renameSync(configDir, backupPath)
  } catch (cause) {
    // Windows 上还有进程占用目录里的文件时 rename 会失败。这里不改走“先删后
    // 备份”，因为半途失败会留下一个既没备份也不完整的数据目录。
    const detail = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`无法备份 ${configDir}，是不是开发模式还在运行？${detail}`)
  }
  return { cleared: configDir, backupPath }
}
