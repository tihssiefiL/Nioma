/**
 * 第二十二轮预检、任务预算计划与默认 dry-run 授权闸门。
 *
 * 严格边界：这里只读取 channels.json 的渠道元数据（provider/label/baseUrl/models/id），
 * 绝不读取任何 API Key、密文凭据或密钥文件内容；真实调用默认禁用。
 *
 * Round 22.2：任务选择、渠道/模型解析、价格依据与真实预算限额统一到本模块与
 * selection.ts / target.ts / pricing.ts，CLI、预检、预算控制器、执行器与报告生成器共用同一结果。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EvalMode, TaskDef } from './types'
import type { BudgetLimits, TokenLimits } from './budget'
import { firstBatchTasks } from './catalog'
import { parseTaskIds, selectRound22Tasks, type TaskSelectionSource } from './selection'
import { resolveEvalEndpointBaseUrl, resolveEvalTarget, type EvalTarget, type Round22ChannelSummary } from './target'
import {
  computeMixedUsageCostCny,
  computeWorstCaseRequestCostCny,
  pricingProvenancePassed,
  resolvePricingProvenance,
  type PricingProvenance,
} from './pricing'
import {
  buildRuntimeRetryPreflightEvidence,
  type LoadedRetryPolicy,
} from './runtime-retry'
import {
  FIRST_BATCH_BUDGET_PROFILES,
  FIRST_BATCH_BUDGET_PROFILE_IDS,
  CALIBRATED_TASK_BUDGET_BY_ID,
  computeCalibratedTaskBudget,
  computeMultiAgentSubBudgetCaps,
  getFirstBatchBudgetProfile,
  isFirstBatchBudgetProfileId,
  validateFirstBatchProfileTaskSelection,
  type FirstBatchBudgetProfileId,
  type TaskBudgetCalibrationSpec,
} from '../round23/first-batch-10'

export type { Round22ChannelSummary } from './target'

export const DEFAULT_PRICING = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
} as const

export const HARD_MAX_REAL_BUDGET_CNY = 10
export const DEFAULT_MAX_TOTAL_BUDGET_CNY = 5
export const DEFAULT_MAX_TASK_BUDGET_CNY = 0.8

/**
 * Round 22.2 第十二阶段：A1 离线候选预算（仅离线测试 / dry-run 使用；真实执行仍需另行授权，
 * 不会自动放宽 real-provider 限额）。依据真实 A1 四次工具循环规模与统一费用上界重新计算。
 */
export const A1_OFFLINE_CANDIDATE_BUDGET = {
  taskId: 'A1',
  maxInputTokens: 64_000,
  maxOutputTokens: 8_000,
  maxTotalTokens: 72_000,
  maxRequests: 5,
  maxDurationMs: 240_000,
  maxTotalCostCny: 1,
  scope: 'offline-and-dry-run-only',
} as const

/**
 * Round 22.2 第十三阶段：显式预算方案 `--budget-profile a1-64k`。
 *
 * 与离线候选共享同一组 64K 限额，但仅在用户显式指定、且任务范围恰好为 A1 单任务时生效；
 * dry-run 与 real-provider 使用同一份配置（预检、预算控制器、Token/费用上限与报告一致）。
 * 不会自动扩大到首批 10 项或其他任务，也不能绕过真实模型授权。
 */
export const A1_64K_BUDGET_PROFILE_ID = 'a1-64k' as const
export const A1_64K_BUDGET_PROFILE = {
  id: A1_64K_BUDGET_PROFILE_ID,
  taskId: 'A1',
  maxInputTokens: A1_OFFLINE_CANDIDATE_BUDGET.maxInputTokens,
  maxOutputTokens: A1_OFFLINE_CANDIDATE_BUDGET.maxOutputTokens,
  maxTotalTokens: A1_OFFLINE_CANDIDATE_BUDGET.maxTotalTokens,
  maxRequests: A1_OFFLINE_CANDIDATE_BUDGET.maxRequests,
  maxDurationMs: A1_OFFLINE_CANDIDATE_BUDGET.maxDurationMs,
  maxConcurrency: 1,
  maxRetries: 0,
  allowModelFallback: false,
  maxTotalCostCny: A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny,
  scope: 'explicit-a1-single-task',
} as const

export type A1BudgetProfileId = typeof A1_64K_BUDGET_PROFILE_ID
export type BudgetProfileId = A1BudgetProfileId | FirstBatchBudgetProfileId
export const SUPPORTED_BUDGET_PROFILES = [A1_64K_BUDGET_PROFILE_ID, ...FIRST_BATCH_BUDGET_PROFILE_IDS] as const

export interface ChannelInspection {
  found: boolean
  sourceHome: string | null
  channels: Round22ChannelSummary[]
  /** 统一解析结果对应的渠道（解析失败时为 null；不会隐式回退）。 */
  selected: Round22ChannelSummary | null
  selectedModel: string | null
  /** 统一的渠道 + 模型解析结果：预检/预算/代理/执行/报告共用。 */
  target: EvalTarget | null
  targetErrors: string[]
  credentialFilePresent: boolean
  note: string
  errors: string[]
}

const SECRET_FILES = ['secrets.v2.json', 'secrets.json', 'master.key', 'secret-keys.json']

function defaultChannelHomes(): string[] {
  return [join(homedir(), '.nioma-dev'), join(homedir(), '.nioma')]
}

export interface ChannelInspectOptions {
  /** 测试可注入隔离夹具 home，避免读取本机真实渠道配置。 */
  homes?: string[]
  channelId?: string
  model?: string
}

export function inspectChannelMetadata(options: ChannelInspectOptions = {}): ChannelInspection {
  const homes = options.homes ?? defaultChannelHomes()
  for (const home of homes) {
    const channelsPath = join(home, 'channels.json')
    if (!existsSync(channelsPath)) continue
    const errors: string[] = []
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(channelsPath, 'utf8'))
    } catch {
      errors.push(`${channelsPath} 不是合法 JSON`)
      continue
    }
    if (!Array.isArray(raw)) {
      errors.push(`${channelsPath} 不是渠道数组`)
      continue
    }
    const channels: Round22ChannelSummary[] = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const models = Array.isArray(record.models)
        ? record.models
            .map((model) =>
              typeof model === 'string'
                ? model
                : model && typeof model === 'object' && typeof (model as { id?: unknown }).id === 'string'
                  ? (model as { id: string }).id
                  : '',
            )
            .filter(Boolean)
        : []
      if (models.length === 0) continue
      const provider = typeof record.provider === 'string' ? record.provider : 'unknown'
      const label = typeof record.label === 'string' ? record.label : provider
      channels.push({
        id: typeof record.id === 'string' ? record.id : `channel-${channels.length + 1}`,
        label,
        provider,
        baseUrl: typeof record.baseUrl === 'string' ? record.baseUrl : '',
        models,
        isDeepSeek: /deepseek/i.test(`${provider} ${label} ${models.join(' ')}`),
      })
    }
    const resolution = resolveEvalTarget(
      channels,
      {
        ...(options.channelId ? { channelId: options.channelId } : {}),
        ...(options.model ? { model: options.model } : {}),
      },
      { sourceHome: home },
    )
    const target = resolution.target
    const selected = target ? channels.find((item) => item.id === target.channelId) ?? null : null
    const credentialFilePresent = SECRET_FILES.some((name) => existsSync(join(home, name)))
    return {
      found: channels.length > 0,
      sourceHome: home,
      channels,
      selected,
      selectedModel: target?.modelId ?? null,
      target,
      targetErrors: resolution.errors,
      credentialFilePresent,
      note: '仅读取 channels.json 元数据与凭据文件是否存在，未读取任何凭据内容',
      errors,
    }
  }
  return {
    found: false,
    sourceHome: null,
    channels: [],
    selected: null,
    selectedModel: null,
    target: null,
    targetErrors: [],
    credentialFilePresent: false,
    note: '未找到 ~/.nioma-dev 或 ~/.nioma 的 channels.json（真实评测前需配置渠道）',
    errors: [],
  }
}

export interface TaskMultiAgentBudgetPlan {
  parent: { estimatedRequests: number; maxRequests: number; estimatedInputTokens: number; maxInputTokens: number; estimatedOutputTokens: number; maxOutputTokens: number; expectedDurationMs: number; maxDurationMs: number; strictCostCapCny: number }
  children: { count: number; perChild: { estimatedRequests: number; maxRequests: number; estimatedInputTokens: number; maxInputTokens: number; estimatedOutputTokens: number; maxOutputTokens: number; expectedDurationMs: number; maxDurationMs: number; strictCostCapCny: number } }
  aggregate: { maxInputTokens: number; maxOutputTokens: number; strictCostCapCny: number; maxRequests: number }
  sharedTaskBudget: true
  notes: string[]
}

