/**
 * Shell 路径形态、命令逃逸与 macOS seatbelt 沙箱的公共工具。
 *
 * 从 granted-bash 拆出来，是因为 persistent-shell 也需要这几个 helper；
 * 若它直接导入 granted-bash，granted-bash 就落进 agent 运行时的静态依赖图，
 * agent.ts 里对 granted-bash 的动态导入便无法拆出独立 chunk。这里只放
 * 无状态纯函数与常量，不引入业务模块。
 */
import { existsSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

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

/** 任务私有沙箱临时目录前缀：每次 Bash 执行一个，互不复用。 */
export const SANDBOX_TASK_TEMP_PREFIX = 'nioma-bash-'

/**
 * 工具链真正需要的运行时缓存目录（每用户一份，不是任务临时空间）。
 *
 * 这是可写运行时白名单的唯一来源；系统临时目录（`/tmp`、`/private/var/folders`
 * 整棵树）不再全局放开——每次执行改为注入一个任务私有的 TMPDIR（见
 * {@link createSandboxTaskTempDir}），避免不同任务之间共享可写临时空间。
 */
export function sandboxRuntimeCacheRoots(home = homedir()): string[] {
  return [
    join2(home, '.npm'),
    join2(home, '.bun'),
    join2(home, '.cache'),
    join2(home, 'Library/Caches'),
  ]
}

type TempDirFactory = () => string

let tempDirFactoryOverride: TempDirFactory | null = null

/** 测试注入：替换任务私有临时目录创建实现（默认 `mkdtemp`）。 */
export function setSandboxTempDirFactoryForTests(factory: TempDirFactory | null): void {
  tempDirFactoryOverride = factory
}

/**
 * 为一次 Bash 执行创建一个独占临时目录（沙箱内只放开这一个目录的写入，
 * 通过 TMPDIR 暴露给命令）。返回物理路径（macOS 上 `/var` → `/private/var`），
 * 保证 SBPL `subpath` 规则与命令看到的路径一致。
 */
export function createSandboxTaskTempDir(): string {
  if (tempDirFactoryOverride) return tempDirFactoryOverride()
  const dir = mkdtempSync(join(tmpdir(), SANDBOX_TASK_TEMP_PREFIX))
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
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
 * writes under granted roots, the task-private temp roots handed in for this
 * execution, the package-manager caches a toolchain needs, and the device
 * sinks a shell needs.
 *
 * There is deliberately no blanket write allowance for `/tmp` or
 * `/private/var/folders`: those trees are shared by every task on the machine,
 * so allowing them would let one task overwrite another's temp files. Each
 * execution gets its own `tempRoots` entry instead (see
 * {@link createSandboxTaskTempDir}). Later rules win in SBPL. Reads and
 * network stay open — this is write isolation, not full confinement.
 */
export function buildSandboxProfile(
  writeRoots: string[],
  home = homedir(),
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
  tempRoots: readonly string[] = [],
): string {
  const subpaths = [
    ...writeRoots,
    ...tempRoots,
    ...sandboxRuntimeCacheRoots(home),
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

/**
 * Run an already-guarded command inside the seatbelt write sandbox.
 *
 * `tempRoots` is the task-private temp scope for this execution; the first one
 * is exported as TMPDIR/TMP/TEMP so well-behaved toolchains (bun, node, git,
 * mktemp) write there instead of a shared `/tmp`.
 */
export function wrapWithSandbox(
  guardedCommand: string,
  writeRoots: string[],
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
  tempRoots: readonly string[] = [],
): string {
  const profile = buildSandboxProfile(writeRoots, homedir(), literals, tempRoots)
  const primaryTemp = tempRoots[0]
  const scoped = primaryTemp
    ? `export TMPDIR=${shellQuote(primaryTemp)} TMP=${shellQuote(primaryTemp)} TEMP=${shellQuote(primaryTemp)}\n${guardedCommand}`
    : guardedCommand
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(scoped)}`
}
