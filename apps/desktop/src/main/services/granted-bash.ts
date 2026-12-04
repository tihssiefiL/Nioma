import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'

type PiModule = typeof import('@earendil-works/pi-coding-agent')

const BLOCKED_COMMANDS: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(\/|~)(\s|$)/,
  /\bsudo\b/,
  /\bshutdown\b/,
  /\breboot\b/,
  /\bmkfs(\.|\s)/,
  /\bdd\s+if=/,
  /\bchmod\s+-R\s+777\s+\//,
]

export function assertSafeCommand(command: string): void {
  for (const pattern of BLOCKED_COMMANDS) {
    if (pattern.test(command)) {
      throw new Error(describeError('BLOCKED_COMMAND'))
    }
  }
}

function escapeCaseLiteral(root: string): string {
  return root.replace(/[\\"$`]/g, '\\$&')
}

/**
 * Wrap a command with a DEBUG-trap PWD guard: before every simple command
 * (including inside functions, subshells and command substitutions, via
 * `set -T`), the working directory must stay under a granted root, otherwise
 * the shell exits 126 with a clear error. This contains `cd` escapes.
 *
 * On macOS this is additionally wrapped in a seatbelt sandbox (see
 * wrapWithSandbox) that denies writes outside granted roots. Reads outside
 * grants remain allowed so toolchains (node, git, compilers) keep working.
 */
export function wrapWithCwdGuard(command: string, roots: string[]): string {
  const arms = roots.map((root) => `    "${escapeCaseLiteral(root)}/"*) return ;;`).join('\n')
  return [
    'set -T',
    '__nioma_guard() {',
    '  case "$PWD/" in',
    arms,
    '  esac',
    // Logical PWD may use symlink aliases (e.g. /var vs /private/var on
    // macOS); fall back to the physical path before rejecting.
    '  case "$(pwd -P)/" in',
    arms,
    '  esac',
    "  printf 'NIOMA_PATH_GUARD: 工作目录越界: %s\\n' \"$PWD\" >&2",
    '  exit 126',
    '}',
    'trap __nioma_guard DEBUG',
    command,
  ].join('\n')
}

export function createGrantedBashTool(grants: WorkspaceGrant[], pi: PiModule): ToolDefinition {
  const root = grants[0]?.root ?? '.'
  const local = pi.createLocalBashOperations()
  const sandboxed = isSandboxAvailable()

  return pi.createBashTool(root, {
    operations: {
      exec: async (command, cwd, options) => {
        const workdir = cwd || root
        assertInsideGrant(workdir, grants)
        assertSafeCommand(command)
        const roots = grants.map((grant) => toReal(grant.root))
        const guarded = wrapWithCwdGuard(command, roots)
        const wrapped = sandboxed
          ? wrapWithSandbox(guarded, grants.filter((g) => g.mode === 'write').map((g) => toReal(g.root)))
          : guarded
        return local.exec(wrapped, workdir, options)
      },
    },
  })
}

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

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
 * (system temp, /dev/null, package-manager caches). Later rules win in SBPL.
 * Reads and network stay open — this is write isolation, not full confinement.
 */
export function buildSandboxProfile(writeRoots: string[], home = homedir()): string {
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
    '(allow file-write* (literal "/dev/null"))',
    '(allow file-write* (literal "/dev/zero"))',
    '(allow file-write* (literal "/dev/random"))',
    '(allow file-write* (literal "/dev/urandom"))',
  ]
  return lines.join('\n')
}

function join2(base: string, tail: string): string {
  return `${base}/${tail}`
}

/** Run an already-guarded command inside the seatbelt write sandbox. */
export function wrapWithSandbox(guardedCommand: string, writeRoots: string[]): string {
  const profile = buildSandboxProfile(writeRoots)
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(guardedCommand)}`
}
