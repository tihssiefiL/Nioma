/**
 * 上下文成本基准（第六轮 P1）：离线、可重复、合成数据。
 *
 * 用法：bun run benchmark:context [--out <dir>]
 *
 * 数据安全：所有输入都是本文件内置的合成样本，不读用户会话、不读项目源码、
 * 不启动真实 MCP 服务；输出只含结构化大小与估算 Token。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AgentContext, RuntimeAttachment } from '@nioma/protocol'
import {
  analyzeContext,
  computeShadowBudget,
  type ContextAnalysisResult,
  type ContextHistorySample,
} from '../apps/desktop/src/main/services/context-analysis'
import { estimateTokensFromText } from '../apps/desktop/src/main/services/context-analysis'

interface Scenario {
  id: string
  title: string
  mode: 'agent' | 'chat'
  scope?: 'general' | 'project'
  toolsEnabled: boolean
  context?: AgentContext
  userInput: string
  attachments?: RuntimeAttachment[]
  history?: ContextHistorySample[]
  toolCount?: number
  mcpToolCount?: number
  piSystemExtra?: string
  contextWindow: number
}

const BUILTIN_TOOL_NAMES = [
  'read', 'grep', 'find', 'write', 'edit', 'bash', 'ask_user', 'skill', 'web_fetch', 'web_search',
  'page_open', 'page_observe', 'page_find', 'page_act', 'page_extract', 'page_screenshot', 'page_wait',
  'page_evaluate', 'page_tabs', 'page_close', 'memory_list', 'memory_add', 'memory_update', 'memory_delete',
  'todo_list', 'todo_add', 'todo_toggle', 'todo_delete', 'task_plan', 'task_set_status', 'task_list',
  'task_clear', 'delegate_agent', 'delegate_agents', 'propose_plan', 'present', 'bash_background',
  'job_output', 'job_cancel', 'shell_run', 'shell_reset',
]

/** 合成工具 schema：与真实 ToolDefinition.parameters 同量级（数百字符）。 */
function syntheticToolSchema(name: string): string {
  return JSON.stringify({
    type: 'object',
    properties: {
      path: { type: 'string', description: `${name} 的目标路径` },
      content: { type: 'string', description: `${name} 的内容参数` },
    },
    required: ['path'],
    additionalProperties: false,
    $schema: 'http://json-schema.org/draft-07/schema#',
  })
}

/** Pi SDK 系统提示词默认区段的代表片段（结构按已安装 1.10.0 buildSystemPromptSections 核对）。 */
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

