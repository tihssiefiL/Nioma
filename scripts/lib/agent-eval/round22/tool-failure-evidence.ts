/**
 * Round 22.2 第七/十一阶段：工具执行失败证据与归因（环境 / 边界 / 模型参数 / 命令结果 / 产品）。
 *
 * 保留工具名、错误码、退出码、命令类别、stderr 摘要、执行时长、超时/取消状态与脱敏错误摘要，
 * 供 request-diagnostics、任务报告与失败诊断使用。不保存完整命令正文或私人文件内容。
 * 特别区分宿主沙箱权限失败（sandbox-exec: sandbox_apply: Operation not permitted / exit 71）
 * 与模型能力/产品实现失败，避免把评测宿主环境限制归错责任。
 */
import type { RequestDiagnostic, RequestToolExecutionDiagnostic, TaskEvaluation } from './types'
import { redactErrorSummary } from './diagnostics'

export interface ToolStepForDiagnostic {
  name: string
  status?: string
  durationMs?: number | null
  /** 工具调用参数（bash 的 command 等）；只用于提取脱敏类别，不落盘完整命令。 */
  input?: unknown
  output?: string
  execution?: {
    exitCode?: number | null
    timedOut?: boolean
    cancelled?: boolean
    terminationSignal?: string | null
  }
}

const SANDBOX_APPLY_PATTERN = /sandbox_apply|sandbox-exec:\s*Operation not permitted|nested.*sandbox/i
const BOUNDARY_PATTERN = /\b(SANDBOX_WRITE_DENIED|PATH_OUTSIDE_GRANT|NIOMA_PATH_GUARD|BLOCKED_COMMAND)\b/
const SANDBOX_WRITE_INFERRED_PATTERN =
  /Operation not permitted/i
const APPROVAL_PATTERN = /\b(USER_DENIED|APPROVAL_TIMEOUT|PLAN_REQUIRED)\b/
const PARAM_PATTERN = /\b(INVALID_ARGUMENT|MISSING_ARGUMENT|EDIT_INVALID_ARGUMENT|EDIT_TARGET_NOT_FOUND|EDIT_TARGET_AMBIGUOUS|CONTENT_MISMATCH)\b|oldText must not be empty|Invalid argument|Missing required/i
const SHELL_ERROR_CODE = /\b(SHELL_EXITED|SHELL_EXEC_FAILED|COMMAND_FAILED|COMMAND_TIMEOUT|SHELL_UNAVAILABLE)\b/
const COMMAND_EXIT_CODE = /Command exited with code (-?\d+)/
const ERROR_LINE_PATTERN = /(error:|Error:|failed|FAIL|No such file|not found|ENOENT|EACCES|Permission denied|exit(?:ed)? with code|Traceback|SyntaxError|TypeScript|TS\d{4}|panic:|Segmentation fault)/

export function summarizeToolError(text: string, max = 300): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= max) return redactErrorSummary(normalized, max)
  // 保留头尾：头部分显示命令/上下文，尾部优先保留真正的错误信息（stderr 通常在后半段）。
  const headLength = Math.max(0, Math.floor(max * 0.4))
  const tailLength = Math.max(0, max - headLength - 40)
  const omitted = normalized.length - headLength - tailLength
  const combined = `${normalized.slice(0, headLength)} …[truncated ${omitted} chars]… ${normalized.slice(-tailLength)}`
  return redactErrorSummary(combined, max + 16)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 从 bash/shell 工具参数中提取脱敏命令类别与首个可执行文件名（不保存完整命令正文）。 */
