/**
 * Round 24.2：工具渐进式加载方案 A/B/C 的隔离可运行原型。
 *
 * 本模块只用于离线原型与测试，**不接入生产运行时默认路径**：
 * - A：全量工具注入（当前生产行为）；
 * - B：核心工具常驻 + 其余工具经 tool_search 按需发现并激活；
 * - C：核心工具常驻 + 按任务类别预加载工具组。
 *
 * 权限边界：注册表只消费「已经过生产过滤（WorkspaceGrant / toolPolicy /
 * readonly / Chat 零工具 / 子角色 / 审批门禁）后的有效工具集合」，并且
 * 在发现与调用时再次执行同一权限检查；渐进式加载不会新增授权，也不会
 * 让被禁用/离线/越权工具变得可调用。
 */
import type { ToolGroup } from './tool-group-shadow'
import { TOOL_GROUP_CATALOG } from './tool-group-shadow'
import { buildRealToolCatalog, type RealToolCatalogOptions } from './real-tool-definitions'
import { serializeToolDefinition, type AssemblyToolItem } from './round24-2-request-assembly'

export type ToolLoadingMode = 'A' | 'B' | 'C'

export type TaskCategory =
  | 'chat'
  | 'qa'
  | 'coding'
  | 'git'
  | 'search'
  | 'browser'
  | 'mcp'
  | 'memory'
  | 'delegation'
  | 'workflow'
  | 'unknown'

export type ToolSource = 'builtin' | 'mcp'

export interface ProgressiveToolSpec {
  name: string
  description: string
  group: ToolGroup
  source: ToolSource
  enabled: boolean
  mcpServer?: string
  mcpOnline?: boolean
  schemaJson: string
  serializedJson: string
  descriptionCharacters: number
  parameterCount: number
  requiredFields: string[]
}

export const TOOL_SEARCH_META_NAME = 'tool_search'

/**
 * 核心工具集合的明确选择依据：保证最小闭环（看、改、跑、问、交付、技能、
 * 步骤计划）在没有额外发现往返的情况下即可完成；其余工具都属于可选能力组。
 */
export const CORE_TOOL_SELECTION_RATIONALE: Record<string, string> = {
  read: '读取文件是几乎所有项目任务的第一步',
  grep: '定位代码内容；与 read 共同覆盖搜索与定位',
  find: '按文件名定位；只读且高频',
  write: '创建文件/重写文件的基础写能力',
  edit: '精确修改文件的基础写能力',
  bash: '执行命令、测试、Git 与验证的基础入口',
  ask_user: '交互澄清；不能在提问途中才知道自己需要它',
  present: '交付声明协议要求的基础工具',
  skill: '加载技能正文的入口；技能任务不应先额外发现一轮',
  task_plan: '会话步骤计划入口；系统 <state-tools> 直接引用',
  task_set_status: '推进步骤状态；系统 <state-tools> 直接引用',
  task_list: '读取步骤计划；系统 <state-tools> 直接引用',
  task_clear: '清理当前步骤计划；系统 <state-tools> 直接引用',
}

/** 核心工具名固定清单（按名字选，不按分组选，避免组膨胀）。 */
export const CORE_TOOL_NAMES: readonly string[] = Object.keys(CORE_TOOL_SELECTION_RATIONALE)

/**
 * 任务类别 → 需要预加载的工具组（方案 C 使用）。
 * 核心组已常驻；这里只列额外按类别预加载的组。
 */
export const CATEGORY_TOOL_GROUPS: Record<TaskCategory, ToolGroup[]> = {
  chat: [],
  qa: [],
  coding: [],
  git: [],
  search: ['web'],
  browser: ['browser', 'web'],
  mcp: ['mcp'],
  memory: ['memory', 'todo'],
  delegation: ['delegation', 'task', 'todo'],
  workflow: ['approval_plan', 'todo', 'memory', 'delegation', 'task'],
  unknown: [],
}

