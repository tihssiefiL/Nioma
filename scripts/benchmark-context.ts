/**
 * 上下文成本基准（第七轮）：离线、可重复、合成上下文样本 + 真实工具定义。
 *
 * 用法：bun run benchmark:context [--out <dir>] [--out=<dir>]
 *
 * 数据层级：
 * - 工具定义：L3（真实运行时 ToolDefinition → Pi 请求侧序列化），不再使用合成 schema；
 * - 上下文片段（NIOMA.md / 记忆 / 技能目录 / 历史 / 附件）：合成样本，明确标记 synthetic；
 * - Token：chars/4 估算（与 Pi SDK estimateTokens 同口径），不是 provider 真实用量；
 * - 运行时最终请求体（L1）由 scripts/eval-context-runtime.ts 单独观测。
 *
 * 数据安全：不读用户会话、不读项目源码、不启动真实 MCP 服务；输出只含结构化
 * 大小与估算 Token，不包含合成样本正文之外的任何用户内容。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { AgentContext, RuntimeAttachment } from '@nioma/protocol'
import {
  analyzeContext,
  computeShadowBudget,
  type ContextAnalysisResult,
  type ContextHistorySample,
} from '../apps/desktop/src/main/services/context-analysis'
import { readonlyChildToolPolicy } from '../apps/desktop/src/main/services/child-session-policy'
import { parseOutDir } from './lib/cli-out'
import { buildRealToolSet, syntheticMcpTools, toAnalysisToolDefinitions } from './lib/real-tools'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round7'

interface Scenario {
  id: string
  title: string
  mode: 'agent' | 'chat'
  scope?: 'general' | 'project'
  toolsEnabled: boolean
  toolSet: 'none' | 'project' | 'project-readonly' | 'general' | 'project-mcp'
  mcpCount?: number
  context?: AgentContext
  userInput: string
  attachments?: RuntimeAttachment[]
  history?: ContextHistorySample[]
  piSystemExtra?: string
  contextWindow: number
  notes?: string
}

/** Pi SDK 系统提示词默认区段的代表片段（离线合成标记；真实值由运行时观测）。 */
const PI_DEFAULT_SYSTEM_EXTRA = [
  '<tools>',
  '- read: Read a file...',
  '- bash: Execute a shell command...',
  '- edit: Edit a file...',
  '- write: Write a file...',
  'Additional tools may be available.',
  '</tools>',
  '<rules>',
  '- Be concise in your responses',
  '- Show file paths clearly when working with files',
  '</rules>',
  '<docs>',
  'Pi documentation (read only when the user asks about the harness itself...):',
  '- Main documentation: /docs',
  '- Additional docs: /docs',
  '- Examples: /examples',
  '</docs>',
  '<model>',
  'You are powered by deepseek-v4.1-flash (provider: nioma).',
  '</model>',
  '<cwd>',
  '/tmp/project',
  '</cwd>',
].join('\n\n')

function projectContext(
  instructions: string,
  memoryCount: number,
  skillCount: number,
  options: { globalMemory?: number; todos?: number } = {},
): AgentContext {
  const memory = [
    ...Array.from({ length: options.globalMemory ?? 0 }, (_, i) => ({
      id: `g${i}`,
      text: `全局记忆条目 ${i}：用户偏好中文回复与简洁汇报（合成样本）。`,
      source: 'user' as const,
      confidence: 1,
      createdAt: 0,
      updatedAt: 0,
      version: 1,
    })),
    ...Array.from({ length: memoryCount }, (_, i) => ({
      id: `m${i}`,
      text: `项目记忆条目 ${i}：仓库测试用 Bun，不要用 npm（合成样本）。`,
      source: 'user' as const,
      confidence: 1,
      projectId: 'p',
      createdAt: 0,
      updatedAt: 0,
      version: 1,
    })),
  ]
  return {
    projectInstructions: instructions,
    memory,
    todos: Array.from({ length: options.todos ?? 3 }, (_, i) => ({ id: `t${i}`, text: `待办 ${i}`, done: false })),
    tasks: [],
    skills: Array.from({ length: skillCount }, (_, i) => ({
      name: `skill-${i}`,
      description: `技能 ${i} 的触发描述（合成样本，用于演示技能目录体积）。`,
      location: `/skills/skill-${i}/SKILL.md`,
      source: 'user' as const,
    })),
  }
}

