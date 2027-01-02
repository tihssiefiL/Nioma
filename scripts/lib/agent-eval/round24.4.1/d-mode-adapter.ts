/**
 * Round 24.4.1：隔离实验用 D 模式适配层（不接入生产默认路径）。
 *
 * 只复用现有分类器、核心工具清单、类别工具组与工具分组目录；不新增静态工具表。
 * 职责：
 * - A：把当前已授权工具全部声明给模型（绝不含物理注册但未授权的工具）；
 * - D：核心工具 + 高置信度类别预加载 + tool_search 按需发现；
 * - 动态激活（去重、保留已激活、再次受当前授权约束）；
 * - 声明变化诊断（逐轮记录实际声明与变化）；
 * - D → A 单向回退（单调、记录原因、不回切）；
 * - 授权快照变更时移除未授权工具的声明与执行（防动态发现后撤销）。
 */
import {
  CORE_TOOL_NAMES,
  CATEGORY_TOOL_GROUPS,
  TOOL_SEARCH_META_NAME,
  type TaskCategory,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import {
  classifyTaskCategory,
  highConfidenceCategories,
} from '../../../../apps/desktop/src/main/services/runtime-category-router'
import { TOOL_GROUP_CATALOG, type ToolGroup } from '../../../../apps/desktop/src/main/services/tool-group-shadow'

export interface InitialLoadoutInput {
  mode: 'A' | 'D'
  /** 当前已授权且已注册的工具名（不含 tool_search 元工具）。 */
  authorizedToolNames: readonly string[]
  /** D 会话是否注册了 tool_search。 */
  toolSearchAvailable: boolean
  userInput: string
  visibleContext?: string[]
  planApproval?: boolean
}

export interface InitialLoadoutResult {
  mode: 'A' | 'D'
  declared: string[]
  preloadedCategoryTools: string[]
  deferredTools: string[]
  prediction: ReturnType<typeof classifyTaskCategory>
  preloadCategories: TaskCategory[]
  confidence: number
}

function toolGroupOf(name: string): ToolGroup {
  return TOOL_GROUP_CATALOG.find((entry) => entry.name === name)?.group ?? (name.startsWith('mcp__') ? 'mcp' : 'other')
}

function isCoreTool(name: string, planApproval: boolean): boolean {
  if (name === 'propose_plan') return planApproval
  return CORE_TOOL_NAMES.includes(name)
}

/** 纯函数：计算 A/D 初始声明集合（输入必须已经过生产权限过滤）。 */
export function computeInitialLoadout(input: InitialLoadoutInput): InitialLoadoutResult {
  const authorized = [...new Set(input.authorizedToolNames)]
  const sortedAuthorized = [...authorized].sort((a, b) => a.localeCompare(b, 'en'))
  const prediction = classifyTaskCategory({
    userInput: input.userInput,
    ...(input.visibleContext ? { visibleContext: input.visibleContext } : {}),
  })
  if (input.mode === 'A') {
    return {
      mode: 'A',
      declared: sortedAuthorized,
      preloadedCategoryTools: [],
      deferredTools: [],
      prediction,
      preloadCategories: [],
      confidence: prediction.confidence,
    }
  }
  const high = highConfidenceCategories(prediction)
  const preloadCategories = [...new Set(high)]
  const categoryGroups = new Set<ToolGroup>()
  for (const category of preloadCategories) {
    for (const group of CATEGORY_TOOL_GROUPS[category] ?? []) categoryGroups.add(group)
  }
  const core: string[] = []
  const categoryTools: string[] = []
  for (const name of sortedAuthorized) {
    if (isCoreTool(name, input.planApproval === true)) core.push(name)
    else if (categoryGroups.has(toolGroupOf(name))) categoryTools.push(name)
  }
  const declared = [...new Set([...core, ...categoryTools])]
  const deferred = sortedAuthorized.filter((name) => !declared.includes(name))
  return {
    mode: 'D',
    declared,
    preloadedCategoryTools: categoryTools,
    deferredTools: deferred,
    prediction,
    preloadCategories,
    confidence: prediction.confidence,
  }
}

export interface DeclarationChangeRecord {
  round: number
  declared: string[]
  added: string[]
  removed: string[]
  source: 'initial' | 'tool_search' | 'manual' | 'sync_authorization' | 'fallback' | 'external' | 'restore'
}

export type FallbackWorthyFailure =
  | 'tool_search_unavailable'
  | 'tool_search_no_progress'
  | 'tool_discovery_call_limit'
  | 'sdk_activation_error'
  | 'provider_rejected_declaration_change'
  | 'undeclared_tool_request'
  | 'declaration_budget_exceeded'
  | 'mcp_service_error'
  | 'model_switch_incompatible'
  | 'restore_metadata_incompatible'

export type NonFallbackFailure =
  | 'network_timeout'
  | 'rate_limited_429'
  | 'insufficient_balance'
  | 'auth_failed'
  | 'unknown_provider_error'

export interface FailureHandlingResult {
  failure: FallbackWorthyFailure | NonFallbackFailure
  fellBack: boolean
  deferred: boolean
  retryAllowed: boolean
  reason: string
}

export interface ActivateResult {
  activated: string[]
  alreadyActive: string[]
  rejectedUnauthorized: string[]
  rejectedUnregistered: string[]
  rejectedAfterFallback: boolean
  activationError?: string
}

export interface FallbackRecord {
  round: number
  reason: string
  at: number
}

export interface AdapterToolSearchObservation {
  round: number
  query?: string
  loaded: string[]
  noProgress: boolean
}

export interface DeclarationLoadoutView {
  declared: Array<{ name: string }>
  hidden: string[]
}

export interface ProviderErrorClassification {
  failure: FallbackWorthyFailure | NonFallbackFailure
  fallbackWorthy: boolean
  retryable: boolean
}

/** 区分 Provider 工具协议不兼容（可回退）与普通网络/限流/余额/认证错误（不回退、不重试）。 */
export function classifyProviderFailure(input: {
  status?: number | null
  message?: string | null
}): ProviderErrorClassification {
  const status = input.status ?? null
  const message = (input.message ?? '').toLowerCase()
  const toolProtocol =
    /tool[_ ]?(declaration|schema|choice)|tools? (are|is)? ?not (supported|allowed)|declaration change|function calling|invalid tools/.test(
      message,
    )
  if (toolProtocol && (status === null || status === 400 || status === 422)) {
    return { failure: 'provider_rejected_declaration_change', fallbackWorthy: true, retryable: false }
  }
  if (status === 401 || status === 403 || /unauthorized|invalid api key|authentication/.test(message)) {
    return { failure: 'auth_failed', fallbackWorthy: false, retryable: false }
  }
  if (status === 402 || /insufficient (balance|quota)|余额不足/.test(message)) {
    return { failure: 'insufficient_balance', fallbackWorthy: false, retryable: false }
  }
  if (status === 429 || /rate limit|too many requests/.test(message)) {
    return { failure: 'rate_limited_429', fallbackWorthy: false, retryable: false }
  }
  if (/timeout|timed out|econnreset|econnrefused|socket hang up|network error/.test(message)) {
    return { failure: 'network_timeout', fallbackWorthy: false, retryable: false }
  }
  return { failure: 'unknown_provider_error', fallbackWorthy: false, retryable: false }
}

/** 脱敏外部激活诊断：只记录工具名与计数，不包含用户输入/参数/凭据。 */
export interface ExternalActivationDiagnostic {
  round: number
  rawCount: number
  disallowedTools: string[]
  narrowed: boolean
  redacted: true
}

export interface ToolLoadingAdapterOptions {
  /** 读取当前有效授权（必须由调用方基于最新 WorkspaceGrant/toolPolicy 计算）。 */
  currentAuthorized: () => readonly string[]
  /** 当前已注册（可声明）的工具名。 */
  registeredTools: () => readonly string[]
  planApproval?: boolean
  initialMode: 'A' | 'D'
  maxNoProgressDiscoveries?: number
  /** 单会话发现调用总上限（超过后单向回退 A）。 */
  maxDiscoveryCalls?: number
}

/**
 * 会话级工具加载适配器。只操作 Pi AgentSession 的公开 API
 * (`setActiveToolsByName` / `getActiveToolNames`) 与实验用授权快照。
 */
export class ToolLoadingAdapter {
  private mode: 'A' | 'D'
  private readonly authorizedAtStart: () => readonly string[]
  private currentAuthorizedSet: Set<string>
  private readonly registeredTools: () => readonly string[]
  private readonly planApproval: boolean
  private readonly maxNoProgressDiscoveries: number
  private readonly maxDiscoveryCalls: number
  private activationFailures: Array<{ round: number; error: string }> = []
  private fallbackErrors: Array<{ round: number; reason: string; error: string }> = []
  private fallbackRecords: FallbackRecord[] = []
  private fallbackReasons: string[] = []
  private declarationHistory: DeclarationChangeRecord[] = []
  private currentDeclared: string[] = []
  private discovered = new Set<string>()
  private activatedByDiscovery = new Set<string>()
  private discoveryObservations: AdapterToolSearchObservation[] = []
  private noProgressDiscoveryCount = 0
  private round = 0
  private rejectedActivations: Array<{ round: number; tool: string; reason: string }> = []
  private authorizationChanges: Array<{ round: number; removed: string[]; added: string[] }> = []
  private session: PiSessionLike | null = null
  private hiddenByLoadout: string[] = []
  private pendingFailures: Array<{
    round: number
    failure: FallbackWorthyFailure
    detail?: string
  }> = []
  private blockedReason: string | null = null
  private externalActivationDiagnostics: ExternalActivationDiagnostic[] = []
  private restoreFailures: Array<{ round: number; reason: string; error: string }> = []
  private restoreCount = 0
  private failureDiagnostics: Array<{
    round: number
    failure: FailureHandlingResult['failure']
    fallbackWorthy: boolean
    detail?: string
  }> = []
  private toolSearchHint: boolean | null = null
  private pendingReportedRemovals: string[] = []

  constructor(options: ToolLoadingAdapterOptions) {
    this.mode = options.initialMode
    this.authorizedAtStart = options.currentAuthorized
    this.currentAuthorizedSet = new Set(options.currentAuthorized())
    this.registeredTools = options.registeredTools
    this.planApproval = options.planApproval === true
    this.maxNoProgressDiscoveries = options.maxNoProgressDiscoveries ?? 3
    this.maxDiscoveryCalls = options.maxDiscoveryCalls ?? 8
  }

  get policy(): 'A' | 'D' {
    return this.mode
  }

  get fallbackActive(): boolean {
    return this.fallbackRecords.length > 0
  }

  get fallbackCount(): number {
    return this.fallbackRecords.length
  }

  attachSession(session: PiSessionLike): void {
    this.session = session
  }

  currentAuthorizedNames(): string[] {
    return [...this.currentAuthorizedSet].sort((a, b) => a.localeCompare(b, 'en'))
  }

  refreshAuthorizationSnapshot(): { added: string[]; removed: string[] } {
    const next = new Set(this.authorizedAtStart())
    const added = [...next].filter((name) => !this.currentAuthorizedSet.has(name))
    const removed = [...this.currentAuthorizedSet].filter((name) => !next.has(name))
    this.currentAuthorizedSet = next
    if (added.length > 0 || removed.length > 0) {
      this.authorizationChanges.push({ round: this.round, added, removed })
    }
    return { added, removed }
  }

  /** tool_search 仅在 D 且未回退、且 SDK 确实注册了 tool_search 时可用。 */
  isToolSearchUsable(): boolean {
    if (this.mode !== 'D' || this.fallbackActive) return false
    if (this.registeredTools().includes(TOOL_SEARCH_META_NAME)) return true
    return this.toolSearchHint === true
  }

  /** 允许出现在 active/声明集合中的工具：已授权且已注册（tool_search 受模式与可用性约束）。 */
  isAllowedDeclaration(name: string): boolean {
    if (name === TOOL_SEARCH_META_NAME) return this.isToolSearchUsable()
    return this.currentAuthorizedSet.has(name) && this.registeredTools().includes(name)
  }

  isAuthorized(name: string): boolean {
    if (name === TOOL_SEARCH_META_NAME) return this.isToolSearchUsable()
    return this.currentAuthorizedSet.has(name) && this.registeredTools().includes(name)
  }

  isDeclared(name: string): boolean {
    return this.currentDeclared.includes(name)
  }

  get blocked(): string | null {
    return this.blockedReason
  }

  filterAllowed(names: readonly string[]): string[] {
    const out: string[] = []
    for (const raw of names) {
      const name = raw.trim()
      if (!name || out.includes(name)) continue
      if (!this.isAllowedDeclaration(name)) continue
      out.push(name)
    }
    return out
  }

  /** 初始化声明集合：不依赖 allowlist 的初始 active，显式收窄到模式目标。 */
  initialize(input: { userInput: string; visibleContext?: string[]; toolSearchAvailable: boolean }): InitialLoadoutResult {
    this.toolSearchHint = input.toolSearchAvailable
    const authorized = this.currentAuthorizedNames().filter((name) => this.registeredTools().includes(name))
    const result = computeInitialLoadout({
      mode: this.mode,
      authorizedToolNames: authorized,
      toolSearchAvailable: input.toolSearchAvailable,
      userInput: input.userInput,
      ...(input.visibleContext ? { visibleContext: input.visibleContext } : {}),
      planApproval: this.planApproval,
    })
    if (this.mode === 'D' && input.toolSearchAvailable) {
      result.declared = [...result.declared, TOOL_SEARCH_META_NAME]
    }
    const record = this.applyActive(result.declared, 'initial')
    result.declared = [...record.declared]
    return result
  }

  private requireSession(): PiSessionLike {
    if (!this.session) throw new Error('ToolLoadingAdapter 尚未绑定 AgentSession')
    return this.session
  }

  /** 所有 active/声明变化统一经过有效授权过滤；SDK 无法安全收窄时阻断后续请求。 */
  private applyActive(names: string[], source: DeclarationChangeRecord['source']): DeclarationChangeRecord {
    const session = this.requireSession()
    const previous = new Set(this.currentDeclared)
    const desired = this.filterAllowed(names)
    session.setActiveToolsByName(desired)
    let actual = session.getActiveToolNames()
    let stray = actual.filter((name) => !this.isAllowedDeclaration(name))
    if (stray.length > 0) {
      // SDK 返回了超出授权的 active：再尝试一次严格收窄；仍失败则阻断下一次请求。
      const narrowed = this.filterAllowed(actual)
      session.setActiveToolsByName(narrowed)
      actual = session.getActiveToolNames()
      stray = actual.filter((name) => !this.isAllowedDeclaration(name))
      this.externalActivationDiagnostics.push({
        round: this.round,
        rawCount: actual.length,
        disallowedTools: stray.slice().sort(),
        narrowed: stray.length === 0,
        redacted: true,
      })
      if (stray.length > 0) {
        this.blockedReason = `sdk_narrowing_failed:${stray.slice().sort().join(',')}`
        this.currentDeclared = actual.filter((name) => this.isAllowedDeclaration(name))
        throw new Error(`SDK_NARROWING_FAILED: 无法移除未授权 active 工具 ${stray.join(',')}`)
      }
    }
    const actualSet = new Set(actual)
    const record: DeclarationChangeRecord = {
      round: this.round,
      declared: [...actual],
      added: [...actualSet].filter((name) => !previous.has(name)),
      removed: [...previous].filter((name) => !actualSet.has(name)),
      source,
    }
    this.currentDeclared = [...actual]
    this.declarationHistory.push(record)
    return record
  }

  /** 动态激活工具：去重、只接受当前已授权且已注册的工具、回退后不再按 D 集合激活。 */
  activateTools(names: readonly string[], source: 'tool_search' | 'manual' = 'manual'): ActivateResult {
    this.refreshAuthorizationSnapshot()
    const result: ActivateResult = {
      activated: [],
      alreadyActive: [],
      rejectedUnauthorized: [],
      rejectedUnregistered: [],
      rejectedAfterFallback: false,
    }
    if (this.mode !== 'D') {
      result.rejectedAfterFallback = true
      return result
    }
    const session = this.requireSession()
    const active = new Set(session.getActiveToolNames())
    const registered = new Set(this.registeredTools())
    const desired = new Set(active)
    for (const raw of names) {
      const name = raw.trim()
      if (!name || name === TOOL_SEARCH_META_NAME) continue
      if (active.has(name) || desired.has(name)) {
        result.alreadyActive.push(name)
        continue
      }
      if (!registered.has(name)) {
        result.rejectedUnregistered.push(name)
        continue
      }
      if (!this.currentAuthorizedSet.has(name)) {
        result.rejectedUnauthorized.push(name)
        this.rejectedActivations.push({ round: this.round, tool: name, reason: 'not_authorized' })
        continue
      }
      desired.add(name)
      result.activated.push(name)
      this.discovered.add(name)
      this.activatedByDiscovery.add(name)
    }
    if (result.activated.length > 0) {
      try {
        this.applyActive([...desired], source)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        result.activationError = message
        result.activated = []
        this.activationFailures.push({ round: this.round, error: message })
        this.fallbackToFull('sdk_activation_error')
      }
    }
    return result
  }

  /**
   * 请求前核对：仅在授权快照变化、注册集变化产生失配、或 active 含不允许工具时收窄。
   * 授权未变时保留调用方有意收窄的 active（例如只保留 read/grep）。
   */
  reconcileBeforeRequest(): { removed: string[]; declared: string[] } | null {
    const beforeAuthorized = new Set(this.currentAuthorizedSet)
    const nextAuthorized = new Set(this.authorizedAtStart())
    const authChanged =
      beforeAuthorized.size !== nextAuthorized.size ||
      [...nextAuthorized].some((name) => !beforeAuthorized.has(name))
    const active = this.requireSession().getActiveToolNames()
    const hasDisallowed = active.some((name) => !this.isAllowedDeclaration(name))
    if (!authChanged && !hasDisallowed) return null
    return this.syncAuthorization()
  }

  /** 授权范围变化后：把未授权工具从 active 中移除并记录；A 模式重新收紧到已授权完整集合。 */
  syncAuthorization(): { removed: string[]; declared: string[] } {
    const change = this.refreshAuthorizationSnapshot()
    const session = this.requireSession()
    const active = session.getActiveToolNames()
    const allowedActive = active.filter((name) => name === TOOL_SEARCH_META_NAME || this.isAuthorized(name))
    const removed = active.filter((name) => !allowedActive.includes(name))
    const previouslyFiltered = this.pendingReportedRemovals.splice(0)
    const reportRemoved = [...new Set([...removed, ...previouslyFiltered])]
    // 已发现集合同样受当前授权约束（被撤销的工具不再视为可激活）。
    for (const name of [...this.discovered]) {
      if (!this.currentAuthorizedSet.has(name)) this.discovered.delete(name)
    }
    for (const name of [...this.activatedByDiscovery]) {
      if (!this.currentAuthorizedSet.has(name)) this.activatedByDiscovery.delete(name)
    }
    if (this.mode === 'D') {
      const desired = this.fallbackActive
        ? this.currentAuthorizedNames()
        : allowedActive.filter((name) => this.isAllowedDeclaration(name))
      const record = this.applyActive(desired, 'sync_authorization')
      return { removed: [...new Set([...reportRemoved, ...change.removed])], declared: record.declared }
    }
    const record = this.applyActive(
      this.currentAuthorizedNames().filter((name) => this.registeredTools().includes(name)),
      'sync_authorization',
    )
    return { removed: reportRemoved, declared: record.declared }
  }

  /** 记录一次 tool_search 观测；连续无进展到阈值触发 D→A 单向回退。 */
  observeToolSearch(observation: AdapterToolSearchObservation): { fellBack: boolean; reason?: string } {
    this.discoveryObservations.push(observation)
    if (this.mode !== 'D') return { fellBack: false }
    if (observation.noProgress) {
      this.noProgressDiscoveryCount += 1
    } else {
      this.noProgressDiscoveryCount = 0
    }
    if (this.noProgressDiscoveryCount >= this.maxNoProgressDiscoveries) {
      const reason = 'tool_search_no_progress'
      this.fallbackToFull(reason)
      return { fellBack: true, reason }
    }
    if (this.discoveryObservations.length >= this.maxDiscoveryCalls) {
      const reason = 'tool_discovery_call_limit'
      this.fallbackToFull(reason)
      return { fellBack: true, reason }
    }
    return { fellBack: false }
  }

  /** 声明体量超预算时单向回退 A，并记录原因（不做静默截断）。 */
  enforceDeclarationBudget(bytes: number, limitBytes: number): {
    withinBudget: boolean
    fellBack: boolean
    reason?: string
  } {
    if (bytes <= limitBytes) return { withinBudget: true, fellBack: false }
    if (this.mode !== 'D') return { withinBudget: false, fellBack: false, reason: 'already_full_loading' }
    const reason = 'declaration_budget_exceeded'
    this.fallbackToFull(reason)
    return { withinBudget: false, fellBack: true, reason }
  }

  setRound(round: number): void {
    this.round = round
  }

  /** D → A 单向回退：一次性把当前已授权全集加入声明并永久保持 A。 */
  fallbackToFull(reason: string): boolean {
    this.refreshAuthorizationSnapshot()
    const first = !this.fallbackActive
    if (first) {
      this.fallbackRecords.push({ round: this.round, reason, at: Date.now() })
      this.fallbackReasons.push(reason)
    }
    if (this.mode === 'A') return false
    this.mode = 'A'
    const target = this.currentAuthorizedNames().filter((name) => this.registeredTools().includes(name))
    try {
      this.applyActive(target, 'fallback')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.fallbackErrors.push({ round: this.round, reason, error: message })
      // 回退应用失败不能静默：记录并阻断下一次请求，避免半完成状态继续越权/错声明。
      if (!this.blockedReason) this.blockedReason = `fallback_apply_failed:${reason}`
    }
    return true
  }

  /**
   * 统一故障处理：区分 Provider 协议不兼容（可回退）与瞬时/网络/认证/余额错误（不回退、不重试）。
   * 默认不立即切换，而是登记待处理故障，由会话在下一轮请求前 flush；
   * 这样既保证下一轮声明正确，也不打断当前轮次的消息持久化。
   */
  recordPendingFailure(failure: FallbackWorthyFailure, detail?: string): FailureHandlingResult {
    this.refreshAuthorizationSnapshot()
    const current = this.fallbackReasons[0] ?? null
    const alreadyApplied = this.fallbackActive && (current === failure || this.fallbackActive)
    this.failureDiagnostics.push({
      round: this.round,
      failure,
      fallbackWorthy: true,
      ...(detail ? { detail } : {}),
    })
    if (alreadyApplied) {
      return { failure, fellBack: false, deferred: false, retryAllowed: false, reason: current ?? failure }
    }
    if (!this.pendingFailures.some((item) => item.failure === failure)) {
      this.pendingFailures.push({ round: this.round, failure, ...(detail ? { detail } : {}) })
    }
    return { failure, fellBack: false, deferred: true, retryAllowed: false, reason: failure }
  }

  /** 记录不可回退的 Provider/网络故障（仅诊断，不回退、不重试）。 */
  recordNonFallbackFailure(failure: NonFallbackFailure, detail?: string): FailureHandlingResult {
    this.failureDiagnostics.push({
      round: this.round,
      failure,
      fallbackWorthy: false,
      ...(detail ? { detail } : {}),
    })
    return { failure, fellBack: false, deferred: false, retryAllowed: false, reason: failure }
  }

  /**
   * 在下一轮请求前应用待处理故障：一次只回退一次，不无限重试。
   * 创建阶段（round=0）登记的故障在首轮之后才生效；回合内故障在下一回合生效。
   */
  flushPendingFailures(force = false): { applied: boolean; reason: string | null } {
    if (this.pendingFailures.length === 0) return { applied: false, reason: null }
    const currentRound = this.round
    const index = this.pendingFailures.findIndex((item) =>
      force ? true : item.round === 0 ? currentRound > 1 : item.round < currentRound,
    )
    if (index < 0) return { applied: false, reason: null }
    const first = this.pendingFailures[index]!
    this.pendingFailures.length = 0
    if (this.mode !== 'D' || this.fallbackActive) {
      return { applied: false, reason: this.fallbackReasons[0] ?? null }
    }
    this.fallbackToFull(first.failure)
    return { applied: true, reason: first.failure }
  }

  pendingFailureReasons(): string[] {
    return this.pendingFailures.map((item) => item.failure)
  }

  /** 外部（如 Pi tool_search 扩展）改变了 active 集合时，同步本适配器视图。 */
  recordExternalDeclarationChange(round?: number): DeclarationChangeRecord {
    if (round !== undefined) this.round = round
    this.refreshAuthorizationSnapshot()
    const session = this.requireSession()
    const before = new Set(this.currentDeclared)
    const raw = session.getActiveToolNames()
    const disallowed = raw.filter((name) => !this.isAllowedDeclaration(name))
    if (disallowed.length > 0) {
      this.pendingReportedRemovals.push(...disallowed)
      this.externalActivationDiagnostics.push({
        round: this.round,
        rawCount: raw.length,
        disallowedTools: disallowed.slice().sort(),
        narrowed: true,
        redacted: true,
      })
    }
    // 扩展（tool_search）直接激活的新工具纳入已发现集合（只记录当前已授权且已注册的工具）。
    for (const name of raw) {
      if (name === TOOL_SEARCH_META_NAME || before.has(name)) continue
      if (!this.currentAuthorizedSet.has(name) || !this.registeredTools().includes(name)) continue
      this.discovered.add(name)
      this.activatedByDiscovery.add(name)
    }
    return this.applyActive(raw, 'external')
  }

  /**
   * 统一恢复状态应用：策略、回退历史、已发现集合、当前声明与 SDK active 一步同步。
   * 任何一步失败都回滚到恢复前状态（不会留下半完成状态）。
   */
  applyRestoredState(input: {
    decision: RestoreDecision
    metadata?: PersistedToolLoadingMetadata | null
    toolSearchAvailable?: boolean
  }): RestoreDecision {
    this.refreshAuthorizationSnapshot()
    if (input.toolSearchAvailable !== undefined) this.toolSearchHint = input.toolSearchAvailable
    const session = this.requireSession()
    const previous = {
      mode: this.mode,
      fallbackRecords: this.fallbackRecords.map((item) => ({ ...item })),
      fallbackReasons: [...this.fallbackReasons],
      discovered: new Set(this.discovered),
      activatedByDiscovery: new Set(this.activatedByDiscovery),
      currentDeclared: [...this.currentDeclared],
      active: session.getActiveToolNames(),
      blockedReason: this.blockedReason,
      hiddenByLoadout: [...this.hiddenByLoadout],
    }
    const decision = input.decision
    const metadata = input.metadata ?? null
    const metadataFallback = metadata?.fallbackActive === true || decision.fallbackActive === true
    const incompatible = decision.reason === 'incompatible_metadata_default_A'
    const fallbackReasonsRaw = [
      ...(metadata?.fallbackReasons ?? []),
      ...(decision.fallbackReasons ?? []),
    ].filter((reason): reason is string => typeof reason === 'string' && reason.length > 0)
    const preservedReasons = [...new Set(fallbackReasonsRaw)]
    if (metadataFallback && preservedReasons.length === 0) {
      preservedReasons.push('restored_fallback_from_metadata')
    }
    if (incompatible) preservedReasons.push('restore_metadata_incompatible')
    const dedupedReasons = [...new Set(preservedReasons)]
    const anyFallback = metadataFallback || incompatible || this.fallbackActive
    try {
      // 回退历史单调：已有回退记录只追加未出现过的新原因，重复恢复不累计。
      if (anyFallback) {
        for (const reason of dedupedReasons) {
          if (this.fallbackReasons.includes(reason)) continue
          this.fallbackReasons.push(reason)
          this.fallbackRecords.push({ round: this.round, reason, at: Date.now() })
        }
        if (this.fallbackRecords.length === 0) {
          this.fallbackReasons.push('restored_fallback_from_metadata')
          this.fallbackRecords.push({
            round: this.round,
            reason: 'restored_fallback_from_metadata',
            at: Date.now(),
          })
        }
      }
      // 曾经回退的会话永远保持 A，不允许恢复回 D。
      this.mode = anyFallback ? 'A' : decision.policy
      // 已发现工具必须与当前授权、当前注册集重新求交。
      const registered = new Set(this.registeredTools())
      const allowedDiscovered = [
        ...new Set([
          ...(metadata?.discoveredToolNames ?? []),
          ...(decision.discoveredToolNames ?? []),
        ]),
      ].filter((name) => this.currentAuthorizedSet.has(name) && registered.has(name))
      this.discovered = new Set(allowedDiscovered)
      this.activatedByDiscovery = new Set(allowedDiscovered)
      const target = this.filterAllowed(
        decision.declared.filter((name) => {
          if (name === TOOL_SEARCH_META_NAME) {
            return this.mode === 'D' && !anyFallback
          }
          return true
        }),
      )
      const record = this.applyActive(target, 'restore')
      this.hiddenByLoadout = []
      this.restoreCount += 1
      this.blockedReason = null
      return {
        ...decision,
        policy: this.mode,
        declared: [...record.declared],
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.mode = previous.mode
      this.fallbackRecords = previous.fallbackRecords
      this.fallbackReasons = previous.fallbackReasons
      this.discovered = previous.discovered
      this.activatedByDiscovery = previous.activatedByDiscovery
      this.currentDeclared = previous.currentDeclared
      this.hiddenByLoadout = previous.hiddenByLoadout
      this.blockedReason = previous.blockedReason ?? 'restore_apply_failed'
      this.restoreFailures.push({ round: this.round, reason: decision.reason, error: message })
      try {
        session.setActiveToolsByName(previous.active)
      } catch {
        // 回滚 active 失败时保持 blockedReason，下一轮请求会被阻断。
      }
      throw error
    }
  }

  recordLoadout(loadout: DeclarationLoadoutView): void {
    this.hiddenByLoadout = [...loadout.hidden]
  }

  hiddenDeclarationNames(): string[] {
    return [...this.hiddenByLoadout]
  }

  state() {
    return {
      mode: this.mode,
      fallbackActive: this.fallbackActive,
      fallbackCount: this.fallbackRecords.length,
      fallbackRecords: this.fallbackRecords.map((item) => ({ ...item })),
      fallbackReasons: [...this.fallbackReasons],
      authorizedToolNames: this.currentAuthorizedNames(),
      registeredToolNames: [...this.registeredTools()].sort(),
      activeToolNames: this.session?.getActiveToolNames() ?? [],
      discoveredClosedList: [...this.discovered].sort(),
      activatedByDiscovery: [...this.activatedByDiscovery].sort(),
      declarationHistory: this.declarationHistory.map((item) => ({
        ...item,
        declared: [...item.declared],
        added: [...item.added],
        removed: [...item.removed],
      })),
      discoveryObservations: this.discoveryObservations.map((item) => ({ ...item })),
      noProgressDiscoveryCount: this.noProgressDiscoveryCount,
      rejectedActivations: this.rejectedActivations.map((item) => ({ ...item })),
      activationFailures: this.activationFailures.map((item) => ({ ...item })),
      fallbackErrors: this.fallbackErrors.map((item) => ({ ...item })),
      authorizationChanges: this.authorizationChanges.map((item) => ({
        ...item,
        removed: [...item.removed],
        added: [...item.added],
      })),
      hiddenDeclarationNames: [...this.hiddenByLoadout],
      blockedReason: this.blockedReason,
      restoreCount: this.restoreCount,
      restoreFailures: this.restoreFailures.map((item) => ({ ...item })),
      externalActivationDiagnostics: this.externalActivationDiagnostics.map((item) => ({
        ...item,
        disallowedTools: [...item.disallowedTools],
      })),
      pendingFailureReasons: this.pendingFailureReasons(),
      failureDiagnostics: this.failureDiagnostics.map((item) => ({ ...item })),
      currentDeclared: [...this.currentDeclared],
    }
  }
}

export interface PiSessionLike {
  setActiveToolsByName(names: string[]): void
  getActiveToolNames(): string[]
}

/** 会话元数据（可持久化部分）+ 恢复时重算规则。 */
export interface PersistedToolLoadingMetadata {
  version: 1
  policy: 'A' | 'D'
  fallbackActive: boolean
  fallbackReasons: string[]
  discoveredToolNames: string[]
  categoryAtCreation: TaskCategory | null
  confidenceAtCreation: number | null
}

export interface RestoreDecision {
  policy: 'A' | 'D'
  declared: string[]
  reason: string
  droppedRevoked: string[]
  metadataFound: boolean
  /** 历史回退状态（恢复后不得自动回 D）。 */
  fallbackActive?: boolean
  fallbackReasons?: string[]
  /** 通过当前授权/注册集过滤后的已发现工具。 */
  discoveredToolNames?: string[]
}

/**
 * 恢复会话时重新计算加载策略：
 * - 旧会话无元数据 → A；
 * - 元数据 D 但已回退 → A；
 * - 元数据 D → D 初始组 + 已发现集合，但全部与「当前授权」求交；
 * - 恢复后必须显式 setActiveToolsByName，不依赖 transcript 记录的旧授权。
 */
export function reconcileRestoredLoadout(input: {
  metadata: PersistedToolLoadingMetadata | null
  currentAuthorizedToolNames: readonly string[]
  registeredToolNames: readonly string[]
  userInput: string
  visibleContext?: string[]
  planApproval?: boolean
  toolSearchAvailable: boolean
}): RestoreDecision {
  const registered = new Set(input.registeredToolNames)
  const authorized = new Set(
    input.currentAuthorizedToolNames.filter((name) => registered.has(name)),
  )
  if (!input.metadata) {
    return {
      policy: 'A',
      declared: [...authorized].sort((a, b) => a.localeCompare(b, 'en')),
      reason: 'missing_metadata_default_A',
      droppedRevoked: [],
      metadataFound: false,
      fallbackActive: false,
      fallbackReasons: [],
      discoveredToolNames: [],
    }
  }
  if (
    typeof input.metadata !== 'object' ||
    input.metadata.version !== 1 ||
    (input.metadata.policy !== 'A' && input.metadata.policy !== 'D') ||
    !Array.isArray(input.metadata.discoveredToolNames) ||
    input.metadata.discoveredToolNames.some((name) => typeof name !== 'string')
  ) {
    return {
      policy: 'A',
      declared: [...authorized].sort((a, b) => a.localeCompare(b, 'en')),
      reason: 'incompatible_metadata_default_A',
      droppedRevoked: [],
      metadataFound: true,
      fallbackActive: true,
      fallbackReasons: ['restore_metadata_incompatible'],
      discoveredToolNames: [],
    }
  }
  const revokedDiscovered = input.metadata.discoveredToolNames.filter((name) => !authorized.has(name))
  if (input.metadata.policy !== 'D' || input.metadata.fallbackActive) {
    const rawReasons = Array.isArray(input.metadata.fallbackReasons)
      ? input.metadata.fallbackReasons.filter((reason): reason is string => typeof reason === 'string')
      : []
    const fallbackReasons =
      input.metadata.fallbackActive && rawReasons.length === 0
        ? ['restored_fallback_from_metadata']
        : rawReasons
    return {
      policy: 'A',
      declared: [...authorized].sort((a, b) => a.localeCompare(b, 'en')),
      reason: input.metadata.fallbackActive ? 'restored_fallback_A' : 'metadata_policy_A',
      droppedRevoked: revokedDiscovered,
      metadataFound: true,
      fallbackActive: input.metadata.fallbackActive === true,
      fallbackReasons,
      discoveredToolNames: input.metadata.discoveredToolNames.filter((name) => authorized.has(name)),
    }
  }
  const initial = computeInitialLoadout({
    mode: 'D',
    authorizedToolNames: [...authorized],
    toolSearchAvailable: input.toolSearchAvailable,
    userInput: input.userInput,
    ...(input.visibleContext ? { visibleContext: input.visibleContext } : {}),
    planApproval: input.planApproval,
  })
  const discoveredAllowed = input.metadata.discoveredToolNames.filter((name) => authorized.has(name))
  const declared = [
    ...new Set([
      ...initial.declared,
      ...discoveredAllowed,
      ...(input.toolSearchAvailable && initial.declared.length + discoveredAllowed.length < authorized.size
        ? [TOOL_SEARCH_META_NAME]
        : []),
    ]),
  ]
  return {
    policy: 'D',
    declared,
    reason: 'metadata_D_recomputed_with_current_authorization',
    droppedRevoked: revokedDiscovered,
    metadataFound: true,
    fallbackActive: false,
    fallbackReasons: [],
    discoveredToolNames: discoveredAllowed,
  }
}

/** 判断模型请求调用未声明工具：返回违规工具名列表（零授权会话为全部）。 */
export function findUndeclaredToolCalls(
  declaredToolNames: readonly string[],
  requestedTools: Array<{ name: string }>,
): string[] {
  const declared = new Set(declaredToolNames)
  return [...new Set(requestedTools.map((tool) => tool.name).filter((name) => !declared.has(name)))]
}
