/**
 * OpenCode Go usage 合成夹具（Round 22.2 第五阶段）。
 *
 * 数据来源与可信程度：
 * - 字段结构来自 Round 22.2 第四阶段真实 A1 响应（脱敏证据：raw/round22.2-stage4-a1-real-run/task-A1.json
 *   记录到 usage.opencode.list_cost / allowance / tokens.{input,output,reasoning,cache_read} 字段名）；
 * - 标准 Token 数值来自该真实记录：输入 10340、输出 88、缓存读 512、推理 8；
 * - 原始响应 body 未持久化，opencode.list_cost / opencode.allowance / opencode.tokens.* 的具体数值
 *   不可回读，因此这里的数值为**合成夹具值**（明确标注为 synthetic，不得当作真实响应值）；
 * - opencode.list_cost / allowance 的单位语义基于 OpenCode 公开 USD 定价与 Go 订阅额度推断，
 *   可信度为 inferred/unverified，详见 usage-capture.ts 的 OPENCODE_GO_USAGE_FIELD_REGISTRY。
 */
export const OPENCODE_GO_A1_USAGE_FIXTURE_PROVENANCE = {
  origin: 'synthetic-fixture-from-redacted-real-field-structure',
  realEvidence: 'raw/round22.2-stage4-a1-real-run/task-A1.json（字段结构与标准 Token 数值）',
  syntheticFields: [
    'opencode.list_cost',
    'opencode.allowance',
    'opencode.tokens.input',
    'opencode.tokens.output',
    'opencode.tokens.cache_read',
  ],
  note: 'opencode.* 数值为合成值，不代表真实 A1 响应的实际数值；不得在报告中写成真实观测值。',
} as const

/** 与真实 A1 响应字段结构一致的合成 usage（标准 + OpenCode 扩展 + provider cost=0）。 */
export function opencodeGoA1SyntheticUsage(options: {
  /** 合成标价成本（USD/request），默认 0.003057（高峰 ×2 列表价近似）。 */
  listCostUsd?: number
  /** 合成订阅额度数值（非真实值，仅用于表示存在额度消耗）。 */
  allowance?: number
  /** 合成 provider 报告费用（默认 0，模拟真实运行中 provider 返回 cost=0）。 */
  providerCost?: number
  /** 合成 billing_source 元数据（Round 22.2 第六阶段真实 A1 响应出现该字段名；字段值未持久化，传入值为合成）。 */
  billingSource?: string
  promptTokens?: number
  completionTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
} = {}): Record<string, unknown> {
  const prompt = options.promptTokens ?? 10340
  const completion = options.completionTokens ?? 88
  const cacheRead = options.cacheReadTokens ?? 512
  const reasoning = options.reasoningTokens ?? 8
  const listCost = options.listCostUsd ?? 0.003057
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cacheRead },
    completion_tokens_details: { reasoning_tokens: reasoning },
    cost: options.providerCost ?? 0,
    opencode: {
      list_cost: listCost,
      allowance: options.allowance ?? listCost,
      tokens: {
        input: Math.max(0, prompt - cacheRead),
        output: Math.max(0, completion - reasoning),
        reasoning,
        cache_read: cacheRead,
      },
      ...(options.billingSource ? { billing_source: options.billingSource } : {}),
    },
  }
}
