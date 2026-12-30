/**
 * Round 22.2 第十二阶段：A1 真实规模预算量化与候选方案对比。
 *
 * 数据来源：第十一阶段离线演练观测的真实规模输入（10339/10612/10798）与保守预占
 * 估算（14185/14649/14924/15223）；第四次与第五次使用接近真实规模的同一估算器
 * 外推值（15223 / 15523），不使用低 Token 模拟数据掩盖问题。
 *
 * 所有模拟都通过真实 BudgetController 的 reserveRequest / settleRequest 执行，
 * 使用统一费用上界（缓存读/5m 缓存写/1h 缓存写/普通输入/推理）与严格费用上限。
 */
import { BudgetController, recordCostCny } from './budget'
import { computeWorstCaseRequestCostCny } from './pricing'
import { DEFAULT_PRICING, A1_OFFLINE_CANDIDATE_BUDGET } from './preflight'

export interface Stage12RequestSimulation {
  sequence: number
  estimatedInputTokens: number
  estimatedOutputTokens: number
  actualInputTokens: number
  actualOutputTokens: number
  cacheReadTokens: number
  cacheWriteTokens?: number
  cacheWrite5mTokens?: number
  cacheWrite1hTokens?: number
  reasoningTokens: number
}

/** 接近真实规模的 A1 四次工具调用循环（复现第十一阶段前三次已观测数据与第四次预占）。 */
export const A1_REAL_SCALE_4_REQUESTS: readonly Stage12RequestSimulation[] = [
  {
    sequence: 1,
    estimatedInputTokens: 14185,
    estimatedOutputTokens: 4096,
    actualInputTokens: 10339,
    actualOutputTokens: 96,
    cacheReadTokens: 4096,
    cacheWriteTokens: 448,
    cacheWrite5mTokens: 320,
    cacheWrite1hTokens: 128,
    reasoningTokens: 8,
  },
  {
    sequence: 2,
    estimatedInputTokens: 14649,
    estimatedOutputTokens: 4096,
    actualInputTokens: 10612,
    actualOutputTokens: 120,
    cacheReadTokens: 4096,
    cacheWriteTokens: 0,
    reasoningTokens: 8,
  },
  {
    sequence: 3,
    estimatedInputTokens: 14924,
    estimatedOutputTokens: 4096,
    actualInputTokens: 10798,
    actualOutputTokens: 84,
    cacheReadTokens: 4096,
    cacheWriteTokens: 0,
    reasoningTokens: 8,
  },
  {
    sequence: 4,
    estimatedInputTokens: 15223,
    estimatedOutputTokens: 4096,
    actualInputTokens: 10976,
    actualOutputTokens: 110,
    cacheReadTokens: 4096,
    cacheWriteTokens: 0,
    reasoningTokens: 8,
  },
]

/** 五次请求容量验证（第 5 次为工具循环后的最终回答/补充请求，规模与第 4 次同量级）。 */
export const A1_REAL_SCALE_5_REQUESTS: readonly Stage12RequestSimulation[] = [
  ...A1_REAL_SCALE_4_REQUESTS,
  {
    sequence: 5,
    estimatedInputTokens: 15523,
    estimatedOutputTokens: 4096,
    actualInputTokens: 11150,
    actualOutputTokens: 120,
    cacheReadTokens: 4096,
    cacheWriteTokens: 0,
    reasoningTokens: 8,
  },
]

export interface A1BudgetCandidate {
  label: string
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalTokens: number
  maxRequests: number
  maxDurationMs: number
  maxTotalCostCny: number
  strictCostCapCny: number
}

function buildCandidate(label: string, maxInputTokens: number): A1BudgetCandidate {
  const maxOutputTokens = A1_OFFLINE_CANDIDATE_BUDGET.maxOutputTokens
  const worst = computeWorstCaseRequestCostCny(
    { estimatedInputTokens: maxInputTokens, estimatedOutputTokens: maxOutputTokens },
    DEFAULT_PRICING,
  )
  const strictCostCapCny = Math.min(
    A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny,
    Math.max(worst ?? 0, 0.05),
  )
  return {
    label,
    maxInputTokens,
    maxOutputTokens,
    maxTotalTokens: maxInputTokens + maxOutputTokens,
    maxRequests: A1_OFFLINE_CANDIDATE_BUDGET.maxRequests,
    maxDurationMs: A1_OFFLINE_CANDIDATE_BUDGET.maxDurationMs,
    maxTotalCostCny: A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny,
    strictCostCapCny: Math.round(strictCostCapCny * 10_000) / 10_000,
  }
}

