import { describe, expect, it } from 'vitest'
import { parseRound22Options, buildPreflight, buildFirstBatchPlan, HARD_MAX_REAL_BUDGET_CNY } from './preflight'
import { buildComparisonSummary, summarizeComparison, AGENT_CONFIGS } from './comparison'
import { buildEvaluationReport, renderHtmlReport, renderMarkdownReport } from './report'
import { BudgetController } from './budget'
import { getTask } from './catalog'
import { evaluateTask } from './evaluator'

const okEnv = {}

describe('第二十二轮预检、默认 dry-run 与报告', () => {
  it('默认 mode 为 dry-run 且真实调用禁用', () => {
    const options = parseRound22Options([], okEnv)
    expect(options.mode).toBe('dry-run')
    expect(options.authorized).toBe(false)
    expect(options.errors).toEqual([])
  })

  it('real-provider 缺少授权/预算确认时被拒绝', () => {
    const missing = parseRound22Options(['--mode', 'real-provider', '--first-batch'], okEnv)
    expect(missing.authorized).toBe(false)
    expect(missing.errors.some((item) => item.includes('授权'))).toBe(true)
    expect(missing.errors.some((item) => item.includes('confirm-budget'))).toBe(true)

    const envOnly = parseRound22Options(['--mode', 'real-provider'], { NIOMA_EVAL_REAL_AUTHORIZED: '1' })
    expect(envOnly.authorized).toBe(false)
    expect(envOnly.errors.length).toBeGreaterThan(0)

    const tooMuch = parseRound22Options(
      ['--mode', 'real-provider', '--authorized', '--confirm-budget', String(HARD_MAX_REAL_BUDGET_CNY + 1)],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(tooMuch.errors.some((item) => item.includes('硬上限'))).toBe(true)

    const ok = parseRound22Options(
      ['--mode', 'real-provider', '--authorized', '--confirm-budget', '3'],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(ok.authorized).toBe(true)
    expect(ok.errors).toEqual([])
    expect(ok.strictCostCap).toBe(true)
  })

  it('预检展示模型/渠道/任务/请求/Token/时长/费用/工具权限/数据范围', () => {
    const options = parseRound22Options(['--mode', 'dry-run'], okEnv)
    const preflight = buildPreflight(options)
    expect(preflight.dryRun).toBe(true)
    expect(preflight.realCallEnabled).toBe(false)
    expect(preflight.toolPermissions.touchesRealUserProjects).toBe(false)
    expect(preflight.toolPermissions.readsApiKeyValues).toBe(false)
    expect(preflight.dataScope.length).toBeGreaterThan(0)
    expect(preflight.plan.tasks).toHaveLength(10)
    expect(preflight.channel.note).toContain('未读取任何凭据内容')
    expect(preflight.checks.find((item) => item.id === 'plan-structure')?.passed).toBe(true)
  })

  it('首批计划逐项包含 Token/时长/费用/最坏预算/严格上限', () => {
    const plan = buildFirstBatchPlan({ repeats: 2 })
    expect(plan.tasks).toHaveLength(10)
    expect(plan.repeats).toBe(2)
    expect(plan.tasks.every((task) => task.strictCostCapCny > 0 && task.maxDurationMs > 0)).toBe(true)
    expect(plan.totalWorstCaseCostCny).toBeLessThanOrEqual(plan.strictTotalCostCapCny)
    expect(plan.maxTotalRequests).toBeGreaterThan(0)
  })

  it('离线/Mock 报告的 REAL MODEL 指标必须为 NOT RUN', async () => {
    const task = getTask('A1')
    const evaluation = await evaluateTask(task, {
      workspaceDir: '',
      initialFiles: task.initialFiles,
      mode: 'dry-run',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'dry-run',
        runtimeStatus: 'not-run',
        finalText: '',
        toolCalls: [],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
      },
    })
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'mock-provider',
      evaluations: [evaluation],
      extras: { budget: new BudgetController({ pricing: undefined }).snapshot() },
    })
    expect(report.realModelMetrics.status).toBe('NOT RUN')
    expect(report.realModelMetrics.metrics.fullSuccessRate).toBe('NOT RUN')
    expect(report.dataSourceLabel).toContain('Mock Provider')
    const md = renderMarkdownReport(report)
    expect(md).toContain('NOT RUN')
    expect(md).toContain('Mock Provider')
    const html = renderHtmlReport(report)
    expect(html).toContain('NOT RUN')
    expect(html).toContain('Mock Provider')
  })

  it('真实模型报告只有真实执行后才标记 RUN', async () => {
    const task = getTask('A1')
    const evaluation = await evaluateTask(task, {
      workspaceDir: '',
      initialFiles: task.initialFiles,
      mode: 'real-provider',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'real-provider',
        runtimeStatus: 'not-run',
        finalText: '',
        toolCalls: [],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
      },
    })
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations: [evaluation],
    })
    expect(report.realModelMetrics.status).toBe('NOT RUN')
    expect(report.realModelMetrics.metrics.fullSuccessRate).toBe('NOT RUN')
  })

  it('单 Agent / 多 Agent 对比指标口径与 NOT RUN 标记', () => {
    const summary = buildComparisonSummary({ model: 'mock', dataSource: 'not-run', observationsByConfig: {} })
    expect(summary.realModelStatus).toBe('NOT RUN')
    expect(summary.configs.map((item) => item.configId)).toEqual(['single', 'multi-2', 'multi-4'])
    expect(summary.configs.every((item) => item.passRate === null)).toBe(true)

    const config = AGENT_CONFIGS.find((item) => item.id === 'multi-2')!
    const metrics = summarizeComparison({
      config,
      dataSource: 'mock-provider',
      observations: [
        {
          taskId: 'A1',
          passed: true,
          durationMs: 100,
          requestCount: 2,
          inputTokens: 1000,
          outputTokens: 200,
          costCny: 0.01,
          childDeliveries: [
            { agentId: 'c1', status: 'completed', changedFiles: ['a.ts'], verified: true, startedAt: 0, finishedAt: 80 },
            { agentId: 'c2', status: 'completed', changedFiles: [], verified: false, startedAt: 20, finishedAt: 90 },
          ],
          failureReasons: [],
        },
        {
          taskId: 'A2',
          passed: false,
          durationMs: 50,
          requestCount: 1,
          inputTokens: 500,
          outputTokens: 100,
          costCny: 0.005,
          childDeliveries: [],
          failureReasons: ['core-requirement-unmet'],
        },
      ],
    })
    expect(metrics.executedTasks).toBe(2)
    expect(metrics.passRate).toBe(0.5)
    expect(metrics.childDeliveryRate).toBe(0.5)
    expect(metrics.overlapRate).not.toBeNull()
    expect(metrics.avgCostPerSuccessCny).toBeCloseTo(0.015, 6)
    expect(metrics.avgDurationPerSuccessMs).toBe(150)
    expect(metrics.failureReasons['core-requirement-unmet']).toBe(1)
  })
})
