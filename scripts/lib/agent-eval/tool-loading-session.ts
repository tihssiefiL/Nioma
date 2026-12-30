/**
 * 共享工具加载 / 发现 / 回退状态机（Round 24.2.2）。
 *
 * 离线评测与真实评测 runner 复用同一实现：
 * - 仅在「当前已授权的完整工具集合」内回退（Chat 零工具、只读、审批/权限、
 *   disabled、MCP 离线与名称冲突由 ToolProgressiveRegistry 统一约束，不会被绕过）；
 * - 搜索失败、无匹配、重复搜索、无进展/循环上限、未声明工具都会触发有界回退；
 * - 强制最大搜索次数、单任务最大请求次数、重复调用保护，并记录发现次数/结果/
 *   回退原因/活跃工具数量/额外模型往返线索；
 * - 每次请求前从 registry 重新读取活跃工具声明，支持动态工具集更新。
 */
import {
  ToolProgressiveRegistry,
  TOOL_SEARCH_META_NAME,
  type DiscoveryError,
  type DiscoverySearchResult,
  type PermissionDecision,
  type ProgressiveRegistryOptions,
  type ProgressiveToolSpec,
  type ToolLoadingMode,
  type TaskCategory,
} from '../../../apps/desktop/src/main/services/tool-progressive-loading'

export type SessionToolError = DiscoveryError | 'repeated_call_blocked' | 'max_requests_per_task'

export type SessionExecuteResult =
  | { ok: true; result: unknown }
  | { ok: false; error: SessionToolError; detail?: unknown }

export interface ToolLoadingSessionOptions extends ProgressiveRegistryOptions {
  /** 单任务最大模型请求次数。 */
  maxRequestsPerTask?: number
  /** 连续相同工具调用（同名同参数）允许次数；超过后阻断，默认 2。 */
  maxIdenticalToolCalls?: number
  /** 是否允许回退到已授权完整工具集合；默认 true。 */
  allowFallback?: boolean
}

export interface DiscoveryAttemptSummary {
  query: string
  ok: boolean
  error?: string
  loaded: string[]
  alreadyLoaded: string[]
}

export const DEFAULT_MAX_REQUESTS_PER_TASK = 8
export const DEFAULT_MAX_IDENTICAL_TOOL_CALLS = 2

export function discoveryFallbackReason(error: string | undefined): string {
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

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`).join(',')}}`
}

export class ToolLoadingSession {
  readonly registry: ToolProgressiveRegistry
  private readonly maxRequestsPerTask: number
  private readonly maxIdenticalToolCalls: number
  private readonly allowFallback: boolean

  private requestsStarted = 0
  private repeatedCallBlocks = 0
  private lastToolCallSignature: string | null = null
  private identicalToolCallStreak = 0
  private searchAttempts = 0
  private searchSuccesses = 0
  private searchFailures = 0
  private discoveryAttemptRecords: DiscoveryAttemptSummary[] = []
  private pendingExtraRoundTrip = false

  constructor(options: ToolLoadingSessionOptions) {
    const {
      maxRequestsPerTask = DEFAULT_MAX_REQUESTS_PER_TASK,
      maxIdenticalToolCalls = DEFAULT_MAX_IDENTICAL_TOOL_CALLS,
      allowFallback = true,
      maxDiscoveryCalls,
      ...registryOptions
    } = options
    this.maxRequestsPerTask = maxRequestsPerTask
    this.maxIdenticalToolCalls = maxIdenticalToolCalls
    this.allowFallback = allowFallback
    this.registry = new ToolProgressiveRegistry({
      ...registryOptions,
      maxDiscoveryCalls: maxDiscoveryCalls ?? 10,
    })
  }

  getActiveTools(): ProgressiveToolSpec[] {
    return this.registry.getActiveTools()
  }

  getActiveToolNames(): string[] {
    return this.registry.getActiveToolNames()
  }

  getMetaTool(): ProgressiveToolSpec | null {
    return this.registry.getMetaTool()
  }

  getDiscoveredNames(): string[] {
    return this.registry.getDiscoveredNames()
  }

  isActive(name: string): boolean {
    return this.registry.isActive(name)
  }

  isFullFallbackActive(): boolean {
    return this.registry.isFullFallbackActive()
  }

  getCategoryState(): ReturnType<ToolProgressiveRegistry['getCategoryState']> {
    return this.registry.getCategoryState()
  }

  registerHandler(
    name: string,
    handler: (args: Record<string, unknown>) => Promise<unknown> | unknown,
  ): void {
    this.registry.registerHandler(name, handler)
  }

  setMcpServerOnline(server: string, online: boolean): void {
    this.registry.setMcpServerOnline(server, online)
  }

  setDiscoveryFailure(enabled: boolean): void {
    this.registry.setDiscoveryFailure(enabled)
  }

  applyCategory(
    category: TaskCategory,
    confidence?: number,
    secondaryCategories: TaskCategory[] = [],
  ): { ok: true; addedTools: string[]; removedTools: string[] } {
    return this.registry.applyCategory(category, confidence, secondaryCategories)
  }

