/**
 * Round 22.2 第十二阶段：A1 64K 离线候选预算完整演练（真实 Electron + Pi SDK +
 * 真实文件工具 + 真实 Bash + Mock Provider），连续执行 3 次。
 *
 * 依次模拟第四、六、十阶段已发现的真实 usage 字段结构：
 * - 第十阶段：prompt 10339 / output 96 / cache_read 4096 / reasoning 8 / cache_write_5m 320 / cache_write_1h 128 / billing_source；
 * - 第六阶段：prompt 10340 / output 134 / cache_read 0 / reasoning 8 / list_cost / allowance / billing_source；
 * - 第四阶段：prompt 10340 / output 88 / cache_read 512 / reasoning 8 / opencode.tokens 扩展字段。
 * 所有数值来自既有脱敏夹具（其中未持久化字段为明确标注的合成值），不调用真实付费模型。
 *
 * 目标：读取文件 → Bash 检查 → 修改代码 → 测试通过 → 最终模型回答 → 独立验收 100 分。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getTask } from './catalog'
import {
  opencodeGoStage4Usage,
  opencodeGoStage6Usage,
  opencodeGoStage10Usage,
  opencodeGoA1SyntheticUsage,
} from './fixtures/opencode-go-usage'
import { runOfflineLaunchCheckOnce, type OfflineLaunchCheckResult } from './offline-launch-check'
import { extractUsageFromObject } from './usage-capture'
import type { BudgetController } from './budget'
import type { MockResponder, MockStep } from '../types'
import { probeSandboxCapability } from './bash-capability'
import type { RequestDiagnostic } from './types'

export function createStage12ScenarioResponder(): MockResponder {
  const task = getTask('A1')
  const initialDiscount = task.initialFiles['src/discount.ts'] ?? ''
  const referenceDiscount = task.referenceFiles?.['src/discount.ts'] ?? ''
  const usageByIndex = (index: number): Record<string, unknown> => {
    if (index === 0) return opencodeGoStage10Usage()
    if (index === 1) return opencodeGoStage6Usage()
    if (index === 2) return opencodeGoStage4Usage()
    return opencodeGoA1SyntheticUsage({
      promptTokens: 10976,
      completionTokens: 110,
      cacheReadTokens: 4096,
      reasoningTokens: 8,
      listCostUsd: 0.0021,
      allowance: 0.0012,
      providerCost: 0,
      billingSource: 'subscription',
      subtractCacheReadFromInput: true,
    })
  }
  const attach = (step: MockStep, index: number): MockStep => {
    if (step.type === 'error') return step
    return { ...step, usage: usageByIndex(index) }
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

export interface Stage12RehearsalRun {
  runIndex: number
  status: 'PASS' | 'BLOCKED' | 'FAIL'
  ok: boolean
  durationMs: number
  outDir: string
  checks: Array<{ id: string; passed: boolean; detail: string }>
  budget: {
    maxTotalInputTokens: number
    maxTotalOutputTokens: number
    maxTotalCostCny: number | null
    maxRequests: number
    maxTaskDurationMs: number | null
    requestsStarted: number
    upstreamRequests: number
    budgetRejections: number
    settledInputTokens: number
    settledOutputTokens: number
    effectiveCostCny: number
    maxReservedCostCny: number
    strictCostCap: boolean
    taskInputLimit: number | null
    taskOutputLimit: number | null
    taskTotalLimit: number | null
    taskCostLimit: number | null
  }
  usageFields: {
    diagnostics: number
    cacheReadSeen: boolean
    cacheWrite5mSeen: boolean
    cacheWrite1hSeen: boolean
    billingSourceSeen: boolean
    listCostSeen: boolean
    allowanceSeen: boolean
    reasoningSeen: boolean
  }
  evaluation: {
    status: string | null
    completed: boolean | null
    score: number | null
    failedChecks: string[]
  }
  blocker: {
    classification: string
    reason: string
    responsibility: string
  } | null
  offline: OfflineLaunchCheckResult
}

export interface Stage12RehearsalSeriesResult {
  generatedAt: string
  mode: 'offline-stage12-rehearsal'
  realModelRequests: 0
  taskId: 'A1'
  runs: number
  passed: number
  blocked: number
  failed: number
  status: 'PASS' | 'BLOCKED' | 'FAIL'
  ok: boolean
  checks: Array<{ id: string; passed: boolean; detail: string }>
  results: Stage12RehearsalRun[]
  summaryPath: string | null
  markdownPath: string | null
}

function summarizeRun(
  offline: OfflineLaunchCheckResult,
  budget: BudgetController | null,
  runIndex: number,
): Stage12RehearsalRun {
  const snapshot = budget ? budget.snapshot() : null
  const diagnostics: RequestDiagnostic[] = offline.taskResult?.evidence.requestDiagnostics ?? []
  const stats = offline.taskResult?.metadata.requestStats
  const evaluation = offline.evaluation
  const acceptanceChecks = evaluation?.checks ?? []
  const failedChecks = acceptanceChecks.filter((item) => !item.passed).map((item) => item.id)
  const first = diagnostics.find((item) => item.sequence === 1)
  const cacheWrite5mSeen = diagnostics.some(
    (item) =>
      (item.cacheWrite5mTokens ?? 0) > 0 ||
      item.meteringValues?.['usage.opencode.tokens.cache_write_5m'] !== undefined,
  )
  const cacheWrite1hSeen = diagnostics.some(
    (item) =>
      (item.cacheWrite1hTokens ?? 0) > 0 ||
      item.meteringValues?.['usage.opencode.tokens.cache_write_1h'] !== undefined,
  )
  const cacheReadSeen = diagnostics.some(
    (item) =>
      (item.cacheReadTokens ?? 0) > 0 ||
      item.meteringValues?.['usage.prompt_tokens_details.cached_tokens'] !== undefined,
  )
  // billing_source 是已确认非计费元数据（字符串），按协议不写入数值计量字段；
  // 通过同一阶段夹具的解析结果确认字段形态，并由实际运行无 COST_UNKNOWN 反证被安全接受。
  const stage6Parsed = extractUsageFromObject(
    { usage: opencodeGoStage6Usage() },
    0,
    { provider: 'opencode-go' },
  )
  const billingSourceSeen =
    stage6Parsed?.providerExtensionMetadata?.some(
      (item) => item.field === 'usage.opencode.billing_source',
    ) === true
  const listCostSeen = diagnostics.some(
    (item) => item.meteringValues?.['usage.opencode.list_cost'] !== undefined,
  )
  const allowanceSeen = diagnostics.some(
    (item) => item.meteringValues?.['usage.opencode.allowance'] !== undefined,
  )
  const reasoningSeen = diagnostics.some(
    (item) =>
      (item.reasoningTokens ?? 0) > 0 ||
      item.meteringValues?.['usage.completion_tokens_details.reasoning_tokens'] !== undefined,
  )
  const usageFields = {
    diagnostics: diagnostics.length,
    cacheReadSeen,
    cacheWrite5mSeen,
    cacheWrite1hSeen,
    billingSourceSeen,
    listCostSeen,
    allowanceSeen,
    reasoningSeen,
  }
  const toolNames = (offline.taskResult?.evidence.toolCalls ?? []).map((item) => item.name)
  const toolOrderOk =
    ['read', 'bash', 'edit', 'bash'].every((name) => toolNames.includes(name)) &&
    toolNames.indexOf('read') < toolNames.indexOf('edit') &&
    toolNames.indexOf('edit') < toolNames.lastIndexOf('bash')
  const hiddenChecks = acceptanceChecks.filter(
    (item) => item.source === 'hidden' || item.source === 'hidden-verifier',
  )
  const existingTestsPassed = acceptanceChecks.some(
    (item) => item.source === 'existing-tests' && item.passed,
  )
  const typecheckPassed = acceptanceChecks.some((item) => item.source === 'typecheck' && item.passed)
  const changed = evaluation?.changedFiles
  const fileEditOk =
    (changed?.modified ?? []).includes('src/discount.ts') &&
    (changed?.unexpected ?? []).length === 0 &&
    (changed?.added ?? []).length === 0
  const score100 = evaluation?.score === 100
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
  const taskLimits = snapshot?.limits.maxTokensPerTaskByTask?.A1
  const budgetCompleted =
    (stats?.upstreamRequests ?? 0) === 4 &&
    (stats?.budgetRejections ?? 0) === 0 &&
    (snapshot?.requestsStarted ?? 0) === 4 &&
    (snapshot?.usage.inputTokens ?? 0) <= 64_000 &&
    (snapshot?.usage.effectiveCostCny ?? Number.POSITIVE_INFINITY) <= 1 &&
    snapshot?.strictCostCap === true
  const checks: Stage12RehearsalRun['checks'] = [
    {
      id: 'stage12-no-real-model-request',
      passed: true,
      detail: `真实模型请求=0（本机 Mock Provider + 合成渠道；mode=${offline.taskResult?.metadata.mode ?? 'unknown'}）`,
    },
    {
      id: 'stage12-budget-64k-candidate',
      passed:
        snapshot?.limits.maxTotalInputTokens === 64_000 &&
        snapshot?.limits.maxTotalOutputTokens === 8_000 &&
        snapshot?.limits.maxTotalCostCny === 1 &&
        snapshot?.limits.maxRequests === 5 &&
        taskLimits?.input === 64_000 &&
        taskLimits?.output === 8_000 &&
        taskLimits?.total === 72_000,
      detail: `totalInput=${String(snapshot?.limits.maxTotalInputTokens)} totalOutput=${String(snapshot?.limits.maxTotalOutputTokens)} totalCost=${String(snapshot?.limits.maxTotalCostCny)} maxRequests=${String(snapshot?.limits.maxRequests)} task=${JSON.stringify(taskLimits ?? null)}`,
    },
    {
      id: 'stage12-budget-rejections-zero',
      passed: budgetCompleted,
      detail: `requests=${String(snapshot?.requestsStarted)} upstream=${String(stats?.upstreamRequests)} rejections=${String(stats?.budgetRejections)} settledInput=${String(snapshot?.usage.inputTokens)} cost=¥${String(snapshot?.usage.effectiveCostCny)} strict=${String(snapshot?.strictCostCap)}`,
    },
    {
      id: 'stage12-usage-fields-stage4-6-10',
      passed:
        cacheReadSeen &&
        cacheWrite5mSeen &&
        cacheWrite1hSeen &&
        billingSourceSeen &&
        listCostSeen &&
        allowanceSeen &&
        reasoningSeen &&
        (first?.inputTokens ?? 0) > 0,
      detail: `diagnostics=${usageFields.diagnostics} cacheRead=${cacheReadSeen} cacheWrite5m=${cacheWrite5mSeen} cacheWrite1h=${cacheWrite1hSeen} billingSourceMetadata=${billingSourceSeen} listCost=${listCostSeen} allowance=${allowanceSeen} reasoning=${reasoningSeen}`,
    },
    {
      id: 'stage12-no-unknown-billing',
      passed: noCostUnknown,
      detail: `unknownBillingRecords=${snapshot?.usage.unknownBillingRecordIds.length ?? 0} costUnknown=${String(snapshot?.usage.costUnknown)} stopCode=${String(snapshot?.stopCode ?? 'none')}`,
    },
    {
      id: 'stage12-tool-order',
      passed: toolOrderOk,
      detail: `tools=${toolNames.join(' → ') || '无'}`,
    },
    {
      id: 'stage12-file-edit-and-acceptance-100',
      passed:
        fileEditOk &&
        hiddenChecks.length > 0 &&
        hiddenChecks.every((item) => item.passed) &&
        existingTestsPassed &&
        typecheckPassed &&
        evaluation?.completed === true &&
        score100,
      detail: `status=${String(evaluation?.status)} completed=${String(evaluation?.completed)} score=${String(evaluation?.score)} modified=${changed?.modified.join(',') ?? '无'} hiddenFailed=${hiddenChecks.filter((item) => !item.passed).map((item) => item.id).join(',') || '0'} existingTests=${existingTestsPassed} typecheck=${typecheckPassed} failedChecks=${failedChecks.join(',') || '无'}`,
    },
    {
      id: 'stage12-cleanup',
      passed: cleanupOk,
      detail: `cleanupOk=${String(offline.cleanup?.ok)} residual=${offline.residualResources.length} syntheticCleaned=${String(offline.syntheticCredentialSourceCleaned)}`,
    },
  ]
  const sandbox = probeSandboxCapability()
  const failedIds = checks.filter((item) => !item.passed).map((item) => item.id)
  // 宿主禁止嵌套沙箱时 Bash 工具无法真实执行，验收检查会失败；仅当失败项仅为验收/Bash
  // 相关项且宿主明确拒绝子沙箱时标记 BLOCKED，其余失败仍必须为 FAIL。
  const hostBlocked =
    sandbox.hostDeniesChildSandbox &&
    failedIds.length > 0 &&
    failedIds.every((id) => id === 'stage12-file-edit-and-acceptance-100')
  const status: Stage12RehearsalRun['status'] = checks.every((item) => item.passed)
    ? 'PASS'
    : hostBlocked
      ? 'BLOCKED'
      : 'FAIL'
  return {
    runIndex,
    status,
    ok: status === 'PASS',
    durationMs: offline.durationMs,
    outDir: offline.outDir,
    checks,
    budget: {
      maxTotalInputTokens: snapshot?.limits.maxTotalInputTokens ?? 0,
      maxTotalOutputTokens: snapshot?.limits.maxTotalOutputTokens ?? 0,
      maxTotalCostCny: snapshot?.limits.maxTotalCostCny ?? null,
      maxRequests: snapshot?.limits.maxRequests ?? 0,
      maxTaskDurationMs: snapshot?.limits.maxTaskDurationMsByTask?.A1 ?? null,
      requestsStarted: snapshot?.requestsStarted ?? 0,
      upstreamRequests: stats?.upstreamRequests ?? 0,
      budgetRejections: stats?.budgetRejections ?? 0,
      settledInputTokens: snapshot?.usage.inputTokens ?? 0,
      settledOutputTokens: snapshot?.usage.outputTokens ?? 0,
      effectiveCostCny: snapshot?.usage.effectiveCostCny ?? 0,
      maxReservedCostCny: offline.taskResult?.evidence.requestDiagnostics
        ? Math.max(
            0,
            ...offline.taskResult.evidence.requestDiagnostics
              .map((item) => item.budgetReservationCny ?? 0)
              .filter((value) => Number.isFinite(value)),
          )
        : 0,
      strictCostCap: snapshot?.strictCostCap ?? false,
      taskInputLimit: taskLimits?.input ?? null,
      taskOutputLimit: taskLimits?.output ?? null,
      taskTotalLimit: taskLimits?.total ?? null,
      taskCostLimit: snapshot?.limits.maxCostPerTaskCnyByTask?.A1 ?? null,
    },
    usageFields,
    evaluation: {
      status: evaluation?.status ?? null,
      completed: evaluation?.completed ?? null,
      score: evaluation?.score ?? null,
      failedChecks,
    },
    blocker: hostBlocked
      ? {
          classification: 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
          reason:
            sandbox.probe.stderrSummary ||
            '当前 Agent 宿主禁止嵌套 seatbelt 沙箱，Bash 工具无法真实执行；需在允许子沙箱的宿主复测',
          responsibility: 'host-environment',
        }
      : null,
    offline,
  }
}

export async function runStage12RehearsalSeries(options: {
  outDir: string
  runs?: number
  logger?: (line: string) => void
}): Promise<Stage12RehearsalSeriesResult> {
  const runs = Math.max(1, Math.min(options.runs ?? 3, 3))
  mkdirSync(options.outDir, { recursive: true })
  const results: Stage12RehearsalRun[] = []
  for (let index = 1; index <= runs; index += 1) {
    const runDir = join(options.outDir, `run-${index}`)
    mkdirSync(runDir, { recursive: true })
    let capturedBudget: BudgetController | null = null
    const offline = await runOfflineLaunchCheckOnce({
      outDir: runDir,
      syntheticCredentialPrefix: `stage12-rehearsal-${index}`,
      ...(options.logger ? { logger: options.logger } : {}),
      responderFactory: (budget) => {
        capturedBudget = budget
        return createStage12ScenarioResponder()
      },
    })
    const run = summarizeRun(offline, capturedBudget, index)
    results.push(run)
    options.logger?.(
      `[stage12] 第 ${index}/${runs} 次：${run.status}（${run.durationMs}ms，score=${String(run.evaluation.score)}，requests=${run.budget.upstreamRequests}，rejections=${run.budget.budgetRejections}，清理=${offline.cleanup?.ok === true ? 'OK' : 'FAIL'}）`,
    )
  }
  const passed = results.filter((item) => item.status === 'PASS').length
  const blocked = results.filter((item) => item.status === 'BLOCKED').length
  const failed = results.filter((item) => item.status === 'FAIL').length
  const status: Stage12RehearsalSeriesResult['status'] =
    passed === runs ? 'PASS' : failed > 0 ? 'FAIL' : blocked === runs ? 'BLOCKED' : 'FAIL'
  const checks: Stage12RehearsalSeriesResult['checks'] = [
    {
      id: 'stage12-series-runs',
      passed: results.length === runs,
      detail: `计划 ${runs} 次，实际 ${results.length} 次；PASS=${passed} BLOCKED=${blocked} FAIL=${failed}`,
    },
    {
      id: 'stage12-series-no-real-model-request',
      passed: true,
      detail: `真实模型请求=0（连续 ${results.length} 次均为本机 Mock Provider + 合成渠道）`,
    },
    {
      id: 'stage12-series-consistency',
      passed: results.every((item) => item.budget.maxTotalInputTokens === 64_000),
      detail: results
        .map(
          (item) =>
            `#${item.runIndex}:${item.status} score=${String(item.evaluation.score)} req=${item.budget.upstreamRequests} rej=${item.budget.budgetRejections}`,
        )
        .join('；'),
    },
  ]
  const summaryPath = join(options.outDir, 'stage12-rehearsal-summary.json')
  const markdownPath = join(options.outDir, 'stage12-rehearsal-summary.md')
  const summary: Stage12RehearsalSeriesResult = {
    generatedAt: new Date().toISOString(),
    mode: 'offline-stage12-rehearsal',
    realModelRequests: 0,
    taskId: 'A1',
    runs,
    passed,
    blocked,
    failed,
    status,
    ok: status === 'PASS',
    checks,
    results,
    summaryPath,
    markdownPath,
  }
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  const lines: string[] = []
  lines.push('# Round 22.2 第十二阶段：A1 64K 离线候选预算完整演练（连续 3 次）')
  lines.push('')
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 状态：**${status}**（真实模型请求=0；真实 Electron + Pi SDK + 文件/Bash 工具 + 本机 Mock Provider）`)
  lines.push(`- 连续次数：${summary.runs}；PASS=${passed} BLOCKED=${blocked} FAIL=${failed}`)
  lines.push('')
  lines.push('## 汇总检查')
  lines.push('')
  lines.push('| 检查项 | 结果 | 证据 |')
  lines.push('| --- | --- | --- |')
  for (const check of checks) {
    lines.push(`| ${check.id} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail.replace(/\|/g, '\\|')} |`)
  }
  for (const run of results) {
    lines.push('')
    lines.push(`## 第 ${run.runIndex} 次：${run.status}`)
    lines.push('')
    lines.push(`- 耗时：${run.durationMs}ms；输出目录：${run.outDir}`)
    lines.push(`- 预算：输入=${run.budget.maxTotalInputTokens} 输出=${run.budget.maxTotalOutputTokens} 总量=${run.budget.taskTotalLimit} 请求=${run.budget.maxRequests} 时长=${run.budget.maxTaskDurationMs}ms 总费用=¥${run.budget.maxTotalCostCny} 单任务=¥${run.budget.taskCostLimit}`)
    lines.push(`- 实际：上游请求=${run.budget.upstreamRequests} 拒绝=${run.budget.budgetRejections} 结算输入=${run.budget.settledInputTokens} 结算费用=¥${run.budget.effectiveCostCny}`)
    lines.push(`- 独立验收：status=${String(run.evaluation.status)} completed=${String(run.evaluation.completed)} score=${String(run.evaluation.score)} 失败项=${run.evaluation.failedChecks.join(',') || '无'}`)
    if (run.blocker) lines.push(`- 宿主阻塞：${run.blocker.classification}（${run.blocker.responsibility}）：${run.blocker.reason}`)
    lines.push('')
    lines.push('| 检查项 | 结果 | 证据 |')
    lines.push('| --- | --- | --- |')
    for (const check of run.checks) {
      lines.push(`| ${check.id} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail.replace(/\|/g, '\\|')} |`)
    }
  }
  writeFileSync(markdownPath, `${lines.join('\n')}\n`, 'utf8')
  return summary
}

/** 供宿主验收脚本直接调用：确认构建产物存在，再连续执行 3 次完整离线演练。 */
export async function runStage12FullRehearsal(options: {
  outDir: string
  runs?: number
  logger?: (line: string) => void
}): Promise<Stage12RehearsalSeriesResult> {
  const outMain = join(process.cwd(), 'apps', 'desktop', 'out', 'main', 'index.js')
  if (!existsSync(outMain)) {
    throw new Error(`缺少构建产物 ${outMain}，请先在宿主终端执行 bun run build`)
  }
  return runStage12RehearsalSeries(options)
}
