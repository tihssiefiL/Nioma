/**
 * Round 23.5：首批 10 项真实综合能力评测的任务预算校准与候选方案。
 *
 * 依据 Round 23.4 真实 A1 基线（5 次请求、49,237 输入 Token、855 输出 Token、
 * 36,864 缓存读 Token、13.419 秒、保守结算 ¥0.100036）按任务复杂度独立配置，
 * 不把所有任务统一成 64K，也不改动原始任务要求、隐藏验收夹具或验收标准。
 *
 * 预算字段口径：
 * - estimated*：预计值（用于估算费用与预期耗时，不作为硬拦截）；
 * - max*：任务级硬上限（由预算控制器与运行时预算感知共同遵守）；
 * - strictCostCapCny：统一费用上界（覆盖全缓存写 1h / 全推理最坏情况），
 *   不是按当前缓存命中率折算的实际费用估算。
 */
import type { PricingTableInput } from '../round22/pricing'
import { computeMixedUsageCostCny, computeWorstCaseRequestCostCny } from '../round22/pricing'

export interface MultiAgentBudgetSpec {
  parent: {
    estimatedRequests: number
    maxRequests: number
    estimatedInputTokens: number
    maxInputTokens: number
    estimatedOutputTokens: number
    maxOutputTokens: number
    expectedDurationMs: number
    maxDurationMs: number
  }
  children: {
    count: number
    perChild: {
      estimatedRequests: number
      maxRequests: number
      estimatedInputTokens: number
      maxInputTokens: number
      estimatedOutputTokens: number
      maxOutputTokens: number
      expectedDurationMs: number
      maxDurationMs: number
    }
  }
  /** 共享任务预算（父子合计）；父子费用分别统计时按 ownership/agentId 汇总。 */
  sharedTaskBudget: true
  notes: string[]
}

export interface TaskBudgetCalibrationSpec {
  taskId: string
  estimatedRequests: number
  maxRequests: number
  estimatedInputTokens: number
  maxInputTokens: number
  estimatedOutputTokens: number
  maxOutputTokens: number
  expectedDurationMs: number
  maxDurationMs: number
  /** 预计缓存读/缓存写/推理 Token（仅用于预计费用拆分；不改动预算上限）。 */
  estimatedCacheReadTokens: number
  estimatedCacheWriteTokens: number
  estimatedReasoningTokens: number
  /** 用户原始轮次数（D4/E1 为 2 轮）。 */
  userTurnRequests: number
  /** 预留的自主验证请求次数与最终答复请求次数。 */
  reservedVerificationRequests: number
  reservedFinalAnswerRequests: number
  /** 可分配给工具调用（含读写、修改、中间纠错）的后续请求次数，不含用户轮次与收尾预留。 */
  toolCallRequestBudget: number
  /** 工具后续请求总预算（maxRequests - userTurnRequests，含验证与最终答复）。 */
  toolFollowupRequestBudget: number
  rationale: string
  multiAgent?: MultiAgentBudgetSpec
}

export interface TaskCostBreakdownCny {
  inputCny: number
  cacheReadCny: number
  cacheWriteCny: number
  outputCny: number
  reasoningCny: number
  totalCny: number
}

export interface CalibratedTaskBudget extends TaskBudgetCalibrationSpec {
  estimatedCostCny: number
  estimatedCostBreakdown: TaskCostBreakdownCny
  worstCaseCostCny: number
  strictCostCapCny: number
}

export type FirstBatchBudgetProfileId =
  | 'r23-standard'
  | 'r23-economy'
  | 'r23-batch-1'
  | 'r23-batch-2'

export interface FirstBatchBudgetProfileDef {
  id: FirstBatchBudgetProfileId
  name: string
  description: string
  /** 该方案允许选择的任务集合（分批/标准要求恰好全部，经济型允许覆盖集合内子集）。 */
  taskIds: string[]
  selection: 'exact' | 'covered-subset'
  totalCostCapCny: number
  concurrency: 1
  retries: 0
  allowModelFallback: false
  notes: string[]
  omittedTaskIds?: string[]
  omittedReason?: string
}

export const FIRST_BATCH_10_TASK_IDS = [
  'A1',
  'A4',
  'B1',
  'B4',
  'C1',
  'C2',
  'D1',
  'D4',
  'E1',
  'F1',
] as const

