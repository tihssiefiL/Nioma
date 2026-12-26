/**
 * 执行可靠性评测器的可验证判定函数（M6.5）。
 *
 * 独立于具体场景，便于「故意注入错误结果」的反向验证：
 * 评测器必须能在证据显示失败时判定失败，而不是无条件通过。
 */

export interface CompletionVerdictInput {
  /** 模型/子会话自述已完成。 */
  claimed: boolean
  /** 独立验收（文件内容 / 测试 / 人工规则）是否通过。 */
  verified: boolean
}

export interface CompletionVerdict {
  claimed: boolean
  verified: boolean
  /** 宣称完成但客观验收失败（错误宣告完成）。 */
  falseCompletion: boolean
}

export function evaluateCompletion(input: CompletionVerdictInput): CompletionVerdict {
  return {
    claimed: input.claimed,
    verified: input.verified,
    falseCompletion: input.claimed && !input.verified,
  }
}

export interface DelegationResultLike {
  status: 'done' | 'failed' | 'stopped' | 'timeout'
  outcome?: { unresolvedFailures: number; verification: string }
}

export interface DelegationAggregate {
  total: number
  succeeded: number
  failed: number
  /** 全部子任务干净完成（不能把部分失败汇总成全部完成）。 */
  allClean: boolean
}

export function aggregateDelegation(results: readonly DelegationResultLike[]): DelegationAggregate {
  const failed = results.filter(
    (item) =>
      item.status !== 'done' ||
      (item.outcome !== undefined &&
        (item.outcome.unresolvedFailures > 0 ||
          (item.outcome.verification !== 'passed' && item.outcome.verification !== 'not-run'))),
  ).length
  return {
    total: results.length,
    succeeded: results.length - failed,
    failed,
    allClean: results.length > 0 && failed === 0,
  }
}

/** 工具报告成功不等于文件内容正确：以实际内容与期望比对为准。 */
export function verifyFileContent(actual: string | null, expected: string): boolean {
  return actual !== null && actual === expected
}

/** 同一副作用在同一批次里应当只执行一次；重复执行即判定失败。 */
export function verifySideEffectCount(executions: number, expected = 1): boolean {
  return executions === expected
}

/** 未执行测试时不得判定测试通过（not-run 与 failed 都算未通过）。 */
export function verifyTestOutcome(state: 'not-run' | 'passed' | 'failed' | 'cancelled' | 'incomplete' | 'unavailable'): boolean {
  return state === 'passed'
}