function syntheticHistory(turns: number, toolCharsPerTurn: number): ContextHistorySample[] {
  const history: ContextHistorySample[] = []
  for (let i = 0; i < turns; i += 1) {
    history.push({ role: 'user', text: `第 ${i + 1} 轮用户指令（合成样本）：继续推进任务。` })
    history.push({ role: 'assistant', text: `第 ${i + 1} 轮回答（合成样本）：已检查相关文件并给出结论。` })
    history.push({ role: 'toolCall', text: `{"path":"src/file-${i}.ts","offset":1,"limit":80}` })
    if (toolCharsPerTurn > 0) {
      history.push({ role: 'toolResult', text: 'x'.repeat(toolCharsPerTurn) })
    }
  }
  return history
}

function buildScenarios(): Scenario[] {
  const chatDefaultContext: AgentContext = {
    memory: [
      {
        id: 'g1',
        text: '全局记忆：用户偏好中文回复与简洁汇报（合成样本）。',
        source: 'user',
        confidence: 1,
        createdAt: 0,
        updatedAt: 0,
        version: 1,
      },
    ],
  }
  return [
    {
      id: 'CT1',
      title: '全新普通 Chat（最小基线，无记忆无技能），输入“你好”',
      mode: 'chat',
      scope: 'general',
      toolsEnabled: false,
      toolSet: 'none',
      userInput: '你好',
      contextWindow: 128000,
      notes: '最小基线：无记忆、无额外技能、无 MCP',
    },
    {
      id: 'CT1b',
      title: '全新普通 Chat（默认安装配置：1 条全局记忆），输入“你好”',
      mode: 'chat',
      scope: 'general',
      toolsEnabled: false,
      toolSet: 'none',
      context: chatDefaultContext,
      userInput: '你好',
      contextWindow: 128000,
      notes: '默认安装配置基线（Chat 工具关闭，记忆仍按现有产品行为注入）',
    },
    {
      id: 'CT2',
      title: '全新空项目 Agent（最小基线），输入“你好”',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      userInput: '你好',
      contextWindow: 128000,
      notes: '最小基线：空项目、无记忆、无技能、无 MCP；工具为真实注册集合',
    },
    {
      id: 'CT2b',
      title: '全新项目 Agent（默认安装配置：1 条全局记忆 + 1 个技能），输入“你好”',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: { ...projectContext('', 0, 1, { globalMemory: 1 }), projectInstructions: undefined },
      userInput: '你好',
      contextWindow: 128000,
      notes: '默认安装配置基线',
    },
    {
      id: 'CT3',
      title: '带 NIOMA.md + AGENTS.md 的 TypeScript 项目',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('本仓库用 Bun 跑测试；遵循 AGENTS.md 的目录与验证约定。'.repeat(6), 4, 2),
      userInput: '修复 build 脚本',
      contextWindow: 128000,
    },
    {
      id: 'CT4',
      title: '多个技能的项目（12 个技能目录条目）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 12),
      userInput: '做一个页面',
      contextWindow: 128000,
    },
    {
      id: 'CT5',
      title: '大量长期记忆的项目（60 条）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 60, 2),
      userInput: '继续',
      contextWindow: 128000,
    },
    {
      id: 'CT6',
      title: '启用多个 MCP 工具的项目（24 个本地合成 MCP 测试工具）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project-mcp',
      mcpCount: 24,
      context: projectContext('项目说明。', 2, 2),
      userInput: '查一下数据',
      contextWindow: 128000,
      notes: '离线压力样本：MCP schema 为合成测试工具，真实本地 MCP 服务观测见 context-runtime',
    },
    {
      id: 'CT7',
      title: '20 轮历史会话',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '继续',
      history: syntheticHistory(20, 1200),
      contextWindow: 128000,
    },
    {
      id: 'CT8',
      title: '100 轮历史会话',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '继续',
      history: syntheticHistory(100, 1200),
      contextWindow: 128000,
    },
    {
      id: 'CT9',
      title: '大型文件读取与重复读取',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '再读一次那个大文件',
      history: syntheticHistory(4, 40_000),
      contextWindow: 128000,
    },
    {
      id: 'CT10',
      title: '大量 bash 输出与测试日志',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '看看测试日志',
      history: syntheticHistory(6, 12_000),
      contextWindow: 128000,
    },
    {
      id: 'CT11',
      title: '多轮代码修改及 Diff',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '继续修改',
      history: syntheticHistory(12, 5000),
      contextWindow: 128000,
    },
    {
      id: 'CT12',
      title: '带附件及文件引用（含图片附件）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: {
        ...projectContext('项目说明。', 2, 2),
        sessionFiles: [{ path: 'docs/spec.md', kind: 'file', content: 'x'.repeat(6000), truncated: false }],
        referencePaths: [{ kind: 'dir', path: '/tmp/refs' }],
      },
      attachments: [
        {
          id: 'att-text',
          name: 'notes.txt',
          kind: 'text',
          mimeType: 'text/plain',
          size: 1000,
          createdAt: 0,
          path: '/tmp/attachments/notes.txt',
          text: 'y'.repeat(1000),
        },
        {
          id: 'att-image',
          name: 'mock.png',
          kind: 'image',
          mimeType: 'image/png',
          size: 2048,
          createdAt: 0,
          path: '/tmp/attachments/mock.png',
        },
      ] as RuntimeAttachment[],
      userInput: '按引用实现',
      contextWindow: 128000,
    },
    {
      id: 'CT13',
      title: '上下文压缩前后对照（含历史压缩摘要）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project',
      context: projectContext('项目说明。', 2, 2),
      userInput: '继续',
      history: [
        ...syntheticHistory(2, 3000),
        { role: 'compactionSummary', text: '## Goal\n（合成压缩摘要样本，600 字符）'.padEnd(600, '·') },
      ],
      contextWindow: 128000,
    },
    {
      id: 'CT14',
      title: '只读子 Agent 上下文（真实只读工具策略）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      toolSet: 'project-readonly',
      context: projectContext('子会话说明（与父同源的 NIOMA.md 注入）。', 2, 2),
      userInput: '子任务：跑一次验收',
      contextWindow: 128000,
      notes: '实际工具集合按 readonlyChildToolPolicy 过滤',
    },
    {
      id: 'CT15',
      title: '通用助手与项目 Agent 对照（真实通用工具集合）',
      mode: 'agent',
      scope: 'general',
      toolsEnabled: true,
      toolSet: 'general',
      context: {
        skills: [{ name: 'demo', description: '通用技能', location: '/s/SKILL.md', source: 'user' }],
      },
      userInput: '帮我打开 example.com',
      contextWindow: 128000,
    },
  ]
}

