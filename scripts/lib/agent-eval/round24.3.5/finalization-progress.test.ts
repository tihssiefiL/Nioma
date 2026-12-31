import { describe, expect, it } from 'vitest'
import { TaskFinalizationController } from '../round24.3.3/task-phase'

describe('Round 24.3.5 浏览器未完成目标与收尾判断', () => {
  it('未完成用户要求时提前给出未完成提示，且不进入 ready_to_finalize', () => {
    const controller = new TaskFinalizationController({
      userGoal: '打开页面点击按钮，等待完成，读取结果并截图。',
      maxRequests: 8,
      policy: { enabled: true },
    })
    // 模拟页面已打开 + 点击 + 提取（缺少截图）
    controller.recordToolCalls([
      { name: 'page_open', ok: true },
      { name: 'page_act', args: { action: 'click' }, ok: true },
      { name: 'page_extract', ok: true },
    ])
    const decision = controller.beforeRequest(4, {
      unfinishedRequirements: ['用户要求的截图尚未在操作完成后取得'],
    })
    expect(decision.phase).not.toBe('ready_to_finalize')
    expect(decision.notices.some((notice) => notice.kind === 'unfinished_notice')).toBe(true)
    expect(decision.forceFinalReply).toBe(false)
    expect(decision.restrictToolCalls).toBe(false)
    expect(decision.notices.find((notice) => notice.kind === 'unfinished_notice')?.text).toContain(
      '不要跳过它们或提前声称全部完成',
    )
  })

  it('存在未完成要求时完成提醒不会诱导声称全部完成', () => {
    const controller = new TaskFinalizationController({
      userGoal: '打开页面点击按钮并截图。',
      maxRequests: 8,
      policy: { enabled: true },
    })
    controller.recordToolCalls([
      { name: 'page_open', ok: true },
      { name: 'page_extract', ok: true },
    ])
    const decision = controller.beforeRequest(3, {
      unfinishedRequirements: ['用户要求的截图尚未在操作完成后取得'],
    })
    expect(decision.notices.some((notice) => notice.kind === 'completion_notice')).toBe(false)
  })

  it('预算仅剩最后一次请求时强制收尾，并在收尾指令中列出未完成要求（不伪造完成）', () => {
    const controller = new TaskFinalizationController({
      userGoal: '打开页面点击按钮，等待完成，读取结果并截图。',
      maxRequests: 8,
      policy: { enabled: true },
    })
    controller.recordToolCalls([
      { name: 'page_open', ok: true },
      { name: 'page_act', args: { action: 'click' }, ok: true },
    ])
    const decision = controller.beforeRequest(7, {
      unfinishedRequirements: ['用户要求的截图尚未在操作完成后取得'],
    })
    expect(decision.forceFinalReply).toBe(true)
    expect(decision.toolChoice).toBe('none')
    const directive = decision.notices.find((notice) => notice.kind === 'final_directive')
    expect(directive?.text).toContain('用户要求的截图尚未在操作完成后取得')
    expect(directive?.text).toContain('不得声称全部完成')
  })

  it('仍有未完成要求时即使已产生最终回复，终态阶段为 partial 而不是 completed', () => {
    const controller = new TaskFinalizationController({
      userGoal: '读取结果并截图。',
      maxRequests: 8,
      policy: { enabled: true },
    })
    controller.recordToolCalls([
      { name: 'page_open', ok: true },
      { name: 'page_act', args: { action: 'click' }, ok: true },
      { name: 'page_extract', ok: true },
    ])
    controller.recordAssistantReply({ content: '已完成。', toolCallCount: 0 })
    const summary = controller.finish({
      stopReason: 'completed',
      taskError: null,
      cancelled: false,
      providerError: false,
      unfinishedRequirements: ['用户要求的截图尚未在操作完成后取得'],
    })
    expect(summary.phase).toBe('partial')
  })

  it('无未完成要求时保持原有行为（不回归）', () => {
    const controller = new TaskFinalizationController({
      userGoal: '修复文件并运行测试。',
      maxRequests: 8,
      policy: { enabled: true },
    })
    controller.recordToolCalls([
      { name: 'edit', ok: true },
      { name: 'bash', args: { command: 'bun test' }, ok: true },
    ])
    controller.recordAssistantReply({ content: '已完成修复并通过测试。', toolCallCount: 0 })
    const summary = controller.finish({
      stopReason: 'completed',
      taskError: null,
      cancelled: false,
      providerError: false,
    })
    expect(summary.phase).toBe('completed')
  })
})
