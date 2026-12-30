/**
 * 任务完成状态的多维口径（第二十三轮第一阶段）。
 *
 * 代码功能验收通过 ≠ Agent 自主验证完成 ≠ Agent 最终答复完成 ≠ 整体任务状态。
 * 这里只依据真实证据计算后三者，保留评测器原始 status/score，不修改历史结论。
 */
import type { CheckResult, TaskRunEvidence } from './types'

const VERIFICATION_PATTERN =
  /(?:^|[\s;&|])(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?(?:test|check|typecheck|lint|build)\b|(?:^|[\s;&|])(?:vitest|jest|pytest|mocha|tsc)\b|--noEmit/

function commandOf(input: unknown): string {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  const record = input as { command?: unknown; cmd?: unknown }
  if (typeof record.command === 'string') return record.command
  if (typeof record.cmd === 'string') return record.cmd
  return ''
}

function isSuccess(status: string | undefined, error: boolean | undefined): boolean {
  return error !== true && status !== 'error' && status !== 'failed'
}

export function computeAgentExecutionDimensions(input: {
  evidence?: Pick<TaskRunEvidence, 'toolCalls' | 'finalText'>
  checks: readonly CheckResult[]
}): {
  functionalAcceptancePassed: boolean
  agentSelfVerified: boolean
  agentFinalAnswerCompleted: boolean
} {
  const functionalAcceptancePassed =
    input.checks.length > 0 && input.checks.every((check) => check.passed)
  const toolCalls = input.evidence?.toolCalls ?? []
  let lastChangeIndex = -1
  for (let index = 0; index < toolCalls.length; index += 1) {
    const call = toolCalls[index]!
    if ((call.name === 'write' || call.name === 'edit') && isSuccess(call.status, call.error)) {
      lastChangeIndex = index
    }
  }
  let agentSelfVerified = false
  for (let index = lastChangeIndex + 1; index < toolCalls.length; index += 1) {
    const call = toolCalls[index]!
    if (
      (call.name === 'bash' || call.name === 'shell_run' || call.name === 'bash_background') &&
      isSuccess(call.status, call.error) &&
      VERIFICATION_PATTERN.test(commandOf(call.input))
    ) {
      agentSelfVerified = true
    }
  }
  const agentFinalAnswerCompleted = (input.evidence?.finalText ?? '').trim().length > 0
  return { functionalAcceptancePassed, agentSelfVerified, agentFinalAnswerCompleted }
}