function projectContext(instructions: string, memoryCount: number, skillCount: number): AgentContext {
  return {
    projectInstructions: instructions,
    memory: Array.from({ length: memoryCount }, (_, i) => ({
      id: `m${i}`,
      text: `记忆条目 ${i}：用户与项目的稳定偏好（合成样本）。`,
      source: 'user' as const,
      confidence: 1,
      projectId: 'p',
      createdAt: 0,
      updatedAt: 0,
      version: 1,
    })),
    todos: Array.from({ length: 3 }, (_, i) => ({ id: `t${i}`, text: `待办 ${i}`, done: false })),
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
  for (let i = 0; i < turns; i++) {
    history.push({ role: 'user', text: `第 ${i + 1} 轮用户指令（合成样本）：继续推进任务。` })
    history.push({ role: 'assistant', text: `第 ${i + 1} 轮回答（合成样本）：已检查相关文件并给出结论。` })
    if (toolCharsPerTurn > 0) {
      history.push({ role: 'toolResult', text: 'x'.repeat(toolCharsPerTurn) })
    }
  }
  return history
}

function buildScenarios(): Scenario[] {
  const chatContext: AgentContext = {
    memory: [
      { id: 'g1', text: '用户偏好中文回复（全局记忆合成样本）。', source: 'user', confidence: 1, createdAt: 0, updatedAt: 0, version: 1 },
    ],
  }
  const scenarios: Scenario[] = [
    { id: 'CT1', title: '全新普通 Chat，仅输入“你好”', mode: 'chat', scope: 'general', toolsEnabled: false, context: chatContext, userInput: '你好', contextWindow: 128000 },
    { id: 'CT2', title: '全新空项目 Agent', mode: 'agent', toolsEnabled: true, userInput: '你好', toolCount: BUILTIN_TOOL_NAMES.length, contextWindow: 128000 },
    { id: 'CT3', title: '带 NIOMA.md + AGENTS.md 的 TypeScript 项目', mode: 'agent', toolsEnabled: true, context: projectContext('本仓库用 Bun 跑测试；遵循 AGENTS.md 的目录与验证约定。'.repeat(6), 4, 2), userInput: '修复 build 脚本', toolCount: BUILTIN_TOOL_NAMES.length, contextWindow: 128000 },
    { id: 'CT4', title: '多个技能的项目', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 12), userInput: '做一个页面', toolCount: BUILTIN_TOOL_NAMES.length, contextWindow: 128000 },
    { id: 'CT5', title: '大量长期记忆的项目', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 60, 2), userInput: '继续', toolCount: BUILTIN_TOOL_NAMES.length, contextWindow: 128000 },
    { id: 'CT6', title: '启用多个 MCP 工具的项目', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '查一下数据', toolCount: BUILTIN_TOOL_NAMES.length, mcpToolCount: 24, contextWindow: 128000 },
    { id: 'CT7', title: '20 轮历史会话', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '继续', toolCount: BUILTIN_TOOL_NAMES.length, history: syntheticHistory(20, 1200), contextWindow: 128000 },
    { id: 'CT8', title: '100 轮历史会话', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '继续', toolCount: BUILTIN_TOOL_NAMES.length, history: syntheticHistory(100, 1200), contextWindow: 128000 },
    { id: 'CT9', title: '大型文件读取与重复读取', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '再读一次那个大文件', toolCount: BUILTIN_TOOL_NAMES.length, history: syntheticHistory(4, 40_000), contextWindow: 128000 },
    { id: 'CT10', title: '大量 bash 输出与测试日志', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '看看测试日志', toolCount: BUILTIN_TOOL_NAMES.length, history: syntheticHistory(6, 12_000), contextWindow: 128000 },
    { id: 'CT11', title: '多轮代码修改及 Diff', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '继续修改', toolCount: BUILTIN_TOOL_NAMES.length, history: syntheticHistory(12, 5000), contextWindow: 128000 },
    { id: 'CT12', title: '带附件及文件引用', mode: 'agent', toolsEnabled: true, context: { ...projectContext('项目说明。', 2, 2), sessionFiles: [{ path: 'docs/spec.md', kind: 'file', content: 'x'.repeat(6000), truncated: false }], referencePaths: [{ kind: 'dir', path: '/tmp/refs' }] } as unknown as AgentContext, userInput: '按引用实现', toolCount: BUILTIN_TOOL_NAMES.length, contextWindow: 128000 },
    { id: 'CT13', title: '上下文压缩前后对照（合成摘要）', mode: 'agent', toolsEnabled: true, context: projectContext('项目说明。', 2, 2), userInput: '继续', toolCount: BUILTIN_TOOL_NAMES.length, history: [...syntheticHistory(2, 3000), { role: 'assistant', text: '## Goal\n（合成压缩摘要样本，600 字符）'.padEnd(600, '·') }], contextWindow: 128000 },
    { id: 'CT14', title: '父 Agent 与子 Agent 上下文对照', mode: 'agent', toolsEnabled: true, context: projectContext('子会话说明（与父同源的 NIOMA.md 注入）。', 2, 2), userInput: '子任务：跑一次验收', toolCount: 12, contextWindow: 128000 },
    { id: 'CT15', title: '通用助手与项目 Agent 对照', mode: 'agent', scope: 'general', toolsEnabled: true, context: { skills: [{ name: 'demo', description: '通用技能', location: '/s/SKILL.md', source: 'user' }] } as unknown as AgentContext, userInput: '帮我打开 example.com', toolCount: 16, contextWindow: 128000 },
  ]
  return scenarios
}

