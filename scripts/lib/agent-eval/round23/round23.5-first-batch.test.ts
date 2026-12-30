import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { firstBatchTasks, getTask } from '../round22/catalog'
import { BudgetController } from '../round22/budget'
import { buildPreflight, buildRealBudgetLimits, buildReportTargetExtras, parseRound22Options } from '../round22/preflight'
import { buildTurnBudgetEnv } from '../round22/runtime-budget-env'
import { buildEvaluationReport, renderMarkdownReport } from '../round22/report'
import { evaluateReferenceTask, evaluateTask } from '../round22/evaluator'
import { runEvaluatorValidation } from '../round22/selftest'
import { createRecordingProxy } from '../recording-proxy'
import { serveLocalHttp } from '../local-http-server'
import {
  FIRST_BATCH_BUDGET_PROFILES,
  FIRST_BATCH_10_TASK_IDS,
  CALIBRATED_TASK_BUDGET_SPECS,
  CALIBRATED_TASK_BUDGET_BY_ID,
  computeCalibratedTaskBudget,
  computeMultiAgentSubBudgetCaps,
} from './first-batch-10'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r235-test-home-'))
  tempDirs.push(home)
  writeFileSync(
    join(home, 'channels.json'),
    JSON.stringify([
      {
        id: 'test-channel',
        provider: 'opencode-go',
        label: 'OpenCode Go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        models: ['deepseek-v4.1-flash'],
      },
    ]),
    'utf8',
  )
  return home
}

const PRICE_ARGS = ['--price-input', '4', '--price-output', '16']

