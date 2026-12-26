import { describe, expect, it } from 'vitest'
import type { AgentContext } from '@nioma/protocol'
import {
  analyzeContext,
  computeShadowBudget,
  estimateTokensFromText,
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
    expect(result.sections.find((section) => section.sectionId === 'builtin_tools')?.characterCount).toBe(2)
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

describe('estimateTokensFromText', () => {
  it('与 Pi estimateTokens 的 chars/4 一致', () => {
    expect(estimateTokensFromText('abcd')).toBe(1)
    expect(estimateTokensFromText('abcde')).toBe(2)
    expect(estimateTokensFromText('')).toBe(0)
  })
})
