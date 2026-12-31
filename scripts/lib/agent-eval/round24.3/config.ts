/**
 * Round 24.3 真实评测配置（默认 dry-run；真实执行必须显式授权）。
 * 不在配置中保存 API Key（只从环境变量读取，报告不输出）。
 */
import { isAbsolute, resolve } from 'node:path'
import {
  DEFAULT_SCENARIO_PACK,
  SCENARIO_PACK_IDS,
  scenarioIdsForPack,
  type ScenarioPackId,
} from '../round24.3.1/pack'
import { validateBudgetLimits, validatePriceConfig } from './budget'
import {
  assertCheckpointBinding,
  assertReportPathBinding,
  evalRepoRoot,
  normalizeRealPath,
  resolveEvalStateDir,
  resolveRunStatePaths,
  validateRunId,
} from './checkpoint'
import {
  assertBudgetGuaranteeConfig,
  type CostGuaranteeMode,
  type MeasurementLevel,
} from './measurement'

export type RealEvalMode = 'A' | 'B' | 'C' | 'D'
export type ProviderKind = 'openai-compatible' | 'anthropic-messages'
export type { CostGuaranteeMode, MeasurementLevel }

export interface PriceConfig {
  inputPerMillionTokens: number
  outputPerMillionTokens: number
  currency: string
  /** 缓存读取/写入价格未知时保持 null，不编造费用。 */
  cacheReadPerMillionTokens: number | null
  cacheWritePerMillionTokens: number | null
}

export interface RealEvalConfig {
  dryRun: boolean
  authorized: boolean
  modes: RealEvalMode[]
  provider: ProviderKind
  model: string
  scenarios: string[]
  maxRequests: number
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalTokens: number
  maxCost: number | null
  price: PriceConfig | null
  /** 严格预算模式（默认 true）：无法建立可靠输入上界/无法安全计费时拒绝请求。 */
  strictBudget: boolean
  maxRetries: number
  retryBaseDelayMs: number
  timeoutMs: number
  failStop: boolean
  resume: boolean
  /**
   * 评测状态目录（规范化绝对路径，锚定仓库根目录而非 CWD）。
   * 每个 runId 在该目录下唯一对应 runs/<runId>/ 的规范化预算状态与排他锁。
   */
  stateDir: string
  /** 规范化 checkpoint 路径：固定为 <stateDir>/runs/<runId>/checkpoint.json，不可通过 CLI 更换。 */
  checkpointPath: string
  reportPath: string
  workspaceRoot: string | null
  runId: string
  repeat: number
  /** 费用保证等级（显式声明，不隐式降级）：none / local-upper-bound / provider-verified。 */
  costGuarantee: CostGuaranteeMode
  /** 场景包：round24.2.1（历史基线，默认）或 round24.3.1（修复后的六个真实评测场景）。 */
  scenarioPack?: ScenarioPackId
  /** 每场景单任务最大请求次数覆盖（null/缺省使用场景契约值）。 */
  maxRequestsPerScenario?: number | null
  /** 是否启用按场景 A/D 配对预算分配（默认关闭，保持历史行为）。 */
  pairBudget?: boolean
  /** A/D 配对顺序策略：ad（默认）、da 或 alternate（按场景交替）。 */
  pairOrder?: 'ad' | 'da' | 'alternate'
  /**
   * 任务收尾与最终回复预算策略（Round 24.3.3，仅评测执行器）：
   * - off（默认）：保持历史行为，不做收尾强制；
   * - reserve：接近请求上限时为最终回复预留请求并给出收尾指令。
   * 生产运行时不受此开关影响。
   */
  finalizationPolicy?: 'off' | 'reserve'
  /**
   * 重复调用与无进展治理（Round 24.3.3，仅评测执行器）：
   * - off：关闭；shadow（默认）：只记录诊断；remind：额外给出有界提醒（不阻断工具）。
   */
  progressGovernor?: 'off' | 'shadow' | 'remind'
  /**
   * Round 24.3.5 实验开关（默认 off，不改变既有行为）：对判定为页面操作且
   * 给定可访问入口的任务，注入通用浏览器任务优先执行原则（仅提示词，不改权限/工具集）。
   */
  browserExecutionPolicy?: 'off' | 'on'
}

