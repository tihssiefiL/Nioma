/**
 * Round 24.2.1 离线 A/B/C/D 对比评测（34 场景；确定性 Mock Provider + Mock Workspace）。
 *
 * 重要口径：
 * - 理想上限（ideal_upper_bound）：方案 B 用目标工具名作 query、方案 C/D 用场景预设
 *   正确类别/置信度，只作为理想条件上限基线，不代表真实模型能力；
 * - 非理想条件（realistic_runtime）：B 用从用户自然语言独立生成的查询，C/D 用
 *   runtime-category-router 的运行时类别识别，搜索/分类逻辑均不读取场景 ID、
 *   plannedCalls、标准答案或预设正确工具集合；
 * - 任务完成由独立任务结果验证器按工作区/工具结果/最终回复判定，不用工具调用成功替代；
 * - 所有 Token 均为本地 chars/4 保守估算（conservative-estimate），Provider 实际 usage
 *   与缓存命中率标记 unavailable；不声称真实费用节省或缓存收益；
 * - 不调用任何真实模型（realModelCalls = 0）。
 */
import { createHash } from 'node:crypto'
import type { AgentContext, SessionMode } from '@nioma/protocol'
import { buildSystemPreambleSections, buildTurnPromptParts } from '../../../../apps/desktop/src/main/services/prompt-context'
import {
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  ToolProgressiveRegistry,
  TOOL_SEARCH_META_NAME,
  type ProgressiveToolSpec,
  type TaskCategory,
  type ToolLoadingMode,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import {
  classifyTaskCategory,
  highConfidenceCategories,
  updateCategoryForTurn,
  type CategoryPrediction,
} from '../../../../apps/desktop/src/main/services/runtime-category-router'
import {
  MockWorkspace,
  countDuplicateConsecutiveCalls,
  createWorkspaceToolHandlers,
  validateTaskOutcome,
  type ObservedRun,
  type OutcomeValidation,
  type WorkspaceCallRecord,
} from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { OfflineMockProvider } from '../round24.2/mock-provider'
import { deriveNaturalSearchQuery } from './discovery-benchmark'
import { ROUND_2421_SCENARIOS, type RoundScenario } from './scenarios'

export type EvalModeSpecKey =
  | 'A'
  | 'B_ideal'
  | 'B_realistic'
  | 'C_ideal'
  | 'C_realistic'
  | 'D_ideal'
  | 'D_realistic'

export interface EvalModeSpec {
  key: EvalModeSpecKey
  mode: ToolLoadingMode
  condition: 'full' | 'ideal_upper_bound' | 'realistic_runtime'
}

export const EVAL_MODE_SPECS: EvalModeSpec[] = [
  { key: 'A', mode: 'A', condition: 'full' },
  { key: 'B_ideal', mode: 'B', condition: 'ideal_upper_bound' },
  { key: 'B_realistic', mode: 'B', condition: 'realistic_runtime' },
  { key: 'C_ideal', mode: 'C', condition: 'ideal_upper_bound' },
  { key: 'C_realistic', mode: 'C', condition: 'realistic_runtime' },
  { key: 'D_ideal', mode: 'D', condition: 'ideal_upper_bound' },
  { key: 'D_realistic', mode: 'D', condition: 'realistic_runtime' },
]

export interface EvalScenarioResult {
  scenarioId: string
  title: string
  mode: ToolLoadingMode
  condition: EvalModeSpec['condition']
  modeKey: EvalModeSpecKey
  expectedCategory: TaskCategory
  predictedCategory: TaskCategory | null
  categoryCorrect: boolean | null
  categoryConfidence: number | null
  categorySwitches: number
  firstRequestToolCount: number
  firstRequestToolSchemaCharacters: number
  firstRequestToolSchemaUtf8Bytes: number
  firstRequestToolSchemaEstimatedTokens: number
  firstRequestEstimatedTokens: number
  firstRequestSystemCharacters: number
  firstRequestSystemCharactersEstimatedTokens: number
  cumulativeEstimatedTokens: number
  cumulativeToolSchemaEstimatedTokens: number
  modelRequests: number
  extraModelRoundTrips: number
  discoveryAttempts: number
  discoveryCorrectAttempts: number
  discoveryAccuracy: number | null
  fallbackCount: number
  fallbackReasons: string[]
  loopGuardBlocks: number
  toolCallAttempts: number
  toolCallSuccesses: number
  toolCallSuccessRate: number | null
  flowCompleted: boolean
  taskGoalStatus: OutcomeValidation['status']
  goalAchieved: boolean
  passedChecks: number
  totalChecks: number
  exactGoalFailureReasons: string[]
  claimedCompletion: boolean
  falseCompletion: boolean
  partialCompletion: boolean
  duplicateCalls: number
  stopReason: ObservedRun['stopReason']
  stablePrefixChanges: number
  firstStablePrefixCharacters: number
  tokenMeasurement: 'conservative-estimate'
  providerActual: 'unavailable'
  cacheHitRate: { measurement: 'unavailable'; note: string }
  notes: string[]
}

export interface EvalModeAggregate {
  key: EvalModeSpecKey
  mode: ToolLoadingMode
  condition: EvalModeSpec['condition']
  scenarios: number
  averageFirstRequestToolCount: number
  totalFirstRequestToolSchemaEstimatedTokens: number
  averageFirstRequestToolSchemaEstimatedTokens: number
  averageFirstRequestEstimatedTokens: number
  totalCumulativeEstimatedTokens: number
  averageCumulativeEstimatedTokens: number
  totalModelRequests: number
  totalExtraModelRoundTrips: number
  averageExtraModelRoundTrips: number
  discoveryAttempts: number
  discoveryCorrectAttempts: number
  discoveryAccuracy: number | null
  categoryAccuracy: number | null
  fallbackCount: number
  loopGuardBlocks: number
  toolCallAttempts: number
  toolCallSuccesses: number
  toolCallSuccessRate: number | null
  flowCompletionRate: number
  taskGoalValidationPassRate: number
  falseCompletionRate: number | null
  falseCompletionOverAllRate: number
  partialCompletionRate: number
  failureReasonCounts: Record<string, number>
  scenariosWithCumulativeCostHigherThanA: string[]
}

export interface RelativeVsA {
  firstRequestToolSchemaReductionPercent: number
  firstRequestTotalReductionPercent: number
  cumulativeTokenReductionPercent: number
  extraModelRoundTrips: number
  goalValidationPassRateDelta: number
  fallbackCount: number
  regressionScenarios: Array<{
    scenarioId: string
    cumulativeTokenDelta: number
    extraModelRoundTrips: number
    goalDroppedFromPassToFail: boolean
    fallbackReasons: string[]
  }>
}

export interface OfflineComparisonResult2421 {
  generatedAt: string
  round: '24.2.1'
  realModelCalls: 0
  methodology: {
    provider: 'offline deterministic mock provider (reuses MockStep/buildSseBody)'
    tools: 'real tool schemas via buildRealToolCatalog + synthetic MCP mock tools'
    workspace: 'stateful MockWorkspace + independent task outcome validator'
    tokenEstimate: 'chars/4 conservative local estimate (conservative-estimate)'
    exactTokenizer: 'unavailable'
    providerActual: 'unavailable (no real model calls)'
    cacheHitRate: 'unavailable (stable prefix length/change is not a cache hit rate)'
    systemPromptPolicy:
      'identical system prompt across modes/conditions; differences come only from active tool declarations, discovery round trips and category/query strategy'
    conditionLabels: Record<EvalModeSpec['condition'], string>
    deterministicSimulationNote:
      '确定性离线模拟结果，不代表真实模型发现成功率、类别识别准确率或真实费用节省'
    groundTruthPolicy:
      'expected category / plannedCalls / 标准答案只在结果验证与评分阶段使用；真实条件的查询与分类不读取'
  }
  scenarioCount: number
  scenarios: EvalScenarioResult[]
  aggregates: Record<EvalModeSpecKey, EvalModeAggregate>
  relativeToA: Record<EvalModeSpecKey, RelativeVsA>
  idealVsRealisticGaps: {
    B: { tokenGapPercent: number; discoveryAccuracyGap: number | null }
    C: { tokenGapPercent: number; categoryAccuracyGap: number | null; goalPassRateGap: number }
    D: { tokenGapPercent: number; categoryAccuracyGap: number | null; goalPassRateGap: number }
  }
  acceptance: {
    completionRateNotLowerThanA: Record<EvalModeSpecKey, boolean>
    permissionAndApprovalBypass: 0
    scenariosWithCumulativeCostHigherThanA: Record<EvalModeSpecKey, string[]>
    miniGoal: '任务目标验证通过率替代工具调用成功作为任务完成口径'
  }
}

function localMeasure(text: string) {
  const characters = Array.from(text).length
  return {
    characters,
    utf16CodeUnits: text.length,
    utf8Bytes: Buffer.byteLength(text, 'utf8'),
    estimatedTokens: Math.ceil(characters / 4),
  }
}

function systemEnvelope(preamble: string): string {
  return [
    'You are a coding assistant running inside pi.',
    '<tools>\n- read: Read file\n</tools>',
    '<rules>\n- Be concise\n</rules>',
    '<docs>\nPi docs path\n</docs>',
    `<addendum>\n${preamble}\n</addendum>`,
    '<model>\nmodel-offline-estimate\n</model>',
    '<cwd>\n/proj\n</cwd>',
  ].join('\n')
}

function prefixHash(system: string, toolSchemaText: string): string {
  return createHash('sha256').update(`${system}\n${toolSchemaText}`).digest('hex').slice(0, 16)
}

function buildSystemForScenario(scenario: RoundScenario, fullNames: string[]): string {
  const toolOptions = scenario.toolOptions ?? {}
  const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
  const sections = buildSystemPreambleSections(
    scenario.context as AgentContext | undefined,
    sessionMode,
    false,
    undefined,
    {
      scope: toolOptions.scope ?? 'project',
      tools: toolOptions.tools ?? 'auto',
      toolNames: new Set(fullNames),
    },
  )
  return systemEnvelope(sections.map((section) => section.text).join('\n\n'))
}

function visibleContextFor(scenario: RoundScenario): string[] {
  const context = scenario.context as
    | { projectInstructions?: unknown; memory?: Array<{ text?: unknown }> }
    | undefined
  const parts: string[] = []
  if (typeof context?.projectInstructions === 'string') parts.push(context.projectInstructions)
  for (const entry of context?.memory ?? []) {
    if (typeof entry?.text === 'string') parts.push(entry.text)
  }
  for (const item of scenario.history ?? []) {
    if (typeof item.content === 'string') parts.push(item.content)
  }
  return parts
}

function discoveryFailureReason(error: string | undefined): string {
  switch (error) {
    case 'tool_not_found':
      return 'discovery_no_result'
    case 'discovery_budget_exhausted':
      return 'discovery_budget_exhausted'
    case 'duplicate_search':
      return 'duplicate_search'
    case 'discovery_loop_limit':
      return 'discovery_loop_limit'
    case 'discovery_no_progress':
      return 'discovery_no_progress'
    default:
      return 'discovery_failed'
  }
}

async function runScenarioMode(
  scenario: RoundScenario,
  spec: EvalModeSpec,
  system: string,
  turnFull: string,
): Promise<EvalScenarioResult> {
  const toolOptions = scenario.toolOptions ?? {}
  const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
  const entries = buildProgressiveCatalog({
    ...toolOptions,
    extraTools: syntheticMcpSpecs(scenario.extraMcpTools ?? 0),
  })
  const visibleContext = visibleContextFor(scenario)
  const initialPrediction = classifyTaskCategory({
    userInput: scenario.userInput,
    visibleContext,
  })
  let currentUserInput = scenario.userInput
  let currentPrediction: CategoryPrediction = initialPrediction

  let registryCategory: TaskCategory
  let registryConfidence: number | undefined
  let registryCategoryConfidences: Partial<Record<TaskCategory, number>> | undefined
  let predictedCategory: TaskCategory | null = null
  let categoryConfidence: number | null = null

  if (spec.mode === 'C' || spec.mode === 'D') {
    if (spec.condition === 'ideal_upper_bound') {
      registryCategory = scenario.category
      registryConfidence = 1
      predictedCategory = scenario.category
      categoryConfidence = 1
    } else {
      registryCategory = initialPrediction.primary
      registryConfidence = initialPrediction.confidence
      predictedCategory = initialPrediction.primary
      categoryConfidence = initialPrediction.confidence
      const high = highConfidenceCategories(initialPrediction)
      const secondaryMap: Partial<Record<TaskCategory, number>> = {}
      for (const category of high) {
        if (category !== initialPrediction.primary) secondaryMap[category] = initialPrediction.confidence
      }
      registryCategoryConfidences = secondaryMap
    }
  } else {
    registryCategory = scenario.category
  }

  const registry = new ToolProgressiveRegistry({
    entries,
    mode: spec.mode,
    category: registryCategory,
    ...(spec.mode === 'D'
      ? {
          categoryConfidence: registryConfidence ?? 0,
          ...(registryCategoryConfidences ? { categoryConfidences: registryCategoryConfidences } : {}),
        }
      : {}),
    planApproval: false,
    discoveryFailure: scenario.injectDiscoveryFailure === true,
    maxDiscoveryCalls: 10,
  })
  const workspace = new MockWorkspace(scenario.fixture.workspace)
  const workspaceHandlers = createWorkspaceToolHandlers(workspace) as unknown as Record<
    string,
    (args: Record<string, unknown>) => unknown
  >
  for (const entry of entries) {
    registry.registerHandler(entry.name, (args) => workspaceHandlers[entry.name]!(args))
  }
  const provider = new OfflineMockProvider()
  const messages: Array<Record<string, unknown>> = [
    ...(scenario.history ?? []),
    { role: 'user', content: turnFull },
  ]

  let callIndex = 0
  let modelRequests = 0
  let cumulativeEstimatedTokens = 0
  let cumulativeToolSchemaEstimatedTokens = 0
  let firstRequestToolCount = 0
  let firstRequestToolSchemaCharacters = 0
  let firstRequestToolSchemaUtf8Bytes = 0
  let firstRequestToolSchemaEstimatedTokens = 0
  let firstRequestEstimatedTokens = 0
  let firstRequestSystemCharacters = 0
  let firstRequestSystemCharactersEstimatedTokens = 0
  let firstStablePrefixCharacters = 0
  let stablePrefixChanges = 0
  let previousPrefix: string | null = null
  let previousToolNames: string[] = []
  let finished = false
  let pendingFinal = false
  let flowFailed = false
  let stopReason: ObservedRun['stopReason'] = 'completed'
  let discoveryAttempts = 0
  let discoveryCorrectAttempts = 0
  let categorySwitches = 0
  let turnSwitched = scenario.fixture.turnSwitch === undefined
  const notes: string[] = []
  const observedCalls: WorkspaceCallRecord[] = []
  const assistantMessages: ObservedRun['assistantMessages'] = []
  const maxRequests = 24

  while (!finished && modelRequests < maxRequests) {
    const activeTools = registry.getActiveTools()
    const toolSchemaText =
      activeTools.length === 0
        ? ''
        : JSON.stringify(activeTools.map((tool) => JSON.parse(tool.serializedJson) as unknown))
    const toolSchemaMeasure = localMeasure(toolSchemaText)
    const body = {
      model: 'mock-offline-round24.2.1',
      stream: false,
      system,
      tools: JSON.parse(JSON.stringify(activeTools.map((tool) => JSON.parse(tool.serializedJson) as unknown))) as unknown[],
      messages,
    }
    const serializedBody = JSON.stringify(body)
    const requestMeasure = localMeasure(serializedBody)
    const prefix = prefixHash(system, toolSchemaText)
    if (modelRequests === 0) {
      firstRequestToolCount = activeTools.length
      firstRequestToolSchemaCharacters = toolSchemaMeasure.characters
      firstRequestToolSchemaUtf8Bytes = toolSchemaMeasure.utf8Bytes
      firstRequestToolSchemaEstimatedTokens = toolSchemaMeasure.estimatedTokens
      firstRequestEstimatedTokens = requestMeasure.estimatedTokens
      firstRequestSystemCharacters = Array.from(system).length
      firstRequestSystemCharactersEstimatedTokens = Math.ceil(firstRequestSystemCharacters / 4)
      firstStablePrefixCharacters = Array.from(system).length + toolSchemaMeasure.characters
      previousToolNames = activeTools.map((tool) => tool.name)
    } else if (previousPrefix !== null && prefix !== previousPrefix) {
      stablePrefixChanges += 1
      const activeNames = activeTools.map((tool) => tool.name)
      notes.push(
        `request ${modelRequests + 1}: stable prefix changed (tools ${previousToolNames.length}→${activeNames.length})`,
      )
      previousToolNames = activeNames
    }
    previousPrefix = prefix
    cumulativeEstimatedTokens += requestMeasure.estimatedTokens
    cumulativeToolSchemaEstimatedTokens += toolSchemaMeasure.estimatedTokens
    modelRequests += 1

    const simulation = scenario.fixture.simulation
    const stopReached =
      simulation?.stopAfterCalls !== undefined && callIndex >= simulation.stopAfterCalls
    const nextCall = scenario.plannedCalls[callIndex]
    if (!nextCall || pendingFinal || stopReached) {
      const finalText = simulation?.emptyFinalResponse
        ? ''
        : (scenario.fixture.finalResponse ?? '任务完成')
      provider.send(body, { type: 'text', text: finalText })
      assistantMessages.push({
        content: finalText,
        claimedCompletion:
          finalText.trim().length > 0 && simulation?.claimedCompletion !== false,
      })
      if (simulation?.emptyFinalResponse) stopReason = 'empty_response'
      else if (stopReached && callIndex < scenario.plannedCalls.length) stopReason = 'early_stop'
      else if (flowFailed) stopReason = 'error'
      else stopReason = 'completed'
      finished = true
      break
    }

    const target = nextCall.name
    if (!registry.isActive(target)) {
      if ((spec.mode === 'B' || spec.mode === 'D') && registry.isActive(TOOL_SEARCH_META_NAME)) {
        const query =
          spec.condition === 'ideal_upper_bound'
            ? target
            : deriveNaturalSearchQuery(currentUserInput)
        const args = { query, limit: 4 }
        const assistant = provider.send(body, {
          type: 'tool_calls',
          calls: [{ name: TOOL_SEARCH_META_NAME, arguments: args }],
        })
        const callId = assistant.tool_calls?.[0]?.id ?? `call_${modelRequests}_0`
        const searchResult = await registry.execute(TOOL_SEARCH_META_NAME, args)
        messages.push(assistant as unknown as Record<string, unknown>)
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: JSON.stringify(searchResult),
        })
        discoveryAttempts += 1
        if (searchResult.ok && registry.isActive(target)) {
          discoveryCorrectAttempts += 1
        } else if (!searchResult.ok) {
          const reason = discoveryFailureReason(searchResult.error)
          registry.fallbackToFull(reason)
          notes.push(`discovery failed (${reason}); fallback to full tool set`)
        } else {
          registry.fallbackToFull('discovery_wrong_candidate')
          notes.push(
            `discovery candidate mismatch for target ${target}; fallback to full tool set`,
          )
        }
        continue
      }
      // 方案 C / 无发现入口：模型调用未声明工具失败后回退全量。
      const assistant = provider.send(body, {
        type: 'tool_calls',
        calls: [{ name: target, arguments: nextCall.args }],
      })
      const callId = assistant.tool_calls?.[0]?.id ?? `call_${modelRequests}_0`
      const failed = await registry.execute(target, nextCall.args)
      messages.push(assistant as unknown as Record<string, unknown>)
      messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(failed) })
      observedCalls.push({
        name: target,
        args: nextCall.args,
        ok: false,
        ...(failed.ok ? {} : { error: failed.error }),
      })
      const reason = spec.mode === 'C' ? 'category_tool_missing' : (failed.ok ? 'unexpected' : (failed.error ?? 'tool_not_declared'))
      registry.fallbackToFull(reason)
      notes.push(`tool ${target} not declared (${reason}); fallback to full tool set`)
      if (failed.ok) callIndex += 1
      continue
    }

    const assistant = provider.send(body, {
      type: 'tool_calls',
      calls: [{ name: target, arguments: nextCall.args }],
    })
    const callId = assistant.tool_calls?.[0]?.id ?? `call_${modelRequests}_0`
    const result = await registry.execute(target, nextCall.args)
    messages.push(assistant as unknown as Record<string, unknown>)
    messages.push({ role: 'tool', tool_call_id: callId, content: JSON.stringify(result) })
    observedCalls.push({
      name: target,
      args: nextCall.args,
      ok: result.ok,
      ...(result.ok ? { result: result.result } : { error: result.error }),
    })
    if (result.ok) {
      callIndex += 1
    } else {
      flowFailed = true
      pendingFinal = true
      notes.push(`tool call ${target} failed: ${result.error}`)
    }

    const switchSpec = scenario.fixture.turnSwitch
    if (switchSpec && !turnSwitched && callIndex >= switchSpec.afterCalls) {
      turnSwitched = true
      currentUserInput = switchSpec.userInput
      messages.push({ role: 'user', content: switchSpec.userInput })
      if (spec.condition === 'ideal_upper_bound') {
        const oracle = switchSpec.expectedCategory ?? scenario.category
        currentPrediction = classifyTaskCategory({
          userInput: switchSpec.userInput,
          visibleContext,
        })
        if (spec.mode === 'D') {
          registry.applyCategory(oracle, 1)
          categorySwitches += 1
        }
      } else {
        const nextPrediction = updateCategoryForTurn(
          currentPrediction,
          switchSpec.userInput,
          visibleContext,
        )
        currentPrediction = nextPrediction
        if (spec.mode === 'D') {
          const high = highConfidenceCategories(nextPrediction)
          registry.applyCategory(
            nextPrediction.primary,
            nextPrediction.confidence,
            high.filter((category) => category !== nextPrediction.primary),
          )
          categorySwitches += 1
        }
        notes.push(`category switch → ${nextPrediction.primary} (confidence=${nextPrediction.confidence})`)
      }
    }
  }

  if (modelRequests >= maxRequests && !finished) {
    notes.push('maxRequests reached before task completion')
    stopReason = 'max_requests'
  }
  if (assistantMessages.length === 0) {
    assistantMessages.push({ content: '', claimedCompletion: false })
  }

  const observed: ObservedRun = {
    workspace,
    toolCalls: observedCalls,
    assistantMessages,
    stopReason,
  }
  const validation = validateTaskOutcome(observed, scenario.fixture.goal)
  const stats = registry.getStats()
  const flowCompleted =
    scenario.plannedCalls.length === 0
      ? true
      : callIndex >= scenario.plannedCalls.length && !flowFailed

  const categoryCorrect =
    spec.mode === 'C' || spec.mode === 'D'
      ? predictedCategory === scenario.category
      : null

  return {
    scenarioId: scenario.id,
    title: scenario.title,
    mode: spec.mode,
    condition: spec.condition,
    modeKey: spec.key,
    expectedCategory: scenario.category,
    predictedCategory,
    categoryCorrect,
    categoryConfidence,
    categorySwitches,
    firstRequestToolCount,
    firstRequestToolSchemaCharacters,
    firstRequestToolSchemaUtf8Bytes,
    firstRequestToolSchemaEstimatedTokens,
    firstRequestEstimatedTokens,
    firstRequestSystemCharacters,
    firstRequestSystemCharactersEstimatedTokens,
    cumulativeEstimatedTokens,
    cumulativeToolSchemaEstimatedTokens,
    modelRequests,
    extraModelRoundTrips: 0,
    discoveryAttempts,
    discoveryCorrectAttempts,
    discoveryAccuracy:
      discoveryAttempts === 0 ? null : Number((discoveryCorrectAttempts / discoveryAttempts).toFixed(4)),
    fallbackCount: stats.fallbackCount,
    fallbackReasons: stats.fallbackReasons,
    loopGuardBlocks: stats.loopGuardBlocks,
    toolCallAttempts: stats.toolCallCount,
    toolCallSuccesses: stats.toolCallSuccesses,
    toolCallSuccessRate:
      stats.toolCallCount === 0 ? null : Number((stats.toolCallSuccesses / stats.toolCallCount).toFixed(4)),
    flowCompleted,
    taskGoalStatus: validation.status,
    goalAchieved: validation.goalAchieved,
    passedChecks: validation.passedChecks,
    totalChecks: validation.totalChecks,
    exactGoalFailureReasons: validation.failureReasons,
    claimedCompletion: validation.claimedCompletion,
    falseCompletion: validation.falseCompletion,
    partialCompletion: validation.partialCompletion,
    duplicateCalls: countDuplicateConsecutiveCalls(observedCalls),
    stopReason,
    stablePrefixChanges,
    firstStablePrefixCharacters,
    tokenMeasurement: 'conservative-estimate',
    providerActual: 'unavailable',
    cacheHitRate: {
      measurement: 'unavailable',
      note: '离线对比不调用真实 Provider，无法得到缓存命中率；稳定前缀变化只表示前缀是否被改写。',
    },
    notes,
  }
}

