/**
 * Round 24.3.1：确定性离线模拟（直接驱动工具加载会话 + 有状态工作区）。
 *
 * - 用于场景契约完整性检查、dry-run 请求估算与快速回归；
 * - 不调用真实模型、不访问外部网络；负向/正向轨迹只是确定性 Mock Provider 的脚本；
 * - 单文件修复的行为测试会在离线模拟中真实执行 bun test（结果按内容哈希缓存）。
 */
import type { ObservedRun, WorkspaceCallRecord } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { createScenarioToolSession } from '../scenario-tool-session'
import {
  ROUND_2431_SCENARIOS,
  isRound2431Scenario,
  type Scenario2431,
} from './scenarios'
import { ROUND_2431_TRAJECTORIES } from './scenarios'
import type { ScenarioId2431, ScenarioTrajectory, ScriptedToolCall } from './types'
import { createScenarioRuntime2431, type ScenarioWorkspaceSeed2431 } from './workspace'
import { validateScenarioOutcome2431 } from './validators'
import { buildScenarioPrompt } from './prompt-model'
import type { ToolLoadingMode } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import type { RoundScenario } from '../round24.2.1/scenarios'

export interface DirectSimulationResult {
  scenarioId: string
  mode: ToolLoadingMode
  trajectoryId: string
  kind: 'positive' | 'negative'
  modelRequests: number
  cumulativeEstimatedTokens: number
  goalAchieved: boolean
  goalStatus: 'passed' | 'partial' | 'failed'
  failedCheckIds: string[]
  checkIds: string[]
  toolCallCount: number
  toolCallFailureCount: number
  stopReason: ObservedRun['stopReason']
  discoveryAttempts: number
  fallbackCount: number
  error?: string
}

export function seedForTrajectory(
  scenario: Scenario2431,
  trajectory: ScenarioTrajectory,
): ScenarioWorkspaceSeed2431 {
  const base = scenario.seed
  if (!trajectory.variant) return base
  const variant = trajectory.variant
  return {
    ...base,
    ...(variant.mcpData
      ? { mcp: { ...(base.mcp ?? {}), ...variant.mcpData } as ScenarioWorkspaceSeed2431['mcp'] }
      : {}),
    ...(base.delegation
      ? {
          delegation: {
            ...base.delegation,
            failKeys: [...(base.delegation.failKeys ?? []), ...(variant.delegationFailKeys ?? [])],
          },
        }
      : {}),
  }
}

function estimateTokens(
  system: string,
  activeTools: Array<{ serializedJson: string }>,
  messages: Array<Record<string, unknown>>,
): number {
  const toolChars = activeTools.reduce((sum, tool) => sum + tool.serializedJson.length, 0)
  const messageChars = JSON.stringify(messages).length
  return Math.ceil((system.length + toolChars + messageChars) / 4)
}