  /** 有界回退：只激活当前已授权/可用工具；已处于回退态时不重复记录事件。 */
  fallbackToFull(reason: string): { ok: true; addedTools: string[] } {
    if (!this.allowFallback || this.registry.isFullFallbackActive()) {
      return { ok: true, addedTools: [] }
    }
    this.pendingExtraRoundTrip = true
    return this.registry.fallbackToFull(reason)
  }

  /** 请求前准备：检查单任务请求上限并返回最新的动态工具声明。 */
  beginRequest(): {
    allowed: boolean
    reason?: 'max_requests_per_task'
    requestIndex: number
    activeTools: ProgressiveToolSpec[]
    activeToolNames: string[]
    extraModelRoundTrip: boolean
  } {
    if (this.requestsStarted >= this.maxRequestsPerTask) {
      return {
        allowed: false,
        reason: 'max_requests_per_task',
        requestIndex: this.requestsStarted,
        activeTools: [],
        activeToolNames: [],
        extraModelRoundTrip: false,
      }
    }
    this.requestsStarted += 1
    const extraModelRoundTrip = this.pendingExtraRoundTrip
    this.pendingExtraRoundTrip = false
    const activeTools = this.registry.getActiveTools()
    return {
      allowed: true,
      requestIndex: this.requestsStarted,
      activeTools,
      activeToolNames: activeTools.map((tool) => tool.name),
      extraModelRoundTrip,
    }
  }

  /** 统一工具调用入口：所有普通工具与 tool_search 都经同一状态机与回退策略。 */
  async execute(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<SessionExecuteResult> {
    if (name === TOOL_SEARCH_META_NAME) {
      // 搜索打断普通工具重复调用链。
      this.lastToolCallSignature = null
      this.identicalToolCallStreak = 0
      const raw = await this.registry.execute(name, args)
      const query = typeof args.query === 'string' ? args.query : ''
      this.searchAttempts += 1
      if (!raw.ok) {
        this.searchFailures += 1
        this.discoveryAttemptRecords.push({
          query,
          ok: false,
          error: raw.error,
          loaded: [],
          alreadyLoaded: [],
        })
        const reason = discoveryFallbackReason(raw.error)
        this.fallbackToFull(reason)
        return raw
      }
      this.searchSuccesses += 1
      const result = raw.result as { loaded?: unknown; alreadyLoaded?: unknown } | unknown
      const loaded = Array.isArray((result as { loaded?: unknown })?.loaded)
        ? ((result as { loaded: unknown[] }).loaded.filter((item): item is string => typeof item === 'string'))
        : []
      const alreadyLoaded = Array.isArray((result as { alreadyLoaded?: unknown })?.alreadyLoaded)
        ? ((result as { alreadyLoaded: unknown[] }).alreadyLoaded.filter(
            (item): item is string => typeof item === 'string',
          ))
        : []
      this.discoveryAttemptRecords.push({
        query,
        ok: true,
        loaded,
        alreadyLoaded,
      })
      if (loaded.length === 0) this.pendingExtraRoundTrip = true
      return raw
    }

    const signature = `${name}:${stableSerialize(args)}`
    if (signature === this.lastToolCallSignature) {
      this.identicalToolCallStreak += 1
    } else {
      this.lastToolCallSignature = signature
      this.identicalToolCallStreak = 1
    }
    if (this.identicalToolCallStreak > this.maxIdenticalToolCalls) {
      this.repeatedCallBlocks += 1
      return { ok: false, error: 'repeated_call_blocked' }
    }

    const raw = await this.registry.execute(name, args)
    if (!raw.ok && raw.error === 'tool_not_declared') {
      const reason = this.registry.getStats().mode === 'C' ? 'category_tool_missing' : 'tool_not_declared'
      this.fallbackToFull(reason)
    }
    return raw
  }

  getStats(): ReturnType<ToolProgressiveRegistry['getStats']> & {
    requestsStarted: number
    maxRequestsPerTask: number
    repeatedCallBlocks: number
    searchAttempts: number
    searchSuccesses: number
    searchFailures: number
    discoveryResults: DiscoveryAttemptSummary[]
    loadingExtraRoundTripsPending: boolean
  } {
    const base = this.registry.getStats()
    return {
      ...base,
      requestsStarted: this.requestsStarted,
      maxRequestsPerTask: this.maxRequestsPerTask,
      repeatedCallBlocks: this.repeatedCallBlocks,
      searchAttempts: this.searchAttempts,
      searchSuccesses: this.searchSuccesses,
      searchFailures: this.searchFailures,
      discoveryResults: this.discoveryAttemptRecords.map((item) => ({
        ...item,
        loaded: [...item.loaded],
        alreadyLoaded: [...item.alreadyLoaded],
      })),
      loadingExtraRoundTripsPending: this.pendingExtraRoundTrip,
    }
  }
}

export function makePermissionChecker(
  checker?: (name: string) => PermissionDecision,
): (name: string) => PermissionDecision {
  return checker ?? (() => ({ allowed: true }))
}

export function searchResultLoaded(result: DiscoverySearchResult | SessionExecuteResult): string[] {
  if (!result.ok) return []
  const value = (result as { result?: unknown }).result as { loaded?: unknown } | undefined
  if (Array.isArray(value?.loaded)) {
    return value.loaded.filter((item): item is string => typeof item === 'string')
  }
  return []
}
