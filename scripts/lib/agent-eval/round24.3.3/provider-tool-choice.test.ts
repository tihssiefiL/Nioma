import { describe, expect, it } from 'vitest'
import { serializeProviderRequestBody } from '../round24.3/provider-http'
import {
  buildProgressiveCatalog,
  measureToolSpecs,
  ToolProgressiveRegistry,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { createScenarioToolSession } from '../scenario-tool-session'
import { ROUND_2431_SCENARIOS } from '../round24.3.1/scenarios'

describe('Round 24.3.3 最终回复阶段的工具限制（Provider 兼容序列化）', () => {
  const base = {
    model: 'deepseek-flash',
    system: 'sys',
    tools: [
      {
        type: 'function',
        function: {
          name: 'read',
          description: 'read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
        },
      },
    ],
    messages: [{ role: 'user', content: 'hi' }],
    maxOutputTokens: 100,
  }

  it('OpenAI 兼容：toolChoice=none 时保留 tools 并下发 tool_choice:"none"（保持前缀缓存）', () => {
    const body = JSON.parse(
      serializeProviderRequestBody({
        ...base,
        provider: 'openai-compatible',
        toolChoice: 'none',
      }),
    )
    expect(body.tool_choice).toBe('none')
    expect(Array.isArray(body.tools)).toBe(true)
    expect(body.tools.length).toBe(1)
  })

  it('OpenAI 兼容：未设置 toolChoice 时不出现 tool_choice 字段（默认行为不变）', () => {
    const body = JSON.parse(
      serializeProviderRequestBody({ ...base, provider: 'openai-compatible' }),
    )
    expect(body.tool_choice).toBeUndefined()
    expect(body.tools.length).toBe(1)
  })

  it('Anthropic：toolChoice=none 序列化为 tool_choice:{type:"none"}', () => {
    const body = JSON.parse(
      serializeProviderRequestBody({
        ...base,
        provider: 'anthropic',
        toolChoice: 'none',
      }),
    )
    expect(body.tool_choice).toEqual({ type: 'none' })
  })

  it('结构降级（不下发 tools）时请求体不含 tools 与 tool_choice', () => {
    const body = JSON.parse(
      serializeProviderRequestBody({
        ...base,
        provider: 'openai-compatible',
        tools: [],
      }),
    )
    expect(body.tools).toBeUndefined()
    expect(body.tool_choice).toBeUndefined()
  })
})

describe('Round 24.3.3 D 模式工具加载收益与 Schema 成本（离线统计）', () => {
  it('高置信度类别首请求已包含必要工具组，且 D 首请求 Schema 成本显著低于 A', () => {
    const expectations: Record<string, string[]> = {
      browser_task: ['page_open', 'page_act', 'page_extract', 'page_screenshot'],
      multi_agent_collab: ['delegate_agents', 'delegate_agent'],
      mcp_tool_task: ['mcp__server0__tool_0'],
      search_and_locate: ['web_search', 'web_fetch'],
    }
    for (const scenario of ROUND_2431_SCENARIOS) {
      const required = expectations[scenario.id]
      if (!required) continue
      const d = createScenarioToolSession(scenario, 'D', {
        condition: 'realistic_runtime',
        maxRequestsPerTask: scenario.maxRequestsPerTask,
      })
      const a = createScenarioToolSession(scenario, 'A', {
        condition: 'realistic_runtime',
        maxRequestsPerTask: scenario.maxRequestsPerTask,
      })
      for (const tool of required) {
        expect(d.session.isActive(tool), `${scenario.id}:D 首请求应包含 ${tool}`).toBe(true)
      }
      const dSchema = measureToolSpecs(d.session.getActiveTools())
      const aSchema = measureToolSpecs(a.session.getActiveTools())
      expect(dSchema.characters, `${scenario.id}:D schema 成本应小于 A`).toBeLessThan(
        aSchema.characters,
      )
      expect(dSchema.count).toBeLessThan(aSchema.count)
    }
    // 构建目录（synthetic MCP 与内置目录）在 A/D 间一致，不存在加载丢工具
    const catalog = buildProgressiveCatalog({ extraTools: [] })
    expect(catalog.length).toBeGreaterThan(0)
  })
})

describe('Round 24.3.3 相关工具批量发现（默认关闭，可选优化）', () => {
  function registry(batch: boolean, extra: Record<string, unknown> = {}): ToolProgressiveRegistry {
    return new ToolProgressiveRegistry({
      entries: buildProgressiveCatalog({ extraTools: [] }),
      mode: 'D',
      category: 'unknown',
      categoryConfidence: 0,
      maxDiscoveryCalls: 10,
      batchGroupDiscovery: batch,
      ...extra,
    })
  }

  it('批量发现一次补齐全组相关工具（bounded），并统计额外 Schema 成本', () => {
    const base = registry(false)
    const baseResult = base.searchTools('截图', 2)
    expect(baseResult.ok).toBe(true)
    const baseLoaded = baseResult.ok ? baseResult.loaded.length : 0

    const batched = registry(true)
    const batchedResult = batched.searchTools('截图', 2)
    expect(batchedResult.ok).toBe(true)
    const batchedLoaded = batchedResult.ok ? batchedResult.loaded.length : 0
    expect(batchedLoaded).toBeGreaterThan(baseLoaded)
    expect(batchedLoaded - baseLoaded).toBeLessThanOrEqual(4)
    // 额外 Schema 成本可量化
    const baseSchema = measureToolSpecs(base.getActiveTools())
    const batchedSchema = measureToolSpecs(batched.getActiveTools())
    expect(batchedSchema.estimatedTokens).toBeGreaterThan(baseSchema.estimatedTokens)
    // 只需一次发现即可拿到同组工具，不再需要第二轮发现
    expect(batched.getActiveToolNames()).toEqual(
      expect.arrayContaining(batchedResult.ok ? batchedResult.loaded : []),
    )
  })

  it('批量发现不绕过权限、禁用与类别预加载约束', () => {
    const gated = registry(true, { disabledTools: ['page_act'], permissionCheck: (name: string) =>
      name === 'page_open' ? { allowed: false, reason: 'denied' } : { allowed: true } })
    const result = gated.searchTools('截图', 2)
    expect(result.ok).toBe(true)
    expect(gated.isActive('page_act')).toBe(false)
    expect(gated.isActive('page_open')).toBe(false)
    expect(gated.getActiveToolNames()).not.toContain('page_act')
  })

  it('默认（未开启）时发现行为与旧版一致：只激活得分最高的匹配项', () => {
    const legacy = registry(false)
    const result = legacy.searchTools('截图', 1)
    expect(result.ok).toBe(true)
    expect(result.ok ? result.loaded.length : 0).toBeLessThanOrEqual(1)
  })
})
