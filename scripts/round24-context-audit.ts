/**
 * Round 24 离线上下文对照脚本（不调用真实模型，不写任何用户数据）。
 *
 * 输出：10 个场景的上下文组成、工具 Schema 稳定性/可用性、工具渐进式加载
 * 方案比较、优化前后估算对照（全部标注为本地估算，不是 Provider 真实节省）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildSystemPreambleSections, buildTurnPromptParts } from '../apps/desktop/src/main/services/prompt-context'
import { computeContextUsage, preambleSourceOf } from '../apps/desktop/src/main/services/context-usage'
import { buildRealToolSet, syntheticMcpTools, toAnalysisToolDefinitions } from './lib/real-tools'
import { TOOL_COPY_OVERRIDES } from '../apps/desktop/src/main/services/tool-model-copy'
import { analyzeContext } from '../apps/desktop/src/main/services/context-analysis'
import { buildRealToolCatalog } from '../apps/desktop/src/main/services/real-tool-definitions'
import { readonlyChildToolPolicy, projectScopeToolPolicy } from '../apps/desktop/src/main/services/child-session-policy'
import { resolveChildRoleConfig } from '../apps/desktop/src/main/services/child-session-policy'
import {
  evaluateToolSchemes,
  groupSummaries,
  summarizeSchemeResults,
  TOOL_SHADOW_SCENARIOS,
} from '../apps/desktop/src/main/services/tool-group-shadow'
import { formatTaskContinuityReminder } from '../apps/desktop/src/main/services/prompt-context'

const OLD_TOOL_DESCRIPTIONS: Record<string, string> = {
  memory_list:
    '读取当前会话可见的长期记忆（全局、本会话及适用的项目条目）。用户问“你记得什么”“我的偏好”“之前说过的约定”时必须先调用本工具再回答，不要凭猜测作答。',
  memory_update: '修改一条已有记忆的文本。先用 memory_list 取得 id；用户纠正了旧结论时改写原条目，不要新增相互冲突的记忆。',
  todo_list: '读取当前项目待办清单。用户问「有什么待办」「还剩什么没做」时必须先调用，不要猜测。',
  todo_add:
    '往当前项目待办加一条。用户说“记个待办”“提醒我后面做 X”“把这几步列一下”时使用；一条待办只描述一件事，完成后同步用 todo_toggle 勾选。',
  task_plan: '建立当前对话步骤计划（覆盖旧计划）。3 个以上可独立验证步骤用；单步/问答不建。首步自动进行中。',
}

interface ScenarioDef {
  id: string
  label: string
  context: Record<string, unknown>
  userInput: string
  history: Array<Record<string, unknown>>
  toolOptions?: Parameters<typeof buildRealToolSet>[0]
  extraMcpTools?: number
  agentRole?: 'main' | 'child'
  attachmentsText?: string
  skillResult?: boolean
  delegatedResult?: boolean
}

const memoryItems = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `mem-${i}`,
    text: `合成项目记忆 ${i}：使用 Bun 运行测试并保持提交信息简洁`,
    source: 'user' as const,
    confidence: 1,
    projectId: 'proj-round24',
    createdAt: 1,
    updatedAt: 1 + i,
    version: 1,
  }))

const scenarios: ScenarioDef[] = [
  {
    id: 'simple_qa',
    label: '简单问答',
    context: {},
    userInput: '解释这个仓库的文件结构',
    history: [],
  },
  {
    id: 'single_file_fix',
    label: '单文件代码修复',
    context: {
      projectInstructions: 'NIOMA.md：只修改允许范围内文件；必须运行测试。',
      tasks: [{ id: 't1', sessionId: 's', text: '修复 discount 计算', status: 'in_progress', order: 0, createdAt: 1, updatedAt: 1 }],
    },
    userInput: '修复 src/discount.ts 的折扣计算并运行测试',
    history: [
      { role: 'user', content: '修复 src/discount.ts 的折扣计算并运行测试' },
    ],
  },
  {
    id: 'multi_file_change',
    label: '多文件代码修改',
    context: {
      projectInstructions: 'NIOMA.md：提交前运行 bun run check。',
      memory: memoryItems(8),
      todos: [
        { id: 'd1', text: '更新类型定义', done: false, createdAt: 1, updatedAt: 1 },
        { id: 'd2', text: '补充测试', done: true, createdAt: 1, updatedAt: 1 },
      ],
      tasks: [
        { id: 's1', sessionId: 's', text: '读取源码', status: 'completed', order: 0, createdAt: 1, updatedAt: 1 },
        { id: 's2', sessionId: 's', text: '修改两个文件', status: 'in_progress', order: 1, createdAt: 1, updatedAt: 1 },
        { id: 's3', sessionId: 's', text: '运行验证', status: 'pending', order: 2, createdAt: 1, updatedAt: 1 },
      ],
      skills: [{ name: 'weekly-report', description: '生成中文周报', source: 'builtin', location: '/skills/weekly-report/SKILL.md' }],
      pluginConfigs: [{ pluginId: 'com.nioma.weekly-report', pluginName: '周报助手', entries: [{ key: 'days', title: '统计天数', value: 7 }] }],
    },
    userInput: '把多文件重构拆成步骤并完成修改',
    history: [
      { role: 'user', content: '把多文件重构拆成步骤并完成修改' },
      { role: 'assistant', content: '我先读取相关模块。' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/a.ts' }) } }],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'export const a = 1\n'.repeat(20) },
    ],
  },
  {
    id: 'long_history',
    label: '长历史会话（100 轮）',
    context: { projectInstructions: 'NIOMA.md：保持向后兼容。', memory: memoryItems(6) },
    userInput: '继续上一轮的重构',
    history: Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i + 1} 轮消息：讨论模块 ${i % 7} 的接口兼容性。`,
    })),
  },
  {
    id: 'heavy_tool_output',
    label: '大量工具输出（含重复读取）',
    context: { projectInstructions: 'NIOMA.md：错误证据必须保留。' },
    userInput: '检查构建失败原因',
    history: [
      { role: 'user', content: '检查构建失败原因' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/log.ts' }) } }],
      },
      { role: 'tool', tool_call_id: 'r1', content: '构建日志内容：'.repeat(400) },
      { role: 'tool', tool_call_id: 'r1', content: '构建日志内容：'.repeat(400) },
      { role: 'tool', tool_call_id: 'r1', content: '构建日志内容：'.repeat(400) },
    ],
  },
  {
    id: 'skill_task',
    label: '技能任务（技能目录 + 已加载技能正文）',
    context: {
      skills: [
        { name: 'weekly-report', description: '读取 Git 提交并生成中文周报', source: 'builtin', location: '/skills/weekly-report/SKILL.md' },
        { name: 'code-review', description: '按六个维度审查代码改动', source: 'builtin', location: '/skills/code-review/SKILL.md' },
        { name: 'dev-workitem-schedule', description: '把提交整理成研发云工作项 Excel', source: 'builtin', location: '/skills/dev/SKILL.md' },
      ],
    },
    userInput: '生成本周周报',
    history: [
      { role: 'user', content: '生成本周周报' },
      {
        role: 'assistant',
        tool_calls: [{ id: 'sk', type: 'function', function: { name: 'skill', arguments: JSON.stringify({ name: 'weekly-report' }) } }],
      },
      { role: 'tool', tool_call_id: 'sk', content: '# 技能：weekly-report\n\n步骤一：读取指定日期范围内提交。\n步骤二：按三类整理。' },
    ],
  },
  {
    id: 'many_mcp',
    label: 'MCP 工具较多的任务（12 个合成 MCP 工具）',
    context: {},
    userInput: '查询项目数据并汇总',
    history: [],
    extraMcpTools: 12,
  },
  {
    id: 'multi_turn_followup',
    label: '多轮追加需求（含引用约束）',
    context: {
      projectInstructions: 'NIOMA.md：追加需求不得破坏已有功能。',
      selectedQuotes: [{ text: '原始需求：返回新数组且不修改原数组', role: 'user', turnNumber: 1 }],
      tasks: [
        { id: 'f1', sessionId: 's', text: '保留原有接口', status: 'completed', order: 0, createdAt: 1, updatedAt: 1, goal: '原有需求 + 追加需求：返回项深隔离' },
        { id: 'f2', sessionId: 's', text: '实现返回项深隔离', status: 'in_progress', order: 1, createdAt: 1, updatedAt: 1 },
      ],
    },
    userInput: '追加：返回项也必须深隔离；旧的“只返回浅拷贝”要求作废',
    history: [
      { role: 'user', content: '原始需求：返回新数组且不修改原数组' },
      { role: 'assistant', content: '已实现 filter 返回新数组，并运行测试通过。' },
    ],
  },
  {
    id: 'memory_recall',
    label: '长期记忆召回（项目记忆 50 条，有界 Top-K）',
    context: { memory: memoryItems(50) },
    userInput: '这个项目用哪个运行时跑测试？',
    history: [],
  },
  {
    id: 'multi_agent',
    label: '多 Agent 协作（子 Agent 上下文 + 委派结果）',
    context: { projectInstructions: 'NIOMA.md：子任务只读分析，父 Agent 汇总写入。' },
    userInput: '汇总三个子 Agent 的独立分析并生成报告',
    history: [
      { role: 'user', content: '汇总三个子 Agent 的独立分析并生成报告' },
      {
        role: 'assistant',
        tool_calls: [
          { id: 'd1', type: 'function', function: { name: 'delegate_agents', arguments: JSON.stringify({ tasks: [{ task: '分析模块 A' }] }) } },
        ],
      },
      { role: 'tool', tool_call_id: 'd1', content: '子 Agent 返回：模块 A 共有 3 处风险。' },
    ],
  },
]

function makePayload(
  scenario: ScenarioDef,
  preamble: string,
  turnFull: string,
  toolSet: { tools: Array<{ serializedJson: string }> },
  contextFiles?: Array<{ path: string; content: string }>,
) {
  const system = [
    'You are a coding assistant running inside pi.',
    '<tools>\n- read: Read file\n</tools>',
    '<rules>\n- Be concise\n</rules>',
    '<docs>\nPi docs path\n</docs>',
    `<addendum>\n${preamble}\n</addendum>`,
    ...(contextFiles ?? []).map(
      (file) => `<project_context>\n<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n</project_context>`,
    ),
    '<model>\nmodel-offline-estimate\n</model>',
    '<cwd>\n/proj\n</cwd>',
  ].join('\n')
  return {
    model: 'mock-offline',
    stream: false,
    system,
    tools: toolSet.tools.map((tool) => JSON.parse(tool.serializedJson)),
    messages: [
      ...scenario.history,
      { role: 'user', content: turnFull },
    ],
  }
}

function buildScenario(scenario: ScenarioDef) {
  const startedAt = performance.now()
  const context = scenario.context as never
  const toolOptions = scenario.toolOptions ?? {}
  const toolSet = buildRealToolSet(toolOptions)
  const tools = scenario.extraMcpTools
    ? [...toolSet.tools, ...syntheticMcpTools(scenario.extraMcpTools)]
    : toolSet.tools
  const preambleParts = buildSystemPreambleSections(context, 'agent', false, undefined, {
    toolNames: new Set(toolSet.effectiveNames),
  })
  const preamble = preambleParts.map((part) => part.text).join('\n\n')
  const turnParts = buildTurnPromptParts(context, scenario.userInput, 'agent')
  const contextFiles =
    scenario.id === 'single_file_fix' || scenario.id === 'multi_file_change'
      ? [{ path: '/proj/AGENTS.md', content: 'AGENTS.md：遵循仓库约定，运行相关测试。' }]
      : []
  const payload = makePayload(scenario, preamble, turnParts.full, { tools }, contextFiles)
  const basis = {
    preambleParts,
    turnParts,
    piSystemKnown: true,
    agentRole: scenario.agentRole ?? ('main' as const),
    contextFiles,
    skillNames: [] as string[],
  }
  const usage = computeContextUsage(payload, basis, { requestId: 1 })
  const buildMs = performance.now() - startedAt
  const tokensOf = (source: string) =>
    usage.entries.filter((entry) => entry.source === source).reduce((sum, entry) => sum + entry.estimatedTokens, 0)
  // 优化前估算：把被精简掉的重复工具描述加回序列化工具 Schema。
  let removedDescriptionChars = 0
  for (const tool of tools) {
    const old = OLD_TOOL_DESCRIPTIONS[tool.name]
    if (!old) continue
    const current = TOOL_COPY_OVERRIDES[tool.name]?.description
    if (current && current !== old) removedDescriptionChars += old.length - current.length
  }
  // 稳定前缀（连续）：从第一个“不保证稳定”的段落/条目开始截断。
  // 优化前顺序：动态段（记忆/待办/步骤计划）之后是技能/插件/状态工具规则；
  // 优化后顺序：状态工具规则与插件/角色提前到动态段之前。
  const dynamicLabels = new Set(['长期记忆', '项目待办', '会话步骤计划'])
  const oldOrderRank = (part: (typeof preambleParts)[number], index: number): number => {
    if (dynamicLabels.has(part.label)) return 60
    if (part.label === '技能目录') return 70
    if (part.label === '插件配置注入') return 71
    if (part.label === '会话状态工具规则') return 90
    return index * 0.01
  }
  const oldOrdered = preambleParts
    .map((part, index) => ({ part, rank: oldOrderRank(part, index) }))
    .sort((a, b) => a.rank - b.rank)
    .map((item) => item.part)
  const isStableSection = (part: (typeof preambleParts)[number]) => preambleSourceOf(part).stablePrefix
  let beforePrefixChars = 0
  for (const part of oldOrdered) {
    if (!isStableSection(part)) break
    beforePrefixChars += part.text.length
  }
  let afterPrefixChars = 0
  for (const part of preambleParts) {
    if (!isStableSection(part)) break
    afterPrefixChars += part.text.length
  }
  const mcpTokens = Math.ceil(removedDescriptionChars / 4)
  const baselineTotal = usage.totals.estimatedTokens + mcpTokens
  return {
    id: scenario.id,
    label: scenario.label,
    tools: {
      count: tools.length,
      schemaCharacters: tools.reduce((sum, tool) => sum + tool.serializedJson.length, 0),
      schemaEstimatedTokens: tokensOf('tool_schema') + mcpTokens,
      names: toolSet.effectiveNames,
    },
    estimatedTokens: {
      total: usage.totals.estimatedTokens,
      systemFixed: tokensOf('system_prompt'),
      dynamicRules: tokensOf('dynamic_rules'),
      toolSchema: tokensOf('tool_schema'),
      projectRules:
        tokensOf('project_rules') +
        tokensOf('agents_md'),
      skillIndex: tokensOf('skill_index'),
      activeSkillBody: tokensOf('active_skill_body'),
      longTermMemory: tokensOf('long_term_memory'),
      sessionSummary: tokensOf('session_summary'),
      userHistory: tokensOf('user_history'),
      assistantHistory: tokensOf('assistant_history'),
      toolCallsResults: tokensOf('tool_calls_results'),
      currentUserTask: tokensOf('current_user_task'),
      multiAgentContext: tokensOf('multi_agent_context'),
      protocolOverhead: tokensOf('protocol_overhead'),
      unknown: tokensOf('unknown'),
    },
    characters: usage.totals.characters,
    duplicateInjection: usage.duplicates,
    stablePrefix: {
      afterCharacters: afterPrefixChars,
      beforeCharacters: beforePrefixChars,
      afterEstimatedTokens: Math.ceil(afterPrefixChars / 4),
      beforeEstimatedTokens: Math.ceil(beforePrefixChars / 4),
      entryIds: usage.stablePrefix.entryIds,
    },
    contextBuildMs: Number(buildMs.toFixed(3)),
    before: {
      totalEstimatedTokens: baselineTotal,
      toolSchemaEstimatedTokens: tokensOf('tool_schema') + mcpTokens,
      stablePrefixCharacters: beforePrefixChars,
    },
    after: {
      totalEstimatedTokens: usage.totals.estimatedTokens,
      toolSchemaEstimatedTokens: tokensOf('tool_schema'),
      stablePrefixCharacters: afterPrefixChars,
    },
    note: '所有 Token 均为本地 chars/4 保守估算，不是 Provider 真实 tokenizer 用量；未调用真实模型。',
  }
}

const scenarioResults = scenarios.map((scenario) => buildScenario(scenario))

// 工具可用性/方案比较（离线）
const availability = [
  ['project-agent', buildRealToolCatalog({ mode: 'agent', scope: 'project' }).effective.map((t) => t.name)],
  ['general-agent', buildRealToolCatalog({ mode: 'agent', scope: 'general' }).effective.map((t) => t.name)],
  ['chat', buildRealToolCatalog({ mode: 'chat', scope: 'project' }).effective.map((t) => t.name)],
  ['readonly-project', buildRealToolCatalog({ mode: 'agent', scope: 'project', toolPolicy: projectScopeToolPolicy([{ source: 'project', mode: 'read' }]) }).effective.map((t) => t.name)],
  ['child-explore', buildRealToolCatalog({ toolPolicy: resolveChildRoleConfig({ taskRole: 'explore', policy: { writeScope: 'project-write' } }).toolPolicy }).effective.map((t) => t.name)],
  ['child-implement', buildRealToolCatalog({ toolPolicy: resolveChildRoleConfig({ taskRole: 'implement', policy: { writeScope: 'project-write' } }).toolPolicy }).effective.map((t) => t.name)],
].map(([label, names]) => ({
  label,
  toolCount: (names as string[]).length,
  tools: names as string[],
  schemaTokens: buildRealToolSet({}).tools.filter((t) => (names as string[]).includes(t.name)).reduce((sum, t) => sum + Math.ceil(t.serializedJson.length / 4), 0),
}))

const scenarioDefs = TOOL_SHADOW_SCENARIOS.map((s) => ({ id: s.id, title: s.title, profile: s.profile }))
const realTools = buildRealToolSet().tools
const toolSchemeResults = TOOL_SHADOW_SCENARIOS.flatMap((item) => evaluateToolSchemes(item, realTools))
const toolSchemeSummary = summarizeSchemeResults(toolSchemeResults)
const groups = groupSummaries(realTools)
const mcpTools = syntheticMcpTools(24)
const catalogGroups = groupSummaries([...realTools, ...mcpTools])

const output = {
  generatedAt: new Date().toISOString(),
  round: 24,
  realModelCalls: 0,
  methodology: {
    tokenEstimate: 'ceil(chars/4) 本地保守估算（与 Pi estimateTokens 同口径），不是 Provider 真实用量',
    providerActual: '未调用真实模型，Provider usage 不可用',
    redaction: '仅记录字符/字节/估算与来源标识，不保存正文、源码或凭据',
  },
  scenarios: scenarioResults,
  availability,
  toolProgressiveLoading: {
    groups,
    groupsWithMcpDemo: catalogGroups.filter((g) => g.group === 'mcp'),
    scenarioDefs,
    schemes: toolSchemeSummary,
    notes: [
      '方案A：按会话模式/能力静态裁剪（已实施：通用/对话/只读/子角色/审批门禁），无需额外模型往返，缓存稳定，存在误裁剪风险但规则确定性高。',
      '方案B：核心工具常驻 + 低频工具按需发现（离线评估显示额外 0–1 轮发现往返，MCP 较多场景节省 Schema Token 最多，但发现成功率与 Provider 兼容性需要真实评测验证）。',
      '第一阶段只实施方案A中有明确证据的低风险裁剪；方案B先离线设计与验证，不直接全量替换。',
    ],
  },
  memoryAndCompaction: {
    capabilityAudit: [
      '跨会话召回：项目/全局记忆按可信 viewer 注入；已有 memory-scope-consistency 测试',
      '重启后召回：MemoryStore 从持久化文件重载；本轮新增合成项目记忆重启召回测试',
      '跨项目隔离：visibleMemories/contextMemories 只返回全局+当前项目+当前会话；本轮新增隔离测试',
      '冲突与纠正：reconcileConflicts + invalidatedAt/supersededBy；已有 memory-inference 测试',
      '删除后失效：remove 后 contextMemories 不再返回；本轮新增删除测试',
      '压缩后关键需求：<task-continuity> 保留目标/未完成步骤；本轮补充 blocked 原因保留；compaction-guard 拦截空摘要',
      '多 Agent 记忆边界：子会话只继承全局+当前项目记忆，不继承父会话私有记忆，scopeOnly 不做查询相关性过滤',
    ],
    gaps: [
      '缺少时间衰减/过期策略（当前只有运行级权限 TTL，长期记忆无时间过期）',
      '冲突收敛只覆盖“同一主语+单一简单取值”，长文本冲突需用户确认',
      '压缩摘要语义保真度只能结构化校验（非空/非脚手架），未做事实级自动核对',
      '跨Provider tokenizer 精确计数只能在真实评测环境中观测',
    ],
    keyFactRetention: {
      before: { goal: true, openSteps: true, blockedReason: false },
      after: { goal: true, openSteps: true, blockedReason: Boolean(formatTaskContinuityReminder([
        { id: 's', sessionId: 'sess', text: '验证', status: 'blocked', blockReason: '等待环境', order: 0, createdAt: 1, updatedAt: 1 },
      ])?.includes('原因：等待环境')) },
    },
  },
  diagnosticsMemory: {
    note: '诊断结构只保存尺寸与来源标识；不保留内容。timeline 每次请求新增 contextUsage 元数据（约 1–4KB JSON）。',
  },
}

const outDir = process.argv[2] ?? resolve('../Nioma-doc/research/agent-eval/round24')
mkdirSync(outDir, { recursive: true })
writeFileSync(resolve(outDir, 'offline-comparison.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({ scenarios: scenarioResults.map((s) => ({ id: s.id, total: s.after.totalEstimatedTokens, before: s.before.totalEstimatedTokens, stableBefore: s.before.stablePrefixCharacters, stableAfter: s.after.stablePrefixCharacters, dup: s.duplicateInjection.characters })), schemes: toolSchemeSummary }, null, 2))