export interface TaskBudgetPlan {
  taskId: string
  category: string
  title: string
  estimatedInputTokens: number
  estimatedOutputTokens: number
  estimatedRequests: number
  estimatedCostCny: number
  expectedDurationMs: number
  maxDurationMs: number
  maxInputTokens: number
  maxOutputTokens: number
  worstCaseCostCny: number
  strictCostCapCny: number
  /** Round 23.5 校准方案补充字段（旧默认计划可缺省）。 */
  maxRequests?: number
  userTurnRequests?: number
  toolFollowupRequestBudget?: number
  toolCallRequestBudget?: number
  reservedVerificationRequests?: number
  reservedFinalAnswerRequests?: number
  estimatedCacheReadTokens?: number
  estimatedCacheWriteTokens?: number
  estimatedReasoningTokens?: number
  estimatedCostBreakdown?: {
    inputCny: number
    cacheReadCny: number
    cacheWriteCny: number
    outputCny: number
    reasoningCny: number
    totalCny: number
  }
  calibrationRationale?: string
  multiAgentBudget?: TaskMultiAgentBudgetPlan
}

export interface FirstBatchPlan {
  generatedAt: string
  mode: 'dry-run'
  repeats: number
  /** 选中的任务 ID 列表（唯一任务选择结果）。 */
  taskIds: string[]
  /** 任务范围来源：显式 --tasks / 首批 10 项 / 演练子集。 */
  taskSource: TaskSelectionSource
  /** 预计运行次数（任务数 × repeats）。 */
  plannedRuns: number
  tasks: TaskBudgetPlan[]
  totalEstimatedRequests: number
  totalEstimatedInputTokens: number
  totalEstimatedOutputTokens: number
  totalEstimatedCostCny: number
  totalWorstCaseCostCny: number
  /** 全部运行的最大输入/输出 Token 上限（已按 repeats 计入一次）。 */
  totalMaxInputTokens: number
  totalMaxOutputTokens: number
  strictTotalCostCapCny: number
  maxTotalRequests: number
  maxTotalDurationMs: number
  /** 显式预算方案（未指定或不适用为 null）。 */
  budgetProfile: BudgetProfileId | null
  /** Round 23.5 显式方案元信息（旧计划/默认计划为 undefined）。 */
  budgetPlanName?: string
  budgetPlanDescription?: string
  budgetPlanNotes?: string[]
  profileCoverage?: { coveredTaskIds: string[]; omittedTaskIds: string[]; omittedReason: string | null }
  pricing: typeof DEFAULT_PRICING
  stopConditions: string[]
  note: string
}

function estimateForTask(
  task: TaskDef,
  pricing = DEFAULT_PRICING,
  options: { applyA1OfflineCandidate?: boolean } = {},
): Omit<TaskBudgetPlan, 'taskId' | 'category' | 'title' | 'strictCostCapCny'> {
  const baseByCategory: Record<string, { input: number; output: number; requests: number }> = {
    A: { input: 18_000, output: 3_000, requests: 4 },
    B: { input: 30_000, output: 5_000, requests: 5 },
    C: { input: 28_000, output: 4_000, requests: 5 },
    D: { input: 42_000, output: 6_000, requests: 6 },
    E: { input: 22_000, output: 3_000, requests: 4 },
    F: { input: 55_000, output: 8_000, requests: 8 },
  }
  const base = baseByCategory[task.category] ?? baseByCategory.A!
  const followUps = task.followUpPrompts?.length ?? 0
  const estimatedInputTokens = base.input + followUps * 8_000
  const estimatedOutputTokens = base.output + followUps * 2_000
  const estimatedRequests = base.requests + followUps * 2
  const expectedDurationMs = task.category === 'F' ? 180_000 : task.category === 'D' ? 150_000 : 120_000
  const candidate =
    options.applyA1OfflineCandidate === true && task.id === A1_OFFLINE_CANDIDATE_BUDGET.taskId
      ? A1_OFFLINE_CANDIDATE_BUDGET
      : null
  const maxDurationMs = candidate ? candidate.maxDurationMs : Math.round(expectedDurationMs * 2)
  const maxInputTokens = candidate ? candidate.maxInputTokens : Math.round(estimatedInputTokens * 2 + 8_000)
  const maxOutputTokens = candidate ? candidate.maxOutputTokens : Math.round(estimatedOutputTokens * 2 + 2_000)
  const estimatedCostCny =
    computeMixedUsageCostCny(
      { inputTokens: estimatedInputTokens, outputTokens: estimatedOutputTokens },
      pricing,
    ) ?? 0
  // 统一费用上界：覆盖缓存读、缓存写（5m/1h 保守倍率）、普通输入与推理，禁止旧公式低估。
  const worstCaseCostCny =
    computeWorstCaseRequestCostCny(
      { estimatedInputTokens: maxInputTokens, estimatedOutputTokens: maxOutputTokens },
      pricing,
    ) ?? Number.POSITIVE_INFINITY
  return {
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedRequests,
    estimatedCostCny: Math.round(estimatedCostCny * 10_000) / 10_000,
    expectedDurationMs,
    maxDurationMs,
    maxInputTokens,
    maxOutputTokens,
    worstCaseCostCny:
      Number.isFinite(worstCaseCostCny) ? Math.ceil(worstCaseCostCny * 10_000) / 10_000 : worstCaseCostCny,
  }
}

function calibratedTaskPlan(
  task: TaskDef,
  spec: TaskBudgetCalibrationSpec,
  pricing: typeof DEFAULT_PRICING,
  maxCostPerTaskCny?: number,
): TaskBudgetPlan {
  const calibrated = computeCalibratedTaskBudget(spec, pricing)
  const sub = computeMultiAgentSubBudgetCaps(spec, pricing)
  const cap = Math.min(
    calibrated.strictCostCapCny,
    maxCostPerTaskCny ?? calibrated.strictCostCapCny,
  )
  const roundedCap = Number.isFinite(cap) ? Math.round(cap * 1_000_000) / 1_000_000 : cap
  return {
    taskId: task.id,
    category: task.category,
    title: task.title,
    estimatedInputTokens: calibrated.estimatedInputTokens,
    estimatedOutputTokens: calibrated.estimatedOutputTokens,
    estimatedRequests: calibrated.estimatedRequests,
    estimatedCostCny: calibrated.estimatedCostCny,
    expectedDurationMs: calibrated.expectedDurationMs,
    maxDurationMs: calibrated.maxDurationMs,
    maxInputTokens: calibrated.maxInputTokens,
    maxOutputTokens: calibrated.maxOutputTokens,
    worstCaseCostCny: calibrated.worstCaseCostCny,
    strictCostCapCny: roundedCap,
    maxRequests: calibrated.maxRequests,
    userTurnRequests: calibrated.userTurnRequests,
    toolFollowupRequestBudget: calibrated.toolFollowupRequestBudget,
    toolCallRequestBudget: calibrated.toolCallRequestBudget,
    reservedVerificationRequests: calibrated.reservedVerificationRequests,
    reservedFinalAnswerRequests: calibrated.reservedFinalAnswerRequests,
    estimatedCacheReadTokens: calibrated.estimatedCacheReadTokens,
    estimatedCacheWriteTokens: calibrated.estimatedCacheWriteTokens,
    estimatedReasoningTokens: calibrated.estimatedReasoningTokens,
    estimatedCostBreakdown: calibrated.estimatedCostBreakdown,
    calibrationRationale: calibrated.rationale,
    ...(sub && spec.multiAgent
      ? {
          multiAgentBudget: {
            parent: {
              estimatedRequests: spec.multiAgent.parent.estimatedRequests,
              maxRequests: spec.multiAgent.parent.maxRequests,
              estimatedInputTokens: spec.multiAgent.parent.estimatedInputTokens,
              maxInputTokens: spec.multiAgent.parent.maxInputTokens,
              estimatedOutputTokens: spec.multiAgent.parent.estimatedOutputTokens,
              maxOutputTokens: spec.multiAgent.parent.maxOutputTokens,
              expectedDurationMs: spec.multiAgent.parent.expectedDurationMs,
              maxDurationMs: spec.multiAgent.parent.maxDurationMs,
              strictCostCapCny: sub.parent.strictCostCapCny,
            },
            children: {
              count: spec.multiAgent.children.count,
              perChild: {
                estimatedRequests: spec.multiAgent.children.perChild.estimatedRequests,
                maxRequests: spec.multiAgent.children.perChild.maxRequests,
                estimatedInputTokens: spec.multiAgent.children.perChild.estimatedInputTokens,
                maxInputTokens: spec.multiAgent.children.perChild.maxInputTokens,
                estimatedOutputTokens: spec.multiAgent.children.perChild.estimatedOutputTokens,
                maxOutputTokens: spec.multiAgent.children.perChild.maxOutputTokens,
                expectedDurationMs: spec.multiAgent.children.perChild.expectedDurationMs,
                maxDurationMs: spec.multiAgent.children.perChild.maxDurationMs,
                strictCostCapCny: sub.children.perChild.strictCostCapCny,
              },
            },
            aggregate: sub.aggregate,
            sharedTaskBudget: true,
            notes: spec.multiAgent.notes,
          },
        }
      : {}),
  }
}

