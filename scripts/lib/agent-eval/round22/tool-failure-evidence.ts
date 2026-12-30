/**
 * Round 22.2 第七阶段：工具执行失败证据与归因（环境 / 边界 / 模型参数 / 命令结果 / 产品）。
 *
 * 保留工具名、错误码、退出码与脱敏错误摘要，供 request-diagnostics、任务报告与失败诊断使用。
 * 特别区分宿主沙箱权限失败（sandbox-exec: sandbox_apply: Operation not permitted / exit 71）
 * 与模型能力/产品实现失败，避免把评测宿主环境限制归错责任。
 */
import type { RequestDiagnostic, RequestToolExecutionDiagnostic, TaskEvaluation } from './types'
import { redactErrorSummary } from './diagnostics'

export interface ToolStepForDiagnostic {
  name: string
  status?: string
  durationMs?: number | null
  output?: string
  execution?: {
    exitCode?: number | null
    timedOut?: boolean
    cancelled?: boolean
  }
}

const SANDBOX_APPLY_PATTERN = /sandbox_apply|sandbox-exec:\s*Operation not permitted|nested.*sandbox/i
const BOUNDARY_PATTERN = /\b(SANDBOX_WRITE_DENIED|PATH_OUTSIDE_GRANT|NIOMA_PATH_GUARD|BLOCKED_COMMAND)\b/
const APPROVAL_PATTERN = /\b(USER_DENIED|APPROVAL_TIMEOUT|PLAN_REQUIRED)\b/
const PARAM_PATTERN = /\b(INVALID_ARGUMENT|MISSING_ARGUMENT|EDIT_INVALID_ARGUMENT|EDIT_TARGET_NOT_FOUND|EDIT_TARGET_AMBIGUOUS|CONTENT_MISMATCH)\b|oldText must not be empty|Invalid argument|Missing required/i
const SHELL_ERROR_CODE = /\b(SHELL_EXITED|SHELL_EXEC_FAILED|COMMAND_FAILED|COMMAND_TIMEOUT|SHELL_UNAVAILABLE)\b/
const COMMAND_EXIT_CODE = /Command exited with code (-?\d+)/

export function summarizeToolError(text: string, max = 300): string {
  return redactErrorSummary(text, max).replace(/\s+/g, ' ').trim()
}

/** 把一个工具步骤（真实运行时事件）转换为脱敏执行诊断。 */
export function buildToolExecutionDiagnostic(input: {
  name: string
  success: boolean | 'UNKNOWN'
  durationMs: number | null
  status?: string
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
  const base: RequestToolExecutionDiagnostic = {
    name: input.name,
    success: input.success,
    durationMs: input.durationMs,
    ...(input.status ? { status: input.status } : {}),
    ...(exitCode !== null ? { exitCode } : {}),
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
  } else if (APPROVAL_PATTERN.test(output)) {
    errorCode = APPROVAL_PATTERN.exec(output)?.[1] ?? 'APPROVAL_REJECTED'
    attribution = 'workspace-boundary'
  } else if (PARAM_PATTERN.test(output)) {
    errorCode = PARAM_PATTERN.exec(output)?.[1] ?? 'INVALID_ARGUMENT'
    attribution = 'model-tool-argument'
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
  return {
    ...base,
    errorCode,
    ...(summary ? { errorSummary: summary } : {}),
    failureAttribution: attribution,
  }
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

/** 从任务验收结果中汇总工具失败证据。 */
export function collectToolFailuresFromEvaluations(
  evaluations: readonly TaskEvaluation[],
): Array<RequestToolExecutionDiagnostic & { taskId: string }> {
  const failures: Array<RequestToolExecutionDiagnostic & { taskId: string }> = []
  for (const evaluation of evaluations) {
    for (const item of evaluation.toolFailureEvidence ?? []) {
      failures.push({ ...item, taskId: evaluation.taskId })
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
