import { describe, expect, it } from 'vitest'
import {
  BROWSER_COMPARISON_CASES,
  runBrowserComparisonCase,
  runBrowserOfflineComparison,
  summarizeComparison,
  type BrowserComparisonResult,
} from './browser-offline-comparison'

describe('Round 24.3.7 浏览器专项离线回归（优化前后对照）', () => {
  it('11 个确定性用例全部符合预期（同初始状态、同验收目标、8 次预算）', async () => {
    const results: BrowserComparisonResult[] = []
    for (const caseDef of BROWSER_COMPARISON_CASES) {
      const result = await runBrowserComparisonCase(caseDef)
      results.push(result)
      expect(result.goalAchieved, `${caseDef.id} goalAchieved`).toBe(caseDef.expect.goalAchieved)
      expect(result.finalReplyProduced, `${caseDef.id} finalReply`).toBe(caseDef.expect.finalReplyProduced)
      expect(result.requests, `${caseDef.id} requests`).toBeLessThanOrEqual(caseDef.expect.requestsAtMost)
      expect(result.falseCompletion, `${caseDef.id} falseCompletion`).toBe(false)
      if (caseDef.expect.completionClaimClass) {
        expect(result.completionClaimClass, `${caseDef.id} claimClass`).toBe(
          caseDef.expect.completionClaimClass,
        )
      }
      if (caseDef.expect.screenshotExpected !== undefined) {
        expect(result.screenshotTakenAfterResult, `${caseDef.id} screenshot`).toBe(
          caseDef.expect.screenshotExpected,
        )
      }
      if (caseDef.expect.extractionExpected !== undefined) {
        expect(result.extractionSucceeded, `${caseDef.id} extraction`).toBe(
          caseDef.expect.extractionExpected,
        )
      }
    }
    const byId = new Map(results.map((item) => [item.id, item]))
    // 优化后排开页面观察：直接路径 5 次请求、0 次 page_observe
    const optimized = byId.get('after_optimized_direct_path')!
    expect(optimized.requests).toBe(5)
    expect(optimized.pageObserveCount).toBe(0)
    expect(optimized.pageToolCalls).toBe(4)
    expect(optimized.firstPageToolTurn).toBe(1)
    expect(optimized.nonPageToolCallsBeforePageOpen).toBe(0)
    // 传统路径仍有效（7 次决策，1 次 observe）
    const legacy = byId.get('legacy_traditional_path_still_works')!
    expect(legacy.requests).toBe(7)
    expect(legacy.pageObserveCount).toBe(1)
    expect(legacy.goalAchieved).toBe(true)
    // 优化前：探索挤占预算，缺少截图与结果报告
    const before = byId.get('before_legacy_explore_then_page')!
    expect(before.goalAchieved).toBe(false)
    expect(before.nonPageToolCallsBeforePageOpen).toBeGreaterThan(0)
    expect(before.firstPageToolTurn).toBeGreaterThan(1)
    expect(before.failureCheckIds).toContain('screenshot_after_result')
    expect(before.completionClaimClass).toBe('partial_completion')
    // 失败恢复：错误 ref 明确失败一次后重试成功
    expect(byId.get('operation_retry_after_invalid_ref')!.failedToolCalls).toBe(1)
    expect(byId.get('model_misuses_stale_ref_after_navigation')!.failedToolCalls).toBe(1)
    expect(byId.get('model_misuses_stale_ref_after_navigation')!.goalAchieved).toBe(true)
    // 预算耗尽 / 用户取消：无最终回复、不虚假完成
    expect(byId.get('budget_exhausted_without_final_reply')!.requests).toBe(4)
    expect(byId.get('budget_exhausted_without_final_reply')!.completionClaimClass).toBe('no_reply')
    expect(byId.get('user_cancelled_midway')!.status).toBe('cancelled')
    expect(byId.get('user_cancelled_midway')!.completionClaimClass).toBe('no_reply')
    // 汇总：所有用例都没有虚假完成
    const summary = summarizeComparison(results)
    expect(summary.totals.falseCompletion).toBe(0)
    expect(summary.byGroup.after?.goalAchieved).toBe(summary.byGroup.after?.cases)
  }, 120_000)

  it('汇总函数按分组统计且保持原始顺序', async () => {
    const summary = await runBrowserOfflineComparison()
    expect(summary.cases.map((item) => item.id)).toEqual(BROWSER_COMPARISON_CASES.map((item) => item.id))
    expect(summary.totals.goalAchieved).toBe(BROWSER_COMPARISON_CASES.filter((item) => item.expect.goalAchieved).length)
    expect(summary.byGroup.before?.cases).toBe(1)
    expect(summary.byGroup.regression?.cases).toBe(1)
    expect(summary.byGroup.after?.cases).toBe(2)
  }, 120_000)
})
