/**
 * Round 24.3.1：按场景管理的 A/D 配对预算分配。
 *
 * 目标：
 * - 以场景为单位预留请求额度，避免前面的场景耗尽全部预算导致最后一个 D 模式任务没跑；
 * - 公平份额（fair share）= 剩余预算 / 剩余场景数，且至少为剩余场景保留“每模式 1 次”的最低额度；
 * - 只要剩余额度还能为当前场景的每个模式提供至少 1 次请求，就执行该场景的完整配对（上限为契约/配置的单任务上限）；
 * - 若剩余额度不足以支持完整配对（每模式至少 1 次请求），必须跳过整对并明确标记未完成配对；
 * - 支持 ad / da / alternate 顺序策略，降低顺序与缓存偏差；
 * - 绝不自动提高用户授权的预算：只做分配，不修改 maxRequests。
 */

export type PairOrderPolicy = 'ad' | 'da' | 'alternate'

export interface PairTaskPlan {
  taskKey: string
  scenarioId: string
  mode: string
  repeatIndex: number
  maxRequests: number
  willExecute: boolean
  skipReason: string | null
}

export interface ScenarioPairPlan {
  scenarioId: string
  pairIndex: number
  pairKey: string
  modeOrder: string[]
  allocatedTotal: number
  perTaskCap: number
  completePairPossible: boolean
  skipReason: string | null
  tasks: PairTaskPlan[]
}

export interface PairedBudgetPlan {
  orderPolicy: PairOrderPolicy
  totalBudget: number | null
  alreadyUsed: number
  remainingBudget: number | null
  minPerTask: number
  pairs: ScenarioPairPlan[]
  completePairs: number
  incompletePairs: string[]
  note: string
}

export function orderedModesForPair<T extends string>(
  modes: T[],
  policy: PairOrderPolicy,
  pairIndex: number,
): T[] {
  const hasA = modes.includes('A' as T)
  const hasD = modes.includes('D' as T)
  if (!hasA || !hasD) return [...modes]
  const others = modes.filter((mode) => mode !== ('A' as T) && mode !== ('D' as T))
  const aFirst =
    policy === 'ad' ? true : policy === 'da' ? false : pairIndex % 2 === 0
  return [...(aFirst ? (['A', 'D'] as T[]) : (['D', 'A'] as T[])), ...others]
}

export function allocateScenarioPairBudget(input: {
  remainingRequests: number | null
  remainingPairs: number
  modesCount: number
  repeat: number
  perTaskCap: number
  minPerTask?: number
}): { ok: true; perTaskCap: number; allocatedTotal: number } | { ok: false; reason: string } {
  const minPerTask = Math.max(1, input.minPerTask ?? 1)
  const pairs = Math.max(1, input.remainingPairs)
  const taskCount = Math.max(1, input.modesCount * input.repeat)
  const pairMin = taskCount * minPerTask
  if (input.remainingRequests === null) {
    return { ok: true, perTaskCap: input.perTaskCap, allocatedTotal: input.perTaskCap * taskCount }
  }
  const remaining = Math.max(0, input.remainingRequests)
  // 当前场景连“每模式至少 1 次请求”的最低完整配对额度都不够 → 整对标记未完成。
  if (remaining < pairMin) {
    return { ok: false, reason: 'insufficient_budget_for_complete_pair' }
  }
  // 为后续每个场景至少预留 pairMin 额度，避免当前场景吃光后导致后面的配对无法执行。
  const reserveForOthers = (pairs - 1) * pairMin
  const budgetForThis = Math.min(
    input.perTaskCap * taskCount,
    Math.max(pairMin, remaining - reserveForOthers),
  )
  const perTaskCap = Math.max(minPerTask, Math.min(input.perTaskCap, Math.floor(budgetForThis / taskCount)))
  return { ok: true, perTaskCap, allocatedTotal: perTaskCap * taskCount }
}