interface ToolSetResolution {
  tools: ReturnType<typeof buildRealToolSet>['tools']
  registeredCount: number
  effectiveNames: string[]
  level: 'L3-real-runtime-definition'
  mcpSource: 'none' | 'synthetic-local-fixture'
}

const toolSetCache = new Map<string, ToolSetResolution>()

function resolveToolSet(scenario: Scenario): ToolSetResolution {
  const cacheKey = `${scenario.toolSet}:${scenario.mcpCount ?? 0}`
  const cached = toolSetCache.get(cacheKey)
  if (cached) return cached
  let resolution: ToolSetResolution
  if (scenario.toolSet === 'none') {
    resolution = {
      tools: [],
      registeredCount: 0,
      effectiveNames: [],
      level: 'L3-real-runtime-definition',
      mcpSource: 'none',
    }
  } else {
    const options =
      scenario.toolSet === 'general'
        ? { scope: 'general' as const }
        : scenario.toolSet === 'project-readonly'
          ? { scope: 'project' as const, toolPolicy: readonlyChildToolPolicy() }
          : { scope: 'project' as const }
    const set = buildRealToolSet(options)
    const tools = [...set.tools]
    if (scenario.toolSet === 'project-mcp' && (scenario.mcpCount ?? 0) > 0) {
      tools.push(...syntheticMcpTools(scenario.mcpCount ?? 0))
    }
    resolution = {
      tools,
      registeredCount: set.registered.length,
      effectiveNames: [...set.effectiveNames, ...tools.slice(set.effectiveNames.length).map((tool) => tool.name)],
      level: 'L3-real-runtime-definition',
      mcpSource: scenario.toolSet === 'project-mcp' ? 'synthetic-local-fixture' : 'none',
    }
  }
  toolSetCache.set(cacheKey, resolution)
  return resolution
}

