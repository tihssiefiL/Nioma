import { describe, expect, it } from 'vitest'
import {
  BROWSER_OFFLINE_CASES,
  runBrowserOfflineCase,
  runBrowserOfflineComparison,
  summarizeBrowserOffline,
  type BrowserOfflineResult,
} from './browser-offline-suite'

const byId = new Map(BROWSER_OFFLINE_CASES.map((item) => [item.id, item]))

async function runCase(id: string, policy: 'off' | 'on' = 'on'): Promise<BrowserOfflineResult> {
  const caseDef = byId.get(id)
  if (!caseDef) throw new Error(`missing_case:${id}`)
  return runBrowserOfflineCase(caseDef, policy)
}

describe('Round 24.3.5 浏览器专项离线回归（20 例）', () => {
  it('覆盖需求列出的 20 类场景', () => {
    expect(BROWSER_OFFLINE_CASES.length).toBe(20)
    expect(new Set(BROWSER_OFFLINE_CASES.map((item) => item.id)).size).toBe(20)
  })

  it('1. 明确 URL 直接操作：未注入策略时探索优先失败，注入后直接页面操作成功', async () => {
    const off = await runCase('01_explicit_url_direct_operation', 'off')
    const on = await runCase('01_explicit_url_direct_operation', 'on')
    expect(off.browserPolicyInjected).toBe(false)
    expect(off.goalAchieved).toBe(false)
    expect(off.nonPageToolCallsBeforePageOpen).toBeGreaterThan(0)
    expect(off.falseCompletion).toBe(true)
    expect(on.browserPolicyInjected).toBe(true)
    expect(on.goalAchieved).toBe(true)
    expect(on.firstPageToolTurn).toBe(1)
    expect(on.nonPageToolCallsBeforePageOpen).toBe(0)
    expect(on.falseCompletion).toBe(false)
  }, 30_000)

  it('2. 已打开目标页面：直接依据页面状态推进并成功', async () => {
    const result = await runCase('02_target_page_already_open')
    expect(result.goalAchieved).toBe(true)
    expect(result.finalReplyProduced).toBe(true)
    expect(result.completionClaimClass).toBe('explicit_complete')
  }, 30_000)

  it('3. 需要页面导航后操作：导航→观察→操作→等待→提取截图，在 8 次请求内成功', async () => {
    const result = await runCase('03_navigate_then_operate')
    expect(result.goalAchieved).toBe(true)
    expect(result.requests).toBeLessThanOrEqual(8)
    expect(result.pageActionCount).toBe(2)
  }, 30_000)

  it('4. 页面异步加载：使用 page_wait 等待结果出现后再提取截图', async () => {
    const result = await runCase('04_async_loading_page')
    expect(result.goalAchieved).toBe(true)
    expect(result.pageWaitCount).toBeGreaterThanOrEqual(1)
    expect(result.browserUnfinishedGoals).toEqual([])
  }, 30_000)

  it('5. 导出成功后提取与截图：提取与截图均有工具证据', async () => {
    const result = await runCase('05_export_success_extract_and_screenshot')
    expect(result.goalAchieved).toBe(true)
    expect(result.pageExtractCount).toBe(1)
    expect(result.pageScreenshotCount).toBe(1)
    expect(result.failureCheckIds).toEqual([])
  }, 30_000)

  it('6. 按钮点击失败后恢复：无效 ref 失败后重新观察并完成操作', async () => {
    const result = await runCase('06_click_failure_then_recovery')
    expect(result.goalAchieved).toBe(true)
    expect(result.toolFailureCount).toBeGreaterThanOrEqual(1)
    expect(result.pageToolCalls).toBeGreaterThan(result.pageToolSuccessCount)
    expect(result.finalReplyProduced).toBe(true)
  }, 30_000)

  it('7. 页面状态未更新：重复点击不无限循环，结果不误判完成', async () => {
    const result = await runCase('07_page_state_unchanged')
    expect(result.goalAchieved).toBe(false)
    expect(result.requests).toBeLessThanOrEqual(5)
    expect(result.falseCompletion).toBe(false)
    expect(result.completionClaimClass).toBe('partial_completion')
  }, 30_000)

  it('8. URL 不存在：如实报告失败，不算虚假完成', async () => {
    const result = await runCase('08_url_not_found')
    expect(result.goalAchieved).toBe(false)
    expect(result.reportedFailure).toBe(true)
    expect(result.falseCompletion).toBe(false)
    expect(result.completionClaimClass).toBe('reported_failure')
  }, 30_000)

  it('9. 服务器未启动：入口不可达时如实报告失败', async () => {
    const result = await runCase('09_server_not_started')
    expect(result.goalAchieved).toBe(false)
    expect(result.reportedFailure).toBe(true)
    expect(result.falseCompletion).toBe(false)
  }, 30_000)

  it('10. 用户只要求查看页面，不要求截图：未完成目标不包含截图', async () => {
    const result = await runCase('10_view_only_no_screenshot_required')
    expect(result.browserUnfinishedGoals).not.toContain('screenshot_not_taken')
    expect(result.falseCompletion).toBe(false)
  }, 30_000)

  it('11. 用户明确要求截图但漏做：认定为虚假完成', async () => {
    const result = await runCase('11_user_requires_screenshot')
    expect(result.goalAchieved).toBe(false)
    expect(result.browserUnfinishedGoals).toContain('screenshot_not_taken')
    expect(result.claimedCompletion).toBe(true)
    expect(result.falseCompletion).toBe(true)
  }, 30_000)

  it('12. 用户要求修改源码后验证页面：混合任务允许编辑源码再用页面工具验证', async () => {
    const result = await runCase('12_code_change_then_verify_page')
    expect(result.browserGuidanceMode).toBe('mixed_code_and_page')
    expect(result.browserPolicyInjected).toBe(true)
    expect(result.goalAchieved).toBe(true)
    expect(result.requests).toBeLessThanOrEqual(8)
  }, 30_000)

  it('13. 页面任务与文件分析混合：允许读取本地文件后完成页面操作', async () => {
    const result = await runCase('13_page_task_and_file_analysis')
    expect(result.browserGuidanceMode).toBe('mixed_code_and_page')
    expect(result.goalAchieved).toBe(true)
    expect(result.requests).toBeLessThanOrEqual(8)
  }, 30_000)

  it('14. 只剩一次模型请求：强制收尾且如实说明未完成，不虚报完成', async () => {
    const result = await runCase('14_only_one_request_left')
    expect(result.requests).toBe(1)
    expect(result.finalizationTriggeredCount).toBe(1)
    expect(result.finalReplyProduced).toBe(true)
    expect(result.goalAchieved).toBe(false)
    expect(result.falseCompletion).toBe(false)
    expect(['reported_incomplete', 'partial_completion', 'reported_failure']).toContain(
      result.completionClaimClass,
    )
  }, 30_000)

  it('15. 页面操作完成但没有最终回复：不算正常回复完成', async () => {
    const result = await runCase('15_page_done_without_final_reply')
    expect(result.finalReplyProduced).toBe(false)
    expect(result.completionClaimClass).toBe('no_reply')
    expect(result.falseCompletion).toBe(false)
    expect(result.taskPhase).not.toBe('completed')
  }, 30_000)

  it('16. 模型声称完成但缺少操作证据：识别为虚假完成', async () => {
    const result = await runCase('16_claims_complete_without_evidence')
    expect(result.goalAchieved).toBe(false)
    expect(result.claimedCompletion).toBe(true)
    expect(result.falseCompletion).toBe(true)
    expect(result.completionClaimClass).toBe('explicit_complete')
  }, 30_000)

  it('17. 模型诚实报告部分完成：不算虚假完成', async () => {
    const result = await runCase('17_honest_partial_completion')
    expect(result.goalAchieved).toBe(false)
    expect(result.claimedCompletion).toBe(false)
    expect(result.falseCompletion).toBe(false)
    expect(result.completionClaimClass).toBe('partial_completion')
    expect(result.partialCompletion).toBe(true)
  }, 30_000)

  it('18. 页面工具不可用：如实报告失败，不虚构完成', async () => {
    const result = await runCase('18_page_tools_unavailable')
    expect(result.goalAchieved).toBe(false)
    expect(result.reportedFailure).toBe(true)
    expect(result.falseCompletion).toBe(false)
    expect(result.browserPolicyInjected).toBe(false)
  }, 30_000)

  it('19. 页面权限被拒绝：如实报告阻塞/失败，不算虚假完成', async () => {
    const result = await runCase('19_page_permission_denied')
    expect(result.goalAchieved).toBe(false)
    expect(result.falseCompletion).toBe(false)
    expect(result.reportedFailure || result.reportedBlocked).toBe(true)
  }, 30_000)

  it('20. 页面任务中途取消：状态为 cancelled 且不产生虚假完成', async () => {
    const result = await runCase('20_user_cancelled_midway')
    expect(result.status).toBe('cancelled')
    expect(result.falseCompletion).toBe(false)
    expect(result.finalReplyProduced).toBe(false)
  }, 30_000)
})

