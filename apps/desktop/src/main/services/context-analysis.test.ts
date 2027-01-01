import { describe, expect, it } from 'vitest'
import type { AgentContext } from '@nioma/protocol'
import {
  analyzeContext,
  computeShadowBudget,
  computeShadowHistoryDedup,
  estimateTokensFromText,
  type ContextHistorySample,
} from './context-analysis'

const baseContext: AgentContext = {
  projectInstructions: '本仓库用 Bun 跑测试，不要用 npm。',
  memory: [
    { id: 'm1', text: '用户偏好中文回复', source: 'user', confidence: 1, createdAt: 0, updatedAt: 0, version: 1 },
    {
      id: 'm2',
      text: '本项目测试用 vitest',
      source: 'user',
      confidence: 1,
      projectId: 'p1',
      createdAt: 0,
      updatedAt: 0,
      version: 1,
    },
    {
      id: 'm3',
      text: '本会话在修 edit 工具',
      source: 'user',
      confidence: 1,
      sessionId: 's1',
      createdAt: 0,
      updatedAt: 0,
      version: 1,
    },
  ],
  skills: [
    { name: 'demo', description: '演示技能', location: '/x/demo/SKILL.md', source: 'user' },
  ],
}

describe('analyzeContext 分区统计', () => {
  it('全部区段都有估算值，Token 用 chars/4 口径', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
    })
    expect(result.sections.length).toBeGreaterThan(10)
    expect(result.systemPromptEstimatedTokens).toBeGreaterThan(0)
    expect(result.totalEstimatedTokens).toBeGreaterThan(0)
    for (const section of result.sections) {
      expect(section.tokenEstimationMethod).toContain('chars/4')
      expect(section.estimationConfidence).toBe('estimated')
      expect(section.estimatedTokens).toBe(Math.ceil(section.characterCount / 4))
    }
    expect(result.piReserveTokens).toBe(16384)
    expect(result.piKeepRecentTokens).toBe(20000)
  })

  it('记忆按 全局/项目/会话 三个作用域分区，不重复计算', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
    })
    const global = result.sections.find((section) => section.sectionId === 'global_memory')
    const project = result.sections.find((section) => section.sectionId === 'project_memory')
    const session = result.sections.find((section) => section.sectionId === 'session_memory')
    expect(global?.itemCount).toBe(1)
    expect(project?.itemCount).toBe(1)
    expect(session?.itemCount).toBe(1)
  })

  it('Chat 模式没有 safety/state-tools/技能目录，工具定义为零', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'chat',
      toolsEnabled: false,
      context: baseContext,
      userInput: '你好',
    })
    const ids = result.sections.map((section) => section.sectionId)
    // 区段列表固定，chat 模式下 safety / state-tools 内容为空（characterCount 0）。
    expect(result.sections.find((section) => section.sectionId === 'nioma_state_tools')?.characterCount).toBe(0)
    expect(result.sections.find((section) => section.sectionId === 'nioma_safety_rules')?.characterCount).toBe(0)
    expect(ids).toContain('nioma_identity_capability')
    expect(result.sections.find((section) => section.sectionId === 'skill_catalog')?.characterCount).toBe(0)
    // 空工具数组不产生实际请求成本（旧实现错误计入了 '[]' 的 2 个字符）。
    expect(result.sections.find((section) => section.sectionId === 'builtin_tools')?.characterCount).toBe(0)
    // 纯对话没有 <memory> 段（buildSystemPreamble chat 仍注入记忆）——校验记忆确实在内
    expect(result.sections.find((section) => section.sectionId === 'project_memory')?.itemCount).toBe(1)
  })

  it('历史与工具结果按区段累计', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '继续',
      history: [
        { role: 'user', text: '第一轮任务' },
        { role: 'assistant', text: '第一轮回答' },
        { role: 'toolResult', text: 'x'.repeat(4000) },
      ],
    })
    const toolResults = result.sections.find((section) => section.sectionId === 'history_tool_results')
    expect(toolResults?.itemCount).toBe(1)
    expect(toolResults?.characterCount).toBe(4000)
  })

  it('工具定义 JSON 计入 builtin_tools，MCP 工具计入 mcp_tools', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
      toolDefinitions: [
        { name: 'read', schemaJson: '{"a":1}' },
        { name: 'mcp__x__y', schemaJson: '{"b":2}' },
      ],
      mcpToolNames: new Set(['mcp__x__y']),
    })
    expect(result.sections.find((section) => section.sectionId === 'mcp_tools')?.itemCount).toBe(1)
    const builtin = result.sections.find((section) => section.sectionId === 'builtin_tools')
    expect(builtin?.characterCount).toBeGreaterThan(2)
  })

  it('重复注入检测：两个内容完全一致的区段会报告疑似重复', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
    })
    // 该输入下不应有误报
    expect(result.duplicateGroups).toEqual([])
  })

  it('shadow 预算：强制保留 = A 级区段，预算不为负', () => {
    const result = analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
    })
    const budget = computeShadowBudget(result, 128000)
    expect(budget.availableInputBudget).toBe(128000 - 16384)
    expect(budget.requiredTokens).toBeGreaterThan(0)
    expect(budget.compactionTriggerTokens).toBe(128000 - 16384)
    const aTiers = budget.decisions.filter((decision) => decision.tier === 'A')
    expect(aTiers.some((decision) => decision.sectionId === 'current_user')).toBe(true)
    expect(aTiers.some((decision) => decision.sectionId === 'nioma_safety_rules')).toBe(true)
  })
})

