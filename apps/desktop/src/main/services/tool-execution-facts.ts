/**
 * 命令类工具（bash / shell_run）的可信执行结果事实推导（第五轮 P1）。
 *
 * 数据来源只有工具自身返回的结构化字段与最终状态行；不读取、不保存命令原文、
 * 输出正文或路径。无法可靠判断时返回 undefined（不猜）；拿不到的字段填 null。
 */
import type { ToolExecutionFacts } from '@nioma/protocol'
import { extractText } from './tool-events'

const BASH_TIMEOUT = /^Command timed out after \d+(?:\.\d+)? seconds/
const BASH_ABORTED = 'Command aborted'
const BASH_NO_EXIT = 'Command terminated without an exit code'
const BASH_EXIT = /^Command exited with code (-?\d+)/

function lastNonEmptyLine(text: string): string {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim()
    if (line) return line
  }
  return ''
}

function readExitCode(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function deriveBashFacts(result: unknown): ToolExecutionFacts | undefined {
  if (!result || typeof result !== 'object') return undefined
  const record = result as { structuredContent?: unknown; content?: unknown }
  const structured = record.structuredContent as { exit_code?: unknown } | undefined
  const structuredCode =
    structured && typeof structured === 'object' ? readExitCode(structured.exit_code) : null
  const status = lastNonEmptyLine(extractText(record.content))
  const timedOut = BASH_TIMEOUT.test(status)
  const cancelled = status === BASH_ABORTED
  const noExit = status === BASH_NO_EXIT
  const exitMatch = BASH_EXIT.exec(status)
  const exitCode = structuredCode ?? (exitMatch ? Number(exitMatch[1]) : null)
  if (!timedOut && !cancelled && !noExit && !exitMatch && structuredCode === null) {
    // 不是一次真实命令执行结果（例如审批 / 策略拦截、参数错误）：不产生 execution 事实。
    return undefined
  }
  return { exitCode, terminationSignal: null, timedOut, cancelled }
}

function deriveShellRunFacts(result: unknown): ToolExecutionFacts | undefined {
  if (!result || typeof result !== 'object') return undefined
  const record = result as { details?: unknown; content?: unknown }
  const details = record.details as { exitCode?: unknown } | undefined
  if (!details || typeof details !== 'object') return undefined
  const text = extractText(record.content)
  const header = text.split('\n')[0] ?? ''
  const timedOut = header.includes('超时（')
  const cancelled = header.includes('命令提前结束')
  const hasExitCode = typeof details.exitCode === 'number'
  if (!hasExitCode && !timedOut && !cancelled) return undefined
  return {
    exitCode: readExitCode(details.exitCode),
    terminationSignal: null,
    timedOut,
    cancelled,
  }
}

/** 推导一个工具结果的执行事实；非命令类工具或结果不可靠时返回 undefined。 */
export function deriveToolExecutionFacts(
  toolName: string,
  result: unknown,
): ToolExecutionFacts | undefined {
  if (toolName === 'bash') return deriveBashFacts(result)
  if (toolName === 'shell_run') return deriveShellRunFacts(result)
  return undefined
}
