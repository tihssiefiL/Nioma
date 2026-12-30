import { describe, expect, it } from 'vitest'
import {
  assembleRequestPath,
  compareBaselineAndOptimized,
  BASELINE_TOOL_DESCRIPTIONS,
} from './round24-2-request-assembly'
import { ROUND24_BASELINE_SCENARIOS } from './round24-2-baseline-scenarios'
import { buildSystemPreambleSections, buildTurnPromptParts } from './prompt-context'
import { buildBaselineSystemPreambleSections, buildBaselineTurnPromptParts } from './round24-2-baseline-prompt'
import type { AgentContext } from '@nioma/protocol'

function scenario(id: string) {
  const found = ROUND24_BASELINE_SCENARIOS.find((item) => item.id === id)
  if (!found) throw new Error(`missing scenario ${id}`)
  return found
}

function toolDescription(serializedJson: string): string {
  return (
    (JSON.parse(serializedJson) as { function?: { description?: string } }).function?.description ?? ''
  )
}

describe('Round 24.2 独立 baseline / optimized 请求组装', () => {
  it('保留 Round 24.1 原有 10 个场景且 ID 不变', () => {
    expect(ROUND24_BASELINE_SCENARIOS).toHaveLength(10)
    expect(ROUND24_BASELINE_SCENARIOS.map((item) => item.id)).toEqual([
      'simple_qa',
      'single_file_fix',
      'multi_file_change',
      'long_history',
      'heavy_tool_output',
      'skill_task',
      'many_mcp',
      'multi_turn_followup',
      'memory_recall',
      'multi_agent',
    ])
  })

  it('baseline 与 optimized 各自独立组装，工具 Schema 来自真实序列化而非差值反推', () => {
    const input = scenario('single_file_fix')
    const baselineAlone = assembleRequestPath('baseline', input)
    const optimizedAlone = assembleRequestPath('optimized', input)
    const compared = compareBaselineAndOptimized(input)
    expect(compared.baseline.serializedRequest).toBe(baselineAlone.serializedRequest)
    expect(compared.optimized.serializedRequest).toBe(optimizedAlone.serializedRequest)
    expect(compared.baseline.measurements.toolSchema.estimatedTokens).toBe(
      baselineAlone.measurements.toolSchema.estimatedTokens,
    )
    expect(compared.comparison.toolSchema.saved.estimatedTokens).toBe(
      baselineAlone.measurements.toolSchema.estimatedTokens -
        optimizedAlone.measurements.toolSchema.estimatedTokens,
    )
    expect(compared.comparison.toolSchema.saved.characters).toBeGreaterThanOrEqual(0)
    expect(compared.methodology.pathsIndependent).toBe(true)
  })

  it('baseline 使用冻结的旧工具描述，optimized 使用当前精简描述', () => {
    const compared = compareBaselineAndOptimized(scenario('single_file_fix'))
    const baselineTools = new Map(
      compared.baseline.tools.map((tool) => [tool.name, toolDescription(tool.serializedJson)]),
    )
    const optimizedTools = new Map(
      compared.optimized.tools.map((tool) => [tool.name, toolDescription(tool.serializedJson)]),
    )
    for (const [name, oldDescription] of Object.entries(BASELINE_TOOL_DESCRIPTIONS)) {
      expect(baselineTools.get(name)).toBe(oldDescription)
      expect(optimizedTools.get(name)).not.toBe(oldDescription)
    }
    expect(compared.comparison.changedToolDescriptions.sort()).toEqual(
      Object.keys(BASELINE_TOOL_DESCRIPTIONS).sort(),
    )
  })

  it('baseline 与 optimized 的提示词分段顺序不同且来自各自路径', () => {
    const input = scenario('multi_file_change')
    const baselineSections = buildBaselineSystemPreambleSections(
      input.context as AgentContext,
      'agent',
      false,
      undefined,
      { scope: 'project', tools: 'auto', toolNames: new Set(buildRealToolNames()) },
    )
    const optimizedSections = buildSystemPreambleSections(
      input.context as AgentContext,
      'agent',
      false,
      undefined,
      { scope: 'project', tools: 'auto', toolNames: new Set(buildRealToolNames()) },
    )
    const baselineLabels = baselineSections.map((part) => part.label)
    const optimizedLabels = optimizedSections.map((part) => part.label)
    expect(baselineLabels.indexOf('会话状态工具规则')).toBeGreaterThan(
      baselineLabels.indexOf('会话步骤计划'),
    )
    expect(optimizedLabels.indexOf('会话状态工具规则')).toBeLessThan(
      optimizedLabels.indexOf('长期记忆'),
    )
    expect(baselineLabels.indexOf('技能目录')).toBeGreaterThan(
      baselineLabels.indexOf('会话步骤计划'),
    )
    expect(optimizedLabels.indexOf('技能目录')).toBeLessThan(
      optimizedLabels.indexOf('长期记忆'),
    )
    // 顾问建议：baseline 在系统提示，optimized 在当轮上下文。
    const advisorContext = {
      ...(input.context as AgentContext),
      advisorAdvice: { expertName: '测试顾问', advice: '先检查调用方', advisorId: 'a1' },
    } as unknown as AgentContext
    expect(
      buildBaselineSystemPreambleSections(advisorContext, 'agent', false, undefined, {
        scope: 'project',
        tools: 'auto',
      }).some((part) => part.category === 'expert_advice'),
    ).toBe(true)
    expect(
      buildSystemPreambleSections(advisorContext, 'agent', false, undefined, {
        scope: 'project',
        tools: 'auto',
      }).some((part) => part.category === 'expert_advice'),
    ).toBe(false)
    expect(buildTurnPromptParts(advisorContext, '任务', 'agent').context.some((p) => p.category === 'expert_advice')).toBe(true)
    expect(buildBaselineTurnPromptParts(advisorContext, '任务', 'agent').context.some((p) => p.category === 'expert_advice')).toBe(false)
  })

  it('字符/UTF-8 字节/估算 Token 口径明确，中文按字节精确计数', () => {
    const compared = compareBaselineAndOptimized(scenario('memory_recall'))
    for (const capture of [compared.baseline, compared.optimized]) {
      const m = capture.measurements.request
      expect(m.characters).toBe(Array.from(capture.serializedRequest).length)
      expect(m.utf8Bytes).toBe(Buffer.byteLength(capture.serializedRequest, 'utf8'))
      expect(m.utf8Bytes).toBeGreaterThanOrEqual(m.characters)
      expect(m.estimatedTokens).toBe(Math.ceil(m.characters / 4))
      expect(m.tokenEstimationMethod).toContain('conservative')
      expect(m.tokenConfidence).toBe('conservative-estimate')
      expect(m.exactTokenizer).toBe('unavailable')
      expect(m.providerActual).toBe('unavailable')
    }
    expect(compared.methodology.providerActual).toBe('unavailable')
    expect(compared.methodology.exactTokenizer).toBe('unavailable')
  })

  it('稳定前缀变化不等于缓存命中率', () => {
    const compared = compareBaselineAndOptimized(scenario('multi_file_change'))
    expect(compared.comparison.stablePrefix.baselineDeltaClaim).toBe('not-a-cache-hit-rate')
    expect(compared.comparison.stablePrefix.cacheHitRate.measurement).toBe('unavailable')
    expect(compared.comparison.stablePrefix.cacheHitRate.note).toContain('缓存命中')
  })

  it('相同输入重复组装结果确定', () => {
    const input = scenario('long_history')
    const first = compareBaselineAndOptimized(input)
    const second = compareBaselineAndOptimized(input)
    expect(first.baseline.serializedRequest).toBe(second.baseline.serializedRequest)
    expect(first.optimized.serializedRequest).toBe(second.optimized.serializedRequest)
    expect(first.comparison.request).toEqual(second.comparison.request)
  })

  it('10 个场景全部可完成独立双路径组装并输出字节数', () => {
    for (const item of ROUND24_BASELINE_SCENARIOS) {
      const result = compareBaselineAndOptimized(item)
      expect(result.baseline.path).toBe('baseline')
      expect(result.optimized.path).toBe('optimized')
      expect(result.baseline.measurements.request.utf8Bytes).toBeGreaterThan(0)
      expect(result.baseline.measurements.toolSchema.utf8Bytes).toBeGreaterThan(0)
      expect(result.optimized.measurements.request.utf8Bytes).toBeGreaterThan(0)
      expect(result.baseline.stablePrefix.characters).toBeGreaterThanOrEqual(0)
    }
  })
})

function buildRealToolNames(): string[] {
  // 局部 import 避免测试文件顶部循环；直接与真实目录口径一致。
  return [
    'read', 'write', 'edit', 'grep', 'find', 'bash', 'bash_background', 'job_output', 'job_cancel',
    'shell_run', 'shell_reset', 'ask_user', 'skill', 'web_fetch', 'web_search', 'page_open',
    'page_observe', 'page_find', 'page_act', 'page_extract', 'page_screenshot', 'page_wait',
    'page_evaluate', 'page_tabs', 'page_close', 'memory_list', 'memory_add', 'memory_update',
    'memory_delete', 'todo_list', 'todo_add', 'todo_toggle', 'todo_delete', 'task_plan',
    'task_set_status', 'task_list', 'task_clear', 'delegate_agent', 'delegate_agents',
    'propose_plan', 'present',
  ]
}