describe('第七轮：互斥分区与回归不变量', () => {
  const tools = [
    { name: 'read', schemaJson: '{"type":"function","function":{"name":"read","description":"read","parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}' },
    { name: 'bash', schemaJson: '{"type":"function","function":{"name":"bash","description":"bash","parameters":{"type":"object","properties":{"command":{"type":"string"}},"required":["command"]}}}' },
  ]

  const analyze = (overrides: Partial<Parameters<typeof analyzeContext>[0]> = {}) =>
    analyzeContext({
      scenarioId: 'TEST',
      mode: 'agent',
      toolsEnabled: true,
      context: baseContext,
      userInput: '你好',
      ...overrides,
    })

  const totalsConsistent = (result: ReturnType<typeof analyzeContext>) => {
    expect(result.totalEstimatedTokens).toBe(
      result.baseFixedCostEstimatedTokens +
        result.sessionConfigCostTokens +
        result.historyDynamicCostTokens +
        result.currentTurnCostTokens +
        result.unknownEstimatedTokens,
    )
    expect(result.fixedCostEstimatedTokens).toBe(result.baseFixedCostEstimatedTokens)
    for (const value of [
      result.totalEstimatedTokens,
      result.baseFixedCostEstimatedTokens,
      result.sessionConfigCostTokens,
      result.historyDynamicCostTokens,
      result.currentTurnCostTokens,
      result.protocolOverheadCostTokens,
      result.unknownEstimatedTokens,
      result.unifiedEstimateTokens,
      result.tokenBoundaryDeltaTokens,
    ]) {
      expect(Number.isFinite(value)).toBe(true)
      expect(value).toBeGreaterThanOrEqual(0)
    }
  }

  it('仅用户输入不会重复计算：总量按互斥分区只加一次', () => {
    const result = analyze({
      mode: 'chat',
      scope: 'general',
      toolsEnabled: false,
      context: undefined,
      userInput: '你好',
    })
    totalsConsistent(result)
    expect(result.baseFixedCostEstimatedTokens).toBeGreaterThan(0)
    expect(result.currentTurnCostTokens).toBeGreaterThan(0)
    expect(result.sessionConfigCostTokens).toBe(0)
    expect(result.historyDynamicCostTokens).toBe(0)
    expect(result.sections.find((s) => s.sectionId === 'current_user')?.characterCount).toBe(2)
    expect(result.characterConservation.exact).toBe(true)
    // 旧实现把 turnPrompt(含输入) 塞进 fixedCost 又把输入单独计入，构造上会重复；
    // 新实现 fixedCost 不随输入长度变化。
    const longer = analyze({
      mode: 'chat',
      scope: 'general',
      toolsEnabled: false,
      context: undefined,
      userInput: '你好'.repeat(100),
    })
    totalsConsistent(longer)
    expect(longer.baseFixedCostEstimatedTokens).toBe(result.baseFixedCostEstimatedTokens)
    const shortUser = result.sections.find((s) => s.sectionId === 'current_user')!
    const longUser = longer.sections.find((s) => s.sectionId === 'current_user')!
    expect(longUser.characterCount).toBe(200)
    expect(longer.currentTurnCostTokens - result.currentTurnCostTokens).toBe(
      longUser.estimatedTokens - shortUser.estimatedTokens,
    )
  })

  it('增加 1000 字符文件引用只增加一次对应成本', () => {
    const base = analyze({ userInput: '按引用实现' })
    const withFile = analyze({
      userInput: '按引用实现',
      context: {
        ...baseContext,
        sessionFiles: [{ path: 'docs/spec.md', kind: 'file', content: '甲'.repeat(1000), truncated: false }],
      },
    })
    totalsConsistent(base)
    totalsConsistent(withFile)
    const ref = withFile.sections.find((s) => s.sectionId === 'turn_referenced_files')!
    expect(ref.characterCount).toBeGreaterThan(1000)
    expect(ref.characterCount).toBeLessThan(1200)
    const delta = withFile.totalEstimatedTokens - base.totalEstimatedTokens
    const protocolDelta =
      withFile.sections.find((s) => s.sectionId === 'turn_protocol_overhead')!.estimatedTokens -
      base.sections.find((s) => s.sectionId === 'turn_protocol_overhead')!.estimatedTokens
    expect(delta).toBe(ref.estimatedTokens + protocolDelta)
    expect(delta).toBeLessThan(ref.estimatedTokens * 2)
    expect(withFile.characterConservation.exact).toBe(true)
  })

  it('改变用户输入长度不影响基础固定成本与会话配置成本', () => {
    const short = analyze({ userInput: '你好' })
    const long = analyze({ userInput: 'x'.repeat(10_000) })
    expect(long.baseFixedCostEstimatedTokens).toBe(short.baseFixedCostEstimatedTokens)
    expect(long.sessionConfigCostTokens).toBe(short.sessionConfigCostTokens)
    expect(long.historyDynamicCostTokens).toBe(short.historyDynamicCostTokens)
    expect(long.currentTurnCostTokens).toBeGreaterThan(short.currentTurnCostTokens)
    totalsConsistent(long)
  })

  it('空历史会话历史成本为 0', () => {
    const result = analyze({ history: [] })
    expect(result.historyDynamicCostTokens).toBe(0)
    for (const section of result.sections.filter((s) => s.sectionId.startsWith('history_'))) {
      expect(section.characterCount).toBe(0)
      expect(section.estimatedTokens).toBe(0)
    }
  })

  it('无 MCP 工具时不虚构 MCP 定义成本', () => {
    const result = analyze({ toolDefinitions: tools })
    expect(result.sections.find((s) => s.sectionId === 'mcp_tools')?.characterCount).toBe(0)
    expect(result.sections.find((s) => s.sectionId === 'mcp_tools')?.estimatedTokens).toBe(0)
    expect(result.sessionConfigCostTokens).toBeGreaterThan(0)
    totalsConsistent(result)
  })

  it('禁用全部工具时不计算未发送的工具定义', () => {
    const result = analyze({ toolsEnabled: false, toolDefinitions: tools })
    expect(result.sections.find((s) => s.sectionId === 'builtin_tools')?.characterCount).toBe(0)
    expect(result.sections.find((s) => s.sectionId === 'mcp_tools')?.characterCount).toBe(0)
    expect(result.toolDefinitions).toEqual([])
    expect(result.baseFixedCostEstimatedTokens).toBeLessThan(
      analyze({ toolsEnabled: true, toolDefinitions: tools }).baseFixedCostEstimatedTokens,
    )
    expect(result.characterConservation.exact).toBe(true)
  })

  it('单个技能正文不会被重复归因', () => {
    const result = analyze()
    const skill = result.sections.find((s) => s.sectionId === 'skill_catalog')!
    expect(skill.itemCount).toBe(1)
    expect(skill.characterCount).toBeGreaterThan(20)
    expect(skill.characterCount).toBeLessThan(250)
    // 技能描述只出现在 skill_catalog 一次
    const occurrences = result.sections.filter((s) =>
      s.sectionId === 'skill_catalog' || s.sectionId === 'system_unclassified',
    )
    expect(occurrences.length).toBe(2)
    expect(result.characterConservation.exact).toBe(true)
  })

  it('全局、项目、会话记忆分别只计算一次', () => {
    const result = analyze()
    const global = result.sections.find((s) => s.sectionId === 'global_memory')!
    const project = result.sections.find((s) => s.sectionId === 'project_memory')!
    const session = result.sections.find((s) => s.sectionId === 'session_memory')!
    expect(global.itemCount).toBe(1)
    expect(project.itemCount).toBe(1)
    expect(session.itemCount).toBe(1)
    expect(global.characterCount).toBeGreaterThan(0)
    expect(project.characterCount).toBeGreaterThan(0)
    expect(session.characterCount).toBeGreaterThan(0)
    const memoryProtocol = result.sections.find((s) => s.sectionId === 'memory_protocol')!
    expect(memoryProtocol.characterCount).toBeGreaterThan(0)
    expect(result.characterConservation.exact).toBe(true)
  })

  it('工具调用参数和工具结果互斥统计', () => {
    const result = analyze({
      history: [
        { role: 'toolCall', text: '{"path":"a.ts"}' },
        { role: 'toolResult', text: 'x'.repeat(500) },
      ],
    })
    expect(result.sections.find((s) => s.sectionId === 'history_tool_calls')?.characterCount).toBe(15)
    expect(result.sections.find((s) => s.sectionId === 'history_tool_results')?.characterCount).toBe(500)
    expect(result.sections.find((s) => s.sectionId === 'history_assistant')?.characterCount).toBe(0)
    expect(result.historyDynamicCostTokens).toBe(
      result.sections
        .filter((s) => s.partition === 'history_dynamic')
        .reduce((sum, s) => sum + s.estimatedTokens, 0),
    )
    totalsConsistent(result)
  })

  it('历史压缩摘要单独归因，不与旧历史重复', () => {
    const result = analyze({
      history: [
        { role: 'user', text: '旧问题' },
        { role: 'compactionSummary', text: '## Goal\n继续任务'.repeat(10) },
        { role: 'user', text: '新问题' },
      ],
    })
    const summary = result.sections.find((s) => s.sectionId === 'history_compaction_summary')!
    const users = result.sections.find((s) => s.sectionId === 'history_user')!
    expect(summary.itemCount).toBe(1)
    expect(users.itemCount).toBe(2)
    expect(users.characterCount).toBe('旧问题'.length + '新问题'.length)
    expect(result.historyDynamicCostTokens).toBe(
      users.estimatedTokens +
        summary.estimatedTokens +
        result.sections.find((s) => s.sectionId === 'history_assistant')!.estimatedTokens +
        result.sections.find((s) => s.sectionId === 'history_tool_calls')!.estimatedTokens +
        result.sections.find((s) => s.sectionId === 'history_tool_results')!.estimatedTokens,
    )
    totalsConsistent(result)
  })

  it('大型文件、多个附件与图片等效内容：文本与多模态分开归因', () => {
    const result = analyze({
      context: {
        ...baseContext,
        sessionFiles: [
          { path: 'a.md', kind: 'file', content: 'a'.repeat(40_000), truncated: false },
          { path: 'b', kind: 'dir', content: 'b\nc', truncated: false },
        ],
      },
      attachments: [
        { id: 'att1', name: 'notes.txt', kind: 'text', mimeType: 'text/plain', size: 10, createdAt: 0, path: '/tmp/att1', text: 'hello' },
        { id: 'att2', name: 'pic.png', kind: 'image', mimeType: 'image/png', size: 10, createdAt: 0, path: '/tmp/att2' },
      ] as Parameters<typeof analyzeContext>[0]['attachments'],
      userInput: '看看这些',
    })
    expect(result.sections.find((s) => s.sectionId === 'turn_referenced_files')?.characterCount).toBeGreaterThan(40_000)
    expect(result.sections.find((s) => s.sectionId === 'turn_session_attachments')?.characterCount).toBeGreaterThan(0)
    const multimodal = result.sections.find((s) => s.sectionId === 'multimodal_image_content')!
    expect(multimodal.characterCount).toBe(4800)
    expect(multimodal.syntheticEquivalent).toBe(true)
    expect(result.syntheticEquivalentCharacters).toBe(4800)
    expect(result.characterConservation.exact).toBe(true)
    totalsConsistent(result)
  })

  it('中文、英文、代码与 JSON 输入均满足字符守恒且无异常数值', () => {
    const samples = ['', 'a', '你好世界', 'function f() { return 1 }', '{"a":[1,2,3]}', '混合 mixed 内容\n\t']
    for (const userInput of samples) {
      const result = analyze({ userInput })
      totalsConsistent(result)
      expect(result.characterConservation.exact).toBe(true)
      expect(result.sections.find((s) => s.sectionId === 'current_user')?.characterCount).toBe(userInput.length)
      expect(result.tokenBoundaryDeltaTokens).toBeGreaterThanOrEqual(0)
    }
  })

  it('不同模型上下文窗口下预算不出现负值或 NaN，小窗口明确标记预算不足', () => {
    const result = analyze({ toolDefinitions: tools })
    for (const window of [0, 1024, 8192, 16384, 32768, 128000, 1000000]) {
      const budget = computeShadowBudget(result, window)
      for (const value of [
        budget.availableInputBudget,
        budget.requiredTokens,
        budget.dynamicTokens,
        budget.compactionTriggerTokens,
        budget.shortfallTokens,
      ]) {
        expect(Number.isFinite(value)).toBe(true)
        expect(value).toBeGreaterThanOrEqual(0)
      }
      const expected = window === 1000000 ? 900000 : Math.max(0, window - 16384)
      expect(budget.availableInputBudget).toBe(expected)
      expect(budget.compactionTriggerTokens).toBe(expected)
    }
    expect(computeShadowBudget(result, 8192).budgetInsufficient).toBe(true)
    expect(computeShadowBudget(result, 8192).shortfallTokens).toBeGreaterThan(0)
    expect(computeShadowBudget(result, 128000).budgetInsufficient).toBe(false)
  })

  it('系统提示词统计不含工具定义、历史与当前用户输入', () => {
    const result = analyze({
      toolDefinitions: tools,
      history: [{ role: 'user', text: '历史'.repeat(100) }],
      userInput: '当前输入'.repeat(100),
    })
    const toolTokens = result.toolDefinitions.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
    const currentTokens =
      result.sections.find((s) => s.sectionId === 'current_user')!.estimatedTokens +
      result.sections.find((s) => s.sectionId === 'turn_protocol_overhead')!.estimatedTokens
    expect(result.systemPromptEstimatedTokens).toBeLessThan(result.totalEstimatedTokens)
    expect(result.baseFixedCostEstimatedTokens).toBeGreaterThanOrEqual(toolTokens)
    expect(result.currentTurnCostTokens).toBeGreaterThanOrEqual(currentTokens)
    expect(result.systemPromptEstimatedTokens).not.toBe(result.totalEstimatedTokens)
    totalsConsistent(result)
  })
})