/** 要求对比的四种输入上限（输出上限/总量/请求数/时长/总费用一致）。 */
export const A1_BUDGET_CANDIDATES: readonly A1BudgetCandidate[] = [
  buildCandidate('44000（旧预算）', 44_000),
  buildCandidate('48000', 48_000),
  buildCandidate('56000', 56_000),
  buildCandidate('64000（新候选）', 64_000),
]

export interface Stage12SimulatedStep {
  sequence: number
  allowed: boolean
  code?: string
  reason?: string
  estimatedInputTokens: number
  estimatedOutputTokens: number
  reservedCostCny: number | null
  settledInputTokens?: number
  settledOutputTokens?: number
  settledCostCny?: number | null
  withinReservedUpperBound?: boolean
  taskSettledCostCny: number
  taskSettledInputTokens: number
}

export interface Stage12ScenarioResult {
  requestCount: number
  candidate: A1BudgetCandidate
  completedRequests: number
  blockedAtRequest: number | null
  blockedRule?: string
  blockedReason?: string
  /** 按真实预算规则（已结算实际 + 当前请求保守预占）完成全部请求所需的最小输入上限。 */
  requiredInputBudget: number
  settledInputTokens: number
  settledOutputTokens: number
  settledCostCny: number
  maxReservedCostCny: number
  allRequestsCompleted: boolean
  fits: boolean
  steps: Stage12SimulatedStep[]
}

export function simulateA1BudgetScenario(
  candidate: A1BudgetCandidate,
  requests: readonly Stage12RequestSimulation[],
): Stage12ScenarioResult {
  const budget = new BudgetController(
    {
      maxRequests: candidate.maxRequests,
      maxTokensPerTaskByTask: {
        A1: {
          input: candidate.maxInputTokens,
          output: candidate.maxOutputTokens,
          total: candidate.maxTotalTokens,
        },
      },
      maxCostPerTaskCnyByTask: { A1: candidate.strictCostCapCny },
      maxTaskDurationMsByTask: { A1: candidate.maxDurationMs },
      maxTotalCostCny: candidate.maxTotalCostCny,
      maxTotalInputTokens: candidate.maxInputTokens,
      maxTotalOutputTokens: candidate.maxOutputTokens,
      strictCostCap: true,
      pricing: DEFAULT_PRICING,
      billing: {
        mode: 'subscription',
        fxUsdToCny: 7.3,
        fxSource: 'stage12-calibration-explicit-fx',
      },
    },
    () => 1000,
  )
  const steps: Stage12SimulatedStep[] = []
  let blockedAtRequest: number | null = null
  let blockedRule: string | undefined
  let blockedReason: string | undefined
  let requiredInputBudget = 0
  let settledInputTokens = 0
  let settledOutputTokens = 0
  let settledCostCny = 0
  let maxReservedCostCny = 0

  for (const request of requests) {
    // 真实预算规则：检查时使用「已结算实际 + 当前请求保守预占」。
    requiredInputBudget = Math.max(requiredInputBudget, settledInputTokens + request.estimatedInputTokens)
    const reserved = budget.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: request.estimatedInputTokens,
      estimatedOutputTokens: request.estimatedOutputTokens,
    })
    if (!reserved.allowed) {
      blockedAtRequest = request.sequence
      blockedRule = reserved.code
      blockedReason = reserved.reason
      steps.push({
        sequence: request.sequence,
        allowed: false,
        ...(reserved.code ? { code: reserved.code } : {}),
        ...(reserved.reason ? { reason: reserved.reason } : {}),
        estimatedInputTokens: request.estimatedInputTokens,
        estimatedOutputTokens: request.estimatedOutputTokens,
        reservedCostCny: null,
        taskSettledCostCny: budget.snapshot().taskUsage.A1?.effectiveCostCny ?? settledCostCny,
        taskSettledInputTokens: budget.snapshot().taskUsage.A1?.inputTokens ?? settledInputTokens,
      })
      break
    }
    const reservedCost = reserved.reservation?.reservedCostCny ?? null
    if (reservedCost !== null) maxReservedCostCny = Math.max(maxReservedCostCny, reservedCost)
    const settled = budget.settleRequest(reserved.reservationId!, {
      usage: {
        inputTokens: request.actualInputTokens,
        outputTokens: request.actualOutputTokens,
        cacheReadTokens: request.cacheReadTokens,
        cacheWriteTokens: request.cacheWriteTokens ?? 0,
        ...(request.cacheWrite5mTokens !== undefined
          ? { cacheWrite5mTokens: request.cacheWrite5mTokens }
          : {}),
        ...(request.cacheWrite1hTokens !== undefined
          ? { cacheWrite1hTokens: request.cacheWrite1hTokens }
          : {}),
        reasoningTokens: request.reasoningTokens,
      },
      usageReported: true,
    })
    const stepSettledCost = settled.record
      ? recordCostCny(settled.record, DEFAULT_PRICING, {
          mode: 'subscription',
          fxUsdToCny: 7.3,
          fxSource: 'stage12-calibration-explicit-fx',
        })
      : null
    settledInputTokens += request.actualInputTokens
    settledOutputTokens += request.actualOutputTokens
    settledCostCny = budget.snapshot().usage.effectiveCostCny
    steps.push({
      sequence: request.sequence,
      allowed: true,
      estimatedInputTokens: request.estimatedInputTokens,
      estimatedOutputTokens: request.estimatedOutputTokens,
      reservedCostCny: reservedCost,
      settledInputTokens: request.actualInputTokens,
      settledOutputTokens: request.actualOutputTokens,
      settledCostCny: stepSettledCost,
      withinReservedUpperBound:
        reservedCost === null || stepSettledCost === null
          ? undefined
          : stepSettledCost <= reservedCost + Number.EPSILON,
      taskSettledCostCny: budget.snapshot().taskUsage.A1?.effectiveCostCny ?? settledCostCny,
      taskSettledInputTokens: budget.snapshot().taskUsage.A1?.inputTokens ?? settledInputTokens,
    })
  }

  return {
    requestCount: requests.length,
    candidate,
    completedRequests: steps.filter((item) => item.allowed).length,
    blockedAtRequest,
    ...(blockedRule ? { blockedRule } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    requiredInputBudget,
    settledInputTokens,
    settledOutputTokens,
    settledCostCny,
    maxReservedCostCny: Math.round(maxReservedCostCny * 1_000_000) / 1_000_000,
    allRequestsCompleted: blockedAtRequest === null && steps.length === requests.length,
    fits: requiredInputBudget <= candidate.maxInputTokens,
    steps,
  }
}

