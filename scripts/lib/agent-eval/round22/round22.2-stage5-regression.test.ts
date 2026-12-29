/**
 * Round 22.2 第五阶段永久回归（P1–P20）：
 * OpenCode Go usage 扩展兼容、费用单位/订阅额度、严格预算、脱敏执行观测与评测口径。
 *
 * 所有夹具均来自本文件或 fixtures/opencode-go-usage.ts 的合成数据（字段结构对照
 * raw/round22.2-stage4-a1-real-run/task-A1.json），不访问真实付费模型。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  OPENCODE_GO_USAGE_FIELD_REGISTRY,
  ResponseUsageCollector,
  extractUsageFromObject,
  normalizeMockUsage,
} from './usage-capture'
import { BudgetController, estimateCostCny } from './budget'
import { createBudgetGate } from './budget-gate'
import { createRecordingProxy } from '../recording-proxy'
import { buildSseBody } from '../mock-model'
import { getTask } from './catalog'
import { evaluateTask } from './evaluator'
import { buildEvaluationReport, renderMarkdownReport } from './report'
import { serveLocalHttp } from '../local-http-server'
import type { RequestDiagnostic, TaskEvaluation } from './types'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'

const DEFAULT_PRICING = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}
const OPENCODE_BILLING = { mode: 'subscription' as const, fxUsdToCny: 7.3, fxSource: 'test-explicit-fx' }

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function tempDir(prefix = 'nioma-r22-p-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function upstreamServer(handler: (req: Request) => Response | Promise<Response>) {
  let hits = 0
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      return await handler(req)
    },
  })
  const stop = (): void => server.stop(true)
  cleanups.push(stop)
  return { baseUrl: `${server.url.origin}/v1`, hits: () => hits, stop }
}

function chatRequest(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: 'mock-model',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 64,
    stream: true,
    ...extra,
  })
}

function traceHeaders(kind: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'x-nioma-eval-version': '1',
    'x-nioma-eval-kind': kind,
    'x-nioma-eval-intent': `intent-${kind}`,
    'x-nioma-eval-attempt': '1',
    'x-nioma-eval-strict': '1',
  }
}

function parseFixtureUsage(context: Parameters<typeof extractUsageFromObject>[2] = {}): NonNullable<ReturnType<typeof extractUsageFromObject>> {
  const usage = extractUsageFromObject({ usage: opencodeGoA1SyntheticUsage() }, 0, context)
  if (!usage) throw new Error('fixture usage 解析失败')
  return usage
}

function settleFixtureUsage(
  budget: BudgetController,
  options: { taskId?: string; usage?: ReturnType<typeof parseFixtureUsage> } = {},
): ReturnType<BudgetController['settleRequest']> {
  const taskId = options.taskId ?? 'A1'
  const before = budget.reserveRequest({ taskId, estimatedInputTokens: 2000, estimatedOutputTokens: 100 })
  expect(before.allowed).toBe(true)
  const usage = options.usage ?? parseFixtureUsage({ provider: 'opencode-go' })
  return budget.settleRequest(before.reservationId!, {
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      ...(usage.providerCostCny !== undefined ? { providerCostCny: usage.providerCostCny } : {}),
      ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
      ...(usage.costInfo ? { costInfo: usage.costInfo } : {}),
      ...(usage.partialUsage ? { partialUsage: true } : {}),
    },
    usageReported: true,
  })
}

describe('Round 22.2 第五阶段 P1–P11：OpenCode Go usage 与费用单位', () => {
  it('P1 已知 OpenCode Go 扩展字段正常解析并标注来源/单位/可信度/适用渠道', () => {
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(88)
    expect(usage.cacheReadTokens).toBe(512)
    expect(usage.reasoningTokens).toBe(8)
    const listCost = usage.costInfo?.reports.find((item) => item.field === 'usage.opencode.list_cost')
    expect(listCost?.source).toBe('provider-list-price')
    expect(listCost?.currency).toBe('USD')
    expect(listCost?.confidence).toBe('inferred')
    expect(listCost?.channelScope).toBe('opencode-go')
    expect(usage.costInfo?.allowance?.field).toBe('usage.opencode.allowance')
    expect(usage.costInfo?.allowance?.consumed).toBe(true)
    expect(usage.costInfo?.allowance?.confidence).toBe('unverified')
    expect(usage.providerExtensionMetadata?.map((item) => item.field)).toContain('usage.opencode.list_cost')
    expect(OPENCODE_GO_USAGE_FIELD_REGISTRY.map((item) => item.field)).toEqual(
      expect.arrayContaining([
        'usage.opencode.list_cost',
        'usage.opencode.allowance',
        'usage.opencode.tokens.input',
        'usage.opencode.tokens.output',
        'usage.opencode.tokens.reasoning',
        'usage.opencode.tokens.cache_read',
      ]),
    )
  })

  it('P2 标准 usage 与扩展 usage 不重复累计 Token', () => {
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(88)
    expect(usage.cacheReadTokens).toBe(512)
    expect(usage.cacheWriteTokens).toBe(0)
    expect(usage.reasoningTokens).toBe(8)
    // 不是把 opencode.tokens.input(9828) 再加到 input
    expect(usage.inputTokens).not.toBe(10340 + 9828)
    expect(usage.outputTokens).not.toBe(88 + 80)
    expect(usage.reasoningTokens).not.toBe(16)
  })

  it('P3 cost=0 但存在订阅额度消耗：按已确认保守等价成本落实预算，不停止工具后续请求', () => {
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    expect(usage.providerCostCny).toBe(0)
    expect(usage.costInfo?.providerReportedZero).toBe(true)
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => 1000,
    )
    const settled = settleFixtureUsage(budget)
    expect(settled.stopped).toBe(false)
    expect(budget.stopReason).toBeUndefined()
    const snapshot = budget.snapshot()
    expect(snapshot.usage.effectiveCostCny).toBeCloseTo(0.041232, 6)
    expect(snapshot.usage.reportedCostCny).toBe(0)
    expect(snapshot.usage.subscriptionAllowanceConsumedCount).toBe(1)
    expect(snapshot.usage.providerZeroCostCount).toBe(1)
    expect(snapshot.usage.billingModeCounts.subscription).toBe(1)
    expect(snapshot.usage.unknownBillingRecordIds).toEqual([])
    const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 500, estimatedOutputTokens: 50 })
    expect(next.allowed).toBe(true)
  })

  it('P4 美元费用按明确配置的保守汇率转换（不直接当人民币）', () => {
    const usage = extractUsageFromObject(
      { usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost_usd: 1 } },
      0,
      { provider: 'other-provider' },
    )!
    expect(usage.costInfo?.reports[0]?.currency).toBe('USD')
    expect(usage.costCny).toBeUndefined()
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxTotalCostCny: 100,
        pricing: DEFAULT_PRICING,
        billing: { mode: 'payg', fxUsdToCny: 7.3, fxSource: 'test-explicit-fx' },
      },
      () => 1000,
    )
    const before = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 50 })
    expect(before.allowed).toBe(true)
    budget.settleRequest(before.reservationId!, {
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costInfo: usage.costInfo,
      },
      usageReported: true,
    })
    const snapshot = budget.snapshot()
    expect(snapshot.usage.reportedCostCny).toBeCloseTo(7.3, 6)
    expect(snapshot.usage.effectiveCostCny).toBeGreaterThanOrEqual(7.3)
    expect(snapshot.usage.providerUsdConvertedCount).toBe(1)
  })

  it('P5 人民币费用不重复转换', () => {
    const usage = extractUsageFromObject(
      { usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost_cny: 0.05 } },
      0,
      { provider: 'opencode-go' },
    )!
    expect(usage.costInfo?.reports[0]?.currency).toBe('CNY')
    expect(usage.providerCostCny).toBe(0.05)
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxTotalCostCny: 100,
        pricing: { inputPerMillionCny: 0.1, outputPerMillionCny: 0.2 },
        billing: { mode: 'payg', fxUsdToCny: 7.3 },
      },
      () => 1000,
    )
    const before = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 50 })
    budget.settleRequest(before.reservationId!, {
      usage: { inputTokens: 100, outputTokens: 50, costInfo: usage.costInfo },
      usageReported: true,
    })
    const snapshot = budget.snapshot()
    expect(snapshot.usage.reportedCostCny).toBeCloseTo(0.05, 6)
    expect(snapshot.usage.effectiveCostCny).toBeCloseTo(0.05, 6)
    expect(snapshot.usage.providerUsdConvertedCount).toBe(0)
  })

  it('P6 未知货币单位严格处理：不折算为人民币且严格模式中止', () => {
    const usage = extractUsageFromObject(
      { usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost: 0.02 } },
      0,
      { provider: 'some-unknown-provider' },
    )!
    expect(usage.unknownBillingItems).toContain('unknown-currency:cost')
    expect(usage.providerCostCny).toBeUndefined()
    const budget = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 5, pricing: DEFAULT_PRICING, billing: OPENCODE_BILLING },
      () => 1000,
    )
    const settled = settleFixtureUsageForUsage(budget, usage)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
    expect(budget.snapshot().usage.costUnknown).toBe(true)
    expect(budget.snapshot().usage.effectiveCostCny).toBe(0)
  })

  it('P7 未知计费字段保持严格拒绝（不忽略整个 opencode 命名空间）', () => {
    const raw = opencodeGoA1SyntheticUsage()
    ;(raw.opencode as Record<string, unknown>).mystery_fee = 1
    const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
    expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.mystery_fee')
    const budget = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 5, pricing: DEFAULT_PRICING, billing: OPENCODE_BILLING },
      () => 1000,
    )
    const settled = settleFixtureUsage(budget, { usage })
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
    expect(budget.snapshot().usage.unknownBillingRecordIds).toHaveLength(1)
  })

  it('P8 list_cost 与 Provider 实际扣费/预算结算正确区分', () => {
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    const reports = usage.costInfo?.reports ?? []
    const reported = reports.find((item) => item.source === 'provider-reported')
    const list = reports.find((item) => item.source === 'provider-list-price')
    expect(reported?.amount).toBe(0)
    expect(list?.amount).toBeCloseTo(0.003057, 9)
    expect(reported?.source).not.toBe(list?.source)
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxTotalCostCny: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => 1000,
    )
    settleFixtureUsage(budget)
    const snapshot = budget.snapshot()
    expect(snapshot.usage.reportedCostCny).toBe(0)
    expect(snapshot.usage.providerListCostCny).toBeCloseTo(0.003057 * 7.3, 5)
    expect(snapshot.usage.localEstimatedCostCny).toBeCloseTo(0.041232, 6)
    expect(snapshot.usage.effectiveCostCny).toBeCloseTo(0.041232, 6)
    expect(snapshot.usage.unknownBillingRecordIds).toEqual([])
  })

  it('P9 缓存读取与推理 Token 不重复计算，费用估算口径正确', () => {
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    const record = {
      id: 'p9',
      taskId: 'A1',
      agentId: 'main',
      ownership: 'main' as const,
      source: 'provider-reported' as const,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      timestamp: 1,
    }
    const expected = (9828 * 4 + 512 * 1 + 80 * 16 + 8 * 16) / 1_000_000
    expect(estimateCostCny(record, DEFAULT_PRICING)).toBeCloseTo(expected, 6)
    expect(usage.cacheReadTokens).toBe(512)
    expect(usage.reasoningTokens).toBe(8)
    expect(usage.outputTokens).toBe(88)
  })

  it('P10 标准字段与扩展字段冲突时标记未知计费并严格中止', () => {
    const raw = opencodeGoA1SyntheticUsage()
    ;((raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>).input = 1
    const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
    expect(usage.unknownBillingItems?.some((item) => item.startsWith('conflicting-usage:opencode.tokens.input'))).toBe(true)
    const budget = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 5, pricing: DEFAULT_PRICING, billing: OPENCODE_BILLING },
      () => 1000,
    )
    const settled = settleFixtureUsage(budget, { usage })
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
  })

  it('P11 计量字段缺失时保持严格预算保护', () => {
    expect(extractUsageFromObject({ usage: {} })).toBeNull()
    expect(extractUsageFromObject({ usage: { prompt_tokens: 100 } })).toBeNull()
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => 1000,
    )
    const before = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1000, estimatedOutputTokens: 200 })
    expect(before.allowed).toBe(true)
    const settled = budget.settleRequest(before.reservationId!, { usage: null, usageReported: false })
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
    const snapshot = budget.snapshot()
    expect(snapshot.usage.usageMissingRecordIds).toHaveLength(1)
    expect(snapshot.usage.costUnknown).toBe(true)
    expect(snapshot.usage.inputTokens).toBe(1000)
    expect(snapshot.usage.outputTokens).toBe(200)
    const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 10, estimatedOutputTokens: 10 })
    expect(next.allowed).toBe(false)
    expect(next.code).toBe('COST_UNKNOWN')
  })
})

function settleFixtureUsageForUsage(
  budget: BudgetController,
  usage: ReturnType<typeof parseFixtureUsage>,
): ReturnType<BudgetController['settleRequest']> {
  const before = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 500, estimatedOutputTokens: 50 })
  expect(before.allowed).toBe(true)
  return budget.settleRequest(before.reservationId!, {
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
}

describe('Round 22.2 第五阶段 P12–P16：流式、工具循环与严格预算', () => {
  it('P12 SSE 流式 usage 分片正确合并（不重复累计）', () => {
    const collector = new ResponseUsageCollector({ usageContext: { provider: 'opencode-go' } })
    const usageChunk = opencodeGoA1SyntheticUsage()
    const sse =
      'data: ' +
      JSON.stringify({
        id: 'chatcmpl-p12',
        choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, function: { name: 'read' } }] }, finish_reason: null }],
      }) +
      '\n\n' +
      'data: ' +
      JSON.stringify({
        id: 'chatcmpl-p12',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: usageChunk,
      }) +
      '\n\n' +
      'data: [DONE]\n\n'
    // 故意按任意字节边界分片
    for (let index = 0; index < sse.length; index += 17) {
      collector.feed(sse.slice(index, index + 17))
    }
    const final = collector.finish()
    expect(final.usage?.inputTokens).toBe(10340)
    expect(final.usage?.outputTokens).toBe(88)
    expect(final.usage?.unknownBillingItems).toBeUndefined()
    expect(final.finishReason).toBe('tool_calls')
    expect(final.toolCallNames).toEqual(['read'])
    expect(final.providerRequestId).toBe('chatcmpl-p12')
  })

  it('P13 流式响应中断与部分 usage：部分数据标记未知并由严格预算保守处理', () => {
    const collector = new ResponseUsageCollector()
    collector.feed(
      'data: ' +
        JSON.stringify({
          id: 'chatcmpl-partial',
          choices: [{ index: 0, delta: { content: '部分输出' }, finish_reason: null }],
        }) +
        '\n\n',
    )
    collector.feed('data: ' + JSON.stringify({ usage: { prompt_tokens: 500 } }) + '\n\n')
    const partial = collector.finish()
    expect(partial.usage?.partialUsage).toBe(true)
    expect(partial.usage?.inputTokens).toBe(500)
    expect(partial.usage?.unknownBillingItems).toContain('partial-usage')
    const budget = new BudgetController(
      { strictCostCap: true, maxRequests: 3, pricing: DEFAULT_PRICING, billing: OPENCODE_BILLING },
      () => 1000,
    )
    const before = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 500, estimatedOutputTokens: 100 })
    const settled = budget.settleRequest(before.reservationId!, {
      usage: partial.usage
        ? {
            inputTokens: partial.usage.inputTokens,
            outputTokens: partial.usage.outputTokens,
            unknownBillingItems: partial.usage.unknownBillingItems,
          }
        : null,
      usageReported: true,
    })
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')

    // 完整 usage 已到达后再中断：保留完整已捕获 usage（不吞掉），且仍可被预算正常结算。
    const complete = new ResponseUsageCollector({ usageContext: { provider: 'opencode-go' } })
    complete.feed(
      'data: ' +
        JSON.stringify({
          choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
          usage: opencodeGoA1SyntheticUsage(),
        }) +
        '\n\n',
    )
    expect(complete.finish().usage?.inputTokens).toBe(10340)
  })

  it('P14 第一次响应后正常允许工具后续请求（真实代理 + 严格预算）', async () => {
    const upstream = upstreamServer(() => {
      const body = buildSseBody(
        {
          type: 'tool_calls',
          calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }],
          usage: opencodeGoA1SyntheticUsage(),
        },
        0,
      )
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => Date.now(),
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const diagnostics: RequestDiagnostic[] = []
    const proxy = createRecordingProxy(upstream.baseUrl, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
      usageContext: { provider: 'opencode-go' },
      taskId: 'A1',
      onDiagnostic: (diag) => diagnostics.push(diag),
    })
    cleanups.push(() => proxy.stop())
    const first = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('initial'),
      body: chatRequest(),
    })
    expect(first.status).toBe(200)
    await first.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)
    const second = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('tool-followup'),
      body: chatRequest(),
    })
    expect(second.status).toBe(200)
    await second.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)
    expect(upstream.hits()).toBe(2)
    const stats = gate.stats()
    expect(stats.receivedCount).toBe(2)
    expect(stats.upstreamRequestCount).toBe(2)
    expect(stats.blockedCount).toBe(0)
    expect(budget.stopped).toBe(false)
    expect(budget.snapshot().usage.unknownBillingRecordIds).toEqual([])
    const finalDiagnostics = diagnostics.filter((item) => item.outcome === 'completed')
    expect(finalDiagnostics.map((item) => item.requestKind)).toEqual(['initial', 'tool-followup'])
    expect(finalDiagnostics.every((item) => typeof item.budgetSettlementCny === 'number' && item.budgetSettlementCny > 0)).toBe(true)
  })

  it('P15 预算不足时后续请求仍被阻断（不转发上游）并记录拒绝原因与规则', async () => {
    const upstream = upstreamServer(() => {
      const body = buildSseBody(
        {
          type: 'tool_calls',
          calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }],
          usage: opencodeGoA1SyntheticUsage(),
        },
        0,
      )
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 1,
        maxTotalCostCny: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => Date.now(),
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const diagnostics: RequestDiagnostic[] = []
    const proxy = createRecordingProxy(upstream.baseUrl, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
      usageContext: { provider: 'opencode-go' },
      taskId: 'A1',
      onDiagnostic: (diag) => diagnostics.push(diag),
    })
    cleanups.push(() => proxy.stop())
    const first = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('initial'),
      body: chatRequest(),
    })
    expect(first.status).toBe(200)
    await first.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)
    const second = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('tool-followup'),
      body: chatRequest(),
    })
    expect(second.status).toBe(429)
    const secondText = await second.text()
    expect(secondText).toContain('BUDGET_STOP')
    expect(upstream.hits()).toBe(1)
    expect(gate.stats().blockedCount).toBe(1)
    expect(budget.snapshot().stopCode).toBe('MAX_REQUESTS')
    const rejected = diagnostics.find((item) => item.outcome === 'rejected-before-upstream')
    expect(rejected?.followupRejected).toBe(true)
    expect(rejected?.rejectionRule).toBe('MAX_REQUESTS')
    expect(rejected?.rejectionReason).toBeTruthy()
    expect(rejected?.upstreamStatus).toBe(0)
  })

  it('P16 请求费用为 0 不能绕过严格预算', () => {
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 0.02,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => 1000,
    )
    const settled = settleFixtureUsage(budget)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('TOTAL_COST_LIMIT')
    const snapshot = budget.snapshot()
    expect(snapshot.usage.reportedCostCny).toBe(0)
    expect(snapshot.usage.effectiveCostCny).toBeCloseTo(0.041232, 6)
    const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 10, estimatedOutputTokens: 10 })
    expect(next.allowed).toBe(false)
  })
})

describe('Round 22.2 第五阶段 P17–P20：报告口径、观测落盘与其他 Provider 兼容', () => {
  it('P17 blocked 任务报告统计口径正确（保留独立验收、有效样本为 0、工具成功率 UNKNOWN）', async () => {
    const task = getTask('A1')
    const workspace = tempDir('nioma-r22-p17-ws-')
    mkdirSync(join(workspace, 'src'), { recursive: true })
    mkdirSync(join(workspace, 'tests'), { recursive: true })
    writeFileSync(join(workspace, 'src/discount.ts'), task.initialFiles['src/discount.ts']!)
    writeFileSync(join(workspace, 'tests/discount-existing.test.ts'), task.initialFiles['tests/discount-existing.test.ts']!)
    writeFileSync(join(workspace, 'tsconfig.json'), task.initialFiles['tsconfig.json']!)
    const usage = parseFixtureUsage({ provider: 'opencode-go' })
    const blocked: TaskEvaluation = await evaluateTask(task, {
      workspaceDir: workspace,
      mode: 'real-provider',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'real-provider',
        runtimeStatus: 'budget-exhausted',
        finalText: '',
        toolCalls: [],
        requestBodies: [],
        usage: [
          {
            id: 'budget-1-record-1',
            taskId: 'A1',
            agentId: 'main',
            ownership: 'main',
            requestKind: 'initial',
            source: 'provider-cost',
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            reasoningTokens: usage.reasoningTokens,
            providerCostCny: 0,
            unknownBillingItems: ['unclassified-usage:opencode.mystery_fee'],
            timestamp: 1,
          },
        ],
        childDeliveries: [],
        budgetStopped: true,
        budgetStopCode: 'COST_UNKNOWN',
        budgetStopReason: '严格费用上限模式下出现费用未知记录，停止后续调用',
        failureStage: 'model-request',
        errorCategory: 'model-provider',
        modelRequestStarted: true,
        toolExecutionEvidence: 'incomplete',
      },
    })
    expect(blocked.status).toBe('blocked')
    expect(blocked.failureClassification).toBe('provider-protocol-incompatible')
    expect(blocked.countsAsValidCapabilitySample).toBe(false)
    expect(blocked.budgetAborted).toBe(true)
    expect(blocked.toolExecutionEvidence).toBe('incomplete')
    expect(blocked.requirements.length).toBeGreaterThan(0)
    expect(blocked.hardFailures.some((item) => item.startsWith('core-requirement-unmet'))).toBe(true)
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations: [blocked],
      extras: { plannedTasks: 1 },
    })
    expect(report.summary.blocked).toBe(1)
    expect(report.summary.executedTasks).toBe(1)
    expect(report.summary.validEvaluatedTasks).toBe(0)
    expect(report.summary.validAcceptanceRate).toBeNull()
    expect(report.summary.validCapabilityPassRateDisplay).toContain('N/A')
    expect(report.summary.fullSuccessRate).toBe(0)
    expect(report.summary.fullExecutionSuccessRate).toBe(0)
    expect(report.summary.toolSuccessRate).toBeNull()
    expect(report.summary.toolSuccessRateStatus).toBe('UNKNOWN')
    expect(report.realModelMetrics.metrics.fullExecutionSuccessRate).toBe(0)
    expect(report.realModelMetrics.metrics.validCapabilityPassRate).toBe('N/A')
    expect(report.realModelMetrics.metrics.toolSuccessRate).toBe('UNKNOWN')
    expect(report.summary.failureClassifications['provider-protocol-incompatible']).toBe(1)
    expect(report.productDefectsPrioritized.some((item) => item.title.includes('工具调用失败'))).toBe(false)
    const md = renderMarkdownReport(report)
    expect(md).toContain('N/A')
    expect(md).toContain('UNKNOWN')
    expect(md).toContain('provider-protocol-incompatible')
  })

  it('P18 首 Token 延迟与请求记录正确落盘（含费用来源/预算预占结算/finish_reason/工具名）', async () => {
    const upstream = upstreamServer(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const firstChunk =
            'data: ' +
            JSON.stringify({
              id: 'chatcmpl-p18',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', tool_calls: [{ index: 0, function: { name: 'read' } }] },
                  finish_reason: null,
                },
              ],
            }) +
            '\n\n'
          setTimeout(() => {
            controller.enqueue(encoder.encode(firstChunk))
            setTimeout(() => {
              const usageChunk =
                'data: ' +
                JSON.stringify({
                  id: 'chatcmpl-p18',
                  choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                  usage: opencodeGoA1SyntheticUsage(),
                }) +
                '\n\n' +
                'data: [DONE]\n\n'
              controller.enqueue(encoder.encode(usageChunk))
              controller.close()
            }, 5)
          }, 30)
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 3,
        maxTotalCostCny: 5,
        pricing: DEFAULT_PRICING,
        billing: OPENCODE_BILLING,
      },
      () => Date.now(),
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const diagnosticsDir = tempDir('nioma-r22-p18-diag-')
    const jsonlPath = join(diagnosticsDir, 'request-diagnostics.jsonl')
    const proxy = createRecordingProxy(upstream.baseUrl, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
      usageContext: { provider: 'opencode-go' },
      taskId: 'A1',
      onDiagnostic: (diag, event) => {
        appendLine(jsonlPath, { event, ...diag })
      },
    })
    cleanups.push(() => proxy.stop())
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('initial'),
      body: chatRequest(),
    })
    expect(res.status).toBe(200)
    await res.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)
    const lines = readFileSync(jsonlPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const final = lines.filter((item) => item.event === 'completed').at(-1)!
    expect(final.requestId).toBe('chatcmpl-p18')
    expect(final.localRequestId).toBe('proxy-req-1')
    expect(final.sequence).toBe(1)
    expect(final.requestKind).toBe('initial')
    expect(typeof final.startedAt).toBe('number')
    expect(typeof final.completedAt).toBe('number')
    expect(Number(final.firstTokenLatencyMs)).toBeGreaterThanOrEqual(15)
    expect(final.inputTokens).toBe(10340)
    expect(final.outputTokens).toBe(88)
    expect(final.reasoningTokens).toBe(8)
    expect(final.cacheReadTokens).toBe(512)
    expect(final.costSource).toBe('local-price-estimate')
    expect(final.costCurrency).toBe('CNY')
    expect(typeof final.budgetReservationCny).toBe('number')
    expect(typeof final.budgetSettlementCny).toBe('number')
    expect(final.upstreamStatus).toBe(200)
    expect(final.finishReason).toBe('tool_calls')
    expect(final.toolCallNames).toEqual(['read'])
    expect(final.outcome).toBe('completed')
  })

  it('P19 执行中断后脱敏证据仍可读取且不含凭据/请求头/API Key', async () => {
    let requestIndex = 0
    const upstream = upstreamServer(async () => {
      requestIndex += 1
      if (requestIndex === 1) {
        const body = buildSseBody(
          {
            type: 'text',
            text: '第一请求完成',
            usage: opencodeGoA1SyntheticUsage({ promptTokens: 200, completionTokens: 20, cacheReadTokens: 0, reasoningTokens: 0 }),
          },
          0,
        )
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      }
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: ' +
                JSON.stringify({ choices: [{ index: 0, delta: { content: '部分' }, finish_reason: null }] }) +
                '\n\n',
            ),
          )
          // 保持流打开，等待客户端中止；cancel 时安静结束，避免测试进程出现未处理异常。
        },
        cancel() {
          // 客户端中止/代理取消读取
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const budget = new BudgetController(
      { strictCostCap: true, maxRequests: 5, maxTotalCostCny: 5, pricing: DEFAULT_PRICING, billing: OPENCODE_BILLING },
      () => Date.now(),
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const diagnosticsDir = tempDir('nioma-r22-p19-diag-')
    const jsonlPath = join(diagnosticsDir, 'request-diagnostics.jsonl')
    const proxy = createRecordingProxy(upstream.baseUrl, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
      usageContext: { provider: 'opencode-go' },
      taskId: 'A1',
      onDiagnostic: (diag, event) => appendLine(jsonlPath, { event, ...diag }),
    })
    cleanups.push(() => proxy.stop())
    const secret = 'sk-secret-should-never-be-logged-1234567890'
    const first = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...traceHeaders('initial'), Authorization: `Bearer ${secret}`, Cookie: 'session=secret-cookie' },
      body: chatRequest({ api_key: secret, messages: [{ role: 'user', content: `hello ${secret}` }] }),
    })
    expect(first.status).toBe(200)
    await first.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)

    const controller = new AbortController()
    const second = fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...traceHeaders('tool-followup'), Authorization: `Bearer ${secret}` },
      body: chatRequest(),
      signal: controller.signal,
    })
      .then(async (res) => {
        await res.text().catch(() => '')
        return res
      })
      .catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    await second
    await proxy.waitForIdle(2000)
    const raw = readFileSync(jsonlPath, 'utf8')
    expect(raw.length).toBeGreaterThan(0)
    expect(raw).not.toContain(secret)
    expect(raw).not.toContain('Bearer')
    expect(raw).not.toContain('Authorization')
    expect(raw).not.toContain('secret-cookie')
    const lines = raw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    const completed = lines.find((item) => item.event === 'completed' && item.outcome === 'completed')
    expect(completed?.inputTokens).toBe(200)
    expect(lines.some((item) => item.event === 'started')).toBe(true)
    expect(lines.some((item) => item.event === 'completed')).toBe(true)
  })

  it('P20 其他 Provider 原有行为不回归（标准 OpenAI/Anthropic/旧费用路径/未知字段）', () => {
    const openai = extractUsageFromObject({
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })!
    expect(openai.inputTokens).toBe(100)
    expect(openai.outputTokens).toBe(20)
    expect(openai.cacheReadTokens).toBe(0)
    expect(openai.reasoningTokens).toBe(0)
    expect(openai.unknownBillingItems).toBeUndefined()
    expect(openai.costInfo?.reports).toEqual([])

    const anthropic = extractUsageFromObject({
      usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
    })!
    expect(anthropic.inputTokens).toBe(50)
    expect(anthropic.outputTokens).toBe(10)
    expect(anthropic.cacheReadTokens).toBe(20)
    expect(anthropic.cacheWriteTokens).toBe(5)

    const audio = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, audio_tokens: 2 },
    })!
    expect(audio.unknownBillingItems).toContain('unclassified-usage:audio_tokens')
    const separateReasoning = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 8 } },
    })!
    expect(separateReasoning.unknownBillingItems).toContain('reasoning-tokens-exceed-output')
    expect(separateReasoning.outputTokens).toBe(13)

    const mock = normalizeMockUsage({ prompt_tokens: 900, completion_tokens: 60, total_tokens: 960, prompt_tokens_details: { cached_tokens: 100 } })!
    expect(mock.inputTokens).toBe(900)
    expect(mock.cacheReadTokens).toBe(100)

    // 旧链路 providerCostCny 仍按原口径工作；cost=0 不当作零成本
    const legacy = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 5, pricing: DEFAULT_PRICING },
      () => 1000,
    )
    const before = legacy.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 20 })
    legacy.settleRequest(before.reservationId!, {
      usage: { inputTokens: 100, outputTokens: 20, providerCostCny: 0.02 },
      usageReported: true,
    })
    expect(legacy.snapshot().usage.reportedCostCny).toBeCloseTo(0.02, 6)
    expect(legacy.snapshot().usage.effectiveCostCny).toBeCloseTo(0.02, 6)

    const zeroLegacy = new BudgetController(
      { strictCostCap: true, maxTotalCostCny: 5, pricing: DEFAULT_PRICING },
      () => 1000,
    )
    const b2 = zeroLegacy.reserveRequest({ taskId: 'A1', estimatedInputTokens: 1000, estimatedOutputTokens: 200 })
    zeroLegacy.settleRequest(b2.reservationId!, {
      usage: { inputTokens: 1000, outputTokens: 200, providerCostCny: 0 },
      usageReported: true,
    })
    expect(zeroLegacy.snapshot().usage.effectiveCostCny).toBeGreaterThan(0)
  })
})

function appendLine(path: string, value: unknown): void {
  const line = `${JSON.stringify(value)}\n`
  try {
    // 首次写入创建文件，后续追加（与执行器增量脱敏证据落盘行为一致）
    if (existsSync(path)) appendFileSync(path, line, 'utf8')
    else writeFileSync(path, line, 'utf8')
  } catch {
    // ignore
  }
}
