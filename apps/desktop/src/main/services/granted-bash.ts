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
 * Known limits (guardrail, not an OS sandbox): absolute-path access without
 * `cd`, and a command that deliberately disables the trap, are not contained.
 * Full containment would need sandbox-exec/seatbelt or a VM.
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

  return pi.createBashTool(root, {
    operations: {
      exec: async (command, cwd, options) => {
        const workdir = cwd || root
        assertInsideGrant(workdir, grants)
        assertSafeCommand(command)
        const roots = grants.map((grant) => toReal(grant.root))
        return local.exec(wrapWithCwdGuard(command, roots), workdir, options)
      },
    },
  })
}
