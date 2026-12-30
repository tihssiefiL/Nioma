/**
 * Round 22.2 第七阶段：评测报告口径与归因回归。
 *
 * - 费用未知不得展示为实际/结算 0 元，区分 UNKNOWN / 真实零成本 / 订阅内消耗 / 本地估算 / 预算结算；
 * - Bash 宿主权限失败归因宿主环境，不计为模型能力失败或产品缺陷；
 * - 未得到有效验收的任务不进入有效能力样本；
 * - 保留原始评分与失败证据；工具失败保留工具名/错误码/退出码/脱敏摘要；
 * - 失败诊断明确展示当前阻断环节与责任归属。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getTask } from './catalog'
import { evaluateTask } from './evaluator'
import { BudgetController } from './budget'
import { buildEvaluationReport, renderMarkdownReport } from './report'
import { buildExecutionFailureReport, renderFailureReportMarkdown } from './diagnostics'
import { collectEvalRuntimeDiagnostics } from './runtime-env'

const task = getTask('A1')
const pricing = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}
const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'nioma-stage7-report-'))
  tempDirs.push(workspace)
  mkdirSync(join(workspace, 'src'), { recursive: true })
  mkdirSync(join(workspace, 'tests'), { recursive: true })
  writeFileSync(join(workspace, 'src/discount.ts'), task.initialFiles['src/discount.ts']!)
  writeFileSync(join(workspace, 'tests/discount-existing.test.ts'), task.initialFiles['tests/discount-existing.test.ts']!)
  writeFileSync(join(workspace, 'tsconfig.json'), task.initialFiles['tsconfig.json']!)
  return workspace
}

describe('Round 22.2 第七阶段：费用与归因报告口径', () => {
  it('费用未知时不展示 0 元结算，并区分订阅消耗/本地估算/标价成本', async () => {
    const workspace = makeWorkspace()
    const budget = new BudgetController(
      {
        strictCostCap: true,
        maxRequests: 5,
        maxTotalCostCny: 5,
        pricing,
        billing: { mode: 'subscription', fxUsdToCny: 7.3, fxSource: 'test' },
      },
      () => 1000,
    )
    const reservation = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 2000, estimatedOutputTokens: 100 })
    budget.settleRequest(reservation.reservationId!, {
      usage: {
        inputTokens: 10340,
        outputTokens: 134,
        reasoningTokens: 8,
        unknownBillingItems: ['unclassified-usage:opencode.billing_source'],
        unknownBillingDiagnostics: [
          {
            path: 'usage.opencode.billing_source',
            valueType: 'string',
            marker: 'unclassified-usage:opencode.billing_source',
            category: 'confirmed-non-billing-metadata',
            basis: '测试：未知计费字段拦截',
          },
        ],
        costInfo: {
          reports: [
            {
              field: 'usage.cost',
              amount: 0,
              currency: 'USD',
              source: 'provider-reported',
              unit: 'USD/request',
              confidence: 'inferred',
            },
            {
              field: 'usage.opencode.list_cost',
              amount: 0.0016314,
              currency: 'USD',
              source: 'provider-list-price',
              unit: 'USD/request',
              confidence: 'inferred',
              channelScope: 'opencode-go',
            },
          ],
          allowance: {
            field: 'usage.opencode.allowance',
            amount: 0.00097884,
            consumed: true,
            unit: 'UNKNOWN',
            confidence: 'unverified',
            channelScope: 'opencode-go',
          },
          providerReportedZero: true,
          billingModeHint: 'subscription',
        },
      },
      usageReported: true,
    })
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
    expect(cost.effectiveCny).toBeNull()
    expect(cost.effectiveStatus).toBe('UNKNOWN')
    expect(cost.effectiveDisplay).toContain('UNKNOWN')
    expect(cost.effectiveDisplay).not.toBe('¥0')
    expect(cost.trueZeroCost).toBe('UNKNOWN')
    expect(cost.subscriptionAllowanceConsumedCount).toBe(1)
    // 未知计费记录不落入已结算本地估算；标价成本仍单独保留。
    expect(cost.providerListCostCny).toBeGreaterThan(0)
    const md = renderMarkdownReport(report)
    expect(md).toContain('预算结算（effective）：UNKNOWN')
    expect(md).not.toContain('预算结算（effective）：¥0')
    expect(md).toContain('订阅额度消耗：1 条')
    expect(md).toContain('本地保守估算：¥')
    expect(md).toContain('Provider 标价成本')
    expect(md).toContain('真实零成本判定：UNKNOWN')
    // 有效能力样本排除预算/协议阻断任务
    expect(report.summary.validEvaluatedTasks).toBe(0)
    expect(report.summary.validCapabilityPassRateDisplay).toContain('N/A')
    // 原始评分与失败证据保留
    expect(evaluation.score).toBeGreaterThanOrEqual(0)
    expect(evaluation.hardFailures.length).toBeGreaterThan(0)
  })

  it('Bash 宿主沙箱失败归因宿主环境：不计模型能力失败与产品缺陷，保留工具失败证据', async () => {
    const workspace = makeWorkspace()
    const evaluation = await evaluateTask(task, {
      workspaceDir: workspace,
      mode: 'real-provider',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'real-provider',
        runtimeStatus: 'failed',
        finalText: '已完成',
        toolCalls: [
          { name: 'read', status: 'ok', durationMs: 5 },
          {
            name: 'bash',
            status: 'error',
            durationMs: 20,
            output: 'sandbox-exec: sandbox_apply: Operation not permitted\n\nCommand exited with code 71',
            error: true,
          },
        ],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
        toolExecutionEvidence: 'complete',
        requestDiagnostics: [
          {
            requestId: 'r1',
            localRequestId: 'proxy-1',
            sequence: 1,
            requestKind: 'initial',
            startedAt: 1,
            requestKindTag: 'initial',
            toolExecutions: [
              { name: 'read', success: true, durationMs: 5, status: 'ok' },
              {
                name: 'bash',
                success: false,
                durationMs: 20,
                status: 'error',
                exitCode: 71,
                errorCode: 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
                errorSummary: 'sandbox-exec: sandbox_apply: Operation not permitted Command exited with code 71',
                failureAttribution: 'host-environment',
              },
            ],
          } as never,
        ],
      },
    })
    expect(evaluation.toolFailureEvidence?.length).toBe(1)
    expect(evaluation.toolFailureEvidence?.[0]).toMatchObject({
      name: 'bash',
      errorCode: 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
      exitCode: 71,
      failureAttribution: 'host-environment',
    })
    expect(evaluation.failureClassification).toBe('eval-infrastructure-failure')
    expect(evaluation.countsAsValidCapabilitySample).toBe(false)
    // 原始评分/硬失败保留，不篡改
    expect(evaluation.status).toBe('failed')
    expect(evaluation.hardFailures.length).toBeGreaterThan(0)
    expect(evaluation.score).toBeLessThan(100)

    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations: [evaluation],
      extras: { plannedTasks: 1 },
    })
    expect(
      report.productDefectsPrioritized.some((item) => item.title.includes('工具执行环境受限')),
    ).toBe(true)
    expect(
      report.productDefectsPrioritized.some((item) => item.title === '工具调用失败与恢复语义'),
    ).toBe(false)
    expect(
      report.productDefectsPrioritized.find((item) => item.title.includes('工具执行环境受限'))?.responsibility,
    ).toBe('host-environment')
    expect(report.summary.validEvaluatedTasks).toBe(0)
    const md = renderMarkdownReport(report)
    expect(md).toContain('工具执行失败证据')
    expect(md).toContain('HOST_SANDBOX_DENIES_CHILD_SANDBOX')
    expect(md).toContain('71')
    expect(md).toContain('host-environment')
  })

  it('失败诊断明确责任归属与当前阻断环节，并保留工具失败证据', () => {
    const runtimeDiagnostics = collectEvalRuntimeDiagnostics()
    const preflightFailure = buildExecutionFailureReport({
      mode: 'real-provider',
      taskIds: ['A1'],
      runtimeDiagnostics,
      failureStage: 'tool-preflight',
      errorCategory: 'tool-capability',
      error:
        '工具能力预检阻断：宿主外层沙箱禁止创建嵌套 seatbelt 子沙箱（sandbox-exec: Operation not permitted / exit 71）',
      modelRequestStarted: false,
      realModelRequests: 0,
      upstreamRequests: 0,
      toolFailures: [
        {
          toolName: 'bash',
          errorCode: 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
          exitCode: 71,
          errorSummary: 'sandbox-exec: sandbox_apply: Operation not permitted Command exited with code 71',
          failureAttribution: 'host-environment',
        },
      ],
      cleanupReports: [],
    })
    expect(preflightFailure.failureClassification).toBe('eval-infrastructure-failure')
    expect(preflightFailure.responsibility).toBe('host-environment')
    expect(preflightFailure.blocker.stage).toBe('tool-preflight')
    expect(preflightFailure.blocker.paidProviderAccessed).toBe(false)
    expect(preflightFailure.countsAsValidCapabilitySample).toBe(false)
    expect(preflightFailure.attribution.countsAsModelCompletionRate).toBe(false)
    const preflightMd = renderFailureReportMarkdown(preflightFailure)
    expect(preflightMd).toContain('责任归属：host-environment')
    expect(preflightMd).toContain('当前阻断环节：tool-preflight')
    expect(preflightMd).toContain('HOST_SANDBOX_DENIES_CHILD_SANDBOX')
    expect(preflightMd).toContain('| 71 |')

    const protocolFailure = buildExecutionFailureReport({
      mode: 'real-provider',
      taskIds: ['A1'],
      runtimeDiagnostics,
      failureStage: 'model-request',
      errorCategory: 'model-provider',
      error: '严格费用上限模式下出现费用未知记录，停止后续调用：unclassified-usage:opencode.billing_source',
      modelRequestStarted: true,
      realModelRequests: 1,
      upstreamRequests: 1,
      tokenAndBudget: {
        inputTokens: 10340,
        outputTokens: 134,
        reasoningTokens: 8,
        settlementStatus: 'unknown',
        reservedCny: 0,
        settledCny: 'UNKNOWN',
        providerMeteredCostCny: 'UNKNOWN',
        localEstimatedCostCny: 'UNKNOWN',
        unknownBillingCount: 1,
        budgetRejections: 1,
      },
      cleanupReports: [],
    })
    expect(protocolFailure.failureClassification).toBe('provider-protocol-incompatible')
    expect(protocolFailure.responsibility).toBe('provider')
    expect(protocolFailure.blocker.paidProviderAccessed).toBe(true)
  })
})