const META_TOOL_SEARCH_SPEC: ProgressiveToolSpec = (() => {
  const parameters = {
    type: 'object',
    properties: {
      query: { type: 'string', description: '要查找的工具能力关键词' },
      limit: { type: 'number', description: '最多返回并激活的工具数量，默认 8' },
    },
    required: ['query'],
  }
  const description =
    '查找尚未声明的工具：按关键词搜索并按匹配激活，激活后的完整定义会出现在下一次模型请求中。'
  const serializedJson = JSON.stringify({
    type: 'function',
    function: { name: TOOL_SEARCH_META_NAME, description, parameters },
  })
  return {
    name: TOOL_SEARCH_META_NAME,
    description,
    group: 'other',
    source: 'builtin',
    enabled: true,
    schemaJson: JSON.stringify(parameters),
    serializedJson,
    descriptionCharacters: description.length,
    parameterCount: 2,
    requiredFields: ['query'],
  }
})()

export function toolSearchMetaSpec(): ProgressiveToolSpec {
  return { ...META_TOOL_SEARCH_SPEC }
}

function groupOfTool(name: string): ToolGroup {
  return TOOL_GROUP_CATALOG.find((entry) => entry.name === name)?.group ?? 'other'
}

function fromSerializedTool(name: string, item: AssemblyToolItem): ProgressiveToolSpec {
  let description = ''
  try {
    description =
      (JSON.parse(item.serializedJson) as { function?: { description?: string } }).function?.description ?? ''
  } catch {
    description = ''
  }
  return {
    name,
    description,
    group: groupOfTool(name),
    source: name.startsWith('mcp__') ? 'mcp' : 'builtin',
    enabled: true,
    ...(name.startsWith('mcp__')
      ? { mcpServer: name.split('__')[1] ?? 'unknown', mcpOnline: true }
      : {}),
    schemaJson: item.schemaJson,
    serializedJson: item.serializedJson,
    descriptionCharacters: item.descriptionCharacters,
    parameterCount: item.parameterCount,
    requiredFields: item.requiredFields,
  }
}

/** 从生产真实工具装配（已过权限过滤）构造原型目录。 */
export function buildProgressiveCatalog(
  options: RealToolCatalogOptions & { extraTools?: ProgressiveToolSpec[] } = {},
): ProgressiveToolSpec[] {
  const catalog = buildRealToolCatalog(options)
  const builtins = catalog.effective.map((tool) =>
    fromSerializedTool(tool.name, serializeToolDefinition(tool)),
  )
  const extras = (options.extraTools ?? []).map((tool) => ({ ...tool }))
  return [...builtins, ...extras]
}

/** 合成 MCP 工具（与 scripts/lib/real-tools.ts 名称/结构兼容，仅离线原型使用）。 */
export function syntheticMcpSpecs(count: number, serverCount = 3): ProgressiveToolSpec[] {
  const specs: ProgressiveToolSpec[] = []
  for (let index = 0; index < count; index += 1) {
    const server = Math.floor(index / Math.max(1, Math.ceil(count / serverCount)))
    const name = `mcp__server${server}__tool_${index}`
    const description = `本地 MCP 测试工具 ${index}：读取受控测试服务器的合成记录，返回结构化结果。`
    const parameters = {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词或过滤条件（合成 MCP 测试工具）' },
        limit: { type: 'number', description: '最多返回条数，默认 10' },
      },
      required: ['query'],
    }
    const serializedJson = JSON.stringify({
      type: 'function',
      function: { name, description, parameters },
    })
    specs.push({
      name,
      description,
      group: 'mcp',
      source: 'mcp',
      enabled: true,
      mcpServer: `server${server}`,
      mcpOnline: true,
      schemaJson: JSON.stringify(parameters),
      serializedJson,
      descriptionCharacters: description.length,
      parameterCount: 2,
      requiredFields: ['query'],
    })
  }
  return specs
}