export interface Stage12BudgetComparisonRow {
  label: string
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalTokens: number
  maxRequests: number
  maxDurationMs: number
  maxTotalCostCny: number
  strictCostCapCny: number
  fourRequests: Stage12ScenarioResult
  fiveRequests: Stage12ScenarioResult
}

export interface Stage12BudgetComparison {
  generatedAt: string
  realScale4: readonly Stage12RequestSimulation[]
  realScale5: readonly Stage12RequestSimulation[]
  requiredInputFor4Requests: number
  requiredInputFor5Requests: number
  oldBudgetBlockedAt: number | null
  newCandidateWorstCase: {
    maxInputTokens: number
    maxOutputTokens: number
    worstCaseCostCny: number
    strictTaskCostCapCny: number
    maxTotalCostCny: number
    allCacheWriteWorstCostCny: number
  }
  rows: Stage12BudgetComparisonRow[]
}

export function buildStage12BudgetComparison(): Stage12BudgetComparison {
  const rows: Stage12BudgetComparisonRow[] = A1_BUDGET_CANDIDATES.map((candidate) => ({
    label: candidate.label,
    maxInputTokens: candidate.maxInputTokens,
    maxOutputTokens: candidate.maxOutputTokens,
    maxTotalTokens: candidate.maxTotalTokens,
    maxRequests: candidate.maxRequests,
    maxDurationMs: candidate.maxDurationMs,
    maxTotalCostCny: candidate.maxTotalCostCny,
    strictCostCapCny: candidate.strictCostCapCny,
    fourRequests: simulateA1BudgetScenario(candidate, A1_REAL_SCALE_4_REQUESTS),
    fiveRequests: simulateA1BudgetScenario(candidate, A1_REAL_SCALE_5_REQUESTS),
  }))
  const candidate64 = A1_BUDGET_CANDIDATES.find((item) => item.maxInputTokens === 64_000)!
  const four = rows.find((item) => item.maxInputTokens === 44_000)?.fourRequests
  const row64 = rows.find((item) => item.maxInputTokens === 64_000)
  return {
    generatedAt: new Date().toISOString(),
    realScale4: A1_REAL_SCALE_4_REQUESTS,
    realScale5: A1_REAL_SCALE_5_REQUESTS,
    requiredInputFor4Requests:
      row64?.fourRequests.requiredInputBudget ??
      0,
    requiredInputFor5Requests:
      row64?.fiveRequests.requiredInputBudget ??
      0,
    oldBudgetBlockedAt: four?.blockedAtRequest ?? null,
    newCandidateWorstCase: {
      maxInputTokens: candidate64.maxInputTokens,
      maxOutputTokens: candidate64.maxOutputTokens,
      worstCaseCostCny: candidate64.strictCostCapCny,
      strictTaskCostCapCny: candidate64.strictCostCapCny,
      maxTotalCostCny: candidate64.maxTotalCostCny,
      allCacheWriteWorstCostCny:
        computeWorstCaseRequestCostCny(
          {
            estimatedInputTokens: candidate64.maxInputTokens,
            estimatedOutputTokens: candidate64.maxOutputTokens,
          },
          DEFAULT_PRICING,
        ) ?? 0,
    },
    rows,
  }
}