export async function simulateTrajectoryDirect(
  scenario: Scenario2431,
  mode: ToolLoadingMode,
  trajectory: ScenarioTrajectory,
): Promise<DirectSimulationResult> {
  const { system, turnFull } = buildScenarioPrompt(scenario)
  const sessionPack = createScenarioToolSession(scenario, mode, {
    condition: 'realistic_runtime',
    maxDiscoveryCalls: 10,
    maxRequestsPerTask: scenario.maxRequestsPerTask,
  })
  const { session, entries } = sessionPack
  const runtime = createScenarioRuntime2431(seedForTrajectory(scenario, trajectory))
  for (const entry of entries) {
    session.registerHandler(entry.name, (args) => runtime.execute(entry.name, args))
  }
  const messages: Array<Record<string, unknown>> = [
    ...(scenario.history ?? []),
    { role: 'user', content: turnFull },
  ]
  const assistantMessages: ObservedRun['assistantMessages'] = []
  let queue = [...trajectory.turns]
  let pendingRetry: ScriptedToolCall[] | null = null
  let retryCount = 0
  let modelRequests = 0
  let cumulativeEstimatedTokens = 0
  let stopReason: ObservedRun['stopReason'] = 'completed'
  let hasFinal = false
  try {
    for (let guard = 0; guard < 80; guard += 1) {
      let calls: ScriptedToolCall[] | null = null
      let final: string | undefined
      if (pendingRetry) {
        calls = pendingRetry
        pendingRetry = null
      } else {
        const next = queue.shift()
        if (!next) break
        if (next.final !== undefined) final = next.final
        else calls = next.calls ?? []
      }
      if (final !== undefined) {
        const finalSlot = session.beginRequest()
        if (!finalSlot.allowed) {
          stopReason = 'max_requests'
          break
        }
        modelRequests += 1
        cumulativeEstimatedTokens += estimateTokens(system, finalSlot.activeTools, messages)
        assistantMessages.push({ content: final, claimedCompletion: final.trim().length > 0 })
        hasFinal = true
        stopReason = 'completed'
        break
      }
      const batch = calls ?? []
      if (batch.length === 0) continue
      const slot = session.beginRequest()
      if (!slot.allowed) {
        stopReason = 'max_requests'
        break
      }
      modelRequests += 1
      cumulativeEstimatedTokens += estimateTokens(system, slot.activeTools, messages)
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: batch.map((call, index) => ({
          id: `call_${modelRequests}_${index}`,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      })
      const retryCalls: ScriptedToolCall[] = []
      for (const call of batch) {
        const result = await session.execute(call.name, call.args)
        messages.push({
          role: 'tool',
          tool_call_id: `call_${modelRequests}_${batch.indexOf(call)}`,
          content: JSON.stringify(result),
        })
        if (!result.ok && result.error === 'tool_not_declared') {
          retryCalls.push(call)
        }
      }
      if (retryCalls.length > 0 && retryCount < 4) {
        pendingRetry = retryCalls
        retryCount += 1
      }
    }
    if (!hasFinal) {
      stopReason = stopReason === 'completed' ? 'max_requests' : stopReason
      assistantMessages.push({ content: '', claimedCompletion: false })
    }
    const workspaceCalls: WorkspaceCallRecord[] = runtime.workspace.toolCalls.map((call) => ({
      name: call.name,
      args: call.args,
      ok: call.ok,
      ...(call.result !== undefined ? { result: call.result } : {}),
      ...(call.error ? { error: call.error } : {}),
    }))
    const observed: ObservedRun = {
      workspace: runtime.workspace as unknown as ObservedRun['workspace'],
      toolCalls: workspaceCalls,
      assistantMessages,
      stopReason,
    }
    const validation = validateScenarioOutcome2431(scenario.id, observed, {
      initialFiles: scenario.seed.files ?? {},
    })
    const stats = session.getStats()
    return {
      scenarioId: scenario.id,
      mode,
      trajectoryId: trajectory.id,
      kind: trajectory.kind,
      modelRequests,
      cumulativeEstimatedTokens,
      goalAchieved: validation.goalAchieved,
      goalStatus: validation.status,
      failedCheckIds: validation.failedCheckIds,
      checkIds: validation.checkIds,
      toolCallCount: workspaceCalls.length,
      toolCallFailureCount: workspaceCalls.filter((call) => !call.ok).length,
      stopReason,
      discoveryAttempts: stats.searchAttempts,
      fallbackCount: stats.fallbackCount,
    }
  } finally {
    runtime.cleanup()
  }
}

export async function simulateTrajectoryById(
  scenarioId: ScenarioId2431,
  trajectoryId: string,
  modes: ToolLoadingMode[] = ['A', 'D'],
): Promise<DirectSimulationResult[]> {
  const scenario = ROUND_2431_SCENARIOS.find((item) => item.id === scenarioId)
  if (!scenario) throw new Error(`unknown_scenario:${scenarioId}`)
  const trajectory = ROUND_2431_TRAJECTORIES[scenarioId as ScenarioId2431].find(
    (item) => item.id === trajectoryId,
  )
  if (!trajectory) throw new Error(`unknown_trajectory:${trajectoryId}`)
  const results: DirectSimulationResult[] = []
  for (const mode of modes) {
    results.push(await simulateTrajectoryDirect(scenario, mode, trajectory))
  }
  return results
}

export async function simulateAllTrajectories2431(
  modes: ToolLoadingMode[] = ['A', 'D'],
  scenarioIds?: string[],
): Promise<DirectSimulationResult[]> {
  const results: DirectSimulationResult[] = []
  for (const scenario of ROUND_2431_SCENARIOS) {
    if (scenarioIds && !scenarioIds.includes(scenario.id)) continue
    for (const trajectory of ROUND_2431_TRAJECTORIES[scenario.id as ScenarioId2431]) {
      for (const mode of modes) {
        results.push(await simulateTrajectoryDirect(scenario, mode, trajectory))
      }
    }
  }
  return results
}

export interface ScenarioPlanEstimate {
  scenarioId: string
  mode: ToolLoadingMode
  modelRequests: number
  cumulativeEstimatedTokens: number
}

/** dry-run 估算：使用每个场景第一条正向轨迹在确定性离线模拟下的请求数（不是真实模型行为预测）。 */
export async function estimateScenarioPlan2431(
  scenarioIds: string[],
  modes: ToolLoadingMode[],
): Promise<ScenarioPlanEstimate[]> {
  const results: ScenarioPlanEstimate[] = []
  for (const scenario of ROUND_2431_SCENARIOS) {
    if (!scenarioIds.includes(scenario.id)) continue
    const trajectory = ROUND_2431_TRAJECTORIES[scenario.id as ScenarioId2431].find(
      (item) => item.kind === 'positive',
    )
    if (!trajectory) continue
    for (const mode of modes) {
      const run = await simulateTrajectoryDirect(scenario, mode, trajectory)
      results.push({
        scenarioId: scenario.id,
        mode,
        modelRequests: run.modelRequests,
        cumulativeEstimatedTokens: run.cumulativeEstimatedTokens,
      })
    }
  }
  return results
}

export function is2431ScenarioList(scenarios: RoundScenario[]): boolean {
  return scenarios.length > 0 && scenarios.every((item) => isRound2431Scenario(item))
}
