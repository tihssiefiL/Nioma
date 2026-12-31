import { randomUUID } from 'node:crypto'
import { powerShellOperations, type WindowsShell } from './windows-agent-shell'
import { failureCode, terminalIssue } from './terminal-log'
import { execFileSync } from 'node:child_process'
import { rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import type { ApprovalAnswer } from '@nioma/protocol'
import { assertInsideGrant, isInsideBase, toReal, type WorkspaceGrant } from './workspace'
import {
  SANDBOX_EXEC,
  SANDBOX_LITERAL_WRITE_SINKS,
  buildSandboxProfile,
  createSandboxTaskTempDir,
  isSandboxAvailable,
  shellQuote,
  toShellPaths,
  wrapWithSandbox,
} from './shell-sandbox'
import {
  assessCommand,
  buildImpactPreview,
  normalizeCommand,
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

function guardPattern(path: string): string {
  return `${escapeCaseLiteral(path.replace(/[\\/]+$/, ''))}/`
}

// 只处理末行常见的验证输出截取。普通 grep | head 保留原有 Bash 语义。
// 先按原命令授权，再在实际运行的内层 Bash 中启用，避免 sandbox-exec 丢失选项。
export function preserveCheckExit(command: string): string {
  const start = command.trimEnd().lastIndexOf('\n') + 1
  const line = command.slice(start).trimEnd()
  const check = /(?:^|&&|;)\s*(?:[\w./-]+\/)?(?:(?:bunx|npx|bun|npm|pnpm|yarn)\s+(?:run\s+)?)?(?:tsc|vitest|jest|typecheck|test|check(?::full)?|build)\b[^|;&]*?(?:2>&1\s*)?\|\s*(?:head|tail)(?:\s+-?n?\s*\d+)?$/
  if (!check.test(line)) return command
  return command.slice(0, start) + 'set -o pipefail; ' + command.slice(start)
}

/**
 * Wrap a command with a DEBUG-trap PWD guard: before every simple command
 * (including inside functions, subshells and command substitutions, via
 * `set -T`), the working directory must stay under a granted root, otherwise
 * the shell exits 126 with a clear error. This contains `cd` escapes.
 *
 * On Windows the roots are rewritten to their POSIX spellings (see
 * {@link toShellPaths}) and matching becomes case-insensitive for the duration
 * of the check, because Windows paths are case-insensitive. The `nocasematch`
 * setting is restored before returning, so the user's own `case` statements
 * keep their normal semantics.
 *
 * On macOS this is additionally wrapped in a seatbelt sandbox (see
 * wrapWithSandbox) that denies writes outside granted roots and the single
 * task-private temp directory of this execution. Reads outside grants remain
 * allowed so toolchains (node, git, compilers) keep working.
 */
export function wrapWithCwdGuard(
  command: string,
  roots: string[],
  platform: NodeJS.Platform = process.platform,
): string {
  const patterns = new Set<string>()
  for (const root of roots) {
    if (platform === 'win32') patterns.add(guardPattern(root.replaceAll('\\', '/')))
    for (const form of platform === 'win32' ? toShellPaths(root, platform) : [root]) {
      patterns.add(guardPattern(form))
    }
  }
  const arms = (indent: string): string =>
    [...patterns].map((pattern) => `${indent}"${pattern}"*) __nioma_in=1 ;;`).join('\n')
  const caseInsensitive = platform === 'win32'
  return [
    'set -T',
    '__nioma_guard() {',
    '  local __nioma_in=0 __nioma_nc=0',
    // Windows: match like the filesystem does, then restore the setting so the
    // command that follows keeps case-sensitive `case` semantics.
    ...(caseInsensitive
      ? ['  if ! shopt -q nocasematch; then shopt -s nocasematch; __nioma_nc=1; fi']
      : []),
    '  case "$PWD/" in',
    arms('    '),
    '  esac',
    // Logical PWD may use symlink aliases (e.g. /var vs /private/var on
    // macOS); fall back to the physical path before rejecting.
    '  if [ "$__nioma_in" = 0 ]; then',
    '    case "$(pwd -P)/" in',
    arms('      '),
    '    esac',
    '  fi',
    // Git Bash 可能把用户临时目录挂载成 /tmp。用内置 pwd -W 比对原生路径。
    ...(caseInsensitive ? [
      '  if [ "$__nioma_in" = 0 ]; then',
      '    case "$(builtin pwd -W 2>/dev/null)/" in',
      arms('      '),
      '    esac',
      '  fi',
    ] : []),
    ...(caseInsensitive ? ['  [ "$__nioma_nc" = 1 ] && shopt -u nocasematch'] : []),
    '  [ "$__nioma_in" = 1 ] && return 0',
    "  printf 'NIOMA_PATH_GUARD: 工作目录越界: %s\\n' \"$PWD\" >&2",
    '  exit 126',
    '}',
    'trap __nioma_guard DEBUG',
    command,
  ].join('\n')
}

export interface WriteScope {
  /** Directory that gains write access when the user approves. */
  root: string
  /** Concrete paths from the command that land in that directory. */
  blocked: string[]
  /**
   * Grant `blocked` as exact files instead of `root` as a directory. Set when
   * the directory is a protected location (device tree, home, system tree),
   * where a directory-wide grant would hand over far more than the command
   * named.
   */
  literalsOnly?: boolean
  /**
   * Set when no approval can grant this write at all (a device node): the
   * command must fail instead of offering a prompt nobody should accept.
   */
  unapprovable?: string
}

export interface BashApprovalInput {
  command: string
  cwd: string
  preview: string[]
  /** Command-risk assessment; absent when this is a write-scope request. */
  assessment?: CommandAssessment
  /**
   * Set when seatbelt would deny a write outside the granted roots. The host
   * renders this as a directory grant, not as a dangerous-command prompt.
   */
  writeScope?: WriteScope
}

export interface BashGovernance {
  sessionId: string
  runId: string
  /** Process ledger for this session (ownership validation + cleanup). */
  registry: ProcessRegistry
  /** Ask the host/renderer for approval; resolves with the user's decision. */
  approve: (input: BashApprovalInput) => Promise<ApprovalAnswer>
  audit?: (entry: AuditEntry) => void
  /**
   * 展示用：命令开始真正执行（面板据此开一条执行记录）。
   *
   * 返回本次执行的命令 id：后台作业与前台命令会交错执行，结束/输出回调必须
   * 拿着这一次执行的 id 归属，不能读回共享变量（后台作业挂起期间变量会被
   * 后续命令覆盖或清空，结束时事件会发错或丢失，记录会永远停在「执行中」）。
   *
   * 与 `audit` 不同，它在 allow 的命令上也会调用 —— 面板要看到的是“跑了什么”，
   * 而不是“哪些被拦了”。放在执行前而不是函数入口：被策略拒绝、或用户拒绝的
   * 命令并没有真的跑，不该在记录里留下一条空命令。
   */
  onCommandStart?: (command: string) => string | void
  /** 展示用：输出片段。第二个参数是 onCommandStart 返回的本次执行 id。 */
  onCommandOutput?: (chunk: string, commandId?: string) => void
  /**
   * 展示用：命令结束。第二个参数是 onCommandStart 返回的本次执行 id。
   *
   * `failed` 表示执行链路自己抛了错（被拒、spawn 失败等），此时没有可信的
   * 退出码；`cancelled` 表示被取消信号打断。二者只影响记录的状态与颜色。
   */
  onCommandEnd?: (
    info: { exitCode: number | null; failed?: boolean; cancelled?: boolean; timedOut?: boolean },
    commandId?: string,
  ) => void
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

/**
 * Audit one write-scope decision.
 *
 * A write outside the granted roots is a scope change, not a risky command, so
 * it carries its own rule id instead of a `command-policy` verdict. Without
 * this line the one class of grant that widens file access would leave no
 * trace at all.
 */
function auditWriteScope(
  governance: BashGovernance | undefined,
  command: string,
  cwd: string,
  scope: WriteScope,
  decision: AuditDecision,
  feedback?: string,
): void {
  if (!governance?.audit) return
  const granted = scope.literalsOnly ? scope.blocked.join('、') : scope.root
  governance.audit({
    ts: Date.now(),
    sessionId: governance.sessionId,
    runId: governance.runId,
    tool: 'bash',
    command,
    cwd,
    verdict: 'ask',
    ruleId: 'sandbox-write-scope',
    ruleTitle: `写入授权：${granted}`,
    decision,
    ...(feedback ? { feedback } : {}),
  })
}

export async function authorizeCommand(
  command: string, workdir: string, grants: WorkspaceGrant[], governance: BashGovernance | undefined,
  powershell: boolean,
): Promise<CommandAssessment> {
  const assessment = assessCommand(command, {
    cwd: workdir,
    workspaceRoots: grants.map((grant) => grant.root),
    ownedPgids: governance?.registry.ownedPgids() ?? [],
  })

  // Windows 没有 Seatbelt。对显式指向授权外绝对路径的 Bash 写入要求审批。
  if (process.platform === 'win32' && !powershell && assessment.verdict === 'allow') {
    const writable = grants.filter(g => g.mode === 'write').map(g => g.root)
    const outside = absolutePathTokens(command, workdir).some(({ raw, absolute }) =>
      commandWritesTo(command, raw) && !isInsideAny(absolute, writable))
    if (outside) {
      const hit = {
        rule: { id: 'external-write', title: '向工作区外写入', reason: '目标超出已授权写入目录，请确认命令和路径。' },
        verdict: 'ask' as const, segment: command,
      }
      assessment.verdict = 'ask'
      assessment.primary = hit
      assessment.hits.push(hit)
      assessment.signature = JSON.stringify(['external-write', workdir, command])
    }
  }
  if (powershell && assessment.verdict !== 'deny') {
    // POSIX 风险分类器无法完整识别 PowerShell 别名和脚本块，必须显式审批。
    const hit = {
      rule: { id: 'powershell-script', title: '执行 PowerShell 命令', reason: '请确认脚本内容和访问范围。Windows 不提供文件写入沙箱。' },
      verdict: 'ask' as const, segment: command,
    }
    assessment.verdict = 'ask'
    assessment.primary ??= hit
    assessment.hits.push(hit)
    assessment.signature = JSON.stringify(['powershell', workdir, command])
  }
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

    // 「本会话」对当前这一轮同样是放行：签名已被 broker 记住，差别只在
    // 下一次是否还弹窗。把 session 当成拒绝，会让用户点完按钮后命令反而
    // 失败，却已经悄悄获得了后续授权。
    if (answer.decision === 'deny') {
      const code = answer.source === 'timeout' ? 'APPROVAL_TIMEOUT' : 'USER_DENIED'
      const detail = answer.feedback
        ? `${primary.rule.title}；用户说明：${answer.feedback}`
        : primary.rule.title
      throw new Error(describeError(code, detail))
    }
  }

  return assessment
}

export function createGrantedBashTool(
  grants: WorkspaceGrant[],
  pi: PiModule,
  governance?: BashGovernance,
  /**
   * 命令白名单：给了它就**只**放行清单里的命令（按规范化文本精确比对）。
   *
   * 用于独立验收子会话这类「只该跑这几条命令」的场景。它是比风险评估更严的
   * 一层：清单内的命令仍要过 assessCommand 与审批，清单外的一律拒绝，模型
   * 换一条等价命令、加一个参数都跑不了。空数组与 undefined 同义（不启用）。
   */
  commandAllowlist?: readonly string[],
  shell?: WindowsShell,
): ToolDefinition {
  const root = grants[0]?.root ?? '.'
  const powershell = shell?.kind === 'powershell'
  const local = powershell ? powerShellOperations(shell.file, grants.map(grant => toReal(grant.root)))
    : pi.createLocalBashOperations(shell ? { shellPath: shell.file } : undefined)
  const sandboxed = isSandboxAvailable()
  const allowed =
    commandAllowlist && commandAllowlist.length > 0
      ? new Set(commandAllowlist.map((item) => normalizeCommand(item)).filter(Boolean))
      : undefined

  return pi.createBashTool(root, {
    operations: {
      exec: async (command, cwd, options) => {
        if (shell?.kind === 'unavailable') throw new Error(describeError('SHELL_UNAVAILABLE', shell.label))
        const workdir = cwd || root
        assertInsideGrant(workdir, grants)

        // 白名单先于风险评估：不在清单里的命令连「要不要审批」都不必问。
        if (allowed && !allowed.has(normalizeCommand(command))) {
          throw new Error(
            describeError('BLOCKED_COMMAND', '这条命令不在本次验收放行的清单里，只能执行计划申报过的命令'),
          )
        }

        // 输出监听在下方 run() 内包装：需要先拿到 onCommandStart 返回的本次执行 id。

        const assessment = await authorizeCommand(command, workdir, grants, governance, powershell)

        const grantedRoots = grants.map((grant) => toReal(grant.root))
        const baseWriteRoots = grants
          .filter((grant) => grant.mode === 'write')
          .map((grant) => toReal(grant.root))
        // The device sinks the profile always allows. Detection reads the same
        // list, so `2>/dev/null` can never be mistaken for a write to `/dev`.
        const baseWriteLiterals: string[] = [...SANDBOX_LITERAL_WRITE_SINKS]

        const run = (writeRoots: string[], writeLiterals: string[]) => {
          const guarded = wrapWithCwdGuard(preserveCheckExit(command), grantedRoots)
          // 每次执行一个任务私有临时目录：沙箱只放开这一个目录（经 TMPDIR 暴露），
          // 不再全局放开 /tmp、/private/var/folders，避免不同任务共享可写临时空间。
          let tempRoot: string | null = null
          let inner: string
          if (sandboxed) {
            try {
              tempRoot = createSandboxTaskTempDir()
              inner = wrapWithSandbox(guarded, writeRoots, writeLiterals, [tempRoot])
            } catch (error) {
              if (tempRoot) {
                try {
                  rmSync(tempRoot, { recursive: true, force: true })
                } catch {
                  // 初始化已经失败，清理失败不再掩盖原因
                }
              }
              throw new Error(
                describeError(
                  'SANDBOX_INIT_FAILED',
                  error instanceof Error ? error.message : String(error),
                ),
              )
            }
          } else if (process.platform === 'darwin') {
            // macOS 上 seatbelt 是 Bash 写隔离的唯一强制层：它不可用时首先拒绝，
            // 不能静默降级成只靠 PWD 守卫执行的裸 shell。
            throw new Error(describeError('SANDBOX_INIT_FAILED', `未找到 ${SANDBOX_EXEC}`))
          } else if (!powershell) {
            // Git Bash 和 POSIX shell 也使用逐次创建、退出后清理的临时目录。
            tempRoot = createSandboxTaskTempDir()
            const temp = shellQuote(process.platform === 'win32' ? tempRoot.replaceAll('\\', '/') : tempRoot)
            inner = `export TMPDIR=${temp} TMP=${temp} TEMP=${temp}\n${guarded}`
          } else {
            inner = guarded
          }
          const cleanupTemp = (): void => {
            if (!tempRoot) return
            try {
              rmSync(tempRoot, { recursive: true, force: true })
            } catch {
              // 临时目录清理失败不影响命令结果
            }
          }
          // Register in the OUTER (unsandboxed) shell: seatbelt denies /bin/ps,
          // so an inner prelude could never resolve its pgid. The outer shell is
          // the detached group leader; sandbox-exec and every descendant share
          // its process group, so the ledger entry covers the whole tree.
          const invocationId = randomUUID()
          const registered = powershell ? command : governance
            ? `${processRegistrationPrelude(
                governance.registry.path,
                redactSecrets(assessment.normalized),
                invocationId,
              )}\n${inner}`
            : inner
          // 展示用旁挂：命令开始 + 输出 + 结束都从这一条真实执行链路旁挂出去，
          // 人看到的和模型拿到的是同一份数据，不会各自漂移。没有监听者时零开销。
          // id 跟着本次执行走：后台作业与前台命令交错时，结束/输出也要归对记录。
          const startedId = governance?.onCommandStart?.(command)
          const commandId = typeof startedId === 'string' ? startedId : undefined
          const governingOutput = governance?.onCommandOutput
            ? (data: Buffer): void => {
                options.onData(data)
                governance.onCommandOutput?.(data.toString(), commandId)
              }
            : options.onData
          const context = { source: 'bash' as const, shell: shell?.label ?? 'bash',
            sessionId: governance?.sessionId, runId: governance?.runId }
          let tail = ''
          return local.exec(registered, workdir, {
            ...options,
            onData(data) {
              tail = (tail + data.toString()).slice(-4096)
              governingOutput(data)
            },
          }).then(
            (result) => {
              cleanupTemp()
              if (result.exitCode !== 0 && !governance?.registry.isServiceStopExit(invocationId, result.exitCode)) {
                terminalIssue({ ...context, exitCode: result.exitCode,
                  code: result.exitCode === null ? 'SHELL_EXITED' : failureCode(tail) })
              }
              governance?.onCommandEnd?.({
                exitCode: result.exitCode,
                ...(result.exitCode === null ? { cancelled: true } : {}),
              }, commandId)
              return result
            },
            (error: unknown) => {
              cleanupTemp()
              const message = error instanceof Error ? error.message : ''
              if (message !== 'aborted') terminalIssue({ ...context,
                code: message.startsWith('timeout:') ? 'TIMEOUT' : 'SHELL_EXEC_FAILED' })
              governance?.onCommandEnd?.({
                exitCode: null,
                ...(message === 'aborted' ? { cancelled: true }
                  : message.startsWith('timeout:') ? { timedOut: true } : { failed: true }),
              }, commandId)
              throw error
            },
          )
        }

        if (!sandboxed) return run(baseWriteRoots, baseWriteLiterals)

        // Seatbelt answers a denied write with a bare EPERM, so a command that
        // touches an ungranted path would otherwise fail halfway with no usable
        // signal. Probe the paths the command names, ask once per blocked
        // scope, then run with the extended write allowance. Probing first
        // (instead of retrying after a failure) keeps the command from being
        // applied twice.
        const extraWriteRoots = new Set<string>()
        const extraWriteLiterals = new Set<string>()
        const currentWriteRoots = (): string[] => [...baseWriteRoots, ...extraWriteRoots]
        const currentWriteLiterals = (): string[] => [
          ...baseWriteLiterals,
          ...extraWriteLiterals,
        ]

        for (let round = 0; round < MAX_WRITE_SCOPE_ROUNDS; round += 1) {
          const scope = findBlockedWriteScopes(
            command,
            workdir,
            currentWriteRoots(),
            grantedRoots,
            currentWriteLiterals(),
          )[0]
          if (!scope) break

          // A device node is not a file we can hand over: approving it would
          // give the command the disk or the terminal. Answer once, clearly,
          // instead of offering a prompt nobody should accept.
          if (scope.unapprovable) {
            throw new Error(describeError('BLOCKED_COMMAND', scope.unapprovable))
          }

          // A protected root (device tree, home, system directory) is granted
          // per named file, never as a directory: "write /dev/tty" must not
          // become "write everything under /dev".
          const granted = scope.literalsOnly ? scope.blocked.join('、') : scope.root

          if (!governance) {
            throw new Error(describeError('SANDBOX_WRITE_DENIED', granted))
          }

          const answer = await governance.approve({
            command,
            cwd: workdir,
            preview: buildWriteScopePreview(scope),
            writeScope: scope,
          })

          if (answer.decision === 'deny') {
            const timedOut = answer.source === 'timeout'
            auditWriteScope(
              governance,
              command,
              workdir,
              scope,
              timedOut ? 'denied-timeout' : 'denied-user',
              answer.feedback,
            )
            const code = timedOut ? 'APPROVAL_TIMEOUT' : 'USER_DENIED'
            throw new Error(
              describeError(
                code,
                answer.feedback ? `${granted}；用户说明：${answer.feedback}` : granted,
              ),
            )
          }

          // 「本会话」在这里和「仅本次」一样，只对当前这一轮放行：broker
          // 已经记住签名，下一次相同路径不再弹窗，两者的区别在后续轮次。
          auditWriteScope(
            governance,
            command,
            workdir,
            scope,
            answer.decision === 'session' ? 'approved-session' : 'approved-once',
            answer.feedback,
          )

          if (scope.literalsOnly) {
            for (const path of scope.blocked) extraWriteLiterals.add(path)
          } else {
            extraWriteRoots.add(scope.root)
          }
        }

        return run(currentWriteRoots(), currentWriteLiterals())
      },
    },
  })
}

/**
 * Locations where a directory-wide write grant is unacceptable: the device
 * tree, the top-level system trees, and (checked at runtime) the home
 * directory itself. A command that genuinely needs one of these paths still
 * gets what it asked for — but as the exact files it named.
 */
const PROTECTED_WRITE_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/dev',
  '/System',
  '/Library',
  '/Applications',
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/etc',
  '/private/etc',
  '/cores',
  '/var',
  '/private/var',
])

