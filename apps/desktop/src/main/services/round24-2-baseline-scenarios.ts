/**
 * Round 24.1 原有 10 个场景的共享输入（Round 24.2 独立 baseline 对照复用）。
 * 只含合成数据，不含用户真实内容。
 */
import type { AssemblyToolItem, RequestAssemblyInput } from './round24-2-request-assembly'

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

export function syntheticMcpAssemblyTools(count: number, serverCount = 3): AssemblyToolItem[] {
  const tools: AssemblyToolItem[] = []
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
    tools.push({
      name,
      schemaJson: JSON.stringify(parameters),
      serializedJson: JSON.stringify({ type: 'function', function: { name, description, parameters } }),
      descriptionCharacters: description.length,
      parameterCount: 2,
      requiredFields: ['query'],
    })
  }
  return tools
}

export interface Round24ScenarioDefinition extends RequestAssemblyInput {
  id: string
  label: string
}

export const ROUND24_BASELINE_SCENARIOS: Round24ScenarioDefinition[] = [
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
    } as RequestAssemblyInput['context'],
    userInput: '修复 src/discount.ts 的折扣计算并运行测试',
    history: [{ role: 'user', content: '修复 src/discount.ts 的折扣计算并运行测试' }],
    contextFiles: [{ path: '/proj/AGENTS.md', content: 'AGENTS.md：遵循仓库约定，运行相关测试。' }],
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
    } as RequestAssemblyInput['context'],
    userInput: '把多文件重构拆成步骤并完成修改',
    history: [
      { role: 'user', content: '把多文件重构拆成步骤并完成修改' },
      { role: 'assistant', content: '我先读取相关模块。' },
      { role: 'assistant', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/a.ts' }) } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'export const a = 1\n'.repeat(20) },
    ],
    contextFiles: [{ path: '/proj/AGENTS.md', content: 'AGENTS.md：遵循仓库约定，运行相关测试。' }],
  },
  {
    id: 'long_history',
    label: '长历史会话（100 轮）',
    context: { projectInstructions: 'NIOMA.md：保持向后兼容。', memory: memoryItems(6) } as RequestAssemblyInput['context'],
    userInput: '继续上一轮的重构',
    history: Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第 ${i + 1} 轮消息：讨论模块 ${i % 7} 的接口兼容性。`,
    })),
  },
  {
    id: 'heavy_tool_output',
    label: '大量工具输出（含重复读取）',
    context: { projectInstructions: 'NIOMA.md：错误证据必须保留。' } as RequestAssemblyInput['context'],
    userInput: '检查构建失败原因',
    history: [
      { role: 'user', content: '检查构建失败原因' },
      { role: 'assistant', tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'src/log.ts' }) } }] },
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
    } as RequestAssemblyInput['context'],
    userInput: '生成本周周报',
    history: [
      { role: 'user', content: '生成本周周报' },
      { role: 'assistant', tool_calls: [{ id: 'sk', type: 'function', function: { name: 'skill', arguments: JSON.stringify({ name: 'weekly-report' }) } }] },
      { role: 'tool', tool_call_id: 'sk', content: '# 技能：weekly-report\n\n步骤一：读取指定日期范围内提交。\n步骤二：按三类整理。' },
    ],
  },
  {
    id: 'many_mcp',
    label: 'MCP 工具较多的任务（12 个合成 MCP 工具）',
    context: {},
    userInput: '查询项目数据并汇总',
    history: [],
    extraTools: syntheticMcpAssemblyTools(12),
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
    } as RequestAssemblyInput['context'],
    userInput: '追加：返回项也必须深隔离；旧的“只返回浅拷贝”要求作废',
    history: [
      { role: 'user', content: '原始需求：返回新数组且不修改原数组' },
      { role: 'assistant', content: '已实现 filter 返回新数组，并运行测试通过。' },
    ],
  },
  {
    id: 'memory_recall',
    label: '长期记忆召回（项目记忆 50 条，有界 Top-K）',
    context: { memory: memoryItems(50) } as RequestAssemblyInput['context'],
    userInput: '这个项目用哪个运行时跑测试？',
    history: [],
  },
  {
    id: 'multi_agent',
    label: '多 Agent 协作（子 Agent 上下文 + 委派结果）',
    context: { projectInstructions: 'NIOMA.md：子任务只读分析，父 Agent 汇总写入。' } as RequestAssemblyInput['context'],
    userInput: '汇总三个子 Agent 的独立分析并生成报告',
    history: [
      { role: 'user', content: '汇总三个子 Agent 的独立分析并生成报告' },
      { role: 'assistant', tool_calls: [{ id: 'd1', type: 'function', function: { name: 'delegate_agents', arguments: JSON.stringify({ tasks: [{ task: '分析模块 A' }] }) } }] },
      { role: 'tool', tool_call_id: 'd1', content: '子 Agent 返回：模块 A 共有 3 处风险。' },
    ],
  },
]