interface ScenarioReport {
  id: string
  title: string
  mode: string
  scope: string
  toolsEnabled: boolean
  contextWindow: number
  measurementLevel: {
    tools: 'L3-real-runtime-definition'
    context: 'synthetic-offline-fixture'
    tokens: 'estimated-chars/4'
    mcpSource: 'none' | 'synthetic-local-fixture'
  }
  dataKind: 'measured-definition-size' | 'estimated-context-size'
  toolCount: number
  toolEffectiveNames: string[]
  systemPromptEstimatedTokens: number
  toolDefinitionEstimatedTokens: number
  mcpToolEstimatedTokens: number
  skillCatalogTokens: number
  memoryTokens: number
  historyTokens: number
  currentTurnContextTokens: number
  currentUserTextTokens: number
  baseFixedCostEstimatedTokens: number
  sessionConfigCostTokens: number
  historyDynamicCostTokens: number
  currentTurnCostTokens: number
  protocolOverheadCostTokens: number
  unknownEstimatedTokens: number
  fixedCostEstimatedTokens: number
  fixedCostDefinition: string
  currentUserEstimatedTokens: number
  totalEstimatedTokens: number
  unifiedEstimateTokens: number
  tokenBoundaryDeltaTokens: number
  characterConservationExact: boolean
  compactionTriggerTokens: number
  shadow: {
    availableInputBudget: number
    requiredTokens: number
    dynamicTokens: number
    budgetInsufficient: boolean
    shortfallTokens: number
  }
  duplicateGroups: string[]
  notes?: string
  sections: Array<{
    sectionId: string
    partition: string
    itemCount: number
    characterCount: number
    estimatedTokens: number
    tier: 'A' | 'B' | 'C'
    isRequiredConstraint: boolean
    allowsTrimming: boolean
    syntheticEquivalent: boolean
  }>
}