export function buildFirstBatchPlan(options: {
  repeats?: number
  pricing?: typeof DEFAULT_PRICING
  strictTotalCostCapCny?: number
  maxCostPerTaskCny?: number
  tasks?: TaskDef[]
  taskSource?: TaskSelectionSource
  /** 是否对 A1 应用离线候选预算（默认 true；real-provider 预检显式传 false）。 */
  applyA1OfflineCandidate?: boolean
  /** 显式预算方案；a1-64k 仅对 A1 单任务生效，r23-* 方案要求匹配的任务集合，绝不自动扩大范围。 */
  budgetProfile?: BudgetProfileId | null
} = {}): FirstBatchPlan {
  const repeats = options.repeats ?? 1
  const pricing = options.pricing ?? DEFAULT_PRICING
  const tasks = options.tasks ?? firstBatchTasks()
  const requestedProfile = options.budgetProfile ?? null
  const a1ProfileRequested = requestedProfile === A1_64K_BUDGET_PROFILE_ID
  const a1ProfileApplies =
    a1ProfileRequested && repeats === 1 && tasks.length === 1 && tasks[0]!.id === A1_64K_BUDGET_PROFILE.taskId
  const r23ProfileRequested = isFirstBatchBudgetProfileId(requestedProfile) ? requestedProfile : null
  const r23SelectionValid =
    r23ProfileRequested !== null &&
    repeats === 1 &&
    validateFirstBatchProfileTaskSelection(r23ProfileRequested, tasks.map((item) => item.id)).ok
  const r23ProfileApplies = r23ProfileRequested !== null && r23SelectionValid
  const activeProfile: BudgetProfileId | null = a1ProfileApplies
    ? A1_64K_BUDGET_PROFILE_ID
    : r23ProfileApplies
      ? r23ProfileRequested
      : null
  const r23Profile = r23ProfileApplies ? getFirstBatchBudgetProfile(r23ProfileRequested) : null
  const applyCandidate = a1ProfileApplies || options.applyA1OfflineCandidate !== false
  const taskSource: TaskSelectionSource =
    options.taskSource ?? (options.tasks ? 'explicit-tasks' : 'first-batch')
  let strictTotal =
    options.strictTotalCostCapCny ??
    Math.min(HARD_MAX_REAL_BUDGET_CNY, DEFAULT_MAX_TOTAL_BUDGET_CNY * repeats)
  if (a1ProfileApplies) {
    strictTotal = Math.min(strictTotal, A1_64K_BUDGET_PROFILE.maxTotalCostCny)
  } else if (r23Profile) {
    strictTotal = Math.min(strictTotal, r23Profile.totalCostCapCny)
  } else if (applyCandidate && tasks.length === 1 && tasks[0]!.id === A1_OFFLINE_CANDIDATE_BUDGET.taskId) {
    // 候选总费用上限按运行次数（repeats）计；单次运行严格为 ¥1。
    strictTotal = Math.min(strictTotal, A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny * repeats)
  }
  const perTaskCap = options.maxCostPerTaskCny ?? DEFAULT_MAX_TASK_BUDGET_CNY
  const plannedTasks: TaskBudgetPlan[] = tasks.map((task) => {
    const spec = r23Profile ? CALIBRATED_TASK_BUDGET_BY_ID[task.id] : undefined
    if (r23Profile && spec) {
      return calibratedTaskPlan(task, spec, pricing, options.maxCostPerTaskCny)
    }
    const estimate = estimateForTask(task, pricing, { applyA1OfflineCandidate: applyCandidate })
    const isA1Candidate =
      applyCandidate && task.id === A1_OFFLINE_CANDIDATE_BUDGET.taskId
    const taskCostCap = isA1Candidate
      ? Math.min(perTaskCap, A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny)
      : perTaskCap
    const strictCostCapCny = Math.min(taskCostCap, Math.max(estimate.worstCaseCostCny, 0.05))
    return {
      taskId: task.id,
      category: task.category,
      title: task.title,
      ...estimate,
      strictCostCapCny: Math.round(strictCostCapCny * 10_000) / 10_000,
    }
  })
  // repeats 只在这里乘一次：所有总量（请求/Token/费用/耗时/最大请求）都基于同一累加结果。
  const sum = (pick: (item: TaskBudgetPlan) => number): number =>
    plannedTasks.reduce((total, item) => total + pick(item), 0)
  const withRepeats = (pick: (item: TaskBudgetPlan) => number): number => sum(pick) * repeats
  const calibratedMaxRequests = plannedTasks.every((item) => typeof item.maxRequests === 'number')
    ? plannedTasks.reduce((total, item) => total + (item.maxRequests ?? 0), 0)
    : null
  const maxTotalRequests = a1ProfileApplies
    ? A1_64K_BUDGET_PROFILE.maxRequests
    : r23Profile && calibratedMaxRequests !== null
      ? calibratedMaxRequests
      : Math.ceil(withRepeats((item) => item.estimatedRequests) * 1.2)
  const omittedTaskIds = r23Profile?.omittedTaskIds ?? []
  return {
    generatedAt: new Date().toISOString(),
    mode: 'dry-run',
    repeats,
    taskIds: plannedTasks.map((item) => item.taskId),
    taskSource,
    plannedRuns: plannedTasks.length * repeats,
    tasks: plannedTasks,
    totalEstimatedRequests: withRepeats((item) => item.estimatedRequests),
    totalEstimatedInputTokens: withRepeats((item) => item.estimatedInputTokens),
    totalEstimatedOutputTokens: withRepeats((item) => item.estimatedOutputTokens),
    totalEstimatedCostCny: Math.round(withRepeats((item) => item.estimatedCostCny) * 10_000) / 10_000,
    totalWorstCaseCostCny: Math.round(withRepeats((item) => item.worstCaseCostCny) * 10_000) / 10_000,
    totalMaxInputTokens: withRepeats((item) => item.maxInputTokens),
    totalMaxOutputTokens: withRepeats((item) => item.maxOutputTokens),
    strictTotalCostCapCny: strictTotal,
    maxTotalRequests,
    maxTotalDurationMs: withRepeats((item) => item.maxDurationMs),
    budgetProfile: activeProfile,
    ...(r23Profile
      ? {
          budgetPlanName: r23Profile.name,
          budgetPlanDescription: r23Profile.description,
          budgetPlanNotes: r23Profile.notes,
          profileCoverage: {
            coveredTaskIds: r23Profile.taskIds,
            omittedTaskIds: r23Profile.omittedTaskIds ?? [],
            omittedReason: r23Profile.omittedReason ?? null,
          },
        }
      : {}),
    pricing,
    stopConditions: [
      '全局预算（已结算 usage + 在途预占）达到总费用/总输入输出 Token/总时长/最大请求数上限立即停止后续任务与请求',
      '单任务预算（已结算 usage + 在途预占）超过该任务独立费用/Token/时长/最大请求数上限仅停止该任务后续请求（全局仍有额度时其他任务继续）',
      '每次模型请求发送前必须原子预占；预算不足/无法可靠估算/缺少价格时直接拒绝，不转发上游（上游实收请求数为 0）',
      '请求完成、流式响应中断、异常或取消时按 Provider usage 或预占上界结算；重复结算幂等，取消且未发送释放预占',
      '严格费用上限模式下 Provider 未返回 usage、出现未知计费项或费用未知时立即停止后续调用',
      '实际请求模型与预检模型不一致时由预算闸门直接拒绝转发（MODEL_MISMATCH）',
      '用户中止（user stop）立即停止且不再发起新请求',
      '本机端口监听失败或出现模型凭据/预检错误时快速失败退出，不启动/不误判完成',
    ],
    note: '默认 dry-run，仅展示计划；未获明确授权与预算确认不会发起任何真实模型调用。',
  }
}

