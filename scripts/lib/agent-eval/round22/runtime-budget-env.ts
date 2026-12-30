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

  const baseTaskIdForRequests = input.taskId.includes('#')
    ? input.taskId.slice(0, input.taskId.indexOf('#'))
    : input.taskId
  const taskRequestLimit =
    limits.maxRequestsByTask?.[input.taskId] ?? limits.maxRequestsByTask?.[baseTaskIdForRequests]
  const globalRequestRemaining =
    limits.maxRequests !== undefined ? limits.maxRequests - snapshot.requestsStarted : undefined
  const taskRequestRemaining =
    taskRequestLimit !== undefined ? taskRequestLimit - (snapshot.taskUsage[input.taskId]?.requests ?? 0) : undefined
  if (globalRequestRemaining !== undefined || taskRequestRemaining !== undefined) {
    const effectiveRemaining =
      globalRequestRemaining !== undefined && taskRequestRemaining !== undefined
        ? Math.min(globalRequestRemaining, taskRequestRemaining)
        : (globalRequestRemaining ?? taskRequestRemaining ?? 0)
    env[TURN_BUDGET_ENV.maxRequests] = remaining(effectiveRemaining)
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

  const baseTaskId = input.taskId.includes('#') ? input.taskId.slice(0, input.taskId.indexOf('#')) : input.taskId
  const configuredCost =
    limits.maxCostPerTaskCnyByTask?.[input.taskId] ??
    limits.maxCostPerTaskCnyByTask?.[baseTaskId] ??
    (typeof limits.maxCostPerTaskCny === 'number'
      ? limits.maxCostPerTaskCny
      : limits.maxCostPerTaskCny?.[input.taskId] ?? limits.maxCostPerTaskCny?.[baseTaskId])
  if (configuredCost !== undefined) {
    const used =
      (taskUsage?.effectiveCostCny ?? 0) + (taskUsage?.inFlightCostCny ?? 0)
    env[TURN_BUDGET_ENV.maxCostCny] = String(
      Math.max(0, Math.round((configuredCost - used) * 1_000_000) / 1_000_000),
    )
  } else if (limits.maxTotalCostCny !== undefined) {
    const used = snapshot.usage.effectiveCostCny + snapshot.inFlight.reservedCostCny
    env[TURN_BUDGET_ENV.maxCostCny] = String(
      Math.max(0, Math.round((limits.maxTotalCostCny - used) * 1_000_000) / 1_000_000),
    )
  }

  const configuredDuration =
    limits.maxTaskDurationMsByTask?.[input.taskId] ??
    limits.maxTaskDurationMsByTask?.[baseTaskId] ??
    limits.maxTaskDurationMs
  if (configuredDuration !== undefined) {
    env[TURN_BUDGET_ENV.maxDurationMs] = remaining(
      configuredDuration - (taskUsage?.elapsedMs ?? 0),
    )
  } else if (limits.maxDurationMs !== undefined) {
    env[TURN_BUDGET_ENV.maxDurationMs] = remaining(limits.maxDurationMs - snapshot.elapsedMs)
  }

  return env
}
