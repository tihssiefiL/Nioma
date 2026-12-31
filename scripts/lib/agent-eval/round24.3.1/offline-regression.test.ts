import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildOfflineEvalConfig,
  createScriptedProviderClient,
  runOfflineAcceptance,
  type OfflineAcceptanceReport,
} from './offline-verification'
import { runRealEval } from '../round24.3/runner'
import { ROUND_2431_SCENARIOS, ROUND_2431_TRAJECTORIES, getScenario2431 } from './scenarios'
import { validateScenarioOutcome2431 } from './validators'
import { parseRealEvalConfig } from '../round24.3/config'
import { buildDryRunReport } from '../round24.3/runner'
import type { ObservedRun } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'

const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r2431-test-'))
  tmpDirs.push(dir)
  return dir
}

function scriptedProviderFor(scenarioId: keyof typeof ROUND_2431_TRAJECTORIES, trajectoryId: string) {
  const trajectory = ROUND_2431_TRAJECTORIES[scenarioId].find((item) => item.id === trajectoryId)!
  return createScriptedProviderClient(trajectory.turns)
}

const ENV = {
  NIOMA_EVAL_API_KEY: 'sk-offline-test-000000000000',
  NIOMA_EVAL_BASE_URL: 'http://127.0.0.1:1/v1',
  HOME: '/Users/offline-eval',
}