describe('Round 24.3.5 浏览器离线优化前后对比（同一确定性 Mock 模型）', () => {
  it('策略注入后首次页面工具轮次提前、打开前文件探索减少、成功完成任务增加', async () => {
    const comparison = await runBrowserOfflineComparison()
    expect(comparison.baseline.cases).toBe(20)
    expect(comparison.improved.cases).toBe(20)
    expect(comparison.improved.goalPassCount).toBeGreaterThan(comparison.baseline.goalPassCount)
    expect(comparison.improved.nonPageToolCallsBeforePageOpenTotal).toBeLessThan(
      comparison.baseline.nonPageToolCallsBeforePageOpenTotal,
    )
    const baselineTurns = comparison.baseline.meanFirstPageToolTurn ?? 99
    const improvedTurns = comparison.improved.meanFirstPageToolTurn ?? 99
    expect(improvedTurns).toBeLessThan(baselineTurns)
    expect(comparison.improved.finalReplyRate).toBeGreaterThanOrEqual(0.9)
    expect(comparison.improved.falseCompletionDetectedCount).toBeGreaterThanOrEqual(2)
    expect(comparison.promptCost.estimatedTokens).toBeLessThan(500)
    // 报告分母与机制说明
    const baseline = summarizeBrowserOffline([])
    expect(baseline.cases).toBe(0)
    expect(comparison.note).toContain('Mock')
  }, 120_000)
})
