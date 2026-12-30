/**
 * Round 22.2 第十一阶段：接近真实 A1 Token 规模的完整离线演练。
 *
 * 目标：
 * - 在不调用真实付费模型、不提高任何预算限制的前提下，复现真实 A1 的四次工具循环：
 *   模型首次响应 → read → bash → 工具结果回传 → 第二次模型请求 → 文件修改 → 执行测试
 *   → 最终回答 → 独立验收；
 * - 首次请求严格复现第十阶段真实 Token 规模（输入 10339 / 输出 96 / 缓存读 4096 / 推理 8），
 *   并包含 billing_source 与 cache_write_5m / cache_write_1h 字段（缓存写数值为明确标注的合成值）；
 * - 量化当前 44000 输入 Token 预算能否覆盖四次请求，以及保守预占是否提前阻断正常任务。
 *
 * 不得修改预算上限；若发现预占与任务规模不匹配，输出量化证据与后续调整方案，但不擅自放宽。
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getTask } from './catalog'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'
import { runOfflineLaunchCheckOnce, type OfflineLaunchCheckResult } from './offline-launch-check'
import type { BudgetController } from './budget'
import type { MockResponder, MockStep } from '../types'
import type { RequestDiagnostic } from './types'

export interface Stage11ScenarioStepRecord {
  index: number
  promptTokens: number
  completionTokens: number
  cacheReadTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
}

/** 第十一阶段 A1 场景 Mock 响应脚本（只驱动真实工具调用，不伪造工具结果）。 */
export function createStage11ScenarioResponder(
  steps?: Stage11ScenarioStepRecord[],
): MockResponder {
  const task = getTask('A1')
  const initialDiscount = task.initialFiles['src/discount.ts'] ?? ''
  const referenceDiscount = task.referenceFiles?.['src/discount.ts'] ?? ''
  const plan = steps ?? [
    { index: 0, promptTokens: 10339, completionTokens: 96, cacheReadTokens: 4096, cacheWrite5mTokens: 320, cacheWrite1hTokens: 128 },
    { index: 1, promptTokens: 10612, completionTokens: 120, cacheReadTokens: 4096, cacheWrite5mTokens: 0, cacheWrite1hTokens: 128 },
    { index: 2, promptTokens: 10798, completionTokens: 84, cacheReadTokens: 4096, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 },
    { index: 3, promptTokens: 10976, completionTokens: 110, cacheReadTokens: 4096, cacheWrite5mTokens: 0, cacheWrite1hTokens: 0 },
  ]
  const usageFor = (index: number) => {
    const step = plan[Math.min(index, plan.length - 1)]!
    const isFirst = index === 0
    return opencodeGoA1SyntheticUsage({
      promptTokens: step.promptTokens,
      completionTokens: step.completionTokens,
      cacheReadTokens: step.cacheReadTokens,
      reasoningTokens: 8,
      cacheWrite5mTokens: step.cacheWrite5mTokens,
      cacheWrite1hTokens: step.cacheWrite1hTokens,
      listCostUsd: isFirst ? 0.00201268 : 0.0021,
      allowance: isFirst ? 0.00120761 : 0.0012,
      providerCost: 0,
      billingSource: 'subscription', // 合成值（真实值未持久化）
      subtractCacheReadFromInput: true,
    })
  }
  const attach = (step: MockStep, index: number): MockStep => {
    if (step.type === 'error') return step
    return { ...step, usage: usageFor(index) }
  }
  return (ctx) => {
    const index = ctx.index
    if (index === 0) {
      return attach(
        {
          type: 'tool_calls',
          calls: [
            { name: 'read', arguments: { path: 'src/discount.ts' } },
            { name: 'bash', arguments: { command: 'ls -la; ls tests; cat tsconfig.json' } },
          ],
        },
        index,
      )
    }
    if (index === 1) {
      return attach(
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/discount.ts',
                edits: [{ oldText: initialDiscount, newText: referenceDiscount }],
              },
            },
          ],
        },
        index,
      )
    }
    if (index === 2) {
      return attach(
        { type: 'tool_calls', calls: [{ name: 'bash', arguments: { command: 'bun test tests' } }] },
        index,
      )
    }
    return attach(
      {
        type: 'text',
        text: '已完成 A1：修复 src/discount.ts 的折扣计算、边界收敛、两位小数取整与非法输入校验，并通过现有测试。',
      },
      index,
    )
  }
}

