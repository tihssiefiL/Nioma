/**
 * 把评测预算控制器的剩余额度转换成运行时「执行预算感知」环境变量。
 *
 * 只读当前预算快照，不创建/修改任何授权，也不提高上限；实际请求仍由代理侧
 * 预算闸门硬拦截。任务启动前剩余额度就是本任务最多可用的请求/Token 上限。
 */
import type { BudgetController } from './budget'
import { TURN_BUDGET_ENV } from '../../../../apps/desktop/src/runtime/turn-budget'

function remaining(value: number): string {
  return String(Math.max(0, Math.floor(value)))
}

export function buildTurnBudgetEnv(input: {
  budget?: BudgetController | null
  taskId: string
}): Record<string, string> {
  const budget = input.budget
  if (!budget) return {}
  const snapshot = budget.snapshot()
  const limits = snapshot.limits
  const env: Record<string, string> = {}

  if (limits.maxRequests !== undefined) {
    env[TURN_BUDGET_ENV.maxRequests] = remaining(limits.maxRequests - snapshot.requestsStarted)
  }

  const taskLimitsByTask = limits.maxTokensPerTaskByTask?.[input.taskId]
  const taskUsage = snapshot.taskUsage[input.taskId]
  if (taskLimitsByTask?.input !== undefined) {
    const used = (taskUsage?.inputTokens ?? 0) + (taskUsage?.inFlightInputTokens ?? 0)
    env[TURN_BUDGET_ENV.maxInputTokens] = remaining(taskLimitsByTask.input - used)
  } else if (limits.maxTotalInputTokens !== undefined) {
    const used = snapshot.usage.inputTokens + snapshot.inFlight.inputTokens
    env[TURN_BUDGET_ENV.maxInputTokens] = remaining(limits.maxTotalInputTokens - used)
  }

  if (taskLimitsByTask?.output !== undefined) {
    const used = (taskUsage?.outputTokens ?? 0) + (taskUsage?.inFlightOutputTokens ?? 0)
    env[TURN_BUDGET_ENV.maxOutputTokens] = remaining(taskLimitsByTask.output - used)
  } else if (limits.maxTotalOutputTokens !== undefined) {
    const used = snapshot.usage.outputTokens + snapshot.inFlight.outputTokens
    env[TURN_BUDGET_ENV.maxOutputTokens] = remaining(limits.maxTotalOutputTokens - used)
  }

  return env
}
