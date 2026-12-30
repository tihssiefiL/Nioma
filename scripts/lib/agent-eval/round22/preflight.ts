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

export function buildFirstBatchPlan(options: {
  repeats?: number
  pricing?: typeof DEFAULT_PRICING
  strictTotalCostCapCny?: number
  maxCostPerTaskCny?: number
  tasks?: TaskDef[]
  taskSource?: TaskSelectionSource
  /** 是否对 A1 应用离线候选预算（默认 true；real-provider 预检显式传 false）。 */
  applyA1OfflineCandidate?: boolean
} = {}): FirstBatchPlan {
  const repeats = options.repeats ?? 1
  const pricing = options.pricing ?? DEFAULT_PRICING
  const tasks = options.tasks ?? firstBatchTasks()
  const applyCandidate = options.applyA1OfflineCandidate !== false
  const taskSource: TaskSelectionSource =
    options.taskSource ?? (options.tasks ? 'explicit-tasks' : 'first-batch')
  let strictTotal =
    options.strictTotalCostCapCny ??
    Math.min(HARD_MAX_REAL_BUDGET_CNY, DEFAULT_MAX_TOTAL_BUDGET_CNY * repeats)
  if (applyCandidate && tasks.length === 1 && tasks[0]!.id === A1_OFFLINE_CANDIDATE_BUDGET.taskId) {
    // 候选总费用上限按运行次数（repeats）计；单次运行严格为 ¥1。
    strictTotal = Math.min(strictTotal, A1_OFFLINE_CANDIDATE_BUDGET.maxTotalCostCny * repeats)
  }
  const perTaskCap = options.maxCostPerTaskCny ?? DEFAULT_MAX_TASK_BUDGET_CNY
  const plannedTasks: TaskBudgetPlan[] = tasks.map((task) => {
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
    maxTotalRequests: Math.ceil(withRepeats((item) => item.estimatedRequests) * 1.2),
    maxTotalDurationMs: withRepeats((item) => item.maxDurationMs),
    pricing,
    stopConditions: [
      '全局预算（已结算 usage + 在途预占）达到总费用/总输入输出 Token/总时长/最大请求数上限立即停止后续任务与请求',
      '单任务预算（已结算 usage + 在途预占）超过该任务独立费用/Token/时长上限仅停止该任务后续请求（全局仍有额度时其他任务继续）',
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
  errors: string[]
  /** 仅与 --tasks 解析相关的错误（供任务范围预检判定）。 */
  taskErrors: string[]
  /** 命令行是否显式出现过 `--tasks`。 */
  tasksRequested: boolean
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag)
  if (index < 0) return undefined
  const value = argv[index + 1]
  return value !== undefined && !value.startsWith('--') ? value : undefined
}

export function parseRound22Options(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Round22CliOptions {
  const errors: string[] = []
  const modeRaw = readFlag(argv, '--mode') ?? 'dry-run'
  const mode = modeRaw as EvalMode
  if (!['offline', 'mock-provider', 'real-provider', 'dry-run', 'preflight', 'offline-launch-check'].includes(mode)) {
    errors.push(`--mode 只支持 offline|mock-provider|real-provider|dry-run|preflight|offline-launch-check，收到：${modeRaw}`)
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
    env.NIOMA_EVAL_REAL_AUTHORIZED === '1' && argv.includes('--authorized') && confirmBudgetCny > 0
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
}

/** 从预检结果生成报告用的目标/任务选择/计费依据，保证报告与预检/执行使用同一结果。 */
export function buildReportTargetExtras(preflight: PreflightReport): ReportTargetExtras {
  const target = preflight.target
  const endpoint = target ? resolveEvalEndpointBaseUrl(target) : null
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
  const maxTokensPerTaskByTask: Record<string, TokenLimits> = {}
  const maxCostPerTaskCnyByTask: Record<string, number> = {}
  const maxTaskDurationMsByTask: Record<string, number> = {}
  for (const item of plan.tasks) {
    maxTokensPerTaskByTask[item.taskId] = {
      input: item.maxInputTokens,
      output: item.maxOutputTokens,
      total: item.maxInputTokens + item.maxOutputTokens,
    }
    maxCostPerTaskCnyByTask[item.taskId] = item.strictCostCapCny
    maxTaskDurationMsByTask[item.taskId] = item.maxDurationMs
  }
  return {
    maxTasks: plan.plannedRuns,
    maxRequests: options.maxRequests ?? plan.maxTotalRequests,
    maxTokensPerTask: { input: 120_000, output: 20_000, total: 140_000 },
    maxTokensPerTaskByTask,
    maxTotalInputTokens: plan.totalMaxInputTokens,
    maxTotalOutputTokens: plan.totalMaxOutputTokens,
    maxDurationMs: plan.maxTotalDurationMs,
    maxTaskDurationMs: 240_000,
    maxTaskDurationMsByTask,
    maxCostPerTaskCny: DEFAULT_MAX_TASK_BUDGET_CNY,
    maxCostPerTaskCnyByTask,
    maxTotalCostCny: Math.min(options.confirmBudgetCny, plan.strictTotalCostCapCny),
    maxRetries: 0,
    maxConcurrency: options.maxConcurrency,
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
  const plan = buildFirstBatchPlan({
    repeats: options.repeats,
    pricing: options.pricing,
    tasks: selection.tasks,
    taskSource: selection.source,
    applyA1OfflineCandidate: options.mode !== 'real-provider',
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
  const budgetRetryLimit = buildRealBudgetLimits(plan, options).maxRetries
  const runtimeRetryPassed = runtimeRetryEvidence.ok && budgetRetryLimit === 0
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
