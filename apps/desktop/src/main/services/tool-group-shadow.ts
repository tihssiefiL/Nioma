/**
 * 工具分组与按需加载影子评估（第八轮 P1，shadow mode）。
 *
 * 只做离线评估：不改变生产工具注册、不裁剪真实请求、不把工具发现等同于
 * 权限授权。所有候选方案都假定权限仍由 WorkspaceGrant / 命令审批 / 计划门禁 /
 * 子会话只读策略独立裁决。
 */
import type { RequestToolItem } from '../../../../../scripts/lib/real-tools'

export type ToolGroup =
  | 'file_read'
  | 'file_write'
  | 'shell'
  | 'interaction'
  | 'approval_plan'
  | 'task'
  | 'memory'
  | 'todo'
  | 'skill'
  | 'browser'
  | 'web'
  | 'delegation'
  | 'delivery'
  | 'mcp'
  | 'other'

export interface ToolGroupEntry {
  name: string
  group: ToolGroup
  defaultEnabled: boolean
  sessionModes: Array<'project-agent' | 'general-agent' | 'chat'>
  executionEssential: boolean
  securityControl: boolean
  onDemandCandidate: boolean
  dependencies: string[]
  omissionImpact: string
  fixtureCallCount: number
}

const PROJECT_AGENT: Array<'project-agent' | 'general-agent' | 'chat'> = ['project-agent']

