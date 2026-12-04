import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import type { ApprovalAnswer } from '@nioma/protocol'
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'
import {
  assessCommand,
  buildImpactPreview,
  type CommandAssessment,
} from './command-policy'
import { processRegistrationPrelude, type ProcessRegistry } from './process-registry'
import { appendAudit, redactSecrets, type AuditDecision, type AuditEntry } from './audit-log'

type PiModule = typeof import('@earendil-works/pi-coding-agent')

/** Deny-only compatibility check used by tests and callers without a broker. */
export function assertSafeCommand(command: string): void {
  const assessment = assessCommand(command, {
    cwd: process.cwd(),
    listProcesses: () => [],
    resolvePgid: () => null,
  })
  if (assessment.verdict === 'deny' && assessment.primary) {
    throw new Error(describeError('BLOCKED_COMMAND', assessment.primary.rule.title))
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

export interface BashApprovalInput {
  command: string
  cwd: string
  assessment: CommandAssessment
  preview: string[]
}

export interface BashGovernance {
  sessionId: string
  runId: string
  /** Process ledger for this session (ownership validation + cleanup). */
  registry: ProcessRegistry
  /** Ask the host/renderer for approval; resolves with the user's decision. */
  approve: (input: BashApprovalInput) => Promise<ApprovalAnswer>
  audit?: (entry: AuditEntry) => void
}

function auditDecision(
  governance: BashGovernance | undefined,
  assessment: CommandAssessment,
  command: string,
  cwd: string,
  decision: AuditDecision,
  options: { feedback?: string; durationMs?: number } = {},
): void {
  if (!governance?.audit || assessment.verdict === 'allow') return
  const primary = assessment.primary
  governance.audit({
    ts: Date.now(),
    sessionId: governance.sessionId,
    runId: governance.runId,
    tool: 'bash',
    command,
    cwd,
    verdict: assessment.verdict,
    ruleId: primary?.rule.id,
    ruleTitle: primary?.rule.title,
    decision,
    ...(options.feedback ? { feedback: options.feedback } : {}),
    ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
  })
}

export function createGrantedBashTool(
  grants: WorkspaceGrant[],
  pi: PiModule,
  governance?: BashGovernance,
): ToolDefinition {
  const root = grants[0]?.root ?? '.'
  const local = pi.createLocalBashOperations()
  const sandboxed = isSandboxAvailable()

  return pi.createBashTool(root, {
    operations: {
      exec: async (command, cwd, options) => {
        const workdir = cwd || root
        assertInsideGrant(workdir, grants)

        const assessment = assessCommand(command, {
          cwd: workdir,
          workspaceRoots: grants.map((grant) => grant.root),
          ownedPgids: governance?.registry.ownedPgids() ?? [],
        })

        if (assessment.verdict !== 'allow') {
          const primary = assessment.primary
          if (!primary) throw new Error(describeError('BLOCKED_COMMAND'))

          if (assessment.verdict === 'deny') {
            auditDecision(governance, assessment, command, workdir, 'denied-policy')
            throw new Error(
              describeError('BLOCKED_COMMAND', `${primary.rule.title}：${primary.rule.reason}`),
            )
          }

          if (!governance) {
            throw new Error(describeError('APPROVAL_REQUIRED', primary.rule.title))
          }

          const startedAt = Date.now()
          let answer: ApprovalAnswer
          try {
            answer = await governance.approve({
              command,
              cwd: workdir,
              assessment,
              preview: buildImpactPreview(assessment, {
                cwd: workdir,
                workspaceRoots: grants.map((grant) => grant.root),
                ownedPgids: governance.registry.ownedPgids(),
              }),
            })
          } catch (error) {
            auditDecision(governance, assessment, command, workdir, 'error', {
              durationMs: Date.now() - startedAt,
            })
            throw error
          }

          const decision: AuditDecision =
            answer.decision === 'deny'
              ? answer.source === 'timeout'
                ? 'denied-timeout'
                : answer.source === 'cancelled'
                  ? 'denied-cancelled'
                  : 'denied-user'
              : answer.decision === 'session'
                ? 'approved-session'
                : answer.source === 'session-allowlist'
                  ? 'session-allowlist'
                  : 'approved-once'

          auditDecision(governance, assessment, command, workdir, decision, {
            feedback: answer.feedback,
            durationMs: Date.now() - startedAt,
          })

          if (answer.decision !== 'once') {
            const code = answer.source === 'timeout' ? 'APPROVAL_TIMEOUT' : 'USER_DENIED'
            const detail = answer.feedback
              ? `${primary.rule.title}；用户说明：${answer.feedback}`
              : primary.rule.title
            throw new Error(describeError(code, detail))
          }
        }

        const roots = grants.map((grant) => toReal(grant.root))
        const guarded = wrapWithCwdGuard(command, roots)
        const inner = sandboxed
          ? wrapWithSandbox(
              guarded,
              grants.filter((g) => g.mode === 'write').map((g) => toReal(g.root)),
            )
          : guarded
        // Register in the OUTER (unsandboxed) shell: seatbelt denies /bin/ps,
        // so an inner prelude could never resolve its pgid. The outer shell is
        // the detached group leader; sandbox-exec and every descendant share
        // its process group, so the ledger entry covers the whole tree.
        const registered = governance
          ? `${processRegistrationPrelude(
              governance.registry.path,
              redactSecrets(assessment.normalized),
            )}\n${inner}`
          : inner
        return local.exec(registered, workdir, options)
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
export function buildSandboxProfile(
  writeRoots: string[],
  home = homedir(),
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
export function wrapWithSandbox(
  guardedCommand: string,
  writeRoots: string[],
): string {
  const profile = buildSandboxProfile(writeRoots, homedir())
  return `${SANDBOX_EXEC} -p ${shellQuote(profile)} /bin/bash -c ${shellQuote(guardedCommand)}`
}
