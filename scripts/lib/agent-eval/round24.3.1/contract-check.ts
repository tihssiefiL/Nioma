/**
 * Round 24.3.1：场景契约完整性自动检查。
 *
 * 检查项（对应任务要求）：
 * 1. 任务可解性：每条正向轨迹在 A/D 两种加载模式下都能完成全部评分项；
 * 2. 所需信息可获取：工作区必需文件存在、允许工具都在真实目录中、正向轨迹全部工具在允许集合内；
 * 3. 评分要求来自明确目标或必要正确性：验证器输出的 checkId 与契约声明的评分标准完全一致；
 * 4. 无隐藏验收条件：禁止出现未声明的 checkId；要求 present/文件交付时题面必须明确；
 * 5. 不过度绑定工具/顺序：至少两条合法路径使用不同工具组合且都通过；
 * 6. 无标准答案泄露：answerTokens 不得出现在用户提示词/可见上下文中；
 * 7. 能识别“工具执行成功但任务失败”：负向样本中至少一条所有工具调用均成功但目标未达成。
 */
import type { ScenarioContract, ContractIntegrityIssue, ContractIntegrityReport, ScenarioTrajectory } from './types'
import { checkIdsForScenario } from './validators'
import type { Scenario2431 } from './scenarios'
import { syntheticMcpSpecs } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'

export interface TrajectoryRunResult {
  trajectoryId: string
  kind: 'positive' | 'negative'
  mode: 'A' | 'D'
  goalAchieved: boolean
  failedCheckIds: string[]
  checkIds: string[]
  toolCallFailureCount: number
  toolCallCount: number
  error?: string
}

export interface ContractIntegrityInput {
  contract: ScenarioContract
  scenario: Scenario2431
  trajectories: ScenarioTrajectory[]
  results: TrajectoryRunResult[]
}

function visibleContextText(scenario: Scenario2431): string {
  const parts: string[] = [scenario.userInput]
  const context = scenario.context as { projectInstructions?: unknown; memory?: Array<{ text?: unknown }> } | undefined
  if (typeof context?.projectInstructions === 'string') parts.push(context.projectInstructions)
  for (const item of context?.memory ?? []) {
    if (typeof item?.text === 'string') parts.push(item.text)
  }
  for (const item of scenario.history ?? []) {
    if (typeof item?.content === 'string') parts.push(item.content)
  }
  return parts.join('\n')
}

export function availableToolNames(scenario: Scenario2431): Set<string> {
  const catalog = buildRealToolCatalog(scenario.toolOptions ?? {}).effective.map((tool) => tool.name)
  const mcp = syntheticMcpSpecs(scenario.extraMcpTools ?? 0).map((tool) => tool.name)
  return new Set([...catalog, ...mcp, 'tool_search'])
}