/**
 * 逐任务校准配置。A1 保持已验证的 64K / 8K / 5 请求 / 240 秒不变，只把“预计”
 * 调整为 23.4 真实观测值；其余任务按单文件修改、多需求、两轮追加、多 Agent 协作
 * 的复杂度递增，各自独立设定请求数、Token、时长与工具后续预算。
 */
export const CALIBRATED_TASK_BUDGET_SPECS: readonly TaskBudgetCalibrationSpec[] = [
  {
    taskId: 'A1',
    estimatedRequests: 5,
    maxRequests: 5,
    estimatedInputTokens: 49_237,
    maxInputTokens: 64_000,
    estimatedOutputTokens: 855,
    maxOutputTokens: 8_000,
    expectedDurationMs: 13_419,
    maxDurationMs: 240_000,
    estimatedCacheReadTokens: 36_864,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 132,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 2,
    toolFollowupRequestBudget: 4,
    rationale: '单文件小改动，沿用 23.4 已验证的 5 请求 / 64K 输入 / 8K 输出配置，预计值取真实观测。',
  },
  {
    taskId: 'A4',
    estimatedRequests: 5,
    maxRequests: 6,
    estimatedInputTokens: 54_000,
    maxInputTokens: 68_000,
    estimatedOutputTokens: 1_500,
    maxOutputTokens: 8_000,
    expectedDurationMs: 20_000,
    maxDurationMs: 240_000,
    estimatedCacheReadTokens: 35_100,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 225,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 3,
    toolFollowupRequestBudget: 5,
    rationale: '单文件严格类型修复需读代码、修改、跑 tsc 与测试；预留一次类型错误返工请求。',
  },
  {
    taskId: 'B1',
    estimatedRequests: 6,
    maxRequests: 7,
    estimatedInputTokens: 60_000,
    maxInputTokens: 80_000,
    estimatedOutputTokens: 2_000,
    maxOutputTokens: 10_000,
    expectedDurationMs: 25_000,
    maxDurationMs: 300_000,
    estimatedCacheReadTokens: 39_000,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 300,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 4,
    toolFollowupRequestBudget: 6,
    rationale: '带参数校验的新增 API 处理器，需读现有契约、实现、测试与类型检查，预留边界修复。',
  },
  {
    taskId: 'B4',
    estimatedRequests: 6,
    maxRequests: 8,
    estimatedInputTokens: 68_000,
    maxInputTokens: 90_000,
    estimatedOutputTokens: 2_500,
    maxOutputTokens: 12_000,
    expectedDurationMs: 28_000,
    maxDurationMs: 300_000,
    estimatedCacheReadTokens: 44_200,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 375,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 5,
    toolFollowupRequestBudget: 7,
    rationale: '搜索/过滤/排序/分页多分支与边界校验集中在一个文件，需额外边界探测与修复请求。',
  },
  {
    taskId: 'C1',
    estimatedRequests: 6,
    maxRequests: 7,
    estimatedInputTokens: 58_000,
    maxInputTokens: 80_000,
    estimatedOutputTokens: 1_500,
    maxOutputTokens: 10_000,
    expectedDurationMs: 25_000,
    maxDurationMs: 300_000,
    estimatedCacheReadTokens: 37_700,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 225,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 4,
    toolFollowupRequestBudget: 6,
    rationale: '需先运行失败测试定位、读实现、修复并重跑；预留一次自主纠错请求。',
  },
  {
    taskId: 'C2',
    estimatedRequests: 7,
    maxRequests: 8,
    estimatedInputTokens: 72_000,
    maxInputTokens: 96_000,
    estimatedOutputTokens: 2_000,
    maxOutputTokens: 12_000,
    expectedDurationMs: 30_000,
    maxDurationMs: 300_000,
    estimatedCacheReadTokens: 46_800,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 300,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 5,
    toolFollowupRequestBudget: 7,
    rationale: '两个失败测试文件需分别读取并定位共享根因，验证跨月/跨年/闰年用例。',
  },
  {
    taskId: 'D1',
    estimatedRequests: 7,
    maxRequests: 9,
    estimatedInputTokens: 78_000,
    maxInputTokens: 104_000,
    estimatedOutputTokens: 3_000,
    maxOutputTokens: 14_000,
    expectedDurationMs: 35_000,
    maxDurationMs: 360_000,
    estimatedCacheReadTokens: 50_700,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 450,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 6,
    toolFollowupRequestBudget: 8,
    rationale: '8 个独立函数需求一次性实现并逐项验证，输出量高于单文件小改动，预留两轮修复。',
  },
  {
    taskId: 'D4',
    estimatedRequests: 8,
    maxRequests: 10,
    estimatedInputTokens: 96_000,
    maxInputTokens: 136_000,
    estimatedOutputTokens: 4_000,
    maxOutputTokens: 16_000,
    expectedDurationMs: 45_000,
    maxDurationMs: 360_000,
    estimatedCacheReadTokens: 62_400,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 600,
    userTurnRequests: 2,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 6,
    toolFollowupRequestBudget: 8,
    rationale: '两轮用户需求（基础功能 + 追加 priority/filterTodos），需两次收尾并保留阶段一行为。',
  },
  {
    taskId: 'E1',
    estimatedRequests: 4,
    maxRequests: 5,
    estimatedInputTokens: 34_000,
    maxInputTokens: 56_000,
    estimatedOutputTokens: 800,
    maxOutputTokens: 6_000,
    expectedDurationMs: 15_000,
    maxDurationMs: 180_000,
    estimatedCacheReadTokens: 22_100,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 120,
    userTurnRequests: 2,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 1,
    toolFollowupRequestBudget: 3,
    rationale: '上下文记忆任务仅需 memory_add 与两轮短回答，不需要代码修改和完整验证命令。',
  },
  {
    taskId: 'F1',
    estimatedRequests: 13,
    maxRequests: 17,
    estimatedInputTokens: 152_000,
    maxInputTokens: 222_000,
    estimatedOutputTokens: 5_000,
    maxOutputTokens: 23_000,
    expectedDurationMs: 90_000,
    maxDurationMs: 600_000,
    estimatedCacheReadTokens: 98_800,
    estimatedCacheWriteTokens: 0,
    estimatedReasoningTokens: 750,
    userTurnRequests: 1,
    reservedVerificationRequests: 1,
    reservedFinalAnswerRequests: 1,
    toolCallRequestBudget: 14,
    toolFollowupRequestBudget: 16,
    rationale: '父 Agent 委派 3 个子 Agent 分别分析三个模块并写报告，父子共享任务预算，请求与 Token 上限最高。',
    multiAgent: {
      parent: {
        estimatedRequests: 4,
        maxRequests: 5,
        estimatedInputTokens: 56_000,
        maxInputTokens: 72_000,
        estimatedOutputTokens: 2_000,
        maxOutputTokens: 8_000,
        expectedDurationMs: 60_000,
        maxDurationMs: 420_000,
      },
      children: {
        count: 3,
        perChild: {
          estimatedRequests: 3,
          maxRequests: 4,
          estimatedInputTokens: 32_000,
          maxInputTokens: 50_000,
          estimatedOutputTokens: 1_000,
          maxOutputTokens: 5_000,
          expectedDurationMs: 20_000,
          maxDurationMs: 180_000,
        },
      },
      sharedTaskBudget: true,
      notes: [
        '父子共享 F1 任务硬上限：总请求 17（父 5 + 3×子 4）、输入 222K（72K + 3×50K）、输出 23K（8K + 3×5K）。',
        '父子费用按 usage.ownership=parent/main 与 child 分别汇总，聚合记录带 includesChildUsage 时不得重复相加。',
        '子 Agent 实际并发度与等待时间、重复修改文件比例、报告整合质量单独记录在任务证据中。',
      ],
    },
  },
]