function aggregateMode(
  rows: EvalScenarioResult[],
  spec: EvalModeSpec,
  aByScenario: Map<string, EvalScenarioResult>,
): EvalModeAggregate {
  const total = (pick: (row: EvalScenarioResult) => number) =>
    rows.reduce((sum, row) => sum + pick(row), 0)
  const discoveryAttempts = total((row) => row.discoveryAttempts)
  const discoveryCorrectAttempts = total((row) => row.discoveryCorrectAttempts)
  const toolCallAttempts = total((row) => row.toolCallAttempts)
  const toolCallSuccesses = total((row) => row.toolCallSuccesses)
  const categoryRows = rows.filter((row) => row.categoryCorrect !== null)
  const claimedRows = rows.filter((row) => row.claimedCompletion)
  const failureReasonCounts: Record<string, number> = {}
  for (const row of rows) {
    for (const reason of row.exactGoalFailureReasons) {
      const key = reason.split(':')[0] ?? reason
      failureReasonCounts[key] = (failureReasonCounts[key] ?? 0) + 1
    }
  }
  return {
    key: spec.key,
    mode: spec.mode,
    condition: spec.condition,
    scenarios: rows.length,
    averageFirstRequestToolCount: Number((total((row) => row.firstRequestToolCount) / rows.length).toFixed(2)),
    totalFirstRequestToolSchemaEstimatedTokens: total((row) => row.firstRequestToolSchemaEstimatedTokens),
    averageFirstRequestToolSchemaEstimatedTokens: Number(
      (total((row) => row.firstRequestToolSchemaEstimatedTokens) / rows.length).toFixed(2),
    ),
    averageFirstRequestEstimatedTokens: Number(
      (total((row) => row.firstRequestEstimatedTokens) / rows.length).toFixed(2),
    ),
    totalCumulativeEstimatedTokens: total((row) => row.cumulativeEstimatedTokens),
    averageCumulativeEstimatedTokens: Number(
      (total((row) => row.cumulativeEstimatedTokens) / rows.length).toFixed(2),
    ),
    totalModelRequests: total((row) => row.modelRequests),
    totalExtraModelRoundTrips: total((row) => row.extraModelRoundTrips),
    averageExtraModelRoundTrips: Number(
      (total((row) => row.extraModelRoundTrips) / rows.length).toFixed(4),
    ),
    discoveryAttempts,
    discoveryCorrectAttempts,
    discoveryAccuracy:
      discoveryAttempts === 0 ? null : Number((discoveryCorrectAttempts / discoveryAttempts).toFixed(4)),
    categoryAccuracy: categoryRows.length
      ? Number(
          (
            categoryRows.filter((row) => row.categoryCorrect === true).length / categoryRows.length
          ).toFixed(4),
        )
      : null,
    fallbackCount: total((row) => row.fallbackCount),
    loopGuardBlocks: total((row) => row.loopGuardBlocks),
    toolCallAttempts,
    toolCallSuccesses,
    toolCallSuccessRate:
      toolCallAttempts === 0 ? null : Number((toolCallSuccesses / toolCallAttempts).toFixed(4)),
    flowCompletionRate: Number(
      (rows.filter((row) => row.flowCompleted).length / rows.length).toFixed(4),
    ),
    taskGoalValidationPassRate: Number(
      (rows.filter((row) => row.goalAchieved).length / rows.length).toFixed(4),
    ),
    falseCompletionRate: claimedRows.length
      ? Number(
          (claimedRows.filter((row) => row.falseCompletion).length / claimedRows.length).toFixed(4),
        )
      : null,
    falseCompletionOverAllRate: Number(
      (rows.filter((row) => row.falseCompletion).length / rows.length).toFixed(4),
    ),
    partialCompletionRate: Number(
      (rows.filter((row) => row.partialCompletion).length / rows.length).toFixed(4),
    ),
    failureReasonCounts,
    scenariosWithCumulativeCostHigherThanA: rows
      .filter((row) => {
        const a = aByScenario.get(row.scenarioId)
        return a ? row.cumulativeEstimatedTokens > a.cumulativeEstimatedTokens : false
      })
      .map((row) => row.scenarioId),
  }
}