export function measureToolSpecs(tools: readonly ProgressiveToolSpec[]): {
  count: number
  characters: number
  utf16CodeUnits: number
  utf8Bytes: number
  estimatedTokens: number
  tokenMeasurement: 'conservative-estimate'
  exactTokenizer: 'unavailable'
  providerActual: 'unavailable'
  serialized: string
} {
  const serialized = JSON.stringify(tools.map((tool) => JSON.parse(tool.serializedJson) as unknown))
  const characters = Array.from(serialized).length
  return {
    count: tools.length,
    characters,
    utf16CodeUnits: serialized.length,
    utf8Bytes: Buffer.byteLength(serialized, 'utf8'),
    estimatedTokens: Math.ceil(characters / 4),
    tokenMeasurement: 'conservative-estimate',
    exactTokenizer: 'unavailable',
    providerActual: 'unavailable',
    serialized,
  }
}

export type DiscoveryError =
  | 'tool_not_found'
  | 'tool_disabled'
  | 'permission_denied'
  | 'mcp_offline'
  | 'duplicate_tool_name'
  | 'duplicate_name_mcp_blocked'
  | 'name_conflict'
  | 'discovery_failed'
  | 'discovery_budget_exhausted'
  | 'invalid_query'
  | 'discovery_not_supported'
  | 'tool_not_declared'
  | 'invalid_limit'

export interface ToolConflict {
  name: string
  reason: 'duplicate_tool_name' | 'duplicate_name_mcp_blocked'
  sources: ToolSource[]
  keptSource?: ToolSource
}

export interface DiscoverySearchResult {
  ok: boolean
  error?: DiscoveryError
  query?: string
  matched: string[]
  loaded: string[]
  alreadyLoaded: string[]
  duplicate: boolean
  previews: Array<{ name: string; description: string; group: ToolGroup; source: ToolSource }>
}

export interface DiscoveryEvent {
  kind: 'search' | 'definition' | 'fallback' | 'invoke' | 'error'
  name?: string
  query?: string
  error?: DiscoveryError
  loaded?: string[]
  alreadyLoaded?: string[]
  reason?: string
}

export interface PermissionDecision {
  allowed: boolean
  reason?: string
}

export interface ProgressiveRegistryOptions {
  entries: ProgressiveToolSpec[]
  mode: ToolLoadingMode
  category?: TaskCategory
  planApproval?: boolean
  /** 额外的运行时权限门（例如审批/授权拒绝）；默认全部允许。 */
  permissionCheck?: (name: string) => PermissionDecision
  disabledTools?: string[]
  mcpOnline?: Record<string, boolean>
  /** 模拟发现失败（tool_search 返回失败，不发生激活）。 */
  discoveryFailure?: boolean
  /** 单任务允许的发现调用上限，超出后返回 discovery_budget_exhausted。 */
  maxDiscoveryCalls?: number
  /** 是否在工具集为空（chat/tools=off）时也保留 tool_search：默认 false。 */
  allowMetaToolWhenEmpty?: boolean
}

export const DEFAULT_MAX_DISCOVERY_CALLS = 2
export const DEFAULT_DISCOVERY_LIMIT = 8

/**
 * 隔离原型注册表：维护 A/B/C 激活集合、发现调用、冲突/禁用/离线处理与全量回退。
 * 不执行真实工具，只调用可注入的 mock handler（默认返回确定性成功结果）。
 */
export class ToolProgressiveRegistry {
  readonly mode: ToolLoadingMode
  readonly category: TaskCategory
  private readonly entries: Map<string, ProgressiveToolSpec> = new Map()
  private readonly conflicts: ToolConflict[] = []
  private readonly disabled: Set<string>
  private readonly permissionCheck: (name: string) => PermissionDecision
  private readonly mcpOnline: Map<string, boolean> = new Map()
  private readonly active: Set<string> = new Set()
  private readonly discovered: Set<string> = new Set()
  private readonly handlers: Map<string, (args: Record<string, unknown>) => Promise<unknown> | unknown> =
    new Map()
  private metaIncluded = false
  private fullFallbackActive = false
  private discoveryCalls = 0
  private discoverySuccesses = 0
  private discoveryFailures = 0
  private discoveryBudgetExhausted = 0
  private duplicateDiscoveryCalls = 0
  private discoveryFailureInjected: boolean
  private readonly maxDiscoveryCalls: number
  private readonly planApproval: boolean
  private readonly events: DiscoveryEvent[] = []
  private readonly fallbackEvents: Array<{ reason: string; addedTools: string[] }> = []
  private readonly invocations: Array<{ name: string; ok: boolean; error?: DiscoveryError }> = []
  private readonly searchHistory: Array<{ query: string; loaded: string[]; alreadyLoaded: string[] }> = []