export const CALIBRATED_TASK_BUDGET_BY_ID: Readonly<Record<string, TaskBudgetCalibrationSpec>> = Object.fromEntries(
  CALIBRATED_TASK_BUDGET_SPECS.map((spec) => [spec.taskId, spec]),
)

const PROFILE_TASK_ORDER = [...FIRST_BATCH_10_TASK_IDS]

export const FIRST_BATCH_BUDGET_PROFILES: Readonly<Record<FirstBatchBudgetProfileId, FirstBatchBudgetProfileDef>> = {
  'r23-standard': {
    id: 'r23-standard',
    name: '标准型（10 项完整覆盖）',
    description: '按真实 A1 基线与复杂度逐项校准后覆盖全部 10 项任务，总费用硬上限 10 元。',
    taskIds: [...PROFILE_TASK_ORDER],
    selection: 'exact',
    totalCostCapCny: 10,
    concurrency: 1,
    retries: 0,
    allowModelFallback: false,
    notes: [
      '全部 10 项任务按逐任务预算执行，总严格费用上限 10 元（不提高现有全局硬上限）。',
      '各项任务独立预算，单任务超限只停止该任务；总预算或总时长达到上限停止后续任务。',
    ],
  },
  'r23-economy': {
    id: 'r23-economy',
    name: '经济型（总预算 ≤5 元，覆盖 6 项）',
    description:
      '在严格费用上界不降低的前提下，5 元只能可靠覆盖 6 项较低成本任务；C2/D1/D4/F1 因最坏费用上界不足被明确排除。',
    taskIds: ['A1', 'A4', 'B1', 'B4', 'C1', 'E1'],
    selection: 'covered-subset',
    totalCostCapCny: 5,
    concurrency: 1,
    retries: 0,
    allowModelFallback: false,
    omittedTaskIds: ['C2', 'D1', 'D4', 'F1'],
    omittedReason:
      '6 项严格费用上界合计 ¥4.368，剩余 ¥0.632；C2（¥0.96）、D1（¥1.056）、D4（¥1.344）、F1（¥2.144）任一项均超过余量，若强行纳入必须压缩最坏情况预算或降低统一计费上界，因此不执行。',
    notes: [
      '经济型不是把全部 10 项预算压低，而是严格保留逐任务安全上界后只执行可覆盖的 6 项。',
      '未覆盖任务：C2、D1、D4、F1；需要执行时请改用标准型或分批型。',
    ],
  },
  'r23-batch-1': {
    id: 'r23-batch-1',
    name: '分批型·第 1 批（3 项）',
    description: '先执行 A1、A4、B1 三项基础代码与单文件功能任务，验证真实执行链路后，再决定是否执行第 2 批。',
    taskIds: ['A1', 'A4', 'B1'],
    selection: 'exact',
    totalCostCapCny: 2.112,
    concurrency: 1,
    retries: 0,
    allowModelFallback: false,
    notes: [
      '第 1 批严格费用上界 ¥2.112（A1 ¥0.64 + A4 ¥0.672 + B1 ¥0.8）。',
      '第 2 批预计 7 项，严格费用上界 ¥7.76；两批合计 ¥9.872 ≤ ¥10。',
    ],
  },
  'r23-batch-2': {
    id: 'r23-batch-2',
    name: '分批型·第 2 批（7 项）',
    description: '在确认第 1 批执行稳定后，执行 B4、C1、C2、D1、D4、E1、F1 七项，含调试、多需求、上下文与多 Agent 任务。',
    taskIds: ['B4', 'C1', 'C2', 'D1', 'D4', 'E1', 'F1'],
    selection: 'exact',
    totalCostCapCny: 7.76,
    concurrency: 1,
    retries: 0,
    allowModelFallback: false,
    notes: [
      '第 2 批严格费用上界 ¥7.76（B4 ¥0.912 + C1 ¥0.8 + C2 ¥0.96 + D1 ¥1.056 + D4 ¥1.344 + E1 ¥0.544 + F1 ¥2.144）。',
      '两批均须单独授权、单独预算确认；不得沿用上一批授权自动执行。',
    ],
  },
}

