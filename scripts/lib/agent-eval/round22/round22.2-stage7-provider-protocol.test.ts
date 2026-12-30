/**
 * Round 22.2 第七阶段：Provider usage 字段分类、版本兼容与协议边界回归。
 *
 * 覆盖：
 * - 七类字段分类（标准 Token / 费用金额 / 订阅额度 / 缓存计量 / 推理 Token /
 *   已确认非计费元数据 / 未知潜在计费）与协议版本表；
 * - billing_source 合法字符串、空值、异常结构、未知字段任意类型；
 * - 未知字段诊断包含路径、数据类型与拦截依据（不落原始值）；
 * - SSE 分片、重复 usage、嵌套扩展、缺失字段；
 * - 其他 Provider 行为不回归。
 */
import { describe, expect, it } from 'vitest'
import {
  OPENCODE_GO_USAGE_FIELD_REGISTRY,
  ResponseUsageCollector,
  extractUsageFromObject,
} from './usage-capture'
import {
  OPENCODE_GO_USAGE_SCHEMA,
  PROVIDER_USAGE_FIELD_CATEGORIES,
  classifyProviderUsageField,
  listOpenCodeUsageFieldCategories,
  resolveProviderUsageSchema,
} from './provider-usage-schema'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'

function fixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...opencodeGoA1SyntheticUsage({ billingSource: 'allowance' }), ...overrides }
}

