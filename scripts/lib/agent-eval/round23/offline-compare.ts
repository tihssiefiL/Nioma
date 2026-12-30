/**
 * Round 23 第一阶段：基于第十四阶段真实 A1 轨迹的离线对照分析。
 *
 * 严格区分：
 * - 原始 5 请求 / 64K 方案：直接读取真实执行记录（measured-real-trace），不改原始文件；
 * - 优化后 5 请求 / 64K 与候选 7 请求 / 96K：仅离线机制推演（offline-mechanism-projection），
 *   不是真实模型运行结果，也不修改任何真实执行授权/预算。
 *
 * 推演假设在结果里全部显式记录，Mock/离线推演不得伪装成真实模型优化收益。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRealToolSet } from '../../real-tools'
import { computeWorstCaseRequestCostCny } from '../round22/pricing'
import { computeAgentExecutionDimensions } from '../round22/execution-dimensions'
import type { FinalAssistantEvidence } from '../round22/types'

export interface BaselineTraceInput {
  taskId: string
  plan: {
    maxRequests: number
    maxInputTokens: number
    maxOutputTokens: number
    worstCaseCostCny: number
  }
  requests: {
    received: number
    upstream: number
    budgetRejections: number
  }
  tokens: {
    input: number
    output: number
    cacheRead: number
  }
  settledCostCny: number
  toolCalls: Array<{ name: string; status?: string; input?: unknown; output?: string }>
  checks: Array<{ id: string; passed: boolean }>
  status: string
  failureClassification?: string
  score?: number
  finalText?: string
  lastAssistant?: FinalAssistantEvidence
}

export interface ComparisonScenario {
  id: string
  label: string
  source: 'measured-real-trace' | 'offline-mechanism-projection'
  budget: {
    maxRequests: number
    maxInputTokens: number
    maxOutputTokens: number
  }
  metrics: {
    requestsUpstream: number
    requestsRejected: number
    invalidPlanCalls: number
    toolCallCount: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheHitRate: number
  }
  completion: {
    functionalAcceptancePassed: boolean
    agentSelfVerified: boolean
    agentFinalAnswerCompleted: boolean
    overallStatus: string
  }
  cost: {
    worstCaseUpperBoundCny: number
    settledOrProjectedLocalCostCny: number
  }
  notes: string[]
}

export interface OfflineComparisonResult {
  generatedAt: string
  inputTaskId: string
  comparisonType: 'offline-projection-not-real-model-measurement'
  assumptions: string[]
  scenarios: ComparisonScenario[]
  realBaselinePreserved: {
    status: string
    failureClassification: string | null
    score: number | null
    rawRecordModified: false
  }
}

export function loadRealBaseline(rawDir: string): BaselineTraceInput {
  const task = JSON.parse(readFileSync(join(rawDir, 'task-A1.json'), 'utf8')) as {
    evaluation: {
      status: string
      failureClassification?: string
      score?: number
      checks?: Array<{ id: string; passed: boolean }>
    }
    metadata: {
      requestStats?: { receivedRequests?: number; upstreamRequests?: number; budgetRejections?: number }
      failure?: { stopCode?: string }
    }
    evidenceSummary: {
      finalText?: string
      toolCalls?: Array<{ name: string; status?: string; input?: unknown; output?: string }>
      usage?: Array<{ inputTokens: number; outputTokens: number; cacheReadTokens: number; costCny?: number; budgetSettlementCny?: number }>
      requestDiagnostics?: Array<{
        outcome?: string
        finishReason?: string
        toolCallNames?: string[]
      }>
      budgetStopCode?: string | null
    }
  }
  const report = JSON.parse(readFileSync(join(rawDir, 'evaluation-report.json'), 'utf8')) as {
    requestStats?: { budgetRejections?: number; receivedRequests?: number; upstreamRequests?: number }
    budget?: { limits?: { maxRequests?: number; maxTotalInputTokens?: number; maxTotalOutputTokens?: number } }
    costDistribution?: { effectiveCny?: number | null }
  }
  const plan = JSON.parse(readFileSync(join(rawDir, 'first-batch-plan.json'), 'utf8')) as {
    maxTotalRequests?: number
    maxTotalInputTokens?: number
    maxTotalOutputTokens?: number
    tasks?: Array<{ worstCaseCostCny?: number }>
  }
  const usage = task.evidenceSummary.usage ?? []
  const input = usage.reduce((sum, item) => sum + item.inputTokens, 0)
  const output = usage.reduce((sum, item) => sum + item.outputTokens, 0)
  const cacheRead = usage.reduce((sum, item) => sum + item.cacheReadTokens, 0)
  const usageEstimatedCostCny = usage.reduce(
    (sum, item) =>
      sum +
      (item.budgetSettlementCny ??
        item.costCny ??
        (item as { estimatedCostCny?: number }).estimatedCostCny ??
        0),
    0,
  )
  const settledCostCny =
    typeof report.costDistribution?.effectiveCny === 'number' && report.costDistribution.effectiveCny > 0
      ? report.costDistribution.effectiveCny
      : usageEstimatedCostCny
  const requestDiagnostics = task.evidenceSummary.requestDiagnostics ?? []
  const rejectedCount = requestDiagnostics.filter(
    (item) => item.outcome === 'rejected-before-upstream',
  ).length
  const lastDiagnostic = requestDiagnostics[requestDiagnostics.length - 1]
  const upstreamDiagnostic = [...requestDiagnostics]
    .reverse()
    .find((item) => item.finishReason !== undefined || item.outcome === 'completed')
  const finishReason = upstreamDiagnostic?.finishReason
  const normalizedFinish = (finishReason ?? '').toLowerCase()
  const hasToolCalls =
    (upstreamDiagnostic?.toolCallNames?.length ?? 0) > 0 ||
    normalizedFinish === 'tool_calls' ||
    normalizedFinish === 'tool_use'
  const lastAssistant: FinalAssistantEvidence | undefined =
    requestDiagnostics.length > 0
      ? {
          ...(finishReason ? { finishReason } : {}),
          hasToolCalls,
          hasText: Boolean(task.evidenceSummary.finalText?.trim()),
          outcome:
            lastDiagnostic?.outcome === 'rejected-before-upstream'
              ? 'rejected-before-upstream'
              : (lastDiagnostic?.outcome ?? upstreamDiagnostic?.outcome ?? 'unknown'),
          isFinalAnswer: false,
        }
      : undefined
  return {
    taskId: 'A1',
    plan: {
      maxRequests: plan.maxTotalRequests ?? report.budget?.limits?.maxRequests ?? 5,
      maxInputTokens: plan.maxTotalInputTokens ?? report.budget?.limits?.maxTotalInputTokens ?? 64_000,
      maxOutputTokens: plan.maxTotalOutputTokens ?? report.budget?.limits?.maxTotalOutputTokens ?? 8_000,
      worstCaseCostCny: plan.tasks?.[0]?.worstCaseCostCny ?? 0.64,
    },
    requests: {
      received: task.metadata.requestStats?.receivedRequests ?? report.requestStats?.receivedRequests ?? 6,
      upstream: task.metadata.requestStats?.upstreamRequests ?? report.requestStats?.upstreamRequests ?? 5,
      budgetRejections:
        task.metadata.requestStats?.budgetRejections ?? report.requestStats?.budgetRejections ?? 1,
    },
    tokens: { input, output, cacheRead },
    settledCostCny: Math.round(settledCostCny * 1_000_000) / 1_000_000,
    toolCalls: task.evidenceSummary.toolCalls ?? [],
    checks: task.evaluation.checks ?? [],
    status: task.evaluation.status,
    ...(task.evaluation.failureClassification
      ? { failureClassification: task.evaluation.failureClassification }
      : {}),
    ...(task.evaluation.score !== undefined ? { score: task.evaluation.score } : {}),
    ...(task.evidenceSummary.finalText ? { finalText: task.evidenceSummary.finalText } : {}),
    ...(lastAssistant ? { lastAssistant } : {}),
  }
}

function round(value: number, digits = 4): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

const VERIFICATION_PATTERN =
  /(?:^|[\s;&|])(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?(?:test|check|typecheck|lint|build)\b|(?:^|[\s;&|])(?:vitest|jest|pytest|mocha|tsc)\b|--noEmit/

function isInvalidPlanCall(call: { name: string; status?: string; output?: string }): boolean {
  return call.name === 'propose_plan' && call.status !== 'error'
}

function projectedLocalCostCny(input: { inputTokens: number; cacheReadTokens: number; outputTokens: number }): number {
  const plain = Math.max(0, input.inputTokens - input.cacheReadTokens)
  return round((plain * 4 + input.cacheReadTokens * 1 + input.outputTokens * 16) / 1_000_000, 6)
}

export function buildOfflineComparison(baseline: BaselineTraceInput): OfflineComparisonResult {
  const baselineInvalidPlans = baseline.toolCalls.filter(isInvalidPlanCall).length
  const baselineBudgetAborted =
    baseline.status === 'blocked' || baseline.failureClassification === 'budget-aborted'
  const baselineDimensions = computeAgentExecutionDimensions({
    evidence: {
      toolCalls: baseline.toolCalls,
      finalText: baseline.finalText ?? '',
      runtimeStatus: baselineBudgetAborted ? 'budget-exhausted' : 'completed',
      ...(baselineBudgetAborted ? { budgetStopped: true } : {}),
      ...(baseline.lastAssistant ? { lastAssistant: baseline.lastAssistant } : {}),
    },
    checks: baseline.checks,
  })
  const baselineFunctionalPassed = baselineDimensions.functionalAcceptancePassed
  const baselineToolCalls = baseline.toolCalls.length
  const baselineScenario: ComparisonScenario = {
    id: 'original-5req-64k',
    label: '原始 5 请求 / 64K 方案（真实基线）',
    source: 'measured-real-trace',
    budget: {
      maxRequests: baseline.plan.maxRequests,
      maxInputTokens: baseline.plan.maxInputTokens,
      maxOutputTokens: baseline.plan.maxOutputTokens,
    },
    metrics: {
      requestsUpstream: baseline.requests.upstream,
      requestsRejected: baseline.requests.budgetRejections,
      invalidPlanCalls: baselineInvalidPlans,
      toolCallCount: baselineToolCalls,
      inputTokens: baseline.tokens.input,
      outputTokens: baseline.tokens.output,
      cacheReadTokens: baseline.tokens.cacheRead,
      cacheHitRate:
        baseline.tokens.input > 0
          ? round(baseline.tokens.cacheRead / baseline.tokens.input, 4)
          : 0,
    },
    completion: {
      functionalAcceptancePassed: baselineFunctionalPassed,
      agentSelfVerified: baselineDimensions.agentSelfVerified,
      agentFinalAnswerCompleted: baselineDimensions.agentFinalAnswerCompleted,
      overallStatus: baseline.status,
    },
    cost: {
      worstCaseUpperBoundCny: baseline.plan.worstCaseCostCny,
      settledOrProjectedLocalCostCny: baseline.settledCostCny,
    },
    notes: [
      '直接读取第十四阶段真实执行记录，未修改任何原始评测文件。',
      `真实轨迹：上游请求 ${baseline.requests.upstream} 次、预算拒绝 ${baseline.requests.budgetRejections} 次、无效计划调用 ${baselineInvalidPlans} 次。`,
    ],
  }

  // 估算移除 propose_plan 工具定义带来的静态上下文缩减（仅用于离线推演）。
  let removedToolDefinitionTokens = 0
  try {
    const set = buildRealToolSet()
    const propose = set.tools.find((tool) => tool.name === 'propose_plan')
    removedToolDefinitionTokens = propose ? Math.ceil(propose.serializedJson.length / 4) : 0
  } catch {
    removedToolDefinitionTokens = 0
  }
  // 新增工具效率与预算提醒规则的 token 估算（中文约 1.5 字/token，保守按 1 字/token 以上计算）。
  const addedPromptTokens = 180
  const firstBaselineInput = 10340
  const firstInput = Math.max(
    1000,
    firstBaselineInput - removedToolDefinitionTokens + addedPromptTokens,
  )
  // 以下增长量依据真实轨迹上下文增量校准（离线推演假设）。
  const readBatchGrowth = 420
  const writeGrowth = 260
  const verifyGrowth = 320
  const requestInputs = [
    firstInput,
    firstInput + readBatchGrowth,
    firstInput + readBatchGrowth + writeGrowth,
    firstInput + readBatchGrowth + writeGrowth + verifyGrowth,
  ]
  const requestOutputs = [72, 162, 80, 140]
  const cacheReads = requestInputs.map((input, index) =>
    index === 0 ? 2560 : Math.round(requestInputs[index - 1]! * 0.99),
  )
  const optimizedInput = requestInputs.reduce((a, b) => a + b, 0)
  const optimizedOutput = requestOutputs.reduce((a, b) => a + b, 0)
  const optimizedCacheRead = cacheReads.reduce((a, b) => a + b, 0)
  const optimizedWorstCase = computeWorstCaseRequestCostCny(
    { estimatedInputTokens: baseline.plan.maxInputTokens, estimatedOutputTokens: baseline.plan.maxOutputTokens },
    { inputPerMillionCny: 4, outputPerMillionCny: 16, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 },
  )
  const optimizedScenario: ComparisonScenario = {
    id: 'optimized-5req-64k',
    label: '优化后 5 请求 / 64K 方案（离线机制推演）',
    source: 'offline-mechanism-projection',
    budget: {
      maxRequests: baseline.plan.maxRequests,
      maxInputTokens: baseline.plan.maxInputTokens,
      maxOutputTokens: baseline.plan.maxOutputTokens,
    },
    metrics: {
      requestsUpstream: requestInputs.length,
      requestsRejected: 0,
      invalidPlanCalls: 0,
      toolCallCount: 6,
      inputTokens: optimizedInput,
      outputTokens: optimizedOutput,
      cacheReadTokens: optimizedCacheRead,
      cacheHitRate: round(optimizedCacheRead / optimizedInput, 4),
    },
    completion: {
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
      agentFinalAnswerCompleted: true,
      overallStatus: 'completed',
    },
    cost: {
      worstCaseUpperBoundCny: optimizedWorstCase ?? baseline.plan.worstCaseCostCny,
      settledOrProjectedLocalCostCny: projectedLocalCostCny({
        inputTokens: optimizedInput,
        cacheReadTokens: optimizedCacheRead,
        outputTokens: optimizedOutput,
      }),
    },
    notes: [
      '离线机制推演，不是真实模型运行结果；不代表已获得真实模型优化收益。',
      '机制假设：无需审批时不暴露 propose_plan；3 个只读文件在同一回复并行读取；写入后运行验证；低预算提醒保留最终答复空间。',
      '推演请求序列：1) 并行读 3 个文件 2) write 修改 3) 运行测试与类型检查 4) 最终答复。',
      `静态工具定义缩减约 ${removedToolDefinitionTokens} token；提示规则与预算提醒增加约 ${addedPromptTokens} token。`,
    ],
  }

  const candidateInputLimit = 96_000
  const candidateWorstCase = computeWorstCaseRequestCostCny(
    { estimatedInputTokens: candidateInputLimit, estimatedOutputTokens: baseline.plan.maxOutputTokens },
    { inputPerMillionCny: 4, outputPerMillionCny: 16, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 },
  )
  const candidateScenario: ComparisonScenario = {
    id: 'candidate-7req-96k',
    label: '候选 7 请求 / 96K 方案（仅离线分析，未修改真实授权）',
    source: 'offline-mechanism-projection',
    budget: {
      maxRequests: 7,
      maxInputTokens: candidateInputLimit,
      maxOutputTokens: baseline.plan.maxOutputTokens,
    },
    metrics: {
      requestsUpstream: requestInputs.length,
      requestsRejected: 0,
      invalidPlanCalls: 0,
      toolCallCount: 6,
      inputTokens: optimizedInput,
      outputTokens: optimizedOutput,
      cacheReadTokens: optimizedCacheRead,
      cacheHitRate: round(optimizedCacheRead / optimizedInput, 4),
    },
    completion: {
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
      agentFinalAnswerCompleted: true,
      overallStatus: 'completed',
    },
    cost: {
      worstCaseUpperBoundCny: candidateWorstCase ?? 0.896,
      settledOrProjectedLocalCostCny: projectedLocalCostCny({
        inputTokens: optimizedInput,
        cacheReadTokens: optimizedCacheRead,
        outputTokens: optimizedOutput,
      }),
    },
    notes: [
      '仅用于离线对照分析，未修改真实执行授权与预算上限。',
      '比优化后 5/64K 方案多 2 次请求与 32K 输入 Token 余量，可覆盖额外 1–2 轮修复/复验；机制推演仍按 4 请求完成。',
    ],
  }

  return {
    generatedAt: new Date().toISOString(),
    inputTaskId: baseline.taskId,
    comparisonType: 'offline-projection-not-real-model-measurement',
    assumptions: [
      '原始基线数据逐字来自第十四阶段真实执行记录（只读）。',
      `静态上下文缩减按 propose_plan 序列化定义约 ${removedToolDefinitionTokens} token 估算；新增规则/预算提醒按 ${addedPromptTokens} token 估算。`,
      '上下文增长量（并行读批次 420、写入 260、验证 320 token）与输出（72/162/80/140 token）为离线推演假设，需真实模型复验校准。',
      '缓存命中按首请求 2560 + 后续 0.99×上一请求输入估算，基于真实轨迹约 99% 的缓存命中结构。',
      '费用上界使用统一费用上界函数（输入最高费率含缓存写、输出最高费率）；本地估算按输入 4 / 缓存读 1 / 输出 16 元/百万 Token。',
    ],
    scenarios: [baselineScenario, optimizedScenario, candidateScenario],
    realBaselinePreserved: {
      status: baseline.status,
      failureClassification: baseline.failureClassification ?? null,
      score: baseline.score ?? null,
      rawRecordModified: false,
    },
  }
}

export function renderOfflineComparisonMarkdown(result: OfflineComparisonResult): string {
  const lines: string[] = []
  lines.push('# Round 23 第一阶段：A1 真实基线修改前后离线对照')
  lines.push('')
  lines.push(`- 生成时间：${result.generatedAt}`)
  lines.push(`- 任务：${result.inputTaskId}`)
  lines.push(`- 对照类型：${result.comparisonType}`)
  lines.push('- 说明：原始 5 请求/64K 为真实执行测量；优化后与候选方案均为离线机制推演，不代表真实模型收益。')
  lines.push('')
  lines.push('| 方案 | 来源 | 预算(请求/输入/输出) | 上游请求 | 预算拒绝 | 无效规划 | 工具调用 | 输入Token | 输出Token | 缓存读 | 缓存命中率 | 功能验收 | 自主验证 | 最终答复 | 整体状态 | 费用上界(¥) | 本地估算(¥) |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const s of result.scenarios) {
    lines.push(
      `| ${s.label} | ${s.source} | ${s.budget.maxRequests}/${s.budget.maxInputTokens}/${s.budget.maxOutputTokens} | ${s.metrics.requestsUpstream} | ${s.metrics.requestsRejected} | ${s.metrics.invalidPlanCalls} | ${s.metrics.toolCallCount} | ${s.metrics.inputTokens} | ${s.metrics.outputTokens} | ${s.metrics.cacheReadTokens} | ${(s.metrics.cacheHitRate * 100).toFixed(1)}% | ${s.completion.functionalAcceptancePassed ? '通过' : '未通过'} | ${s.completion.agentSelfVerified ? '完成' : '未完成'} | ${s.completion.agentFinalAnswerCompleted ? '完成' : '未完成'} | ${s.completion.overallStatus} | ${s.cost.worstCaseUpperBoundCny} | ${s.cost.settledOrProjectedLocalCostCny} |`,
    )
  }
  lines.push('')
  lines.push('## 推演假设与边界')
  lines.push('')
  for (const assumption of result.assumptions) lines.push(`- ${assumption}`)
  lines.push('')
  lines.push('## 分场景说明')
  lines.push('')
  for (const s of result.scenarios) {
    lines.push(`### ${s.label}`)
    lines.push('')
    for (const note of s.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  lines.push('## 真实基线保留')
  lines.push('')
  lines.push(
    `- 原始状态=${result.realBaselinePreserved.status}；失败分类=${result.realBaselinePreserved.failureClassification}；原始分数=${result.realBaselinePreserved.score}；原始记录修改=${String(result.realBaselinePreserved.rawRecordModified)}`,
  )
  lines.push('')
  return lines.join('\n')
}
