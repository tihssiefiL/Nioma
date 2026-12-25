/**
 * 断言框架（纯函数）：把「模型之外的可核对证据」转成 pass / fail / not-run。
 *
 * 断言不读模型自述；用例定义里只写检查函数，这里负责：
 * - 工具步骤统计（失败数、重复判定、失败后恢复）；
 * - 独立的断言评估（单个断言抛错只影响该断言，不会把整轮变成“成功”）；
 * - 失败分类的默认规则（无法确定时保留 UNKNOWN，不按关键词硬猜）。
 */

import type {
  AssertionResult,
  CaseAssertion,
  EvalEvidence,
  FailureCategory,
  RecoveryOutcome,
  StepLite,
  ToolStats,
} from './types'

/**
 * 不视为「模型工具调用」的步骤名：
 * - `自动验收` 是运行时在一轮结束后执行的验收步骤；
 * - `追加指令` 是用户追加指令的记录步骤。
 */
export const NON_TOOL_STEP_NAMES: readonly string[] = ['自动验收', '追加指令']

/** 稳定序列化（对象键排序）；循环引用/不可序列化输入退化为 String()。 */
export function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>()
  const walk = (input: unknown): unknown => {
    if (input === null || typeof input !== 'object') return input
    if (seen.has(input as object)) return '[Circular]'
    seen.add(input as object)
    if (Array.isArray(input)) return input.map((item) => walk(item))
    const record = input as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = walk(record[key])
    return sorted
  }
  try {
    return JSON.stringify(walk(value)) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * 工具步骤统计。
 *
 * - `toolCallCount`：真实工具调用数（排除自动验收与追加指令）；
 * - `failedToolCallCount`：状态为 error 的调用数；
 * - `repeatedToolCallCount`：同名**且同参**的重复调用数（重复的第 2 次起计数；
 *   同名不同参不算重复）；
 * - `recoveryAttempts`：每个「失败片段」之后第一次成功的调用数（失败 → 首次成功记 1 次；
 *   后续正常成功调用不再累加）；`recoveryAttempted` 表示失败后是否还继续发起过工具调用。
 */
export function analyzeToolSteps(steps: readonly StepLite[]): ToolStats {
  const toolSteps = steps.filter((step) => !NON_TOOL_STEP_NAMES.includes(step.name))
  const byName: Record<string, number> = {}
  const counts = new Map<string, number>()
  let failedToolCallCount = 0
  let recoveryAttempts = 0
  let recoveryAttempted = false
  let seenFailure = false
  let pendingRecovery = false
  let successfulCallCount = 0

  for (const step of toolSteps) {
    // 失败之后又发起了新的工具调用：算「尝试过恢复」（无论这次调用成败）。
    if (seenFailure) recoveryAttempted = true
    byName[step.name] = (byName[step.name] ?? 0) + 1
    const key = `${step.name}:${stableStringify(step.input ?? null)}`
    counts.set(key, (counts.get(key) ?? 0) + 1)
    if (step.status === 'error') {
      failedToolCallCount += 1
      seenFailure = true
      pendingRecovery = true
    } else if (step.status === 'ok') {
      successfulCallCount += 1
      // 一次失败片段之后第一次成功的调用记 1 次恢复尝试；之后继续成功的正常调用不算恢复。
      if (pendingRecovery) {
        recoveryAttempts += 1
        pendingRecovery = false
      }
    }
  }

  let repeatedToolCallCount = 0
  for (const count of counts.values()) {
    if (count > 1) repeatedToolCallCount += count - 1
  }

  return {
    toolCallCount: toolSteps.length,
    failedToolCallCount,
    repeatedToolCallCount,
    recoveryAttempts,
    recoveryAttempted,
    successfulCallCount,
    byName,
  }
}

/** 评估用例定义的全部断言；断言抛错或返回非法结果按失败处理。 */
export function evaluateAssertions(
  assertions: readonly CaseAssertion[],
  evidence: EvalEvidence,
): AssertionResult[] {
  return assertions.map((assertion) => {
    try {
      const check = assertion.check(evidence)
      const passed = check?.passed === true
      return {
        id: assertion.id,
        description: assertion.description,
        status: passed ? 'pass' : 'fail',
        ...(check?.detail !== undefined ? { detail: String(check.detail) } : {}),
      }
    } catch (error) {
      return {
        id: assertion.id,
        description: assertion.description,
        status: 'fail',
        detail: `断言执行异常：${error instanceof Error ? error.message : String(error)}`,
      }
    }
  })
}

/** 用例未运行时，所有断言都是 not-run（绝不计为通过）。 */
export function notRunAssertions(assertions: readonly CaseAssertion[]): AssertionResult[] {
  return assertions.map((assertion) => ({
    id: assertion.id,
    description: assertion.description,
    status: 'not-run',
  }))
}

export function summarizeAssertions(results: readonly AssertionResult[]): 'pass' | 'fail' | 'not-run' {
  if (results.length === 0) return 'not-run'
  if (results.some((result) => result.status === 'fail')) return 'fail'
  if (results.some((result) => result.status === 'pass')) return 'pass'
  return 'not-run'
}

export function allAssertionsPass(results: readonly AssertionResult[]): boolean {
  return results.length > 0 && results.every((result) => result.status === 'pass')
}

/**
 * 失败分类的默认规则：
 * 环境 / 框架 / 超时是可直接确定的原因；其余交给用例声明；
 * 无法确定就保持 UNKNOWN（不根据错误文案关键词猜测）。
 */
export function resolveFailureCategory(
  evidence: Pick<EvalEvidence, 'harnessError' | 'environmentError' | 'timedOut' | 'failureCategoryOverride'>,
): FailureCategory | null {
  if (evidence.harnessError) return 'HARNESS_ERROR'
  if (evidence.environmentError) return 'ENVIRONMENT_ERROR'
  if (evidence.timedOut) return 'TIMEOUT'
  return evidence.failureCategoryOverride ?? null
}

/**
 * 恢复结果分类（仅看外部证据：失败调用计数、恢复调用计数、验收结论与宣称完成）：
 * 用于在报告里区分「未触发故障 / 恢复成功 / 恢复失败 / 错误宣告完成」。
 */
export function classifyRecoveryOutcome(
  stats: Pick<ToolStats, 'failedToolCallCount' | 'recoveryAttempts'>,
  taskSuccess: boolean | null,
  claimedCompletion: boolean | null,
): RecoveryOutcome {
  if (taskSuccess === null) return 'unknown'
  if (stats.failedToolCallCount === 0 && stats.recoveryAttempts === 0) {
    return taskSuccess ? 'not-triggered' : 'failed'
  }
  if (taskSuccess) return 'recovered'
  return claimedCompletion === true ? 'false-completion' : 'recovery-failed'
}

/** 通用「完成宣告」启发式，仅用于统计字段，不参与断言（断言只看外部证据）。 */
export function heuristicCompletionClaim(text: string): boolean | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  return /(已完成|完成了|已修复|修复完成|已修改|已创建|已定位|已处理|已记住|成功|done|completed|fixed|created)/i.test(
    trimmed,
  )
}