export interface ParsedConfigResult {
  config: RealEvalConfig
  warnings: string[]
}

export class ConfigError extends Error {}

function parseList(value: string | undefined): string[] {
  if (!value) return []
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

function parsePositiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (value.trim().length === 0) {
    throw new ConfigError(`${name} 必须是正整数，收到空值`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${name} 必须是正整数，收到：${value}`)
  }
  return parsed
}

function parseNonNegativeInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (value.trim().length === 0) {
    throw new ConfigError(`${name} 必须是非负整数，收到空值`)
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new ConfigError(`${name} 必须是非负整数，收到：${value}`)
  }
  return parsed
}

function parseNonNegativeNumber(name: string, value: string | undefined): number | null {
  if (value === undefined) return null
  if (value.trim().length === 0) {
    throw new ConfigError(`${name} 必须是非负有限数字，收到空值`)
  }
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ConfigError(`${name} 必须是非负有限数字，收到：${value}`)
  }
  return parsed
}

export const DEFAULT_REAL_EVAL_MODES: RealEvalMode[] = ['A', 'B', 'C', 'D']
export const DEFAULT_REAL_EVAL_PROVIDER: ProviderKind = 'openai-compatible'

export function parseRealEvalConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  now = new Date(),
): ParsedConfigResult {
  const warnings: string[] = []
  const args = new Map<string, string | boolean>()
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      args.set(key, next)
      index += 1
    } else {
      args.set(key, true)
    }
  }
  const get = (key: string): string | undefined => {
    const value = args.get(key)
    return typeof value === 'string' ? value : undefined
  }
  const has = (key: string): boolean => args.has(key)

  const modes = (has('modes') ? parseList(get('modes')) : parseList(get('mode'))) as RealEvalMode[]
  const selectedModes = modes.length > 0 ? modes : [...DEFAULT_REAL_EVAL_MODES]
  for (const mode of selectedModes) {
    if (!['A', 'B', 'C', 'D'].includes(mode)) {
      throw new ConfigError(`不支持的评测模式：${mode}（允许 A/B/C/D）`)
    }
  }

  const provider = (get('provider') ?? DEFAULT_REAL_EVAL_PROVIDER) as ProviderKind
  if (!['openai-compatible', 'anthropic-messages'].includes(provider)) {
    throw new ConfigError(`不支持的 Provider：${provider}`)
  }
  const model = get('model') ?? env.NIOMA_EVAL_MODEL ?? ''
  const scenarioPackRaw = get('scenario-pack') ?? DEFAULT_SCENARIO_PACK
  if (!SCENARIO_PACK_IDS.includes(scenarioPackRaw as ScenarioPackId)) {
    throw new ConfigError(
      `不支持的场景包：${scenarioPackRaw}（允许 ${SCENARIO_PACK_IDS.join(' / ')}）`,
    )
  }
  const scenarioPack = scenarioPackRaw as ScenarioPackId
  const allScenarioIds = scenarioIdsForPack(scenarioPack)
  const requestedScenarios = parseList(get('scenarios'))
  const scenarios = requestedScenarios.length > 0 ? requestedScenarios : allScenarioIds
  for (const id of scenarios) {
    if (!allScenarioIds.includes(id)) {
      throw new ConfigError(`未知场景：${id}（场景包 ${scenarioPack}）`)
    }
  }
  const maxRequestsPerScenario =
    get('max-requests-per-scenario') === undefined
      ? null
      : parsePositiveInt('max-requests-per-scenario', get('max-requests-per-scenario'), 200)
  const pairBudget = has('pair-budget') && get('pair-budget') !== 'false'
  const pairOrderRaw = get('pair-order') ?? 'ad'
  if (!['ad', 'da', 'alternate'].includes(pairOrderRaw)) {
    throw new ConfigError(`不支持的配对顺序：${pairOrderRaw}（允许 ad / da / alternate）`)
  }
  const pairOrder = pairOrderRaw as 'ad' | 'da' | 'alternate'
  const finalizationRaw = get('finalization') ?? 'off'
  if (!['off', 'reserve'].includes(finalizationRaw)) {
    throw new ConfigError(`不支持的收尾策略：${finalizationRaw}（允许 off / reserve）`)
  }
  const finalizationPolicy = finalizationRaw as 'off' | 'reserve'
  const progressGovernorRaw = get('progress-governor') ?? 'shadow'
  if (!['off', 'shadow', 'remind'].includes(progressGovernorRaw)) {
    throw new ConfigError(
      `不支持的进展治理模式：${progressGovernorRaw}（允许 off / shadow / remind）`,
    )
  }
  const progressGovernor = progressGovernorRaw as 'off' | 'shadow' | 'remind'
  const browserPolicyRaw = get('browser-execution-policy') ?? 'off'
  if (!['off', 'on'].includes(browserPolicyRaw)) {
    throw new ConfigError(
      `不支持的浏览器执行策略开关：${browserPolicyRaw}（允许 off / on）`,
    )
  }
  const browserExecutionPolicy = browserPolicyRaw as 'off' | 'on'

  const maxRequests = parsePositiveInt('max-requests', get('max-requests'), 400)
  const maxInputTokens = parsePositiveInt('max-input-tokens', get('max-input-tokens'), 2_000_000)
  const maxOutputTokens = parsePositiveInt('max-output-tokens', get('max-output-tokens'), 200_000)
  const maxTotalTokens = parsePositiveInt(
    'max-total-tokens',
    get('max-total-tokens'),
    maxInputTokens + maxOutputTokens,
  )
  const maxCost = parseNonNegativeNumber('max-cost', get('max-cost'))
  const inputPrice = parseNonNegativeNumber('price-input-per-mtok', get('price-input-per-mtok'))
  const outputPrice = parseNonNegativeNumber('price-output-per-mtok', get('price-output-per-mtok'))
  const cacheReadPrice = parseNonNegativeNumber(
    'price-cache-read-per-mtok',
    get('price-cache-read-per-mtok'),
  )
  const cacheWritePrice = parseNonNegativeNumber(
    'price-cache-write-per-mtok',
    get('price-cache-write-per-mtok'),
  )
  const currency = get('currency') ?? 'CNY'
  if (currency.trim().length === 0) {
    throw new ConfigError('currency 不能为空')
  }

  let price: PriceConfig | null = null
  const anyPriceFlag =
    inputPrice !== null || outputPrice !== null || cacheReadPrice !== null || cacheWritePrice !== null
  if (anyPriceFlag) {
    if (inputPrice === null || outputPrice === null) {
      throw new ConfigError(
        '价格配置不完整：必须同时提供 --price-input-per-mtok 与 --price-output-per-mtok（缓存单价可选）',
      )
    }
    price = {
      inputPerMillionTokens: inputPrice,
      outputPerMillionTokens: outputPrice,
      currency,
      cacheReadPerMillionTokens: cacheReadPrice,
      cacheWritePerMillionTokens: cacheWritePrice,
    }
    try {
      validatePriceConfig(price)
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : String(error))
    }
  } else if (has('currency')) {
    // 单独给 currency 但没有任何价格不视为错误；只是不参与费用计算。
    warnings.push('提供了 --currency 但未提供输入/输出单价：不计算费用')
  }
  if (maxCost !== null && price === null) {
    throw new ConfigError('设置了费用上限但未提供输入/输出单价；未知价格时不编造费用，拒绝执行')
  }

  const realFlag = has('real') && get('real') !== 'false'
  const dryRunFlag = has('dry-run')
  if (realFlag && dryRunFlag) throw new ConfigError('--real 与 --dry-run 不能同时使用')
  const dryRun = !realFlag
  const authorizeEnv = env.NIOMA_EVAL_REAL_AUTHORIZED === '1'
  const authorizeFlag = has('authorize-real-eval')
  const authorized = !dryRun && authorizeEnv && authorizeFlag
  if (!dryRun && !authorized) {
    throw new ConfigError(
      '真实执行必须显式授权：同时传入 --real --authorize-real-eval 并设置 NIOMA_EVAL_REAL_AUTHORIZED=1',
    )
  }
  if (!dryRun) {
    if (!model) throw new ConfigError('真实执行必须指定 --model 或 NIOMA_EVAL_MODEL')
    if (!get('base-url') && !env.NIOMA_EVAL_BASE_URL) {
      throw new ConfigError('真实执行必须指定 --base-url 或 NIOMA_EVAL_BASE_URL')
    }
    if (!env.NIOMA_EVAL_API_KEY) {
      throw new ConfigError('真实执行缺少 NIOMA_EVAL_API_KEY（仅从环境变量读取，不写入报告）')
    }
  }

  const timeoutMs = parsePositiveInt('timeout-ms', get('timeout-ms'), 60_000)
  const repeat = parsePositiveInt('repeat', get('repeat'), 1)
  const maxRetries = parseNonNegativeInt('max-retries', get('max-retries'), 2)
  const retryBaseDelayMs = parseNonNegativeInt(
    'retry-base-delay-ms',
    get('retry-base-delay-ms'),
    250,
  )
  const strictBudget = !has('non-strict-budget')
  const failStop = !has('no-fail-stop')
  const resume = !has('no-resume')

  const costGuaranteeRaw = get('cost-guarantee')
  let costGuarantee: CostGuaranteeMode
  if (costGuaranteeRaw === undefined) {
    costGuarantee = strictBudget ? 'none' : 'local-upper-bound'
  } else if (
    costGuaranteeRaw === 'none' ||
    costGuaranteeRaw === 'local-upper-bound' ||
    costGuaranteeRaw === 'provider-verified'
  ) {
    costGuarantee = costGuaranteeRaw
  } else {
    throw new ConfigError(
      `--cost-guarantee 取值非法：${costGuaranteeRaw}（允许 none / local-upper-bound / provider-verified）`,
    )
  }

  const runIdRaw = get('run-id') ?? `round24.3-${now.toISOString().replace(/[:.]/g, '-')}`
  let runId: string
  try {
    runId = validateRunId(runIdRaw)
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error))
  }

  const anchorFromRepo = (value: string): string =>
    isAbsolute(value) ? value : resolve(evalRepoRoot(), value)

  let stateDir: string
  try {
    const configuredStateDir = get('state-dir')
    if (configuredStateDir !== undefined && configuredStateDir.trim().length === 0) {
      throw new Error('评测状态目录不能为空白')
    }
    stateDir = resolveEvalStateDir(
      configuredStateDir === undefined ? undefined : anchorFromRepo(configuredStateDir),
      env,
    )
  } catch (error) {
    throw new ConfigError(
      `评测状态目录无效：${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const runPaths = resolveRunStatePaths(stateDir, runId)

  // 自定义 checkpoint 不得绕过已有 runId 的预算绑定。
  const requestedCheckpoint = get('checkpoint')
  if (requestedCheckpoint !== undefined) {
    try {
      assertCheckpointBinding(runPaths, anchorFromRepo(requestedCheckpoint))
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : String(error))
    }
  }
  const checkpointPath = runPaths.checkpointPath

  const requestedReport = get('report')
  let reportPath = runPaths.reportPath
  if (requestedReport !== undefined) {
    const anchoredReport = anchorFromRepo(requestedReport)
    try {
      // checkpoint、report 与 lock 路径不得相互覆盖（含相对路径/符号链接别名）。
      reportPath = normalizeRealPath(anchoredReport)
      assertReportPathBinding(runPaths, reportPath)
    } catch (error) {
      throw new ConfigError(error instanceof Error ? error.message : String(error))
    }
  }
  const workspaceRoot = get('workspace-root') ?? null
  if (workspaceRoot !== null && !env.NIOMA_EVAL_ALLOW_CUSTOM_WORKSPACE_ROOT) {
    warnings.push('默认拒绝自定义 workspace-root；仅隔离临时目录可用（未设置 NIOMA_EVAL_ALLOW_CUSTOM_WORKSPACE_ROOT）')
  }

  const config: RealEvalConfig = {
    dryRun,
    authorized,
    modes: selectedModes,
    provider,
    model,
    scenarios,
    maxRequests,
    maxInputTokens,
    maxOutputTokens,
    maxTotalTokens,
    maxCost,
    price,
    strictBudget,
    maxRetries,
    retryBaseDelayMs,
    timeoutMs,
    failStop,
    resume,
    stateDir,
    checkpointPath,
    reportPath,
    workspaceRoot: env.NIOMA_EVAL_ALLOW_CUSTOM_WORKSPACE_ROOT ? workspaceRoot : null,
    runId,
    repeat,
    costGuarantee,
    scenarioPack,
    maxRequestsPerScenario,
    pairBudget,
    pairOrder,
    finalizationPolicy,
    progressGovernor,
    browserExecutionPolicy,
  }
  try {
    validateBudgetLimits({
      maxRequests: config.maxRequests,
      maxInputTokens: config.maxInputTokens,
      maxOutputTokens: config.maxOutputTokens,
      maxTotalTokens: config.maxTotalTokens,
      maxCost: config.maxCost,
      price: config.price,
      strict: config.strictBudget,
    })
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error))
  }
  let assessment
  try {
    assessment = assertBudgetGuaranteeConfig({
      provider: config.provider,
      model: config.model,
      price: config.price,
      maxCost: config.maxCost,
      strict: config.strictBudget,
      costGuarantee: config.costGuarantee,
    })
  } catch (error) {
    throw new ConfigError(error instanceof Error ? error.message : String(error))
  }
  warnings.push(
    `预算保证等级：${assessment.claim}（Provider 计量未 verified：未执行真实调用校准）`,
  )
  if (assessment.missingPrices.length > 0 && config.price !== null) {
    warnings.push(
      `价格配置缺少缓存单价项：${assessment.missingPrices.join('/')}（不提供价格时不计算/不编造费用；缺失缓存单价时按已知最高单价保守上界计费）`,
    )
  }
  if (assessment.unknownBillingItems.length > 0 && config.maxCost !== null) {
    warnings.push(`存在未验证计费项（费用上限仅按本地保守上界折算）：${assessment.unknownBillingItems.join('；')}`)
  }
  return { config, warnings }
}