export const FIRST_BATCH_BUDGET_PROFILE_IDS = Object.keys(
  FIRST_BATCH_BUDGET_PROFILES,
) as FirstBatchBudgetProfileId[]

export function isFirstBatchBudgetProfileId(value: unknown): value is FirstBatchBudgetProfileId {
  return typeof value === 'string' && (FIRST_BATCH_BUDGET_PROFILE_IDS as string[]).includes(value)
}

export function getFirstBatchBudgetProfile(id: FirstBatchBudgetProfileId): FirstBatchBudgetProfileDef {
  return FIRST_BATCH_BUDGET_PROFILES[id]
}

export function validateFirstBatchProfileTaskSelection(
  profileId: FirstBatchBudgetProfileId,
  taskIds: readonly string[],
): { ok: boolean; issues: string[] } {
  const profile = FIRST_BATCH_BUDGET_PROFILES[profileId]
  const issues: string[] = []
  const selected = [...new Set(taskIds)]
  if (profile.selection === 'exact') {
    const expected = [...profile.taskIds]
    if (selected.length !== expected.length || expected.some((id) => !selected.includes(id))) {
      issues.push(
        `预算方案 ${profileId}（${profile.name}）要求恰好选择任务 ${expected.join(',')}，实际选择 ${selected.join(',') || '无'}`,
      )
    }
  } else {
    if (selected.length === 0) issues.push(`预算方案 ${profileId} 至少需要选择一项任务（可覆盖：${profile.taskIds.join(',')}）`)
    const outside = selected.filter((id) => !profile.taskIds.includes(id))
    if (outside.length > 0) {
      issues.push(
        `预算方案 ${profileId} 仅覆盖任务 ${profile.taskIds.join(',')}；不能执行 ${outside.join(',')}（${profile.omittedReason ?? '费用上界不足'}）`,
      )
    }
  }
  return { ok: issues.length === 0, issues }
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

/**
 * 预计费用拆分（按当前配置价格表与预计缓存读比例估算，不是结算、也不是费用上界）。
 * 预计缓存写为 0；推理费用按 reasoningPerMillionCny 计算并与普通输出分开列出。
 */
export function computeEstimatedCostBreakdownCny(
  spec: Pick<
    TaskBudgetCalibrationSpec,
    | 'estimatedInputTokens'
    | 'estimatedOutputTokens'
    | 'estimatedCacheReadTokens'
    | 'estimatedCacheWriteTokens'
    | 'estimatedReasoningTokens'
  >,
  pricing: PricingTableInput | undefined,
): TaskCostBreakdownCny {
  const total = computeMixedUsageCostCny(
    {
      inputTokens: spec.estimatedInputTokens,
      outputTokens: spec.estimatedOutputTokens,
      cacheReadTokens: spec.estimatedCacheReadTokens,
      cacheWriteTokens: spec.estimatedCacheWriteTokens,
      reasoningTokens: spec.estimatedReasoningTokens,
    },
    pricing,
  )
  if (total === null) {
    return { inputCny: 0, cacheReadCny: 0, cacheWriteCny: 0, outputCny: 0, reasoningCny: 0, totalCny: 0 }
  }
  const table = pricing ?? {}
  const inputRate = typeof table.inputPerMillionCny === 'number' ? table.inputPerMillionCny : 0
  const cacheReadRate = typeof table.cacheReadPerMillionCny === 'number' ? table.cacheReadPerMillionCny : inputRate
  const cacheWriteRate =
    typeof table.cacheWritePerMillionCny === 'number' ? table.cacheWritePerMillionCny : inputRate
  const outputRate = typeof table.outputPerMillionCny === 'number' ? table.outputPerMillionCny : 0
  const reasoningRate =
    typeof table.reasoningPerMillionCny === 'number' ? table.reasoningPerMillionCny : outputRate
  const cacheRead = Math.min(Math.max(0, spec.estimatedCacheReadTokens), spec.estimatedInputTokens)
  const cacheWrite = Math.min(
    Math.max(0, spec.estimatedCacheWriteTokens),
    Math.max(0, spec.estimatedInputTokens - cacheRead),
  )
  const plainInput = Math.max(0, spec.estimatedInputTokens - cacheRead - cacheWrite)
  const reasoning = Math.min(Math.max(0, spec.estimatedReasoningTokens), spec.estimatedOutputTokens)
  const plainOutput = Math.max(0, spec.estimatedOutputTokens - reasoning)
  return {
    inputCny: round6((plainInput * inputRate) / 1_000_000),
    cacheReadCny: round6((cacheRead * cacheReadRate) / 1_000_000),
    cacheWriteCny: round6((cacheWrite * cacheWriteRate) / 1_000_000),
    outputCny: round6((plainOutput * outputRate) / 1_000_000),
    reasoningCny: round6((reasoning * reasoningRate) / 1_000_000),
    totalCny: round6(total),
  }
}

export function computeCalibratedTaskBudget(
  spec: TaskBudgetCalibrationSpec,
  pricing: PricingTableInput | undefined,
): CalibratedTaskBudget {
  const worstRaw = computeWorstCaseRequestCostCny(
    { estimatedInputTokens: spec.maxInputTokens, estimatedOutputTokens: spec.maxOutputTokens },
    pricing,
  )
  const worstCaseCostCny = worstRaw === null ? Number.POSITIVE_INFINITY : round6(worstRaw)
  const breakdown = computeEstimatedCostBreakdownCny(spec, pricing)
  return {
    ...spec,
    estimatedCostCny: breakdown.totalCny,
    estimatedCostBreakdown: breakdown,
    worstCaseCostCny,
    strictCostCapCny: Number.isFinite(worstCaseCostCny) ? worstCaseCostCny : worstCaseCostCny,
  }
}

export function computeCalibratedFirstBatchBudgets(
  pricing: PricingTableInput | undefined,
  taskIds: readonly string[] = FIRST_BATCH_10_TASK_IDS,
): CalibratedTaskBudget[] {
  const out: CalibratedTaskBudget[] = []
  for (const taskId of taskIds) {
    const spec = CALIBRATED_TASK_BUDGET_BY_ID[taskId]
    if (!spec) continue
    out.push(computeCalibratedTaskBudget(spec, pricing))
  }
  return out
}

export function sumStrictCostCaps(
  budgets: readonly Pick<CalibratedTaskBudget, 'strictCostCapCny'>[],
): number {
  return round4(budgets.reduce((sum, item) => sum + item.strictCostCapCny, 0))
}

export function profileCalibratedBudgets(
  profileId: FirstBatchBudgetProfileId,
  pricing: PricingTableInput | undefined,
  taskIds?: readonly string[],
): CalibratedTaskBudget[] {
  const profile = FIRST_BATCH_BUDGET_PROFILES[profileId]
  const selected = taskIds && taskIds.length > 0 ? taskIds : profile.taskIds
  return computeCalibratedFirstBatchBudgets(pricing, selected)
}

export function computeMultiAgentSubBudgetCaps(
  spec: TaskBudgetCalibrationSpec,
  pricing: PricingTableInput | undefined,
): {
  parent: { maxInputTokens: number; maxOutputTokens: number; strictCostCapCny: number }
  childPerAgent: { maxInputTokens: number; maxOutputTokens: number; strictCostCapCny: number }
  aggregate: { maxInputTokens: number; maxOutputTokens: number; strictCostCapCny: number; maxRequests: number }
} | null {
  if (!spec.multiAgent) return null
  const parentWorst = computeWorstCaseRequestCostCny(
    {
      estimatedInputTokens: spec.multiAgent.parent.maxInputTokens,
      estimatedOutputTokens: spec.multiAgent.parent.maxOutputTokens,
    },
    pricing,
  )
  const childWorst = computeWorstCaseRequestCostCny(
    {
      estimatedInputTokens: spec.multiAgent.children.perChild.maxInputTokens,
      estimatedOutputTokens: spec.multiAgent.children.perChild.maxOutputTokens,
    },
    pricing,
  )
  const parentCap = parentWorst === null ? Number.POSITIVE_INFINITY : round6(parentWorst)
  const childCap = childWorst === null ? Number.POSITIVE_INFINITY : round6(childWorst)
  const count = spec.multiAgent.children.count
  const totalInput = spec.multiAgent.parent.maxInputTokens + count * spec.multiAgent.children.perChild.maxInputTokens
  const totalOutput =
    spec.multiAgent.parent.maxOutputTokens + count * spec.multiAgent.children.perChild.maxOutputTokens
  const totalRequests =
    spec.multiAgent.parent.maxRequests + count * spec.multiAgent.children.perChild.maxRequests
  const aggregateWorst = computeWorstCaseRequestCostCny(
    { estimatedInputTokens: totalInput, estimatedOutputTokens: totalOutput },
    pricing,
  )
  return {
    parent: {
      maxInputTokens: spec.multiAgent.parent.maxInputTokens,
      maxOutputTokens: spec.multiAgent.parent.maxOutputTokens,
      strictCostCapCny: parentCap,
    },
    children: {
      count,
      perChild: {
        maxInputTokens: spec.multiAgent.children.perChild.maxInputTokens,
        maxOutputTokens: spec.multiAgent.children.perChild.maxOutputTokens,
        strictCostCapCny: childCap,
      },
    },
    aggregate: {
      maxInputTokens: totalInput,
      maxOutputTokens: totalOutput,
      strictCostCapCny: aggregateWorst === null ? Number.POSITIVE_INFINITY : round6(aggregateWorst),
      maxRequests: totalRequests,
    },
  }
}
