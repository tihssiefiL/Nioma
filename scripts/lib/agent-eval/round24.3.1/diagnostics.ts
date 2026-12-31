/**
 * Round 24.3.1：脱敏诊断与结果分类。
 *
 * - 区分 模型失败 / 工具失败 / 环境失败 / 评分器失败 / 预算停止；
 * - 区分 未执行 / 部分完成 / 失败 / 成功；
 * - 未执行任务不计入失败率；
 * - 只输出名称/计数/错误码级别的脱敏信息，不记录提示词、正文、工具参数或模型私有推理。
 */
import type { ScenarioId2431 } from './types'
import { getContract2431 } from './scenarios'
import { isRound2431Scenario, type Scenario2431 } from './scenarios'

export type FailureCategory = 'model' | 'tool' | 'environment' | 'scorer' | 'budget'
export type TaskOutcomeKind = 'success' | 'partial' | 'failed' | 'not_executed'

export interface TaskDiagnosticsInput {
  executed: boolean
  skipReason?: string | null
  goalAchieved: boolean
  validationStatus?: 'passed' | 'partial' | 'failed' | null
  failedCheckIds: string[]
  taskError: string | null
  taskCancelled: boolean
  stopReason: string
  budgetStopped: boolean
  toolCalls: Array<{ name: string; ok: boolean; error?: string }>
  repeatedCallBlocks: number
  loopGuardBlocks: number
  evidenceCheckIds: string[]
  scorerError?: string | null
}

export interface TaskDiagnostics {
  executed: boolean
  outcome: TaskOutcomeKind
  failureCategory: FailureCategory | null
  failureDetail: string | null
  failedCheckIds: string[]
  toolCallCount: number
  toolFailureCount: number
}

const ENVIRONMENT_ERROR_PREFIXES = [
  'timeout',
  'cancelled',
  'provider_http_',
  'provider_network_',
  'provider_invalid_json',
  'provider_invalid_response',
  'provider_error',
  'provider_timeout',
  'provider_cancelled',
]

const MODEL_ERROR_PREFIXES = [
  'repetition',
  'empty_response',
  'finish_reason',
  'invalid_turn',
]

export function classifyTaskDiagnostics(input: TaskDiagnosticsInput): TaskDiagnostics {
  const toolCallCount = input.toolCalls.length
  const toolFailureCount = input.toolCalls.filter((call) => !call.ok).length
  const failedCheckIds = [...input.failedCheckIds]

  if (!input.executed) {
    return {
      executed: false,
      outcome: 'not_executed',
      failureCategory: null,
      failureDetail: input.skipReason ?? 'not_executed',
      failedCheckIds: [],
      toolCallCount,
      toolFailureCount,
    }
  }

  if (input.goalAchieved) {
    return {
      executed: true,
      outcome: 'success',
      failureCategory: null,
      failureDetail: null,
      failedCheckIds: [],
      toolCallCount,
      toolFailureCount,
    }
  }

  const outcome: TaskOutcomeKind = input.validationStatus === 'partial' ? 'partial' : 'failed'
  const loopEvidence =
    input.repeatedCallBlocks > 0 || input.loopGuardBlocks > 0

  const decide = (): { category: FailureCategory; detail: string } => {
    if (input.scorerError) {
      return { category: 'scorer', detail: `scorer_error:${input.scorerError}` }
    }
    const error = input.taskError ?? ''
    if (error.startsWith('budget_exceeded') || input.budgetStopped) {
      return { category: 'budget', detail: error || 'budget_stopped' }
    }
    if (input.taskCancelled) {
      return { category: 'environment', detail: 'cancelled' }
    }
    if (ENVIRONMENT_ERROR_PREFIXES.some((prefix) => error === prefix || error.startsWith(prefix))) {
      return { category: 'environment', detail: error }
    }
    if (MODEL_ERROR_PREFIXES.some((prefix) => error === prefix || error.startsWith(prefix))) {
      return { category: 'model', detail: error }
    }
    if (error) {
      return { category: 'model', detail: error }
    }
    if (input.stopReason === 'max_requests') {
      return loopEvidence
        ? { category: 'model', detail: 'no_progress_loop' }
        : { category: 'budget', detail: 'max_requests_per_task' }
    }
    if (input.stopReason === 'empty_response') {
      return { category: 'model', detail: 'empty_response' }
    }
    if (toolFailureCount > 0 && (toolCallCount === toolFailureCount || failedCheckIds.length === 0 || failedCheckIds.every((id) => input.evidenceCheckIds.includes(id)))) {
      return { category: 'tool', detail: `tool_failures:${toolFailureCount}` }
    }
    return {
      category: 'model',
      detail: failedCheckIds.length > 0 ? `goal_unmet:${failedCheckIds.join(',')}` : 'goal_unmet',
    }
  }

  const decided = decide()
  return {
    executed: true,
    outcome,
    failureCategory: decided.category,
    failureDetail: decided.detail,
    failedCheckIds,
    toolCallCount,
    toolFailureCount,
  }
}

export function evidenceCheckIdsForScenario(scenario: Scenario2431 | undefined): string[] {
  if (!scenario || !isRound2431Scenario(scenario)) return []
  try {
    return getContract2431(scenario.contractId as ScenarioId2431).evidenceCheckIds
  } catch {
    return []
  }
}

export interface OutcomeSummaryInput {
  executed: boolean
  outcome: TaskOutcomeKind
  failureCategory: FailureCategory | null
}

export interface OutcomeSummary {
  executedTasks: number
  notExecutedTasks: number
  outcomeCounts: Record<TaskOutcomeKind, number>
  failureCategoryCounts: Record<FailureCategory | 'none', number>
  /** 已执行任务中未完全达成目标的比例（不含未执行与部分完成区分前的总体失败率）。 */
  failureRateExecuted: number | null
  /** 严格失败率：仅 outcome === 'failed' / executed。 */
  strictFailureRateExecuted: number | null
  partialRateExecuted: number | null
  note: string
}

export function summarizeOutcomes(items: OutcomeSummaryInput[]): OutcomeSummary {
  const outcomeCounts: Record<TaskOutcomeKind, number> = {
    success: 0,
    partial: 0,
    failed: 0,
    not_executed: 0,
  }
  const failureCategoryCounts: Record<FailureCategory | 'none', number> = {
    model: 0,
    tool: 0,
    environment: 0,
    scorer: 0,
    budget: 0,
    none: 0,
  }
  let executedTasks = 0
  for (const item of items) {
    outcomeCounts[item.outcome] += 1
    if (item.executed) {
      executedTasks += 1
      if (item.failureCategory) failureCategoryCounts[item.failureCategory] += 1
      else failureCategoryCounts.none += 1
    }
  }
  const rate = (value: number): number | null =>
    executedTasks === 0 ? null : Number((value / executedTasks).toFixed(4))
  return {
    executedTasks,
    notExecutedTasks: outcomeCounts.not_executed,
    outcomeCounts,
    failureCategoryCounts,
    failureRateExecuted: rate(outcomeCounts.failed + outcomeCounts.partial),
    strictFailureRateExecuted: rate(outcomeCounts.failed),
    partialRateExecuted: rate(outcomeCounts.partial),
    note: '未执行任务（预算不足/跳过）不计入失败率与部分完成率；部分完成与完全失败分开统计',
  }
}