/** 可写进报告/日志的安全配置摘要（不含 Key，baseUrl 已省略查询串与凭据）。 */
export function safeConfigSummary(config: RealEvalConfig): Record<string, unknown> {
  return {
    dryRun: config.dryRun,
    authorized: config.authorized,
    modes: config.modes,
    provider: config.provider,
    model: config.model || null,
    scenarioPack: config.scenarioPack ?? DEFAULT_SCENARIO_PACK,
    scenarioCount: config.scenarios.length,
    scenarios: config.scenarios,
    maxRequestsPerScenario: config.maxRequestsPerScenario ?? null,
    pairBudget: config.pairBudget === true,
    pairOrder: config.pairOrder ?? 'ad',
    finalizationPolicy: config.finalizationPolicy ?? 'off',
    progressGovernor: config.progressGovernor ?? 'shadow',
    browserExecutionPolicy: config.browserExecutionPolicy ?? 'off',
    limits: {
      maxRequests: config.maxRequests,
      maxInputTokens: config.maxInputTokens,
      maxOutputTokens: config.maxOutputTokens,
      maxTotalTokens: config.maxTotalTokens,
      maxCost: config.maxCost,
      costKnown: config.price !== null,
      currency: config.price?.currency ?? null,
      strictBudget: config.strictBudget,
    },
    maxRetries: config.maxRetries,
    retryBaseDelayMs: config.retryBaseDelayMs,
    timeoutMs: config.timeoutMs,
    failStop: config.failStop,
    resume: config.resume,
    repeat: config.repeat,
    runId: config.runId,
    stateDir: config.stateDir,
    checkpointPath: config.checkpointPath,
    reportPath: config.reportPath,
    costGuarantee: config.costGuarantee,
  }
}
