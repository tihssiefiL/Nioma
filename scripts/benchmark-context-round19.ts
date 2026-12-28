/**
 * 第十九轮：上下文构成清单、Token 成本基准与动态预算测量。
 *
 * 数据口径：
 * - 工具定义：真实 buildRealToolSet（生产 ToolDefinition → 请求侧序列化）；
 * - 系统提示/记忆/技能/项目规则：真实 buildSystemPreamble + buildTurnContext；
 * - 历史消息/工具输出/压缩摘要：合成样本（明确标注 synthetic）；
 * - Token：ceil(chars/4) 估算（与 Pi estimateTokens 同口径），不是 Provider 真实 usage；
 * - 未调用真实模型、未读真实用户数据。
 * 用法：bun run scripts/benchmark-context-round19.ts [--out <dir>]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentContext, RuntimeAttachment } from '@nioma/protocol'
import { analyzeContext, type ContextAnalysisResult, type ContextHistorySample } from '../apps/desktop/src/main/services/context-analysis'
import { CONTEXT_WINDOWS, planContextBudget } from '../apps/desktop/src/main/services/context-budget'
import { visibleMemories } from '../apps/desktop/src/main/services/memory-scope'
import { selectMemoriesForInjection } from '../apps/desktop/src/main/services/memory-retrieval'
import { buildRealToolSet, toAnalysisToolDefinitions } from './lib/real-tools'
import { parseOutDir } from './lib/cli-out'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round19'
const EMPTY_PI_EXTRA = [
  '<tools>',
  '- read: Read a file...',
  '- bash: Execute a shell command...',
  '</tools>',
  '<rules>',
  '- Be concise in your responses',
  '- Show file paths clearly when working with files',
  '</rules>',
  '<cwd>',
  '/tmp/project',
  '</cwd>',
].join('\n\n')

function historyTurns(turns: number, toolChars = 0): ContextHistorySample[] {
  const history: ContextHistorySample[] = []
  for (let i = 0; i < turns; i += 1) {
    history.push({ role: 'user', text: `第 ${i + 1} 轮用户指令（合成）：继续推进任务` })
    history.push({ role: 'assistant', text: `第 ${i + 1} 轮回答（合成）：已检查并给出结论` })
    history.push({ role: 'toolCall', text: '{"path":"src/file.ts","offset":1,"limit":80}' })
    history.push({ role: 'toolResult', text: toolChars > 0 ? 'x'.repeat(toolChars) : '读取成功（合成工具输出 120 字符）'.repeat(2) })
  }
  return history
}

function compactionHistory(cycles: number, recentTurns: number): ContextHistorySample[] {
  const history: ContextHistorySample[] = []
  for (let i = 0; i < cycles; i += 1) {
    history.push({
      role: 'compactionSummary',
      text: `第 ${i + 1} 次压缩摘要（合成）：保留目标、约束、未完成任务与未解决错误。`,
    })
  }
  history.push(...historyTurns(recentTurns))
  return history
}

function projectContext(memoryCount: number, skillCount: number, options: { tasks?: number; todos?: number; instructions?: string } = {}): AgentContext {
  return {
    projectInstructions: options.instructions ?? '# 项目规则\n使用 Bun；测试用 bun test；修改后运行全量检查。',
    memory: Array.from({ length: memoryCount }, (_, i) => ({
      id: `mem-${i}`,
      text: `合成项目记忆 ${i}：项目约束、技术栈与代码风格说明（用于演示上下文成本）。`,
      source: 'user' as const,
      confidence: 1,
      projectId: 'p1',
      createdAt: 1,
      updatedAt: 1 + i,
      version: 1,
    })),
    todos: Array.from({ length: options.todos ?? 3 }, (_, i) => ({
      id: `todo-${i}`,
      text: `待办事项 ${i}`,
      done: false,
      createdAt: 1,
      updatedAt: 1,
    })),
    tasks: Array.from({ length: options.tasks ?? 0 }, (_, i) => ({
      id: `task-${i}`,
      sessionId: 's1',
      text: `步骤 ${i + 1}：完成模块 ${i + 1} 的实现与验证`,
      status: (i === 0 ? 'in_progress' : i < 2 ? 'completed' : 'pending') as 'in_progress' | 'completed' | 'pending',
      order: i,
      createdAt: 1,
      updatedAt: 1,
      goal: '完成多文件开发任务（合成目标）',
    })),
    skills: Array.from({ length: skillCount }, (_, i) => ({
      name: `skill-${i}`,
      description: `技能 ${i} 的触发说明（合成样本，用于演示技能目录体积）。`,
      location: `/skills/skill-${i}/SKILL.md`,
      source: 'builtin' as const,
    })),
  }
}

interface ScenarioDef {
  id: string
  title: string
  mode: 'agent' | 'chat'
  scope: 'project' | 'general'
  toolsEnabled: boolean
  toolMode?: 'auto' | 'off'
  context: AgentContext
  userInput: string
  history: ContextHistorySample[]
  attachments?: RuntimeAttachment[]
  contextWindow: number
  notes: string
}

function makeScenarios(): ScenarioDef[] {
  const fileAttachment = (path: string, chars: number): RuntimeAttachment => ({
    id: `att-${path}`,
    kind: 'text',
    name: path.split('/').pop() ?? path,
    mimeType: 'text/plain',
    size: chars,
    path,
    text: 'x'.repeat(chars),
  })
  return [
    {
      id: 'C0',
      title: '空项目首次对话',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: { projectInstructions: '', memory: [], todos: [], tasks: [], skills: [] },
      userInput: '你好，介绍一下你能做什么。',
      history: [],
      contextWindow: 128000,
      notes: '空项目、无历史、无记忆/技能/计划',
    },
    {
      id: 'C1',
      title: '普通 Chat',
      mode: 'chat',
      scope: 'project',
      toolsEnabled: false,
      context: { projectInstructions: '', memory: [], todos: [], tasks: [], skills: [] },
      userInput: '解释一下什么是闭包。',
      history: [],
      contextWindow: 128000,
      notes: '纯对话模式，无工具定义',
    },
    {
      id: 'C2',
      title: '普通 Agent 问答',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(2, 1, { tasks: 0, todos: 1 }),
      userInput: '这个项目用什么包管理器？',
      history: historyTurns(1),
      contextWindow: 128000,
      notes: '单轮问答，少量项目上下文',
    },
    {
      id: 'C3',
      title: '单文件修改',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(4, 2, { tasks: 2, todos: 2 }),
      userInput: '修改 src/main.ts 里的启动逻辑并验证。',
      history: historyTurns(2),
      attachments: [fileAttachment('src/main.ts', 800)],
      contextWindow: 128000,
      notes: '单文件附件 + 2 步计划',
    },
    {
      id: 'C4',
      title: '多文件开发任务',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(8, 4, { tasks: 8, todos: 4 }),
      userInput: '完成登录模块、补测试与文档，并运行完整检查。',
      history: historyTurns(6),
      attachments: [fileAttachment('src/auth.ts', 1200), fileAttachment('src/session.ts', 1200), fileAttachment('tests/auth.test.ts', 1200)],
      contextWindow: 128000,
      notes: '多文件附件 + 8 步计划 + 少量历史',
    },
    ...[20, 50, 100, 200].map(
      (turns): ScenarioDef => ({
        id: `C${turns}`,
        title: `${turns} 轮会话`,
        mode: 'agent',
        scope: 'project',
        toolsEnabled: true,
        context: projectContext(6, 3, { tasks: 4, todos: 3 }),
        userInput: `继续第 ${turns + 1} 轮对话。`,
        history: historyTurns(turns),
        contextWindow: 128000,
        notes: '线性历史消息，未压缩（用于展示增长趋势）',
      }),
    ),
    {
      id: 'C-LONGTOOL',
      title: '大量工具输出',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(6, 3, { tasks: 4 }),
      userInput: '继续检查测试失败原因。',
      history: historyTurns(4, 12000),
      contextWindow: 128000,
      notes: '每轮 12,000 字符工具结果（合成，未走 spill 截断前口径）',
    },
    {
      id: 'C-COMPACT',
      title: '多次上下文压缩',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(6, 3, { tasks: 6 }),
      userInput: '压缩后继续未完成任务。',
      history: compactionHistory(5, 4),
      contextWindow: 128000,
      notes: '5 次压缩摘要 + 最近 4 轮历史（合成）',
    },
    {
      id: 'C-MULTIAGENT',
      title: '多 Agent 并发（2 个子 Agent 同配置）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(6, 3, { tasks: 4 }),
      userInput: '并行推进两个独立子任务。',
      history: historyTurns(10),
      contextWindow: 128000,
      notes: '单 Agent 请求口径；并发 2 子 Agent 时按 2×单请求估算总量（不含父上下文）',
    },
    {
      id: 'C-MEM500',
      title: '大量项目记忆（500 条，基线全量注入）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(500, 2, { tasks: 4 }),
      userInput: '这个项目怎么运行测试？',
      history: historyTurns(2),
      contextWindow: 128000,
      notes: '第十九轮前全量注入口径',
    },
    {
      id: 'C-SKILL100',
      title: '大量已安装技能（100 个）',
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: projectContext(6, 100, { tasks: 4 }),
      userInput: '按项目规范继续开发。',
      history: historyTurns(2),
      contextWindow: 128000,
      notes: '100 个技能目录描述',
    },
  ]
}

function analyzeScenario(scenario: ScenarioDef, contextOverride?: AgentContext): ContextAnalysisResult {
  const tools = scenario.toolsEnabled
    ? buildRealToolSet({ scope: scenario.scope, mode: scenario.mode, tools: scenario.toolMode ?? 'auto' })
    : { tools: [] }
  return analyzeContext({
    scenarioId: scenario.id,
    mode: scenario.mode,
    scope: scenario.scope,
    toolsEnabled: scenario.toolsEnabled,
    context: contextOverride ?? scenario.context,
    userInput: scenario.userInput,
    ...(scenario.attachments ? { attachments: scenario.attachments } : {}),
    piSystemExtra: EMPTY_PI_EXTRA,
    history: scenario.history,
    toolDefinitions: toAnalysisToolDefinitions(tools.tools as never),
  })
}

function tokensByCategory(analysis: ContextAnalysisResult): Record<string, number> {
  const sum = (predicate: (sectionId: string, partition: string) => boolean): number =>
    analysis.sections
      .filter((section) => predicate(section.sectionId, section.partition))
      .reduce((total, section) => total + section.estimatedTokens, 0)
  return {
    systemPrompt: analysis.systemPromptEstimatedTokens,
    toolSchema: sum((_, partition) => partition === 'tool_definition'),
    projectRules: sum((id) => id === 'project_instructions'),
    longTermMemory: sum((id) => ['global_memory', 'project_memory', 'session_memory', 'memory_protocol'].includes(id)),
    taskPlan: sum((id) => id === 'session_tasks'),
    history: sum((_, partition) => partition === 'history_dynamic'),
    toolResults: sum((id) => id === 'history_tool_results'),
    compactSummary: sum((id) => id === 'history_compaction_summary'),
    skills: sum((id) => id === 'skill_catalog'),
    currentUserAndTurn: sum((_, partition) => partition === 'current_turn_dynamic'),
    otherDynamic: sum((id) => ['todos', 'plugin_configs'].includes(id)),
  }
}

function buildMemoryDataset(size: number): { items: AgentContext['memory']; query: string } {
  const topics = [
    '窗口标题栏图标使用 SVG',
    '侧栏宽度默认为 260 像素',
    '通知静音音量为 0.35',
    '编辑器光标使用竖线样式',
    'Markdown 预览启用 GFM 表格',
    '滚动条隐藏模式在 3 秒后触发',
    '菜单支持方向键导航',
    '终端字体大小为 13',
    '快捷键 Ctrl+K 打开命令面板',
    '上传附件限制单个 20 MB',
  ]
  const items: AgentContext['memory'] = [
    {
      id: 'core-bun',
      text: '项目使用 Bun 管理依赖并运行测试',
      source: 'user',
      confidence: 1,
      projectId: 'p1',
      confirmedAt: 100,
      createdAt: 1,
      updatedAt: 100,
      version: 1,
    },
    {
      id: 'core-zh',
      text: '始终使用中文回复并先给结论',
      source: 'user',
      confidence: 1,
      confirmedAt: 100,
      createdAt: 1,
      updatedAt: 100,
      version: 1,
    },
    {
      id: 'core-react',
      text: '前端框架使用 React 19',
      source: 'user',
      confidence: 1,
      projectId: 'p1',
      confirmedAt: 100,
      createdAt: 1,
      updatedAt: 100,
      version: 1,
    },
  ]
  for (let i = items.length; i < size; i += 1) {
    const topic = topics[i % topics.length]!
    items.push({
      id: `mem-${size}-${i}`,
      text: `${topic}（合成填充记忆 ${size}-${i}）`,
      source: i % 3 === 0 ? 'inferred' : 'user',
      confidence: i % 3 === 0 ? 0.6 : 1,
      ...(i % 2 === 0 ? { projectId: 'p1' } : {}),
      createdAt: 1,
      updatedAt: 10 + (i % 50),
      version: 1,
    })
  }
  return { items, query: '这个项目用 Bun 还是 npm 跑测试？前端框架是什么？' }
}

function main(): void {
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })

  const scenarios = makeScenarios()
  const results = scenarios.map((scenario) => {
    const analysis = analyzeScenario(scenario)
    const categories = tokensByCategory(analysis)
    const budget = planContextBudget(analysis, scenario.contextWindow)
    return {
      id: scenario.id,
      title: scenario.title,
      notes: scenario.notes,
      mode: scenario.mode,
      scope: scenario.scope,
      toolsEnabled: scenario.toolsEnabled,
      contextWindow: scenario.contextWindow,
      tokenEstimation: analysis.tokenEstimationMethod,
      totals: {
        totalEstimatedTokens: analysis.totalEstimatedTokens,
        systemPromptEstimatedTokens: analysis.systemPromptEstimatedTokens,
        toolDefinitionsTokens: categories.toolSchema,
        historyDynamicTokens: analysis.historyDynamicCostTokens,
        sessionConfigTokens: analysis.sessionConfigCostTokens,
        currentTurnTokens: analysis.currentTurnCostTokens,
      },
      categories,
      budget: {
        outputReserveTokens: budget.outputReserveTokens,
        availableInputBudget: budget.availableInputBudget,
        protectedTokens: budget.protectedTokens,
        managedTokens: budget.managedTokens,
        fits: budget.fits,
        overBudget: budget.overBudget,
        shortfallTokens: budget.shortfallTokens,
      },
    }
  })

  // 记忆注入优化前后对比（真实选择函数 + 真实上下文分析）
  const memoryComparison = [100, 500, 1000].map((size) => {
    const { items, query } = buildMemoryDataset(size)
    const viewer = { sessionId: 's1', projectId: 'p1' }
    const baseline = visibleMemories(items, viewer)
    const optimized = selectMemoriesForInjection(items, viewer, query, { maxItems: 24, maxChars: 6000, now: 1000 }).items
    const baseScenario: ScenarioDef = {
      id: `MEM-${size}-baseline`,
      title: `记忆 ${size} 基线`,
      mode: 'agent',
      scope: 'project',
      toolsEnabled: true,
      context: { ...projectContext(0, 2, { tasks: 2 }), memory: baseline },
      userInput: query,
      history: historyTurns(2),
      contextWindow: 128000,
      notes: '',
    }
    const optScenario: ScenarioDef = { ...baseScenario, id: `MEM-${size}-optimized`, context: { ...baseScenario.context, memory: optimized } }
    const baseAnalysis = analyzeScenario(baseScenario)
    const optAnalysis = analyzeScenario(optScenario)
    const baseMemoryTokens = tokensByCategory(baseAnalysis).longTermMemory
    const optMemoryTokens = tokensByCategory(optAnalysis).longTermMemory
    return {
      size,
      query,
      baselineInjected: baseline.length,
      optimizedInjected: optimized.length,
      baselineMemoryTokens: baseMemoryTokens,
      optimizedMemoryTokens: optMemoryTokens,
      baselineTotalTokens: baseAnalysis.totalEstimatedTokens,
      optimizedTotalTokens: optAnalysis.totalEstimatedTokens,
      memoryTokenSavingRate: baseMemoryTokens > 0 ? 1 - optMemoryTokens / baseMemoryTokens : 0,
      totalTokenSavingRate: baseAnalysis.totalEstimatedTokens > 0 ? 1 - optAnalysis.totalEstimatedTokens / baseAnalysis.totalEstimatedTokens : 0,
    }
  })

  // 动态窗口预算表（以多文件开发任务为样本）
  const devScenario = scenarios.find((item) => item.id === 'C4')!
  const devAnalysis = analyzeScenario(devScenario)
  const windowPlans = CONTEXT_WINDOWS.map((window) => {
    const plan = planContextBudget(devAnalysis, window)
    return {
      contextWindow: window,
      outputReserveTokens: plan.outputReserveTokens,
      availableInputBudget: plan.availableInputBudget,
      protectedTokens: plan.protectedTokens,
      managedTokens: plan.managedTokens,
      fits: plan.fits,
      overBudget: plan.overBudget,
      shortfallTokens: plan.shortfallTokens,
      diagnostics: plan.diagnostics,
      actions: plan.decisions.reduce<Record<string, number>>((acc, decision) => {
        acc[`${decision.tier}:${decision.action}`] = (acc[`${decision.tier}:${decision.action}`] ?? 0) + 1
        return acc
      }, {}),
    }
  })

  const report = {
    generatedAt: new Date().toISOString(),
    method: 'synthetic-context-benchmark',
    tokenEstimation: 'ceil(chars/4) (pi estimateTokens parity)',
    providerUsageObserved: false,
    realModelUsed: false,
    cacheHitObserved: false,
    note: '所有数字为本地估算；真实 Provider usage 与缓存命中未观测（未调用真实模型）。',
    scenarios: results,
    memoryComparison,
    windowPlans,
  }
  writeFileSync(join(outDir, 'context-composition.json'), JSON.stringify(report, null, 2))

  const row = (s: (typeof results)[number]): string =>
    `| ${s.id} | ${s.title} | ${s.totals.totalEstimatedTokens} | ${s.totals.systemPromptEstimatedTokens} | ${s.categories.toolSchema} | ${s.categories.projectRules} | ${s.categories.longTermMemory} | ${s.categories.taskPlan} | ${s.categories.history} | ${s.categories.toolResults} | ${s.categories.compactSummary} | ${s.categories.skills} | ${s.categories.currentUserAndTurn + s.categories.otherDynamic} |`
  const md = [
    '# 当前模型请求上下文构成（第十九轮实测）',
    '',
    `- 生成时间：${report.generatedAt}`,
    '- 口径：真实 `buildSystemPreamble` / `buildTurnContext` / 真实工具定义 → `analyzeContext` 互斥分区；历史为合成样本',
    '- Token：`ceil(chars/4)` 本地估算（与 Pi `estimateTokens` 同口径），**不是 Provider 真实 usage**',
    '- Provider 真实 usage：NOT OBSERVED（未调用真实模型）；缓存命中：NOT OBSERVED',
    '',
    '| 场景 | 描述 | 总 Token | System | 工具 Schema | 项目规则 | 长期记忆 | 任务计划 | 历史 | 工具结果 | 压缩摘要 | 技能 | 当前轮/其他 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(row),
    '',
    '## 记忆注入优化前后 Token 对比（100/500/1000 条，真实选择函数）',
    '',
    '| 记忆条数 | 基线注入条数 | 优化注入条数 | 基线记忆 Token | 优化记忆 Token | 记忆 Token 节省率 | 基线总 Token | 优化总 Token | 总 Token 节省率 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...memoryComparison.map(
      (m) =>
        `| ${m.size} | ${m.baselineInjected} | ${m.optimizedInjected} | ${m.baselineMemoryTokens} | ${m.optimizedMemoryTokens} | ${(m.memoryTokenSavingRate * 100).toFixed(1)}% | ${m.baselineTotalTokens} | ${m.optimizedTotalTokens} | ${(m.totalTokenSavingRate * 100).toFixed(1)}% |`,
    ),
    '',
    '## 动态上下文窗口预算（多文件开发任务 C4）',
    '',
    '| 窗口 | 输出预留 | 可用输入预算 | 必保 Token | 受管 Token | 是否可容纳 | 缺口 | 诊断 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...windowPlans.map(
      (p) =>
        `| ${p.contextWindow} | ${p.outputReserveTokens} | ${p.availableInputBudget} | ${p.protectedTokens} | ${p.managedTokens} | ${p.fits ? '是' : '否'} | ${p.shortfallTokens} | ${p.diagnostics[0] ?? ''} |`,
    ),
    '',
    '> 真实 Provider usage / 缓存命中未观测；不把估算写成真实用量。',
  ].join('\n')
  writeFileSync(join(outDir, 'context-composition.md'), md)

  const tokenMd = [
    '# Token 成本优化对比（第十九轮）',
    '',
    '## 真实产品机制优化：长期记忆有界注入',
    '',
    '- 优化前（基线）：`visibleMemories` 全量注入作用域内所有记忆。',
    '- 优化后：`selectMemoriesForInjection` 作用域过滤 + 去重 + 相关性排序 + Top-K 24 / 6000 字符上限。',
    '- 数字来自真实上下文构建函数 `analyzeContext` 的 `longTermMemory` 分区估算（`ceil(chars/4)`）。',
    '',
    '| 记忆规模 | 基线注入 | 优化注入 | 基线记忆 Token | 优化记忆 Token | 记忆节省 | 总 Token 节省 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...memoryComparison.map(
      (m) =>
        `| ${m.size} | ${m.baselineInjected} | ${m.optimizedInjected} | ${m.baselineMemoryTokens} | ${m.optimizedMemoryTokens} | ${(m.memoryTokenSavingRate * 100).toFixed(1)}% | ${(m.totalTokenSavingRate * 100).toFixed(1)}% |`,
    ),
    '',
    '## 任务计划过长时的提示词裁剪',
    '',
    '- 计划超过 20 步时，仅完整列出未完成步骤与最近 10 条已收尾步骤，其余省略但保留计数。',
    '- 单测：`apps/desktop/src/main/services/context-budget.test.ts`（50 步计划省略 40 条较早完成步骤）。',
    '',
    '## 未观测项',
    '',
    '- Provider 真实 usage：NOT OBSERVED（本轮未获真实模型调用授权，Mock Provider 不返回可用 usage 口径）。',
    '- 缓存命中数据：NOT OBSERVED。',
    '- 额外模型请求：本轮优化（记忆检索/计划裁剪）未引入额外模型请求（0 次）。',
  ].join('\n')
  writeFileSync(join(outDir, 'token-cost-comparison.md'), tokenMd)
  console.log(`WROTE ${outDir}/context-composition.{json,md} + token-cost-comparison.md`)
  for (const r of results) console.log(`${r.id} total=${r.totals.totalEstimatedTokens} tool=${r.categories.toolSchema}`)
  for (const m of memoryComparison) console.log(`mem${m.size}: base=${m.baselineTotalTokens} opt=${m.optimizedTotalTokens} saved=${(m.totalTokenSavingRate*100).toFixed(1)}%`)
}

main()
