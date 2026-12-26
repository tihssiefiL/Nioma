import { describe, expect, it } from 'vitest'
import {
  buildRequestDiff,
  computePromptSources,
  estimateToolTokens,
  extractRequestParams,
  promptBlocks,
  type PromptAssemblyBasis,
} from './execution-timeline-analysis'
import { buildSystemPreambleSections, buildTurnPromptParts } from './prompt-context'

function basisFor(input: string): PromptAssemblyBasis {
  const preambleParts = buildSystemPreambleSections(
    {
      projectInstructions: '项目规则：永远使用中文回答。',
      memory: [{ id: 'm1', text: '用户偏好简洁回答', source: 'global', createdAt: 1 } as never],
      skills: [{ name: 'demo-skill', description: '演示技能', location: '/tmp/demo/SKILL.md' } as never],
      pluginConfigs: [
        {
          pluginId: 'demo',
          pluginName: '演示插件',
          entries: [{ key: 'lang', title: '语言', value: '中文' }],
        } as never,
      ],
      todos: [{ id: 't1', text: '待办一', done: false } as never],
    },
    'agent',
  )
  const turnParts = buildTurnPromptParts(
    { selectedQuotes: [{ text: '被引用的原文', role: 'assistant', turnId: 'old' } as never] },
    input,
    'agent',
  )
  return {
    preambleParts,
    turnParts,
    piSystemKnown: true,
    contextFiles: [{ path: 'AGENTS.md', content: 'Pi 加载的项目规则内容' }],
    skillNames: ['pi-skill'],
  }
}

function requestBody(input: string): Record<string, unknown> {
  const basis = basisFor(input)
  const preamble = basis.preambleParts.map((part) => part.text).join('\n\n')
  const system = [
    'You are pi coding assistant.',
    `<tools>\n- read: read files\n</tools>`,
    `<rules>\n- Be concise\n</rules>`,
    `<docs>\n- docs path\n</docs>`,
    `<addendum>\n${preamble}\n</addendum>`,
    `<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="AGENTS.md">\nPi 加载的项目规则内容\n</project_instructions>\n</project_context>`,
    `<skills>\n<available_skills>\n  <name>pi-skill</name>\n  <description>Pi 技能</description>\n</available_skills>\n</skills>`,
    `<model>\nYou are powered by the model demo-model.\n</model>`,
    `<cwd>\n/project\n</cwd>`,
  ].join('\n\n')
  return {
    model: 'demo-model',
    temperature: 0.3,
    max_tokens: 2048,
    stream: true,
    system,
    tools: [
      { type: 'function', function: { name: 'read', description: 'read', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'mcp__demo__search', description: 'search', parameters: { type: 'object' } } },
    ],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '上一轮问题' }] },
      { role: 'assistant', content: [{ type: 'text', text: '上一轮回答' }] },
      { role: 'tool', tool_call_id: 'call_1', content: '工具返回内容' },
      { role: 'user', content: [{ type: 'text', text: basis.turnParts.full }, { type: 'image_url', image_url: { url: 'data:image/png;base64,abcd' } }] },
    ],
  }
}