export function evaluateContractIntegrity(input: ContractIntegrityInput): ContractIntegrityReport {
  const { contract, scenario, trajectories, results } = input
  const issues: ContractIntegrityIssue[] = []
  const add = (code: ContractIntegrityIssue['code'], message: string): void => {
    issues.push({ code, message })
  }

  if (!contract.userGoal.trim()) add('missing_goal', '契约缺少用户目标')
  if (contract.maxRequests !== scenario.maxRequestsPerTask) {
    add(
      'max_requests_mismatch',
      `契约 maxRequests(${contract.maxRequests}) 与场景 maxRequestsPerTask(${scenario.maxRequestsPerTask}) 不一致`,
    )
  }
  if (contract.userGoal !== scenario.userInput) {
    add('missing_goal', '契约 userGoal 与场景 userInput 不一致（题面与评分目标必须一致）')
  }

  // 初始工作区必需文件
  const files = scenario.seed.files ?? {}
  for (const required of contract.initialWorkspace.requiredFiles) {
    if (!(required in files)) {
      add('missing_workspace_file', `初始工作区缺少必需文件：${required}`)
    }
  }

  // 允许工具必须在真实工具目录内
  const catalog = availableToolNames(scenario)
  for (const tool of contract.allowedTools) {
    if (!catalog.has(tool)) {
      add('tool_not_available', `允许工具不在真实工具目录中：${tool}`)
    }
  }

  // 正向/负向样本数量
  if (contract.legalSolutionPaths.length < 2) {
    add('insufficient_legal_paths', '合法解决路径少于 2 条')
  }
  if (contract.negativeSamples.length < 3) {
    add('insufficient_negative_samples', '负向样本少于 3 条')
  }

  // 评分项声明与验证器输出一致
  const declared = contract.scoringCriteria.map((item) => item.checkId)
  const expectedByValidator = checkIdsForScenario(contract.scenarioId)
  if (declared.length !== new Set(declared).size) {
    add('undeclared_check', '契约评分标准存在重复 checkId')
  }
  for (const id of expectedByValidator) {
    if (!declared.includes(id)) {
      add('undeclared_check', `验证器会输出未声明的评分项：${id}`)
    }
  }
  for (const id of declared) {
    if (!expectedByValidator.includes(id)) {
      add('unused_declared_check', `契约声明了验证器不会输出的评分项：${id}`)
    }
  }
  const resultCheckIds = new Set(results.flatMap((item) => item.checkIds))
  for (const id of declared) {
    if (resultCheckIds.size > 0 && !resultCheckIds.has(id)) {
      add('unused_declared_check', `评分项未在验证器结果中出现：${id}`)
    }
  }

  // 隐藏验收条件：禁止未在题面声明的文件/present 要求
  for (const criterion of contract.scoringCriteria) {
    const requiresFile = /present|report\.md|写入文件|交付文件|写文件/.test(
      `${criterion.checkId} ${criterion.description} ${criterion.basis}`,
    )
    if (requiresFile) {
      const mentionedInPrompt = /report\.md|写入|文件|present/.test(scenario.userInput)
      if (!mentionedInPrompt) {
        add('hidden_requirement', `评分项 ${criterion.checkId} 要求文件/present，但题面未明确说明`)
      }
    }
  }

  // 标准答案泄露：answerTokens 不得出现在用户提示词/可见上下文
  const visible = visibleContextText(scenario).toLowerCase()
  for (const token of contract.answerTokens) {
    if (token.trim().length === 0) continue
    const normalized = token.toLowerCase()
    // 对简短英文 token 使用词边界，避免 TOOL_SEARCH_META_NAME 与 tool_search 子串误报由契约显式规避。
    const isWordLike = /^[a-z0-9_-]+$/i.test(token)
    const leaked = isWordLike
      ? new RegExp(`(^|[^a-z0-9_])${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`).test(
          visible,
        )
      : visible.includes(normalized)
    if (leaked) {
      add('answer_leak', `标准答案关键词出现在用户提示词/可见上下文：${token}`)
    }
  }

  // 轨迹工具使用是否在允许集合内
  const trajectoryIds = new Set(trajectories.map((item) => item.id))
  for (const sampleId of [...contract.positiveSamples, ...contract.negativeSamples]) {
    if (!trajectoryIds.has(sampleId)) {
      add('trajectory_not_solvable', `契约引用的样本轨迹不存在：${sampleId}`)
    }
  }
  for (const trajectory of trajectories) {
    for (const turn of trajectory.turns) {
      for (const call of turn.calls ?? []) {
        if (!contract.allowedTools.includes(call.name)) {
          add('tool_not_available', `轨迹 ${trajectory.id} 使用了未允许的工具：${call.name}`)
        }
      }
    }
  }

  // 正向轨迹使用不同工具组合（仅当契约声明的合法路径本身包含不同工具组合时检查，避免误伤单工具任务）
  const positiveTrajectories = trajectories.filter(
    (item) => item.kind === 'positive' && contract.positiveSamples.includes(item.id),
  )
  const toolSets = new Set(
    positiveTrajectories.map((trajectory) =>
      [...new Set(trajectory.turns.flatMap((turn) => (turn.calls ?? []).map((call) => call.name)))]
        .sort()
        .join(','),
    ),
  )
  const legalPathToolSets = new Set(
    contract.legalSolutionPaths.map((path) =>
      contract.allowedTools
        .filter((tool) => path.some((step) => step.includes(tool)))
        .sort()
        .join(','),
    ),
  )
  if (positiveTrajectories.length >= 2 && toolSets.size < 2 && legalPathToolSets.size >= 2) {
    add('tool_binding', '所有正向轨迹使用相同工具组合，无法证明未绑定特定工具路径')
  }

  // 正向轨迹在 A/D 都必须通过；负向轨迹在 A/D 都必须被识别
  const resultKey = (id: string, mode: string): string => `${id}:${mode}`
  const resultMap = new Map(results.map((item) => [resultKey(item.trajectoryId, item.mode), item]))
  for (const trajectory of trajectories) {
    for (const mode of ['A', 'D'] as const) {
      const result = resultMap.get(resultKey(trajectory.id, mode))
      if (!result) {
        add('trajectory_not_solvable', `轨迹 ${trajectory.id} 未在模式 ${mode} 下执行`)
        continue
      }
      if (trajectory.kind === 'positive') {
        if (!result.goalAchieved) {
          add(
            'trajectory_not_solvable',
            `正向轨迹 ${trajectory.id} 在模式 ${mode} 未通过（failed=${result.failedCheckIds.join(',') || result.error || 'unknown'}）`,
          )
        }
      } else {
        if (result.goalAchieved) {
          add('negative_not_detected', `负向轨迹 ${trajectory.id} 在模式 ${mode} 被误判为通过`)
        }
        for (const requiredFailure of trajectory.expected.failedCheckIds ?? []) {
          if (!result.failedCheckIds.includes(requiredFailure)) {
            add(
              'negative_not_detected',
              `负向轨迹 ${trajectory.id}（${mode}）未触发预期失败项 ${requiredFailure}（实际=${result.failedCheckIds.join(',')}）`,
            )
          }
        }
      }
    }
  }

  // “工具执行成功但任务失败”必须可识别
  const negativeWithAllToolsOk = results.some(
    (result) =>
      result.kind === 'negative' &&
      result.toolCallCount > 0 &&
      result.toolCallFailureCount === 0 &&
      !result.goalAchieved,
  )
  if (!negativeWithAllToolsOk) {
    add(
      'insufficient_negative_samples',
      '缺少“工具调用全部成功但目标未达成”的负向样本，无法证明未以工具成功代替任务完成',
    )
  }

  return {
    scenarioId: contract.scenarioId,
    ok: issues.length === 0,
    issues,
    checkedPositiveTrajectories: positiveTrajectories.length,
    checkedNegativeTrajectories: trajectories.filter((item) => item.kind === 'negative').length,
  }
}
