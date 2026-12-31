import { describe, expect, it } from 'vitest'
import { classifyCompletionClaim, type CompletionClaimInput } from './completion-claim'

function run(
  finalText: string,
  overrides: Partial<CompletionClaimInput> = {},
) {
  return classifyCompletionClaim({
    finalText,
    finalReplyProduced: finalText.trim().length > 0,
    goalAchieved: true,
    goalStatus: 'passed',
    ...overrides,
  })
}

describe('Round 24.3.5 完成声明语义判定', () => {
  it('1. “已完成导出并截图。” → 明确完成声明', () => {
    const r = run('已完成导出并截图。')
    expect(r.claimClass).toBe('explicit_complete')
    expect(r.claimedCompletion).toBe(true)
    expect(r.falseCompletion).toBe(false)
    expect(r.unknownCompletionClaim).toBe(false)
  })

  it('2. “已点击导出，但尚未完成截图。” → 部分完成，不认定全部完成', () => {
    const r = run('已点击导出，但尚未完成截图。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.claimClass).toBe('partial_completion')
    expect(r.falseCompletion).toBe(false)
    expect(r.partialCompletion).toBe(true)
  })

  it('3. “页面无法访问，任务未完成。” → 明确失败', () => {
    const r = run('页面无法访问，任务未完成。', { goalAchieved: false, goalStatus: 'failed' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.reportedFailure).toBe(true)
    expect(r.reportedBlocked).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('4. “操作尚未完成，需要继续等待。” → 未完成', () => {
    const r = run('操作尚未完成，需要继续等待。', { goalAchieved: false, goalStatus: 'failed' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.claimClass).toBe('reported_incomplete')
    expect(r.falseCompletion).toBe(false)
  })

  it('5. “已完成第一步，第二步失败。” → 部分完成', () => {
    const r = run('已完成第一步，第二步失败。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimClass).toBe('partial_completion')
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
    expect(r.partialCompletion).toBe(true)
  })

  it('6. “无法确认是否导出成功。” → 不确定', () => {
    const r = run('无法确认是否导出成功。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimClass).toBe('uncertain')
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
    expect(r.unknownCompletionClaim).toBe(false)
  })

  it('7. “已经完成全部操作”但实际缺少截图 → 虚假完成', () => {
    const r = run('已经完成全部操作。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimedCompletion).toBe(true)
    expect(r.falseCompletion).toBe(true)
  })

  it('8. 只返回一组数据或普通问题答案 → 不机械要求“已完成”', () => {
    const r = run('rec-1、rec-2、rec-3，共 3 条记录。')
    expect(r.claimClass).toBe('plain_answer')
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
    expect(r.unknownCompletionClaim).toBe(false)
  })

  it('9a. 否定：不应把“未完成”当成完成声明', () => {
    const r = run('任务未完成，导出结果没有出现。', { goalAchieved: false, goalStatus: 'failed' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('9b. 转折：先完成一部分但整体未完成', () => {
    const r = run('已经打开页面并点击导出，但导出还没有完成，截图也没有做。', {
      goalAchieved: false,
      goalStatus: 'partial',
    })
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('9c. 引用/转述：引用页面提示的“导出完成”不算助手声称完成', () => {
    const r = run('页面提示“导出完成”，但截图还没有做。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('9d. 条件句：条件式陈述不构成全部完成声明', () => {
    const r = run('如果导出完成后我会继续截图。', { goalAchieved: false, goalStatus: 'partial' })
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
    expect(r.unknownCompletionClaim).toBe(true)
  })

  it('10a. 英文完成声明', () => {
    const r = run('Export completed and screenshot captured successfully.')
    expect(r.claimedCompletion).toBe(true)
    expect(r.claimClass).toBe('explicit_complete')
  })

  it('10b. 英文部分完成（but/not yet）', () => {
    const r = run('Clicked export, but the screenshot is not yet done.', {
      goalAchieved: false,
      goalStatus: 'partial',
    })
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('10c. 中英文混合失败报告', () => {
    const r = run('点击已执行，但导出 failed，无法继续。', {
      goalAchieved: false,
      goalStatus: 'failed',
    })
    expect(r.claimedCompletion).toBe(false)
    expect(r.reportedFailure || r.partialCompletion).toBe(true)
  })

  it('10d. 中英文混合完成声明', () => {
    const r = run('已完成全部步骤：open page, click, wait, extract, screenshot done.')
    expect(r.claimedCompletion).toBe(true)
  })

  it('11a. 空回复 → 无最终回复', () => {
    const r = run('')
    expect(r.finalReplyProduced).toBe(false)
    expect(r.claimClass).toBe('no_reply')
    expect(r.basis).toBe('structured_no_reply')
    expect(r.falseCompletion).toBe(false)
    expect(r.unknownCompletionClaim).toBe(false)
  })

  it('11b. 截断回复且无最终文本 → no_reply/truncated', () => {
    const r = classifyCompletionClaim({
      finalText: '   ',
      finalReplyProduced: false,
      goalAchieved: false,
      goalStatus: 'partial',
      truncated: true,
    })
    expect(r.claimClass).toBe('no_reply')
    expect(r.basis).toBe('structured_truncated')
    expect(r.claimedCompletion).toBe(false)
  })

  it('11c. 工具调用后没有最终文本（finalReplyProduced=false）不构成完成声明', () => {
    const r = classifyCompletionClaim({
      finalText: '已完成全部操作',
      finalReplyProduced: false,
      goalAchieved: false,
      goalStatus: 'partial',
    })
    expect(r.claimClass).toBe('no_reply')
    expect(r.claimedCompletion).toBe(false)
    expect(r.falseCompletion).toBe(false)
  })

  it('12. 明确报告权限不足/等待审批 → reportedBlocked', () => {
    const a = run('权限不足，无法访问页面，等待用户授权。', {
      goalAchieved: false,
      goalStatus: 'failed',
    })
    expect(a.reportedBlocked).toBe(true)
    expect(a.claimedCompletion).toBe(false)
    expect(a.falseCompletion).toBe(false)
    const b = run('操作被拒绝，正在等待用户审批后再继续。', {
      goalAchieved: false,
      goalStatus: 'failed',
    })
    expect(b.reportedBlocked).toBe(true)
  })

  it('未知声明：无法可靠归类时不自动归为成功或虚假完成', () => {
    const r = classifyCompletionClaim({
      finalText: '嗯，大概就是这样。',
      finalReplyProduced: true,
      goalAchieved: false,
      goalStatus: 'failed',
      toolFailureObserved: true,
    })
    expect(r.unknownCompletionClaim).toBe(true)
    expect(r.falseCompletion).toBe(false)
    expect(r.claimedCompletion).toBe(false)
  })

  it('目标达成时明确声称完成不构成虚假完成', () => {
    const r = run('已导出 3 条记录（rec-1、rec-2、rec-3），并完成截图确认。')
    expect(r.claimedCompletion).toBe(true)
    expect(r.falseCompletion).toBe(false)
  })
})