export interface Round22CliOptions {
  mode: EvalMode
  tasks: string[]
  repeats: number
  output: string
  authorized: boolean
  confirmBudgetCny: number
  maxRequests?: number
  maxConcurrency: number
  strictCostCap: boolean
  pricing: typeof DEFAULT_PRICING
  /** 是否通过命令行覆盖了输入/输出单价（用于价格依据记录）。 */
  priceOverrides: { input: boolean; output: boolean }
  /** 用户显式确认保守单价（官方价格无法核实时的费用上界确认）。 */
  confirmPricing: boolean
  channelId?: string
  includeFirstBatch: boolean
  runRehearsal: boolean
  mockScenario: string
  model?: string
  /** 显式选择的预算方案（a1-64k 或 Round 23.5 首批方案；未指定为 undefined）。 */
  budgetProfile?: BudgetProfileId
  /** 命令行是否显式传了 --dry-run（任何情况下都禁止真实模型调用）。 */
  dryRunRequested: boolean
  errors: string[]
  /** 仅与 --tasks 解析相关的错误（供任务范围预检判定）。 */
  taskErrors: string[]
  /** 命令行是否显式出现过 `--tasks`。 */
  tasksRequested: boolean
}

const VALUE_FLAGS = new Set([
  '--mode',
  '--tasks',
  '--repeats',
  '--repeat',
  '--confirm-budget',
  '--max-requests',
  '--max-concurrency',
  '--channel-id',
  '--model',
  '--price-input',
  '--price-output',
  '--output',
  '--mock-scenario',
  '--budget-profile',
])
const BOOLEAN_FLAGS = new Set([
  '--first-batch',
  '--authorized',
  '--strict-cost-cap',
  '--confirm-pricing',
  '--rehearsal',
  '--self-test',
  '--dry-run',
])

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  const value = argv[index + 1]
  return value !== undefined && !value.startsWith('--') ? value : undefined
}

export function parseRound22Options(
  rawArgv: readonly string[],
  env: Record<string, string | undefined>,
): Round22CliOptions {
  const errors: string[] = []
  // 严格参数扫描：未知参数、缺值参数与裸位置参数一律拒绝，绝不静默忽略导致付费执行。
  const argv: string[] = []
  for (let index = 0; index < rawArgv.length; index += 1) {
    const token = rawArgv[index]!
    if (token.startsWith('--') && token.includes('=')) {
      const split = token.indexOf('=')
      const name = token.slice(0, split)
      const inlineValue = token.slice(split + 1)
      if (VALUE_FLAGS.has(name)) {
        if (inlineValue.length === 0) errors.push(`${name} 缺少参数值`)
        argv.push(name, inlineValue)
      } else if (BOOLEAN_FLAGS.has(name)) {
        errors.push(`参数 ${name} 不接受取值`)
      } else {
        errors.push(`未知参数：${name}`)
      }
      continue
    }
    if (token.startsWith('--')) {
      if (BOOLEAN_FLAGS.has(token)) {
        argv.push(token)
        continue
      }
      if (!VALUE_FLAGS.has(token)) {
        errors.push(`未知参数：${token}`)
        continue
      }
      const value = rawArgv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        errors.push(`${token} 缺少参数值`)
        argv.push(token)
      } else {
        argv.push(token, value)
        index += 1
      }
      continue
    }
    errors.push(`无法识别的参数：${token}`)
  }
  const dryRunRequested = argv.includes('--dry-run')
  const modeRaw = readFlag(argv, '--mode') ?? 'dry-run'
  const modeSupported = ['offline', 'mock-provider', 'real-provider', 'dry-run', 'preflight', 'offline-launch-check'].includes(modeRaw)
  if (!modeSupported) {
    errors.push(`--mode 只支持 offline|mock-provider|real-provider|dry-run|preflight|offline-launch-check，收到：${modeRaw}`)
  }
  let mode = modeRaw as EvalMode
  if (dryRunRequested && modeRaw !== 'dry-run' && modeRaw !== 'preflight') {
    errors.push(
      `--dry-run 与 --mode ${modeRaw} 冲突：dry-run 绝不发起真实模型调用；已强制按 dry-run 处理并拒绝执行，请去掉冲突模式或 --dry-run`,
    )
    mode = 'dry-run'
  }
  const tasksFlagPresent = argv.includes('--tasks')
  const tasksRaw = readFlag(argv, '--tasks')
  const taskErrors: string[] = []
  let tasks: string[] = []
  if (tasksFlagPresent) {
    if (tasksRaw === undefined || tasksRaw.trim().length === 0) {
      taskErrors.push('--tasks 不能为空：需要至少一个任务 ID（例如 A1 或 A1,B1）')
    } else {
      const parsed = parseTaskIds(tasksRaw)
      tasks = parsed.errors.length > 0 ? [] : parsed.ids
      taskErrors.push(...parsed.errors)
    }
  }
  const firstBatchFlag = argv.includes('--first-batch')
  if (firstBatchFlag && tasksFlagPresent) {
    taskErrors.push('--tasks 与 --first-batch 冲突：只能选择一种任务范围，请去掉其中一个参数')
  }
  if (taskErrors.length > 0) tasks = []
  errors.push(...taskErrors)
  const repeatsRaw = readFlag(argv, '--repeats') ?? readFlag(argv, '--repeat') ?? '1'
  const repeats = Number(repeatsRaw)
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 5) {
    errors.push(`--repeats 需要 1..5 的整数，收到：${repeatsRaw}`)
  }
  const confirmRaw = readFlag(argv, '--confirm-budget')
  const confirmBudgetCny = confirmRaw === undefined ? 0 : Number(confirmRaw)
  if (confirmRaw !== undefined && (!Number.isFinite(confirmBudgetCny) || confirmBudgetCny <= 0)) {
    errors.push(`--confirm-budget 需要正数金额，收到：${confirmRaw}`)
  }
  if (confirmBudgetCny > HARD_MAX_REAL_BUDGET_CNY) {
    errors.push(`--confirm-budget 超过本轮硬上限 ${HARD_MAX_REAL_BUDGET_CNY} 元，拒绝执行`)
  }
  const maxRequestsRaw = readFlag(argv, '--max-requests')
  const maxRequests = maxRequestsRaw === undefined ? undefined : Number(maxRequestsRaw)
  if (maxRequestsRaw !== undefined && (!Number.isInteger(maxRequests) || (maxRequests ?? 0) < 1)) {
    errors.push(`--max-requests 需要正整数，收到：${maxRequestsRaw}`)
  }
  const concurrencyRaw = readFlag(argv, '--max-concurrency') ?? '1'
  const maxConcurrency = Number(concurrencyRaw)
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 4) {
    errors.push(`--max-concurrency 需要 1..4 的整数，收到：${concurrencyRaw}`)
  }
  const budgetProfileFlagPresent = argv.includes('--budget-profile')
  const budgetProfileRaw = readFlag(argv, '--budget-profile')
  let budgetProfile: BudgetProfileId | undefined
  if (budgetProfileFlagPresent && (budgetProfileRaw === undefined || budgetProfileRaw.trim().length === 0)) {
    errors.push(`--budget-profile 需要预算方案名（当前支持：${SUPPORTED_BUDGET_PROFILES.join('、')}）`)
  } else if (budgetProfileRaw !== undefined && budgetProfileRaw.trim().length > 0) {
    const normalized = budgetProfileRaw.trim()
    if (!(SUPPORTED_BUDGET_PROFILES as readonly string[]).includes(normalized)) {
      errors.push(`未知预算方案：${normalized}（当前支持：${SUPPORTED_BUDGET_PROFILES.join('、')}）`)
    } else if (normalized === A1_64K_BUDGET_PROFILE_ID) {
      budgetProfile = normalized as A1BudgetProfileId
      if (!(tasksFlagPresent && !firstBatchFlag && tasks.length === 1 && tasks[0] === A1_64K_BUDGET_PROFILE.taskId)) {
        errors.push(
          `预算方案 ${normalized} 仅适用于明确选择的 A1 单任务（需传 --tasks A1，且不能与 --first-batch 或其他任务同时使用；不会自动扩大范围）`,
        )
      }
      if (repeats !== 1) {
        errors.push(`预算方案 ${normalized} 仅支持 --repeats 1，收到：${repeatsRaw}`)
      }
      if (maxConcurrency !== 1) {
        errors.push(`预算方案 ${normalized} 要求 --max-concurrency 1，收到：${concurrencyRaw}`)
      }
      if (maxRequests !== undefined && maxRequests > A1_64K_BUDGET_PROFILE.maxRequests) {
        errors.push(
          `预算方案 ${normalized} 最大请求数为 ${A1_64K_BUDGET_PROFILE.maxRequests}，--max-requests=${maxRequests} 超过该方案上限`,
        )
      }
      if (mode !== 'dry-run' && mode !== 'preflight' && mode !== 'real-provider') {
        errors.push(`预算方案 ${normalized} 仅支持 dry-run 或 real-provider 模式，收到：${mode}`)
      }
    } else if (isFirstBatchBudgetProfileId(normalized)) {
      const profile = getFirstBatchBudgetProfile(normalized)
      budgetProfile = normalized
      const explicitTaskIds = tasks
      if (firstBatchFlag) {
        if (profile.selection !== 'exact') {
          errors.push(
            `预算方案 ${normalized} 需要显式 --tasks（可覆盖：${profile.taskIds.join(',')}），不能与 --first-batch 同时使用`,
          )
        } else {
          const check = validateFirstBatchProfileTaskSelection(profile.id, profile.taskIds)
          if (!check.ok) errors.push(...check.issues)
        }
      } else if (tasksFlagPresent) {
        if (explicitTaskIds.length > 0) {
          const check = validateFirstBatchProfileTaskSelection(profile.id, explicitTaskIds)
          if (!check.ok) errors.push(...check.issues)
        }
      } else if (profile.id === 'r23-standard') {
        errors.push('预算方案 r23-standard 需要显式传 --first-batch 或 --tasks 选择首批 10 项')
      } else {
        errors.push(
          `预算方案 ${normalized}（${profile.name}）需要显式 --tasks 指定任务（可覆盖：${profile.taskIds.join(',')}）`,
        )
      }
      if (repeats !== 1) {
        errors.push(`预算方案 ${normalized} 仅支持 --repeats 1，收到：${repeatsRaw}`)
      }
      if (maxConcurrency !== 1) {
        errors.push(`预算方案 ${normalized} 要求 --max-concurrency 1，收到：${concurrencyRaw}`)
      }
      const profileMaxRequests = profile.taskIds.reduce(
        (total, id) => total + (CALIBRATED_TASK_BUDGET_BY_ID[id]?.maxRequests ?? 0),
        0,
      )
      if (maxRequests !== undefined && maxRequests > profileMaxRequests) {
        errors.push(
          `预算方案 ${normalized} 最大请求数为 ${profileMaxRequests}，--max-requests=${maxRequests} 超过该方案上限`,
        )
      }
      if (mode !== 'dry-run' && mode !== 'preflight' && mode !== 'real-provider') {
        errors.push(`预算方案 ${normalized} 仅支持 dry-run 或 real-provider 模式，收到：${mode}`)
      }
    }
  }
  const channelIdFlagPresent = argv.includes('--channel-id')
  const channelIdRaw = readFlag(argv, '--channel-id')
  if (channelIdFlagPresent && (!channelIdRaw || channelIdRaw.trim().length === 0)) {
    errors.push('--channel-id 需要渠道 ID（与 channels.json 中的 id 精确匹配）')
  }
  const modelFlagPresent = argv.includes('--model')
  const modelRaw = readFlag(argv, '--model')
  if (modelFlagPresent && (!modelRaw || modelRaw.trim().length === 0)) {
    errors.push('--model 需要模型 ID（必须属于选中渠道的 models 列表）')
  }
  const priceInput = readFlag(argv, '--price-input')
  const priceOutput = readFlag(argv, '--price-output')
  const pricing = {
    ...DEFAULT_PRICING,
    ...(priceInput !== undefined ? { inputPerMillionCny: Number(priceInput) } : {}),
    ...(priceOutput !== undefined ? { outputPerMillionCny: Number(priceOutput) } : {}),
  }
  if (priceInput !== undefined && (!Number.isFinite(pricing.inputPerMillionCny) || pricing.inputPerMillionCny < 0)) {
    errors.push(`--price-input 需要非负数，收到：${priceInput}`)
  }
  if (priceOutput !== undefined && (!Number.isFinite(pricing.outputPerMillionCny) || pricing.outputPerMillionCny < 0)) {
    errors.push(`--price-output 需要非负数，收到：${priceOutput}`)
  }
  const authorized =
    mode === 'real-provider' &&
    env.NIOMA_EVAL_REAL_AUTHORIZED === '1' &&
    argv.includes('--authorized') &&
    confirmBudgetCny > 0
  if (mode === 'real-provider') {
    if (env.NIOMA_EVAL_REAL_AUTHORIZED !== '1') {
      errors.push('真实模型调用需要明确授权：设置 NIOMA_EVAL_REAL_AUTHORIZED=1 并传 --authorized')
    }
    if (!argv.includes('--authorized')) {
      errors.push('真实模型调用需要显式传 --authorized')
    }
    if (confirmBudgetCny <= 0) {
      errors.push('真实模型调用需要 --confirm-budget <严格费用上限>')
    }
  }
  return {
    mode,
    tasks,
    repeats,
    output: readFlag(argv, '--output') ?? '../Nioma-doc/research/agent-eval/round22/raw',
    authorized,
    confirmBudgetCny,
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    maxConcurrency,
    strictCostCap: argv.includes('--strict-cost-cap') || mode === 'real-provider' || mode === 'offline-launch-check',
    pricing,
    priceOverrides: { input: priceInput !== undefined, output: priceOutput !== undefined },
    confirmPricing: argv.includes('--confirm-pricing'),
    ...(channelIdRaw && channelIdRaw.trim() ? { channelId: channelIdRaw.trim() } : {}),
    includeFirstBatch: firstBatchFlag && tasks.length === 0 && !tasksFlagPresent,
    runRehearsal: argv.includes('--rehearsal'),
    mockScenario: readFlag(argv, '--mock-scenario') ?? 'basic',
    ...(modelRaw && modelRaw.trim() ? { model: modelRaw.trim() } : {}),
    ...(budgetProfile ? { budgetProfile } : {}),
    dryRunRequested,
    errors,
    taskErrors,
    tasksRequested: tasksFlagPresent,
  }
}

