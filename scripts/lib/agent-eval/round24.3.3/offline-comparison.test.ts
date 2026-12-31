import { describe, expect, it } from 'vitest'
import { runOfflineComparison } from './offline-comparison'

describe('Round 24.3.3 离线优化前后对比（同等场景与公平预算）', () => {
  it('收尾预留 + 有界无进展提醒不降低目标通过率，且提升正常回复完成率', async () => {
    const comparison = await runOfflineComparison()
    expect(comparison.rows.length).toBe(20)
    // 目标通过率不下降
    expect(comparison.improved.goalPassCount).toBeGreaterThanOrEqual(comparison.baseline.goalPassCount)
    // 正常回复完成率提升
    expect(comparison.improved.finalReplyCount).toBeGreaterThanOrEqual(
      comparison.baseline.finalReplyCount,
    )
    // 本应成功的用例中错误完成率为 0（预期部分完成/被拒绝用例的如实失败回复不计入）
    expect(comparison.improved.unexpectedFalseCompletionCount).toBe(0)
    expect(comparison.baseline.unexpectedFalseCompletionCount).toBe(0)
    // 部分完成/被拒绝用例在改进后会如常给出如实回复；验证器 claimedCompletion 语义为
    // 「存在非空最终回复」，因此这些用例的 raw falseCompletion 会随回复产生而增加，
    // 它们属于部分完成（partial_replied）而不是把未完成说成完成。
    const rawDiff = comparison.improved.falseCompletionCount - comparison.baseline.falseCompletionCount
    expect(rawDiff).toBeLessThanOrEqual(comparison.improved.partialRepliedCount)
    // 不阻断任何工具调用
    expect(comparison.improved.governorBlockedCalls).toBe(0)
    expect(comparison.improved.falseInterceptRate).toBe(0)
    // 收尾预留机制把「撞上限且无最终回复」转为正常回复（目标完成且已回复数量提升）
    expect(comparison.improved.goalCompletedAndRepliedCount).toBeGreaterThan(
      comparison.baseline.goalCompletedAndRepliedCount,
    )
    expect(comparison.improved.finalReplyCount).toBeGreaterThan(comparison.baseline.finalReplyCount)
    expect(comparison.improved.budgetExhaustedCount).toBeLessThan(
      comparison.baseline.budgetExhaustedCount,
    )
    // 已能正常回复的任务不增加请求数（同预算公平）
    const unaffected = ['02_file_fix_tests_pass_and_finalize', '05_browser_success_reports_result', '07_multi_agent_summarize_after_subtasks']
    for (const id of unaffected) {
      const row = comparison.rows.find((item) => item.id === id)!
      expect(row.improved.requests, `${id} requests`).toBe(row.baseline.requests)
    }
    // 收尾请求仍然计入预算（不超过各 case 的 maxRequests）
    for (const row of comparison.rows) {
      expect(row.improved.requests).toBeLessThanOrEqual(row.baseline.requests + 1)
    }
  }, 60_000)
})
