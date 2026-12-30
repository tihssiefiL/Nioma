import { describe, expect, it } from 'vitest'
import { buildSystemPreambleSections, buildTurnPromptParts } from './prompt-context'
import type { PromptAssemblyBasis } from './execution-timeline-analysis'
import { computeContextUsage, CONTEXT_USAGE_SOURCES } from './context-usage'

function buildBasis(overrides: Partial<PromptAssemblyBasis> = {}): PromptAssemblyBasis {
  const context = {
    projectInstructions: 'NIOMA.md 项目规则：只改 src 下文件。',
    memory: [{ id: 'm1', text: '项目使用 Bun', source: 'user' as const, confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 1, version: 1 }],
    todos: [{ id: 't1', text: '修复构建', done: false, createdAt: 1, updatedAt: 1 }],
    tasks: [{ id: 'k1', sessionId: 's1', text: '检查上下文', status: 'in_progress' as const, order: 0, createdAt: 1, updatedAt: 1 }],
    skills: [{ name: 'weekly-report', description: '生成周报', source: 'builtin' as const, location: '/skills/weekly-report/SKILL.md' }],
    pluginConfigs: [
      {
        pluginId: 'com.nioma.weekly-report',
        pluginName: '周报助手',
        entries: [{ key: 'days', title: '统计天数', value: 7 }],
      },
    ],
  }
  const preambleParts = buildSystemPreambleSections(context, 'agent', true, undefined, {
    toolNames: new Set(['read', 'bash', 'skill', 'present', 'page_open', 'memory_list', 'todo_list', 'task_plan', 'delegate_agent']),
  })
  const turnParts = buildTurnPromptParts(
    {
      sessionFiles: [{ path: 'src/a.ts', kind: 'file' as const, content: 'export const a = 1', truncated: false }],
      selectedQuotes: [{ text: '引用内容', role: 'user' as const, turnNumber: 1 }],
    },
    '请修复构建',
    'agent',
  )
  return {
    preambleParts,
    turnParts,
    piSystemKnown: true,
    agentRole: 'main',
    contextFiles: [{ path: '/proj/AGENTS.md', content: 'AGENTS.md 规则：使用 Bun 测试。' }],
    skillNames: [],
    ...overrides,
  }
}

function samplePayload(basis: PromptAssemblyBasis, options: { duplicateToolResult?: boolean } = {}) {
  const preamble = basis.preambleParts.map((part) => part.text).join('\n\n')
  const system = [
    'You are a coding assistant running inside pi.',
    '<tools>\n- read: Read file\n</tools>',
    '<rules>\n- Be concise\n</rules>',
    '<docs>\nPi docs\n</docs>',
    `<addendum>\n${preamble}\n</addendum>`,
    `<project_context>\n<project_instructions path="/proj/AGENTS.md">\n${basis.contextFiles![0]!.content}\n</project_instructions>\n</project_context>`,
    '<model>\nmodel-x\n</model>',
    '<cwd>\n/proj\n</cwd>',
  ].join('\n')
  const toolResult = 'SECRET_PAYLOAD_SHOULD_NOT_APPEAR：文件内容很长'.repeat(6)
  const messages: unknown[] = [
    { role: 'user', content: '上一轮的历史需求：保留原有接口' },
    {
      role: 'assistant',
      content: '我先读文件',
      tool_calls: [
        {
          id: 'call-1',
          type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: 'src/a.ts' }) },
        },
        {
          id: 'call-2',
          type: 'function',
          function: { name: 'skill', arguments: JSON.stringify({ name: 'weekly-report' }) },
        },
        {
          id: 'call-3',
          type: 'function',
          function: { name: 'delegate_agents', arguments: JSON.stringify({ tasks: [{ task: 'x' }] }) },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call-1', content: toolResult },
    ...(options.duplicateToolResult ? [{ role: 'tool', tool_call_id: 'call-1', content: toolResult }] : []),
    { role: 'tool', tool_call_id: 'call-2', content: '# 技能：weekly-report\n\n步骤一：统计提交。' },
    { role: 'tool', tool_call_id: 'call-3', content: '子 Agent 结果：完成分析。' },
    {
      role: 'user',
      content:
        'The conversation history before this point was compacted into the following summary:\n\n<summary>\n保留原有接口，修复构建。\n</summary>',
    },
    { role: 'assistant', content: '好的，继续修复。' },
    { role: 'user', content: basis.turnParts.full },
  ]
  return {
    model: 'mock-model',
    stream: true,
    system,
    tools: [
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'Read file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      },
      {
        type: 'function',
        function: {
          name: 'bash',
          description: 'Run bash',
          parameters: { type: 'object', properties: { command: { type: 'string' } } },
        },
      },
    ],
    messages,
  }
}

