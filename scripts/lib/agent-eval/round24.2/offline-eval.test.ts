import { describe, expect, it } from 'vitest'
import { OFFLINE_SCENARIOS, evaluateOfflineModes } from './offline-eval'
import { replayMockStep } from './mock-provider'

describe('Round 24.2 离线三模式对比评测', () => {
  it('Mock Provider 复用既有 SSE 协议并还原工具调用消息', () => {
    const message = replayMockStep(
      {
        type: 'tool_calls',
        calls: [{ name: 'read', arguments: { path: 'src/a.ts' } }],
      },
      2,
    )
    expect(message.role).toBe('assistant')
    expect(message.tool_calls?.[0]?.function.name).toBe('read')
    expect(JSON.parse(message.tool_calls?.[0]?.function.arguments ?? '{}')).toEqual({ path: 'src/a.ts' })
    const text = replayMockStep({ type: 'text', text: '完成' }, 3)
    expect(text.content).toBe('完成')
  })

  it('覆盖 14 个场景 × 3 种模式，输出完整指标且标注本地估算限制', async () => {
    const result = await evaluateOfflineModes()
    expect(result.realModelCalls).toBe(0)
    expect(result.scenarios).toHaveLength(OFFLINE_SCENARIOS.length * 3)
    expect(OFFLINE_SCENARIOS).toHaveLength(14)
    expect(result.methodology.provider).toContain('mock')
    expect(result.methodology.tokenEstimate).toContain('chars/4')
    expect(result.methodology.providerActual).toContain('unavailable')
    expect(result.methodology.cacheHitRate).toContain('unavailable')
    for (const row of result.scenarios) {
      expect(row.tokenMeasurement).toBe('conservative-estimate')
      expect(row.providerActual).toBe('unavailable')
      expect(row.cacheHitRate.measurement).toBe('unavailable')
      expect(row.firstRequestToolCount).toBeGreaterThanOrEqual(0)
      expect(row.firstRequestToolSchemaCharacters).toBeGreaterThanOrEqual(0)
      expect(row.firstRequestToolSchemaUtf8Bytes).toBeGreaterThanOrEqual(row.firstRequestToolSchemaCharacters)
      expect(row.cumulativeEstimatedTokens).toBeGreaterThanOrEqual(row.firstRequestEstimatedTokens)
      expect(row.modelRequests).toBeGreaterThanOrEqual(1)
      expect(typeof row.taskCompleted).toBe('boolean')
      expect(row.fallbackReasons).toBeInstanceOf(Array)
    }
  })

  it('B 模式首次请求工具 Schema 降低至少 50%、常规 Agent 首次请求总估算降低至少 30%', async () => {
    const result = await evaluateOfflineModes()
    expect(result.acceptance.firstRequestToolSchemaReductionPercentVsA.B).toBeGreaterThanOrEqual(50)
    expect(result.acceptance.typicalAgentFirstRequestReductionPercentVsA.B).toBeGreaterThanOrEqual(30)
    // 方案 C 是否达到门槛如实记录在报告字段中，不强行修改口径。
    expect(result.acceptance.firstRequestToolSchemaReductionPercentVsA.C).toBeGreaterThan(0)
    expect(result.acceptance.typicalAgentFirstRequestReductionPercentVsA.C).toBeGreaterThan(0)
  })

  it('核心工具场景（B）不增加发现往返；任务完成率不下降；权限绕过为 0', async () => {
    const result = await evaluateOfflineModes()
    expect(result.acceptance.coreToolScenarioExtraDiscoveryRoundTrips.B).toBe(0)
    expect(result.acceptance.completionRateNotLowerThanA).toBe(true)
    expect(result.acceptance.permissionAndApprovalBypass).toBe(0)
    for (const mode of ['A', 'B', 'C'] as const) {
      expect(result.aggregates[mode].taskCompletionRate).toBe(1)
      expect(result.aggregates[mode].scenarios).toBe(14)
    }
  })

  it('纯对话零工具；发现失败触发回退；未知类别 C 走回退；大量 MCP 节省显著', async () => {
    const result = await evaluateOfflineModes()
    const byKey = new Map(result.scenarios.map((row) => [`${row.scenarioId}:${row.mode}`, row]))
    for (const mode of ['A', 'B', 'C'] as const) {
      const chat = byKey.get(`pure_chat:${mode}`)!
      expect(chat.firstRequestToolCount).toBe(0)
      expect(chat.firstRequestToolSchemaEstimatedTokens).toBe(0)
    }
    const failureB = byKey.get('discovery_failure_fallback:B')!
    expect(failureB.fallbackCount).toBe(1)
    expect(failureB.fallbackReasons).toEqual(['discovery_failed'])
    expect(failureB.taskCompleted).toBe(true)
    expect(failureB.discoverySuccessRate).toBe(0)

    const rareC = byKey.get('rare_tool_discovery:C')!
    expect(rareC.fallbackCount).toBe(1)
    expect(rareC.fallbackReasons).toEqual(['category_tool_missing'])
    expect(rareC.taskCompleted).toBe(true)

    const manyA = byKey.get('many_mcp_tools:A')!
    const manyB = byKey.get('many_mcp_tools:B')!
    expect(manyB.firstRequestToolCount).toBeLessThan(manyA.firstRequestToolCount)
    expect(manyB.firstRequestToolSchemaEstimatedTokens).toBeLessThan(
      manyA.firstRequestToolSchemaEstimatedTokens * 0.5,
    )
  })

  it('如实列出累计成本反而增加与未达到门槛的场景，不隐藏失败', async () => {
    const result = await evaluateOfflineModes()
    expect(result.acceptance.scenariosWithCumulativeCostHigherThanA).toHaveProperty('B')
    expect(result.acceptance.scenariosWithCumulativeCostHigherThanA).toHaveProperty('C')
    expect(result.acceptance.scenariosFailingSchema50PercentTarget).toHaveProperty('B')
    expect(result.acceptance.scenariosFailingFirstRequest30PercentTarget).toHaveProperty('C')
    expect(result.aggregates.B.totalModelRequests).toBeGreaterThanOrEqual(result.aggregates.A.totalModelRequests)
  })
})