export interface Stage11RehearsalRequestRecord {
  sequence: number
  requestKind: string
  outcome: string | null
  estimatedInputTokens: number | null
  estimatedOutputTokens: number | null
  actualInputTokens: number | null
  actualOutputTokens: number | null
  cacheReadTokens: number | null
  cacheWrite5mTokens: number | null
  cacheWrite1hTokens: number | null
  budgetSettlementCny: number | null
  rejectionRule?: string
  rejectionReason?: string
  meteringValues?: Record<string, number>
}

export interface Stage11BudgetAnalysis {
  maxTotalInputTokens: number
  maxRequests: number
  plannedRequests: number
  upstreamRequests: number
  budgetRejections: number
  requests: Stage11RehearsalRequestRecord[]
  settledInputTokens: number
  actualInputIfAllPlanned: number
  estimatedReservationTotalIfAllPlanned: number
  /** 按真实预算规则（已结算实际 + 当前请求保守预占）完成全部计划请求所需的最小输入上限。 */
  requiredInputBudgetForPlanned: number
  reservationOverestimateRatio: number | null
  blockedAtRequest: number | null
  blockedRule?: string
  fitsActualOnly: boolean
  fitsWithConservativeReservation: boolean
  diagnosis: string
  followUpAdjustmentPlan: string[]
}

export interface Stage11RehearsalResult {
  generatedAt: string
  mode: 'offline-stage11-rehearsal'
  realModelRequests: 0
  taskId: string
  outDir: string
  status: 'PASS' | 'BUDGET_BLOCKED_DIAGNOSED' | 'FAIL'
  ok: boolean
  checks: Array<{ id: string; passed: boolean; detail: string }>
  budget: Stage11BudgetAnalysis
  evaluation: {
    status: string | null
    completed: boolean | null
    score: number | null
    requirements: Array<{ id: string; passed: boolean; detail: string }>
    checks: Array<{ id: string; passed: boolean; detail: string; source: string }>
    changedFiles: { added: string[]; modified: string[]; deleted: string[]; unexpected: string[] } | null
    failureClassification: string | null
    budgetAborted: boolean | null
  }
  tools: Array<{ name: string; status?: string; error?: boolean; durationMs?: number | null }>
  usage: {
    firstRequest: {
      inputTokens: number | null
      outputTokens: number | null
      cacheReadTokens: number | null
      cacheWriteTokens: number | null
      cacheWrite5mTokens: number | null
      cacheWrite1hTokens: number | null
      reasoningTokens: number | null
    }
    settledInputTokens: number
    settledOutputTokens: number
    cacheWriteTokens: number
    cacheWrite5mTokens: number
    cacheWrite1hTokens: number
    unknownBillingRecords: number
    costUnknown: boolean
    effectiveCostCny: number
  }
  cleanup: {
    ok: boolean | null
    residualResources: string[]
    residualContainsCredentials: boolean | 'UNKNOWN' | null
  }
  offline: {
    ok: boolean
    exitCode: number
    checks: Array<{ id: string; passed: boolean; detail: string }>
  }
  summaryPath: string
  markdownPath: string
}