describe('Round 24 上下文组成观测', () => {
  it('按 15 类来源+无法识别来源统计，字符总数与请求体序列化总量守恒且不重复累计', () => {
    const basis = buildBasis()
    const payload = samplePayload(basis)
    const result = computeContextUsage(payload, basis, { requestId: 3 })
    const sources = new Set(result.entries.map((entry) => entry.source))
    // 核心来源全部出现
    for (const expected of [
      'system_prompt',
      'dynamic_rules',
      'tool_schema',
      'project_rules',
      'agents_md',
      'skill_index',
      'active_skill_body',
      'long_term_memory',
      'session_summary',
      'user_history',
      'assistant_history',
      'tool_calls_results',
      'current_user_task',
      'multi_agent_context',
      'protocol_overhead',
    ] as const) {
      expect(sources.has(expected), `${expected} missing`).toBe(true)
    }
    expect(CONTEXT_USAGE_SOURCES.length).toBe(16)
    // 字符守恒：所有来源之和 === 实际请求体 JSON 字符数（无重复累计）。
    expect(result.totals.characters).toBe(JSON.stringify(payload).length)
    // 每个条目都有可核对的字节/估算与策略标记。
    for (const entry of result.entries) {
      expect(entry.characters).toBeGreaterThan(0)
      expect(entry.utf8Bytes).toBeGreaterThan(0)
      expect(entry.estimatedTokens).toBe(Math.ceil(entry.characters / 4))
      expect(typeof entry.stablePrefix).toBe('boolean')
      expect(typeof entry.compressible).toBe('boolean')
      expect(typeof entry.mustKeep).toBe('boolean')
      expect(entry.sourceId.length).toBeGreaterThan(0)
      expect(entry.characterMeasurement).toBe('exact-from-request-body')
      expect(entry.tokenMeasurement).toBe('conservative-estimate')
    }
    // 稳定前缀包含项目规则/AGENTS.md/工具 Schema/系统固定提示词。
    const stableSources = new Set(
      result.entries.filter((entry) => entry.stablePrefix).map((entry) => entry.source),
    )
    expect(stableSources.has('system_prompt')).toBe(true)
    expect(stableSources.has('tool_schema')).toBe(true)
    expect(stableSources.has('project_rules')).toBe(true)
    expect(stableSources.has('agents_md')).toBe(true)
    expect(stableSources.has('current_user_task')).toBe(false)
    // 测量口径明确区分 provider actual / local estimate / 不可用。
    expect(result.measurements.providerInputTokens).toBe('unavailable')
    expect(result.measurements.localTokenizer).toBe('unavailable')
    expect(result.measurements.estimatedTokens).toBe('conservative-estimate')
    expect(result.providerUsage.inputTokens).toBeNull()
  })

  it('脱敏：观测结果不保存消息正文、源码或凭据内容', () => {
    const basis = buildBasis()
    const payload = samplePayload(basis)
    const result = computeContextUsage(payload, basis, {
      providerUsage: { input: 1234, cacheRead: 900 },
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('SECRET_PAYLOAD_SHOULD_NOT_APPEAR')
    expect(serialized).not.toContain('export const a = 1')
    expect(serialized).not.toContain('NIOMA.md 项目规则')
    expect(serialized).not.toContain('请修复构建')
    expect(result.redaction.contentStored).toBe(false)
    expect(result.measurements.providerInputTokens).toBe('provider-actual')
    expect(result.providerUsage).toEqual({ inputTokens: 1234, cacheReadTokens: 900, cacheWriteTokens: null })
  })

  it('识别重复且未变化的工具结果注入，并标记重复条目', () => {
    const basis = buildBasis()
    const single = computeContextUsage(samplePayload(basis), basis)
    const duplicated = computeContextUsage(samplePayload(basis, { duplicateToolResult: true }), basis)
    expect(duplicated.duplicates.count).toBeGreaterThan(0)
    expect(duplicated.duplicates.characters).toBeGreaterThan(0)
    const resultEntry = duplicated.entries.find(
      (entry) => entry.source === 'tool_calls_results' && entry.sourceId.includes(':result:'),
    )
    expect(resultEntry?.duplicateInjection).toBe(true)
    expect(resultEntry?.duplicateInjectionCharacters).toBeGreaterThan(0)
    expect(resultEntry?.duplicateOf).toBeTruthy()
    // 重复出现的内容仍作为可见上下文计入总字符（不凭空减少请求规模），但冗余量被单独报告。
    expect(duplicated.totals.characters).toBeGreaterThan(single.totals.characters)
  })

  it('子 Agent 上下文单独归入多 Agent 协作上下文', () => {
    const basis = buildBasis({ agentRole: 'child' })
    const payload = samplePayload(basis)
    const result = computeContextUsage(payload, basis, { agentRole: 'child' })
    expect(result.agentRole).toBe('child')
    expect(result.entries.some((entry) => entry.source === 'multi_agent_context' && entry.sourceId.includes('delegated_task'))).toBe(true)
    expect(result.entries.some((entry) => entry.source === 'user_history')).toBe(false)
    expect(result.entries.some((entry) => entry.source === 'multi_agent_context')).toBe(true)
  })

  it('未提供请求体时返回空但完整的结构，不伪造 Provider 用量', () => {
    const basis = buildBasis()
    const result = computeContextUsage(null, basis)
    expect(result.totals.characters).toBe(0)
    expect(result.providerUsage.inputTokens).toBeNull()
    expect(result.measurements.providerInputTokens).toBe('unavailable')
    expect(result.notObserved.length).toBeGreaterThan(0)
  })
})
