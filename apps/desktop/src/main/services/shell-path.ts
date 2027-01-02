/**
 * 用户级工具目录补全。
 *
 * 从 Finder / 桌面启动的 macOS 应用只拿到极简 PATH（`/usr/bin:/bin:/usr/sbin:/sbin`），
 * 用户 shell 配置里的 ~/.cargo/bin、/opt/homebrew/bin 等目录不会出现在主进程环境里，
 * 于是环境检测与 Agent bash 工具会误报「没有 rustc / cargo / brew」。
 *
 * 这里做两件事，只读、不改任何用户配置：
 * 1. 探测登录 Shell 的真实 PATH（带标记输出，短超时，失败静默降级）；
 * 2. 总是补上固定的用户级工具目录作为兜底（~/.cargo/bin 等）。
 *
 * 合并时保留已有顺序，只追加「绝对路径且真实存在的目录」，重复执行无副作用。
 */
import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter as posixDelimiter, isAbsolute, join } from 'node:path'

/** 标记把登录 Shell 的 PATH 与随机 motd / 插件输出分开。 */
export const LOGIN_PATH_MARKER = '__NIOMA_LOGIN_PATH__'

/** 探测登录 Shell 的超时：oh-my-zsh / conda 初始化可能较慢，但不应拖住启动。 */
const PROBE_TIMEOUT_MS = 1500

/** 常见用户级工具目录（相对 home 或绝对），某一项不存在时直接跳过。 */
const HOME_RELATIVE_DIRS: readonly string[] = [
  '.cargo/bin',
  '.local/bin',
  '.bun/bin',
  '.kiri/bin',
  '.rd/bin',
  'Library/pnpm',
]
const ABSOLUTE_DIRS: readonly string[] = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']

export interface ShellPathOptions {
  /** 待修改的环境变量对象，默认 process.env。 */
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  /** 登录 Shell 路径；默认取 SHELL，缺省回退 /bin/zsh、/bin/bash。 */
  shell?: string | null
  /** 目录存在性判断（便于单测）。 */
  isDirectory?: (path: string) => boolean
  /** 登录 Shell 探测（便于单测）；返回 stdout。 */
  probe?: (shell: string, args: string[], timeoutMs: number) => Promise<string | null>
  timeoutMs?: number
}

function isDirectoryOnDisk(path: string): boolean {
  try {
    if (!statSync(path).isDirectory()) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultProbe(shell: string, args: string[], timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const done = (value: string | null): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const child = execFile(
        shell,
        args,
        { timeout: timeoutMs, maxBuffer: 512 * 1024, env: { ...process.env, TERM: 'dumb' }, encoding: 'utf8' },
        (error, stdout) => {
          // 交互式 Shell 可能因用户配置返回非零退出码，只要输出带标记仍可用。
          if (error && !(typeof stdout === 'string' && stdout.includes(LOGIN_PATH_MARKER))) {
            done(null)
            return
          }
          done(typeof stdout === 'string' ? stdout : null)
        },
      )
      child.on('error', () => done(null))
    } catch {
      done(null)
    }
  })
}

/** 各 Shell 打印 PATH 的固定参数；-i 让 .zshrc / .bashrc 生效，-l 让登录配置生效。 */
export function probeArgsForShell(shell: string): string[] | null {
  const name = shell.split('/').pop()?.toLowerCase() ?? ''
  const command = `printf '%s' "${LOGIN_PATH_MARKER}$PATH"`
  if (name === 'zsh' || name === 'bash' || name === 'fish' || name === 'ksh' || name === 'sh') {
    return ['-ilc', command]
  }
  return null
}

/** 从带标记的 stdout 里取出 PATH 字符串；找不到标记返回 null。 */
export function parseMarkedPath(stdout: string | null): string | null {
  if (!stdout) return null
  const index = stdout.lastIndexOf(LOGIN_PATH_MARKER)
  if (index < 0) return null
  const tail = stdout.slice(index + LOGIN_PATH_MARKER.length)
  const line = tail.split(/\r?\n/)[0] ?? ''
  const value = line.trim()
  return value ? value : null
}

function splitPath(value: string, delimiter: string): string[] {
  return value
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

/** 把候选目录并入已有 PATH：保留原顺序，只追加绝对且存在的目录。 */
export function mergePathValue(
  existing: string,
  additions: readonly string[],
  options: { delimiter?: string; isAbsolute?: (path: string) => boolean; isDirectory?: (path: string) => boolean } = {},
): { value: string; added: string[] } {
  const delimiter = options.delimiter ?? posixDelimiter
  const isAbs = options.isAbsolute ?? isAbsolute
  const exists = options.isDirectory ?? isDirectoryOnDisk
  const entries = splitPath(existing, delimiter)
  const seen = new Set(entries)
  const added: string[] = []
  for (const raw of additions) {
    const candidate = raw.trim()
    if (!candidate) continue
    if (!isAbs(candidate)) continue
    if (seen.has(candidate)) continue
    if (!exists(candidate)) continue
    seen.add(candidate)
    entries.push(candidate)
    added.push(candidate)
  }
  return { value: entries.join(delimiter), added }
}

/** 登录 Shell 报告的 PATH：探测失败或无标记时返回空数组，不抛错。 */
export async function resolveLoginShellPath(options: ShellPathOptions = {}): Promise<string[]> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return []
  const shell = options.shell ?? process.env.SHELL ?? '/bin/zsh'
  const args = probeArgsForShell(shell)
  if (!args) return []
  const probe = options.probe ?? defaultProbe
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  try {
    const stdout = await probe(shell, args, timeoutMs)
    const value = parseMarkedPath(stdout)
    if (!value) return []
    return splitPath(value, posixDelimiter)
  } catch {
    return []
  }
}

/** 固定的用户级工具目录候选（不存在由合并阶段过滤）。 */
export function wellKnownToolDirs(home: string = homedir()): string[] {
  return [...HOME_RELATIVE_DIRS.map((relative) => join(home, relative)), ...ABSOLUTE_DIRS]
}

/**
 * 把登录 Shell PATH 与固定工具目录并入 `env.PATH`。
 * 返回本次新增的目录；已存在时返回空数组（幂等），任何异常都不外抛。
 */
export async function augmentShellPath(options: ShellPathOptions = {}): Promise<{
  value: string
  added: string[]
}> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const existingKey = platform === 'win32' ? 'Path' : 'PATH'
  const existing = env[existingKey] ?? env.PATH ?? ''
  try {
    if (platform === 'win32') return { value: existing, added: [] }
    const home = options.home ?? homedir()
    const probed = await resolveLoginShellPath({ ...options, platform, home })
    const candidates = [...probed, ...wellKnownToolDirs(home)]
    const merged = mergePathValue(existing, candidates, {
      ...(options.isDirectory ? { isDirectory: options.isDirectory } : {}),
    })
    if (merged.added.length > 0) env[existingKey] = merged.value
    return merged
  } catch {
    return { value: existing, added: [] }
  }
}