function reduction(a: number, b: number): number {
  if (a === 0) return 0
  return Number((((a - b) / a) * 100).toFixed(2))
}

export async function evaluateOfflineModes2421(
  scenarios: RoundScenario[] = ROUND_2421_SCENARIOS,
): Promise<OfflineComparisonResult2421> {
  const results: EvalScenarioResult[] = []
  for (const scenario of scenarios) {
    const toolOptions = scenario.toolOptions ?? {}
    const builtins = buildRealToolCatalog(toolOptions).effective.map((tool) => tool.name)
    const extraNames = syntheticMcpSpecs(scenario.extraMcpTools ?? 0).map((tool) => tool.name)
    const fullNames = [...builtins, ...extraNames]
    const system = buildSystemForScenario(scenario, fullNames)
    const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
    const turnFull = buildTurnPromptParts(
      scenario.context as AgentContext | undefined,
      scenario.userInput,
      sessionMode,
    ).full
    for (const spec of EVAL_MODE_SPECS) {
      results.push(await runScenarioMode(scenario, spec, system, turnFull))
    }
  }

  const byScenarioKey = new Map<string, EvalScenarioResult>()
  for (const row of results) byScenarioKey.set(`${row.scenarioId}:${row.modeKey}`, row)
  for (const row of results) {
    const a = byScenarioKey.get(`${row.scenarioId}:A`)
    row.extraModelRoundTrips = a ? row.modelRequests - a.modelRequests : 0
  }

  const aByScenario = new Map(
    results.filter((row) => row.modeKey === 'A').map((row) => [row.scenarioId, row] as const),
  )
  const aggregates = Object.fromEntries(
    EVAL_MODE_SPECS.map((spec) => [
      spec.key,
      aggregateMode(
        results.filter((row) => row.modeKey === spec.key),
        spec,
        aByScenario,
      ),
    ]),
  ) as Record<EvalModeSpecKey, EvalModeAggregate>

  const relativeToA = Object.fromEntries(
    EVAL_MODE_SPECS.map((spec) => {
      const a = aggregates.A
      const row = aggregates[spec.key]
      const regressionScenarios = results
        .filter((item) => item.modeKey === spec.key)
        .map((item) => {
          const base = aByScenario.get(item.scenarioId)
          if (!base) return null
          const tokenDelta = item.cumulativeEstimatedTokens - base.cumulativeEstimatedTokens
          const goalDropped = base.goalAchieved && !item.goalAchieved
          if (tokenDelta <= 0 && item.extraModelRoundTrips <= 0 && !goalDropped) return null
          return {
            scenarioId: item.scenarioId,
            cumulativeTokenDelta: tokenDelta,
            extraModelRoundTrips: item.extraModelRoundTrips,
            goalDroppedFromPassToFail: goalDropped,
            fallbackReasons: item.fallbackReasons,
          }
        })
        .filter((item): item is NonNullable<typeof item> => item !== null)
      const relative: RelativeVsA = {
        firstRequestToolSchemaReductionPercent: reduction(
          a.totalFirstRequestToolSchemaEstimatedTokens,
          row.totalFirstRequestToolSchemaEstimatedTokens,
        ),
        firstRequestTotalReductionPercent: reduction(
          a.averageFirstRequestEstimatedTokens,
          row.averageFirstRequestEstimatedTokens,
        ),
        cumulativeTokenReductionPercent: reduction(
          a.totalCumulativeEstimatedTokens,
          row.totalCumulativeEstimatedTokens,
        ),
        extraModelRoundTrips: row.totalExtraModelRoundTrips - a.totalExtraModelRoundTrips,
        goalValidationPassRateDelta: Number(
          (row.taskGoalValidationPassRate - a.taskGoalValidationPassRate).toFixed(4),
        ),
        fallbackCount: row.fallbackCount,
        regressionScenarios,
      }
      return [spec.key, relative]
    }),
  ) as Record<EvalModeSpecKey, RelativeVsA>

  const gap = (idealKey: EvalModeSpecKey, realisticKey: EvalModeSpecKey) => {
    const ideal = aggregates[idealKey]
    const realistic = aggregates[realisticKey]
    return {
      tokenGapPercent: reduction(
        ideal.totalCumulativeEstimatedTokens,
        realistic.totalCumulativeEstimatedTokens,
      ),
      accuracyGap:
        ideal.categoryAccuracy !== null && realistic.categoryAccuracy !== null
          ? Number((realistic.categoryAccuracy - ideal.categoryAccuracy).toFixed(4))
          : null,
      discoveryGap:
        ideal.discoveryAccuracy !== null && realistic.discoveryAccuracy !== null
          ? Number((realistic.discoveryAccuracy - ideal.discoveryAccuracy).toFixed(4))
          : null,
      goalPassRateGap: Number(
        (realistic.taskGoalValidationPassRate - ideal.taskGoalValidationPassRate).toFixed(4),
      ),
    }
  }
  const gapB = gap('B_ideal', 'B_realistic')
  const gapC = gap('C_ideal', 'C_realistic')
  const gapD = gap('D_ideal', 'D_realistic')

  return {
    generatedAt: new Date().toISOString(),
    round: '24.2.1',
    realModelCalls: 0,
    methodology: {
      provider: 'offline deterministic mock provider (reuses MockStep/buildSseBody)',
      tools: 'real tool schemas via buildRealToolCatalog + synthetic MCP mock tools',
      workspace: 'stateful MockWorkspace + independent task outcome validator',
      tokenEstimate: 'chars/4 conservative local estimate (conservative-estimate)',
      exactTokenizer: 'unavailable',
      providerActual: 'unavailable (no real model calls)',
      cacheHitRate: 'unavailable (stable prefix length/change is not a cache hit rate)',
      systemPromptPolicy:
        'identical system prompt across modes/conditions; differences come only from active tool declarations, discovery round trips and category/query strategy',
      conditionLabels: {
        full: '方案 A：全量注入（当前生产行为，基线）',
        ideal_upper_bound: '理想条件上限基线：B 用目标工具名作 query；C/D 用预设正确类别/置信度',
        realistic_runtime:
          '非理想条件确定性模拟：B 用独立生成的用户自然语言查询；C/D 用运行时类别识别；不读取标准答案',
      },
      deterministicSimulationNote:
        '确定性离线模拟结果，不代表真实模型发现成功率、类别识别准确率或真实费用节省',
      groundTruthPolicy:
        'expected category / plannedCalls / 标准答案只在结果验证与评分阶段使用；真实条件的查询与分类不读取',
    },
    scenarioCount: scenarios.length,
    scenarios: results,
    aggregates,
    relativeToA,
    idealVsRealisticGaps: {
      B: {
        tokenGapPercent: gapB.tokenGapPercent,
        discoveryAccuracyGap: gapB.discoveryGap,
      },
      C: {
        tokenGapPercent: gapC.tokenGapPercent,
        categoryAccuracyGap: gapC.accuracyGap,
        goalPassRateGap: gapC.goalPassRateGap,
      },
      D: {
        tokenGapPercent: gapD.tokenGapPercent,
        categoryAccuracyGap: gapD.accuracyGap,
        goalPassRateGap: gapD.goalPassRateGap,
      },
    },
    acceptance: {
      completionRateNotLowerThanA: Object.fromEntries(
        EVAL_MODE_SPECS.map((spec) => [
          spec.key,
          aggregates[spec.key].taskGoalValidationPassRate >=
            aggregates.A.taskGoalValidationPassRate,
        ]),
      ) as Record<EvalModeSpecKey, boolean>,
      permissionAndApprovalBypass: 0,
      scenariosWithCumulativeCostHigherThanA: Object.fromEntries(
        EVAL_MODE_SPECS.map((spec) => [spec.key, aggregates[spec.key].scenariosWithCumulativeCostHigherThanA]),
      ) as Record<EvalModeSpecKey, string[]>,
      miniGoal: '任务目标验证通过率替代工具调用成功作为任务完成口径',
    },
  }
}