export function renderStage12BudgetComparisonMarkdown(comparison: Stage12BudgetComparison): string {
  const formatScenario = (result: Stage12ScenarioResult): string =>
    result.allRequestsCompleted
      ? `完整执行 ${result.completedRequests}/${result.requestCount}`
      : `第 ${result.blockedAtRequest} 次被阻断（${result.blockedRule ?? 'UNKNOWN'}）`
  const lines: string[] = []
  lines.push('# Round 22.2 第十二阶段：A1 预算候选方案对比')
  lines.push('')
  lines.push(`- 生成时间：${comparison.generatedAt}`)
  lines.push(
    `- 真实规模四次请求：前三次实际输入 31749 + 第四次保守预占 15223 = 所需输入上限 ${comparison.requiredInputFor4Requests}`,
  )
  lines.push(
    `- 真实规模五次请求：前四次实际输入 42725 + 第五次保守预占 15523 = 所需输入上限 ${comparison.requiredInputFor5Requests}`,
  )
  lines.push(
    `- 64K 候选最坏费用（统一费用上界，含全缓存写入 1h 2× 保守倍率）：¥${comparison.newCandidateWorstCase.worstCaseCostCny}`,
  )
  lines.push('')
  lines.push(
    '| 输入上限 | 最大输出 | 最大总量 | 最大请求 | 最大时长 | 总费用上限 | 单任务严格上限 | 4 次请求结果 | 4 次结算费用(¥) | 5 次请求结果 | 5 次结算费用(¥) |',
  )
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of comparison.rows) {
    lines.push(
      `| ${row.maxInputTokens} | ${row.maxOutputTokens} | ${row.maxTotalTokens} | ${row.maxRequests} | ${row.maxDurationMs / 1000}s | ¥${row.maxTotalCostCny} | ¥${row.strictCostCapCny} | ${formatScenario(row.fourRequests)} | ${row.fourRequests.settledCostCny.toFixed(6)} | ${formatScenario(row.fiveRequests)} | ${row.fiveRequests.settledCostCny.toFixed(6)} |`,
    )
  }
  lines.push('')
  lines.push('| 方案 | 请求 | 结果 | 估算输入 | 实际输入 | 预占费用(¥) | 结算费用(¥) | 结算≤预占 | 拒绝规则 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of comparison.rows) {
    for (const [scenarioName, result] of [
      ['4次', row.fourRequests],
      ['5次', row.fiveRequests],
    ] as const) {
      for (const step of result.steps) {
        lines.push(
          `| ${row.maxInputTokens} ${scenarioName} | ${step.sequence} | ${step.allowed ? '执行' : '拒绝'} | ${step.estimatedInputTokens} | ${String(step.settledInputTokens ?? '-')} | ${step.reservedCostCny === null ? '-' : step.reservedCostCny.toFixed(6)} | ${step.settledCostCny === undefined || step.settledCostCny === null ? '-' : step.settledCostCny.toFixed(6)} | ${String(step.withinReservedUpperBound ?? '-')} | ${step.code ?? '-'} |`,
        )
      }
    }
  }
  return `${lines.join('\n')}\n`
}
