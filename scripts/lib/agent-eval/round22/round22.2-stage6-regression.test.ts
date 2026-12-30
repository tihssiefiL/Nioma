/**
 * Round 22.2 第六阶段离线回归：
 * 真实 A1 响应出现新增 usage 元数据字段 opencode.billing_source（字符串，原始值未持久化）。
 * 验证：已观测字段名按非计费元数据解析、不触发 COST_UNKNOWN；未知计费字段与非字符串值仍严格拒绝。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { OPENCODE_GO_USAGE_FIELD_REGISTRY, extractUsageFromObject } from './usage-capture'
import { BudgetController } from './budget'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'
import { buildSseBody } from '../mock-model'
import { createBudgetGate } from './budget-gate'
import { createRecordingProxy } from '../recording-proxy'
import { serveLocalHttp } from '../local-http-server'
import type { RequestDiagnostic } from './types'

const DEFAULT_PRICING = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}
const OPENCODE_BILLING = { mode: 'subscription' as const, fxUsdToCny: 7.3, fxSource: 'test-explicit-fx' }

function stage6Fixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const raw = opencodeGoA1SyntheticUsage({
    promptTokens: 10340,
    completionTokens: 134,
    cacheReadTokens: 0,
    reasoningTokens: 8,
    billingSource: 'allowance', // 合成值，真实字段值未持久化
  })
  return { ...raw, ...overrides }
}

describe('Round 22.2 第六阶段：opencode.billing_source 元数据兼容', () => {
  it('已注册的 billing_source 字符串不作为未知计费项，不改变 Token 与费用口径', () => {
    expect(OPENCODE_GO_USAGE_FIELD_REGISTRY.map((item) => item.field)).toContain('usage.opencode.billing_source')
    const usage = extractUsageFromObject({ usage: stage6Fixture() }, 0, { provider: 'opencode-go' })!
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(134)
    expect(usage.cacheReadTokens).toBe(0)
    expect(usage.reasoningTokens).toBe(8)
    expect(usage.providerExtensionMetadata?.map((item) => item.field)).toContain('usage.opencode.billing_source')
    expect(usage.providerExtensionMetadata?.find((item) => item.field === 'usage.opencode.billing_source')?.role).toBe(
      'billing-source-metadata',
    )
  })

  it('billing_source 存在时严格预算仍按保守等价成本结算并允许工具后续请求', () => {
    const usage = extractUsageFromObject({ usage: stage6Fixture() }, 0, { provider: 'opencode-go' })!
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 1,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => 1000,
    )
    const reservation = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 2000, estimatedOutputTokens: 100 })
    expect(reservation.allowed).toBe(true)
    const settled = budget.settleRequest(reservation.reservationId!, {
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        ...(usage.providerCostCny !== undefined ? { providerCostCny: usage.providerCostCny } : {}),
        ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
        ...(usage.costInfo ? { costInfo: usage.costInfo } : {}),
      },
      usageReported: true,
    })
    expect(settled.stopped).toBe(false)
    expect(budget.stopCode).toBeUndefined()
    const snapshot = budget.snapshot()
    expect(snapshot.usage.costUnknown).toBe(false)
    expect(snapshot.usage.effectiveCostCny).toBeGreaterThan(0)
    const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 12000, estimatedOutputTokens: 500 })
    expect(next.allowed).toBe(true)
  })

  it('未知字符串/数值计费字段仍被严格拒绝', () => {
    const raw = stage6Fixture()
    ;(raw.opencode as Record<string, unknown>).mystery_fee = 1
    ;(raw.opencode as Record<string, unknown>).mystery_source = 'subscription'
    const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
    expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.mystery_fee')
    expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.mystery_source')
  })

  it('billing_source 非字符串或空字符串按保守策略标记未知计费项', () => {
    const numeric = stage6Fixture()
    ;(numeric.opencode as Record<string, unknown>).billing_source = 1
    const numericUsage = extractUsageFromObject({ usage: numeric }, 0, { provider: 'opencode-go' })!
    expect(numericUsage.unknownBillingItems).toContain('unclassified-usage:opencode.billing_source')
    expect(numericUsage.unknownBillingDiagnostics?.[0]).toMatchObject({
      path: 'usage.opencode.billing_source',
      valueType: 'number',
      category: 'confirmed-non-billing-metadata',
    })
    expect(numericUsage.unknownBillingDiagnostics?.[0]?.basis).toContain('非空字符串')
    const empty = stage6Fixture()
    ;(empty.opencode as Record<string, unknown>).billing_source = '   '
    const emptyUsage = extractUsageFromObject({ usage: empty }, 0, { provider: 'opencode-go' })!
    expect(emptyUsage.unknownBillingItems).toContain('unclassified-usage:opencode.billing_source')
    expect(emptyUsage.unknownBillingDiagnostics?.[0]?.valueType).toBe('string')

    // 空值策略：null 视为字段缺失（不参与计费、不产生元数据，也不触发未知计费项）。
    const nil = stage6Fixture()
    ;(nil.opencode as Record<string, unknown>).billing_source = null
    const nilUsage = extractUsageFromObject({ usage: nil }, 0, { provider: 'opencode-go' })!
    expect(nilUsage.unknownBillingItems).toBeUndefined()
    expect(nilUsage.inputTokens).toBe(10340)
    expect(nilUsage.providerExtensionMetadata?.map((item) => item.field)).not.toContain('usage.opencode.billing_source')
  })
})

const cleanups6: Array<() => void> = []
afterEach(() => {
  while (cleanups6.length > 0) cleanups6.pop()!()
})

function traceHeaders6(kind: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-nioma-eval-version': '1',
    'x-nioma-eval-kind': kind,
    'x-nioma-eval-intent': `intent-${kind}`,
    'x-nioma-eval-attempt': '1',
    'x-nioma-eval-strict': '1',
  }
}

describe('Round 22.2 第六阶段：含 billing_source 的真实代理工具循环', () => {
  it('首次响应含 billing_source 后，严格预算允许 tool-followup 并转发上游', async () => {
    let hits = 0
    const server = serveLocalHttp({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        hits += 1
        const body = buildSseBody(
          {
            type: 'tool_calls',
            calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }],
            usage: stage6Fixture(),
          },
          0,
        )
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    })
    cleanups6.push(() => server.stop(true))
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 1,
        maxCostPerTaskCny: 0.304,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => Date.now(),
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const diagnostics: RequestDiagnostic[] = []
    const proxy = createRecordingProxy(`${server.url.origin}/v1`, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
      usageContext: { provider: 'opencode-go' },
      taskId: 'A1',
      onDiagnostic: (diag) => diagnostics.push(diag),
    })
    cleanups6.push(() => proxy.stop())
    const send = async (kind: string) => {
      const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: traceHeaders6(kind),
        body: JSON.stringify({
          model: 'mock-model',
          messages: [{ role: 'user', content: 'hello' }],
          max_tokens: 64,
          stream: true,
        }),
      })
      expect(response.status).toBe(200)
      await response.text()
      expect(await proxy.waitForIdle(2000)).toBe(true)
    }
    await send('initial')
    await send('tool-followup')
    expect(hits).toBe(2)
    expect(gate.stats().receivedCount).toBe(2)
    expect(gate.stats().upstreamRequestCount).toBe(2)
    expect(gate.stats().blockedCount).toBe(0)
    expect(budget.stopped).toBe(false)
    expect(budget.snapshot().usage.unknownBillingRecordIds).toEqual([])
    const completed = diagnostics.filter((item) => item.outcome === 'completed')
    expect(completed.map((item) => item.requestKind)).toEqual(['initial', 'tool-followup'])
    expect(completed.every((item) => !item.unknownBillingItems || item.unknownBillingItems.length === 0)).toBe(true)
    expect(completed.every((item) => typeof item.budgetSettlementCny === 'number' && item.budgetSettlementCny > 0)).toBe(true)
  })
})
