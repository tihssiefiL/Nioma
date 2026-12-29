/**
 * 请求级预算闸门：把 Recording Proxy / Mock Provider 的请求前检查与请求后结算
 * 统一接到 BudgetController（同一套估算、预占、结算逻辑，供运行器与离线集成测试复用）。
 */
import type { BudgetController } from './budget'
import {
  DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
  estimateRequestInputTokens,
  resolveRequestOutputLimit,
} from './token-estimate'

export interface BudgetGateRequestInfo {
  bodyText: string
  body: Record<string, unknown> | null
  /** 请求路径（用于识别 OpenAI/Anthropic 协议；缺失时按请求体形状推断）。 */
  path?: string
}

export interface BudgetGateUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  providerCostCny?: number
  providerRequestId?: string
  unknownBillingItems?: string[]
}

export interface BudgetGateCompletionInfo {
  reservationId?: string
  usage: BudgetGateUsage | null
  outcome?: 'completed' | 'error' | 'cancelled' | 'aborted' | 'timeout'
  providerRequestId?: string
  error?: string
}

export interface BudgetGate {
  beforeRequest(info: BudgetGateRequestInfo): {
    allowed: boolean
    reason?: string
    reservationId?: string
  }
  onRequestComplete(info: BudgetGateCompletionInfo): void
  stats(): {
    requestCount: number
    blockedCount: number
    modelMismatchCount: number
    lastBlockReason?: string
    lastSettlementStopReason?: string
    lastTaskStopped?: string
    estimateUnreliableCount: number
  }
  outputTokenCap: number
}

export function createBudgetGate(
  budget: BudgetController,
  options: {
    taskId: string
    agentId?: string
    ownership?: 'main' | 'parent' | 'child' | 'retry'
    maxOutputTokensPerRequest?: number
    /** 预检确定的模型 ID：实际请求体里的 model 必须与它完全一致，否则拒绝转发。 */
    expectedModelId?: string
  },
): BudgetGate {
  const configuredOutputCap =
    options.maxOutputTokensPerRequest ??
    budget.limits.maxOutputTokensPerRequest ??
    DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST
  const outputTokenCap =
    Number.isFinite(configuredOutputCap) && configuredOutputCap >= 1
      ? Math.floor(configuredOutputCap)
      : DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST
  let requestCount = 0
  let blockedCount = 0
  let modelMismatchCount = 0
  let lastBlockReason: string | undefined
  let lastSettlementStopReason: string | undefined
  let lastTaskStopped: string | undefined
  let estimateUnreliableCount = 0

  return {
    outputTokenCap,
    beforeRequest(info) {
      const rejectBeforeUpstream = (reason: string): { allowed: boolean; reason: string } => {
        blockedCount += 1
        lastBlockReason = reason
        return { allowed: false, reason }
      }
      const expectedModelId = options.expectedModelId?.trim()
      if (expectedModelId) {
        const actualModel =
          info.body && typeof info.body === 'object' && typeof info.body.model === 'string'
            ? info.body.model.trim()
            : null
        if (actualModel !== expectedModelId) {
          modelMismatchCount += 1
          return rejectBeforeUpstream(
            `模型与预检不一致：请求模型=${actualModel ?? '缺失'}，预检模型=${expectedModelId}；严格模式禁止未经预算确认的模型回退，已拒绝转发（上游请求数 0）`,
          )
        }
      }
      const estimate = estimateRequestInputTokens(info.body, info.bodyText, info.path)
      if (!estimate.reliable) estimateUnreliableCount += 1
      const outputLimit = resolveRequestOutputLimit(info.body, outputTokenCap, info.path)
      if (!outputLimit.valid) {
        return rejectBeforeUpstream(`无效的输出上限/候选配置：${outputLimit.reason ?? '未知原因'}`)
      }
      if (outputLimit.candidates > 1) {
        return rejectBeforeUpstream(
          `不支持多候选输出请求（候选数 ${outputLimit.candidates}）：首批真实评测仅接受单候选输出，拒绝转发以避免输出费用超过预占`,
        )
      }
      const decision = budget.reserveRequest({
        taskId: options.taskId,
        agentId: options.agentId ?? 'main',
        ownership: options.ownership ?? 'main',
        estimatedInputTokens: estimate.tokens,
        estimatedOutputTokens: outputLimit.tokens,
        reliable: estimate.reliable && outputLimit.valid,
        ...(estimate.reason ? { estimateReason: estimate.reason } : {}),
      })
      if (!decision.allowed) {
        blockedCount += 1
        lastBlockReason = decision.reason ?? decision.code
        return { allowed: false, reason: lastBlockReason }
      }
      requestCount += 1
      return decision.reservationId ? { allowed: true, reservationId: decision.reservationId } : { allowed: true }
    },
    onRequestComplete(info) {
      if (!info.reservationId) return
      const usage = info.usage
      const result = budget.settleRequest(info.reservationId, {
        ...(usage
          ? {
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens ?? 0,
                cacheWriteTokens: usage.cacheWriteTokens ?? 0,
                reasoningTokens: usage.reasoningTokens ?? 0,
                ...(usage.providerCostCny !== undefined ? { providerCostCny: usage.providerCostCny } : {}),
                ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
                ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
              },
              usageReported: true,
            }
          : { usage: null, usageReported: false }),
        ...(info.outcome ? { outcome: info.outcome } : {}),
        ...(info.providerRequestId ? { providerRequestId: info.providerRequestId } : {}),
        ...(info.error ? { error: info.error } : {}),
      })
      if (result.reason) lastSettlementStopReason = result.reason
      if (result.taskStopped) lastTaskStopped = result.taskStopped
    },
    stats() {
      return {
        requestCount,
        blockedCount,
        modelMismatchCount,
        ...(lastBlockReason ? { lastBlockReason } : {}),
        ...(lastSettlementStopReason ? { lastSettlementStopReason } : {}),
        ...(lastTaskStopped ? { lastTaskStopped } : {}),
        estimateUnreliableCount,
      }
    },
  }
}
