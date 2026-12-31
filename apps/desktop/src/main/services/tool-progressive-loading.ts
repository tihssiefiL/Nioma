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

export type ToolLoadingMode = 'A' | 'B' | 'C' | 'D'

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
  /** 可选检索关键词（中英文通用词，不含场景答案）。 */
  keywords?: string[]
  /** 可选工具类别标签（用于名称/描述/关键词/类别四维匹配）。 */
  category?: string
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

const SEARCH_STOP_WORDS = new Set([
  '请', '帮我', '一下', '这个', '那个', '的', '了', '把', '将', '我', '你', '要', '需要',
  '怎么', '如何', '可以', '一个', '一些', '然后', '并且', '以及', '用于', '用来', '进行',
  'please', 'help', 'me', 'the', 'a', 'an', 'to', 'of', 'for', 'and', 'with', 'my', 'this',
  'that', 'i', 'want', 'need', 'use', 'using', 'how', 'can', 'you', 'it', 'on', 'in', 'is', 'are',
])

/** 将中英文查询拆成可匹配词：空白/分隔符切分 + 中文二元组 + 英文子词。 */
export function tokenizeSearchQuery(query: string): string[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return []
  const pieces = normalized
    .split(/[\s_\-./,，。;；、|()（）\[\]{}:："'“”‘’!?！？]+/)
    .map((piece) => piece.trim())
    .filter((piece) => piece.length > 0)
  const tokens = new Set<string>()
  for (const piece of pieces) {
    if (!SEARCH_STOP_WORDS.has(piece)) tokens.add(piece)
    if (/^[a-z0-9_]+$/.test(piece) && piece.includes('_')) {
      for (const part of piece.split('_')) {
        if (part.length > 1 && !SEARCH_STOP_WORDS.has(part)) tokens.add(part)
      }
    }
    // 中文片段补充二元组，支持“网页截图”命中“网页”“截图”关键词。
    const cjkRuns = piece.match(/[\u4e00-\u9fff]+/g) ?? []
    for (const run of cjkRuns) {
      if (run.length === 1 && !SEARCH_STOP_WORDS.has(run)) tokens.add(run)
      for (let index = 0; index < run.length - 1; index += 1) {
        const bigram = run.slice(index, index + 2)
        if (!SEARCH_STOP_WORDS.has(bigram)) tokens.add(bigram)
      }
    }
  }
  return [...tokens]
}

function fromSerializedTool(name: string, item: AssemblyToolItem): ProgressiveToolSpec {
  let description = ''
  try {
    description =
      (JSON.parse(item.serializedJson) as { function?: { description?: string } }).function?.description ?? ''
  } catch {
    description = ''
  }
  const keywords = [
    ...(TOOL_SEARCH_KEYWORDS[name] ?? []),
    ...(name.startsWith('mcp__') ? TOOL_SEARCH_KEYWORDS.mcp__ ?? [] : []),
  ]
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
    keywords,
    category: groupOfTool(name),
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
      keywords: ['mcp', '查询', '检索', '测试记录', '工具', 'query', 'lookup', 'search', 'fixture', 'data'],
      category: 'mcp',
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
  | 'duplicate_search'
  | 'discovery_no_progress'
  | 'discovery_loop_limit'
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
  kind: 'search' | 'definition' | 'fallback' | 'invoke' | 'error' | 'category'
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
  /** 方案 D：运行时类别识别置信度（0-1）；低于阈值时不预加载类别组。 */
  categoryConfidence?: number
  /** 方案 D：多类别任务的各类别置信度；达到阈值时一并预加载。 */
  categoryConfidences?: Partial<Record<TaskCategory, number>>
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
  /** 严格发现循环防护：默认 D 模式开启，B/C 保持原有行为。 */
  discoveryLoopGuard?: boolean
  /** 连续搜索上限（严格防护时生效）。 */
  maxConsecutiveDiscoveryCalls?: number
  /** 连续无进展搜索上限（严格防护时生效）。 */
  maxNoProgressDiscoveryCalls?: number
  /**
   * Round 24.3.3（D 可选优化，默认关闭）：一次发现命中某工具后，把同组的相关工具
   * 批量激活，减少「一次需要多个相关工具却逐个发现」的额外往返。
   * 仅在显式发现时生效，不扩大首请求工具集；权限/禁用/MCP 离线约束保持不变。
   */
  batchGroupDiscovery?: boolean
  /** 单次发现最多额外激活的同组工具数（默认 4，有界）。 */
  maxBatchGroupTools?: number
}

export const DEFAULT_MAX_DISCOVERY_CALLS = 2
export const DEFAULT_DISCOVERY_LIMIT = 8
export const DEFAULT_HIGH_CONFIDENCE_THRESHOLD = 0.65
export const DEFAULT_MAX_CONSECUTIVE_DISCOVERY_CALLS = 2
export const DEFAULT_MAX_NO_PROGRESS_DISCOVERY_CALLS = 2

/** 通用工具检索关键词（仅工具级元数据，不依赖任何评测场景或标准答案）。 */
export const TOOL_SEARCH_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  read: ['读取', '查看', '文件内容', 'read', 'file', 'content', 'open file'],
  grep: ['搜索内容', '查找文本', 'grep', 'search code', 'match', '正则'],
  find: ['查找文件', '按文件名', 'find', 'glob', 'file name', 'locate file'],
  write: ['写入', '创建文件', 'write', 'create file', 'save file'],
  edit: ['修改', '编辑', '替换', 'edit', 'replace', 'patch', 'change'],
  bash: ['执行命令', '运行命令', '运行测试', '终端', 'bash', 'shell', 'command', 'run test', 'terminal'],
  bash_background: ['后台命令', '后台作业', 'background', 'background job'],
  job_output: ['作业输出', '后台输出', 'job output', 'poll job'],
  job_cancel: ['取消作业', '停止后台', 'cancel job', 'stop job'],
  shell_run: ['持久 shell', '长期 shell', 'persistent shell', 'shell session'],
  shell_reset: ['重置 shell', '重置终端', 'reset shell'],
  ask_user: ['询问用户', '提问', '澄清', 'ask user', 'question', 'clarify'],
  skill: ['技能', '加载技能', 'skill', 'load skill'],
  web_fetch: ['抓取网页', '读取网址', '网页正文', 'fetch url', 'fetch page', 'web content'],
  web_search: ['搜索网页', '联网搜索', '搜索资料', '查一下', '官方', '文档', '资料', 'web search', 'internet search', 'search web', 'documentation'],
  page_open: ['打开网页', '打开页面', '访问网址', 'open page', 'navigate', 'browser', 'url'],
  page_observe: ['观察页面', '页面快照', '页面结构', '元素', '可交互', '结构', 'observe page', 'snapshot', 'inspect page', 'elements'],
  page_find: ['查找页面元素', '定位元素', '元素', '可点击', 'find element', 'locator'],
  page_act: ['点击', '填写', '输入', '按键', '滚动', 'click', 'fill', 'press', 'scroll', 'browser action'],
  page_extract: ['提取正文', '页面文本', '提取内容', 'extract page', 'extract text', 'markdown'],
  page_screenshot: ['网页截图', '截屏', '画面', '屏幕', '图片', '截图', 'screenshot', 'capture screen', 'snapshot image'],
  page_wait: ['等待页面', '等待元素', 'wait page', 'wait selector'],
  page_evaluate: ['执行脚本', '页面脚本', 'evaluate', 'javascript'],
  page_tabs: ['标签页', '切换标签', 'tabs', 'switch tab', 'list tabs'],
  page_close: ['关闭页面', '关闭标签', 'close page', 'close tab'],
  memory_list: ['读取记忆', '长期记忆', '记住什么', '偏好', '记得', 'memory list', 'remember', 'preference'],
  memory_add: ['记住', '写入记忆', '记录偏好', '记住这个', 'memory add', 'remember preference'],
  memory_update: ['更新记忆', '修改记忆', 'memory update'],
  memory_delete: ['删除记忆', '忘记', 'memory delete', 'forget'],
  todo_list: ['待办', '待办清单', 'todo list', 'remaining tasks'],
  todo_add: ['记个待办', '添加待办', '提醒我', 'todo add', 'reminder'],
  todo_toggle: ['完成待办', '勾选待办', '标记完成', 'todo toggle', 'complete todo'],
  todo_delete: ['删除待办', 'todo delete'],
  task_plan: ['步骤计划', '建立计划', 'task plan', 'plan steps'],
  task_set_status: ['推进步骤', '更新步骤状态', 'set task status'],
  task_list: ['读取步骤', '查看计划', 'task list'],
  task_clear: ['清空计划', '清除步骤', 'clear plan'],
  delegate_agent: ['委派', '子会话', '子 agent', 'delegate', 'subagent'],
  delegate_agents: ['并行派发', '派发', '子任务', '多 agent', '并行子任务', 'delegate agents', 'parallel agents'],
  propose_plan: ['方案审批', '计划审批', '提出方案', 'propose plan', 'approval'],
  present: ['交付', '交付物', '声明交付', 'present', 'deliverable'],
  mcp__: ['mcp', '外部工具', '外部服务', '服务器工具'],
}

/**
 * 隔离原型注册表：维护 A/B/C 激活集合、发现调用、冲突/禁用/离线处理与全量回退。
 * 不执行真实工具，只调用可注入的 mock handler（默认返回确定性成功结果）。
 */
export class ToolProgressiveRegistry {
  readonly mode: ToolLoadingMode
  category: TaskCategory
  private categoryConfidence: number
  private readonly categoryConfidences: Partial<Record<TaskCategory, number>>
  private readonly preloadCategories = new Set<TaskCategory>()
  private readonly loopGuardEnabled: boolean
  private readonly maxConsecutiveDiscoveryCalls: number
  private readonly maxNoProgressDiscoveryCalls: number
  private readonly batchGroupDiscovery: boolean
  private readonly maxBatchGroupTools: number
  private consecutiveDiscoveryCalls = 0
  private noProgressDiscoveryCalls = 0
  private loopGuardBlocks = 0
  private categorySwitchCount = 0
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
    this.categoryConfidence = options.categoryConfidence ?? (this.mode === 'D' ? 0 : 1)
    this.categoryConfidences = { ...(options.categoryConfidences ?? {}) }
    this.loopGuardEnabled = options.discoveryLoopGuard ?? this.mode === 'D'
    this.refreshPreloadCategories()
    this.maxConsecutiveDiscoveryCalls =
      options.maxConsecutiveDiscoveryCalls ?? DEFAULT_MAX_CONSECUTIVE_DISCOVERY_CALLS
    this.maxNoProgressDiscoveryCalls =
      options.maxNoProgressDiscoveryCalls ?? DEFAULT_MAX_NO_PROGRESS_DISCOVERY_CALLS
    this.batchGroupDiscovery = options.batchGroupDiscovery === true
    this.maxBatchGroupTools = Math.max(0, Math.trunc(options.maxBatchGroupTools ?? 4))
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

  private refreshPreloadCategories(): void {
    this.preloadCategories.clear()
    if (this.category !== 'unknown' && this.categoryConfidence >= DEFAULT_HIGH_CONFIDENCE_THRESHOLD) {
      this.preloadCategories.add(this.category)
    }
    for (const [category, confidence] of Object.entries(this.categoryConfidences) as Array<
      [TaskCategory, number | undefined]
    >) {
      if (category === 'unknown' || confidence === undefined) continue
      if (confidence >= DEFAULT_HIGH_CONFIDENCE_THRESHOLD) this.preloadCategories.add(category)
    }
  }

  private categoryNames(categories: Iterable<TaskCategory> = [this.category]): string[] {
    const groups = new Set<ToolGroup>()
    for (const category of categories) {
      for (const group of CATEGORY_TOOL_GROUPS[category]) groups.add(group)
    }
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
    if (this.mode === 'D') {
      // 方案 D：核心 + 高置信度类别预加载 + tool_search 按需发现。
      for (const name of core) this.active.add(name)
      if (this.isHighConfidenceCategory()) {
        for (const name of this.categoryNames(this.preloadCategories)) this.active.add(name)
      }
      const deferredCandidates = [...this.entries.values()].filter(
        (entry) =>
          entry.name !== TOOL_SEARCH_META_NAME &&
          !this.active.has(entry.name) &&
          this.isAvailable(entry),
      )
      this.metaIncluded = deferredCandidates.length > 0
      return
    }
    // 方案 C：核心 + 任务类别工具组；未知类别只给核心，由失败/回退路径兜底。
    const selected = new Set([...core, ...this.categoryNames()])
    for (const name of selected) this.active.add(name)
  }

  private isHighConfidenceCategory(): boolean {
    return this.preloadCategories.size > 0
  }

  /** 任务中途类别切换：保留已发现工具并重算类别预加载（D 模式）。 */
  applyCategory(
    category: TaskCategory,
    confidence = this.categoryConfidence,
    secondaryCategories: TaskCategory[] = [],
  ): { ok: true; addedTools: string[]; removedTools: string[] } {
    const before = new Set(this.active)
    this.category = category
    this.categoryConfidence = confidence
    this.refreshPreloadCategories()
    for (const secondary of secondaryCategories) {
      if (
        category !== 'unknown' &&
        secondary !== 'unknown' &&
        confidence >= DEFAULT_HIGH_CONFIDENCE_THRESHOLD
      ) {
        this.preloadCategories.add(secondary)
      }
    }
    this.categorySwitchCount += 1
    if (this.mode === 'D' && !this.fullFallbackActive) {
      const next = new Set(this.coreNames())
      if (this.isHighConfidenceCategory()) {
        for (const name of this.categoryNames(this.preloadCategories)) next.add(name)
      }
      // 已发现工具复用，不因类别切换而失效。
      for (const name of this.discovered) {
        const entry = this.entries.get(name)
        if (entry && this.isAvailable(entry)) next.add(name)
      }
      this.active.clear()
      for (const name of next) this.active.add(name)
      const deferredCandidates = [...this.entries.values()].filter(
        (entry) =>
          entry.name !== TOOL_SEARCH_META_NAME &&
          !this.active.has(entry.name) &&
          this.isAvailable(entry),
      )
      this.metaIncluded = deferredCandidates.length > 0
    }
    const addedTools = this.getActiveToolNames().filter((name) => !before.has(name))
    const removedTools = [...before]
      .filter((name) => !this.active.has(name))
      .sort((a, b) => a.localeCompare(b, 'en'))
    this.record({ kind: 'category', reason: `${category}:${confidence.toFixed(2)}` })
    return { ok: true, addedTools, removedTools }
  }

  getCategoryState(): {
    category: TaskCategory
    confidence: number
    highConfidence: boolean
    categorySwitchCount: number
  } {
    return {
      category: this.category,
      confidence: this.categoryConfidence,
      highConfidence: this.isHighConfidenceCategory(),
      categorySwitchCount: this.categorySwitchCount,
    }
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

  /** 检索排序：只使用 query 与工具目录元数据，不读取任何场景/目标/标准答案。 */
  rankTools(query: string): Array<{ name: string; score: number }> {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return []
    const tokens = tokenizeSearchQuery(trimmed)
    const scored: Array<{ entry: ProgressiveToolSpec; score: number }> = []
    for (const entry of this.entries.values()) {
      if (!this.isEnabled(entry)) continue
      if (!this.mcpServerOnline(entry)) continue
      if (!this.isPermitted(entry.name)) continue
      if (entry.name === TOOL_SEARCH_META_NAME) continue
      const name = entry.name.toLowerCase()
      const description = entry.description.toLowerCase()
      const group = entry.group.toLowerCase()
      const source = entry.source.toLowerCase()
      const category = (entry.category ?? '').toLowerCase()
      const keywords = (entry.keywords ?? []).map((item) => item.toLowerCase())
      const keywordText = keywords.join(' ')
      const haystack = `${name} ${description} ${group} ${source} ${category} ${keywordText}`
      let score = 0
      if (name === trimmed) score += 16
      if (haystack.includes(trimmed)) score += 5
      const compactQuery = trimmed.replace(/\s+/g, '')
      if (compactQuery.length >= 2 && haystack.replace(/\s+/g, '').includes(compactQuery)) score += 4
      for (const token of tokens) {
        if (name === token) score += 10
        else if (name.includes(token)) score += 5
        if (description.includes(token)) score += 2
        if (keywords.some((keyword) => keyword === token)) score += 6
        else if (keywords.some((keyword) => keyword.includes(token) || token.includes(keyword))) score += 3
        if (group === token) score += 3
        else if (group.includes(token)) score += 1
        if (category === token) score += 3
        if (source === token) score += 1
      }
      if (score > 0) scored.push({ entry, score })
    }
    scored.sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name, 'en'))
    return scored.map((item) => ({ name: item.entry.name, score: item.score }))
  }

  searchTools(query: string, limit = DEFAULT_DISCOVERY_LIMIT): DiscoverySearchResult {
    const trimmed = query.trim()
    const emptyResult = (error: DiscoveryError): DiscoverySearchResult => ({
      ok: false,
      error,
      matched: [],
      loaded: [],
      alreadyLoaded: [],
      duplicate: false,
      previews: [],
    })
    if (!trimmed) {
      return emptyResult('invalid_query')
    }
    if (!Number.isInteger(limit) || limit <= 0) {
      return emptyResult('invalid_limit')
    }
    if (this.entries.size === 0) {
      this.record({ kind: 'search', query: trimmed, error: 'discovery_not_supported' })
      return emptyResult('discovery_not_supported')
    }
    if (this.mode === 'A' || (this.mode === 'C' && !this.metaIncluded)) {
      this.record({ kind: 'search', query: trimmed, error: 'discovery_not_supported' })
      return emptyResult('discovery_not_supported')
    }
    if (this.discoveryCalls >= this.maxDiscoveryCalls) {
      this.discoveryBudgetExhausted += 1
      this.record({ kind: 'search', query: trimmed, error: 'discovery_budget_exhausted' })
      return emptyResult('discovery_budget_exhausted')
    }
    if (this.loopGuardEnabled) {
      const alreadySearched = this.searchHistory.some((item) => item.query === trimmed)
      if (alreadySearched) {
        this.loopGuardBlocks += 1
        this.duplicateDiscoveryCalls += 1
        this.record({ kind: 'search', query: trimmed, error: 'duplicate_search' })
        return emptyResult('duplicate_search')
      }
      if (this.noProgressDiscoveryCalls >= this.maxNoProgressDiscoveryCalls) {
        this.loopGuardBlocks += 1
        this.record({ kind: 'search', query: trimmed, error: 'discovery_no_progress' })
        return emptyResult('discovery_no_progress')
      }
      if (this.consecutiveDiscoveryCalls >= this.maxConsecutiveDiscoveryCalls) {
        this.loopGuardBlocks += 1
        this.record({ kind: 'search', query: trimmed, error: 'discovery_loop_limit' })
        return emptyResult('discovery_loop_limit')
      }
    }
    this.discoveryCalls += 1
    this.consecutiveDiscoveryCalls += 1
    if (this.discoveryFailureInjected) {
      this.discoveryFailures += 1
      this.record({ kind: 'search', query: trimmed, error: 'discovery_failed' })
      return emptyResult('discovery_failed')
    }
    const ranked = this.rankTools(trimmed)
    if (ranked.length === 0) {
      this.discoveryFailures += 1
      this.noProgressDiscoveryCalls += 1
      this.record({ kind: 'search', query: trimmed, error: 'tool_not_found' })
      return emptyResult('tool_not_found')
    }
    const rankedEntries = ranked
      .slice(0, limit)
      .map((item) => this.entries.get(item.name))
      .filter((entry): entry is ProgressiveToolSpec => Boolean(entry))
    const matchedEntries = [...rankedEntries]
    if (this.batchGroupDiscovery && matchedEntries.length > 0 && this.maxBatchGroupTools > 0) {
      // 相关工具批量发现：仅按命中工具所属分组补齐同组可用工具（不改权限/禁用/离线语义）。
      const groups = new Set(matchedEntries.map((entry) => entry.group))
      const matchedNames = new Set(matchedEntries.map((entry) => entry.name))
      let added = 0
      for (const entry of [...this.entries.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
        if (added >= this.maxBatchGroupTools) break
        if (matchedNames.has(entry.name)) continue
        if (!groups.has(entry.group)) continue
        if (!this.isAvailable(entry)) continue
        matchedEntries.push(entry)
        matchedNames.add(entry.name)
        added += 1
      }
    }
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
    if (loaded.length === 0) this.noProgressDiscoveryCalls += 1
    else this.noProgressDiscoveryCalls = 0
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
    if (name !== TOOL_SEARCH_META_NAME) {
      // 任何普通工具调用都会打断连续搜索计数。
      this.consecutiveDiscoveryCalls = 0
      this.noProgressDiscoveryCalls = 0
    }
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
    loopGuardBlocks: number
    consecutiveDiscoveryCalls: number
    categorySwitchCount: number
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
      loopGuardBlocks: this.loopGuardBlocks,
      consecutiveDiscoveryCalls: this.consecutiveDiscoveryCalls,
      categorySwitchCount: this.categorySwitchCount,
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