function toolsFor(scenario: Scenario): Array<{ name: string; schemaJson: string }> {
  const tools: Array<{ name: string; schemaJson: string }> = []
  const realNames = new Set(['read', 'bash', 'edit', 'write'])
  for (const name of realNames) {
    tools.push({ name, schemaJson: syntheticToolSchema(name) })
  }
  if (scenario.toolCount) {
    for (const name of BUILTIN_TOOL_NAMES) {
      if (realNames.has(name)) continue
      tools.push({ name, schemaJson: syntheticToolSchema(name) })
    }
  }
  if (scenario.mcpToolCount) {
    for (let i = 0; i < scenario.mcpToolCount; i++) {
      tools.push({ name: `mcp__server${Math.floor(i / 8)}__tool${i}`, schemaJson: syntheticToolSchema(`mcp${i}`) })
    }
  }
  if (scenario.id === 'CT14') {
    return tools.slice(0, 12)
  }
  if (scenario.id === 'CT15') {
    return tools.slice(0, 16)
  }
  return tools
}

function mcpNamesFor(scenario: Scenario): Set<string> {
  const names = new Set<string>()
  if (scenario.mcpToolCount) {
    for (let i = 0; i < scenario.mcpToolCount; i++) {
      names.add(`mcp__server${Math.floor(i / 8)}__tool${i}`)
    }
  }
  return names
}

interface ScenarioReport {
  id: string
  title: string
  mode: string
  scope: string
  toolsEnabled: boolean
  contextWindow: number
  systemPromptEstimatedTokens: number
  builtinToolsTokens: number
  mcpToolsTokens: number
  skillCatalogTokens: number
  memoryTokens: number
  historyTokens: number
  currentUserTokens: number
  fixedCostEstimatedTokens: number
  totalEstimatedTokens: number
  compactionTriggerTokens: number
  shadow: { availableInputBudget: number; requiredTokens: number; dynamicTokens: number }
  duplicateGroups: string[]
  sections: Array<{
    sectionId: string
    itemCount: number
    characterCount: number
    estimatedTokens: number
    tier: 'A' | 'B' | 'C'
    isRequiredConstraint: boolean
    allowsTrimming: boolean
  }>
}

function runScenario(scenario: Scenario): ScenarioReport {
  const tools = toolsFor(scenario)
  const analysis: ContextAnalysisResult = analyzeContext({
    scenarioId: scenario.id,
    mode: scenario.mode,
    scope: scenario.scope,
    toolsEnabled: scenario.toolsEnabled,
    context: scenario.context,
    userInput: scenario.userInput,
    attachments: scenario.attachments,
    history: scenario.history,
    toolDefinitions: tools,
    mcpToolNames: mcpNamesFor(scenario),
    piSystemExtra: PI_DEFAULT_SYSTEM_EXTRA,
  })
  const shadow = computeShadowBudget(analysis, scenario.contextWindow)
  const of = (id: string) => analysis.sections.find((s) => s.sectionId === id)?.estimatedTokens ?? 0
  return {
    id: scenario.id,
    title: scenario.title,
    mode: scenario.mode,
    scope: analysis.scope,
    toolsEnabled: scenario.toolsEnabled,
    contextWindow: scenario.contextWindow,
    systemPromptEstimatedTokens: analysis.systemPromptEstimatedTokens,
    builtinToolsTokens: of('builtin_tools'),
    mcpToolsTokens: of('mcp_tools'),
    skillCatalogTokens: of('skill_catalog'),
    memoryTokens:
      of('global_memory') + of('project_memory') + of('session_memory'),
    historyTokens: analysis.sections
      .filter((s) => s.sectionId.startsWith('history_'))
      .reduce((sum, s) => sum + s.estimatedTokens, 0),
    currentUserTokens: analysis.currentUserEstimatedTokens,
    fixedCostEstimatedTokens: analysis.fixedCostEstimatedTokens,
    totalEstimatedTokens: analysis.totalEstimatedTokens,
    compactionTriggerTokens: shadow.compactionTriggerTokens,
    shadow: {
      availableInputBudget: shadow.availableInputBudget,
      requiredTokens: shadow.requiredTokens,
      dynamicTokens: shadow.dynamicTokens,
    },
    duplicateGroups: analysis.duplicateGroups,
    sections: analysis.sections
      .filter((s) => s.characterCount > 0)
      .map((s) => ({
        sectionId: s.sectionId,
        itemCount: s.itemCount,
        characterCount: s.characterCount,
        estimatedTokens: s.estimatedTokens,
        tier: (shadow.decisions.find((d) => d.sectionId === s.sectionId)?.tier ?? 'B'),
        isRequiredConstraint: s.isRequiredConstraint,
        allowsTrimming: s.allowsTrimming,
      })),
  }
}