describe('Round 22.2 第七阶段：Provider 字段分类与版本兼容', () => {
  it('七类字段分类完整且 OpenCode Go 协议字段逐项归类', () => {
    expect(PROVIDER_USAGE_FIELD_CATEGORIES).toEqual([
      'standard-token-metering',
      'cost-amount',
      'subscription-allowance',
      'cache-metering',
      'reasoning-token',
      'confirmed-non-billing-metadata',
      'unknown-potentially-billing',
    ])
    const categorized = listOpenCodeUsageFieldCategories()
    expect(categorized['standard-token-metering']).toEqual(
      expect.arrayContaining(['usage.opencode.tokens.input', 'usage.opencode.tokens.output']),
    )
    expect(categorized['cost-amount']).toContain('usage.opencode.list_cost')
    expect(categorized['subscription-allowance']).toContain('usage.opencode.allowance')
    expect(categorized['cache-metering']).toEqual(
      expect.arrayContaining([
        'usage.opencode.tokens.cache_read',
        'usage.opencode.tokens.cache_write',
        'usage.opencode.tokens.cache_write_5m',
        'usage.opencode.tokens.cache_write_1h',
      ]),
    )
    expect(categorized['reasoning-token']).toContain('usage.opencode.tokens.reasoning')
    expect(categorized['confirmed-non-billing-metadata']).toContain('usage.opencode.billing_source')
    // 未知类没有预注册字段，未知只能来自运行时未登记字段（不忽略整个命名空间）。
    expect(categorized['unknown-potentially-billing']).toEqual([])

    // 版本兼容机制：v2 继承 v1 并新增 billing_source；未注册字段不会因版本升级被放行。
    expect(OPENCODE_GO_USAGE_SCHEMA.currentRevision).toBe(3)
    expect(OPENCODE_GO_USAGE_SCHEMA.unknownNamespacePolicy).toBe('strict-per-field')
    expect(OPENCODE_GO_USAGE_SCHEMA.revisions.map((item) => item.revision)).toEqual([1, 2, 3])
    const v1Fields = OPENCODE_GO_USAGE_SCHEMA.revisions[0]!.fields.map((item) => item.field)
    expect(v1Fields).not.toContain('usage.opencode.billing_source')
    expect(OPENCODE_GO_USAGE_SCHEMA.revisions[1]!.fields.map((item) => item.field)).toEqual(
      expect.arrayContaining([...v1Fields, 'usage.opencode.billing_source']),
    )
    expect(OPENCODE_GO_USAGE_SCHEMA.revisions[2]!.fields.map((item) => item.field)).toEqual(
      expect.arrayContaining([
        ...v1Fields,
        'usage.opencode.billing_source',
        'usage.opencode.tokens.cache_write_5m',
        'usage.opencode.tokens.cache_write_1h',
      ]),
    )
    expect(resolveProviderUsageSchema('opencode-go')?.providerScope).toBe('opencode-go')
    expect(resolveProviderUsageSchema('openai-compatible')).toBeNull()
    expect(classifyProviderUsageField('opencode-go', 'opencode.billing_source')?.category).toBe(
      'confirmed-non-billing-metadata',
    )
    expect(classifyProviderUsageField('opencode-go', 'opencode.mystery_fee')).toBeNull()
    expect(OPENCODE_GO_USAGE_FIELD_REGISTRY.every((item) => typeof item.category === 'string')).toBe(true)
  })

  it('billing_source：合法字符串记录元数据，空值按缺失，异常类型严格拦截并保留诊断', () => {
    const valid = extractUsageFromObject({ usage: fixture() }, 0, { provider: 'opencode-go' })!
    expect(valid.unknownBillingItems).toBeUndefined()
    expect(valid.providerExtensionMetadata?.find((item) => item.field === 'usage.opencode.billing_source')?.category).toBe(
      'confirmed-non-billing-metadata',
    )
    expect(valid.inputTokens).toBe(10340)
    expect(valid.outputTokens).toBe(88)
    expect(valid.costInfo?.allowance?.consumed).toBe(true)

    for (const absent of [null, undefined]) {
      const raw = fixture()
      ;(raw.opencode as Record<string, unknown>).billing_source = absent
      const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
      expect(usage.unknownBillingItems).toBeUndefined()
      expect(usage.providerExtensionMetadata?.map((item) => item.field)).not.toContain('usage.opencode.billing_source')
    }

    const malformedCases: Array<[unknown, string]> = [
      ['   ', 'string'],
      [1, 'number'],
      [true, 'boolean'],
      [{ amount: 1 }, 'object'],
      [['allowance'], 'array'],
    ]
    for (const [value, expectedType] of malformedCases) {
      const raw = fixture()
      ;(raw.opencode as Record<string, unknown>).billing_source = value
      const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
      expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.billing_source')
      const diagnostic = usage.unknownBillingDiagnostics?.find(
        (item) => item.path === 'usage.opencode.billing_source',
      )
      expect(diagnostic).toBeDefined()
      expect(diagnostic?.valueType).toBe(expectedType)
      expect(diagnostic?.category).toBe('confirmed-non-billing-metadata')
      expect(diagnostic?.basis).toContain('严格预算模式')
      expect(diagnostic?.schemaScope).toBe('opencode-go@rev3')
      // 诊断不落原始值
      expect(JSON.stringify(diagnostic)).not.toContain('allowance')
    }
  })

  it('未知 opencode 字段不限类型一律严格拦截（不能按类型猜测是否计费）', () => {
    const cases: Array<[unknown, string]> = [
      [0, 'number'],
      [-1, 'number'],
      [1.5, 'number'],
      ['subscription', 'string'],
      ['', 'string'],
      [true, 'boolean'],
      [null, 'null'],
      [{ nested: { amount: 2 } }, 'object'],
      [['x'], 'array'],
    ]
    for (const [value, expectedType] of cases) {
      const raw = fixture()
      ;(raw.opencode as Record<string, unknown>).mystery_field = value
      const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
      expect(usage.unknownBillingItems).toContain('unclassified-usage:opencode.mystery_field')
      const diagnostic = usage.unknownBillingDiagnostics?.find((item) => item.path === 'usage.opencode.mystery_field')
      expect(diagnostic?.valueType).toBe(expectedType)
      expect(diagnostic?.category).toBe('unknown-potentially-billing')
      expect(diagnostic?.basis).toContain('未在 opencode-go usage 协议字段分类注册表登记')
      expect(diagnostic?.marker).toBe('unclassified-usage:opencode.mystery_field')
    }
  })

  it('嵌套扩展与 tokens 子字段：已注册按语义解析，未注册逐路径拦截', () => {
    const raw = fixture()
    const tokens = (raw.opencode as Record<string, unknown>).tokens as Record<string, unknown>
    tokens.nested = { inner_fee: 3 }
    const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })!
    expect(usage.unknownBillingItems).toEqual(
      expect.arrayContaining([
        'unclassified-usage:opencode.tokens.nested',
        'unclassified-usage:opencode.tokens.nested.inner_fee',
      ]),
    )
    const diag = usage.unknownBillingDiagnostics?.find(
      (item) => item.path === 'usage.opencode.tokens.nested.inner_fee',
    )
    expect(diag?.valueType).toBe('number')
    expect(diag?.basis).toContain('嵌套属性')
    // Token 标准口径不因异常扩展改变
    expect(usage.inputTokens).toBe(10340)
    expect(usage.outputTokens).toBe(88)

    // tokens 本身不是对象：严格拦截且不丢失标准 Token
    const badTokens = fixture()
    ;(badTokens.opencode as Record<string, unknown>).tokens = 'invalid'
    const badUsage = extractUsageFromObject({ usage: badTokens }, 0, { provider: 'opencode-go' })!
    expect(badUsage.unknownBillingItems).toContain('unclassified-usage:opencode.tokens')
    expect(badUsage.unknownBillingDiagnostics?.find((item) => item.path === 'usage.opencode.tokens')?.valueType).toBe(
      'string',
    )
    expect(badUsage.inputTokens).toBe(10340)

    // opencode 命名空间不是对象：严格拦截
    const nonObject = extractUsageFromObject({ usage: { ...opencodeGoA1SyntheticUsage(), opencode: 'oops' } }, 0, {
      provider: 'opencode-go',
    })!
    expect(nonObject.unknownBillingItems).toContain('unclassified-usage:opencode（非对象扩展字段）')
  })

  it('缺失字段与部分 usage 保持严格预算保护，不把缺失当 0 费用放行', () => {
    // 缺少 opencode 扩展：标准字段仍可解析，无未知计费
    const standardOnly = extractUsageFromObject(
      { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cost_cny: 0.01 } },
      0,
      { provider: 'opencode-go' },
    )!
    expect(standardOnly.unknownBillingItems).toBeUndefined()
    expect(standardOnly.inputTokens).toBe(100)
    expect(standardOnly.outputTokens).toBe(20)

    // 只有 prompt_tokens（缺失输出计量）：返回 null，由预算按缺失保守结算（不按 0 放行）
    expect(extractUsageFromObject({ usage: { prompt_tokens: 100 } }, 0, { provider: 'opencode-go' })).toBeNull()
    // 只有 total_tokens：标记未知计费并提供诊断
    const totalOnly = extractUsageFromObject(
      { usage: { total_tokens: 500 }, opencode: undefined },
      0,
      { provider: 'opencode-go' },
    )!
    expect(totalOnly.unknownBillingItems).toContain('usage-total-tokens-only')
    expect(totalOnly.unknownBillingDiagnostics?.[0]?.path).toBe('usage.total_tokens')
    expect(totalOnly.unknownBillingDiagnostics?.[0]?.category).toBe('metering')
  })

  it('SSE 分片与重复 usage 分片：Token/费用/元数据/诊断正确合并且不重复累计', () => {
    const collector = new ResponseUsageCollector({ usageContext: { provider: 'opencode-go' } })
    const usagePayload = fixture()
    // 重复出现两条 usage（相同值）；另外再发一条带未知字段的 usage 分片
    const withUnknown = fixture()
    ;(withUnknown.opencode as Record<string, unknown>).mystery_fee = 1
    const sse = [
      'data: ' + JSON.stringify({ id: 'chatcmpl-stage7', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] }),
      '',
      'data: ' + JSON.stringify({ id: 'chatcmpl-stage7', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: usagePayload }),
      '',
      'data: ' + JSON.stringify({ id: 'chatcmpl-stage7', choices: [], usage: usagePayload }),
      '',
      'data: ' + JSON.stringify({ id: 'chatcmpl-stage7', choices: [], usage: withUnknown }),
      '',
      'data: [DONE]',
      '',
    ].join('\n')
    // 按任意字符边界切分
    for (let index = 0; index < sse.length; index += 13) {
      collector.feed(sse.slice(index, index + 13))
    }
    const final = collector.finish()
    expect(final.usage?.inputTokens).toBe(10340)
    expect(final.usage?.outputTokens).toBe(88)
    expect(final.usage?.cacheReadTokens).toBe(512)
    expect(final.usage?.reasoningTokens).toBe(8)
    expect(final.usage?.costInfo?.reports.find((item) => item.field === 'usage.opencode.list_cost')?.amount).toBeCloseTo(
      0.003057,
      9,
    )
    expect(final.usage?.costInfo?.allowance?.amount).toBeCloseTo(0.003057, 9)
    expect(final.usage?.providerExtensionMetadata?.filter((item) => item.field === 'usage.opencode.billing_source')).toHaveLength(1)
    expect(final.usage?.unknownBillingItems).toEqual(['unclassified-usage:opencode.mystery_fee'])
    expect(final.usage?.unknownBillingDiagnostics).toHaveLength(1)
    expect(final.usage?.unknownBillingDiagnostics?.[0]?.path).toBe('usage.opencode.mystery_fee')
  })

  it('其他 Provider 原有行为保持兼容（标准字段、Anthropic 缓存、未知数值仍拦截）', () => {
    const openai = extractUsageFromObject({
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    })!
    expect(openai.inputTokens).toBe(100)
    expect(openai.outputTokens).toBe(20)
    expect(openai.unknownBillingItems).toBeUndefined()

    const anthropic = extractUsageFromObject({
      usage: { input_tokens: 50, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
    })!
    expect(anthropic.cacheReadTokens).toBe(20)
    expect(anthropic.cacheWriteTokens).toBe(5)

    const extra = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, audio_tokens: 2 },
    })!
    expect(extra.unknownBillingItems).toContain('unclassified-usage:audio_tokens')
    expect(extra.unknownBillingDiagnostics?.find((item) => item.path === 'usage.audio_tokens')?.valueType).toBe('number')
    expect(extra.unknownBillingDiagnostics?.[0]?.basis).toContain('未在标准 usage 字段表登记')

    // 其他 Provider 的未知字符串元数据保持原有兼容（不被误判为费用）
    const otherMeta = extractUsageFromObject({
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, service_tier: 'default' },
    })!
    expect(otherMeta.unknownBillingItems).toBeUndefined()
  })
})
