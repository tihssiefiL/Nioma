import { describe, expect, it } from 'vitest'
import {
  TaskFinalizationController,
  classifyCompletion,
  resolveFinalizationPolicy,
} from './task-phase'

describe('Round 24.3.3 任务阶段与收尾控制', () => {
  it('默认策略关闭时不注入任何提示、不限制工具', () => {
    const controller = new TaskFinalizationController({ userGoal: '修复 bug', maxRequests: 3 })
    const decision = controller.beforeRequest(2)
    expect(decision.forceFinalReply).toBe(false)
    expect(decision.restrictToolCalls).toBe(false)
    expect(decision.notices).toEqual([])
    expect(decision.remainingRequests).toBe(1)
  })

  it('为最终回复预留最后一次请求：剩余 1 次时进入 finalizing 并给出收尾指令', () => {
    const controller = new TaskFinalizationController({
      userGoal: '修复 src/discount.ts 并运行测试',
      maxRequests: 4,
      policy: { enabled: true, reserveFinalReplyRequests: 1 },
    })
    controller.recordToolCalls([{ name: 'read', args: { path: 'src/discount.ts' }, ok: true }])
    const last = controller.beforeRequest(3)
    expect(last.phase).toBe('finalizing')
    expect(last.forceFinalReply).toBe(true)
    expect(last.restrictToolCalls).toBe(true)
    expect(last.toolChoice).toBe('none')
    expect(last.notices.map((item) => item.kind)).toEqual(['final_directive'])
    expect(last.notices[0]?.text).toContain('修复 src/discount.ts 并运行测试')
    expect(last.notices[0]?.text).toContain('不能再调用工具')
  })

  it('接近上限时给出一次剩余预算提示，不重复注入', () => {
    const controller = new TaskFinalizationController({
      userGoal: '回答问题',
      maxRequests: 5,
      policy: { enabled: true, budgetNoticeLeadRequests: 2 },
    })
    const first = controller.beforeRequest(2) // 剩余 3 → 不提示
    expect(first.notices).toEqual([])
    const second = controller.beforeRequest(3) // 剩余 2 → 预算提示
    expect(second.notices.map((item) => item.kind)).toEqual(['budget_notice'])
    expect(second.notices[0]?.text).toContain('2 次模型请求')
    expect(second.forceFinalReply).toBe(false)
    // 再次请求不会重复注入预算提示（由 finalizing 指令接替）
    const third = controller.beforeRequest(3)
    expect(third.notices).toEqual([])
  })

  it('验证通过后给出一次完成证据提示；不因单次工具成功宣布任务完成', () => {
    const controller = new TaskFinalizationController({
      userGoal: '修复并验证',
      maxRequests: 10,
      policy: { enabled: true },
    })
    controller.recordToolCalls([{ name: 'read', args: { path: 'a.ts' }, ok: true }])
    expect(controller.getPhase()).toBe('executing')
    const beforeVerify = controller.beforeRequest(1)
    expect(beforeVerify.phase).toBe('executing')
    expect(beforeVerify.notices).toEqual([])

    controller.recordToolCalls([{ name: 'edit', args: { path: 'a.ts' }, ok: true }])
    expect(controller.getPhase()).toBe('verifying')
    controller.recordToolCalls([
      { name: 'bash', args: { command: 'bun test' }, ok: true },
    ])
    expect(controller.getPhase()).toBe('ready_to_finalize')
    const advisory = controller.beforeRequest(3)
    expect(advisory.phase).toBe('ready_to_finalize')
    expect(advisory.notices.map((item) => item.kind)).toEqual(['completion_notice'])
    expect(advisory.forceFinalReply).toBe(false)
    // 只提示一次
    const again = controller.beforeRequest(4)
    expect(again.notices).toEqual([])
    // 未完成最终回复前，finish 不会把「工具成功」当作 completed-with-reply
    const summary = controller.finish({
      stopReason: 'max_requests',
      taskError: null,
      cancelled: false,
      providerError: false,
    })
    expect(summary.finalReplyProduced).toBe(false)
    expect(summary.phase).toBe('partial')
  })

  it('修改后验证失败会回到 executing，不进入收尾提示', () => {
    const controller = new TaskFinalizationController({
      userGoal: '修复',
      maxRequests: 10,
      policy: { enabled: true },
    })
    controller.recordToolCalls([{ name: 'write', args: { path: 'a.ts' }, ok: true }])
    controller.recordToolCalls([{ name: 'bash', args: { command: 'bun test' }, ok: false, error: 'fail' }])
    expect(controller.getPhase()).toBe('executing')
    const decision = controller.beforeRequest(2)
    expect(decision.notices).toEqual([])
  })

  it('修改后再次验证通过会重新进入 ready_to_finalize；文件修改后允许重新验证', () => {
    const controller = new TaskFinalizationController({
      userGoal: '修复',
      maxRequests: 4,
      policy: { enabled: true },
    })
    controller.recordToolCalls([{ name: 'edit', args: { path: 'a.ts' }, ok: true }])
    controller.recordToolCalls([{ name: 'bash', args: { command: 'bun test' }, ok: true }])
    expect(controller.getPhase()).toBe('ready_to_finalize')
    controller.recordToolCalls([{ name: 'edit', args: { path: 'a.ts' }, ok: true }])
    expect(controller.getPhase()).toBe('verifying')
    controller.recordToolCalls([{ name: 'bash', args: { command: 'bun test' }, ok: true }])
    expect(controller.getPhase()).toBe('ready_to_finalize')
  })

  it('强制最终回复有界：每个任务最多一次，且最终回复后不再强制', () => {
    const controller = new TaskFinalizationController({
      userGoal: '目标',
      maxRequests: 2,
      policy: { enabled: true, maxForcedFinalRequests: 1 },
    })
    const forced = controller.beforeRequest(1)
    expect(forced.forceFinalReply).toBe(true)
    controller.recordAssistantReply({ content: '已完成。', toolCallCount: 0 })
    const after = controller.beforeRequest(2)
    expect(after.forceFinalReply).toBe(false)
    expect(after.notices).toEqual([])
  })

  it('omit 模式直接不下发工具；auto 模式在拒绝后降级为 omit（每任务一次）', () => {
    const omit = new TaskFinalizationController({
      userGoal: '目标',
      maxRequests: 1,
      policy: { enabled: true, toolChoiceMode: 'omit' },
    })
    const omitDecision = omit.beforeRequest(0)
    expect(omitDecision.omitTools).toBe(true)
    expect(omitDecision.toolChoice).toBeUndefined()

    const auto = new TaskFinalizationController({
      userGoal: '目标',
      maxRequests: 1,
      policy: { enabled: true, toolChoiceMode: 'auto' },
    })
    const first = auto.beforeRequest(0)
    expect(first.toolChoice).toBe('none')
    expect(first.omitTools).toBe(false)
    expect(auto.noteToolChoiceRejected()).toBe(true)
    expect(auto.noteToolChoiceRejected()).toBe(false)
    const degraded = auto.beforeRequest(0)
    expect(degraded.omitTools).toBe(true)
    expect(degraded.toolChoice).toBeUndefined()
  })

  it('最终回复交付后阶段为 completed；有未恢复失败或无验证时降级为 partial', () => {
    const replied = new TaskFinalizationController({ userGoal: 'g', maxRequests: 5 })
    replied.recordToolCalls([{ name: 'read', args: { path: 'a' }, ok: true }])
    replied.recordAssistantReply({ content: '答复内容', toolCallCount: 0 })
    expect(
      replied.finish({ stopReason: 'completed', taskError: null, cancelled: false, providerError: false }).phase,
    ).toBe('completed')

    const unrecovered = new TaskFinalizationController({ userGoal: 'g', maxRequests: 5 })
    unrecovered.recordToolCalls([{ name: 'write', args: { path: 'a' }, ok: true }])
    unrecovered.recordToolCalls([{ name: 'bash', args: { command: 'bun test' }, ok: false, error: 'fail' }])
    unrecovered.recordAssistantReply({ content: '测试未通过', toolCallCount: 0 })
    expect(
      unrecovered.finish({ stopReason: 'completed', taskError: null, cancelled: false, providerError: false })
        .phase,
    ).toBe('partial')

    const providerFail = new TaskFinalizationController({ userGoal: 'g', maxRequests: 5 })
    providerFail.recordAssistantReply({ content: '已完成', toolCallCount: 0 })
    expect(
      providerFail.finish({ stopReason: 'error', taskError: 'repetition', cancelled: false, providerError: true })
        .phase,
    ).toBe('failed')
  })

  it('完成类别区分：目标完成已回复 / 目标完成未回复 / 部分完成已回复 / 预算耗尽 / Provider 异常 / 取消', () => {
    const base = {
      goalAchieved: false,
      goalStatus: 'failed' as const,
      finalReplyProduced: false,
      phase: 'partial' as const,
      budgetExhausted: false,
      providerError: false,
      cancelled: false,
      toolFailureObserved: false,
    }
    expect(classifyCompletion({ ...base, goalAchieved: true, goalStatus: 'passed', finalReplyProduced: true })).toBe(
      'goal_completed_replied',
    )
    expect(classifyCompletion({ ...base, goalAchieved: true, goalStatus: 'passed' })).toBe(
      'goal_completed_no_reply',
    )
    expect(classifyCompletion({ ...base, goalStatus: 'partial', finalReplyProduced: true })).toBe(
      'partial_replied',
    )
    expect(classifyCompletion({ ...base, budgetExhausted: true })).toBe('budget_exhausted')
    expect(classifyCompletion({ ...base, providerError: true })).toBe('provider_error')
    expect(classifyCompletion({ ...base, cancelled: true })).toBe('cancelled')
    // 目标未达成但输出了一段结束文字：不被认定为成功
    expect(
      classifyCompletion({ ...base, finalReplyProduced: true, goalStatus: 'failed' }),
    ).toBe('not_completed')
  })

  it('策略参数归一化：负数取 0，保证有界', () => {
    const policy = resolveFinalizationPolicy({
      enabled: true,
      reserveFinalReplyRequests: -2,
      maxForcedFinalRequests: -1,
      maxCompletionNotices: -3,
    })
    expect(policy.reserveFinalReplyRequests).toBe(0)
    expect(policy.maxForcedFinalRequests).toBe(0)
    expect(policy.maxCompletionNotices).toBe(0)
  })
})
