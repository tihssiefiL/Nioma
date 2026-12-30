import { describe, expect, it } from 'vitest'
import {
  TURN_BUDGET_ENV,
  TurnBudgetTracker,
  parseTurnBudgetLimits,
} from './turn-budget'

describe('Round 23 执行预算感知', () => {
  it('未配置预算时完全不注入提醒，也不改变默认行为', () => {
    expect(parseTurnBudgetLimits({})).toBeUndefined()
    expect(parseTurnBudgetLimits({ [TURN_BUDGET_ENV.maxRequests]: '0' })).toBeUndefined()
    expect(parseTurnBudgetLimits({ [TURN_BUDGET_ENV.maxRequests]: 'abc' })).toBeUndefined()
    const tracker = new TurnBudgetTracker()
    expect(tracker.snapshot().phase).toBe('disabled')
    expect(tracker.formatReminder()).toBeUndefined()
  })

  it('解析环境变量：只接受正整数上限，非法值忽略', () => {
    const limits = parseTurnBudgetLimits({
      [TURN_BUDGET_ENV.maxRequests]: '5',
      [TURN_BUDGET_ENV.maxInputTokens]: '64000',
      [TURN_BUDGET_ENV.maxOutputTokens]: '8000',
      [TURN_BUDGET_ENV.reserveVerificationRequests]: '1',
      [TURN_BUDGET_ENV.reserveFinalAnswerRequests]: '1',
    })
    expect(limits).toEqual({
      maxRequests: 5,
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000,
      reserveVerificationRequests: 1,
      reserveFinalAnswerRequests: 1,
    })
  })

  it('低预算收尾：剩余 2 次请求进入 conserve，剩余 1 次只允许最终答复', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 5 })
    for (let i = 0; i < 3; i += 1) {
      tracker.onRequestStarted()
      tracker.onUsage({ input: 1000, output: 100 })
    }
    const conserve = tracker.snapshot()
    expect(conserve.remainingRequests).toBe(2)
    expect(conserve.phase).toBe('conserve')
    const conserveText = tracker.formatReminder() ?? ''
    expect(conserveText).toContain('停止非关键探索')
    expect(conserveText).toContain('保留最后一次请求给出最终答复')
    expect(conserveText).toContain('剩余模型请求 2 次')

    tracker.onRequestStarted()
    const finalOnly = tracker.snapshot()
    expect(finalOnly.remainingRequests).toBe(1)
    expect(finalOnly.phase).toBe('final-answer-only')
    const finalText = tracker.formatReminder() ?? ''
    // 最后一次请求优先产出准确最终答复：不调用工具，未完成的工作如实说明。
    expect(finalText).toContain('不要再调用任何工具')
    expect(finalText).toContain('不得声称已完成或已验证通过')
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(true)

    // 已修改文件时，最后一次请求只允许给出最终答复。
    tracker.onToolExecuted('write', { path: 'src/discount.ts' }, false)
    const withChange = tracker.formatReminder() ?? ''
    expect(withChange).toContain('不要再调用任何工具')
    expect(withChange).toContain('验证未执行')
    expect(withChange).toContain('交付物清单由宿主按真实文件改动生成')
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(true)

    tracker.onRequestStarted()
    const exhausted = tracker.snapshot()
    expect(exhausted.remainingRequests).toBe(0)
    expect(exhausted.phase).toBe('exhausted')
    // 预算感知不会自动提高上限或绕过预算。
    expect(exhausted.maxRequests).toBe(5)
  })

  it('区分已改代码未验证与验证通过，并在再次修改后重置验证状态', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 4, maxInputTokens: 64_000 })
    tracker.onToolExecuted('write', { path: 'src/discount.ts', content: 'x' }, false)
    expect(tracker.snapshot().changedFiles).toBe(true)
    expect(tracker.snapshot().verificationAttempted).toBe(false)

    tracker.onToolExecuted('bash', { command: 'bun test tests' }, false)
    expect(tracker.snapshot().verificationAttempted).toBe(true)
    expect(tracker.snapshot().verificationPassed).toBe(true)

    tracker.onToolExecuted('bash', { command: 'tsc --noEmit' }, true)
    expect(tracker.snapshot().verificationAttempted).toBe(true)
    expect(tracker.snapshot().verificationPassed).toBe(false)

    tracker.onToolExecuted('edit', { path: 'src/discount.ts', edits: [] }, false)
    expect(tracker.snapshot().verificationAttempted).toBe(false)
    expect(tracker.snapshot().verificationPassed).toBe(false)
  })

  it('输入 Token 按含缓存读/写的预算口径累计，接近耗尽时进入收尾阶段', () => {
    const tracker = new TurnBudgetTracker({ maxInputTokens: 10_000 })
    tracker.onUsage({ input: 6000, cacheRead: 2000, cacheWrite: 500, output: 100 })
    expect(tracker.snapshot().usedInputTokens).toBe(8500)
    expect(tracker.snapshot().remainingInputTokens).toBe(1500)
    expect(tracker.snapshot().phase).toBe('conserve')
    expect(tracker.formatReminder()).toContain('剩余输入 Token')
  })

  it('低预算时给出可执行的自主验证与最终答复空间提示，但不伪造验证', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 5 })
    tracker.onRequestStarted()
    tracker.onToolExecuted('write', { path: 'src/discount.ts' }, false)
    tracker.onRequestStarted()
    tracker.onRequestStarted()
    const text = tracker.formatReminder() ?? ''
    expect(text).toContain('尚未运行验证')
    expect(text).toContain('保留最后一次请求给出最终答复')
    expect(text).not.toContain('已验证通过')
  })
})
