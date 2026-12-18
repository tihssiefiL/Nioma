/**
 * Shell 路径形态、命令逃逸与 macOS seatbelt 沙箱的公共工具。
 *
 * 从 granted-bash 拆出来，是因为 persistent-shell 也需要这几个 helper；
 * 若它直接导入 granted-bash，granted-bash 就落进 agent 运行时的静态依赖图，
 * agent.ts 里对 granted-bash 的动态导入便无法拆出独立 chunk。这里只放
 * 无状态纯函数与常量，不引入业务模块。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'

/**
 * POSIX spellings a Git Bash / MSYS shell may report for one Windows path.
 *
 * `$PWD` inside Git Bash is `/c/code/demo` while the grant root arrives as
 * `C:\code\demo`, so a guard built from the raw root can never match and every
 * command is rejected as an escape. Both drive forms are emitted because MSYS
 * uses `/c/…` and Cygwin uses `/cygdrive/c/…`.
 */
export function toShellPaths(path: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'win32') return [path]

  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(path)
  if (drive) {
    const letter = (drive[1] ?? '').toLowerCase()
    const rest = (drive[2] ?? '').replace(/\\/g, '/').replace(/\/+$/, '')
    const tail = rest ? `/${rest}` : ''
    return [`/${letter}${tail}`, `/cygdrive/${letter}${tail}`]
  }

  // UNC share: `\\server\share\dir` becomes `//server/share/dir`.
  if (path.startsWith('\\\\')) {
    return [`//${path.slice(2).replace(/\\/g, '/')}`.replace(/\/+$/, '')]
  }

  return [path]
}

/**
 * 把 shell 报回来的路径转回本地形态。Git Bash 的 `$PWD` 是 `/c/code/demo`，
 * 而面板与工具结果里该显示 `C:\code\demo`。非 Windows 或本就已是本地
 * 形态的路径原样返回。
 */
export function fromShellPath(path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return path

  const normalized = path.replace(/\\/g, '/')
  const drive = /^\/(?:cygdrive\/)?([A-Za-z])(\/.*)?$/.exec(normalized)
  if (drive) {
    const letter = (drive[1] ?? '').toUpperCase()
    const rest = (drive[2] ?? '').replace(/\//g, '\\')
    return `${letter}:${rest || '\\'}`
  }

  // `//server/share` 是 UNC 路径的双斜杠形式。
  if (normalized.startsWith('//')) {
    return normalized.replace(/\//g, '\\')
  }

  return path
}

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/**
 * Device sinks the profile always allows as exact-file literals. The list is
 * the one place both the profile builder and write-scope detection read, so a
 * shell redirect into a sink (`2>/dev/null`) never looks like a write to the
 * `/dev` directory.
 */
export const SANDBOX_LITERAL_WRITE_SINKS: readonly string[] = [
  '/dev/null',
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
]

/** macOS only; deprecated but still functional. Falls back to guard-only. */
export function isSandboxAvailable(): boolean {
  return process.platform === 'darwin' && existsSync(SANDBOX_EXEC)
}

/** Escape a path for use inside an SBPL double-quoted string. */
function escapeSbpl(path: string): string {
  return path.replace(/[\\"]/g, '\\$&')
}

/** POSIX single-quote escaping for embedding in a shell command line. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Seatbelt profile: allow everything, then deny all writes, then re-allow
 * writes under granted roots plus the pragmatic zones a toolchain needs
 * (system temp, package-manager caches) and the device sinks a shell needs.
 * Later rules win in SBPL. Reads and network stay open — this is write
 * isolation, not full confinement.
 */
export function buildSandboxProfile(
  writeRoots: string[],
  home = homedir(),
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
): string {
  const subpaths = [
    ...writeRoots,
    '/private/var/folders',
    '/var/folders',
    '/private/tmp',
    '/tmp',
    join2(home, '.npm'),
    join2(home, '.bun'),
    join2(home, '.cache'),
    join2(home, 'Library/Caches'),
  ]
  const lines = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    ...subpaths.map((path) => `(allow file-write* (subpath "${escapeSbpl(path)}"))`),
    ...literals.map((path) => `(allow file-write* (literal "${escapeSbpl(path)}"))`),
  ]
  return lines.join('\n')
}

function join2(base: string, tail: string): string {
  return `${base}/${tail}`
}

/** Run an already-guarded command inside the seatbelt write sandbox. */
export function wrapWithSandbox(
  guardedCommand: string,
  writeRoots: string[],
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
): string {
  const profile = buildSandboxProfile(writeRoots, homedir(), literals)
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(guardedCommand)}`
}
