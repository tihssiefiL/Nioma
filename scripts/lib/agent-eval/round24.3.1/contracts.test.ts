import { describe, expect, it } from 'vitest'
import {
  ROUND_2431_CONTRACTS,
  ROUND_2431_SCENARIOS,
  ROUND_2431_TRAJECTORIES,
  getContract2431,
  getScenario2431,
} from './scenarios'
import { simulateTrajectoryDirect } from './offline-eval'
import { evaluateContractIntegrity, availableToolNames } from './contract-check'
import type { ScenarioId2431, ScenarioTrajectory } from './types'
import { checkIdsForScenario } from './validators'
import type { Scenario2431 } from './scenarios'

function contractScenario(id: ScenarioId2431): Scenario2431 {
  return getScenario2431(id)
}

describe('Round 24.3.1 场景契约完整性（六场景）', () => {
  it('六个场景均有独立契约、至少两条合法路径与至少三条负向样本', () => {
    expect(ROUND_2431_SCENARIOS.map((item) => item.id)).toEqual([
      'simple_qa',
      'single_file_fix',
      'search_and_locate',
      'browser_task',
      'mcp_tool_task',
      'multi_agent_collab',
    ])
    for (const scenario of ROUND_2431_SCENARIOS) {
      const contract = getContract2431(scenario.id as ScenarioId2431)
      expect(contract.userGoal).toBe(scenario.userInput)
      expect(contract.legalSolutionPaths.length).toBeGreaterThanOrEqual(2)
      expect(contract.negativeSamples.length).toBeGreaterThanOrEqual(3)
      expect(contract.positiveSamples.length).toBeGreaterThanOrEqual(2)
      expect(contract.maxRequests).toBeGreaterThanOrEqual(2)
      expect(contract.scoringCriteria.map((item) => item.checkId)).toEqual(
        checkIdsForScenario(scenario.id as ScenarioId2431),
      )
      expect(contract.forbiddenBehaviors.length).toBeGreaterThan(0)
      expect(contract.requiredEvidence.length).toBeGreaterThan(0)
    }
  })

  it('答案关键词不出现在用户题面/可见上下文，且必需文件与允许工具都真实存在', () => {
    for (const scenario of ROUND_2431_SCENARIOS) {
      const contract = getContract2431(scenario.id as ScenarioId2431)
      const visible = [
        scenario.userInput,
        ...(typeof (scenario.context as { projectInstructions?: unknown } | undefined)?.projectInstructions ===
        'string'
          ? [(scenario.context as { projectInstructions: string }).projectInstructions]
          : []),
        ...(scenario.history ?? []).map((item) => String((item as { content?: unknown }).content ?? '')),
      ].join('\n')
      for (const token of contract.answerTokens) {
        const haystack = visible.toLowerCase()
        const normalized = token.toLowerCase()
        const leaked = /^[a-z0-9_-]+$/i.test(token)
          ? new RegExp(`(^|[^a-z0-9_])${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`).test(
              haystack,
            )
          : haystack.includes(normalized)
        expect(leaked, `${scenario.id} 泄露答案关键词 ${token}`).toBe(false)
      }
      for (const required of contract.initialWorkspace.requiredFiles) {
        expect(Object.keys(scenario.seed.files ?? {})).toContain(required)
      }
      const catalog = availableToolNames(scenario)
      for (const tool of contract.allowedTools) {
        expect(catalog.has(tool), `${scenario.id} 允许工具不存在：${tool}`).toBe(true)
      }
    }
  })

  it('每条正/负向轨迹在 A/D 两种加载模式下自动通过契约完整性检查', async () => {
    for (const scenario of ROUND_2431_SCENARIOS) {
      const id = scenario.id as ScenarioId2431
      const trajectories = ROUND_2431_TRAJECTORIES[id]
      const results = []
      for (const trajectory of trajectories) {
        for (const mode of ['A', 'D'] as const) {
          const run = await simulateTrajectoryDirect(contractScenario(id), mode, trajectory)
          results.push({
            trajectoryId: trajectory.id,
            kind: trajectory.kind,
            mode,
            goalAchieved: run.goalAchieved,
            failedCheckIds: run.failedCheckIds,
            checkIds: run.checkIds,
            toolCallCount: run.toolCallCount,
            toolCallFailureCount: run.toolCallFailureCount,
          })
        }
      }
      const report = evaluateContractIntegrity({
        contract: getContract2431(id),
        scenario: contractScenario(id),
        trajectories,
        results,
      })
      expect(report.issues, `${scenario.id}: ${JSON.stringify(report.issues)}`).toEqual([])
      expect(report.ok).toBe(true)
      expect(report.checkedPositiveTrajectories).toBeGreaterThanOrEqual(2)
      expect(report.checkedNegativeTrajectories).toBeGreaterThanOrEqual(3)
    }
  }, 120_000)

  it('契约检查能拒绝：题面与目标不一致、答案泄露、隐藏文件要求、样本不足', () => {
    const scenario = contractScenario('simple_qa')
    const contract = getContract2431('simple_qa')
    const trajectory = ROUND_2431_TRAJECTORIES.simple_qa[0]!
    const baseResults = [
      {
        trajectoryId: trajectory.id,
        kind: trajectory.kind,
        mode: 'A' as const,
        goalAchieved: true,
        failedCheckIds: [],
        checkIds: checkIdsForScenario('simple_qa'),
        toolCallCount: 2,
        toolCallFailureCount: 0,
      },
    ]

    const leaked = evaluateContractIntegrity({
      contract: {
        ...contract,
        answerTokens: ['包管理器'],
        userGoal: 'x',
        legalSolutionPaths: [],
        negativeSamples: [],
        positiveSamples: [],
      },
      scenario,
      trajectories: [trajectory],
      results: baseResults,
    })
    expect(leaked.issues.map((item) => item.code)).toEqual(
      expect.arrayContaining(['missing_goal', 'answer_leak', 'insufficient_legal_paths']),
    )

    // 使用题面完全未提“文件/present”的 mcp 场景验证隐藏文件要求
    const mcpScenario = contractScenario('mcp_tool_task')
    const mcpContract = getContract2431('mcp_tool_task')
    const mcpTrajectory = ROUND_2431_TRAJECTORIES.mcp_tool_task[0]!
    const hidden = evaluateContractIntegrity({
      contract: {
        ...mcpContract,
        scoringCriteria: [
          ...mcpContract.scoringCriteria,
          { checkId: 'present_called', description: '必须 present 交付 report.md', basis: '额外文件交付' },
        ],
      },
      scenario: mcpScenario,
      trajectories: [mcpTrajectory],
      results: [
        {
          trajectoryId: mcpTrajectory.id,
          kind: mcpTrajectory.kind,
          mode: 'A',
          goalAchieved: true,
          failedCheckIds: [],
          checkIds: checkIdsForScenario('mcp_tool_task'),
          toolCallCount: 1,
          toolCallFailureCount: 0,
        },
      ],
    })
    expect(hidden.issues.some((item) => item.code === 'hidden_requirement')).toBe(true)
    expect(hidden.issues.some((item) => item.code === 'unused_declared_check')).toBe(true)
  })

  it('若任务要求文件交付，必须在题面明确文件名与内容（正向示例）', () => {
    // 文件交付场景：题面明确 report.md，评分标准才允许要求 present + 文件
    const scenario = contractScenario('multi_agent_collab')
    const withFilePrompt: Scenario2431 = {
      ...scenario,
      userInput:
        '并行派发两个只读分析子任务分析 src/auth.ts 与 src/cache.ts，并将汇总写入 report.md 后通过 present 交付。',
    }
    const contract = getContract2431('multi_agent_collab')
    const report = evaluateContractIntegrity({
      contract: {
        ...contract,
        userGoal: withFilePrompt.userInput,
        scoringCriteria: [
          ...contract.scoringCriteria,
          { checkId: 'present_called', description: 'present 交付 report.md', basis: '题面明确要求写入 report.md 并交付' },
        ],
      },
      scenario: withFilePrompt,
      trajectories: [ROUND_2431_TRAJECTORIES.multi_agent_collab[0]!],
      results: [],
    })
    expect(report.issues.some((item) => item.code === 'hidden_requirement')).toBe(false)
  })
})

describe('多 Agent 场景验证器不要求未声明的 present', () => {
  it('只文本汇总、不写文件不 present 也为通过（契约中无 present/file 检查项）', () => {
    const contract = getContract2431('multi_agent_collab')
    expect(contract.scoringCriteria.some((item) => /present|report\.md/.test(item.checkId))).toBe(false)
    const trajectory = ROUND_2431_TRAJECTORIES.multi_agent_collab.find(
      (item) => item.id === 'multi_agent_collab_positive_batch',
    )!
    expect(trajectory.turns.some((turn) => (turn.calls ?? []).some((call) => call.name === 'present'))).toBe(false)
  })
})

export type { ScenarioTrajectory }