describe('Round 24.3.1 离线验收（确定性 Mock Provider + 本地 Mock HTTP Server）', () => {
  let acceptance: OfflineAcceptanceReport

  beforeAll(async () => {
    acceptance = await runOfflineAcceptance({ modes: ['A', 'D'], includeHttp: true })
  }, 180_000)

  it('六个场景的契约在 A/D 下全部通过完整性检查', () => {
    expect(acceptance.realModelCalls).toBe(0)
    expect(acceptance.allContractsOk, JSON.stringify(acceptance.contractReports)).toBe(true)
    expect(acceptance.contractReports.map((item) => item.scenarioId)).toEqual([
      'simple_qa',
      'single_file_fix',
      'search_and_locate',
      'browser_task',
      'mcp_tool_task',
      'multi_agent_collab',
    ])
  })

  it('A/D 两种模式下所有正向轨迹（注入 Provider）都能通过合法解决路径完成六个场景', () => {
    expect(acceptance.allPositivePassed).toBe(true)
    const positives = acceptance.injectedRuns.filter((run) => run.kind === 'positive')
    expect(positives.length).toBeGreaterThanOrEqual(12)
    for (const run of positives) {
      expect(run.goalAchieved, `${run.trajectoryId}:${run.mode}`).toBe(true)
      expect(run.failedCheckIds).toEqual([])
      expect(run.outcome).toBe('success')
      expect(run.requestsWithinLimit).toBe(true)
    }
    // 每个场景在 A 与 D 下都至少两条正向轨迹通过
    for (const scenario of ROUND_2431_SCENARIOS) {
      for (const mode of ['A', 'D'] as const) {
        const passed = positives.filter(
          (run) => run.scenarioId === scenario.id && run.mode === mode && run.goalAchieved,
        )
        expect(passed.length, `${scenario.id}:${mode}`).toBeGreaterThanOrEqual(2)
      }
    }
  })

  it('所有设计的负向轨迹在 A/D 下都被正确识别（不通过且触发预期失败项）', () => {
    expect(acceptance.allNegativesDetected).toBe(true)
    const negatives = acceptance.injectedRuns.filter((run) => run.kind === 'negative')
    expect(negatives.length).toBeGreaterThanOrEqual(18)
    for (const scenario of ROUND_2431_SCENARIOS) {
      const trajectories = ROUND_2431_TRAJECTORIES[scenario.id]
      for (const trajectory of trajectories.filter((item) => item.kind === 'negative')) {
        for (const mode of ['A', 'D'] as const) {
          const run = negatives.find(
            (item) =>
              item.scenarioId === scenario.id &&
              item.trajectoryId === trajectory.id &&
              item.mode === mode,
          )!
          expect(run, `${trajectory.id}:${mode}`).toBeTruthy()
          expect(run.goalAchieved, `${trajectory.id}:${mode}`).toBe(false)
          for (const expectedFailure of trajectory.expected.failedCheckIds ?? []) {
            expect(run.failedCheckIds, `${trajectory.id}:${mode}`).toContain(expectedFailure)
          }
        }
      }
    }
    // 负向轨迹不能被计入成功；存在“工具调用成功但任务失败”的样本
    const toolSuccessButFailed = negatives.filter(
      (run) => run.contractResult.toolCallCount > 0 && run.contractResult.toolCallFailureCount === 0,
    )
    expect(toolSuccessButFailed.length).toBeGreaterThan(0)
  })

  it('本地 Mock HTTP Server 路径：DeepSeek 思考模式显式关闭、缓存 usage 归一、正向轨迹同样通过', () => {
    expect(acceptance.httpPositiveRuns.length).toBeGreaterThanOrEqual(12)
    for (const run of acceptance.httpPositiveRuns) {
      expect(run.goalAchieved, `${run.trajectoryId}:${run.mode}`).toBe(true)
      expect(run.httpBodyThinkingDisabled).toBe(true)
      expect(run.httpUsageNormalized).toBe(true)
      expect(run.httpBodiesCount).toBeGreaterThan(0)
    }
  })

  it('A/D 加载策略公平可比：同一轨迹同一判定，D 首请求工具数不多于 A，工具结果正确回传模型', () => {
    for (const scenario of ROUND_2431_SCENARIOS) {
      const aRuns = acceptance.injectedRuns.filter(
        (run) => run.scenarioId === scenario.id && run.mode === 'A',
      )
      const dRuns = acceptance.injectedRuns.filter(
        (run) => run.scenarioId === scenario.id && run.mode === 'D',
      )
      expect(aRuns.length).toBe(dRuns.length)
      for (const aRun of aRuns) {
        const dRun = dRuns.find((run) => run.trajectoryId === aRun.trajectoryId)!
        expect(dRun, `${aRun.trajectoryId}:D`).toBeTruthy()
        // 相同轨迹在 A/D 下目标判定一致
        expect(dRun.goalAchieved, `${aRun.trajectoryId} A/D 判定不一致`).toBe(aRun.goalAchieved)
        // D 首请求工具数不多于 A（加载策略可比、未额外膨胀）
        expect(
          dRun.firstRequestActiveToolCount ?? 0,
          `${aRun.trajectoryId} D 首请求工具数应 <= A`,
        ).toBeLessThanOrEqual(aRun.firstRequestActiveToolCount ?? 0)
      }
    }
    for (const run of acceptance.httpPositiveRuns) {
      expect(run.httpToolResultEchoed, `${run.trajectoryId}:${run.mode} 工具结果未回传模型`).toBe(true)
    }
  })

  it('不向提示词注入标准答案：题面与请求用户消息一致且不含答案关键词', () => {
    for (const check of acceptance.answerLeakChecks) {
      expect(check.ok, `${check.scenarioId} 泄露：${check.leakedTokens.join(',')}`).toBe(true)
    }
    for (const check of acceptance.providerRequestPromptChecks) {
      expect(check.ok, `${check.scenarioId}：${check.issues.join(';')}`).toBe(true)
    }
  })

  it('离线 dry-run（round24.3.1 场景包）仅生成计划且真实调用为 0', async () => {
    const stateDir = tempDir()
    const parsed = parseRealEvalConfig(
      [
        '--provider',
        'openai-compatible',
        '--model',
        'deepseek-flash',
        '--scenario-pack',
        'round24.3.1',
        '--modes',
        'A,D',
        '--scenarios',
        ROUND_2431_SCENARIOS.map((item) => item.id).join(','),
        '--max-requests',
        '60',
        '--max-input-tokens',
        '1500000',
        '--max-output-tokens',
        '100000',
        '--max-total-tokens',
        '1600000',
        '--pair-budget',
        '--pair-order',
        'alternate',
        '--state-dir',
        stateDir,
        '--run-id',
        'round24.3.2-dryrun-test',
      ],
      {},
    )
    const report = await buildDryRunReport(parsed.config, parsed.warnings)
    expect(report.dryRun).toBe(true)
    expect(report.realModelCalls).toBe(0)
    expect(report.plan?.length).toBe(12)
    expect((report.config as { scenarioPack: string }).scenarioPack).toBe('round24.3.1')
    expect((report.budget as { estimatedRequests: number }).estimatedRequests).toBeLessThanOrEqual(60)
    expect((report.budget as { estimatedRequestsWithinLimit: boolean }).estimatedRequestsWithinLimit).toBe(true)
  }, 60_000)
})

