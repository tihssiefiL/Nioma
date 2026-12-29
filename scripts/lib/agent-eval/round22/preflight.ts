/**
 * 第二十二轮预检、首批 10 项真实评测计划与默认 dry-run 授权闸门。
 *
 * 严格边界：这里只读取 channels.json 的渠道元数据（provider/label/baseUrl/models），
 * 绝不读取任何 API Key、密文凭据或密钥文件内容；真实调用默认禁用。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { EvalMode, TaskDef } from './types'
import { firstBatchTasks } from './catalog'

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

export interface Round22ChannelSummary {
  id: string
  label: string
  provider: string
  baseUrl: string
  models: string[]
  isDeepSeek: boolean
}

export interface ChannelInspection {
  found: boolean
  sourceHome: string | null
  channels: Round22ChannelSummary[]
  selected: Round22ChannelSummary | null
  selectedModel: string | null
  credentialFilePresent: boolean
  note: string
  errors: string[]
}

const SECRET_FILES = ['secrets.v2.json', 'secrets.json', 'master.key', 'secret-keys.json']

export function inspectChannelMetadata(): ChannelInspection {
  const homes = [join(homedir(), '.nioma-dev'), join(homedir(), '.nioma')]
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
    const selected = channels.find((item) => item.isDeepSeek) ?? channels[0] ?? null
    const credentialFilePresent = SECRET_FILES.some((name) => existsSync(join(home, name)))
    return {
      found: channels.length > 0,
      sourceHome: home,
      channels,
      selected,
      selectedModel: selected?.models[0] ?? null,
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
  tasks: TaskBudgetPlan[]
  totalEstimatedRequests: number
  totalEstimatedInputTokens: number
  totalEstimatedOutputTokens: number
  totalEstimatedCostCny: number
  totalWorstCaseCostCny: number
  strictTotalCostCapCny: number
  maxTotalRequests: number
  maxTotalDurationMs: number
  pricing: typeof DEFAULT_PRICING
  stopConditions: string[]
  note: string
}

function estimateForTask(task: TaskDef, pricing = DEFAULT_PRICING): Omit<TaskBudgetPlan, 'taskId' | 'category' | 'title' | 'strictCostCapCny'> {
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
  const maxDurationMs = Math.round(expectedDurationMs * 2)
  const maxInputTokens = Math.round(estimatedInputTokens * 2 + 8_000)
  const maxOutputTokens = Math.round(estimatedOutputTokens * 2 + 2_000)
  const estimatedCostCny =
    (estimatedInputTokens * pricing.inputPerMillionCny + estimatedOutputTokens * pricing.outputPerMillionCny) / 1_000_000
  const worstCaseCostCny =
    (maxInputTokens * pricing.inputPerMillionCny + maxOutputTokens * pricing.outputPerMillionCny) / 1_000_000
  return {
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedRequests,
    estimatedCostCny: Math.round(estimatedCostCny * 10_000) / 10_000,
    expectedDurationMs,
    maxDurationMs,
    maxInputTokens,
    maxOutputTokens,
    worstCaseCostCny: Math.round(worstCaseCostCny * 10_000) / 10_000,
  }
}

export function buildFirstBatchPlan(options: {
  repeats?: number
  pricing?: typeof DEFAULT_PRICING
  strictTotalCostCapCny?: number
  maxCostPerTaskCny?: number
  tasks?: TaskDef[]
} = {}): FirstBatchPlan {
  const repeats = options.repeats ?? 1
  const pricing = options.pricing ?? DEFAULT_PRICING
  const tasks = options.tasks ?? firstBatchTasks()
  const strictTotal =
    options.strictTotalCostCapCny ??
    Math.min(HARD_MAX_REAL_BUDGET_CNY, DEFAULT_MAX_TOTAL_BUDGET_CNY * repeats)
  const perTaskCap = options.maxCostPerTaskCny ?? DEFAULT_MAX_TASK_BUDGET_CNY
  const plannedTasks: TaskBudgetPlan[] = tasks.map((task) => {
    const estimate = estimateForTask(task, pricing)
    const strictCostCapCny = Math.min(perTaskCap, Math.max(estimate.worstCaseCostCny, 0.05))
    return {
      taskId: task.id,
      category: task.category,
      title: task.title,
      ...estimate,
      strictCostCapCny: Math.round(strictCostCapCny * 10_000) / 10_000,
    }
  })
  const sum = (pick: (item: TaskBudgetPlan) => number): number =>
    plannedTasks.reduce((total, item) => total + pick(item), 0) * repeats
  return {
    generatedAt: new Date().toISOString(),
    mode: 'dry-run',
    repeats,
    tasks: plannedTasks,
    totalEstimatedRequests: sum((item) => item.estimatedRequests),
    totalEstimatedInputTokens: sum((item) => item.estimatedInputTokens),
    totalEstimatedOutputTokens: sum((item) => item.estimatedOutputTokens),
    totalEstimatedCostCny: Math.round(sum((item) => item.estimatedCostCny) * 10_000) / 10_000,
    totalWorstCaseCostCny: Math.round(sum((item) => item.worstCaseCostCny) * 10_000) / 10_000,
    strictTotalCostCapCny: strictTotal,
    maxTotalRequests: Math.ceil(sum((item) => item.estimatedRequests) * 1.2),
    maxTotalDurationMs: sum((item) => item.maxDurationMs),
    pricing,
    stopConditions: [
      '全局预算（已结算 usage + 在途预占）达到总费用/总输入输出 Token/总时长/最大请求数上限立即停止后续任务与请求',
      '单任务预算（已结算 usage + 在途预占）超过该任务独立费用/Token/时长上限仅停止该任务后续请求（全局仍有额度时其他任务继续）',
      '每次模型请求发送前必须原子预占；预算不足/无法可靠估算/缺少价格时直接拒绝，不转发上游（上游实收请求数为 0）',
      '请求完成、流式响应中断、异常或取消时按 Provider usage 或预占上界结算；重复结算幂等，取消且未发送释放预占',
      '严格费用上限模式下 Provider 未返回 usage、出现未知计费项或费用未知时立即停止后续调用',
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
  includeFirstBatch: boolean
  runRehearsal: boolean
  mockScenario: string
  model?: string
  errors: string[]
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
  if (!['offline', 'mock-provider', 'real-provider', 'dry-run', 'preflight'].includes(mode)) {
    errors.push(`--mode 只支持 offline|mock-provider|real-provider|dry-run|preflight，收到：${modeRaw}`)
  }
  const tasksRaw = readFlag(argv, '--tasks')
  const firstBatch = argv.includes('--first-batch') || tasksRaw === undefined
  const tasks = tasksRaw
    ? tasksRaw.split(',').map((item) => item.trim().toUpperCase()).filter(Boolean)
    : []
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
    strictCostCap: argv.includes('--strict-cost-cap') || mode === 'real-provider',
    pricing,
    includeFirstBatch: firstBatch && tasks.length === 0,
    runRehearsal: argv.includes('--rehearsal'),
    mockScenario: readFlag(argv, '--mock-scenario') ?? 'basic',
    ...(readFlag(argv, '--model') ? { model: readFlag(argv, '--model') } : {}),
    errors,
  }
}

export interface PreflightReport {
  ok: boolean
  mode: EvalMode
  dryRun: boolean
  realCallEnabled: boolean
  checks: Array<{ id: string; passed: boolean; detail: string }>
  channel: ChannelInspection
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

export function buildPreflight(options: Round22CliOptions): PreflightReport {
  const channel = inspectChannelMetadata()
  const plan = buildFirstBatchPlan({
    repeats: options.repeats,
    pricing: options.pricing,
    ...(options.confirmBudgetCny > 0
      ? { strictTotalCostCapCny: Math.min(options.confirmBudgetCny, HARD_MAX_REAL_BUDGET_CNY) }
      : {}),
  })
  const checks: PreflightReport['checks'] = [
    {
      id: 'plan-structure',
      passed: plan.tasks.length === 10,
      detail: `首批任务数=${plan.tasks.length}`,
    },
    {
      id: 'budget-cap',
      passed: plan.totalWorstCaseCostCny <= plan.strictTotalCostCapCny,
      detail: `最坏情况预算=${plan.totalWorstCaseCostCny} 元，严格上限=${plan.strictTotalCostCapCny} 元`,
    },
    {
      id: 'pricing-configured',
      passed: Number.isFinite(plan.pricing.inputPerMillionCny) && Number.isFinite(plan.pricing.outputPerMillionCny),
      detail: `input=${plan.pricing.inputPerMillionCny}/M output=${plan.pricing.outputPerMillionCny}/M`,
    },
    {
      id: 'channel-metadata',
      passed: channel.found,
      detail: channel.found
        ? `${channel.selected?.provider ?? 'unknown'} / ${channel.selectedModel ?? 'unknown'}`
        : channel.note,
    },
    {
      id: 'default-dry-run',
      passed: options.mode === 'dry-run' || options.mode === 'preflight' || options.mode === 'offline' || options.mode === 'mock-provider' || options.authorized,
      detail: `mode=${options.mode} authorized=${options.authorized}`,
    },
    {
      id: 'cli-options',
      passed: options.errors.length === 0,
      detail: options.errors.join('；') || 'ok',
    },
  ]
  const realCallEnabled = options.mode === 'real-provider' && options.authorized && options.errors.length === 0
  const ok = checks.every((item) => item.passed) && (options.mode !== 'real-provider' || realCallEnabled)
  return {
    ok,
    mode: options.mode,
    dryRun: options.mode === 'dry-run' || options.mode === 'preflight',
    realCallEnabled,
    checks,
    channel,
    toolPermissions: {
      isolatedTempProject: true,
      workspaceGrantRoot: '临时项目目录（所有任务独立）',
      autoApproveInIsolatedSession: true,
      touchesRealUserProjects: false,
      readsRealUserSessions: false,
      readsApiKeyValues: false,
    },
    dataScope: [
      '30 项任务目录与首批 10 项计划（公开评测夹具）',
      '每次运行使用独立临时项目与独立 home（~/.nioma-dev 只复制渠道配置由夹具隔离）',
      '不读取真实用户会话正文、不读取真实 API Key 明文、不接触用户业务项目',
    ],
    plan,
    errors: options.errors,
  }
}
