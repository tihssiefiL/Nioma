/** 第十九轮 P1：动态上下文预算与优先级（8K–128K）。 */
import { describe, expect, it } from 'vitest'
import type { AgentContext } from '@nioma/protocol'
import { analyzeContext } from './context-analysis'
import { CONTEXT_WINDOWS, outputReserveFor, planContextBudget } from './context-budget'
import { buildRealToolSet, toAnalysisToolDefinitions } from '../../../../../scripts/lib/real-tools'
import { buildSystemPreamble } from './prompt-context'

function context(): AgentContext {
  return {
    projectInstructions: '# 项目规则\n始终运行 bun test 并检查退出码。\n' + '补充规则：所有改动需附测试与退出码。\n'.repeat(250),
    memory: [
      { id: 'm1', text: '项目使用 Bun 管理依赖', source: 'user', confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 1, version: 1 },
      { id: 'm2', text: '回答先给结论', source: 'user', confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
    ],
    todos: [{ id: 't1', text: '补充测试', done: false, createdAt: 1, updatedAt: 1 }],
    tasks: [{ id: 's1', sessionId: 'sess', text: '修改代码', status: 'in_progress', order: 0, createdAt: 1, updatedAt: 1, goal: '实现功能' }],
    skills: [{ name: 'weekly-report', description: '生成周报', location: '/skills/w/SKILL.md', source: 'builtin' }],
  }
}

describe('动态上下文预算', () => {
  const tools = buildRealToolSet({ scope: 'project', mode: 'agent', tools: 'auto' })
  const analysis = analyzeContext({
    scenarioId: 'budget-test',
    mode: 'agent',
    scope: 'project',
    toolsEnabled: true,
    context: context(),
    userInput: '继续完成当前任务',
    toolDefinitions: toAnalysisToolDefinitions(tools.tools),
    history: [
      { role: 'user', text: '历史用户消息' },
      { role: 'assistant', text: '历史助手回复' },
    ],
  })

  it('8K 窗口明确报告预算不足并给出安全降级路径，不静默裁剪必保内容', () => {
    const plan = planContextBudget(analysis, 8192)
    expect(plan.contextWindow).toBe(8192)
    expect(plan.outputReserveTokens).toBe(2048)
    expect(plan.availableInputBudget).toBe(6144)
    expect(plan.fits).toBe(false)
    expect(plan.overBudget).toBe(true)
    expect(plan.shortfallTokens).toBeGreaterThan(0)
    expect(plan.degradation).toContain('安全')
    expect(plan.decisions.find((d) => d.sectionId === 'session_tasks')?.tier).toBe('must-keep')
    expect(plan.decisions.find((d) => d.sectionId === 'global_memory')?.tier).toBe('lazy')
  })

  it('64K/128K 窗口预算充足；记忆/技能为 lazy，历史为 summarize', () => {
    for (const window of [65536, 131072]) {
      const plan = planContextBudget(analysis, window)
      expect(plan.fits).toBe(true)
      expect(plan.overBudget).toBe(false)
      expect(plan.decisions.find((d) => d.sectionId === 'session_tasks')?.protected).toBe(true)
      expect(plan.decisions.find((d) => d.sectionId === 'history_user')?.tier).toBe('summarize')
      expect(plan.decisions.find((d) => d.sectionId === 'skill_catalog')?.tier).toBe('lazy')
    }
  })

  it('覆盖 8K–128K 全部窗口并保持输出预留不超过窗口 25%（大窗口封顶 16384）', () => {
    for (const window of CONTEXT_WINDOWS) {
      const plan = planContextBudget(analysis, window)
      expect(plan.contextWindow).toBe(window)
      expect(plan.outputReserveTokens).toBeLessThanOrEqual(Math.min(16384, window))
      expect(plan.availableInputBudget).toBe(window - plan.outputReserveTokens)
      expect(plan.decisions.length).toBeGreaterThan(0)
    }
    expect(outputReserveFor(128000)).toBe(16384)
    expect(outputReserveFor(8192)).toBe(2048)
  })

  it('长任务计划在提示词中省略较早已完成步骤，保留未完成步骤与计数', () => {
    const tasks = Array.from({ length: 50 }, (_, i) => ({
      id: `t${i}`,
      sessionId: 's',
      text: i < 40 ? `已完成步骤 ${i}` : i === 40 ? '当前未完成步骤 IMPORTANT_OPEN' : `待办步骤 ${i}`,
      status: (i < 40 ? 'completed' : i === 40 ? 'in_progress' : 'pending') as 'completed' | 'in_progress' | 'pending',
      order: i,
      createdAt: 1,
      updatedAt: 1,
    }))
    const preamble = buildSystemPreamble({ tasks })
    expect(preamble).toContain('IMPORTANT_OPEN')
    expect(preamble).toContain('另有')
    expect(preamble).toContain('共 50 步')
    expect(preamble).not.toContain('已完成步骤 0')
    expect(preamble).toContain('已完成步骤 39') // 最近 10 条收尾步骤仍可见
  })
})
