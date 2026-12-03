import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { assertInsideGrant, type WorkspaceGrant } from './workspace'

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
      throw new Error('BLOCKED_COMMAND')
    }
  }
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
        return local.exec(command, workdir, options)
      },
    },
  })
}