export function classifyCommandInput(
  name: string,
  input: unknown,
): { commandCategory?: string; commandExecutable?: string; compoundCommand?: boolean } {
  if (name !== 'bash' && name !== 'shell_run' && name !== 'bash_background') return {}
  const record = asRecord(input)
  const command =
    typeof input === 'string'
      ? input
      : typeof record?.command === 'string'
        ? record.command
        : typeof record?.cmd === 'string'
          ? record.cmd
          : undefined
  if (!command) return { commandCategory: 'unknown' }
  const trimmed = command.trim()
  const compound = /(?:\|\||&&|[;|])/.test(trimmed)
  // 取第一段命令的首个 token 推断可执行文件名（只保留安全字符）。
  const firstSegment = trimmed.split(/&&|\|\||[;|\n]/)[0]?.trim() ?? ''
  const firstToken = firstSegment.split(/\s+/)[0] ?? ''
  const executableRaw = firstToken.includes('=') && !firstToken.startsWith('-')
    ? (firstSegment.split(/\s+/).find((token) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) ?? '')
    : firstToken
  const executableBase = executableRaw.replace(/^.*\//, '')
  const commandExecutable = /^[A-Za-z0-9._-]+$/.test(executableBase) ? executableBase : 'UNKNOWN'

  const normalized = firstSegment.toLowerCase()
  let category = 'other'
  if (/\b(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?test\b|\b(?:vitest|jest|pytest|mocha|bun\s+test)\b/.test(normalized)) {
    category = 'test-run'
  } else if (/\btsc\b|typecheck|type-check|\bbun\s+run\s+typecheck\b/.test(normalized)) {
    category = 'typecheck'
  } else if (/^(?:ls|dir|tree)\b|\b(?:ls|find)\s+-/.test(normalized)) {
    category = 'directory-listing'
  } else if (/^(?:cat|head|tail|sed|awk|less|more|wc|file)\b/.test(normalized)) {
    category = 'file-read'
  } else if (/^(?:rg|grep|ag|ack|findstr)\b/.test(normalized)) {
    category = 'file-search'
  } else if (/^(?:mkdir|touch|rm|rmdir|mv|cp|tee|chmod|chown)\b/.test(normalized)) {
    category = 'file-write'
  } else if (/^git\b/.test(normalized)) {
    category = 'git'
  } else if (/^(?:bun|npm|pnpm|yarn|pip|brew|apt|npx)\b.*\b(?:install|add|remove|update)\b/.test(normalized)) {
    category = 'package-manager'
  } else if (/^(?:pwd|cd|echo|printf|env|export|which|command|true|false)\b/.test(normalized)) {
    category = 'shell-builtin'
  } else if (/^(?:node|bun|python|python3|tsx|ts-node)\b/.test(normalized)) {
    category = 'runtime-script'
  }
  return {
    commandCategory: compound ? 'compound' : category,
    ...(commandExecutable ? { commandExecutable } : {}),
    compoundCommand: compound,
  }
}

/** 从合并输出中提取疑似 stderr/错误摘要（不包含完整正文）。 */
export function extractStderrSummary(output: string, max = 240): string | undefined {
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return undefined
  const stderrMarkerIndex = lines.findIndex((line) => /^stderr:?$/i.test(line) || /^\[stderr\]/i.test(line))
  const candidates =
    stderrMarkerIndex >= 0
      ? lines.slice(stderrMarkerIndex + 1)
      : lines.filter((line) => ERROR_LINE_PATTERN.test(line))
  if (candidates.length === 0) return undefined
  const joined = candidates.slice(-6).join(' | ')
  return redactErrorSummary(joined, max)
}

/** 把一个工具步骤（真实运行时事件）转换为脱敏执行诊断。 */
export function buildToolExecutionDiagnostic(input: {
  name: string
  success: boolean | 'UNKNOWN'
  durationMs: number | null
  status?: string
  input?: unknown
  output?: string
  execution?: ToolStepForDiagnostic['execution']
}): RequestToolExecutionDiagnostic {
  const output = input.output ?? ''
  const exitCode =
    typeof input.execution?.exitCode === 'number' && Number.isFinite(input.execution.exitCode)
      ? input.execution.exitCode
      : (() => {
          const match = COMMAND_EXIT_CODE.exec(output)
          return match?.[1] !== undefined ? Number(match[1]) : null
        })()
  const commandInfo = classifyCommandInput(input.name, input.input)
  const timedOut = input.execution?.timedOut
  const cancelled = input.execution?.cancelled
  const terminationSignal = input.execution?.terminationSignal ?? null
  const base: RequestToolExecutionDiagnostic = {
    name: input.name,
    success: input.success,
    durationMs: input.durationMs,
    ...(input.status ? { status: input.status } : {}),
    ...(exitCode !== null ? { exitCode } : {}),
    ...commandInfo,
    ...(timedOut !== undefined ? { timedOut } : {}),
    ...(cancelled !== undefined ? { cancelled } : {}),
    ...(terminationSignal !== null ? { terminationSignal } : {}),
  }
  if (input.success !== false && input.success !== 'UNKNOWN') return base

  // 识别错误码与归因（仅供诊断，不改变工具行为）。
  const sandboxDenied =
    SANDBOX_APPLY_PATTERN.test(output) && (exitCode === 71 || /sandbox-exec/.test(output))
  let errorCode = 'TOOL_ERROR'
  let attribution: RequestToolExecutionDiagnostic['failureAttribution'] = 'unknown'
  if (sandboxDenied) {
    errorCode = 'HOST_SANDBOX_DENIES_CHILD_SANDBOX'
    attribution = 'host-environment'
  } else if (BOUNDARY_PATTERN.test(output)) {
    errorCode = BOUNDARY_PATTERN.exec(output)?.[1] ?? 'WORKSPACE_BOUNDARY'
    attribution = 'workspace-boundary'
  } else if (
    SANDBOX_WRITE_INFERRED_PATTERN.test(output) &&
    /\/tmp\b|cat\s*>|write|创建|sandbox/i.test(output)
  ) {
    errorCode = 'SANDBOX_WRITE_DENIED'
    attribution = 'workspace-boundary'
  } else if (APPROVAL_PATTERN.test(output)) {
    errorCode = APPROVAL_PATTERN.exec(output)?.[1] ?? 'APPROVAL_REJECTED'
    attribution = 'workspace-boundary'
  } else if (PARAM_PATTERN.test(output)) {
    errorCode = PARAM_PATTERN.exec(output)?.[1] ?? 'INVALID_ARGUMENT'
    attribution = 'model-tool-argument'
  } else if (timedOut === true) {
    errorCode = 'COMMAND_TIMEOUT'
    attribution = 'execution-result'
  } else if (cancelled === true) {
    errorCode = 'COMMAND_CANCELLED'
    attribution = 'execution-result'
  } else if (SHELL_ERROR_CODE.test(output)) {
    errorCode = SHELL_ERROR_CODE.exec(output)?.[1] ?? 'SHELL_ERROR'
    attribution = exitCode !== null && exitCode !== 0 ? 'execution-result' : 'unknown'
  } else if (exitCode !== null && exitCode !== 0) {
    errorCode =
      input.name === 'bash' || input.name === 'shell_run'
        ? `COMMAND_EXIT_${exitCode}`
        : `TOOL_EXIT_${exitCode}`
    attribution = 'execution-result'
  } else if (input.success === 'UNKNOWN') {
    errorCode = 'TOOL_RESULT_UNKNOWN'
    attribution = 'unknown'
  }
  const summary = summarizeToolError(output)
  const stderrSummary = extractStderrSummary(output)
  const outputTruncated = output.endsWith('…') || summary.includes('[truncated')
  const hasCommandCategory =
    commandInfo.commandCategory !== undefined && commandInfo.commandCategory !== 'unknown'
  const evidenceCompleteness: RequestToolExecutionDiagnostic['evidenceCompleteness'] =
    attribution === 'unknown' && exitCode === null
      ? 'insufficient'
      : sandboxDenied || boundaryOrApproval(attribution)
        ? 'complete'
        : !hasCommandCategory || outputTruncated || !stderrSummary
          ? 'partial'
          : 'complete'
  return {
    ...base,
    ...(summary ? { errorSummary: summary } : {}),
    ...(stderrSummary ? { stderrSummary } : {}),
    ...(outputTruncated ? { outputTruncated: true } : {}),
    failureAttribution: attribution,
    errorCode,
    evidenceCompleteness,
  }
}

function boundaryOrApproval(attribution: RequestToolExecutionDiagnostic['failureAttribution']): boolean {
  return attribution === 'workspace-boundary' || attribution === 'host-environment'
}

/** 从一次任务执行的请求诊断中提取所有失败工具调用（保留工具名/错误码/退出码/摘要）。 */
export function collectTaskToolFailures(
  diagnostics: readonly RequestDiagnostic[] | undefined,
): RequestToolExecutionDiagnostic[] {
  if (!diagnostics) return []
  const failures: RequestToolExecutionDiagnostic[] = []
  for (const diagnostic of diagnostics) {
    for (const execution of diagnostic.toolExecutions ?? []) {
      if (execution.success === false || execution.success === 'UNKNOWN' || execution.errorCode) {
        failures.push(execution)
      }
    }
  }
  return failures
}

/** 从任务验收结果中汇总工具失败证据（统一字段为 FailureToolEvidence.toolName）。 */
export function collectToolFailuresFromEvaluations(
  evaluations: readonly TaskEvaluation[],
): Array<{
  taskId?: string
  toolName: string
  success?: boolean | 'UNKNOWN'
  status?: string
  errorCode?: string
  exitCode?: number | null
  errorSummary?: string
  failureAttribution?: string
  commandCategory?: string
  commandExecutable?: string
  stderrSummary?: string
  durationMs?: number | null
  timedOut?: boolean
  cancelled?: boolean
  outputTruncated?: boolean
  evidenceCompleteness?: 'complete' | 'partial' | 'insufficient'
}> {
  const failures: Array<(RequestToolExecutionDiagnostic & { taskId: string }) | { taskId?: string; toolName: string }> = []
  for (const evaluation of evaluations) {
    for (const item of evaluation.toolFailureEvidence ?? []) {
      failures.push({
        ...item,
        taskId: evaluation.taskId,
        toolName: item.name || 'UNKNOWN',
      } as RequestToolExecutionDiagnostic & { taskId: string; toolName: string })
    }
  }
  return failures
}

export function isHostEnvironmentToolFailure(
  item: Pick<RequestToolExecutionDiagnostic, 'failureAttribution' | 'errorCode'>,
): boolean {
  return (
    item.failureAttribution === 'host-environment' ||
    item.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX'
  )
}