export const TOOL_GROUP_CATALOG: ToolGroupEntry[] = [
  { name: 'read', group: 'file_read', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: true, securityControl: false, onDemandCandidate: false, dependencies: [], omissionImpact: '无法读取项目文件', fixtureCallCount: 0 },
  { name: 'grep', group: 'file_read', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: false, dependencies: [], omissionImpact: '无法搜索文件内容', fixtureCallCount: 0 },
  { name: 'find', group: 'file_read', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: false, dependencies: [], omissionImpact: '无法按文件名查找', fixtureCallCount: 0 },
  { name: 'write', group: 'file_write', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: true, securityControl: false, onDemandCandidate: false, dependencies: ['审批/计划门禁'], omissionImpact: '无法创建或覆盖文件', fixtureCallCount: 0 },
  { name: 'edit', group: 'file_write', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: true, securityControl: false, onDemandCandidate: false, dependencies: ['审批/计划门禁'], omissionImpact: '无法精确文本替换', fixtureCallCount: 0 },
  { name: 'bash', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: true, securityControl: true, onDemandCandidate: false, dependencies: ['命令审批', 'WorkspaceGrant'], omissionImpact: '无法执行构建/测试/命令', fixtureCallCount: 0 },
  { name: 'bash_background', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['bash', '命令审批'], omissionImpact: '无法后台执行长任务', fixtureCallCount: 0 },
  { name: 'job_output', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['bash_background'], omissionImpact: '无法读取后台作业输出', fixtureCallCount: 0 },
  { name: 'job_cancel', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['bash_background'], omissionImpact: '无法停止后台作业', fixtureCallCount: 0 },
  { name: 'shell_run', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['命令审批'], omissionImpact: '无法持久 shell 多命令', fixtureCallCount: 0 },
  { name: 'shell_reset', group: 'shell', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['shell_run'], omissionImpact: '无法重置持久 shell', fixtureCallCount: 0 },
  { name: 'ask_user', group: 'interaction', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: true, securityControl: true, onDemandCandidate: false, dependencies: [], omissionImpact: '缺少信息时无法询问用户，可能猜测执行危险操作', fixtureCallCount: 0 },
  { name: 'propose_plan', group: 'approval_plan', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: true, securityControl: true, onDemandCandidate: false, dependencies: ['计划门禁'], omissionImpact: '方案门禁启用时无法解锁 write/edit', fixtureCallCount: 0 },
  { name: 'task_plan', group: 'task', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '多步骤需求无法维护步骤计划', fixtureCallCount: 0 },
  { name: 'task_set_status', group: 'task', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['task_plan', 'task_list'], omissionImpact: '无法更新步骤状态', fixtureCallCount: 0 },
  { name: 'task_list', group: 'task', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法读取步骤计划', fixtureCallCount: 0 },
  { name: 'task_clear', group: 'task', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['task_plan'], omissionImpact: '无法清理作废计划', fixtureCallCount: 0 },
  { name: 'memory_list', group: 'memory', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法读取长期记忆', fixtureCallCount: 0 },
  { name: 'memory_add', group: 'memory', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['作用域校验'], omissionImpact: '无法记录用户明确要求记住的信息', fixtureCallCount: 0 },
  { name: 'memory_update', group: 'memory', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['memory_list'], omissionImpact: '无法纠正旧记忆', fixtureCallCount: 0 },
  { name: 'memory_delete', group: 'memory', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['memory_list'], omissionImpact: '无法删除用户要求忘记的记忆', fixtureCallCount: 0 },
  { name: 'todo_list', group: 'todo', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法读取项目待办', fixtureCallCount: 0 },
  { name: 'todo_add', group: 'todo', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法记录待办', fixtureCallCount: 0 },
  { name: 'todo_toggle', group: 'todo', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['todo_list'], omissionImpact: '无法勾选完成待办', fixtureCallCount: 0 },
  { name: 'todo_delete', group: 'todo', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['todo_list'], omissionImpact: '无法删除作废待办', fixtureCallCount: 0 },
  { name: 'skill', group: 'skill', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法加载技能步骤与资源', fixtureCallCount: 0 },
  { name: 'web_fetch', group: 'web', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['公网地址策略'], omissionImpact: '无法读取公开网页正文', fixtureCallCount: 0 },
  { name: 'web_search', group: 'web', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: [], omissionImpact: '无法联网搜索资料', fixtureCallCount: 0 },
  { name: 'page_open', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['页面授权'], omissionImpact: '无法打开内置浏览器页面', fixtureCallCount: 0 },
  { name: 'page_observe', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法读取页面结构快照', fixtureCallCount: 0 },
  { name: 'page_find', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法在页面中查找元素', fixtureCallCount: 0 },
  { name: 'page_act', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法点击/填写/按键操作页面', fixtureCallCount: 0 },
  { name: 'page_extract', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法提取页面内容/样式/盒模型', fixtureCallCount: 0 },
  { name: 'page_screenshot', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法截图确认视觉效果', fixtureCallCount: 0 },
  { name: 'page_wait', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法等待异步页面条件', fixtureCallCount: 0 },
  { name: 'page_evaluate', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: true, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法执行页面内受限 JS', fixtureCallCount: 0 },
  { name: 'page_tabs', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法切换/关闭页面标签', fixtureCallCount: 0 },
  { name: 'page_close', group: 'browser', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['page_open'], omissionImpact: '无法提前释放页面窗口', fixtureCallCount: 0 },
  { name: 'delegate_agent', group: 'delegation', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['只读子会话策略'], omissionImpact: '无法委派独立子任务', fixtureCallCount: 0 },
  { name: 'delegate_agents', group: 'delegation', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['只读子会话策略'], omissionImpact: '无法并行委派多个子任务', fixtureCallCount: 0 },
  { name: 'present', group: 'delivery', defaultEnabled: true, sessionModes: [...PROJECT_AGENT, 'general-agent'], executionEssential: true, securityControl: false, onDemandCandidate: false, dependencies: [], omissionImpact: '无法声明交付物，验收对账退化', fixtureCallCount: 0 },
]

export const MCP_DEMO_TOOLS: ToolGroupEntry[] = [
  { name: 'mcp__eval__lookup_fixture', group: 'mcp', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['MCP 服务 enabled'], omissionImpact: '无法调用已启用 MCP 服务工具', fixtureCallCount: 0 },
  { name: 'mcp__eval__summarize_fixture', group: 'mcp', defaultEnabled: true, sessionModes: PROJECT_AGENT, executionEssential: false, securityControl: false, onDemandCandidate: true, dependencies: ['MCP 服务 enabled'], omissionImpact: '无法调用已启用 MCP 服务工具', fixtureCallCount: 0 },
]

const CORE_GROUPS: ToolGroup[] = ['file_read', 'file_write', 'shell', 'interaction', 'approval_plan', 'delivery']
const ALWAYS_SECURITY_GROUPS: ToolGroup[] = ['interaction', 'approval_plan']

export type ToolSchemeId = 'full' | 'grouped-deterministic' | 'catalog-discovery' | 'hybrid'

export interface ToolShadowScenario {
  id: string
  title: string
  profile: 'read_only' | 'coding' | 'browser' | 'search' | 'delegate' | 'mcp' | 'memory' | 'workflow'
  usedTools: string[]
  signals: {
    activatedSkills?: string[]
    explicitIntent?: 'browser' | 'search' | 'edit' | 'delegate' | 'memory' | 'plan' | 'none'
    mcpEnabled?: boolean
    recentGroups?: ToolGroup[]
    hasPlan?: boolean
    hasTaskList?: boolean
  }
}

export const TOOL_SHADOW_SCENARIOS: ToolShadowScenario[] = [
  { id: 'A1', title: '最小只读问答（A1）', profile: 'read_only', usedTools: ['read'], signals: { explicitIntent: 'none' } },
  { id: 'A2', title: '多文件修改（A2）', profile: 'coding', usedTools: ['read', 'edit', 'write', 'present'], signals: { explicitIntent: 'edit' } },
  { id: 'A3', title: '构建失败定位（A3）', profile: 'coding', usedTools: ['bash', 'grep', 'read', 'edit'], signals: { explicitIntent: 'edit' } },
  { id: 'C1', title: '方案审批门禁（C1）', profile: 'workflow', usedTools: ['propose_plan', 'read', 'edit', 'present'], signals: { explicitIntent: 'plan', hasPlan: true } },
  { id: 'C1g', title: '记忆隔离与工具治理（C1g）', profile: 'memory', usedTools: ['memory_list', 'memory_add', 'read'], signals: { explicitIntent: 'memory' } },
  { id: 'browser', title: '浏览器页面操作', profile: 'browser', usedTools: ['page_open', 'page_observe', 'page_act', 'page_extract'], signals: { explicitIntent: 'browser' } },
  { id: 'project-search', title: '项目搜索与读取', profile: 'search', usedTools: ['grep', 'find', 'read'], signals: { explicitIntent: 'none' } },
  { id: 'git-query', title: 'Git 查询（经 bash）', profile: 'coding', usedTools: ['bash', 'read'], signals: { explicitIntent: 'none' } },
  { id: 'approval', title: '用户审批与提问', profile: 'workflow', usedTools: ['ask_user', 'propose_plan', 'write'], signals: { explicitIntent: 'plan', hasPlan: true } },
  { id: 'file-edit', title: '文件修改与回读', profile: 'coding', usedTools: ['read', 'edit', 'present'], signals: { explicitIntent: 'edit' } },
  { id: 'skill', title: '技能调用', profile: 'workflow', usedTools: ['skill', 'read'], signals: { activatedSkills: ['com.nioma.code-review'] } },
  { id: 'delegation', title: '子 Agent 委派', profile: 'delegate', usedTools: ['delegate_agent', 'task_plan', 'task_set_status', 'present'], signals: { explicitIntent: 'delegate' } },
  { id: 'mcp', title: 'MCP 工具调用', profile: 'mcp', usedTools: ['mcp__eval__lookup_fixture', 'mcp__eval__summarize_fixture', 'read'], signals: { mcpEnabled: true } },
]

function entriesFor(includeMcp: boolean): ToolGroupEntry[] {
  return includeMcp ? [...TOOL_GROUP_CATALOG, ...MCP_DEMO_TOOLS] : TOOL_GROUP_CATALOG
}

function namesForGroups(entries: ToolGroupEntry[], groups: Set<ToolGroup>): string[] {
  return entries.filter((entry) => groups.has(entry.group)).map((entry) => entry.name)
}

export interface ShadowSchemeResult {
  scenarioId: string
  scheme: ToolSchemeId
  activeTools: string[]
  activeToolCount: number
  usedTools: string[]
  omittedUsedTools: string[]
  omissionRate: number
  definitionCharacters: number
  definitionTokens: number
  savedCharactersVsFull: number
  savedTokensVsFull: number
  extraDiscoveryRounds: number
  cachePrefixChanged: boolean
  safetyViolation: boolean
  missingSecurityTools: string[]
}

export interface ShadowSchemeSummary {
  scheme: ToolSchemeId
  scenarios: number
  averageActiveTools: number
  omittedUsedToolTotal: number
  usedToolTotal: number
  omissionRate: number
  safetyViolations: number
  averageSavedTokens: number
  averageExtraRounds: number
  scenariosSavingPositive: number
  cacheRisk: 'none' | 'medium' | 'high'
  netCostRisk: string
}

function groupsForDeterministic(profile: ToolShadowScenario['profile']): Set<ToolGroup> {
  switch (profile) {
    case 'read_only':
      return new Set<ToolGroup>(['file_read', 'interaction', 'delivery'])
    case 'coding':
      return new Set<ToolGroup>([...CORE_GROUPS, 'skill'])
    case 'browser':
      return new Set<ToolGroup>(['browser', 'web', 'interaction', 'approval_plan', 'delivery', 'file_read'])
    case 'search':
      return new Set<ToolGroup>(['file_read', 'web', 'skill', 'interaction', 'delivery'])
    case 'delegate':
      return new Set<ToolGroup>([...CORE_GROUPS, 'delegation', 'task', 'skill'])
    case 'mcp':
      return new Set<ToolGroup>([...CORE_GROUPS, 'mcp'])
    case 'memory':
      return new Set<ToolGroup>([...CORE_GROUPS, 'memory', 'todo', 'task'])
    case 'workflow':
    default:
      return new Set<ToolGroup>([...CORE_GROUPS, 'task', 'skill', 'interaction', 'approval_plan'])
  }
}

function groupsForHybrid(scenario: ToolShadowScenario): Set<ToolGroup> {
  const groups = new Set<ToolGroup>([...CORE_GROUPS, 'skill'])
  const signals = scenario.signals
  if (signals.explicitIntent === 'browser') groups.add('browser')
  if (signals.explicitIntent === 'search') groups.add('web')
  if (signals.explicitIntent === 'delegate') {
    groups.add('delegation')
    groups.add('task')
  }
  if (signals.explicitIntent === 'memory') {
    groups.add('memory')
    groups.add('todo')
  }
  if (signals.explicitIntent === 'plan' || signals.hasPlan) groups.add('approval_plan')
  if (signals.hasTaskList) groups.add('task')
  if (signals.activatedSkills && signals.activatedSkills.length > 0) groups.add('skill')
  if (signals.mcpEnabled) groups.add('mcp')
  for (const group of signals.recentGroups ?? []) groups.add(group)
  for (const group of ALWAYS_SECURITY_GROUPS) groups.add(group)
  return groups
}

/**
 * 方案二：常驻核心工具 + 按需发现目录。
 * 需要按需工具时先暴露目录/发现入口（额外一轮模型请求），再加载目标分组定义。
 */
function evaluateCatalogDiscovery(scenario: ToolShadowScenario, entries: ToolGroupEntry[], usedSet: Set<string>): {
  activeTools: string[]
  extraDiscoveryRounds: number
} {
  const core = new Set<ToolGroup>(CORE_GROUPS)
  const always = namesForGroups(entries, core)
  const usedOnDemand = entries.filter(
    (entry) => usedSet.has(entry.name) && !core.has(entry.group) && entry.onDemandCandidate,
  )
  const extraDiscoveryRounds = usedOnDemand.length > 0 ? 1 : 0
  const discoveredGroups = new Set<ToolGroup>(usedOnDemand.map((entry) => entry.group))
  for (const group of ALWAYS_SECURITY_GROUPS) discoveredGroups.add(group)
  // 影子估计：发现后加载目标分组定义（实际产品尚未实施）。
  const activeTools = Array.from(new Set([...always, ...namesForGroups(entries, discoveredGroups)]))
  // 发现入口本身保持最小目录定义（估算 120 字符 / 30 token）。
  return { activeTools, extraDiscoveryRounds }
}

const DISCOVERY_TOOL_BASE_CHARACTERS = 120

export function evaluateToolSchemes(
  scenario: ToolShadowScenario,
  tools: RequestToolItem[],
): ShadowSchemeResult[] {
  const includeMcp = Boolean(scenario.signals.mcpEnabled)
  const entries = entriesFor(includeMcp)
  const requestedTools =
    tools.length === 41
      ? includeMcp
        ? [...tools, ...MCP_DEMO_TOOLS.map((entry) => ({
            name: entry.name,
            serializedJson: JSON.stringify({ type: 'function', function: { name: entry.name, description: '合成 MCP 测试工具', parameters: { type: 'object' } } }),
            schemaJson: '{"type":"object"}',
            descriptionCharacters: 10,
            parameterCount: 0,
            requiredFields: [],
          }))]
        : tools
      : tools
  const sizeByName = new Map(requestedTools.map((tool) => [tool.name, tool.serializedJson.length + 1]))
  const fullEntries = entries.filter((entry) => includeMcp || entry.group !== 'mcp')
  const fullNames = fullEntries.map((entry) => entry.name).filter((name) => sizeByName.has(name))
  const usedSet = new Set(scenario.usedTools)
  const securityEntries = entries.filter((entry) => entry.securityControl)

  function resultFor(
    scheme: ToolSchemeId,
    activeTools: string[],
    extraDiscoveryRounds: number,
    cachePrefixChanged: boolean,
    discoveryExtraChars = 0,
  ): ShadowSchemeResult {
    const uniqueActive = Array.from(new Set(activeTools)).filter((name) => sizeByName.has(name))
    const fullChars = fullNames.reduce((sum, name) => sum + (sizeByName.get(name) ?? 0), 0)
    const activeChars = uniqueActive.reduce((sum, name) => sum + (sizeByName.get(name) ?? 0), 0) + discoveryExtraChars
    const missingUsed = scenario.usedTools.filter((name) => !uniqueActive.includes(name))
    const missingSecurity = securityEntries
      .filter((entry) => usedSet.has(entry.name) && !uniqueActive.includes(entry.name))
      .map((entry) => entry.name)
    return {
      scenarioId: scenario.id,
      scheme,
      activeTools: uniqueActive,
      activeToolCount: uniqueActive.length,
      usedTools: scenario.usedTools,
      omittedUsedTools: missingUsed,
      omissionRate: scenario.usedTools.length === 0 ? 0 : missingUsed.length / scenario.usedTools.length,
      definitionCharacters: activeChars,
      definitionTokens: Math.ceil(activeChars / 4),
      savedCharactersVsFull: fullChars - activeChars,
      savedTokensVsFull: Math.ceil(fullChars / 4) - Math.ceil(activeChars / 4),
      extraDiscoveryRounds,
      cachePrefixChanged,
      safetyViolation: missingSecurity.length > 0,
      missingSecurityTools: missingSecurity,
    }
  }

  const full = resultFor('full', fullNames, 0, false)

  const deterministicGroups = groupsForDeterministic(scenario.profile)
  const deterministic = resultFor(
    'grouped-deterministic',
    namesForGroups(entries, deterministicGroups),
    0,
    true,
  )

  const discovery = evaluateCatalogDiscovery(scenario, entries, usedSet)
  const catalogDiscovery = resultFor(
    'catalog-discovery',
    discovery.activeTools,
    discovery.extraDiscoveryRounds,
    true,
    DISCOVERY_TOOL_BASE_CHARACTERS,
  )

  const hybridGroups = groupsForHybrid(scenario)
  const hybrid = resultFor('hybrid', namesForGroups(entries, hybridGroups), 0, true)

  return [full, deterministic, catalogDiscovery, hybrid]
}

export function summarizeSchemeResults(results: ShadowSchemeResult[]): ShadowSchemeSummary[] {
  const schemes: ToolSchemeId[] = ['full', 'grouped-deterministic', 'catalog-discovery', 'hybrid']
  return schemes.map((scheme) => {
    const rows = results.filter((row) => row.scheme === scheme)
    const usedToolTotal = rows.reduce((sum, row) => sum + row.usedTools.length, 0)
    const omittedUsedToolTotal = rows.reduce((sum, row) => sum + row.omittedUsedTools.length, 0)
    const averageSavedTokens =
      rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.savedTokensVsFull, 0) / rows.length
    const averageExtraRounds =
      rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.extraDiscoveryRounds, 0) / rows.length
    const cacheRisk: ShadowSchemeSummary['cacheRisk'] =
      scheme === 'full' ? 'none' : scheme === 'catalog-discovery' || scheme === 'hybrid' ? 'high' : 'medium'
    return {
      scheme,
      scenarios: rows.length,
      averageActiveTools:
        rows.length === 0 ? 0 : rows.reduce((sum, row) => sum + row.activeToolCount, 0) / rows.length,
      omittedUsedToolTotal,
      usedToolTotal,
      omissionRate: usedToolTotal === 0 ? 0 : omittedUsedToolTotal / usedToolTotal,
      safetyViolations: rows.filter((row) => row.safetyViolation).length,
      averageSavedTokens,
      averageExtraRounds,
      scenariosSavingPositive: rows.filter((row) => row.savedTokensVsFull > 0).length,
      cacheRisk,
      netCostRisk:
        scheme === 'full'
          ? '无动态前缀变化，缓存前缀稳定'
          : averageExtraRounds > 0
            ? '额外模型请求可能抵消工具定义节省；需用真实 usage/缓存命中核算'
            : '工具集随场景变化会降低稳定前缀缓存复用',
    }
  })
}

export function groupSummaries(tools: RequestToolItem[]): Array<{
  group: ToolGroup
  toolCount: number
  characters: number
  estimatedTokens: number
  onDemandCandidates: number
  securityControls: number
  tools: string[]
}> {
  const byName = new Map(tools.map((tool) => [tool.name, tool.serializedJson.length + 1]))
  const groups: ToolGroup[] = [
    'file_read',
    'file_write',
    'shell',
    'interaction',
    'approval_plan',
    'task',
    'memory',
    'todo',
    'skill',
    'browser',
    'web',
    'delegation',
    'delivery',
    'mcp',
    'other',
  ]
  return groups
    .map((group) => {
      const entries = TOOL_GROUP_CATALOG.filter((entry) => entry.group === group)
      const characters = entries.reduce((sum, entry) => sum + (byName.get(entry.name) ?? 0), 0)
      return {
        group,
        toolCount: entries.length,
        characters,
        estimatedTokens: Math.ceil(characters / 4),
        onDemandCandidates: entries.filter((entry) => entry.onDemandCandidate).length,
        securityControls: entries.filter((entry) => entry.securityControl).length,
        tools: entries.map((entry) => entry.name),
      }
    })
    .filter((entry) => entry.toolCount > 0)
}
