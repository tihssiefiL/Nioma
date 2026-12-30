/**
 * Round 24.2.2：离线与真实评测共用的「场景 → 工具加载会话」构造器。
 *
 * 只读取用户输入与合法可见上下文做运行时类别识别（C/D 真实条件），
 * 不读取 plannedCalls、标准答案或预设正确工具集合决定工具加载/回退。
 */
import type { SessionMode } from '@nioma/protocol'
import {
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  type ProgressiveToolSpec,
  type TaskCategory,
  type ToolLoadingMode,
} from '../../../apps/desktop/src/main/services/tool-progressive-loading'
import {
  classifyTaskCategory,
  highConfidenceCategories,
  updateCategoryForTurn,
  type CategoryPrediction,
} from '../../../apps/desktop/src/main/services/runtime-category-router'
import type { RealToolCatalogOptions } from '../../../apps/desktop/src/main/services/real-tool-definitions'
import { ToolLoadingSession, type ToolLoadingSessionOptions } from './tool-loading-session'

export type ScenarioCondition = 'ideal_upper_bound' | 'realistic_runtime'

export interface ScenarioLike {
  category: TaskCategory
  userInput: string
  toolOptions?: RealToolCatalogOptions
  extraMcpTools?: number
  context?: Record<string, unknown>
  history?: Array<Record<string, unknown>>
  injectDiscoveryFailure?: boolean
}

export interface ScenarioCategoryState {
  registryCategory: TaskCategory
  registryConfidence: number | undefined
  registrySecondary: Partial<Record<TaskCategory, number>> | undefined
  prediction: CategoryPrediction | null
  predictedCategory: TaskCategory | null
  categoryConfidence: number | null
}

export interface ScenarioToolSession {
  session: ToolLoadingSession
  entries: ProgressiveToolSpec[]
  sessionMode: SessionMode
  categoryState: ScenarioCategoryState
  visibleContext: string[]
}

export function visibleContextForScenario(scenario: ScenarioLike): string[] {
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

export function resolveInitialCategoryState(
  scenario: ScenarioLike,
  mode: ToolLoadingMode,
  condition: ScenarioCondition,
  visibleContext: string[] = visibleContextForScenario(scenario),
): ScenarioCategoryState {
  const initialPrediction = classifyTaskCategory({
    userInput: scenario.userInput,
    visibleContext,
  })
  if (mode === 'C' || mode === 'D') {
    if (condition === 'ideal_upper_bound') {
      return {
        registryCategory: scenario.category,
        registryConfidence: 1,
        registrySecondary: undefined,
        prediction: initialPrediction,
        predictedCategory: scenario.category,
        categoryConfidence: 1,
      }
    }
    const high = highConfidenceCategories(initialPrediction)
    const secondary: Partial<Record<TaskCategory, number>> = {}
    for (const category of high) {
      if (category !== initialPrediction.primary) {
        secondary[category] = initialPrediction.confidence
      }
    }
    return {
      registryCategory: initialPrediction.primary,
      registryConfidence: initialPrediction.confidence,
      registrySecondary: Object.keys(secondary).length > 0 ? secondary : undefined,
      prediction: initialPrediction,
      predictedCategory: initialPrediction.primary,
      categoryConfidence: initialPrediction.confidence,
    }
  }
  return {
    registryCategory: scenario.category,
    registryConfidence: undefined,
    registrySecondary: undefined,
    prediction: initialPrediction,
    predictedCategory: null,
    categoryConfidence: null,
  }
}

export function createScenarioToolSession(
  scenario: ScenarioLike,
  mode: ToolLoadingMode,
  options: {
    condition?: ScenarioCondition
    overrides?: Partial<Omit<ToolLoadingSessionOptions, 'entries' | 'mode' | 'category'>>
    maxRequestsPerTask?: number
    maxDiscoveryCalls?: number
  } = {},
): ScenarioToolSession {
  const condition = options.condition ?? 'realistic_runtime'
  const toolOptions = scenario.toolOptions ?? {}
  const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
  const entries = buildProgressiveCatalog({
    ...toolOptions,
    extraTools: syntheticMcpSpecs(scenario.extraMcpTools ?? 0),
  })
  const visibleContext = visibleContextForScenario(scenario)
  const categoryState = resolveInitialCategoryState(scenario, mode, condition, visibleContext)
  const session = new ToolLoadingSession({
    entries,
    mode,
    category: categoryState.registryCategory,
    ...(mode === 'D'
      ? {
          categoryConfidence: categoryState.registryConfidence ?? 0,
          ...(categoryState.registrySecondary
            ? { categoryConfidences: categoryState.registrySecondary }
            : {}),
        }
      : {}),
    planApproval: false,
    discoveryFailure: scenario.injectDiscoveryFailure === true,
    maxDiscoveryCalls: options.maxDiscoveryCalls ?? 10,
    maxRequestsPerTask: options.maxRequestsPerTask ?? 8,
    ...(options.overrides ?? {}),
  })
  return { session, entries, sessionMode, categoryState, visibleContext }
}

export function applyScenarioTurnSwitch(
  mode: ToolLoadingMode,
  condition: ScenarioCondition,
  currentPrediction: CategoryPrediction,
  userInput: string,
  visibleContext: string[],
  session: ToolLoadingSession,
  oracleCategory?: TaskCategory,
): {
  prediction: CategoryPrediction
  switched: boolean
  appliedCategory?: TaskCategory
  appliedConfidence?: number
} {
  if (condition === 'ideal_upper_bound') {
    const prediction = classifyTaskCategory({ userInput, visibleContext })
    if (mode === 'D') {
      session.applyCategory(oracleCategory ?? prediction.primary, 1)
      return {
        prediction,
        switched: true,
        appliedCategory: oracleCategory ?? prediction.primary,
        appliedConfidence: 1,
      }
    }
    return { prediction, switched: true }
  }
  const nextPrediction = updateCategoryForTurn(currentPrediction, userInput, visibleContext)
  if (mode === 'D') {
    const high = highConfidenceCategories(nextPrediction)
    session.applyCategory(
      nextPrediction.primary,
      nextPrediction.confidence,
      high.filter((category) => category !== nextPrediction.primary),
    )
    return {
      prediction: nextPrediction,
      switched: true,
      appliedCategory: nextPrediction.primary,
      appliedConfidence: nextPrediction.confidence,
    }
  }
  return { prediction: nextPrediction, switched: true }
}