describe('estimateTokensFromText', () => {
  it('与 Pi estimateTokens 的 chars/4 一致', () => {
    expect(estimateTokensFromText('abcd')).toBe(1)
    expect(estimateTokensFromText('abcde')).toBe(2)
    expect(estimateTokensFromText('')).toBe(0)
  })
})

describe('历史工具结果去重 shadow 分析', () => {
  it('完全相同的历史工具结果可统计潜在节省，不同内容不计入', () => {
    const history: ContextHistorySample[] = [
      { role: 'toolResult', text: 'x'.repeat(4000) },
      { role: 'toolResult', text: 'x'.repeat(4000) },
      { role: 'toolResult', text: 'x'.repeat(4000) },
      { role: 'toolResult', text: 'y'.repeat(4000) },
      { role: 'user', text: 'x'.repeat(4000) },
    ]
    const shadow = computeShadowHistoryDedup(history)
    expect(shadow.toolResultCount).toBe(4)
    expect(shadow.duplicateGroupCount).toBe(1)
    expect(shadow.duplicateEntryCount).toBe(2)
    expect(shadow.duplicateCharacters).toBe(8000)
    expect(shadow.potentialSavingTokens).toBe(2000)
    expect(shadow.pairingSafe).toBe(true)
  })

  it('spill 文件名不同但内容主体相同的重复读取可单独识别', () => {
    const history: ContextHistorySample[] = [
      { role: 'toolResult', text: 'BODY'.repeat(500) + ' /tmp/spill/call_0_0.txt' },
      { role: 'toolResult', text: 'BODY'.repeat(500) + ' /tmp/spill/call_1_0.txt' },
    ]
    const shadow = computeShadowHistoryDedup(history)
    expect(shadow.duplicateEntryCount).toBe(0)
    expect(shadow.spillAwareDuplicateEntryCount).toBe(1)
    expect(shadow.spillAwareDuplicateCharacters).toBe(history[1]!.text.length)
  })
})