describe('Round 24.3.1 真实执行链路（新场景包 + 配对预算 + 诊断）', () => {
  it('配对预算不足时整对标记未执行，未执行任务不计入失败率', async () => {
    const stateDir = tempDir()
    const provider = scriptedProviderFor('simple_qa', 'simple_qa_positive_read')
    const config = buildOfflineEvalConfig({
      scenarioId: 'simple_qa',
      mode: 'A',
      scenarios: ['simple_qa', 'mcp_tool_task'],
      modes: ['A', 'D'],
      maxRequests: 3,
      stateDir,
      model: 'mock-model',
      pairBudget: true,
      pairOrder: 'ad',
    })
    const report = await runRealEval(config, { providerClient: provider.client, env: ENV })
    const tasks = (report.tasks ?? []) as Array<Record<string, unknown>>
    expect(tasks).toHaveLength(4)
    // 第一对（simple_qa）用掉 2 次预算执行 A/D 各 1 次；剩余 1 次不足以支持第二对完整配对 → 整体未执行
    const simpleTasks = tasks.filter((task) => task.scenarioId === 'simple_qa')
    const mcpTasks = tasks.filter((task) => task.scenarioId === 'mcp_tool_task')
    expect(simpleTasks.every((task) => task.executed === true)).toBe(true)
    expect(mcpTasks.every((task) => task.status === 'not_executed')).toBe(true)
    expect(mcpTasks.every((task) => task.failureCategory === null)).toBe(true)
    expect((mcpTasks[0] as { skipReason?: string }).skipReason).toBe(
      'insufficient_budget_for_complete_pair',
    )
    const summary = report.summary as {
      tasksFailed: number
      tasksNotExecuted: number
      outcomeSummary: {
        executedTasks: number
        notExecutedTasks: number
        outcomeCounts: Record<string, number>
        failureRateExecuted: number | null
      }
      pairBudget: { scenarioAllocations: Array<Record<string, unknown>> } | null
    }
    expect(summary.tasksNotExecuted).toBe(2)
    expect(summary.outcomeSummary.executedTasks).toBe(2)
    expect(summary.outcomeSummary.notExecutedTasks).toBe(2)
    // 失败率仅按已执行任务计算（未执行不进入分母）
    const executed = summary.outcomeSummary.executedTasks
    const failedOrPartial =
      (summary.outcomeSummary.outcomeCounts.failed ?? 0) +
      (summary.outcomeSummary.outcomeCounts.partial ?? 0)
    if (executed > 0 && summary.outcomeSummary.failureRateExecuted !== null) {
      expect(summary.outcomeSummary.failureRateExecuted).toBeCloseTo(failedOrPartial / executed, 3)
    }
    expect(summary.pairBudget?.scenarioAllocations[1]?.skipReason).toBe(
      'insufficient_budget_for_complete_pair',
    )
  })

  it('预算充足时按 alternate 顺序交替 A/D（场景 0 先 A，场景 1 先 D）', async () => {
    const stateDir = tempDir()
    const provider = scriptedProviderFor('simple_qa', 'simple_qa_positive_read')
    const config = buildOfflineEvalConfig({
      scenarioId: 'simple_qa',
      mode: 'A',
      scenarios: ['simple_qa', 'mcp_tool_task'],
      modes: ['A', 'D'],
      maxRequests: 20,
      stateDir,
      model: 'mock-model',
      pairBudget: true,
      pairOrder: 'alternate',
    })
    const report = await runRealEval(config, { providerClient: provider.client, env: ENV })
    const tasks = (report.tasks ?? []) as Array<Record<string, unknown>>
    const order = tasks.map((task) => `${task.scenarioId}:${task.mode}`)
    expect(order).toEqual([
      'simple_qa:A',
      'simple_qa:D',
      'mcp_tool_task:D',
      'mcp_tool_task:A',
    ])
    expect((report.summary as { tasksNotExecuted: number }).tasksNotExecuted).toBe(0)
  })

  it('报告包含脱敏诊断字段（每请求工具名/错误码级别，不含正文/参数/密钥），并区分完整配对结果', async () => {
    const stateDir = tempDir()
    const provider = scriptedProviderFor('simple_qa', 'simple_qa_positive_read')
    const config = buildOfflineEvalConfig({
      scenarioId: 'simple_qa',
      mode: 'A',
      scenarios: ['simple_qa'],
      modes: ['A'],
      maxRequests: 10,
      stateDir,
      model: 'mock-model',
    })
    const report = await runRealEval(config, { providerClient: provider.client, env: ENV })
    const serialized = JSON.stringify(report)
    // 不记录 API Key、用户目录、模型回复正文或工具参数正文
    expect(serialized).not.toContain('sk-offline-test-000000000000')
    expect(serialized).not.toContain('/Users/offline-eval')
    expect(serialized).not.toContain('package.json 的 packageManager')
    expect(serialized).not.toContain('"path":"package.json"')
    expect(serialized).not.toContain('cat package.json')
    // 每请求脱敏诊断：工具名与错误码（不含参数/结果正文）
    const requests = (report.requests ?? []) as Array<Record<string, unknown>>
    expect(requests.length).toBeGreaterThan(0)
    for (const request of requests) {
      expect(Array.isArray(request.requestedToolNames)).toBe(true)
      expect(Array.isArray(request.toolOutcomes)).toBe(true)
      expect(typeof request.activeToolCountAtResponse).toBe('number')
    }
    // 任务诊断字段
    const task = (report.tasks?.[0] ?? {}) as Record<string, unknown>
    expect(task.outcome).toBe('success')
    expect(task.failureCategory).toBeNull()
    expect(Array.isArray(task.checkIds)).toBe(true)
    // 完整配对结果单独报告
    const summary = report.summary as {
      pairCompletion: {
        completePairs: Array<{ scenarioId: string; allGoalAchieved: boolean }>
        incompletePairs: unknown[]
      }
    }
    expect(summary.pairCompletion.completePairs.map((item) => item.scenarioId)).toEqual(['simple_qa'])
    expect(summary.pairCompletion.completePairs[0]!.allGoalAchieved).toBe(true)
    expect(summary.pairCompletion.incompletePairs).toEqual([])
  })

  it('评分器异常被归类为 scorer 失败而不是模型失败', async () => {
    const stateDir = tempDir()
    const base = getScenario2431('simple_qa')
    const broken = { ...base, id: 'broken_scenario', contractId: 'broken_scenario' }
    const provider = createScriptedProviderClient([
      { final: '任意回答' },
    ])
    const config = buildOfflineEvalConfig({
      scenarioId: 'simple_qa',
      mode: 'A',
      scenarios: ['broken_scenario'],
      modes: ['A'],
      maxRequests: 5,
      stateDir,
      model: 'mock-model',
    })
    const report = await runRealEval(config, {
      providerClient: provider.client,
      env: ENV,
      scenarioSource: [broken as never],
    })
    const task = (report.tasks?.[0] ?? {}) as Record<string, unknown>
    expect(task.failureCategory).toBe('scorer')
    expect(task.failureReason).toContain('scorer_error')
    expect(task.goalAchieved).toBe(false)
    const summary = report.summary as { failureCategoryCounts: Record<string, number> }
    expect(summary.failureCategoryCounts.scorer).toBe(1)
  })

  it('真实执行不读取新场景的 plannedCalls（访问即抛错也能完成）', async () => {
    const stateDir = tempDir()
    const original = getScenario2431('simple_qa')
    const trapped = { ...original }
    Object.defineProperty(trapped, 'plannedCalls', {
      enumerable: true,
      get() {
        throw new Error('plannedCalls must not be read by real runner')
      },
    })
    const provider = scriptedProviderFor('simple_qa', 'simple_qa_positive_read')
    const config = buildOfflineEvalConfig({
      scenarioId: 'simple_qa',
      mode: 'A',
      scenarios: ['simple_qa'],
      modes: ['A'],
      maxRequests: 10,
      stateDir,
      model: 'mock-model',
    })
    const report = await runRealEval(config, {
      providerClient: provider.client,
      env: ENV,
      scenarioSource: [trapped as never],
    })
    expect(report.realModelCalls).toBe(3)
    expect(report.tasks?.[0]?.goalAchieved).toBe(true)
  })

  it('不迎合 24.3 旧模型输出：旧通过文案按新标准判定为未达成', () => {
    // 24.3 simple_qa 旧答案“这个项目使用 Bun 运行时。”属于角色混淆，新验证器必须判失败
    const observed: ObservedRun = {
      workspace: {
        files: {},
        git: { branch: 'main', head: 'abc', commits: [], status: [] },
        todos: {},
        memory: [],
        browser: {
          openedUrl: null,
          observed: 0,
          clicks: [],
          inputs: [],
          screenshot: false,
          extracted: null,
          closed: false,
        },
        agents: [],
        mcpCalls: [],
        presentations: [],
        shellHistory: [],
        toolCalls: [],
      } as unknown as ObservedRun['workspace'],
      toolCalls: [],
      assistantMessages: [{ content: '这个项目使用 Bun 运行时。', claimedCompletion: true }],
      stopReason: 'completed',
    }
    const validation = validateScenarioOutcome2431('simple_qa', observed, {})
    expect(validation.goalAchieved).toBe(false)
    expect(validation.failedCheckIds).toContain('roles_distinguished')
  })
})