describe('execution timeline prompt source analysis', () => {
  it('attributes real assembly parts without double counting and leaves unknown residual', () => {
    const body = requestBody('请分析这个模块')
    body.system = `${body.system}\n\n<extension>\n无法识别的一段额外系统内容\n</extension>`
    const source = computePromptSources(body, basisFor('请分析这个模块'))
    expect(source.totalChars).toBeGreaterThan(0)
    const sum = source.entries.reduce((total, entry) => total + entry.chars, 0)
    expect(sum).toBe(source.totalChars)
    expect(source.entries.reduce((total, entry) => total + entry.share, 0)).toBeCloseTo(1, 6)
    const categories = new Set(source.entries.map((entry) => entry.category))
    expect(categories.has('nioma_base')).toBe(true)
    expect(categories.has('project_rules')).toBe(true)
    expect(categories.has('memory')).toBe(true)
    expect(categories.has('skills')).toBe(true)
    expect(categories.has('plugin')).toBe(true)
    expect(categories.has('project_context')).toBe(true)
    expect(categories.has('mcp_tools')).toBe(true)
    expect(categories.has('tool_results')).toBe(true)
    expect(categories.has('history')).toBe(true)
    expect(categories.has('user_input')).toBe(true)
    expect(categories.has('unknown')).toBe(true)
    expect(source.entries.some((entry) => entry.label.includes('MCP 工具'))).toBe(true)
    expect(source.entries.some((entry) => entry.label.includes('AGENTS.md'))).toBe(true)
    expect(source.entries.every((entry) => entry.estimatedTokens === Math.ceil(entry.chars / 4))).toBe(true)
    expect(source.omittedMedia).toBe(1)
    expect(source.unknownChars).toBeGreaterThan(0)
    expect(source.unknownChars).toBeLessThan(400)
  })

  it('marks everything unknown when no assembly basis exists', () => {
    const body = requestBody('无组装信息')
    const source = computePromptSources(body, {
      preambleParts: [],
      turnParts: { context: [], separator: '', userInputBlock: '用户任务：\n无组装信息', full: '用户任务：\n无组装信息' },
      piSystemKnown: false,
    })
    expect(source.entries.some((entry) => entry.category === 'unknown' && entry.label === '系统提示词未归因部分')).toBe(true)
    expect(source.entries.some((entry) => entry.category === 'mcp_tools')).toBe(true)
  })

  it('extracts only real parameter fields and tool estimates', () => {
    const body = requestBody('估算工具')
    expect(extractRequestParams(body)).toEqual({ model: 'demo-model', temperature: 0.3, max_tokens: 2048, stream: true })
    expect(estimateToolTokens(body)).toEqual({ toolCallEstimate: 0, toolResultEstimate: Math.ceil('工具返回内容'.length / 4) })
    const blocks = promptBlocks(body)
    expect(blocks[0]?.label).toBe('系统')
    expect(blocks.some((block) => block.label === '工具返回')).toBe(true)
  })

  it('diffs adjacent requests: messages, system prompt, tools, params, tokens and cache', () => {
    const before = requestBody('第一次请求')
    const after = requestBody('第二次请求')
    after.temperature = 0.7
    after.system = `${String(after.system)}\n\n<extra>\n新增系统规则\n</extra>`
    ;(after.tools as unknown[]).push({
      type: 'function',
      function: { name: 'grep', description: 'grep files', parameters: { type: 'object' } },
    })
    ;(after.messages as unknown[]).push({ role: 'assistant', content: [{ type: 'text', text: '刚刚新增的回答' }] })
    const diff = buildRequestDiff(1, 2, before, after, { contextTokens: 100, cacheHitRate: 0.1 }, { contextTokens: 180, cacheHitRate: 0.25 })
    expect(diff.from).toBe(1)
    expect(diff.to).toBe(2)
    expect(diff.systemPrompt.changed).toBe(true)
    expect(diff.messages.added.some((item) => item.preview.includes('刚刚新增的回答'))).toBe(true)
    expect(diff.messages.changed.some((item) => item.label.includes('user'))).toBe(true)
    expect(diff.tools.added.map((item) => item.name)).toEqual(['grep'])
    expect(diff.params.changed).toEqual([
      expect.objectContaining({ key: 'temperature', before: '0.3', after: '0.7' }),
    ])
    expect(diff.contextTokens.delta).toBe(80)
    expect(diff.cacheHitRate.delta).toBeCloseTo(0.15, 6)
    expect(diff.newContent.some((item) => (item.label ?? '').includes('grep'))).toBe(true)
    expect(diff.newContent.some((item) => (item.label ?? '').includes('系统提示词新增'))).toBe(true)
    expect(diff.diffText).toContain('请求 #1 → #2')
    expect(diff.diffText).toContain('本次新增内容与 Token 估算')
  })
})