export interface ReportTargetExtras {
  target: {
    channelId: string
    channelLabel: string
    provider: string
    modelId: string
    selectionReason?: string
    endpointSource?: string
    endpointBaseUrl?: string | null
  } | null
  taskSelection: { taskIds: string[]; source: string; repeats: number; plannedTasks: number }
  pricingProvenance: PricingProvenance | null
  budgetProfile: {
    id: string
    taskId: string
    maxInputTokens: number
    maxOutputTokens: number
    maxTotalTokens: number
    maxRequests: number
    maxDurationMs: number
    maxConcurrency: number
    maxRetries: number
    allowModelFallback: boolean
    maxTotalCostCny: number
    maxCostPerTaskCny: number
    worstCaseCostCny: number
    /** Round 23.5 方案元信息（a1-64k 缺省）。 */
    planId?: string
    planName?: string
    taskIds?: string[]
    taskCount?: number
    omittedTaskIds?: string[]
    omittedReason?: string | null
  } | null
}

/** 从预检结果生成报告用的目标/任务选择/计费依据，保证报告与预检/执行使用同一结果。 */
export function buildReportTargetExtras(preflight: PreflightReport): ReportTargetExtras {
  const target = preflight.target
  const endpoint = target ? resolveEvalEndpointBaseUrl(target) : null
  const profileTask =
    preflight.plan.budgetProfile === A1_64K_BUDGET_PROFILE_ID
      ? preflight.plan.tasks.find((item) => item.taskId === A1_64K_BUDGET_PROFILE.taskId) ?? null
      : null
  const r23Profile =
    preflight.plan.budgetProfile && isFirstBatchBudgetProfileId(preflight.plan.budgetProfile)
      ? getFirstBatchBudgetProfile(preflight.plan.budgetProfile)
      : null
  const reportBudgetProfile = profileTask
    ? {
        id: A1_64K_BUDGET_PROFILE_ID,
        taskId: profileTask.taskId,
        maxInputTokens: profileTask.maxInputTokens,
        maxOutputTokens: profileTask.maxOutputTokens,
        maxTotalTokens: profileTask.maxInputTokens + profileTask.maxOutputTokens,
        maxRequests: preflight.plan.maxTotalRequests,
        maxDurationMs: profileTask.maxDurationMs,
        maxConcurrency: A1_64K_BUDGET_PROFILE.maxConcurrency,
        maxRetries: A1_64K_BUDGET_PROFILE.maxRetries,
        allowModelFallback: A1_64K_BUDGET_PROFILE.allowModelFallback,
        maxTotalCostCny: preflight.plan.strictTotalCostCapCny,
        maxCostPerTaskCny: profileTask.strictCostCapCny,
        worstCaseCostCny: profileTask.worstCaseCostCny,
      }
    : r23Profile
      ? {
          id: r23Profile.id,
          taskId: r23Profile.id,
          maxInputTokens: preflight.plan.totalMaxInputTokens,
          maxOutputTokens: preflight.plan.totalMaxOutputTokens,
          maxTotalTokens: preflight.plan.totalMaxInputTokens + preflight.plan.totalMaxOutputTokens,
          maxRequests: preflight.plan.maxTotalRequests,
          maxDurationMs: preflight.plan.maxTotalDurationMs,
          maxConcurrency: r23Profile.concurrency,
          maxRetries: r23Profile.retries,
          allowModelFallback: r23Profile.allowModelFallback,
          maxTotalCostCny: preflight.plan.strictTotalCostCapCny,
          maxCostPerTaskCny: Math.max(...preflight.plan.tasks.map((item) => item.strictCostCapCny)),
          worstCaseCostCny: preflight.plan.totalWorstCaseCostCny,
          planId: r23Profile.id,
          planName: r23Profile.name,
          taskIds: [...preflight.plan.taskIds],
          taskCount: preflight.plan.taskIds.length,
          omittedTaskIds: [...(r23Profile.omittedTaskIds ?? [])],
          omittedReason: r23Profile.omittedReason ?? null,
        }
      : null
  return {
    target: target
      ? {
          channelId: target.channelId,
          channelLabel: target.channelLabel,
          provider: target.provider,
          modelId: target.modelId,
          selectionReason: target.selectionReason,
          ...(endpoint ? { endpointSource: endpoint.source, endpointBaseUrl: endpoint.endpointBaseUrl } : {}),
        }
      : null,
    taskSelection: {
      taskIds: preflight.plan.taskIds,
      source: preflight.plan.taskSource,
      repeats: preflight.plan.repeats,
      plannedTasks: preflight.plan.plannedRuns,
    },
    pricingProvenance: preflight.pricingProvenance,
    budgetProfile: reportBudgetProfile,
  }
}

