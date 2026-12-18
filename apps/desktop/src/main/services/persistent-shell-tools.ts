import { failureCode, terminalIssue } from './terminal-log'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import type { PersistentShell } from './persistent-shell'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/** One details shape for every branch, so Pi's tool generics infer a single type. */
type ToolDetails = Record<string, string | number | boolean | undefined>

function result(text: string, details: ToolDetails, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true as const } : {}),
  }
}

export interface ShellToolOptions {
  /** 懒启动：第一次调用时才 spawn，没用到终端就不占进程。 */
  shell: () => PersistentShell
  authorize?: (command: string, cwd: string) => Promise<unknown>
  context?: { shell: string; sessionId: string; runId: string }
  /** 项目根，用于展示“现在在哪”。 */
  root: () => string
  /** 展示用：命令开始执行（执行记录据此开一条新记录）。 */
  onCommandStart?: (command: string) => void
  /**
   * 展示用：命令结束。
   *
   * 只报事实（退出码 / 超时 / 被重建），不参与工具结果：模型拿到的文本仍由
   * `shell_run` 自己拼，两者同源，不会各自漂移。
   */
  onCommandEnd?: (info: {
    exitCode: number | null
    timedOut?: boolean
    cancelled?: boolean
    failed?: boolean
    cwd?: string
  }) => void
}

const MAX_TIMEOUT_SECONDS = 600

/**
 * 持久 shell 两件套。
 *
 * 与 `bash` 的区别只在“会话是否延续”：`cd`、`export`、venv 激活用完还在。
 * 与 `bash_background` 的分工：要长时间运行的进程用后者，这里只跑“等它结束
 * 再继续”的命令，超时会重建 shell。
 */
export function createShellTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: ShellToolOptions,
): ToolDefinition[] {
  const run = pi.defineTool({
    name: 'shell_run',
    label: '在持久 shell 里执行命令',
    description:
      '在当前会话的长寿命 shell 里执行一条命令，cd、环境变量、已激活的虚拟环境会保留到下一次调用。' +
      'stdout 与 stderr 合并返回，并带上退出码与当前目录。' +
      '它不是 TTY：vim、top 这类全屏交互程序不可用；长时间运行的服务请改用 bash_background。',
    promptSnippet: 'shell_run(command) — 在保留状态的 shell 里执行命令（cd/env 持续生效）',
    parameters: Type.Object({
      command: Type.String({ description: '要执行的命令' }),
      timeoutSeconds: Type.Optional(
        Type.Number({ description: `超时秒数，默认 120，上限 ${MAX_TIMEOUT_SECONDS}` }),
      ),
    }),
    async execute(_toolCallId, params) {
      const record = (params ?? {}) as { command?: unknown; timeoutSeconds?: unknown }
      const command = typeof record.command === 'string' ? record.command : ''
      if (!command.trim()) return result('命令不能为空。', { ok: false }, true)

      const seconds =
        typeof record.timeoutSeconds === 'number' && Number.isFinite(record.timeoutSeconds)
          ? Math.min(MAX_TIMEOUT_SECONDS, Math.max(1, Math.trunc(record.timeoutSeconds)))
          : 120

      options.onCommandStart?.(command)
      try {
        const shell = options.shell()
        const outcome = await shell.run(command, seconds * 1000, options.authorize)
        if (!outcome.cancelled && outcome.exitCode !== 0) {
          terminalIssue({ source: 'shell_run', ...options.context, exitCode: outcome.exitCode,
            code: outcome.timedOut ? 'TIMEOUT' : outcome.exitCode === null ? 'SHELL_EXITED' : failureCode(outcome.output) })
        }
        options.onCommandEnd?.({
          exitCode: outcome.exitCode,
          ...(outcome.timedOut ? { timedOut: true } : {}),
          ...(outcome.cancelled ? { cancelled: true } : {}),
          cwd: outcome.cwd,
        })
        const header = [
          `退出码 ${outcome.exitCode ?? '未知'}`,
          `cwd ${outcome.cwd}`,
          ...(outcome.timedOut ? [`超时（${seconds}s），shell 已重建`] : []),
          ...(outcome.cwdReset ? ['工作目录曾越出授权范围，已切回项目根'] : []),
          ...(outcome.cancelled ? ['shell 被重建，命令提前结束（输出只是部分）'] : []),
        ].join(' · ')
        const body = outcome.output.trim() ? `\n\n${outcome.output}` : '\n\n（没有输出）'
        return result(`${header}${body}`, {
          ok: !outcome.timedOut,
          exitCode: outcome.exitCode ?? -1,
          cwd: outcome.cwd,
        }, outcome.timedOut === true)
      } catch (error) {
        const code = error instanceof Error && /^(BLOCKED_COMMAND|APPROVAL_TIMEOUT|USER_DENIED|SHELL_UNAVAILABLE):/.exec(error.message)
        terminalIssue({ source: 'shell_run', ...options.context, code: (code && code[1]) || 'SHELL_EXEC_FAILED' })
        options.onCommandEnd?.({ exitCode: null, failed: true })
        return result(
          error instanceof Error
            ? error.message
            : describeError('SHELL_UNAVAILABLE', String(error)),
          { ok: false },
          true,
        )
      }
    },
  })

  const reset = pi.defineTool({
    name: 'shell_reset',
    label: '重建持久 shell',
    description:
      '关闭当前 shell 并回到项目根重新启动。环境变量被弄乱、或想确认“干净状态”时用；' +
      '下一次 shell_run 会自动重建，不需要先手动启动。',
    promptSnippet: 'shell_reset() — 关掉当前 shell，回到项目根重新开始',
    parameters: Type.Object({}),
    async execute() {
      try {
        options.shell().reset()
        return result(`已重建 shell，工作目录回到 ${options.root()}。`, { ok: true, cwd: options.root() })
      } catch (error) {
        return result(error instanceof Error ? error.message : String(error), { ok: false }, true)
      }
    },
  })

  return [run, reset]
}