  constructor(options: ProgressiveRegistryOptions) {
    this.mode = options.mode
    this.category = options.category ?? 'unknown'
    this.disabled = new Set(options.disabledTools ?? [])
    this.permissionCheck = options.permissionCheck ?? (() => ({ allowed: true }))
    this.discoveryFailureInjected = options.discoveryFailure === true
    this.maxDiscoveryCalls = options.maxDiscoveryCalls ?? DEFAULT_MAX_DISCOVERY_CALLS
    this.planApproval = options.planApproval === true
    for (const [server, online] of Object.entries(options.mcpOnline ?? {})) {
      this.mcpOnline.set(server, online)
    }

    const byName = new Map<string, ProgressiveToolSpec[]>()
    for (const entry of options.entries) {
      const list = byName.get(entry.name) ?? []
      list.push({ ...entry })
      byName.set(entry.name, list)
    }
    for (const [name, list] of [...byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (list.length > 1) {
        const builtins = list.filter((item) => item.source === 'builtin')
        const mcp = list.filter((item) => item.source === 'mcp')
        if (builtins.length === 1 && mcp.length >= 1) {
          // 同名冲突绝不静默让 MCP 覆盖内置工具：保留内置，MCP 冲突工具禁用。
          this.entries.set(name, builtins[0]!)
          for (const duplicate of mcp) {
            this.conflicts.push({
              name,
              reason: 'duplicate_name_mcp_blocked',
              sources: ['builtin', 'mcp'],
              keptSource: 'builtin',
            })
          }
        } else {
          this.conflicts.push({
            name,
            reason: 'duplicate_tool_name',
            sources: list.map((item) => item.source),
          })
        }
        continue
      }
      this.entries.set(name, list[0]!)
    }

    this.initializeActiveSet()
  }

  private mcpServerOnline(entry: ProgressiveToolSpec): boolean {
    if (entry.source !== 'mcp') return true
    const server = entry.mcpServer ?? entry.name.split('__')[1] ?? 'unknown'
    const override = this.mcpOnline.get(server)
    if (override !== undefined) return override
    return entry.mcpOnline !== false
  }

  private isEnabled(entry: ProgressiveToolSpec): boolean {
    return entry.enabled !== false && !this.disabled.has(entry.name)
  }

  private isPermitted(name: string): boolean {
    return this.permissionCheck(name).allowed
  }

  private isAvailable(entry: ProgressiveToolSpec): boolean {
    return this.isEnabled(entry) && this.mcpServerOnline(entry) && this.isPermitted(entry.name)
  }

  private coreNames(): string[] {
    const names = this.planApproval
      ? [...CORE_TOOL_NAMES, 'propose_plan']
      : [...CORE_TOOL_NAMES]
    const allowed: string[] = []
    for (const name of names) {
      const entry = this.entries.get(name)
      if (entry && this.isAvailable(entry)) allowed.push(name)
    }
    return allowed
  }

  private categoryNames(): string[] {
    const groups = new Set(CATEGORY_TOOL_GROUPS[this.category])
    if (groups.size === 0) return []
    const names: string[] = []
    for (const entry of this.entries.values()) {
      if (!groups.has(entry.group)) continue
      if (!this.isAvailable(entry)) continue
      if (entry.name === TOOL_SEARCH_META_NAME) continue
      names.push(entry.name)
    }
    return names
  }

  private initializeActiveSet(): void {
    if (this.entries.size === 0) {
      if (this.mode === 'B' && this.modeAllowsMetaWhenEmpty()) this.metaIncluded = true
      return
    }
    if (this.mode === 'A') {
      for (const entry of this.entries.values()) {
        if (this.isAvailable(entry)) this.active.add(entry.name)
      }
      return
    }
    const core = this.coreNames()
    if (this.mode === 'B') {
      for (const name of core) this.active.add(name)
      const deferredCandidates = [...this.entries.values()].filter(
        (entry) => !this.active.has(entry.name) && this.isAvailable(entry),
      )
      this.metaIncluded = deferredCandidates.length > 0
      return
    }
    // 方案 C：核心 + 任务类别工具组；未知类别只给核心，由失败/回退路径兜底。
    const selected = new Set([...core, ...this.categoryNames()])
    for (const name of selected) this.active.add(name)
  }

  private modeAllowsMetaWhenEmpty(): boolean {
    return false
  }

  getConflicts(): ToolConflict[] {
    return this.conflicts.map((conflict) => ({ ...conflict, sources: [...conflict.sources] }))
  }

  getMetaTool(): ProgressiveToolSpec | null {
    return this.metaIncluded ? toolSearchMetaSpec() : null
  }

  isFullFallbackActive(): boolean {
    return this.fullFallbackActive
  }

  getActiveToolNames(): string[] {
    return [...this.active].sort((a, b) => a.localeCompare(b, 'en'))
  }

  getActiveTools(): ProgressiveToolSpec[] {
    const tools = this.getActiveToolNames()
      .map((name) => this.entries.get(name))
      .filter((entry): entry is ProgressiveToolSpec => Boolean(entry))
      .map((entry) => ({ ...entry }))
    if (this.metaIncluded) tools.push(toolSearchMetaSpec())
    return tools.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  }

  getDiscoveredNames(): string[] {
    return [...this.discovered].sort((a, b) => a.localeCompare(b, 'en'))
  }

  isActive(name: string): boolean {
    return name === TOOL_SEARCH_META_NAME ? this.metaIncluded : this.active.has(name)
  }

  getToolDefinition(name: string): { ok: true; tool: ProgressiveToolSpec } | { ok: false; error: DiscoveryError } {
    if (name === TOOL_SEARCH_META_NAME) {
      if (!this.metaIncluded) {
        return { ok: false, error: 'tool_not_found' }
      }
      this.record({ kind: 'definition', name })
      return { ok: true, tool: toolSearchMetaSpec() }
    }
    const conflict = this.conflicts.find((item) => item.name === name)
    const entry = this.entries.get(name)
    if (!entry) {
      if (conflict) return { ok: false, error: conflict.reason }
      this.record({ kind: 'definition', name, error: 'tool_not_found' })
      return { ok: false, error: 'tool_not_found' }
    }
    if (!this.isEnabled(entry)) return { ok: false, error: 'tool_disabled' }
    if (!this.mcpServerOnline(entry)) return { ok: false, error: 'mcp_offline' }
    if (!this.isPermitted(name)) return { ok: false, error: 'permission_denied' }
    this.record({ kind: 'definition', name })
    return { ok: true, tool: { ...entry } }
  }

  searchTools(query: string, limit = DEFAULT_DISCOVERY_LIMIT): DiscoverySearchResult {
    const trimmed = query.trim()
    if (!trimmed) {
      return {
        ok: false,
        error: 'invalid_query',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      return {
        ok: false,
        error: 'invalid_limit',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    if (this.entries.size === 0) {
      this.record({ kind: 'search', query: trimmed, error: 'discovery_not_supported' })
      return {
        ok: false,
        error: 'discovery_not_supported',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    if (this.mode === 'A' || (this.mode === 'C' && !this.metaIncluded)) {
      this.record({ kind: 'search', query: trimmed, error: 'discovery_not_supported' })
      return {
        ok: false,
        error: 'discovery_not_supported',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    if (this.discoveryCalls >= this.maxDiscoveryCalls) {
      this.discoveryBudgetExhausted += 1
      this.record({ kind: 'search', query: trimmed, error: 'discovery_budget_exhausted' })
      return {
        ok: false,
        error: 'discovery_budget_exhausted',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    this.discoveryCalls += 1
    if (this.discoveryFailureInjected) {
      this.discoveryFailures += 1
      this.record({ kind: 'search', query: trimmed, error: 'discovery_failed' })
      return {
        ok: false,
        error: 'discovery_failed',
        matched: [],
        loaded: [],
        alreadyLoaded: [],
        duplicate: false,
        previews: [],
      }
    }
    const tokens = trimmed
      .toLowerCase()
      .split(/[\s_\-./]+/)
      .filter((token) => token.length > 0)
    const scored: Array<{ entry: ProgressiveToolSpec; score: number }> = []
    for (const entry of this.entries.values()) {
      if (!this.isEnabled(entry)) continue
      if (!this.mcpServerOnline(entry)) continue
      if (!this.isPermitted(entry.name)) continue
      if (entry.name === TOOL_SEARCH_META_NAME) continue
      const haystack = `${entry.name} ${entry.description} ${entry.group} ${entry.source}`.toLowerCase()
      let score = 0
      if (haystack.includes(trimmed.toLowerCase())) score += 5
      for (const token of tokens) {
        if (entry.name.toLowerCase() === token) score += 8
        else if (entry.name.toLowerCase().includes(token)) score += 4
        if (entry.description.toLowerCase().includes(token)) score += 2
        if (entry.group.toLowerCase() === token) score += 3
      }
      if (score > 0) scored.push({ entry, score })
    }
    scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name, 'en'))
    const matchedEntries = scored.slice(0, limit).map((item) => item.entry)
    const matched = matchedEntries.map((entry) => entry.name)
    const loaded: string[] = []
    const alreadyLoaded: string[] = []
    for (const entry of matchedEntries) {
      if (this.active.has(entry.name)) {
        alreadyLoaded.push(entry.name)
        continue
      }
      this.active.add(entry.name)
      this.discovered.add(entry.name)
      loaded.push(entry.name)
    }
    if (alreadyLoaded.length > 0) this.duplicateDiscoveryCalls += 1
    this.discoverySuccesses += 1
    const previews = matchedEntries.map((entry) => ({
      name: entry.name,
      description: entry.description,
      group: entry.group,
      source: entry.source,
    }))
    this.searchHistory.push({ query: trimmed, loaded, alreadyLoaded })
    this.record({
      kind: 'search',
      query: trimmed,
      loaded,
      alreadyLoaded,
    })
    return {
      ok: true,
      query: trimmed,
      matched,
      loaded,
      alreadyLoaded,
      duplicate: alreadyLoaded.length > 0,
      previews,
    }
  }

  /**
   * 全量工具回退：激活所有权限允许且可用的工具，移除发现元工具。
   * 仍不绕过 disabled / permissionCheck / MCP offline / 冲突排除。
   */
  fallbackToFull(reason: string): { ok: true; addedTools: string[] } {
    const before = new Set(this.active)
    this.active.clear()
    for (const entry of this.entries.values()) {
      if (this.isAvailable(entry)) this.active.add(entry.name)
    }
    this.metaIncluded = false
    this.fullFallbackActive = true
    const addedTools = this.getActiveToolNames().filter((name) => !before.has(name))
    this.fallbackEvents.push({ reason, addedTools })
    this.record({ kind: 'fallback', reason })
    return { ok: true, addedTools }
  }

  registerHandler(name: string, handler: (args: Record<string, unknown>) => Promise<unknown> | unknown): void {
    this.handlers.set(name, handler)
  }

  setMcpServerOnline(server: string, online: boolean): void {
    this.mcpOnline.set(server, online)
  }

  setDiscoveryFailure(enabled: boolean): void {
    this.discoveryFailureInjected = enabled
  }

  /** 统一执行入口：tool_search 走发现协议，其余工具必须已激活且通过权限检查。 */
  async execute(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: DiscoveryError; detail?: unknown }> {
    if (name === TOOL_SEARCH_META_NAME) {
      if (!this.metaIncluded) {
        this.invocations.push({ name, ok: false, error: 'tool_not_declared' })
        return { ok: false, error: 'tool_not_declared' }
      }
      const query = typeof args.query === 'string' ? args.query : ''
      const limit =
        typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0
          ? args.limit
          : DEFAULT_DISCOVERY_LIMIT
      const found = this.searchTools(query, limit)
      if (!found.ok) {
        this.invocations.push({ name, ok: false, error: found.error })
        return { ok: false, error: found.error ?? 'discovery_failed', detail: found }
      }
      this.invocations.push({ name, ok: true })
      return {
        ok: true,
        result: {
          loaded: found.loaded,
          alreadyLoaded: found.alreadyLoaded,
          tools: found.previews.map((preview) => ({
            name: preview.name,
            description: preview.description,
          })),
        },
      }
    }
    const definition = this.getToolDefinition(name)
    if (!definition.ok) {
      this.invocations.push({ name, ok: false, error: definition.error })
      this.record({ kind: 'invoke', name, error: definition.error })
      return { ok: false, error: definition.error }
    }
    if (!this.active.has(name)) {
      this.invocations.push({ name, ok: false, error: 'tool_not_declared' })
      this.record({ kind: 'invoke', name, error: 'tool_not_declared' })
      return { ok: false, error: 'tool_not_declared' }
    }
    const handler = this.handlers.get(name)
    try {
      const result = handler ? await handler(args) : { mock: true, tool: name, args }
      this.invocations.push({ name, ok: true })
      this.record({ kind: 'invoke', name })
      return { ok: true, result }
    } catch (error) {
      this.invocations.push({ name, ok: false, error: 'discovery_failed' })
      this.record({ kind: 'invoke', name, error: 'discovery_failed' })
      return { ok: false, error: 'discovery_failed', detail: error instanceof Error ? error.message : String(error) }
    }
  }

  getStats(): {
    mode: ToolLoadingMode
    category: TaskCategory
    activeToolCount: number
    activeToolNames: string[]
    discoveredToolNames: string[]
    discoveryCalls: number
    discoverySuccesses: number
    discoveryFailures: number
    discoveryBudgetExhausted: number
    duplicateDiscoveryCalls: number
    fallbackCount: number
    fallbackReasons: string[]
    toolCallCount: number
    toolCallSuccesses: number
    toolCallFailures: number
    searchHistory: Array<{ query: string; loaded: string[]; alreadyLoaded: string[] }>
    events: DiscoveryEvent[]
  } {
    const successes = this.invocations.filter((item) => item.ok && item.name !== TOOL_SEARCH_META_NAME).length
    const failures = this.invocations.filter((item) => !item.ok).length
    return {
      mode: this.mode,
      category: this.category,
      activeToolCount: this.getActiveTools().length,
      activeToolNames: this.getActiveToolNames(),
      discoveredToolNames: this.getDiscoveredNames(),
      discoveryCalls: this.discoveryCalls,
      discoverySuccesses: this.discoverySuccesses,
      discoveryFailures: this.discoveryFailures,
      discoveryBudgetExhausted: this.discoveryBudgetExhausted,
      duplicateDiscoveryCalls: this.duplicateDiscoveryCalls,
      fallbackCount: this.fallbackEvents.length,
      fallbackReasons: this.fallbackEvents.map((event) => event.reason),
      toolCallCount: this.invocations.filter((item) => item.name !== TOOL_SEARCH_META_NAME).length,
      toolCallSuccesses: successes,
      toolCallFailures: failures,
      searchHistory: this.searchHistory.map((item) => ({ ...item })),
      events: this.events.map((event) => ({ ...event })),
    }
  }

  private record(event: DiscoveryEvent): void {
    this.events.push(event)
  }
}