function toMarkdown(reports: ScenarioReport[]): string {
  const lines: string[] = [
    '# 上下文成本基准（离线合成数据）',
    '',
    '所有 Token 都是 chars/4 估算（与 Pi SDK estimateTokens 同口径），不是 provider 真实用量。',
    '工具 schema 中 read/bash/edit/write 使用真实 Pi SDK 工具（本基准以合成 schema 代表，体量级一致），其余为合成 schema。',
    '',
    '| 场景 | 模式 | 系统提示词 | 内置工具 | MCP | 技能目录 | 记忆 | 历史 | 本轮输入 | 固定成本 | 总估算 | 压缩触发阈值 |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const r of reports) {
    lines.push(
      `| ${r.id} ${r.title} | ${r.mode}/${r.scope} | ${r.systemPromptEstimatedTokens} | ${r.builtinToolsTokens} | ${r.mcpToolsTokens} | ${r.skillCatalogTokens} | ${r.memoryTokens} | ${r.historyTokens} | ${r.currentUserTokens} | ${r.fixedCostEstimatedTokens} | ${r.totalEstimatedTokens} | ${r.compactionTriggerTokens} |`,
    )
  }
  lines.push('')
  lines.push('## 各场景区段明细')
  for (const r of reports) {
    lines.push('', `### ${r.id} ${r.title}`, '')
    lines.push('| 区段 | 数量 | 字符数 | 估算Token | 优先级 | 必要 | 可裁剪 |')
    lines.push('| --- | ---: | ---: | ---: | --- | --- | --- |')
    for (const s of r.sections) {
      lines.push(
        `| ${s.sectionId} | ${s.itemCount} | ${s.characterCount} | ${s.estimatedTokens} | ${s.tier} | ${s.isRequiredConstraint ? '是' : '否'} | ${s.allowsTrimming ? '是' : '否'} |`,
      )
    }
    if (r.duplicateGroups.length > 0) {
      lines.push('', `疑似重复注入：${r.duplicateGroups.join('；')}`)
    }
  }
  lines.push('')
  lines.push('## 明确未观测的阶段')
  lines.push('- Pi SDK 组装后的最终 system message（需要真实会话截取核对）')
  lines.push('- provider 端实际请求体与缓存口径（cacheRead/cacheWrite 需真实 usage）')
  lines.push('- 真实压缩摘要体积（需触发真实压缩）')
  return lines.join('\n') + '\n'
}

function main(): void {
  const outArg = process.argv.find((arg) => arg.startsWith('--out'))
  const outDir = resolve(outArg ? outArg.split('=')[1] ?? outArg.split(' ')[1] ?? 'research/agent-eval/round6' : 'research/agent-eval/round6')
  mkdirSync(outDir, { recursive: true })

  const reports = buildScenarios().map(runScenario)
  writeFileSync(join(outDir, 'context-baseline.json'), JSON.stringify(reports, null, 2))
  writeFileSync(join(outDir, 'context-baseline.md'), toMarkdown(reports))
  console.log(`WROTE ${outDir}/context-baseline.json + context-baseline.md (${reports.length} scenarios)`)
}

main()
