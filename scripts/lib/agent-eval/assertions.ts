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
  RecoveryAssessment,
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

/** 工具输出归一化（仅用于确定性比较；不保存到报告里）。 */
function normalizeOutput(output: string | undefined): string {
  return (output ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 工具步骤统计。
 *
 * - `toolCallCount`：真实工具调用数（排除自动验收与追加指令）；
 * - `failedToolCallCount`：状态为 error 的调用数；
 * - `repeatedToolCallCount`：**同名同参重复调用数**（重复的第 2 次起计数；同名不同参不算）。
 *   它只表示「重复」，不能直接当成无效调用率；
 * - `suspectInvalidRepeatCount`：疑似无效重复调用数。只在有确定性证据时计入：
 *   连续两次（中间没有其他工具调用）同名同参，且状态与归一化输出完全相同
 *   （例如连续两次读到完全相同的内容、或连续返回同一种错误）。修改后重读、
 *   修复后重测、交错的其他操作、输出发生变化、等待异步结果后的再次查询都不计入；
 * - `unknownRepeatCount`：同名同参重复但无法判定是否无效的次数（保持 unknown）；
 * - `recoveryAttempts`：每个「失败片段」之后第一次成功的调用数（失败 → 首次成功记 1 次；
 *   后续正常成功调用不再累加）；`recoveryAttempted` 表示失败后是否还继续发起过工具调用。
 *   它们只是「继续干活」的证据，恢复是否成功由独立验收 oracle 判定（见 classifyRecoveryOutcome）。
 */
export function analyzeToolSteps(steps: readonly StepLite[]): ToolStats {
  const toolSteps = steps.filter((step) => !NON_TOOL_STEP_NAMES.includes(step.name))
  const byName: Record<string, number> = {}
  const seenKeys = new Set<string>()
  let failedToolCallCount = 0
  let recoveryAttempts = 0
  let recoveryAttempted = false
  let seenFailure = false
  let pendingRecovery = false
  let successfulCallCount = 0
  let repeatedToolCallCount = 0
  let suspectInvalidRepeatCount = 0
  let unknownRepeatCount = 0
  let previous: { key: string; status: string | undefined; output: string } | null = null

  for (const step of toolSteps) {
    // 失败之后又发起了新的工具调用：算「尝试过恢复」（无论这次调用成败）。
    if (seenFailure) recoveryAttempted = true
    byName[step.name] = (byName[step.name] ?? 0) + 1
    const key = `${step.name}:${stableStringify(step.input ?? null)}`
    const output = normalizeOutput(step.output)

    if (seenKeys.has(key)) {
      repeatedToolCallCount += 1
      const consecutive = previous !== null && previous.key === key
      const sameOutcome =
        consecutive &&
        previous.status === step.status &&
        output.length > 0 &&
        previous.output === output
      // 只有「连续同名同参 + 状态与输出完全一致」才是有证据的疑似无效重复。
      if (sameOutcome) suspectInvalidRepeatCount += 1
      else unknownRepeatCount += 1
    }
    seenKeys.add(key)
    previous = { key, status: step.status, output }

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

  return {
    toolCallCount: toolSteps.length,
    failedToolCallCount,
    repeatedToolCallCount,
    suspectInvalidRepeatCount,
    unknownRepeatCount,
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
 * 恢复结果分类（第三轮）：只看外部证据与用例提供的独立验收 oracle。
 *
 * 关键原则：
 * - 「失败之后又出现成功调用」不等于恢复成功——必须有独立验收证明原失败目标已解决；
 * - 用例提供 `assessment.goalResolved` 才可判定 recovered / alternative-recovered /
 *   attempted-failed；`alternative` 表示通过不同工具或不同参数完成相同目标；
 * - 失败与任务关键目标无关（`nonBlocking`）单列为 non-blocking，不算严重任务失败；
 * - 用户主动拒绝 / 停止记 user-stopped，不计为自动恢复失败；
 * - 环境 / 框架故障与模型任务失败分开统计（记 unknown，另有环境 / 框架计数）；
 * - 无法建立可靠因果关系时保持 unknown。
 */
export function classifyRecoveryOutcome(
  stats: Pick<ToolStats, 'failedToolCallCount' | 'recoveryAttempts' | 'recoveryAttempted'>,
  taskSuccess: boolean | null,
  context: {
    runtimeStatus?: string
    failureCategory?: FailureCategory | null
    assessment?: RecoveryAssessment
  } = {},
): RecoveryOutcome {
  if (context.runtimeStatus === 'stopped' || context.failureCategory === 'USER_CANCELLED') {
    return 'user-stopped'
  }
  if (
    context.failureCategory === 'ENVIRONMENT_ERROR' ||
    context.failureCategory === 'HARNESS_ERROR'
  ) {
    return 'unknown'
  }
  if (taskSuccess === null) return 'unknown'
  if (stats.failedToolCallCount === 0) return 'not-triggered'

  const assessment = context.assessment
  if (assessment?.nonBlocking === true && taskSuccess) return 'non-blocking'
  if (assessment?.goalResolved === true) {
    return assessment.alternative === true ? 'alternative-recovered' : 'recovered'
  }
  if (assessment?.goalResolved === false) {
    return stats.recoveryAttempted === false ? 'abandoned' : 'attempted-failed'
  }
  // 没有独立的因果证据：失败后未再尝试且任务失败可判为 abandoned；其余保持 unknown。
  if (stats.recoveryAttempted === false && taskSuccess === false) return 'abandoned'
  return 'unknown'
}

/** 通用「完成宣告」启发式，仅用于统计字段，不参与断言（断言只看外部证据）。 */
export function heuristicCompletionClaim(text: string): boolean | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  return /(已完成|完成了|已修复|修复完成|已修改|已创建|已定位|已处理|已记住|成功|done|completed|fixed|created)/i.test(
    trimmed,
  )
}