export function planPairedBudget(input: {
  scenarios: Array<{ id: string; maxRequestsPerTask?: number }>
  modes: string[]
  repeat: number
  maxRequests: number | null
  alreadyUsedRequests: number
  perTaskCap?: number | null
  orderPolicy: PairOrderPolicy
  minPerTask?: number
}): PairedBudgetPlan {
  const minPerTask = Math.max(1, input.minPerTask ?? 1)
  const remainingStart =
    input.maxRequests === null ? null : Math.max(0, input.maxRequests - input.alreadyUsedRequests)
  let remaining = remainingStart
  const pairs: ScenarioPairPlan[] = []
  const incompletePairs: string[] = []
  for (let index = 0; index < input.scenarios.length; index += 1) {
    const scenario = input.scenarios[index]!
    const modeOrder = orderedModesForPair(input.modes, input.orderPolicy, index)
    const cap = input.perTaskCap ?? scenario.maxRequestsPerTask ?? 8
    const allocation = allocateScenarioPairBudget({
      remainingRequests: remaining,
      remainingPairs: input.scenarios.length - index,
      modesCount: modeOrder.length,
      repeat: input.repeat,
      perTaskCap: cap,
      minPerTask,
    })
    const pairKey = `${scenario.id}::${modeOrder.join('/')}`
    const tasks: PairTaskPlan[] = []
    if (!allocation.ok) {
      incompletePairs.push(scenario.id)
      for (let repeatIndex = 0; repeatIndex < input.repeat; repeatIndex += 1) {
        for (const mode of input.modes) {
          tasks.push({
            taskKey: `${scenario.id}:${mode}:${repeatIndex}`,
            scenarioId: scenario.id,
            mode,
            repeatIndex,
            maxRequests: 0,
            willExecute: false,
            skipReason: allocation.reason,
          })
        }
      }
      pairs.push({
        scenarioId: scenario.id,
        pairIndex: index,
        pairKey,
        modeOrder,
        allocatedTotal: 0,
        perTaskCap: 0,
        completePairPossible: false,
        skipReason: allocation.reason,
        tasks,
      })
      continue
    }
    for (let repeatIndex = 0; repeatIndex < input.repeat; repeatIndex += 1) {
      for (const mode of modeOrder) {
        tasks.push({
          taskKey: `${scenario.id}:${mode}:${repeatIndex}`,
          scenarioId: scenario.id,
          mode,
          repeatIndex,
          maxRequests: allocation.perTaskCap,
          willExecute: true,
          skipReason: null,
        })
      }
    }
    if (remaining !== null) remaining = Math.max(0, remaining - allocation.allocatedTotal)
    pairs.push({
      scenarioId: scenario.id,
      pairIndex: index,
      pairKey,
      modeOrder,
      allocatedTotal: allocation.allocatedTotal,
      perTaskCap: allocation.perTaskCap,
      completePairPossible: true,
      skipReason: null,
      tasks,
    })
  }
  return {
    orderPolicy: input.orderPolicy,
    totalBudget: input.maxRequests,
    alreadyUsed: input.alreadyUsedRequests,
    remainingBudget: remainingStart,
    minPerTask,
    pairs,
    completePairs: pairs.filter((pair) => pair.completePairPossible).length,
    incompletePairs,
    note: '只做请求额度分配，不会自动提高用户授权预算；无法支持完整配对的场景整对跳过并标记未执行（不计入失败率）',
  }
}

export interface BudgetCoverageRow {
  budget: number
  /** 按估算需要的总请求数（A+D 全部配对）。 */
  demand: number
  /** 按预算与最低配对预留分配后的可用请求总额。 */
  allocatedRequests: number
  completePairs: number
  incompletePairs: string[]
  /** 已执行但额度低于估算需求的场景（结果可能被截断）。 */
  truncatedPairs: string[]
  coversAllPairs: boolean
}

/**
 * 评估给定请求预算对全部配对的覆盖能力（按场景顺序分配，为后续每个场景至少预留
 * 每模式 1 次的最低完整配对额度；单场景不超过其单任务上限合计）。
 */
export function evaluateBudgetCoverage(input: {
  budgets: number[]
  pairs: Array<{ scenarioId: string; estimatedRequests: number; capPerTask?: number }>
  minPerPair?: number
}): BudgetCoverageRow[] {
  const minPerPair = Math.max(2, input.minPerPair ?? 2)
  const demand = input.pairs.reduce((sum, pair) => sum + pair.estimatedRequests, 0)
  return input.budgets.map((budget) => {
    let remaining = budget
    let completePairs = 0
    let allocatedRequests = 0
    const incompletePairs: string[] = []
    const truncatedPairs: string[] = []
    for (let index = 0; index < input.pairs.length; index += 1) {
      const pair = input.pairs[index]!
      const remainingPairs = input.pairs.length - index
      if (remaining < minPerPair) {
        incompletePairs.push(pair.scenarioId)
        continue
      }
      const capTotal = pair.capPerTask ? pair.capPerTask * 2 : pair.estimatedRequests
      const planned = Math.min(pair.estimatedRequests, capTotal)
      const reserveForOthers = (remainingPairs - 1) * minPerPair
      const available = Math.min(planned, Math.max(minPerPair, remaining - reserveForOthers))
      const allocated = Math.max(minPerPair, available)
      allocatedRequests += allocated
      remaining = Math.max(0, remaining - allocated)
      completePairs += 1
      if (allocated < planned) truncatedPairs.push(pair.scenarioId)
    }
    return {
      budget,
      demand,
      allocatedRequests,
      completePairs,
      incompletePairs,
      truncatedPairs,
      coversAllPairs: incompletePairs.length === 0 && truncatedPairs.length === 0,
    }
  })
}