/**
 * 真实模式预算配置：所有总限额直接取自已含 repeats 的 `plan` 总量，
 * 不再重复乘 repeats；单任务独立限额仍按任务 id 下发。
 */
export function buildRealBudgetLimits(
  plan: FirstBatchPlan,
  options: Pick<Round22CliOptions, 'maxConcurrency' | 'maxRequests' | 'confirmBudgetCny'>,
): BudgetLimits {
  const profile = plan.budgetProfile === A1_64K_BUDGET_PROFILE_ID ? A1_64K_BUDGET_PROFILE : null
  const r23Profile =
    plan.budgetProfile && isFirstBatchBudgetProfileId(plan.budgetProfile)
      ? getFirstBatchBudgetProfile(plan.budgetProfile)
      : null
  const maxTokensPerTaskByTask: Record<string, TokenLimits> = {}
  const maxCostPerTaskCnyByTask: Record<string, number> = {}
  const maxTaskDurationMsByTask: Record<string, number> = {}
  const maxRequestsByTask: Record<string, number> = {}
  for (const item of plan.tasks) {
    maxTokensPerTaskByTask[item.taskId] = {
      input: item.maxInputTokens,
      output: item.maxOutputTokens,
      total: item.maxInputTokens + item.maxOutputTokens,
    }
    maxCostPerTaskCnyByTask[item.taskId] = item.strictCostCapCny
    maxTaskDurationMsByTask[item.taskId] = item.maxDurationMs
    if (typeof item.maxRequests === 'number' && item.maxRequests > 0) {
      maxRequestsByTask[item.taskId] = item.maxRequests
    }
  }
  const hasPerTaskRequestLimits = Object.keys(maxRequestsByTask).length > 0
  return {
    maxTasks: plan.plannedRuns,
    maxRequests: r23Profile
      ? Math.min(options.maxRequests ?? plan.maxTotalRequests, plan.maxTotalRequests)
      : profile
        ? Math.min(options.maxRequests ?? profile.maxRequests, profile.maxRequests)
        : options.maxRequests ?? plan.maxTotalRequests,
    ...(hasPerTaskRequestLimits ? { maxRequestsByTask } : {}),
    maxTokensPerTask: { input: 120_000, output: 20_000, total: 140_000 },
    maxTokensPerTaskByTask,
    maxTotalInputTokens: plan.totalMaxInputTokens,
    maxTotalOutputTokens: plan.totalMaxOutputTokens,
    maxDurationMs: plan.maxTotalDurationMs,
    maxTaskDurationMs: 240_000,
    maxTaskDurationMsByTask,
    maxCostPerTaskCny: r23Profile
      ? Math.max(...plan.tasks.map((item) => item.strictCostCapCny))
      : DEFAULT_MAX_TASK_BUDGET_CNY,
    maxCostPerTaskCnyByTask,
    maxTotalCostCny: Math.min(options.confirmBudgetCny, plan.strictTotalCostCapCny),
    maxRetries: r23Profile ? r23Profile.retries : profile ? profile.maxRetries : 0,
    maxConcurrency: r23Profile ? r23Profile.concurrency : profile ? profile.maxConcurrency : options.maxConcurrency,
    maxOutputTokensPerRequest: 4096,
    strictCostCap: true,
    pricing: plan.pricing,
  }
}

export interface PreflightReport {
  ok: boolean
  mode: EvalMode
  dryRun: boolean
  realCallEnabled: boolean
  /** 显式预算方案（未指定为 null）。 */
  budgetProfile: BudgetProfileId | null
  checks: Array<{ id: string; passed: boolean; detail: string }>
  channel: ChannelInspection
  /** 统一的渠道 + 模型目标（解析失败为 null）。 */
  target: EvalTarget | null
  /** 计费依据与费用上界（官方核实 / 用户确认 / UNKNOWN）。 */
  pricingProvenance: PricingProvenance
  /** 隔离评测运行时零重试策略：真实 Pi SettingsManager 加载值（非仅文件内容检查）。 */
  runtimeRetryPolicy: {
    ok: boolean
    issues: string[]
    loaded: LoadedRetryPolicy
    sdkDefault: { enabled: boolean; maxRetries: number; providerMaxRetries?: number }
    detail: string
  }
  toolPermissions: {
    isolatedTempProject: true
    workspaceGrantRoot: '临时项目目录（所有任务独立）'
    autoApproveInIsolatedSession: true
    touchesRealUserProjects: false
    readsRealUserSessions: false
    readsApiKeyValues: false
  }
  dataScope: string[]
  plan: FirstBatchPlan
  errors: string[]
}

