import { describe, expect, it } from 'vitest'
import { runOfflineCaseFull, type OfflineCase } from './offline-trajectories'
import { findForbiddenDiagnosticKeys } from './diagnostics'

const caseDef: OfflineCase = {
  id: 'diag_probe',
  title: '诊断字段探针',
  scenarioId: 'single_file_fix',
  mode: 'D',
  turns: [
    { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
    { kind: 'calls', calls: [{ name: 'bash', args: { command: 'bun test' } }] },
    { kind: 'text', content: '已读取文件并运行测试（诊断探针）。' },
  ],
  maxRequests: 6,
  finalizationPolicy: 'reserve',
  progressGovernor: 'remind',
  expectation: {},
}

describe('Round 24.3.3 执行器逐请求脱敏诊断', () => {
  it('每次模型请求都记录阶段、剩余预算、工具参数摘要、进展与收尾字段', async () => {
    const { report } = await runOfflineCaseFull(caseDef)
    const requests = (report.requests ?? []) as Array<Record<string, unknown>>
    expect(requests.length).toBeGreaterThanOrEqual(3)
    for (const request of requests) {
      const diagnostics = request.diagnostics as Record<string, unknown> | undefined
      expect(diagnostics, 'request.diagnostics 必须存在').toBeTruthy()
      if (!diagnostics) continue
      expect(diagnostics.scenarioId).toBe('single_file_fix')
      expect(diagnostics.mode).toBe('D')
      expect(typeof diagnostics.requestIndex).toBe('number')
      expect(typeof diagnostics.phase).toBe('string')
      expect(typeof diagnostics.remainingRequestBudget).toBe('number')
      expect(typeof diagnostics.activeToolCount).toBe('number')
      expect(Array.isArray(diagnostics.toolCalls)).toBe(true)
      expect(typeof diagnostics.discoveryAttempts).toBe('number')
      expect(Array.isArray(diagnostics.fallbackReasons)).toBe(true)
      expect(typeof diagnostics.finalReplyProduced).toBe('boolean')
      expect(typeof diagnostics.finalizationTriggered).toBe('boolean')
      expect(diagnostics).toHaveProperty('providerFinishReason')
      expect(diagnostics).toHaveProperty('inputTokens')
      expect(diagnostics).toHaveProperty('cacheReadTokens')
      expect(typeof diagnostics.requestDurationMs).toBe('number')
      expect(Array.isArray(diagnostics.duplicateCallClasses)).toBe(true)
      expect(typeof diagnostics.progressMade).toBe('boolean')
      expect(findForbiddenDiagnosticKeys(diagnostics)).toEqual([])
    }
    // 最后一次请求是最终回复：finalReplyProduced=true
    const last = requests[requests.length - 1]!.diagnostics as Record<string, unknown>
    expect(last.finalReplyProduced).toBe(true)
    // 每次工具调用的参数只记录键名/字符数/哈希，不记录参数值
    const toolCalls = requests
      .flatMap((request) => ((request.diagnostics as Record<string, unknown>).toolCalls ?? []) as Array<Record<string, unknown>>)
    expect(toolCalls.length).toBeGreaterThanOrEqual(2)
    for (const call of toolCalls) {
      expect(typeof call.argsDigest).toBe('string')
      expect(String(call.argsDigest)).toMatch(/^[0-9a-f]{16}$/)
      expect(Array.isArray(call.argsKeys)).toBe(true)
      expect(JSON.stringify(call)).not.toContain('src/discount.ts')
      expect(JSON.stringify(call)).not.toContain('bun test')
    }
  }, 20_000)

  it('未启用收尾策略时默认行为不变（不注入预算/收尾提示，不限制工具）', async () => {
    const { report } = await runOfflineCaseFull(
      {
        ...caseDef,
        id: 'diag_probe_default',
        turns: [
          { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
          { kind: 'text', content: '答复' },
        ],
      },
      { finalizationPolicy: 'off', progressGovernor: 'shadow' },
    )
    const requests = (report.requests ?? []) as Array<Record<string, unknown>>
    for (const request of requests) {
      const diagnostics = request.diagnostics as Record<string, unknown>
      expect(diagnostics.finalizationTriggered).toBe(false)
      expect(diagnostics.toolChoiceRestricted).toBe(false)
      expect(diagnostics.completionNoticesInjected).toBe(0)
    }
  }, 20_000)
})
