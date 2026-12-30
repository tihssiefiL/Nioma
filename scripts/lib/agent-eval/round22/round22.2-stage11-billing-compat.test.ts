/**
 * Round 22.2 第十一阶段永久回归（U1–U18）：
 * Provider 计费兼容性系统性修复与真实响应离线回放。
 *
 * 所有真实响应结构回放均来自脱敏证据目录：
 *   ../Nioma-doc/research/agent-eval/round22/raw/round22.2-stage{4,6,10}-a1-real-run/
 * 对历史未持久化数值的字段（stage4 list_cost/allowance、stage6 billing_source 值、
 * stage10 cache_write_5m/1h 数值）一律使用明确标注的合成样例，不伪造真实数据。
 * 不访问任何真实付费模型。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractUsageFromObject,
  type CapturedProviderUsage,
} from './usage-capture'
import {
  OPENCODE_GO_USAGE_SCHEMA,
  currentProviderUsageFields,
  listOpenCodeUsageFieldCategories,
} from './provider-usage-schema'
import { BudgetController, estimateCostCny } from './budget'
import { createBudgetGate } from './budget-gate'
import { createRecordingProxy } from '../recording-proxy'
import { buildSseBody } from '../mock-model'
import { serveLocalHttp } from '../local-http-server'
import { getTask } from './catalog'
import { evaluateTask } from './evaluator'
import { buildEvaluationReport, renderMarkdownReport } from './report'
import { tokenBudgetFromSnapshot } from './offline-launch-check'
import { analyzeStage11Budget } from './stage11-rehearsal'
import { buildToolExecutionDiagnostic } from './tool-failure-evidence'
import type { ModelUsageRecord, RequestDiagnostic } from './types'
import {
  OPENCODE_GO_STAGE4_USAGE_PROVENANCE,
  OPENCODE_GO_STAGE6_USAGE_PROVENANCE,
  OPENCODE_GO_STAGE10_USAGE_PROVENANCE,
  opencodeGoA1SyntheticUsage,
  opencodeGoStage4Usage,
  opencodeGoStage6Usage,
  opencodeGoStage10Usage,
} from './fixtures/opencode-go-usage'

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
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function parse(usage: Record<string, unknown>): CapturedProviderUsage {
  const parsed = extractUsageFromObject({ usage }, 0, { provider: 'opencode-go' })
  if (!parsed) throw new Error('usage 解析失败')
  return parsed
}

function settleViaBudget(
  usage: CapturedProviderUsage,
  options: {
    pricing?: typeof DEFAULT_PRICING
    limits?: { maxRequests?: number; maxTotalCostCny?: number; maxTotalInputTokens?: number; maxTokensPerTask?: { input?: number; output?: number; total?: number } }
    estimatedInputTokens?: number
  } = {},
) {
  const budget = new BudgetController(
    {
      strictCostCap: true,
      maxRequests: options.limits?.maxRequests ?? 5,
      maxTotalCostCny: options.limits?.maxTotalCostCny ?? 5,
      ...(options.limits?.maxTotalInputTokens !== undefined
        ? { maxTotalInputTokens: options.limits.maxTotalInputTokens }
        : {}),
      ...(options.limits?.maxTokensPerTask ? { maxTokensPerTask: options.limits.maxTokensPerTask } : {}),
      pricing: options.pricing ?? DEFAULT_PRICING,
      billing: OPENCODE_BILLING,
    },
    () => 1000,
  )
  const reservation = budget.reserveRequest({
    taskId: 'A1',
    estimatedInputTokens: options.estimatedInputTokens ?? 2000,
    estimatedOutputTokens: 100,
  })
  expect(reservation.allowed).toBe(true)
  const settled = budget.settleRequest(reservation.reservationId!, {
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      ...(usage.cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens: usage.cacheWrite5mTokens } : {}),
      ...(usage.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: usage.cacheWrite1hTokens } : {}),
      reasoningTokens: usage.reasoningTokens,
      ...(usage.providerCostCny !== undefined ? { providerCostCny: usage.providerCostCny } : {}),
      ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
      ...(usage.costInfo ? { costInfo: usage.costInfo } : {}),
    },
    usageReported: true,
  })
  return { budget, settled }
}

function recordFromUsage(
  usage: CapturedProviderUsage,
  pricing = DEFAULT_PRICING,
): ModelUsageRecord {
  const record: ModelUsageRecord = {
    id: 'u-record',
    taskId: 'A1',
    agentId: 'main',
    ownership: 'main',
    source: 'provider-reported',
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    ...(usage.cacheWrite5mTokens !== undefined ? { cacheWrite5mTokens: usage.cacheWrite5mTokens } : {}),
    ...(usage.cacheWrite1hTokens !== undefined ? { cacheWrite1hTokens: usage.cacheWrite1hTokens } : {}),
    reasoningTokens: usage.reasoningTokens,
    timestamp: 1,
  }
  expect(estimateCostCny(record, pricing)).toBeGreaterThan(0)
  return record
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

function chatRequest(): string {
  return JSON.stringify({
    model: 'mock-model',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 64,
    stream: true,
  })
}

describe('Round 22.2 第十一阶段：Provider 计量规则表与缓存写兼容', () => {
  it('规则表逐项声明字段路径/类型/单位/包含关系/计费影响/价格依据/冲突策略', () => {
    const categories = listOpenCodeUsageFieldCategories()
    expect(categories['cache-metering']).toEqual(
      expect.arrayContaining([
        'usage.opencode.tokens.cache_read',
        'usage.opencode.tokens.cache_write',
        'usage.opencode.tokens.cache_write_5m',
        'usage.opencode.tokens.cache_write_1h',
      ]),
    )
    expect(categories['standard-token-metering']).toEqual(
      expect.arrayContaining(['usage.opencode.tokens.input', 'usage.opencode.tokens.output']),
    )
    expect(categories['reasoning-token']).toContain('usage.opencode.tokens.reasoning')
    expect(categories['cost-amount']).toContain('usage.opencode.list_cost')
    expect(categories['subscription-allowance']).toContain('usage.opencode.allowance')
    expect(categories['confirmed-non-billing-metadata']).toContain('usage.opencode.billing_source')
    expect(categories['unknown-potentially-billing']).toEqual([])
    expect(OPENCODE_GO_USAGE_SCHEMA.revisions.map((item) => item.revision)).toEqual([1, 2, 3])
    expect(OPENCODE_GO_USAGE_SCHEMA.providerReportedCostFields).toContain('usage.cost')

    for (const spec of currentProviderUsageFields('opencode-go')) {
      expect(typeof spec.field).toBe('string')
      expect(['number', 'non-empty-string', 'object', 'any']).toContain(spec.dataType)
      expect(typeof spec.unit).toBe('string')
      expect(spec.includedIn === null || typeof spec.includedIn === 'string').toBe(true)
      expect(typeof spec.affectsCost).toBe('boolean')
      expect(typeof spec.pricingBasis).toBe('string')
      expect(typeof spec.conflictPolicy).toBe('string')
    }
    const write5m = currentProviderUsageFields('opencode-go').find(
      (item) => item.field === 'usage.opencode.tokens.cache_write_5m',
    )
    const write1h = currentProviderUsageFields('opencode-go').find(
      (item) => item.field === 'usage.opencode.tokens.cache_write_1h',
    )
    expect(write5m?.pricingBasis).toBe('cache-write-5m')
    expect(write1h?.pricingBasis).toBe('cache-write-1h')
    expect(write5m?.includedIn).toContain('cache_write')
    expect(write1h?.conflictPolicy).toBe('contributes-to-aggregate')
  })

  it('U1 cache_write_5m 合法零值不拦截且保留数值诊断', () => {
    const usage = parse(opencodeGoStage10Usage({ cacheWrite5mTokens: 0, cacheWrite1hTokens: null }))
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.cacheWriteTokens).toBe(0)
    expect(usage.cacheWrite5mTokens).toBe(0)
    expect(usage.meteringValues?.['usage.opencode.tokens.cache_write_5m']).toBe(0)
    expect(usage.providerExtensionMetadata?.map((item) => item.field)).toContain(
      'usage.opencode.tokens.cache_write_5m',
    )
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(false)
    expect(budget.snapshot().usage.costUnknown).toBe(false)
  })

  it('U2 cache_write_1h 合法零值不拦截且保留数值诊断', () => {
    const usage = parse(opencodeGoStage10Usage({ cacheWrite5mTokens: null, cacheWrite1hTokens: 0 }))
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.cacheWriteTokens).toBe(0)
    expect(usage.cacheWrite1hTokens).toBe(0)
    expect(usage.meteringValues?.['usage.opencode.tokens.cache_write_1h']).toBe(0)
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(false)
    expect(budget.snapshot().usage.costUnknown).toBe(false)
  })

  it('U3 两种缓存写入同时存在：分别保留且总写入不重复', () => {
    const usage = parse(opencodeGoStage10Usage({ cacheWrite5mTokens: 320, cacheWrite1hTokens: 128 }))
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.cacheWrite5mTokens).toBe(320)
    expect(usage.cacheWrite1hTokens).toBe(128)
    expect(usage.cacheWriteTokens).toBe(448)
    expect(usage.meteringValues?.['usage.opencode.tokens.cache_write_5m']).toBe(320)
    expect(usage.meteringValues?.['usage.opencode.tokens.cache_write_1h']).toBe(128)
  })

  it('U4 非零缓存写入按 5m=1.25× / 1h=2× 保守费率计费，不低估高费率写入', () => {
    const usage = parse(opencodeGoStage10Usage({ cacheWrite5mTokens: 100, cacheWrite1hTokens: 50 }))
    const record = recordFromUsage(usage)
    // input=10339, cacheRead=4096, cacheWrite=150, plainInput=6093, output=96, reasoning=8
    // pricing input=4, output=16, cacheRead=1, 5m=max(4, 4*1.25)=5, 1h=max(4, 4*2)=8
    const expected =
      (6093 * 4 + 4096 * 1 + 100 * 5 + 50 * 8 + 88 * 16 + 8 * 16) / 1_000_000
    expect(estimateCostCny(record, DEFAULT_PRICING)).toBeCloseTo(expected, 6)
    // 1h 写入单价必须高于输入单价，防止高费率缓存写入被低估。
    const naive = (6093 * 4 + 4096 * 1 + 150 * 4 + 88 * 16 + 8 * 16) / 1_000_000
    expect(estimateCostCny(record, DEFAULT_PRICING)!).toBeGreaterThan(naive)
  })

  it('U5 聚合与分项缓存字段共存不重复统计；冲突时严格拦截', () => {
    const both = parse(
      opencodeGoA1SyntheticUsage({
        promptTokens: 10339,
        completionTokens: 96,
        cacheReadTokens: 4096,
        reasoningTokens: 8,
        cacheWriteTokens: 448,
        cacheWrite5mTokens: 320,
        cacheWrite1hTokens: 128,
      }) as Record<string, unknown>,
    )
    const breakdownOnly = parse(
      opencodeGoA1SyntheticUsage({
        promptTokens: 10339,
        completionTokens: 96,
        cacheReadTokens: 4096,
        reasoningTokens: 8,
        cacheWrite5mTokens: 320,
        cacheWrite1hTokens: 128,
      }) as Record<string, unknown>,
    )
    expect(both.unknownBillingItems).toBeUndefined()
    expect(both.cacheWriteTokens).toBe(448)
    expect(estimateCostCny(recordFromUsage(both), DEFAULT_PRICING)).toBeCloseTo(
      estimateCostCny(recordFromUsage(breakdownOnly), DEFAULT_PRICING)!,
      6,
    )
    const bothCost = estimateCostCny(recordFromUsage(both), DEFAULT_PRICING)!
    const breakdownCost = estimateCostCny(recordFromUsage(breakdownOnly), DEFAULT_PRICING)!
    // 若把聚合与分项相加，会额外多算 448 Token 的费用；必须不相等。
    expect(bothCost).toBeCloseTo(breakdownCost, 6)
    expect(bothCost).toBeLessThan(
      breakdownCost + (448 * 8) / 1_000_000,
    )

    const mismatch = parse(
      opencodeGoA1SyntheticUsage({
        promptTokens: 10339,
        completionTokens: 96,
        cacheReadTokens: 4096,
        reasoningTokens: 8,
        cacheWriteTokens: 500,
        cacheWrite5mTokens: 320,
        cacheWrite1hTokens: 128,
      }) as Record<string, unknown>,
    )
    expect(
      mismatch.unknownBillingItems?.some((item) => item.startsWith('conflicting-usage:opencode.tokens.cache_write')),
    ).toBe(true)
    const { settled, budget } = settleViaBudget(mismatch)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
  })

  it('U6 标准 usage 与扩展 usage 一致性校验（一致通过、冲突拦截）', () => {
    const stage10 = parse(opencodeGoStage10Usage())
    expect(stage10.unknownBillingItems).toBeUndefined()
    expect(stage10.inputTokens).toBe(10339)
    expect(stage10.outputTokens).toBe(96)
    expect(stage10.reasoningTokens).toBe(8)
    expect(stage10.cacheReadTokens).toBe(4096)

    const standardOnly = parse({
      prompt_tokens: 120,
      completion_tokens: 30,
      total_tokens: 150,
      prompt_tokens_details: { cached_tokens: 20 },
      completion_tokens_details: { reasoning_tokens: 5 },
      cost: 0,
    })
    expect(standardOnly.unknownBillingItems).toBeUndefined()
    expect(standardOnly.inputTokens).toBe(120)
    expect(standardOnly.cacheReadTokens).toBe(20)
    expect(standardOnly.reasoningTokens).toBe(5)

    const conflictRaw = opencodeGoStage4Usage()
    const tokens = (conflictRaw.opencode as Record<string, unknown>).tokens as Record<string, unknown>
    tokens.cache_read = 400
    const conflict = extractUsageFromObject({ usage: conflictRaw }, 0, { provider: 'opencode-go' })!
    expect(
      conflict.unknownBillingItems?.some((item) => item.startsWith('conflicting-usage:opencode.tokens.cache_read')),
    ).toBe(true)
    const { settled, budget } = settleViaBudget(conflict)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
  })

  it('U7 非法负数与异常数据类型严格拦截并保留数值诊断', () => {
    const negative = opencodeGoStage10Usage()
    ;((negative.opencode as Record<string, unknown>).tokens as Record<string, unknown>).cache_write_5m = -5
    const negUsage = extractUsageFromObject({ usage: negative }, 0, { provider: 'opencode-go' })!
    expect(negUsage.unknownBillingItems).toContain('unclassified-usage:opencode.tokens.cache_write_5m')
    const negDiag = negUsage.unknownBillingDiagnostics?.find(
      (item) => item.path === 'usage.opencode.tokens.cache_write_5m',
    )
    expect(negDiag?.category).toBe('cache-metering')
    expect(negDiag?.valueType).toBe('number')
    expect(negDiag?.numericValue).toBe(-5)
    expect(negDiag?.basis).toContain('非法负数')

    const abnormalCases: Array<[unknown, string]> = [
      ['100', 'string'],
      [true, 'boolean'],
      [{ tokens: 1 }, 'object'],
      [[1], 'array'],
    ]
    for (const [value, expectedType] of abnormalCases) {
      const raw = opencodeGoStage10Usage()
      ;((raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>).cache_write_1h = value
      const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
      expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.tokens.cache_write_1h')
      const diag = usage.unknownBillingDiagnostics?.find(
        (item) => item.path === 'usage.opencode.tokens.cache_write_1h',
      )
      expect(diag?.valueType).toBe(expectedType)
      expect(diag?.category).toBe('cache-metering')
    }
    const { settled, budget } = settleViaBudget(negUsage)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
  })

  it('U8 缓存费用未知时保持严格保护并拒绝后续请求', () => {
    const raw = opencodeGoStage10Usage()
    ;((raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>).cache_write_24h = 64
    const usage = parse(raw)
    expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.tokens.cache_write_24h')
    const diag = usage.unknownBillingDiagnostics?.find(
      (item) => item.path === 'usage.opencode.tokens.cache_write_24h',
    )
    expect(diag?.numericValue).toBe(64)
    expect(usage.meteringValues?.['usage.opencode.tokens.cache_write_24h']).toBe(64)
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(true)
    expect(budget.stopCode).toBe('COST_UNKNOWN')
    expect(budget.snapshot().usage.costUnknown).toBe(true)
    expect(budget.snapshot().usage.effectiveCostCny).toBe(0)
    const next = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(next.allowed).toBe(false)
    expect(next.code).toBe('COST_UNKNOWN')
  })

  it('U9 已知字段缺失时兼容处理（不把缺失误报为未知计费）', () => {
    const noWrites = opencodeGoStage10Usage({ cacheWrite5mTokens: null, cacheWrite1hTokens: null })
    const usage = parse(noWrites)
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.cacheWriteTokens).toBe(0)
    expect(usage.cacheWrite5mTokens).toBeUndefined()
    expect(usage.cacheWrite1hTokens).toBeUndefined()

    const nilFields = opencodeGoStage10Usage({ cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 })
    const tokens = (nilFields.opencode as Record<string, unknown>).tokens as Record<string, unknown>
    tokens.cache_write_5m = null
    tokens.cache_write_1h = undefined
    const nilUsage = parse(nilFields)
    expect(nilUsage.unknownBillingItems).toBeUndefined()
    expect(nilUsage.cacheWriteTokens).toBe(0)

    const noExtension = parse({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      cost_cny: 0.01,
    })
    expect(noExtension.unknownBillingItems).toBeUndefined()
    expect(noExtension.inputTokens).toBe(100)
  })

  it('U10 未知潜在计费字段（含零值）安全拦截，禁止忽略整个 opencode.tokens 命名空间', () => {
    for (const value of [0, 12, '0', false, null]) {
      const raw = opencodeGoStage10Usage()
      ;((raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>).mystery_cache_fee = value
      const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
      expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.tokens.mystery_cache_fee')
      const diag = usage.unknownBillingDiagnostics?.find(
        (item) => item.path === 'usage.opencode.tokens.mystery_cache_fee',
      )
      expect(diag?.category).toBe('unknown-potentially-billing')
      if (typeof value === 'number') expect(diag?.numericValue).toBe(value)
    }
    const topLevel = opencodeGoStage10Usage()
    ;(topLevel.opencode as Record<string, unknown>).mystery_billing = 0
    const topUsage = extractUsageFromObject({ usage: topLevel }, 0, { provider: 'opencode-go' })!
    expect(topUsage.unknownBillingItems).toContain('unclassified-usage:opencode.mystery_billing')
  })

  it('U11 第四阶段真实响应结构回放（真实 Token 数值 + 合成费用字段值）', () => {
    expect(OPENCODE_GO_STAGE4_USAGE_PROVENANCE.realFields.promptTokens).toBe(10340)
    const usage = parse(opencodeGoStage4Usage())
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(88)
    expect(usage.cacheReadTokens).toBe(512)
    expect(usage.reasoningTokens).toBe(8)
    expect(usage.cacheWriteTokens).toBe(0)
    expect(usage.costInfo?.providerReportedZero).toBe(true)
    expect(usage.costInfo?.reports.some((item) => item.source === 'provider-list-price')).toBe(true)
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(false)
    expect(budget.snapshot().usage.costUnknown).toBe(false)
    expect(budget.snapshot().usage.effectiveCostCny).toBeGreaterThan(0)
  })

  it('U12 第六阶段真实响应结构回放（billing_source 非计费元数据）', () => {
    expect(OPENCODE_GO_STAGE6_USAGE_PROVENANCE.realFields.listCostUsd).toBe(0.0016314)
    const usage = parse(opencodeGoStage6Usage())
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(134)
    expect(usage.reasoningTokens).toBe(8)
    expect(usage.cacheReadTokens).toBe(0)
    expect(usage.providerExtensionMetadata?.map((item) => item.field)).toContain('usage.opencode.billing_source')
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(false)
    expect(budget.snapshot().usage.costUnknown).toBe(false)
  })

  it('U13 第十阶段真实宿主响应结构回放（cache_write_5m/1h 字段 + 数值诊断保存）', () => {
    expect(OPENCODE_GO_STAGE10_USAGE_PROVENANCE.realFields.promptTokens).toBe(10339)
    const usage = parse(opencodeGoStage10Usage({ cacheWrite5mTokens: 320, cacheWrite1hTokens: 128 }))
    expect(usage.unknownBillingItems).toBeUndefined()
    expect(usage.inputTokens).toBe(10339)
    expect(usage.outputTokens).toBe(96)
    expect(usage.cacheReadTokens).toBe(4096)
    expect(usage.reasoningTokens).toBe(8)
    expect(usage.cacheWriteTokens).toBe(448)
    expect(usage.cacheWrite5mTokens).toBe(320)
    expect(usage.cacheWrite1hTokens).toBe(128)
    expect(usage.meteringValues).toMatchObject({
      'usage.opencode.tokens.cache_write_5m': 320,
      'usage.opencode.tokens.cache_write_1h': 128,
      'usage.opencode.list_cost': 0.00201268,
      'usage.opencode.allowance': 0.00120761,
    })
    const record = recordFromUsage(usage)
    const expected =
      (5795 * 4 + 4096 * 1 + 320 * 5 + 128 * 8 + 88 * 16 + 8 * 16) / 1_000_000
    expect(estimateCostCny(record, DEFAULT_PRICING)).toBeCloseTo(expected, 6)
    const { settled, budget } = settleViaBudget(usage)
    expect(settled.stopped).toBe(false)
    expect(budget.snapshot().usage.costUnknown).toBe(false)
    const followup = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 12000, estimatedOutputTokens: 500 })
    expect(followup.allowed).toBe(true)
  })

  it('U14 工具后续请求正常继续（真实代理 + 严格预算 + 第十阶段响应）', async () => {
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
            usage: opencodeGoStage10Usage(),
          },
          0,
        )
        return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
      },
    })
    cleanups.push(() => server.stop(true))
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
    cleanups.push(() => proxy.stop())
    const send = async (kind: string) => {
      const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: traceHeaders(kind),
        body: chatRequest(),
      })
      expect(response.status).toBe(200)
      await response.text()
      expect(await proxy.waitForIdle(2000)).toBe(true)
    }
    await send('initial')
    await send('tool-followup')
    expect(hits).toBe(2)
    expect(gate.stats().blockedCount).toBe(0)
    expect(budget.stopped).toBe(false)
    expect(budget.snapshot().usage.unknownBillingRecordIds).toEqual([])
    const completed = diagnostics.filter((item) => item.outcome === 'completed')
    expect(completed.map((item) => item.requestKind)).toEqual(['initial', 'tool-followup'])
    expect(completed[0]?.meteringValues?.['usage.opencode.tokens.cache_write_5m']).toBe(320)
    expect(completed[0]?.cacheWrite5mTokens).toBe(320)
    expect(completed.every((item) => typeof item.budgetSettlementCny === 'number' && item.budgetSettlementCny > 0)).toBe(true)
  })

  it('U15 预算不足时上游不收到请求，并记录拒绝规则', async () => {
    let hits = 0
    const server = serveLocalHttp({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        hits += 1
        return new Response('unexpected', { status: 500 })
      },
    })
    cleanups.push(() => server.stop(true))
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 5,
        maxTokensPerTask: { input: 10, output: 10 },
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
    cleanups.push(() => proxy.stop())
    const response = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: traceHeaders('initial'),
      body: chatRequest(),
    })
    expect(response.status).toBe(429)
    await response.text()
    expect(hits).toBe(0)
    expect(gate.stats().upstreamRequestCount).toBe(0)
    expect(gate.stats().blockedCount).toBe(1)
    const rejected = diagnostics.find((item) => item.outcome === 'rejected-before-upstream')
    expect(rejected?.upstreamStatus).toBe(0)
    expect(rejected?.rejectionRule).toBe('TASK_TOKEN_LIMIT')
  })

  it('U16 未知费用报告不显示为零成本（评测报告与失败诊断口径）', async () => {
    const task = getTask('A1')
    const workspace = mkdtempSync(join(tmpdir(), 'nioma-stage11-u16-'))
    tempDirs.push(workspace)
    mkdirSync(join(workspace, 'src'), { recursive: true })
    mkdirSync(join(workspace, 'tests'), { recursive: true })
    writeFileSync(join(workspace, 'src/discount.ts'), task.initialFiles['src/discount.ts']!)
    writeFileSync(join(workspace, 'tests/discount-existing.test.ts'), task.initialFiles['tests/discount-existing.test.ts']!)
    writeFileSync(join(workspace, 'tsconfig.json'), task.initialFiles['tsconfig.json']!)
    const raw = opencodeGoStage10Usage()
    ;((raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>).cache_write_24h = 64
    const usage = parse(raw)
    const { budget } = settleViaBudget(usage)
    const evaluation = await evaluateTask(task, {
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
        usage: budget.recordsForTask('A1'),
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
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations: [evaluation],
      extras: { plannedTasks: 1, budget: budget.snapshot() },
    })
    const cost = report.costDistribution!
    expect(cost.costUnknown).toBe(true)
    expect(cost.effectiveDisplay).toContain('UNKNOWN')
    expect(cost.reportedDisplay).toContain('UNKNOWN')
    expect(cost.unknownFeeDisplay).toContain('UNKNOWN')
    const md = renderMarkdownReport(report)
    expect(md).not.toContain('Provider 报告实际扣费：¥0')
    expect(md).toContain('Provider 报告实际扣费：UNKNOWN')
    expect(md).toContain('未知费用：UNKNOWN')
    const failureSnapshot = tokenBudgetFromSnapshot(budget)
    expect(failureSnapshot.settledCny).toBe('UNKNOWN')
    expect(failureSnapshot.providerMeteredCostCny).toBe('UNKNOWN')
    expect(failureSnapshot.localEstimatedCostCny).toBe('UNKNOWN')
    expect(failureSnapshot.unknownCost).toBe('YES')
  })

  it('U17 Bash 失败诊断完整性（命令类别/退出码/stderr/时长/超时/截断）', () => {
    const complete = buildToolExecutionDiagnostic({
      name: 'bash',
      success: false,
      durationMs: 53,
      status: 'error',
      input: { command: 'bun test tests' },
      output:
        'tests/discount-existing.test.ts:\nerror: expect(received).toBe(expected)\nCommand exited with code 1\nCOMMAND_FAILED',
      execution: { exitCode: 1, timedOut: false, cancelled: false, terminationSignal: null },
    })
    expect(complete.commandCategory).toBe('test-run')
    expect(complete.commandExecutable).toBe('bun')
    expect(complete.exitCode).toBe(1)
    expect(complete.durationMs).toBe(53)
    expect(complete.timedOut).toBe(false)
    expect(complete.cancelled).toBe(false)
    expect(complete.errorCode).toBe('COMMAND_FAILED')
    expect(complete.stderrSummary).toContain('error: expect')
    expect(complete.errorSummary).toContain('error: expect')
    expect(complete.failureAttribution).toBe('execution-result')
    expect(complete.evidenceCompleteness).toBe('complete')

    const longOutput = `total 8\ndrwx------ src\ntests\n${'out\n'.repeat(120)}`
    const truncated = buildToolExecutionDiagnostic({
      name: 'bash',
      success: false,
      durationMs: 53,
      status: 'error',
      output: `${longOutput.slice(0, 2000)}…`,
      execution: { exitCode: 1, timedOut: false },
    })
    expect(truncated.outputTruncated).toBe(true)
    expect(truncated.exitCode).toBe(1)
    expect(truncated.durationMs).toBe(53)
    expect(truncated.commandCategory).toBe('unknown')
    expect(truncated.evidenceCompleteness).toBe('partial')

    const timeout = buildToolExecutionDiagnostic({
      name: 'bash',
      success: false,
      durationMs: 60000,
      status: 'error',
      input: { command: 'ls -la && bun test' },
      output: 'Command timed out',
      execution: { exitCode: null, timedOut: true, cancelled: false },
    })
    expect(timeout.commandCategory).toBe('compound')
    expect(timeout.compoundCommand).toBe(true)
    expect(timeout.timedOut).toBe(true)
    expect(timeout.errorCode).toBe('COMMAND_TIMEOUT')
  })

  it('U18 其他 Provider（OpenAI/Anthropic 兼容）行为无回归', () => {
    const openai = parse({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })
    expect(openai.unknownBillingItems).toBeUndefined()
    expect(openai.cacheReadTokens).toBe(0)
    expect(openai.cacheWriteTokens).toBe(0)
    expect(openai.costInfo?.reports).toEqual([])

    const anthropic = parse({
      input_tokens: 50,
      output_tokens: 10,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
    })
    expect(anthropic.cacheReadTokens).toBe(20)
    expect(anthropic.cacheWriteTokens).toBe(5)
    expect(anthropic.unknownBillingItems).toBeUndefined()

    const extra = extractUsageFromObject(
      { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, audio_tokens: 2 } },
      0,
      { provider: 'openai-compatible' },
    )!
    expect(extra.unknownBillingItems).toContain('unclassified-usage:audio_tokens')
    expect(extra.unknownBillingDiagnostics?.find((item) => item.path === 'usage.audio_tokens')?.numericValue).toBe(2)

    const opencode = parse(opencodeGoStage4Usage())
    expect(opencode.unknownBillingItems).toBeUndefined()
  })

  it('U19（补充）缓存读/写与推理 Token 不重复累计且费用估算单调递增', () => {
    const base = opencodeGoStage10Usage({ cacheWrite5mTokens: null, cacheWrite1hTokens: null })
    const usage0 = parse(base)
    const cost0 = estimateCostCny(recordFromUsage(usage0), DEFAULT_PRICING)!
    const raw5m = opencodeGoStage10Usage({ cacheWrite5mTokens: 256, cacheWrite1hTokens: null })
    const usage5m = parse(raw5m)
    const cost5m = estimateCostCny(recordFromUsage(usage5m), DEFAULT_PRICING)!
    expect(cost5m).toBeGreaterThan(cost0)
    const raw1h = opencodeGoStage10Usage({ cacheWrite5mTokens: null, cacheWrite1hTokens: 256 })
    const usage1h = parse(raw1h)
    const cost1h = estimateCostCny(recordFromUsage(usage1h), DEFAULT_PRICING)!
    // 同样 256 Token，1h TTL 费率高于 5m TTL，不能被低估。
    expect(cost1h).toBeGreaterThan(cost5m)
  })

  it('U20（补充）44000 输入预算下保守预占提前阻断 4 次请求的量化分析', () => {
    const diagnostics: RequestDiagnostic[] = [
      {
        requestId: 'r1',
        localRequestId: 'p1',
        sequence: 1,
        requestKind: 'initial',
        startedAt: 1,
        estimatedInputTokens: 14185,
        estimatedOutputTokens: 4096,
        inputTokens: 10339,
        outputTokens: 96,
        outcome: 'completed',
        budgetSettlementCny: 0.031436,
      },
      {
        requestId: 'r2',
        localRequestId: 'p2',
        sequence: 2,
        requestKind: 'tool-followup',
        startedAt: 2,
        estimatedInputTokens: 14649,
        estimatedOutputTokens: 4096,
        inputTokens: 10612,
        outputTokens: 120,
        outcome: 'completed',
        budgetSettlementCny: 0.032592,
      },
      {
        requestId: 'r3',
        localRequestId: 'p3',
        sequence: 3,
        requestKind: 'tool-followup',
        startedAt: 3,
        estimatedInputTokens: 14924,
        estimatedOutputTokens: 4096,
        inputTokens: 10798,
        outputTokens: 84,
        outcome: 'completed',
        budgetSettlementCny: 0.032248,
      },
      {
        requestId: 'p4',
        localRequestId: 'p4',
        sequence: 4,
        requestKind: 'tool-followup',
        startedAt: 4,
        estimatedInputTokens: 15223,
        estimatedOutputTokens: 4096,
        outcome: 'rejected-before-upstream',
        rejectionRule: 'TASK_TOKEN_LIMIT',
        rejectionReason: '任务 A1 输入 Token 将超过单任务上限（已用 31749 + 在途 0 + 本次 15223 > 44000）',
      },
    ]
    const analysis = analyzeStage11Budget({
      diagnostics,
      plannedRequests: 4,
      maxTotalInputTokens: 44000,
      maxRequests: 5,
      upstreamRequests: 3,
      budgetRejections: 1,
      settledInputTokens: 31749,
      budgetStopCode: 'TASK_TOKEN_LIMIT',
    })
    expect(analysis.blockedAtRequest).toBe(4)
    expect(analysis.requiredInputBudgetForPlanned).toBe(46972)
    expect(analysis.fitsActualOnly).toBe(true)
    expect(analysis.fitsWithConservativeReservation).toBe(false)
    expect(analysis.reservationOverestimateRatio).toBeCloseTo(1.378, 2)
    expect(analysis.diagnosis).toContain('TASK_TOKEN_LIMIT')
    expect(analysis.followUpAdjustmentPlan.length).toBeGreaterThan(0)
    expect(analysis.followUpAdjustmentPlan.join(' ')).toContain('不得在本轮直接提高预算上限')
  })
})