/** Whether granting `path` as a write root would widen the sandbox too far. */
export function isProtectedWriteRoot(path: string): boolean {
  const real = toReal(path)
  return PROTECTED_WRITE_ROOTS.has(real) || real === toReal(homedir())
}

/** Whether `path` is a character or block device node rather than a file. */
export function isDeviceNode(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isCharacterDevice() || stat.isBlockDevice()
  } catch {
    return false
  }
}

/** How many distinct write scopes we ask about before giving up. */
const MAX_WRITE_SCOPE_ROUNDS = 3

function isInsideAny(path: string, roots: readonly string[]): boolean {
  const absolute = toReal(path)
  return roots.some((root) => isInsideBase(absolute, toReal(root)))
}

function absolutePathCandidate(token: string, cwd: string): string | null {
  // `--out=/path` style flags carry the path after the first `=`.
  const raw = token.includes('=') ? token.slice(token.indexOf('=') + 1) : token
  if (!raw) return null
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return resolve(homedir(), raw.slice(2))
  if (process.platform === 'win32' && /^[A-Za-z]:[\\/]/.test(raw)) return resolve(cwd, raw)
  if (raw.startsWith('/')) return resolve(cwd, raw)
  return null
}

interface PathToken {
  /** The token exactly as it appears in the command (without quotes). */
  raw: string
  /** Resolved absolute path. */
  absolute: string
}