export function analyzeStage11Budget(input: {
  diagnostics: readonly RequestDiagnostic[]
  plannedRequests: number
  maxTotalInputTokens: number
  maxRequests: number
  upstreamRequests: number
  budgetRejections: number
  settledInputTokens: number
  budgetStopCode?: string
}): Stage11BudgetAnalysis {
  const requests: Stage11RehearsalRequestRecord[] = input.diagnostics
    .filter((item) => item.outcome !== 'rejected-before-upstream' || item.estimatedInputTokens !== undefined)
    .map((item) => ({
      sequence: item.sequence,
      requestKind: item.requestKind,
      outcome: item.outcome ?? null,
      estimatedInputTokens: item.estimatedInputTokens ?? null,
      estimatedOutputTokens: item.estimatedOutputTokens ?? null,
      actualInputTokens: item.inputTokens ?? null,
      actualOutputTokens: item.outputTokens ?? null,
      cacheReadTokens: item.cacheReadTokens ?? null,
      cacheWrite5mTokens: item.cacheWrite5mTokens ?? null,
      cacheWrite1hTokens: item.cacheWrite1hTokens ?? null,
      budgetSettlementCny:
        typeof item.budgetSettlementCny === 'number' ? item.budgetSettlementCny : null,
      ...(item.rejectionRule ? { rejectionRule: item.rejectionRule } : {}),
      ...(item.rejectionReason ? { rejectionReason: item.rejectionReason } : {}),
      ...(item.meteringValues ? { meteringValues: item.meteringValues } : {}),
    }))
  const rejected = requests.find((item) => item.outcome === 'rejected-before-upstream')
  const emitted = requests.filter((item) => item.actualInputTokens !== null)
  const actualInputIfAllPlanned = input.settledInputTokens
  const estimates = requests
    .map((item) => item.estimatedInputTokens)
    .filter((value): value is number => typeof value === 'number')
  const estimatedReservationTotalIfAllPlanned = estimates.reduce((sum, value) => sum + value, 0)
  const paired = requests.filter(
    (item): item is Stage11RehearsalRequestRecord & { estimatedInputTokens: number; actualInputTokens: number } =>
      item.estimatedInputTokens !== null && item.actualInputTokens !== null,
  )
  const overestimateRatio =
    paired.length > 0
      ? paired.reduce((sum, item) => sum + item.estimatedInputTokens, 0) /
        paired.reduce((sum, item) => sum + item.actualInputTokens, 0)
      : null
  const actuals = emitted
    .map((item) => item.actualInputTokens)
    .filter((value): value is number => typeof value === 'number')
  // 依据加权平均估算比例推导「若允许 4 次请求，估算总额」。
  const averageRatio = overestimateRatio ?? 1
  const projectedFourthActual = actuals.length > 0 ? Math.max(...actuals) : 0
  const settledForPlanned =
    input.settledInputTokens > 0 && emitted.length < input.plannedRequests
      ? input.settledInputTokens + projectedFourthActual
      : input.settledInputTokens
  const estimatedReservationProjected =
    estimates.length < input.plannedRequests
      ? estimatedReservationTotalIfAllPlanned + Math.round(projectedFourthActual * averageRatio)
      : estimatedReservationTotalIfAllPlanned
  // 真实预算规则不是把每次预占相加，而是「已结算实际 + 当前在途预占」；按此计算完成全部计划所需上限。
  let cumulativeActual = 0
  let requiredInputBudgetForPlanned = 0
  for (const item of requests) {
    if (item.actualInputTokens !== null) cumulativeActual += item.actualInputTokens
    if (item.estimatedInputTokens !== null) {
      requiredInputBudgetForPlanned = Math.max(
        requiredInputBudgetForPlanned,
        cumulativeActual + item.estimatedInputTokens,
      )
    }
  }
  const fitsActualOnly = settledForPlanned <= input.maxTotalInputTokens
  const fitsWithConservativeReservation = requiredInputBudgetForPlanned <= input.maxTotalInputTokens
  const blockedAtRequest = rejected ? rejected.sequence : null
  const diagnosis =
    blockedAtRequest !== null
      ? `第 ${blockedAtRequest} 次请求（${rejected?.requestKind ?? 'unknown'}）在转发前被预算闸门拒绝：规则=${rejected?.rejectionRule ?? 'UNKNOWN'}，估算输入=${rejected?.estimatedInputTokens ?? 'UNKNOWN'} Token，当时已结算输入=${input.settledInputTokens} Token，上限=${input.maxTotalInputTokens} Token（合计 ${requiredInputBudgetForPlanned} > ${input.maxTotalInputTokens}）。即使 4 次请求真实输入合计约 ${settledForPlanned} Token（≤ ${input.maxTotalInputTokens}），保守预占（已观测请求约为真实值的 ${(overestimateRatio ?? 0).toFixed(3)} 倍）仍会在第 4 次请求前越过上限，导致任务在最终回答前被提前阻断。`
      : fitsWithConservativeReservation
        ? `按真实预算规则（已结算实际 + 当前请求保守预占）完成全部请求所需输入上限为 ${requiredInputBudgetForPlanned} Token ≤ ${input.maxTotalInputTokens}，预算可覆盖正常工具循环。`
        : `已完成 ${emitted.length} 次请求；按真实预算规则完成全部请求需要输入上限 ${requiredInputBudgetForPlanned} Token > ${input.maxTotalInputTokens}（保守预占约为真实值的 ${(overestimateRatio ?? 0).toFixed(3)} 倍），存在提前阻断风险。`
  const followUpAdjustmentPlan = blockedAtRequest !== null
    ? [
        `不得在本轮直接提高预算上限；如需覆盖 4 次正常工具循环，建议单独评审把 A1 的 maxTotalInputTokens 从 ${input.maxTotalInputTokens} 调整到至少 ${requiredInputBudgetForPlanned}（按真实预算规则：已结算 ${input.settledInputTokens} + 第 ${blockedAtRequest} 次请求保守预占 ${rejected?.estimatedInputTokens ?? 0}，并预留安全余量）。`,
        `另一条路径是降低预占保守系数：当前本地估算基于 UTF-8 字节数 / 3（CJK 约 1 字/Token、英文约 3 字节/Token），实测预占/真实比例约 ${(overestimateRatio ?? 0).toFixed(3)}×；若要保持 ${input.maxTotalInputTokens} 不提高，应仅在有可核实 Tokenizer 上界与回归证据时调整估算器，不得为本任务特判。`,
        `在调整前，${input.maxTotalInputTokens} 输入预算下不应把 ${input.plannedRequests} 次请求作为必须覆盖的承诺；真实 A1 可能在第 ${blockedAtRequest} 次（最终回答）请求前被 TASK_TOKEN_LIMIT/TOTAL_INPUT_LIMIT 阻断。`,
      ]
    : fitsActualOnly && fitsWithConservativeReservation
      ? ['当前 44000 输入预算可覆盖 4 次请求，无需调整。']
      : [
          `当前仍可完成 ${emitted.length} 次请求；建议记录实际预占/结算比例并单独评审后续预算与估算器调整，不在本轮修改上限。`,
        ]
  return {
    maxTotalInputTokens: input.maxTotalInputTokens,
    maxRequests: input.maxRequests,
    plannedRequests: input.plannedRequests,
    upstreamRequests: input.upstreamRequests,
    budgetRejections: input.budgetRejections,
    requests,
    settledInputTokens: input.settledInputTokens,
    actualInputIfAllPlanned: settledForPlanned,
    estimatedReservationTotalIfAllPlanned: estimatedReservationProjected,
    requiredInputBudgetForPlanned,
    reservationOverestimateRatio: overestimateRatio,
    blockedAtRequest,
    ...(rejected?.rejectionRule ? { blockedRule: rejected.rejectionRule } : {}),
    fitsActualOnly,
    fitsWithConservativeReservation,
    diagnosis,
    followUpAdjustmentPlan,
  }
}

