import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    // 使用隔离夹具 home（不依赖本机真实渠道配置）：以 official 已核实的 opencode-go 模型为准
    const home = mkdtempSync(join(tmpdir(), 'nioma-r22-preflight-'))
    try {
      writeFileSync(
        join(home, 'channels.json'),
        JSON.stringify([
          {
            id: 'ch-fixture',
            provider: 'opencode-go',
            label: 'OpenCode Go',
            baseUrl: 'https://opencode.ai/inference/go',
            models: ['deepseek-v4.1-flash'],
            createdAt: 1,
            updatedAt: 1,
          },
        ]),
      )
      const preflight = buildPreflight(options, { homes: [home] })
      expect(preflight.dryRun).toBe(true)
      expect(preflight.realCallEnabled).toBe(false)
      expect(preflight.toolPermissions.touchesRealUserProjects).toBe(false)
      expect(preflight.toolPermissions.readsApiKeyValues).toBe(false)
      expect(preflight.dataScope.length).toBeGreaterThan(0)
      expect(preflight.plan.tasks).toHaveLength(10)
      expect(preflight.channel.note).toContain('未读取任何凭据内容')
      expect(preflight.checks.find((item) => item.id === 'plan-structure')?.passed).toBe(true)
      expect(preflight.checks.find((item) => item.id === 'pricing-provenance')?.passed).toBe(true)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('首批计划逐项包含 Token/时长/费用/最坏预算/严格上限', () => {
    const plan = buildFirstBatchPlan({ repeats: 2 })
    expect(plan.tasks).toHaveLength(10)
    expect(plan.repeats).toBe(2)
    expect(plan.tasks.every((task) => task.strictCostCapCny > 0 && task.maxDurationMs > 0)).toBe(true)
    // 统一费用上界下 repeats=2 首批最坏预算为 16.032；按该金额配足预算后可通过
    expect(plan.totalWorstCaseCostCny).toBeCloseTo(16.032, 3)
    const funded = buildFirstBatchPlan({
      repeats: 2,
      strictTotalCostCapCny: plan.totalWorstCaseCostCny,
    })
    expect(funded.totalWorstCaseCostCny).toBeLessThanOrEqual(funded.strictTotalCostCapCny)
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

  it('报告区分计划/执行/有效验收/未执行/Mock/真实模型，所有通过率标注分母', async () => {
    const task = getTask('A1')
    const baseEvidence = {
      taskId: 'A1',
      mode: 'mock-provider' as const,
      runtimeStatus: 'not-run' as const,
      finalText: '',
      toolCalls: [],
      requestBodies: [],
      usage: [],
      childDeliveries: [],
    }
    const notRun = await evaluateTask(task, {
      workspaceDir: '',
      initialFiles: task.initialFiles,
      mode: 'mock-provider',
      skipCommands: true,
      evidence: baseEvidence,
    })
    const completed = { ...notRun, status: 'completed' as const, completed: true, score: 100, requirementCoverage: 1 }
    const failed = { ...notRun, status: 'failed' as const, completed: false, score: 20, requirementCoverage: 0.2 }
    const partial = { ...notRun, status: 'partially-completed' as const, completed: false, score: 60, requirementCoverage: 0.5 }
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'mock-provider',
      evaluations: [completed, failed, partial, notRun, notRun, notRun],
      extras: { plannedTasks: 10 },
    })
    expect(report.summary.plannedTasks).toBe(10)
    expect(report.summary.executedTasks).toBe(3)
    expect(report.summary.validEvaluatedTasks).toBe(3)
    expect(report.summary.notRunTasks).toBe(3)
    expect(report.summary.mockDataTasks).toBe(3)
    expect(report.summary.realModelDataTasks).toBe(0)
    expect(report.summary.fullSuccessRate).toBeCloseTo(1 / 3, 4)
    expect(report.summary.fullSuccessRateDisplay).toBe('1/3（33.3%）')
    expect(report.summary.validAcceptanceRateDisplay).toBe('1/3（33.3%）')
    expect(report.summary.rateDenominators).toEqual({ planned: 10, executed: 3, validEvaluated: 3, notRun: 3 })
    expect(report.realModelMetrics.status).toBe('NOT RUN')
    expect(report.realModelMetrics.denominatorNote).toContain('Mock/离线')
    const md = renderMarkdownReport(report)
    expect(md).toContain('计划任务数 | 10')
    expect(md).toContain('实际执行任务数 | 3')
    expect(md).toContain('有效验收任务数（completed/partial/failed） | 3')
    expect(md).toContain('未执行任务数 | 3')
    expect(md).toContain('Mock / 离线数据任务数 | 3')
    expect(md).toContain('真实模型数据任务数 | 0')
    expect(md).toContain('1/3（33.3%）')
    expect(md).toContain('不代表计划 10 项（或任务目录 30 项）真实模型全部通过')
    const html = renderHtmlReport(report)
    expect(html).toContain('计划 / 实际执行 / 有效验收 / 未执行')
    expect(html).toContain('10 / 3 / 3 / 3')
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