function absolutePathTokens(command: string, cwd: string): PathToken[] {
  const tokens =
    command.match(/(?:[^\s'"\\|&;<>()]+|"(?:[^"\\]|\\.)*"|'[^']*')+/g) ?? []
  const found = new Map<string, string>()

  for (const token of tokens) {
    const stripped = token.replace(/^["']|["']$/g, '').replace(/[,;:]+$/, '')
    const absolute = absolutePathCandidate(stripped, cwd)
    if (absolute) found.set(absolute, stripped)
  }

  return [...found].map(([absolute, raw]) => ({ absolute, raw }))
}

/**
 * Absolute paths a shell command names. Relative paths are deliberately left
 * out: resolving them safely needs a real shell parser, and a missed path only
 * costs a later EPERM, never a wrong grant.
 */
export function extractAbsoluteCandidates(command: string, cwd: string): string[] {
  return absolutePathTokens(command, cwd).map((token) => token.absolute)
}

/** The directory whose write permission decides whether `path` can be written. */
export function writeProbeTarget(path: string): string {
  try {
    return statSync(path).isDirectory() ? path : dirname(path)
  } catch {
    // The write would create an entry inside the deepest existing ancestor.
    let current = dirname(path)
    for (;;) {
      try {
        return statSync(current).isDirectory() ? current : dirname(current)
      } catch {
        const parent = dirname(current)
        if (parent === current) return current
        current = parent
      }
    }
  }
}

/**
 * Paths whose write permission decides whether `path` can be written, most
 * specific first. An existing file is probed itself first: a redirect
 * truncating it needs no directory entry, and the profile may allow that one
 * literal (`/dev/null`) while denying its directory. The owning directory
 * comes second, because creating, replacing or unlinking an entry does need
 * it. A missing path only has the directory form.
 */
export function writeProbeCandidates(path: string): string[] {
  const directory = writeProbeTarget(path)
  try {
    return statSync(path).isDirectory() ? [directory] : [path, directory]
  } catch {
    return [directory]
  }
}

/**
 * Check `test -w` for each target inside the same seatbelt profile the command
 * would run under. `test -w` goes through access(2), which seatbelt evaluates
 * against the `file-write*` rules, so this is an accurate pre-flight rather
 * than a guess from error text.
 */
export function probeWritableInSandbox(
  targets: string[],
  writeRoots: string[],
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
): Set<string> {
  const writable = new Set<string>()
  if (targets.length === 0) return writable

  const profile = buildSandboxProfile(writeRoots, homedir(), literals)
  const script = 'for p in "$@"; do if test -w "$p"; then printf "1\n"; else printf "0\n"; fi; done'

  let output = ''
  try {
    output = execFileSync(
      SANDBOX_EXEC,
      ['-p', profile, '/bin/bash', '-c', script, 'nioma-probe', ...targets],
      { encoding: 'utf8', timeout: 10_000 },
    )
  } catch {
    // Probe failure is not proof of a denial: leave the caller to run and let
    // the real command report its own error.
    return writable
  }

  output
    .trim()
    .split('\n')
    .forEach((flag, index) => {
      const target = targets[index]
      if (flag === '1' && target) writable.add(target)
    })

  return writable
}

/** Commands whose positional paths are write targets. */
const WRITE_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'mv', 'cp', 'touch', 'mkdir', 'ln', 'tee', 'dd',
  'truncate', 'chmod', 'chown', 'chgrp', 'install', 'rsync', 'sed', 'patch',
  'ditto', 'open', 'sips', 'plutil', 'defaults',
])

/** Wrappers that only pass the real command through. */
const COMMAND_PREFIXES = new Set(['sudo', 'command', 'env', 'nohup', 'exec', 'time', 'doas'])

/** 删除类命令：写点在父目录（unlink 改的是目录项），不能用文件本身的 access(W_OK) 探测。 */
const DELETE_COMMANDS = new Set(['rm', 'unlink', 'rmdir'])

function isDeleteCommand(command: string): boolean {
  return DELETE_COMMANDS.has(primaryCommandWord(command))
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** First real command word, skipping wrappers, flags and VAR=value prefixes. */
export function primaryCommandWord(command: string): string {
  for (const raw of command.trim().split(/\s+/)) {
    const token = raw.replace(/^["']|["']$/g, '')
    if (!token || token.startsWith('-')) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue
    if (COMMAND_PREFIXES.has(token)) continue
    return token.split('/').pop() ?? token
  }
  return ''
}

/**
 * Whether the command actually intends to write `rawPath` (the token as it
 * appears in the command). Read-only uses of an ungranted path must not
 * trigger a grant prompt: `ls ~/Downloads` works fine inside seatbelt because
 * the profile only denies `file-write*`.
 */
export function commandWritesTo(command: string, rawPath: string): boolean {
  // `> path`, `>>path`, `>| "path"` — the path follows the redirect operator.
  const redirect = new RegExp(`>\\|?\\s*(["']?)${escapeRegExp(rawPath)}\\1`)
  if (redirect.test(command)) return true

  // Explicit write command: its path arguments are write targets.
  if (WRITE_COMMANDS.has(primaryCommandWord(command))) return true

  return false
}

/** Directories the command writes to that seatbelt would deny. */
export function findBlockedWriteScopes(
  command: string,
  cwd: string,
  writeRoots: string[],
  grantedRoots: string[],
  literals: readonly string[] = SANDBOX_LITERAL_WRITE_SINKS,
): WriteScope[] {
  const candidatesByPath = new Map<string, string[]>()

  for (const { absolute, raw } of absolutePathTokens(command, cwd)) {
    if (isInsideAny(absolute, grantedRoots)) continue
    // A sink the profile allows as a literal is never a blocked write, so it
    // must not even reach the probe: `2>/dev/null` is not a write to /dev.
    if (isInsideAny(absolute, literals)) continue
    if (!commandWritesTo(command, raw)) continue
    // 删除命令只探测父目录：目标文件已存在时，access(W_OK) 仍可能为真，
    // 但 unlink 需要“父目录写”权限，沙箱会拒绝。
    candidatesByPath.set(
      absolute,
      isDeleteCommand(command) ? [writeProbeTarget(absolute)] : writeProbeCandidates(absolute),
    )
  }

  if (candidatesByPath.size === 0) return []

  const writable = probeWritableInSandbox(
    [...new Set([...candidatesByPath.values()].flat())],
    writeRoots,
    literals,
  )

  const byTarget = new Map<string, string[]>()
  for (const [absolute, candidates] of candidatesByPath) {
    // Any candidate already writable means the command will not hit EPERM.
    if (candidates.some((candidate) => writable.has(candidate))) continue
    const target = candidates[candidates.length - 1] ?? absolute
    if (isInsideAny(target, writeRoots)) continue
    const list = byTarget.get(target) ?? []
    list.push(absolute)
    byTarget.set(target, list)
  }

  return [...byTarget].map(([root, blocked]) => {
    const device = blocked.find(isDeviceNode)
    if (device) return { root, blocked, unapprovable: `设备节点不能授权写入：${device}` }
    return isProtectedWriteRoot(root) ? { root, blocked, literalsOnly: true } : { root, blocked }
  })
}

function buildWriteScopePreview(scope: WriteScope): string[] {
  const lines = scope.literalsOnly
    ? [`授权后临时允许写入：${scope.blocked.join('、')}（只放开这些文件，不放开所在目录）`]
    : [
        `授权后临时允许写入：${scope.root}`,
        ...scope.blocked.map((path) => `命令涉及：${path}`),
      ]
  lines.push('「仅本次」只影响这一轮；「本会话」记住该路径，相同路径不再询问')
  return lines
}
