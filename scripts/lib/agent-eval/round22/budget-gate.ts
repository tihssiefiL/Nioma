/**
 * 请求级预算闸门：把 Recording Proxy / Mock Provider 的请求前检查与请求后结算
 * 统一接到 BudgetController（同一套估算、预占、结算逻辑，供运行器与离线集成测试复用）。
 *
 * Round 22.2 第二阶段：
 * - 严格评测通过 `x-nioma-eval-*` 追踪头区分主请求 / 工具后正常请求 / 自动继续 / 子 Agent / 重试；
 * - 重试请求不再默认计入 main：必须通过 BudgetController.consumeRetry() 并被标记为 retry；
 * - 缺少可验证来源标记时标记 unknown（严格模式下直接拒绝转发），不伪造零重试结论；
 * - 统计代理收到的请求数、实际转发上游数、预算拒绝数与重试/未知计数。
 */
import { recordCostCny, type BudgetController } from './budget'
import { computeWorstCaseRequestCostCny } from './pricing'
import {
  DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
  estimateRequestInputTokens,
  resolveRequestOutputLimit,
} from './token-estimate'
import {
  isRetryRequestKind,
  parseEvalRequestTrace,
  retryKindFromTracedRequest,
  type EvalRequestTrace,
} from '../../../../apps/desktop/src/main/services/eval-request-trace'

export interface BudgetGateRequestInfo {
  bodyText: string
  body: Record<string, unknown> | null
  /** 请求路径（用于识别 OpenAI/Anthropic 协议；缺失时按请求体形状推断）。 */
  path?: string
  /** 评测运行时写入的请求来源追踪头（只包含 x-nioma-eval-*）。 */
  traceHeaders?: Record<string, string>
}

export interface BudgetGateUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens?: number
  meteringValues?: Record<string, number>
  providerCostCny?: number
  providerRequestId?: string
  unknownBillingItems?: string[]
  unknownBillingDiagnostics?: import('./types').UnknownBillingDiagnostic[]
  /** 结构化费用/单位/订阅额度信息（Round 22.2 第五阶段）。 */
  costInfo?: import('./types').UsageCostInfo
  partialUsage?: boolean
}

export interface BudgetGateCompletionInfo {
  reservationId?: string
  usage: BudgetGateUsage | null
  outcome?: 'completed' | 'error' | 'cancelled' | 'aborted' | 'timeout'
  providerRequestId?: string
  error?: string
}

/** 结算结果摘要（供执行观测诊断记录预占/结算金额与停止规则）。 */
export interface BudgetGateSettlementOutcome {
  settledCostCny: number | null
  reservedCostCny?: number | null
  usageMissing?: boolean
  stopReason?: string
  code?: string
  taskStopped?: string
  costBasis?: string
  localEstimatedCostCny?: number | null
  providerReportedCostCny?: number | null
  providerListCostCny?: number | null
}

export interface BudgetGateStats {
  /** 通过预算闸门并实际转发到上游（或 Mock 响应）的请求数。 */
  requestCount: number
  /** 代理收到的全部请求数（含被拒绝、模型不一致、重试拒绝）。 */
  receivedCount: number
  /** 实际转发上游请求数（与 requestCount 一致，单独命名便于报告）。 */
  upstreamRequestCount: number
  blockedCount: number
  retryRequestCount: number
  retryBlockedCount: number
  unknownRequestCount: number
  modelMismatchCount: number
  byRequestKind: Record<string, number>
  byRetryKind: Record<string, number>
  lastBlockReason?: string
  lastBlockCode?: string
  lastSettlementStopReason?: string
  lastTaskStopped?: string
  estimateUnreliableCount: number
}

export interface BudgetGate {
  beforeRequest(info: BudgetGateRequestInfo): {
    allowed: boolean
    reason?: string
    code?: string
    reservationId?: string
    reservedCostCny?: number | null
    /** 统一费用上界计算结果（与预算预占使用同一函数）。 */
    estimatedCostUpperBoundCny?: number | null
    requestKind?: string
  }
  onRequestComplete(info: BudgetGateCompletionInfo): BudgetGateSettlementOutcome | undefined
  stats(): BudgetGateStats
  outputTokenCap: number
}

