import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetController } from '../round22/budget'
import { tokenBudgetFromSnapshot } from '../round22/offline-launch-check'
import { buildExecutionFailureReport, renderFailureReportMarkdown } from '../round22/diagnostics'
import { collectEvalRuntimeDiagnostics } from '../round22/runtime-env'
import { collectToolFailuresFromEvaluations } from '../round22/tool-failure-evidence'
import { buildEvaluationReport, renderMarkdownReport } from '../round22/report'
import { getTask } from '../round22/catalog'
import { evaluateTask } from '../round22/evaluator'
import { computeAgentExecutionDimensions } from '../round22/execution-dimensions'
import { ResponseUsageCollector } from '../round22/usage-capture'
import {
  mergeRequestDiagnosticsWithSteps,
  renderRequestDiagnosticsJsonl,
} from '../round22/diagnostic-merge'
import type { RequestDiagnostic } from '../round22/types'
import { buildTurnBudgetEnv } from '../round22/runtime-budget-env'
import { TURN_BUDGET_ENV } from '../../../../apps/desktop/src/runtime/turn-budget'
import { buildOfflineComparison } from './offline-compare'

const pricing = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}

describe('Round 23 诊断口径一致性', () => {
  it('同一次回复中的同名并行工具调用不再被去重掉', () => {
    const collector = new ResponseUsageCollector({ usageContext: { provider: 'opencode-go' } })
    const first = JSON.stringify({
      id: 'chatcmpl-parallel',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: 'call-1', function: { name: 'read' } },
              { index: 1, id: 'call-2', function: { name: 'read' } },
            ],
          },
          finish_reason: null,
        },
      ],
    })
    const last = JSON.stringify({
      id: 'chatcmpl-parallel',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
    })
    collector.feed(`data: ${first}\n\n`)
    collector.feed(`data: ${last}\n\n`)
    collector.feed('data: [DONE]\n\n')
    const final = collector.finish()
    expect(final.toolCallNames).toEqual(['read', 'read'])
  })

  it('工具诊断与最终 toolCalls 统一关联：补齐 success/退出码并重写 JSONL', () => {
    const diagnostics = [
      {
        localRequestId: 'proxy-req-1',
        sequence: 1,
        requestKind: 'initial',
        startedAt: 1,
        toolCallNames: ['read', 'read'],
        toolExecutions: [
          { name: 'read', success: 'UNKNOWN', durationMs: null },
          { name: 'read', success: 'UNKNOWN', durationMs: null },
        ],
      },
      {
        localRequestId: 'proxy-req-2',
        sequence: 2,
        requestKind: 'tool-followup',
        startedAt: 2,
        toolCallNames: ['bash'],
        toolExecutions: [{ name: 'bash', success: 'UNKNOWN', durationMs: null }],
      },
      {
        localRequestId: 'proxy-req-3',
        sequence: 3,
        requestKind: 'tool-followup',
        startedAt: 3,
        outcome: 'rejected-before-upstream',
      },
    ] as unknown as RequestDiagnostic[]
    const steps = [
      { name: 'read', status: 'ok', durationMs: 1, input: { path: 'src/discount.ts' } },
      { name: 'read', status: 'ok', durationMs: 2, input: { path: 'tests/discount-existing.test.ts' } },
      {
        name: 'bash',
        status: 'error',
        durationMs: 44,
        input: { command: 'ls -la && ls tests 2>/dev/null && cat package.json 2>/dev/null' },
        output: 'total 8\nCommand exited with code 1',
        execution: { exitCode: 1, timedOut: false, cancelled: false, terminationSignal: null },
      },
    ]
    const merged = mergeRequestDiagnosticsWithSteps(diagnostics, steps)
    expect(merged[0]?.toolExecutions?.map((item) => item.success)).toEqual([true, true])
    expect(merged[0]?.toolExecutions?.[1]?.durationMs).toBe(2)
    expect(merged[1]?.toolExecutions?.[0]?.success).toBe(false)
    expect(merged[1]?.toolExecutions?.[0]?.exitCode).toBe(1)

    const jsonl = renderRequestDiagnosticsJsonl(
      [
        {
          event: 'completed',
          taskId: 'A1',
          runId: 'A1',
          loggedAt: 100,
          record: diagnostics[0]!,
        },
        {
          event: 'rejected',
          taskId: 'A1',
          runId: 'A1',
          loggedAt: 200,
          record: diagnostics[2]!,
        },
      ],
      merged,
    )
    const lines = jsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; toolExecutions?: Array<{ success: unknown }> })
    expect(lines[0]?.event).toBe('completed')
    expect(lines[0]?.toolExecutions?.map((item) => item.success)).toEqual([true, true])
    expect(jsonl).not.toContain('UNKNOWN')
    expect(lines[1]?.event).toBe('rejected')
  })

  it('预算拒绝统计统一：预算控制器拒绝计数与失败诊断一致，不再误用未知费用记录数', () => {
    const budget = new BudgetController(
      { strictCostCap: false, maxRequests: 1, pricing },
      () => 1000,
    )
    const first = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 50 })
    expect(first.allowed).toBe(true)
    const second = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 50 })
    expect(second.allowed).toBe(false)
    expect(second.code).toBe('MAX_REQUESTS')
    const snapshot = budget.snapshot()
    expect(snapshot.budgetRejections).toBe(1)
    expect(snapshot.limits.maxRequests).toBe(1)
    const fromSnapshot = tokenBudgetFromSnapshot(budget)
    expect(fromSnapshot.budgetRejections).toBe(1)
    expect(fromSnapshot.budgetRejections).not.toBe(snapshot.usage.unknownCostRecordIds.length)
    expect(tokenBudgetFromSnapshot(budget, { budgetRejections: 4 }).budgetRejections).toBe(4)
  })

  it('失败报告工具名统一为 toolName，不出现 undefined', () => {
    const evaluation = {
      taskId: 'A1',
      toolFailureEvidence: [
        {
          name: 'bash',
          success: false,
          durationMs: 44,
          status: 'error',
          exitCode: 1,
          commandCategory: 'compound',
          errorSummary: 'Command exited with code 1',
          failureAttribution: 'execution-result',
          evidenceCompleteness: 'partial',
        },
      ],
    }
    const failures = collectToolFailuresFromEvaluations([evaluation as never])
    expect(failures[0]?.toolName).toBe('bash')
    const runtimeDiagnostics = collectEvalRuntimeDiagnostics()
    const report = buildExecutionFailureReport({
      mode: 'real-provider',
      taskIds: ['A1'],
      runtimeDiagnostics,
      failureStage: 'model-request',
      errorCategory: 'model-provider',
      error: new Error('已达到最大模型请求数量 5'),
      modelRequestStarted: true,
      realModelRequests: 6,
      upstreamRequests: 5,
      tokenAndBudget: { budgetRejections: 1, settlementStatus: 'settled' },
      toolFailures: failures as never,
    })
    expect(report.toolFailures[0]?.toolName).toBe('bash')
    const markdown = renderFailureReportMarkdown(report)
    expect(markdown).toContain('| A1 | bash |')
    expect(markdown).not.toContain('| A1 | undefined |')
    expect(markdown).toContain('预算拒绝=1')

    const legacy = buildExecutionFailureReport({
      mode: 'real-provider',
      taskIds: ['A1'],
      runtimeDiagnostics,
      error: new Error('x'),
      toolFailures: [{ name: 'bash', success: false } as never],
    })
    expect(legacy.toolFailures[0]?.toolName).toBe('bash')
  })

  it('完成状态四维口径：功能验收 / 自主验证 / 最终答复 / 整体状态彼此独立', async () => {
    const a1 = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        toolCalls: [
          { name: 'read', status: 'ok' },
          { name: 'bash', status: 'error', input: { command: 'ls -la && cat package.json' }, error: true },
          { name: 'read', status: 'ok' },
          { name: 'write', status: 'ok', input: { path: 'src/discount.ts' } },
        ],
      },
      checks: [{ id: 'A1-core', passed: true }],
    })
    expect(a1).toMatchObject({
      functionalAcceptancePassed: true,
      agentSelfVerified: false,
      agentFinalAnswerCompleted: false,
    })

    const verified = computeAgentExecutionDimensions({
      evidence: {
        finalText: '已完成并验证通过。',
        toolCalls: [
          { name: 'edit', status: 'ok', input: { path: 'src/discount.ts' } },
          { name: 'bash', status: 'ok', input: { command: 'bun test tests && tsc --noEmit' } },
        ],
      },
      checks: [{ id: 'A1-core', passed: true }],
    })
    expect(verified).toMatchObject({
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
      agentFinalAnswerCompleted: true,
    })

    const failedVerification = computeAgentExecutionDimensions({
      evidence: {
        finalText: '已修改但还有失败。',
        toolCalls: [
          { name: 'edit', status: 'ok' },
          { name: 'bash', status: 'error', input: { command: 'bun test tests' }, error: true },
        ],
      },
      checks: [{ id: 'A1-core', passed: false }],
    })
    expect(failedVerification.functionalAcceptancePassed).toBe(false)
    expect(failedVerification.agentSelfVerified).toBe(false)
    expect(failedVerification.agentFinalAnswerCompleted).toBe(true)

    // 真实 A1 参考实现：独立验收通过但预算中断导致无最终答复、未自主验证。
    const task = getTask('A1')
    const workspace = mkdtempSync(join(tmpdir(), 'nioma-r23-eval-'))
    try {
      mkdirSync(join(workspace, 'src'), { recursive: true })
      mkdirSync(join(workspace, 'tests'), { recursive: true })
      writeFileSync(join(workspace, 'src/discount.ts'), task.referenceFiles!['src/discount.ts']!)
      writeFileSync(
        join(workspace, 'tests/discount-existing.test.ts'),
        task.initialFiles['tests/discount-existing.test.ts']!,
      )
      writeFileSync(join(workspace, 'tsconfig.json'), task.initialFiles['tsconfig.json']!)
      const evaluation = await evaluateTask(task, {
        workspaceDir: workspace,
        mode: 'real-provider',
        skipCommands: true,
        evidence: {
          taskId: 'A1',
          mode: 'real-provider',
          runtimeStatus: 'budget-exhausted',
          finalText: '',
          toolCalls: [
            { name: 'read', status: 'ok' },
            { name: 'write', status: 'ok', input: { path: 'src/discount.ts' } },
          ],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          budgetStopped: true,
        },
      })
      expect(evaluation.status).toBe('blocked')
      expect(evaluation.overallStatus).toBe('blocked')
      expect(evaluation.completed).toBe(false)
      expect(evaluation.agentFinalAnswerCompleted).toBe(false)
      expect(typeof evaluation.functionalAcceptancePassed).toBe('boolean')
      expect(typeof evaluation.agentSelfVerified).toBe('boolean')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  it('低预算环境变量只读当前预算剩余额度，不提高上限', () => {
    const budget = new BudgetController(
      {
        strictCostCap: false,
        maxRequests: 5,
        maxTokensPerTaskByTask: { A1: { input: 64_000, output: 8_000, total: 72_000 } },
        maxTotalInputTokens: 64_000,
        maxTotalOutputTokens: 8_000,
        pricing,
      },
      () => 1000,
    )
    const env = buildTurnBudgetEnv({ budget, taskId: 'A1' })
    expect(env[TURN_BUDGET_ENV.maxRequests]).toBe('5')
    expect(env[TURN_BUDGET_ENV.maxInputTokens]).toBe('64000')
    expect(env[TURN_BUDGET_ENV.maxOutputTokens]).toBe('8000')
    expect(budget.snapshot().limits.maxRequests).toBe(5)
    expect(buildTurnBudgetEnv({ budget: null, taskId: 'A1' })).toEqual({})
  })

  it('离线对照：基线只读保留，优化与候选方案明确标记为离线推演', () => {
    const result = buildOfflineComparison({
      taskId: 'A1',
      plan: { maxRequests: 5, maxInputTokens: 64_000, maxOutputTokens: 8_000, worstCaseCostCny: 0.64 },
      requests: { received: 6, upstream: 5, budgetRejections: 1 },
      tokens: { input: 53_956, output: 622, cacheRead: 44_800 },
      settledCostCny: 0.091376,
      toolCalls: [
        { name: 'read', status: 'ok' },
        { name: 'bash', status: 'error' },
        { name: 'read', status: 'ok' },
        { name: 'read', status: 'ok' },
        { name: 'propose_plan', status: 'ok', output: '本会话不要求方案审批' },
        { name: 'write', status: 'ok' },
      ],
      checks: [{ id: 'A1-core', passed: true }],
      status: 'blocked',
      failureClassification: 'budget-aborted',
      score: 99.17,
      finalText: '',
    })
    expect(result.realBaselinePreserved).toMatchObject({
      status: 'blocked',
      score: 99.17,
      rawRecordModified: false,
    })
    expect(result.scenarios[0]).toMatchObject({
      id: 'original-5req-64k',
      source: 'measured-real-trace',
    })
    expect(result.scenarios[0]?.metrics.invalidPlanCalls).toBe(1)
    expect(result.scenarios[0]?.completion.overallStatus).toBe('blocked')
    expect(result.scenarios[1]).toMatchObject({
      id: 'optimized-5req-64k',
      source: 'offline-mechanism-projection',
    })
    expect(result.scenarios[1]?.metrics.requestsUpstream).toBe(4)
    expect(result.scenarios[1]?.metrics.requestsRejected).toBe(0)
    expect(result.scenarios[1]?.metrics.invalidPlanCalls).toBe(0)
    expect(result.scenarios[1]?.completion).toMatchObject({
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
      agentFinalAnswerCompleted: true,
    })
    expect(result.scenarios[2]?.budget).toMatchObject({
      maxRequests: 7,
      maxInputTokens: 96_000,
    })
    expect(result.comparisonType).toBe('offline-projection-not-real-model-measurement')
  })
})