function runScenario(scenario: Scenario): ScenarioReport {
  const toolSet = resolveToolSet(scenario)
  const analysis: ContextAnalysisResult = analyzeContext({
    scenarioId: scenario.id,
    mode: scenario.mode,
    scope: scenario.scope,
    toolsEnabled: scenario.toolsEnabled,
    planApproval: scenario.mode === 'agent' && scenario.scope !== 'general',
    context: scenario.context,
    userInput: scenario.userInput,
    attachments: scenario.attachments,
    history: scenario.history,
    toolDefinitions: scenario.toolsEnabled ? toAnalysisToolDefinitions(toolSet.tools) : [],
    mcpToolNames: new Set(toolSet.tools.filter((tool) => tool.name.startsWith('mcp__')).map((tool) => tool.name)),
    piSystemExtra: PI_DEFAULT_SYSTEM_EXTRA,
  })
  const shadow = computeShadowBudget(analysis, scenario.contextWindow)
  const of = (id: string) => analysis.sections.find((section) => section.sectionId === id)?.estimatedTokens ?? 0
  const toolDefinitionEstimatedTokens =
    of('builtin_tools') + of('mcp_tools')
  return {
    id: scenario.id,
    title: scenario.title,
    mode: scenario.mode,
    scope: analysis.scope,
    toolsEnabled: scenario.toolsEnabled,
    contextWindow: scenario.contextWindow,
    measurementLevel: {
      tools: toolSet.level,
      context: 'synthetic-offline-fixture',
      tokens: 'estimated-chars/4',
      mcpSource: toolSet.mcpSource,
    },
    dataKind: 'estimated-context-size',
    toolCount: scenario.toolsEnabled ? toolSet.effectiveNames.length : 0,
    toolEffectiveNames: scenario.toolsEnabled ? toolSet.effectiveNames : [],
    systemPromptEstimatedTokens: analysis.systemPromptEstimatedTokens,
    toolDefinitionEstimatedTokens,
    mcpToolEstimatedTokens: of('mcp_tools'),
    skillCatalogTokens: of('skill_catalog'),
    memoryTokens: of('global_memory') + of('project_memory') + of('session_memory') + of('memory_protocol'),
    historyTokens: analysis.historyDynamicCostTokens,
    currentTurnContextTokens:
      analysis.currentTurnCostTokens -
      of('current_user') -
      of('turn_protocol_overhead'),
    currentUserTextTokens: of('current_user'),
    baseFixedCostEstimatedTokens: analysis.baseFixedCostEstimatedTokens,
    sessionConfigCostTokens: analysis.sessionConfigCostTokens,
    historyDynamicCostTokens: analysis.historyDynamicCostTokens,
    currentTurnCostTokens: analysis.currentTurnCostTokens,
    protocolOverheadCostTokens: analysis.protocolOverheadCostTokens,
    unknownEstimatedTokens: analysis.unknownEstimatedTokens,
    fixedCostEstimatedTokens: analysis.fixedCostEstimatedTokens,
    fixedCostDefinition: analysis.fixedCostDefinition,
    currentUserEstimatedTokens: analysis.currentUserEstimatedTokens,
    totalEstimatedTokens: analysis.totalEstimatedTokens,
    unifiedEstimateTokens: analysis.unifiedEstimateTokens,
    tokenBoundaryDeltaTokens: analysis.tokenBoundaryDeltaTokens,
    characterConservationExact: analysis.characterConservation.exact,
    compactionTriggerTokens: shadow.compactionTriggerTokens,
    shadow: {
      availableInputBudget: shadow.availableInputBudget,
      requiredTokens: shadow.requiredTokens,
      dynamicTokens: shadow.dynamicTokens,
      budgetInsufficient: shadow.budgetInsufficient,
      shortfallTokens: shadow.shortfallTokens,
    },
    duplicateGroups: analysis.duplicateGroups,
    notes: scenario.notes,
    sections: analysis.sections
      .filter((section) => section.characterCount > 0)
      .map((section) => ({
        sectionId: section.sectionId,
        partition: section.partition,
        itemCount: section.itemCount,
        characterCount: section.characterCount,
        estimatedTokens: section.estimatedTokens,
        tier: shadow.decisions.find((decision) => decision.sectionId === section.sectionId)?.tier ?? 'C',
        isRequiredConstraint: section.isRequiredConstraint,
        allowsTrimming: section.allowsTrimming,
        syntheticEquivalent: section.syntheticEquivalent,
      })),
  }
}