export function createBudgetGate(
  budget: BudgetController,
  options: {
    taskId: string
    agentId?: string
    ownership?: 'main' | 'parent' | 'child' | 'retry' | 'unknown'
    maxOutputTokensPerRequest?: number
    /** 预检确定的模型 ID：实际请求体里的 model 必须与它完全一致，否则拒绝转发。 */
    expectedModelId?: string
    /** 严格评测：要求每个请求都带可验证来源追踪头；缺失时标记 unknown 并拒绝转发。 */
    requireRequestTrace?: boolean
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
  let receivedCount = 0
  let blockedCount = 0
  let retryRequestCount = 0
  let retryBlockedCount = 0
  let unknownRequestCount = 0
  let modelMismatchCount = 0
  const byRequestKind: Record<string, number> = {}
  const byRetryKind: Record<string, number> = {}
  let lastBlockReason: string | undefined
  let lastBlockCode: string | undefined
  let lastSettlementStopReason: string | undefined
  let lastTaskStopped: string | undefined
  let estimateUnreliableCount = 0

  return {
    outputTokenCap,
    beforeRequest(info) {
      receivedCount += 1
      const rejectBeforeUpstream = (
        reason: string,
        code = 'BUDGET_GATE_REJECTED',
        estimate?: { estimatedInputTokens?: number; estimatedOutputTokens?: number },
      ): {
        allowed: boolean
        reason: string
        code: string
        estimatedInputTokens?: number
        estimatedOutputTokens?: number
      } => {
        blockedCount += 1
        lastBlockReason = reason
        lastBlockCode = code
        return {
          allowed: false,
          reason,
          code,
          ...(estimate?.estimatedInputTokens !== undefined
            ? { estimatedInputTokens: estimate.estimatedInputTokens }
            : {}),
          ...(estimate?.estimatedOutputTokens !== undefined
            ? { estimatedOutputTokens: estimate.estimatedOutputTokens }
            : {}),
        }
      }

      const trace: EvalRequestTrace | null = parseEvalRequestTrace(info.traceHeaders)
      let ownership: 'main' | 'parent' | 'child' | 'retry' | 'unknown' = options.ownership ?? 'main'
      let agentId = options.agentId ?? 'main'
      let requestKind = 'unknown'
      let retryKind: string | undefined
      let traceMissing = false

      if (trace) {
        requestKind = trace.kind
        if (trace.agentId) agentId = trace.agentId
        const detectedRetry = retryKindFromTracedRequest(trace)
        if (isRetryRequestKind(trace.kind) || detectedRetry) {
          retryKind = detectedRetry ?? 'unknown'
          ownership = 'retry'
          requestKind = retryKind
        } else if (trace.ownership === 'child') {
          ownership = 'child'
        } else if (options.ownership !== 'parent' && options.ownership !== 'child') {
          ownership = 'main'
        }
      } else if (options.requireRequestTrace) {
        traceMissing = true
        ownership = 'unknown'
        requestKind = 'unknown'
      }

      byRequestKind[requestKind] = (byRequestKind[requestKind] ?? 0) + 1
      if (requestKind === 'unknown' || ownership === 'unknown') unknownRequestCount += 1
      if (retryKind) {
        retryRequestCount += 1
        byRetryKind[retryKind] = (byRetryKind[retryKind] ?? 0) + 1
      }
      const requestTraceIntent = trace?.intent

      if (traceMissing) {
        return rejectBeforeUpstream(
          '请求缺少可验证的来源追踪标记（unknown）：严格评测无法确认它不是隐式重试，拒绝转发（上游请求数 0）',
          'REQUEST_TRACE_MISSING',
        )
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
            'MODEL_MISMATCH',
          )
        }
      }

      if (retryKind) {
        // 重试请求必须真正消耗预算重试配额；maxRetries=0 时拒绝，且不计入普通 main 请求。
        if (!budget.consumeRetry(options.taskId)) {
          retryBlockedCount += 1
          return rejectBeforeUpstream(
            `重试请求被拒绝：类型=${retryKind}，任务 ${options.taskId} 重试配额已耗尽（maxRetries=${budget.limits.maxRetries ?? 0}）；严格评测禁止隐式自动重试（上游请求数 0）`,
            'NO_RETRY_BUDGET',
          )
        }
      }

      const estimate = estimateRequestInputTokens(info.body, info.bodyText, info.path)
      if (!estimate.reliable) estimateUnreliableCount += 1
      const outputLimit = resolveRequestOutputLimit(info.body, outputTokenCap, info.path)
      if (!outputLimit.valid) {
        return rejectBeforeUpstream(`无效的输出上限/候选配置：${outputLimit.reason ?? '未知原因'}`, 'INVALID_OUTPUT_LIMIT')
      }
      if (outputLimit.candidates > 1) {
        return rejectBeforeUpstream(
          `不支持多候选输出请求（候选数 ${outputLimit.candidates}）：首批真实评测仅接受单候选输出，拒绝转发以避免输出费用超过预占`,
          'MULTI_CANDIDATE_OUTPUT',
        )
      }
      // 请求预占费用统一走费用上界函数（覆盖缓存读/写/普通输入/推理），
      // 与预检最坏费用、任务限额和结算使用同一口径。
      const estimatedCostUpperBoundCny = computeWorstCaseRequestCostCny(
        { estimatedInputTokens: estimate.tokens, estimatedOutputTokens: outputLimit.tokens },
        budget.limits.pricing,
      )
      const decision = budget.reserveRequest({
        taskId: options.taskId,
        agentId,
        ownership,
        estimatedInputTokens: estimate.tokens,
        estimatedOutputTokens: outputLimit.tokens,
        ...(estimatedCostUpperBoundCny !== null
          ? { estimatedCostCny: estimatedCostUpperBoundCny }
          : {}),
        reliable: estimate.reliable && outputLimit.valid,
        ...(estimate.reason ? { estimateReason: estimate.reason } : {}),
        requestKind,
        ...(retryKind ? { retryKind } : {}),
        ...(requestTraceIntent ? { requestTraceIntent } : {}),
      })
      if (!decision.allowed) {
        return rejectBeforeUpstream(
          decision.reason ?? decision.code ?? '预算上限',
          decision.code ?? 'BUDGET_GATE_REJECTED',
          { estimatedInputTokens: estimate.tokens, estimatedOutputTokens: outputLimit.tokens },
        )
      }
      requestCount += 1
      const reservedCostCny = decision.reservation?.reservedCostCny ?? null
      return decision.reservationId
        ? {
            allowed: true,
            reservationId: decision.reservationId,
            reservedCostCny,
            estimatedCostUpperBoundCny,
            requestKind,
            estimatedInputTokens: estimate.tokens,
            estimatedOutputTokens: outputLimit.tokens,
          }
        : {
            allowed: true,
            reservedCostCny,
            estimatedCostUpperBoundCny,
            requestKind,
            estimatedInputTokens: estimate.tokens,
            estimatedOutputTokens: outputLimit.tokens,
          }
    },
    onRequestComplete(info) {
      if (!info.reservationId) return undefined
      const usage = info.usage
      const result = budget.settleRequest(info.reservationId, {
        ...(usage
          ? {
              usage: {
                inputTokens: usage.inputTokens,
                outputTokens: usage.outputTokens,
                cacheReadTokens: usage.cacheReadTokens ?? 0,
                cacheWriteTokens: usage.cacheWriteTokens ?? 0,
                ...(usage.cacheWrite5mTokens !== undefined
                  ? { cacheWrite5mTokens: usage.cacheWrite5mTokens }
                  : {}),
                ...(usage.cacheWrite1hTokens !== undefined
                  ? { cacheWrite1hTokens: usage.cacheWrite1hTokens }
                  : {}),
                reasoningTokens: usage.reasoningTokens ?? 0,
                ...(usage.meteringValues ? { meteringValues: usage.meteringValues } : {}),
                ...(usage.providerCostCny !== undefined ? { providerCostCny: usage.providerCostCny } : {}),
                ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
                ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
                ...(usage.unknownBillingDiagnostics
                  ? { unknownBillingDiagnostics: usage.unknownBillingDiagnostics }
                  : {}),
                ...(usage.costInfo ? { costInfo: usage.costInfo } : {}),
                ...(usage.partialUsage ? { partialUsage: true } : {}),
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
      const record = result.record
      return {
        settledCostCny: record
          ? recordCostCny(record, budget.limits.pricing, budget.limits.billing)
          : null,
        ...(record?.costBasis ? { costBasis: record.costBasis } : {}),
        ...(record ? { localEstimatedCostCny: record.estimatedCostCny ?? null } : {}),
        ...(record ? { providerReportedCostCny: record.providerCostCny ?? null } : {}),
        ...(record ? { providerListCostCny: record.providerListCostCny ?? null } : {}),
        ...(result.reason ? { stopReason: result.reason } : {}),
        ...(result.stopped ? { code: budget.stopCode ?? 'STOPPED' } : {}),
        ...(result.taskStopped ? { taskStopped: result.taskStopped } : {}),
        ...(result.record?.usageMissing ? { usageMissing: true } : {}),
      }
    },
    stats() {
      return {
        requestCount,
        receivedCount,
        upstreamRequestCount: requestCount,
        blockedCount,
        retryRequestCount,
        retryBlockedCount,
        unknownRequestCount,
        modelMismatchCount,
        byRequestKind: { ...byRequestKind },
        byRetryKind: { ...byRetryKind },
        ...(lastBlockReason ? { lastBlockReason } : {}),
        ...(lastBlockCode ? { lastBlockCode } : {}),
        ...(lastSettlementStopReason ? { lastSettlementStopReason } : {}),
        ...(lastTaskStopped ? { lastTaskStopped } : {}),
        estimateUnreliableCount,
      }
    },
  }
}