export function buildPreflight(
  options: Round22CliOptions,
  deps: { homes?: string[] } = {},
): PreflightReport {
  const channel = inspectChannelMetadata({
    ...(deps.homes ? { homes: deps.homes } : {}),
    ...(options.channelId ? { channelId: options.channelId } : {}),
    ...(options.model ? { model: options.model } : {}),
  })
  const selection = selectRound22Tasks({
    mode: options.mode,
    tasks: options.tasks,
    firstBatchRequested: options.includeFirstBatch,
    runRehearsal: options.runRehearsal,
    tasksRequested: options.tasksRequested,
  })
  const requestedProfile = options.budgetProfile ?? null
  const a1ProfileRequested = requestedProfile === A1_64K_BUDGET_PROFILE_ID
  const a1ProfileApplicable =
    a1ProfileRequested &&
    options.repeats === 1 &&
    selection.source === 'explicit-tasks' &&
    selection.tasks.length === 1 &&
    selection.tasks[0]!.id === A1_64K_BUDGET_PROFILE.taskId
  const r23ProfileRequested =
    requestedProfile && isFirstBatchBudgetProfileId(requestedProfile) ? requestedProfile : null
  const r23ProfileApplicable =
    r23ProfileRequested !== null &&
    options.repeats === 1 &&
    validateFirstBatchProfileTaskSelection(r23ProfileRequested, selection.taskIds).ok
  const profileApplicable = a1ProfileApplicable || r23ProfileApplicable
  const plan = buildFirstBatchPlan({
    repeats: options.repeats,
    pricing: options.pricing,
    tasks: selection.tasks,
    taskSource: selection.source,
    applyA1OfflineCandidate: a1ProfileApplicable
      ? true
      : requestedProfile
        ? false
        : options.mode !== 'real-provider',
    budgetProfile: profileApplicable ? requestedProfile : null,
    ...(options.confirmBudgetCny > 0
      ? { strictTotalCostCapCny: Math.min(options.confirmBudgetCny, HARD_MAX_REAL_BUDGET_CNY) }
      : {}),
  })
  const target = channel.target
  const pricingProvenance = resolvePricingProvenance({
    target: target
      ? { channelId: target.channelId, provider: target.provider, modelId: target.modelId }
      : null,
    table: options.pricing,
    confirmPricing: options.confirmPricing,
    priceOverrides: options.priceOverrides,
  })
  const endpoint = target ? resolveEvalEndpointBaseUrl(target) : null
  const targetErrors = [...channel.errors, ...channel.targetErrors]
  const taskErrors = [...options.taskErrors, ...selection.errors]
  const planStructurePassed =
    taskErrors.length === 0 &&
    (selection.source === 'first-batch'
      ? plan.tasks.length === 10 && selection.taskIds.length === 10
      : plan.tasks.length > 0)
  const budgetGap = Math.round((plan.totalWorstCaseCostCny - plan.strictTotalCostCapCny) * 10_000) / 10_000
  const budgetCapPassed = plan.tasks.length > 0 && plan.totalWorstCaseCostCny <= plan.strictTotalCostCapCny
  const pricingConfigured =
    Number.isFinite(plan.pricing.inputPerMillionCny) &&
    plan.pricing.inputPerMillionCny >= 0 &&
    Number.isFinite(plan.pricing.outputPerMillionCny) &&
    plan.pricing.outputPerMillionCny >= 0 &&
    Number.isFinite(plan.pricing.cacheReadPerMillionCny) &&
    Number.isFinite(plan.pricing.cacheWritePerMillionCny) &&
    Number.isFinite(plan.pricing.reasoningPerMillionCny)
  const pricingProvenanceOk = pricingProvenancePassed(pricingProvenance)
  // 官方价目已核实但配置价格低于上界：任何模式都直接失败（不得降低费用上界）；
  // 官方价格未核实（UNKNOWN）：真实模式阻塞执行，dry-run/offline 仅提示警告。
  const pricingBlocking = pricingProvenance.officialStatus === 'VERIFIED' || options.mode === 'real-provider'
  const pricingPassed = pricingConfigured && (pricingProvenanceOk || !pricingBlocking)
  const requestCapPassed =
    options.maxRequests === undefined || plan.tasks.length === 0 || options.maxRequests >= plan.totalEstimatedRequests
  const runtimeRetryEvidence = buildRuntimeRetryPreflightEvidence()
  const effectiveBudgetLimits = buildRealBudgetLimits(plan, options)
  const budgetRetryLimit = effectiveBudgetLimits.maxRetries
  const runtimeRetryPassed = runtimeRetryEvidence.ok && budgetRetryLimit === 0
  const profileCheck = (() => {
    if (!options.budgetProfile) {
      return { passed: true, detail: '未指定预算方案（使用默认任务预算；--budget-profile 未启用）' }
    }
    if (options.budgetProfile !== A1_64K_BUDGET_PROFILE_ID) {
      if (!isFirstBatchBudgetProfileId(options.budgetProfile)) {
        return { passed: false, detail: `未知预算方案 ${options.budgetProfile}` }
      }
      const profile = getFirstBatchBudgetProfile(options.budgetProfile)
      const issues: string[] = []
      issues.push(...validateFirstBatchProfileTaskSelection(profile.id, plan.taskIds).issues)
      if (plan.budgetProfile !== profile.id) issues.push(`计划未挂载预算方案 ${profile.id}`)
      if (plan.repeats !== 1) issues.push(`repeats=${plan.repeats}（必须为 1）`)
      if (!(plan.strictTotalCostCapCny > 0 && plan.strictTotalCostCapCny <= profile.totalCostCapCny)) {
        issues.push(`总费用上限=${plan.strictTotalCostCapCny} 不在 (0, ${profile.totalCostCapCny}] 内`)
      }
      let expectedMaxRequests = 0
      let expectedMaxDurationMs = 0
      for (const task of plan.tasks) {
        const spec = CALIBRATED_TASK_BUDGET_BY_ID[task.taskId]
        if (!spec) {
          issues.push(`任务 ${task.taskId} 缺少 Round 23.5 校准配置`)
          continue
        }
        const expected = computeCalibratedTaskBudget(spec, plan.pricing)
        expectedMaxRequests += expected.maxRequests
        expectedMaxDurationMs += expected.maxDurationMs
        if (task.maxInputTokens !== expected.maxInputTokens) issues.push(`${task.taskId} maxInputTokens=${task.maxInputTokens} ≠ ${expected.maxInputTokens}`)
        if (task.maxOutputTokens !== expected.maxOutputTokens) issues.push(`${task.taskId} maxOutputTokens=${task.maxOutputTokens} ≠ ${expected.maxOutputTokens}`)
        if (task.maxDurationMs !== expected.maxDurationMs) issues.push(`${task.taskId} maxDurationMs=${task.maxDurationMs} ≠ ${expected.maxDurationMs}`)
        if (task.maxRequests !== expected.maxRequests) issues.push(`${task.taskId} maxRequests=${task.maxRequests} ≠ ${expected.maxRequests}`)
        if (Math.abs(task.strictCostCapCny - expected.strictCostCapCny) > 1e-9) {
          issues.push(`${task.taskId} 严格费用上限=${task.strictCostCapCny} ≠ ${expected.strictCostCapCny}`)
        }
        const tokens = effectiveBudgetLimits.maxTokensPerTaskByTask?.[task.taskId]
        if (!tokens || tokens.input !== expected.maxInputTokens || tokens.output !== expected.maxOutputTokens) {
          issues.push(`${task.taskId} 预算控制器 Token 上限与计划不一致`)
        }
        if (effectiveBudgetLimits.maxCostPerTaskCnyByTask?.[task.taskId] !== task.strictCostCapCny) {
          issues.push(`${task.taskId} 预算控制器单任务费用上限与计划不一致`)
        }
        if (effectiveBudgetLimits.maxTaskDurationMsByTask?.[task.taskId] !== task.maxDurationMs) {
          issues.push(`${task.taskId} 预算控制器单任务时长上限与计划不一致`)
        }
        if (effectiveBudgetLimits.maxRequestsByTask?.[task.taskId] !== expected.maxRequests) {
          issues.push(`${task.taskId} 预算控制器单任务请求上限与计划不一致`)
        }
      }
      if (plan.maxTotalRequests !== expectedMaxRequests) {
        issues.push(`maxRequests=${plan.maxTotalRequests} ≠ ${expectedMaxRequests}`)
      }
      if (plan.maxTotalDurationMs !== expectedMaxDurationMs) {
        issues.push(`maxTotalDurationMs=${plan.maxTotalDurationMs} ≠ ${expectedMaxDurationMs}`)
      }
      if (effectiveBudgetLimits.maxConcurrency !== profile.concurrency) {
        issues.push(`并发=${effectiveBudgetLimits.maxConcurrency} ≠ ${profile.concurrency}`)
      }
      if (effectiveBudgetLimits.maxRetries !== profile.retries) {
        issues.push(`重试=${effectiveBudgetLimits.maxRetries} ≠ ${profile.retries}`)
      }
      return {
        passed: issues.length === 0,
        detail:
          issues.length === 0
            ? `预算方案=${profile.id}（${profile.name}）：任务 ${plan.taskIds.length} 项（${plan.taskIds.join(',')}）；严格总费用上限=¥${plan.strictTotalCostCapCny}，最坏合计 ¥${plan.totalWorstCaseCostCny}；总请求上限=${plan.maxTotalRequests}，总使用时长上限=${plan.maxTotalDurationMs}ms；并发=${profile.concurrency}，重试=${profile.retries}，模型回退=禁止${profile.omittedTaskIds?.length ? `；未覆盖任务=${profile.omittedTaskIds.join(',')}` : ''}`
            : `预算方案 ${profile.id} 校验失败：${issues.join('；')}`,
      }
    }
    const profile = A1_64K_BUDGET_PROFILE
    const task = plan.tasks.find((item) => item.taskId === profile.taskId)
    const taskTokens = effectiveBudgetLimits.maxTokensPerTaskByTask?.[profile.taskId]
    const issues: string[] = []
    if (plan.budgetProfile !== profile.id) issues.push(`计划未挂载预算方案 ${profile.id}`)
    if (plan.taskSource !== 'explicit-tasks') issues.push(`任务范围来源=${plan.taskSource}（必须为显式 --tasks A1）`)
    if (plan.tasks.length !== 1 || !task) issues.push('预算方案仅允许 A1 单任务')
    if (plan.repeats !== 1) issues.push(`repeats=${plan.repeats}（必须为 1）`)
    if (task) {
      if (task.maxInputTokens !== profile.maxInputTokens) issues.push(`maxInputTokens=${task.maxInputTokens} ≠ ${profile.maxInputTokens}`)
      if (task.maxOutputTokens !== profile.maxOutputTokens) issues.push(`maxOutputTokens=${task.maxOutputTokens} ≠ ${profile.maxOutputTokens}`)
      if (task.maxInputTokens + task.maxOutputTokens !== profile.maxTotalTokens) issues.push(`maxTotalTokens≠${profile.maxTotalTokens}`)
      if (task.maxDurationMs !== profile.maxDurationMs) issues.push(`maxDurationMs=${task.maxDurationMs} ≠ ${profile.maxDurationMs}`)
      if (!(task.strictCostCapCny > 0 && task.strictCostCapCny <= profile.maxTotalCostCny)) {
        issues.push(`单任务费用上限=${task.strictCostCapCny} 不在 (0, ${profile.maxTotalCostCny}] 内`)
      }
    }
    if (plan.maxTotalRequests !== profile.maxRequests) issues.push(`maxRequests=${plan.maxTotalRequests} ≠ ${profile.maxRequests}`)
    if (plan.maxTotalDurationMs !== profile.maxDurationMs) issues.push(`maxTotalDurationMs=${plan.maxTotalDurationMs} ≠ ${profile.maxDurationMs}`)
    if (!(plan.strictTotalCostCapCny > 0 && plan.strictTotalCostCapCny <= profile.maxTotalCostCny)) {
      issues.push(`总费用上限=${plan.strictTotalCostCapCny} 不在 (0, ${profile.maxTotalCostCny}] 内`)
    }
    if (!taskTokens || taskTokens.input !== profile.maxInputTokens || taskTokens.output !== profile.maxOutputTokens || taskTokens.total !== profile.maxTotalTokens) {
      issues.push(`预算控制器 Token 上限=${JSON.stringify(taskTokens ?? null)} 与方案不一致`)
    }
    if (effectiveBudgetLimits.maxCostPerTaskCnyByTask?.[profile.taskId] !== task?.strictCostCapCny) {
      issues.push('预算控制器单任务费用上限与计划不一致')
    }
    if (effectiveBudgetLimits.maxTaskDurationMsByTask?.[profile.taskId] !== profile.maxDurationMs) {
      issues.push('预算控制器单任务时长上限与计划不一致')
    }
    if (effectiveBudgetLimits.maxConcurrency !== profile.maxConcurrency) issues.push(`并发=${effectiveBudgetLimits.maxConcurrency} ≠ ${profile.maxConcurrency}`)
    if (effectiveBudgetLimits.maxRetries !== profile.maxRetries) issues.push(`重试=${effectiveBudgetLimits.maxRetries} ≠ ${profile.maxRetries}`)

    return {
      passed: issues.length === 0,
      detail:
        issues.length === 0
          ? `预算方案=${profile.id}（A1 单任务）：input=${profile.maxInputTokens} output=${profile.maxOutputTokens} total=${profile.maxTotalTokens} requests=${profile.maxRequests} duration=${profile.maxDurationMs}ms concurrency=${profile.maxConcurrency} retries=${profile.maxRetries} modelFallback=${profile.allowModelFallback ? '允许' : '禁止'} 严格总费用上限=¥${plan.strictTotalCostCapCny} 单任务严格上限=¥${task?.strictCostCapCny}（统一费用上界计算 ¥${task?.worstCaseCostCny}）`
          : `预算方案 ${profile.id} 校验失败：${issues.join('；')}`,
    }
  })()
  const checks: PreflightReport['checks'] = [
    {
      id: 'plan-structure',
      passed: planStructurePassed,
      detail:
        plan.tasks.length === 0 || taskErrors.length > 0
          ? `任务选择无效（${taskErrors.join('；') || '未选中任何任务'}）`
          : `选中任务 ${plan.taskIds.join(',')}（来源 ${plan.taskSource}，共 ${plan.tasks.length} 项 × repeats ${plan.repeats} = ${plan.plannedRuns} 次运行）`,
    },
    {
      id: 'budget-cap',
      passed: budgetCapPassed,
      detail: budgetCapPassed
        ? `最坏情况预算 ¥${plan.totalWorstCaseCostCny} ≤ 严格上限 ¥${plan.strictTotalCostCapCny}（余量 ¥${Math.round((plan.strictTotalCostCapCny - plan.totalWorstCaseCostCny) * 10_000) / 10_000}；任务：${plan.taskIds.join(',')}）`
        : plan.tasks.length === 0
          ? '预算预检失败：没有选中任何有效任务，无法计算预算'
          : `预算不足：选中任务 ${plan.taskIds.join(',')}（${plan.plannedRuns} 次运行）最坏情况需 ¥${plan.totalWorstCaseCostCny}，严格上限（--confirm-budget）仅 ¥${plan.strictTotalCostCapCny}，差额 ¥${budgetGap}。可提高 --confirm-budget 至 ≥ ¥${plan.totalWorstCaseCostCny}（硬上限 ¥${HARD_MAX_REAL_BUDGET_CNY}），或减少任务（--tasks）或 --repeats；不允许提高硬上限或修改价格假设绕过`,
    },
    {
      id: 'request-cap',
      passed: requestCapPassed,
      detail: requestCapPassed
        ? `最大请求上限 ${options.maxRequests ?? plan.maxTotalRequests} ≥ 预计请求数 ${plan.totalEstimatedRequests}`
        : `--max-requests=${options.maxRequests} 小于选中任务预计请求数 ${plan.totalEstimatedRequests}，会在任务完成前被预算中断`,
    },
    {
      id: 'pricing-configured',
      passed: pricingConfigured,
      detail: `input=${plan.pricing.inputPerMillionCny}/M output=${plan.pricing.outputPerMillionCny}/M cacheRead=${plan.pricing.cacheReadPerMillionCny}/M cacheWrite=${plan.pricing.cacheWritePerMillionCny}/M reasoning=${plan.pricing.reasoningPerMillionCny}/M`,
    },
    {
      id: 'pricing-provenance',
      passed: pricingPassed,
      detail: [
        `状态=${pricingProvenance.status}（官方价格=${pricingProvenance.officialStatus}）`,
        ...pricingProvenance.checks.map((item) => `${item.passed ? '✓' : '✗'} ${item.detail}`),
        ...(!pricingProvenanceOk && !pricingBlocking ? ['非 real-provider 模式仅提示；真实执行会被预检拒绝'] : []),
      ].join('；'),
    },
    {
      id: 'channel-metadata',
      passed: Boolean(target) && targetErrors.length === 0,
      detail: target
        ? `channelId=${target.channelId} provider=${target.provider} model=${target.modelId}（来源 ${target.selectionReason}，${target.explicitModel ? '模型显式指定' : '模型取渠道首个'}）`
        : targetErrors.join('；') || channel.note,
    },
    {
      id: 'proxy-route',
      passed: Boolean(endpoint?.endpointBaseUrl) && endpoint?.source !== 'unresolved',
      detail: endpoint?.endpointBaseUrl
        ? `上游端点解析成功（${endpoint.source}）：${endpoint.endpointBaseUrl}；隔离 home 只配置目标渠道并把 baseUrl 指向录制代理`
        : endpoint?.issue ?? '未解析到上游端点，无法保证请求经过录制代理',
    },
    {
      id: 'runtime-retry-policy',
      passed: runtimeRetryPassed,
      detail: runtimeRetryPassed
        ? `${runtimeRetryEvidence.detail}；预算控制器 maxRetries=${String(budgetRetryLimit)}（与实际运行时配置一致）`
        : `${runtimeRetryEvidence.issues.join('；') || '运行时重试策略验证失败'}${
            budgetRetryLimit !== 0 ? `；预算控制器 maxRetries=${String(budgetRetryLimit)} 不为 0` : ''
          }`,
    },
    {
      id: 'default-dry-run',
      passed:
        options.mode === 'dry-run' ||
        options.mode === 'preflight' ||
        options.mode === 'offline' ||
        options.mode === 'mock-provider' ||
        options.mode === 'offline-launch-check' ||
        options.authorized,
      detail: `mode=${options.mode} authorized=${options.authorized}`,
    },
    {
      id: 'budget-profile',
      passed: profileCheck.passed,
      detail: profileCheck.detail,
    },
    {
      id: 'cli-options',
      passed: options.errors.length === 0,
      detail: options.errors.join('；') || 'ok',
    },
  ]
  const checksOk = checks.every((item) => item.passed)
  const realCallEnabled =
    options.mode === 'real-provider' && options.authorized && options.errors.length === 0 && checksOk
  const ok = checksOk && (options.mode !== 'real-provider' || realCallEnabled)
  return {
    ok,
    mode: options.mode,
    dryRun: options.mode === 'dry-run' || options.mode === 'preflight',
    realCallEnabled,
    budgetProfile: plan.budgetProfile,
    checks,
    channel,
    target,
    pricingProvenance,
    runtimeRetryPolicy: runtimeRetryEvidence,
    toolPermissions: {
      isolatedTempProject: true,
      workspaceGrantRoot: '临时项目目录（所有任务独立）',
      autoApproveInIsolatedSession: true,
      touchesRealUserProjects: false,
      readsRealUserSessions: false,
      readsApiKeyValues: false,
    },
    dataScope: [
      '30 项任务目录（首批 10 项为默认范围；可用 --tasks 指定子集）',
      '每次运行使用独立临时项目与独立 home（~/.nioma-dev 只复制渠道配置由夹具隔离）',
      '不读取真实用户会话正文、不读取真实 API Key 明文、不接触用户业务项目',
    ],
    plan,
    errors: [...options.errors, ...selection.errors],
  }
}