describe('Round 23.5 首批 10 项任务预算与可观测性', () => {
  it('10 项任务逐项独立校准，不统一成 64K，三种候选方案费用上界可核算', () => {
    expect(FIRST_BATCH_10_TASK_IDS).toHaveLength(10)
    expect(CALIBRATED_TASK_BUDGET_SPECS.map((item) => item.taskId)).toEqual([...FIRST_BATCH_10_TASK_IDS])
    const maxInputs = new Set(CALIBRATED_TASK_BUDGET_SPECS.map((item) => item.maxInputTokens))
    expect(maxInputs.size).toBeGreaterThan(4)
    const budgets = firstBatchTasks().map((task) => computeCalibratedTaskBudget(CALIBRATED_TASK_BUDGET_BY_ID[task.id]!, {
      inputPerMillionCny: 4,
      outputPerMillionCny: 16,
      cacheReadPerMillionCny: 1,
      cacheWritePerMillionCny: 4,
      reasoningPerMillionCny: 16,
    }))
    const standardWorst = Math.round(budgets.reduce((sum, item) => sum + item.strictCostCapCny, 0) * 1e6) / 1e6
    expect(standardWorst).toBeCloseTo(9.872, 6)
    expect(standardWorst).toBeLessThanOrEqual(10)
    const economy = FIRST_BATCH_BUDGET_PROFILES['r23-economy']
    expect(economy.taskIds).toEqual(['A1', 'A4', 'B1', 'B4', 'C1', 'E1'])
    expect(economy.omittedTaskIds).toEqual(['C2', 'D1', 'D4', 'F1'])
    const economyWorst = budgets
      .filter((item) => economy.taskIds.includes(item.taskId))
      .reduce((sum, item) => sum + item.strictCostCapCny, 0)
    expect(economyWorst).toBeCloseTo(4.368, 6)
    expect(economyWorst).toBeLessThanOrEqual(5)
    const sevenLowestWorst = budgets
      .filter((item) => ['A1', 'A4', 'B1', 'B4', 'C1', 'C2', 'E1'].includes(item.taskId))
      .reduce((sum, item) => sum + item.strictCostCapCny, 0)
    expect(sevenLowestWorst).toBeGreaterThan(5)
    const batch1 = FIRST_BATCH_BUDGET_PROFILES['r23-batch-1']
    const batch2 = FIRST_BATCH_BUDGET_PROFILES['r23-batch-2']
    expect([...batch1.taskIds, ...batch2.taskIds].sort()).toEqual([...FIRST_BATCH_10_TASK_IDS].sort())
    expect(batch1.totalCostCapCny + batch2.totalCostCapCny).toBeCloseTo(standardWorst, 6)
    expect(batch1.totalCostCapCny).toBeCloseTo(2.112, 6)
    expect(batch2.totalCostCapCny).toBeCloseTo(7.76, 6)
    // 多 Agent 父子子预算与 F1 总上限一致且不重复相加。
    const f1 = computeCalibratedTaskBudget(CALIBRATED_TASK_BUDGET_BY_ID.F1!, {
      inputPerMillionCny: 4,
      outputPerMillionCny: 16,
      cacheReadPerMillionCny: 1,
      cacheWritePerMillionCny: 4,
      reasoningPerMillionCny: 16,
    })
    const sub = computeMultiAgentSubBudgetCaps(CALIBRATED_TASK_BUDGET_BY_ID.F1!, {
      inputPerMillionCny: 4,
      outputPerMillionCny: 16,
      cacheReadPerMillionCny: 1,
      cacheWritePerMillionCny: 4,
      reasoningPerMillionCny: 16,
    })!
    expect(sub.parent.maxInputTokens + sub.children.count * sub.children.perChild.maxInputTokens).toBe(f1.maxInputTokens)
    expect(sub.parent.maxOutputTokens + sub.children.count * sub.children.perChild.maxOutputTokens).toBe(f1.maxOutputTokens)
    expect(sub.aggregate.strictCostCapCny).toBeCloseTo(f1.strictCostCapCny, 6)
  })

  it('标准型/经济型/分批型预检与预算控制器一致，超出覆盖范围明确拒绝', () => {
    const home = makeHome()
    const common = ['--channel-id', 'test-channel', '--model', 'deepseek-v4.1-flash', ...PRICE_ARGS]
    const standard = buildPreflight(
      parseRound22Options(
        ['--mode', 'dry-run', '--first-batch', '--budget-profile', 'r23-standard', '--confirm-budget', '10', ...common],
        {},
      ),
      { homes: [home] },
    )
    expect(standard.ok).toBe(true)
    expect(standard.plan.budgetProfile).toBe('r23-standard')
    expect(standard.plan.taskIds).toEqual([...FIRST_BATCH_10_TASK_IDS])
    expect(standard.plan.totalWorstCaseCostCny).toBeCloseTo(9.872, 6)
    expect(standard.plan.maxTotalRequests).toBe(82)
    expect(standard.plan.tasks.find((item) => item.taskId === 'F1')?.multiAgentBudget).toBeTruthy()
    expect(standard.plan.tasks.every((item) => typeof item.maxRequests === 'number')).toBe(true)
    const limits = buildRealBudgetLimits(standard.plan, standardOptions(standard))
    expect(limits.maxRequestsByTask?.F1).toBe(17)
    expect(limits.maxRequestsByTask?.E1).toBe(5)
    expect(limits.maxRequests).toBe(82)
    expect(limits.maxTotalCostCny).toBe(10)
    expect(limits.maxRetries).toBe(0)
    expect(buildReportTargetExtras(standard).budgetProfile).toMatchObject({
      id: 'r23-standard',
      planId: 'r23-standard',
      taskCount: 10,
      maxTotalCostCny: 10,
    })

    const economy = buildPreflight(
      parseRound22Options(
        ['--mode', 'dry-run', '--tasks', 'A1,A4,B1,B4,C1,E1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
        {},
      ),
      { homes: [home] },
    )
    expect(economy.ok).toBe(true)
    expect(economy.plan.totalWorstCaseCostCny).toBeCloseTo(4.368, 6)

    const uncovered = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1,C2,D1,D4,F1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
      {},
    )
    expect(uncovered.errors.some((item) => item.includes('仅覆盖任务'))).toBe(true)
    expect(buildPreflight(uncovered, { homes: [home] }).ok).toBe(false)

    const sevenLow = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1,A4,B1,B4,C1,C2,E1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
      {},
    )
    const sevenPreflight = buildPreflight(sevenLow, { homes: [home] })
    expect(sevenPreflight.ok).toBe(false)
    expect(sevenLow.errors.some((item) => item.includes('仅覆盖任务'))).toBe(true)

    const batch1 = buildPreflight(
      parseRound22Options(
        ['--mode', 'dry-run', '--tasks', 'A1,A4,B1', '--budget-profile', 'r23-batch-1', '--confirm-budget', '2.112', ...common],
        {},
      ),
      { homes: [home] },
    )
    expect(batch1.ok).toBe(true)
    expect(batch1.plan.strictTotalCostCapCny).toBeCloseTo(2.112, 6)
    const batch2 = buildPreflight(
      parseRound22Options(
        ['--mode', 'dry-run', '--tasks', 'B4,C1,C2,D1,D4,E1,F1', '--budget-profile', 'r23-batch-2', '--confirm-budget', '7.76', ...common],
        {},
      ),
      { homes: [home] },
    )
    expect(batch2.ok).toBe(true)
    expect(batch2.plan.strictTotalCostCapCny).toBeCloseTo(7.76, 6)
  })

  it('单任务最大请求数由预算控制器硬拦截，运行时环境只读剩余额度', () => {
    const budget = new BudgetController(
      {
        maxRequests: 4,
        maxRequestsByTask: { A1: 2, B1: 1 },
        pricing: { inputPerMillionCny: 4, outputPerMillionCny: 16 },
      },
      () => 1000,
    )
    const a1First = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    const a1Second = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    const a1Third = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(a1First.allowed).toBe(true)
    expect(a1Second.allowed).toBe(true)
    expect(a1Third.allowed).toBe(false)
    expect(a1Third.code).toBe('TASK_REQUEST_LIMIT')
    // A1 单任务停止不阻断 B1（全局仍有额度）。
    const b1First = budget.reserveRequest({ taskId: 'B1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(b1First.allowed).toBe(true)
    const b1Second = budget.reserveRequest({ taskId: 'B1', estimatedInputTokens: 100, estimatedOutputTokens: 10 })
    expect(b1Second.allowed).toBe(false)
    expect(b1Second.code).toBe('TASK_REQUEST_LIMIT')
    const env = buildTurnBudgetEnv({ budget, taskId: 'A1' })
    // A1 已用 2/2（在途），剩余请求 0；总剩余 1 也取更严格值。
    expect(Number(env.NIOMA_TURN_BUDGET_MAX_REQUESTS ?? env['NIOMA_TURN_BUDGET_MAX_REQUESTS'])).toBe(0)
  })

  it('每次请求记录暴露工具数量/声明状态/Schema Token/收尾阶段/剩余请求，不落请求正文', async () => {
    let hits = 0
    const upstream = serveLocalHttp({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        hits += 1
        return new Response(
          JSON.stringify({
            id: 'resp',
            model: 'mock',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      },
    })
    const proxy = createRecordingProxy(`${upstream.url.origin}/v1`, { taskId: 'A1' })
    try {
      const baseHeaders = {
        'Content-Type': 'application/json',
        'x-nioma-eval-kind': 'tool-followup',
        'x-nioma-eval-ownership': 'main',
        'x-nioma-eval-attempt': '1',
        'x-nioma-eval-session': 's1',
        'x-nioma-eval-agent': 'main',
        'x-nioma-eval-final-answer-only': '1',
        'x-nioma-eval-tools-withheld': '1',
        'x-nioma-eval-remaining-requests': '1',
      }
      const first = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { ...baseHeaders, 'x-nioma-eval-kind': 'initial' },
        body: JSON.stringify({
          model: 'mock',
          messages: [{ role: 'user', content: 'hello' }],
          tools: [
            { type: 'function', function: { name: 'read', description: 'read file', parameters: { type: 'object' } } },
            { type: 'function', function: { name: 'write', description: 'write file', parameters: { type: 'object' } } },
          ],
        }),
      })
      await first.text()
      const second = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify({
          model: 'mock',
          messages: [{ role: 'user', content: 'final answer only' }],
        }),
      })
      await second.text()
      await proxy.waitForIdle()
      const [d1, d2] = proxy.diagnostics
      expect(d1.exposedToolCount).toBe(2)
      expect(d1.toolDeclarationsIncluded).toBe(true)
      expect(d1.toolSchemaEstimatedTokens).toBeGreaterThan(0)
      expect(d2.exposedToolCount).toBe(0)
      expect(d2.toolDeclarationsIncluded).toBe(false)
      expect(d2.toolSchemaEstimatedTokens).toBe(0)
      expect(d2.finalAnswerOnly).toBe(true)
      expect(d2.toolsWithheld).toBe(true)
      expect(d2.remainingRequests).toBe(1)
      const serialized = JSON.stringify(proxy.diagnostics)
      expect(serialized).not.toContain('read file')
      expect(serialized).not.toContain('write file')
      expect(hits).toBe(2)
    } finally {
      proxy.stop()
      upstream.stop(true)
    }
  })

  it('完成判定分别记录宿主交付物数量与最终答复正常终止证据，多 Agent 费用/质量可核对', async () => {
    const a1 = getTask('A1')
    const workspace = mkdtempSync(join(tmpdir(), 'nioma-r235-a1-'))
    tempDirs.push(workspace)
    mkdirSync(join(workspace, 'src'), { recursive: true })
    mkdirSync(join(workspace, 'tests'), { recursive: true })
    writeFileSync(join(workspace, 'src/discount.ts'), a1.referenceFiles!['src/discount.ts']!)
    writeFileSync(join(workspace, 'tests/discount-existing.test.ts'), a1.initialFiles['tests/discount-existing.test.ts']!)
    writeFileSync(join(workspace, 'tsconfig.json'), a1.initialFiles['tsconfig.json']!)
    const evaluation = await evaluateTask(a1, {
      workspaceDir: workspace,
      mode: 'real-provider',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'real-provider',
        runtimeStatus: 'completed',
        finalText: '已完成折扣修复。',
        lastAssistant: { finishReason: 'stop', hasToolCalls: false, hasText: true, outcome: 'completed', isFinalAnswer: true },
        toolCalls: [
          { name: 'write', status: 'ok' },
          { name: 'bash', status: 'ok', input: { command: 'bun test' } },
        ],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
      },
    })
    expect(evaluation.deliverablesHostIdentified).toBe(true)
    expect(evaluation.deliverablesHostCount).toBe(1)
    expect(evaluation.finalAnswerNormalTermination).toBe(true)
    expect(evaluation.agentFinalAnswerCompleted).toBe(true)

    const f1 = await evaluateReferenceTask(getTask('F1'), { mode: 'offline' })
    expect(f1.completed).toBe(true)
    expect(f1.multiAgentSummary).toMatchObject({
      delegationOccurred: true,
      childDeliveryCount: 3,
      resultIntegrationQuality: 'complete',
    })
    expect(f1.multiAgentSummary?.duplicateWorkRatio).toBe(0)
  })

  it('报告模板输出总体/有效/部分/假完成/自主验证/最终答复/纠错/平均 Token/费用/耗时/P50/P95 与分母', async () => {
    const validation = await runEvaluatorValidation({ taskIds: ['A1'] })
    expect(validation.positive.failures).toEqual([])
    const base = await evaluateReferenceTask(getTask('A1'), { mode: 'offline' })
    const eval1 = {
      ...base,
      durationMs: 1000,
      agentSelfVerified: true,
      agentFinalAnswerCompleted: true,
      toolFailureEvidence: [
        { name: 'bash', success: false, errorCode: 'COMMAND_FAILED', exitCode: 1, failureAttribution: 'model' },
      ],
      completed: true,
      status: 'completed' as const,
    }
    const eval2 = {
      ...base,
      durationMs: 3000,
      agentSelfVerified: false,
      agentFinalAnswerCompleted: false,
      completed: false,
      status: 'failed' as const,
    }
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'mock-provider',
      evaluations: [eval1, eval2],
      extras: { plannedTasks: 10 },
    })
    expect(report.summary.agentSelfVerificationRateDisplay).toBe('1/2（50.0%）')
    expect(report.summary.finalAnswerCompletionRateDisplay).toBe('1/2（50.0%）')
    expect(report.summary.selfCorrectionRateDisplay).toBe('1/1（100.0%）')
    expect(report.summary.avgDurationMs).toBe(2000)
    expect(report.summary.p50DurationMs).toBe(1000)
    expect(report.summary.p95DurationMs).toBe(3000)
    expect(report.summary.durationSamples).toBe(2)
    const md = renderMarkdownReport(report)
    expect(md).toContain('自主验证率')
    expect(md).toContain('最终答复完成率')
    expect(md).toContain('P50 / P95')
    expect(md).toContain('1/2（50.0%）')
    expect(md).toContain('不代表计划 10 项')
  })
})

function standardOptions(preflight: ReturnType<typeof buildPreflight>) {
  return {
    maxConcurrency: 1,
    confirmBudgetCny: preflight.plan.strictTotalCostCapCny,
  }
}