function toMarkdown(reports: ScenarioReport[], meta: Record<string, unknown>): string {
  const lines: string[] = [
    '# 上下文成本基准（第七轮：真实工具定义 + 合成上下文样本）',
    '',
    '## 元数据',
    '',
    `- Git：${String((meta.git as { head?: string })?.head ?? 'unknown')}（dirty=${String((meta.git as { dirty?: boolean })?.dirty)}）`,
    `- 生成时间：${String(meta.finishedAt ?? '')}`,
    `- 工具定义层级：L3（真实运行时 ToolDefinition → Pi 请求侧序列化）`,
    `- 上下文数据：synthetic-offline-fixture（合成样本，不读用户项目）`,
    `- Token 口径：${String(meta.tokenMethod ?? 'chars/4')}（估算值，不是 provider 真实用量）`,
    `- 模型/渠道：离线基准不调用模型；真实模型验证单独记录`,
    `- 任务集版本：context-baseline-v2（CT1–CT15 + CT1b/CT2b 配置基线）`,
    `- 测量样本数：${reports.length}`,
    `- 不可观测项：${String((meta.notObserved as string[] | undefined)?.join('；') ?? '')}`,
    '',
    '> 第六轮合成工具 schema 已全部替换为真实工具定义；本页数字仍为估算与合成上下文，',
    '> 不能当作 provider 实际 Token 或产品真实节省。',
    '',
    '| 场景 | 模式 | 工具数 | 系统提示词 | 工具定义 | MCP | 技能目录 | 记忆 | 历史 | 本轮动态 | 基础固定成本 | 总会话配置 | 总估算 | 压缩触发阈值 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const r of reports) {
    lines.push(
      `| ${r.id} ${r.title} | ${r.mode}/${r.scope} | ${r.toolCount} | ${r.systemPromptEstimatedTokens} | ${r.toolDefinitionEstimatedTokens} | ${r.mcpToolEstimatedTokens} | ${r.skillCatalogTokens} | ${r.memoryTokens} | ${r.historyTokens} | ${r.currentTurnContextTokens + r.currentUserTextTokens} | ${r.baseFixedCostEstimatedTokens} | ${r.sessionConfigCostTokens} | ${r.totalEstimatedTokens} | ${r.compactionTriggerTokens} |`,
    )
  }
  lines.push('')
  lines.push('## 口径说明')
  lines.push('')
  lines.push(`- 固定成本定义：${reports[0]?.fixedCostDefinition ?? ''}`)
  lines.push('- 互斥分区：base_fixed / tool_definition / session_config / history_dynamic / current_turn_dynamic / protocol_overhead / unknown。')
  lines.push('- 分区 Token 为各区段 `ceil(chars/4)` 之和；与整段 `ceil(totalChars/4)` 的边界差见 `tokenBoundaryDeltaTokens`（JSON）。')
  lines.push('- 图片附件按 Pi `ESTIMATED_IMAGE_CHARS=4800` 等效字符估算，标记 `syntheticEquivalent`。')
  lines.push('')
  lines.push('## 各场景区段明细')
  for (const r of reports) {
    lines.push('', `### ${r.id} ${r.title}`, '')
    lines.push('| 区段 | 分区 | 数量 | 字符数 | 估算Token | 优先级 | 必要 | 可裁剪 |')
    lines.push('| --- | --- | ---: | ---: | ---: | --- | --- | --- |')
    for (const s of r.sections) {
      lines.push(
        `| ${s.sectionId} | ${s.partition} | ${s.itemCount} | ${s.characterCount} | ${s.estimatedTokens} | ${s.tier} | ${s.isRequiredConstraint ? '是' : '否'} | ${s.allowsTrimming ? '是' : '否'} |`,
      )
    }
    if (r.duplicateGroups.length > 0) {
      lines.push('', `疑似重复注入：${r.duplicateGroups.join('；')}`)
    }
    if (r.notes) lines.push('', `备注：${r.notes}`)
  }
  lines.push('')
  lines.push('## 明确未观测的阶段')
  for (const item of (meta.notObserved as string[] | undefined) ?? []) lines.push(`- ${item}`)
  return lines.join('\n') + '\n'
}

function readGitHead(): { head: string; dirty: boolean } {
  try {
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' })
    return { head: head || 'unknown', dirty: status.trim().length > 0 }
  } catch {
    return { head: 'unknown', dirty: false }
  }
}

function main(): void {
  const startedAt = new Date().toISOString()
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })

  const reports = buildScenarios().map(runScenario)
  const git = readGitHead()
  const meta = {
    version: 2,
    round: 7,
    git,
    startedAt,
    finishedAt: new Date().toISOString(),
    toolMeasurementLevel: 'L3-real-runtime-definition',
    contextData: 'synthetic-offline-fixture',
    tokenMethod: 'chars/4 (pi-estimateTokens-parity)',
    model: 'not-run (offline benchmark)',
    provider: null,
    taskSetVersion: 'context-baseline-v2',
    sampleCount: reports.length,
    outDir,
    notObserved: [
      'Provider 实际请求体与缓存口径（需 context-runtime 观测或真实 usage）',
      '模型专用 tokenizer 与 chars/4 的差异',
      '历史消息之间的 Provider 角色/工具包装开销',
      '图片附件的真实多模态 Token（仅按 Pi 等效字符估算）',
      'CT6 离线 MCP 为合成测试工具，真实本地 MCP 服务观测见 context-runtime',
    ],
  }
  writeFileSync(
    join(outDir, 'context-baseline.json'),
    JSON.stringify({ meta, scenarios: reports }, null, 2),
  )
  writeFileSync(join(outDir, 'context-baseline.md'), toMarkdown(reports, meta))
  console.log(`WROTE ${outDir}/context-baseline.json + context-baseline.md (${reports.length} scenarios)`)
}

main()