export async function runStage11Rehearsal(options: {
  outDir: string
  logger?: (line: string) => void
}): Promise<Stage11RehearsalResult> {
  let capturedBudget: BudgetController | null = null
  const offline: OfflineLaunchCheckResult = await runOfflineLaunchCheckOnce({
    outDir: options.outDir,
    ...(options.logger ? { logger: options.logger } : {}),
    responderFactory: (budget) => {
      capturedBudget = budget
      return createStage11ScenarioResponder()
    },
  })
  const snapshot = capturedBudget ? capturedBudget.snapshot() : null
  const evidence = offline.taskResult?.evidence
  const diagnostics = evidence?.requestDiagnostics ?? []
  const evaluation = offline.evaluation
  const stats = offline.taskResult?.metadata.requestStats
  const budgetAnalysis = analyzeStage11Budget({
    diagnostics,
    plannedRequests: 4,
    maxTotalInputTokens: snapshot?.limits.maxTotalInputTokens ?? 44000,
    maxRequests: snapshot?.limits.maxRequests ?? 5,
    upstreamRequests: stats?.upstreamRequests ?? offline.taskResult?.metadata.requestCount ?? 0,
    budgetRejections: stats?.budgetRejections ?? 0,
    settledInputTokens: snapshot?.usage.inputTokens ?? 0,
    ...(snapshot?.stopCode ? { budgetStopCode: snapshot.stopCode } : {}),
  })
  const first = diagnostics.find((item) => item.sequence === 1 && item.inputTokens !== null)
  const toolNames = (evidence?.toolCalls ?? []).map((item) => item.name)
  const toolOrderOk =
    ['read', 'bash', 'edit', 'bash'].every((name) => toolNames.includes(name)) &&
    toolNames.indexOf('read') < toolNames.indexOf('edit') &&
    toolNames.indexOf('edit') < toolNames.lastIndexOf('bash')
  const acceptanceChecks = evaluation?.checks ?? []
  const hiddenChecks = acceptanceChecks.filter(
    (item) => item.source === 'hidden' || item.source === 'hidden-verifier',
  )
  const hiddenPassed =
    hiddenChecks.length > 0 && hiddenChecks.every((item) => item.passed)
  const existingTestsPassed = acceptanceChecks.some(
    (item) => item.source === 'existing-tests' && item.passed,
  )
  const typecheckPassed = acceptanceChecks.some(
    (item) => item.source === 'typecheck' && item.passed,
  )
  const fileEditOk =
    (evaluation?.changedFiles.modified ?? []).includes('src/discount.ts') &&
    (evaluation?.changedFiles.unexpected ?? []).length === 0 &&
    (evaluation?.changedFiles.added ?? []).length === 0
  const noCostUnknown =
    diagnostics.every(
      (item) =>
        (item.unknownBillingItems?.length ?? 0) === 0 &&
        item.rejectionRule !== 'COST_UNKNOWN' &&
        !item.reason?.includes('未知计费'),
    ) && !(snapshot?.usage.costUnknown ?? false)
  const cleanupOk =
    (offline.cleanup?.ok ?? false) &&
    offline.residualResources.length === 0 &&
    offline.syntheticCredentialSourceCleaned
  const checks: Stage11RehearsalResult['checks'] = [
    {
      id: 'stage11-no-real-model-request',
      passed: true,
      detail: `真实模型请求=0（本机 Mock Provider + 合成渠道；离线检查 mode=${offline.taskResult?.metadata.mode ?? 'unknown'}）`,
    },
    {
      id: 'stage11-first-usage-real-scale',
      passed:
        first?.inputTokens === 10339 &&
        first?.outputTokens === 96 &&
        first?.cacheReadTokens === 4096 &&
        first?.reasoningTokens === 8,
      detail: `首次请求实际解析：input=${String(first?.inputTokens)} output=${String(first?.outputTokens)} cacheRead=${String(first?.cacheReadTokens)} reasoning=${String(first?.reasoningTokens)}`,
    },
    {
      id: 'stage11-cache-write-fields-parsed',
      passed:
        (first?.cacheWrite5mTokens ?? 0) + (first?.cacheWrite1hTokens ?? 0) > 0 &&
        first?.meteringValues?.['usage.opencode.tokens.cache_write_5m'] !== undefined &&
        first?.meteringValues?.['usage.opencode.tokens.cache_write_1h'] !== undefined,
      detail: `cacheWrite5m=${String(first?.cacheWrite5mTokens)} cacheWrite1h=${String(first?.cacheWrite1hTokens)} meteringValues=${JSON.stringify(first?.meteringValues ?? {})}`,
    },
    {
      id: 'stage11-no-cost-unknown',
      passed: noCostUnknown && (offline.taskResult?.evaluation?.failureClassification !== 'provider-protocol-incompatible'),
      detail: `unknownBillingRecordIds=${String(snapshot?.usage.unknownBillingRecordIds.length)} costUnknown=${String(snapshot?.usage.costUnknown)} stopCode=${String(snapshot?.stopCode ?? 'none')}`,
    },
    {
      id: 'stage11-tool-order',
      passed: toolOrderOk,
      detail: `tools=${toolNames.join(' → ') || '无'}`,
    },
    {
      id: 'stage11-file-edit-and-tests',
      passed: fileEditOk && hiddenPassed && existingTestsPassed && typecheckPassed,
      detail: `modified=${evaluation?.changedFiles.modified.join(',') ?? '无'} unexpected=${evaluation?.changedFiles.unexpected.join(',') ?? '无'} hidden=${String(hiddenPassed)} existingTests=${String(existingTestsPassed)} typecheck=${String(typecheckPassed)}`,
    },
    {
      id: 'stage11-cleanup',
      passed: cleanupOk,
      detail: `cleanupOk=${String(offline.cleanup?.ok)} residual=${offline.residualResources.length} syntheticCleaned=${String(offline.syntheticCredentialSourceCleaned)}`,
    },
  ]
  const budgetFindingPassed =
    budgetAnalysis.blockedAtRequest === null || budgetAnalysis.diagnosis.length > 0
  const providerToolChecksPassed = checks.every((item) => item.passed)
  const status: Stage11RehearsalResult['status'] = !providerToolChecksPassed
    ? 'FAIL'
    : budgetAnalysis.blockedAtRequest !== null && budgetFindingPassed
      ? 'BUDGET_BLOCKED_DIAGNOSED'
      : 'PASS'
  const summary: Stage11RehearsalResult = {
    generatedAt: new Date().toISOString(),
    mode: 'offline-stage11-rehearsal',
    realModelRequests: 0,
    taskId: 'A1',
    outDir: options.outDir,
    status,
    ok: status !== 'FAIL',
    checks,
    budget: budgetAnalysis,
    evaluation: {
      status: evaluation?.status ?? null,
      completed: evaluation?.completed ?? null,
      score: evaluation?.score ?? null,
      requirements: (evaluation?.requirements ?? []).map((item) => ({
        id: item.id,
        passed: item.passed,
        detail: item.detail,
      })),
      checks: acceptanceChecks.map((item) => ({
        id: item.id,
        passed: item.passed,
        detail: item.detail,
        source: item.source,
      })),
      changedFiles: evaluation?.changedFiles ?? null,
      failureClassification: evaluation?.failureClassification ?? null,
      budgetAborted: evaluation?.budgetAborted ?? null,
    },
    tools: (evidence?.toolCalls ?? []).map((item) => ({
      name: item.name,
      ...(item.status ? { status: item.status } : {}),
      ...(item.error !== undefined ? { error: item.error } : {}),
      ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    })),
    usage: {
      firstRequest: {
        inputTokens: first?.inputTokens ?? null,
        outputTokens: first?.outputTokens ?? null,
        cacheReadTokens: first?.cacheReadTokens ?? null,
        cacheWriteTokens: first?.cacheWriteTokens ?? null,
        cacheWrite5mTokens: first?.cacheWrite5mTokens ?? null,
        cacheWrite1hTokens: first?.cacheWrite1hTokens ?? null,
        reasoningTokens: first?.reasoningTokens ?? null,
      },
      settledInputTokens: snapshot?.usage.inputTokens ?? 0,
      settledOutputTokens: snapshot?.usage.outputTokens ?? 0,
      cacheWriteTokens: snapshot?.usage.cacheWriteTokens ?? 0,
      cacheWrite5mTokens: snapshot?.usage.cacheWrite5mTokens ?? 0,
      cacheWrite1hTokens: snapshot?.usage.cacheWrite1hTokens ?? 0,
      unknownBillingRecords: snapshot?.usage.unknownBillingRecordIds.length ?? 0,
      costUnknown: snapshot?.usage.costUnknown ?? false,
      effectiveCostCny: snapshot?.usage.effectiveCostCny ?? 0,
    },
    cleanup: {
      ok: offline.cleanup?.ok ?? null,
      residualResources: offline.residualResources,
      residualContainsCredentials: offline.residualContainsCredentials,
    },
    offline: {
      ok: offline.ok,
      exitCode: offline.exitCode,
      checks: offline.checks,
    },
    summaryPath: join(options.outDir, 'stage11-rehearsal-summary.json'),
    markdownPath: join(options.outDir, 'stage11-rehearsal-summary.md'),
  }
  writeFileSync(summary.summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  const lines: string[] = []
  lines.push('# Round 22.2 第十一阶段：接近真实 A1 Token 规模的完整离线演练')
  lines.push('')
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 状态：**${status}**（真实模型请求=0；本机 Mock Provider + 合成渠道）`)
  lines.push(`- 任务：A1（离线离线全链路：Electron + 真实文件/命令工具 + 独立验收）`)
  lines.push('')
  lines.push('## 检查项')
  lines.push('')
  lines.push('| 检查项 | 结果 | 证据 |')
  lines.push('| --- | --- | --- |')
  for (const check of checks) {
    lines.push(`| ${check.id} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail.replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  lines.push('## 自建条目')
  lines.push('')
  lines.push(`- 工具顺序：${toolNames.join(' → ') || '无'}`)
  lines.push(
    `- 首次请求：input=${String(first?.inputTokens)} output=${String(first?.outputTokens)} cacheRead=${String(first?.cacheReadTokens)} cacheWrite5m=${String(first?.cacheWrite5mTokens)} cacheWrite1h=${String(first?.cacheWrite1hTokens)} reasoning=${String(first?.reasoningTokens)}`,
  )
  lines.push(
    `- 独立验收：status=${String(evaluation?.status)} completed=${String(evaluation?.completed)} score=${String(evaluation?.score)} hidden=${hiddenPassed} existingTests=${existingTestsPassed} typecheck=${typecheckPassed}`,
  )
  lines.push('')
  lines.push('## 44000 输入 Token 预算与保守预占量化')
  lines.push('')
  lines.push(`- 输入预算上限：${budgetAnalysis.maxTotalInputTokens} Token（未修改）`)
  lines.push(`- 计划请求数：${budgetAnalysis.plannedRequests}；上游实际请求：${budgetAnalysis.upstreamRequests}；预算拒绝：${budgetAnalysis.budgetRejections}`)
  lines.push(`- 已结算输入 Token：${budgetAnalysis.settledInputTokens}`)
  lines.push(`- 若 4 次请求均执行的真实输入合计（按已观测样本推算）：${budgetAnalysis.actualInputIfAllPlanned}`)
  lines.push(
    `- 若 4 次请求均执行的估算合计（按已观测预占/真实比例推算）：${budgetAnalysis.estimatedReservationTotalIfAllPlanned}`,
  )
  lines.push(
    `- 按真实预算规则（已结算实际 + 当前请求保守预占）完成 4 次请求所需最小输入上限：${budgetAnalysis.requiredInputBudgetForPlanned} ≤ ${budgetAnalysis.maxTotalInputTokens} → ${budgetAnalysis.fitsWithConservativeReservation}`,
  )
  lines.push(`- 预占/真实比例（已观测完成请求配对统计）：${budgetAnalysis.reservationOverestimateRatio?.toFixed(3) ?? 'UNKNOWN'}`)
  lines.push(`- 被阻断请求序号：${budgetAnalysis.blockedAtRequest ?? '无'}${budgetAnalysis.blockedRule ? `（${budgetAnalysis.blockedRule}）` : ''}`)
  lines.push(`- 结论：${budgetAnalysis.diagnosis}`)
  lines.push('')
  lines.push('| 请求 | 类型 | 结果 | 估算输入 | 实际输入 | 实际输出 | 缓存读 | 5m 写 | 1h 写 | 结算费用 | 拒绝规则 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const request of budgetAnalysis.requests) {
    lines.push(
      `| ${request.sequence} | ${request.requestKind} | ${request.outcome ?? '-'} | ${String(request.estimatedInputTokens ?? 'UNKNOWN')} | ${String(request.actualInputTokens ?? 'UNKNOWN')} | ${String(request.actualOutputTokens ?? 'UNKNOWN')} | ${String(request.cacheReadTokens ?? 'UNKNOWN')} | ${String(request.cacheWrite5mTokens ?? 'UNKNOWN')} | ${String(request.cacheWrite1hTokens ?? 'UNKNOWN')} | ${String(request.budgetSettlementCny ?? 'UNKNOWN')} | ${request.rejectionRule ?? '-'} |`,
    )
  }
  lines.push('')
  lines.push('## 后续调整方案（本轮不提高预算）')
  lines.push('')
  for (const item of budgetAnalysis.followUpAdjustmentPlan) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 离线检查项明细')
  lines.push('')
  for (const check of offline.checks) {
    lines.push(`- [${check.passed ? 'PASS' : 'FAIL'}] ${check.id}：${check.detail}`)
  }
  writeFileSync(summary.markdownPath, `${lines.join('\n')}\n`, 'utf8')
  return summary
}
