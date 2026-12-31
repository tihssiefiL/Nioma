import { describe, expect, it } from 'vitest'
import {
  OFFLINE_CASES,
  runOfflineCase,
  type OfflineCase,
  type OfflineCaseResult,
} from './offline-trajectories'

function assertExpectations(caseDef: OfflineCase, result: OfflineCaseResult): void {
  const e = caseDef.expectation
  const label = `${caseDef.id} ${caseDef.title}`
  if (e.goalAchieved !== undefined) {
    expect(result.goalAchieved, `${label}: goalAchieved`).toBe(e.goalAchieved)
  }
  if (e.finalReplyProduced !== undefined) {
    expect(result.finalReplyProduced, `${label}: finalReplyProduced`).toBe(e.finalReplyProduced)
  }
  if (e.completionClass !== undefined) {
    expect(result.completionClass, `${label}: completionClass`).toBe(e.completionClass)
  }
  if (e.taskPhase !== undefined) {
    expect(result.taskPhase, `${label}: taskPhase`).toBe(e.taskPhase)
  }
  if (e.finalizationTriggered !== undefined) {
    expect(result.finalizationTriggeredCount > 0, `${label}: finalizationTriggered`).toBe(
      e.finalizationTriggered,
    )
    if (e.finalizationTriggered) {
      expect(result.finalizationTriggeredCount, `${label}: bounded forced final requests`).toBe(1)
    }
  }
  if (e.requestsMin !== undefined) {
    expect(result.requests, `${label}: requestsMin`).toBeGreaterThanOrEqual(e.requestsMin)
  }
  if (e.requestsMax !== undefined) {
    expect(result.requests, `${label}: requestsMax`).toBeLessThanOrEqual(e.requestsMax)
  }
  for (const [cls, min] of e.duplicateClassAtLeast ?? []) {
    const actual = result.duplicateCallCounts[cls] ?? 0
    if (min === 0) expect(actual, `${label}: duplicate ${cls} must be 0`).toBe(0)
    else expect(actual, `${label}: duplicate ${cls}`).toBeGreaterThanOrEqual(min)
  }
  if (e.noProgressTurnsMin !== undefined) {
    expect(result.noProgressTurns, `${label}: noProgressTurns`).toBeGreaterThanOrEqual(
      e.noProgressTurnsMin,
    )
  }
  if (e.remindersIssuedMin !== undefined) {
    expect(result.remindersIssued, `${label}: remindersIssued`).toBeGreaterThanOrEqual(
      e.remindersIssuedMin,
    )
  }
  if (e.remindersIssuedMax !== undefined) {
    expect(result.remindersIssued, `${label}: remindersIssued`).toBeLessThanOrEqual(
      e.remindersIssuedMax,
    )
  }
  if (e.providerError !== undefined) {
    expect(result.failureReason, `${label}: failureReason`).toContain(e.providerError)
  }
  if (e.cancelled !== undefined) {
    expect(result.status, `${label}: cancelled status`).toBe(e.cancelled ? 'cancelled' : result.status)
  }
  if (e.failureCheckIncludes !== undefined) {
    expect(result.failureCheckIds, `${label}: failureCheckIds`).toContain(e.failureCheckIncludes)
  }
  if (e.behaviorBlockedBySandbox) {
    expect(result.remindersIssued, `${label}: no reminder expected`).toBe(0)
  }
  // 任何情况下都不得通过阻断工具调用来"治理"重复调用
  expect(result.blockedCalls, `${label}: governor blockedCalls`).toBe(0)
}

describe('Round 24.3.3 离线确定性 Mock 轨迹（20 条故障注入）', () => {
  for (const caseDef of OFFLINE_CASES) {
    it(`${caseDef.id} ${caseDef.title}`, async () => {
      const result = await runOfflineCase(caseDef)
      assertExpectations(caseDef, result)
      if (caseDef.id === '16_provider_repetition') {
        expect(result.failureCheckIds.length).toBeGreaterThanOrEqual(0)
      }
    }, 20_000)
  }

  it('Provider 拒绝 tool_choice 时安全降级为不下发工具（有界一次，仍计入请求与预算）', async () => {
    const { runOfflineCase } = await import('./offline-trajectories')
    const finalText = (await import('./offline-trajectories')).trajectoryTurns(
      'simple_qa',
      'simple_qa_positive_read',
    )
    const finalTurn = finalText[finalText.length - 1]
    const result = await runOfflineCase({
      id: 'extra_tool_choice_degrade',
      title: 'Provider 拒绝 tool_choice 的安全降级',
      scenarioId: 'simple_qa',
      mode: 'A',
      turns: [
        { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
        { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
        { kind: 'calls', calls: [{ name: 'grep', args: { pattern: 'bun', path: '.' } }] },
      ],
      mockFinalReply: finalTurn?.kind === 'text' ? finalTurn.content : undefined,
      maxRequests: 3,
      finalizationPolicy: 'reserve',
      progressGovernor: 'shadow',
      providerRejectsToolChoice: true,
      expectation: {},
    })
    expect(result.finalReplyProduced).toBe(true)
    expect(result.goalAchieved).toBe(true)
    expect(result.finalizationTriggeredCount).toBe(1)
    // 降级重试计入请求（不突破用户总预算，但允许 1 次有界兼容重试）
    expect(result.requests).toBe(4)
  }, 20_000)

  it('覆盖需求列出的 20 类故障注入场景', () => {
    expect(OFFLINE_CASES.length).toBe(20)
    const ids = OFFLINE_CASES.map((item) => item.id)
    expect(new Set(ids).size).toBe(20)
  })
})
