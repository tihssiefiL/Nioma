/**
 * Round 24.4.1.1 P1-1：自动回退闭环（真实 Pi SDK / Mock Provider / MCP 夹具 / 故障注入）。
 * 验证自动回退的测试主体不直接调用 fallbackToFull，由适配层自行判断并触发。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedToolRuntime, createIsolatedWorkspace } from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockStep } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { ToolLoadingAdapter, reconcileRestoredLoadout } from './d-mode-adapter'
import { applyRestoredLoadout } from './pi-sdk-session'
import { createFixtureMcpServer } from './mcp-fixture'
import { collectDiscoveryCalls, collectToolCalls, finalAssistantText } from './discovery'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn()
    } catch {
      /* ignore */
    }
  }
})

function setup() {
  const workspace = createIsolatedWorkspace({ files: { 'README.md': '# fixture\n' } })
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const providers: MockProviderHandle[] = []
  cleanups.push(() => workspace.cleanup())
  async function provider(
    steps: Round2441MockStep[],
    options: Partial<Parameters<typeof startMockProvider>[0]> = {},
  ) {
    let cursor = 0
    const p = await startMockProvider({
      modelId: 'r2441-mock-model',
      responder: () => steps[Math.min(cursor++, steps.length - 1)]!,
      ...options,
    })
    providers.push(p)
    cleanups.push(() => p.stop())
    return p
  }
  return { workspace, agentDir, provider }
}

function baseArgs(
  env: ReturnType<typeof setup>,
  provider: MockProviderHandle,
  runtime: ReturnType<typeof createIsolatedToolRuntime>,
  extra: Partial<Parameters<typeof createRealSdkSession>[0]> = {},
): Parameters<typeof createRealSdkSession>[0] {
  return {
    agentDir: env.agentDir,
    projectDir: env.workspace.root,
    baseUrl: provider.baseUrl,
    tools: runtime.effective,
    mode: 'D',
    userInput: '你好',
    planApproval: false,
    ...extra,
  }
}

function fullAuthorized(handle: RealSdkSessionHandle): string[] {
  return handle.authorization
    .current()
    .filter((name) => handle.registeredToolNames.includes(name))
    .sort()
}

describe('P1-1 自动回退闭环', () => {
  it('tool_search 不可用：由适配层自动回退 A（无需手动调用），下一轮声明正确且只回退一次', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'text', text: '搜索不可用时先回答' },
      { type: 'text', text: '自动回退后完成' },
    ])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, { disableToolSearch: true }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('搜索不可用')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.fallbackCount).toBe(0)
    await handle.prompt('回退后继续')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_search_unavailable'])
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.tools.map((tool) => tool.name)).not.toContain('tool_search')
    expect(last.bodyText).toContain('搜索不可用')
    expect(finalAssistantText(handle.session.messages)).toContain('自动回退后完成')
  })

  it('24.4.5 两次空搜索后下一次只声明授权工具', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'missing_a' } }] },
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'missing_b' } }] },
      { type: 'text', text: '无法找到此工具' },
    ])
    const handle = await createRealSdkSession({ ...baseArgs(env, provider, runtime), maxNoProgressDiscoveries: 2 })
    cleanups.push(() => handle.cleanup())
    await handle.prompt('连续无进展搜索')
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_search_no_progress'])
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests[2]!.tools.map(t => t.name).sort()).toEqual(fullAuthorized(handle))
    expect(handle.blockedToolCalls).toEqual([])
  })

  it('连续搜索无结果：自动回退 A，原因准确，请求有界且无副作用重复执行', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_a' } }] },
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_b' } }] },
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_c' } }] },
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_d' } }] },
      { type: 'text', text: '无结果回退完成' },
    ])
    const handle = await createRealSdkSession(baseArgs(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('连续无进展搜索')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_search_no_progress'])
    // 第三次搜索触发回退，只有回退后新增的第四次应记为越权。
    expect(handle.blockedToolCalls).toEqual([{ tool: 'tool_search', reason: 'TOOL_NOT_AUTHORIZED', round: 1 }])
    expect(provider.requests.length).toBeLessThanOrEqual(6)
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(runtime.state.webSearchCalls).toEqual([])
    expect(finalAssistantText(handle.session.messages)).toContain('回退')
  })

  it('搜索调用达到上限：自动回退 A 且不无限重试', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'text', text: '达到上限回退完成' },
    ])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, { maxDiscoveryCalls: 2 }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('触发发现上限')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_discovery_call_limit'])
    expect(collectDiscoveryCalls(handle.session.messages)).toHaveLength(2)
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests.at(-1)!.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
  })

  it('SDK 动态激活异常：自动捕获并回退一次，不无限重试', () => {
    const known = ['read', 'write', 'web_search', 'page_open']
    let calls = 0
    let active = ['read', 'write', 'tool_search']
    const session = {
      getActiveToolNames: () => [...active],
      setActiveToolsByName(names: string[]) {
        calls += 1
        if (calls === 2) throw new Error('SDK setActiveToolsByName failed')
        active = [...new Set(names)].filter((name) => known.includes(name) || name === 'tool_search')
      },
    }
    const adapter = new ToolLoadingAdapter({
      currentAuthorized: () => known,
      registeredTools: () => known,
      initialMode: 'D',
    })
    adapter.attachSession(session)
    adapter.initialize({ userInput: '你好', toolSearchAvailable: true })
    const result = adapter.activateTools(['web_search'])
    expect(result.activationError).toContain('SDK setActiveToolsByName failed')
    expect(adapter.policy).toBe('A')
    expect(adapter.fallbackActive).toBe(true)
    expect(adapter.fallbackCount).toBe(1)
    expect(adapter.state().fallbackReasons).toEqual(['sdk_activation_error'])
    expect(session.getActiveToolNames().sort()).toEqual([...known].sort())
    // 回退后再次激活不再重试/累计
    const again = adapter.activateTools(['page_open'])
    expect(again.rejectedAfterFallback).toBe(true)
    expect(adapter.fallbackCount).toBe(1)
  })

  it('Provider 拒绝工具声明变化：自动回退 A，下一轮 Provider 收到完整已授权声明且历史保留', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '官方 SDK 文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    let previousTools: string[] | null = null
    let rejectsRemaining = 1
    const provider = await env.provider(
      [
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
        { type: 'text', text: '回退 A 后 Provider 接受' },
      ],
      {
        beforeRespond: (ctx) => {
          const names = ctx.tools.map((tool) => tool.name).sort()
          const changed =
            previousTools !== null && JSON.stringify(previousTools) !== JSON.stringify(names)
          previousTools = names
          if (changed && rejectsRemaining > 0) {
            rejectsRemaining -= 1
            return { type: 'error', status: 400, message: 'tool declaration change is not accepted by provider' }
          }
          return null
        },
      },
    )
    const handle = await createRealSdkSession(baseArgs(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('触发声明变化')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.state().pendingFailureReasons).toEqual(['provider_rejected_declaration_change'])
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]!.responseStatus).toBe(400)
    await handle.prompt('回退后稳定')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    expect(provider.requests).toHaveLength(3)
    const last = provider.requests[2]!
    expect(last.responseStatus).toBe(200)
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.tools.map((tool) => tool.name)).not.toContain('tool_search')
    expect(last.bodyText).toContain('触发声明变化')
    expect(finalAssistantText(handle.session.messages)).toContain('回退 A 后 Provider 接受')
    expect(runtime.state.webSearchCalls).toEqual([])
  })

  it('模型请求未声明工具：自动回退 A，副作用工具执行次数保持 0', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }] },
      { type: 'text', text: '未声明工具被拒绝' },
      { type: 'text', text: '自动回退后再次完成' },
    ])
    const handle = await createRealSdkSession(baseArgs(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('未声明调用')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.state().pendingFailureReasons).toEqual(['undeclared_tool_request'])
    expect(provider.requests[0]!.tools.map((tool) => tool.name)).not.toContain('web_search')
    expect(runtime.state.webSearchCalls).toEqual([])
    await handle.prompt('回退后继续')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['undeclared_tool_request'])
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.bodyText).toContain('未声明调用')
    expect(runtime.state.webSearchCalls).toEqual([])
  })

  it('声明预算超限：工具发现后自动触发回退，下一轮声明完整授权集合', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
      { type: 'text', text: '预算回退后完成' },
    ])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, { maxDeclarationSchemaBytes: 1200 }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('测量声明预算')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['declaration_budget_exceeded'])
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.tools.map((tool) => tool.name)).not.toContain('tool_search')
    expect(finalAssistantText(handle.session.messages)).toContain('预算回退后完成')
  })

  it('MCP 服务异常（初始化连接失败）：自动回退 A，不声明/不执行 MCP 工具', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [{ name: 'tool_0', description: '测试记录查询 tool_0', inputSchema: { type: 'object', properties: {} } }],
    })
    mcp.setOnline(false)
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'text', text: 'MCP 异常时仍可回答' },
      { type: 'text', text: 'MCP 自动回退后完成' },
    ])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, {
        mcpServers: [mcp],
        authorizedMcpToolNames: [],
        authorizedToolNames: runtime.effective.map((tool) => tool.name),
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('离线MCP')
    expect(handle.adapter.state().pendingFailureReasons).toEqual(['mcp_service_error'])
    expect(provider.requests[0]!.tools.map((tool) => tool.name).some((n) => n.startsWith('mcp__'))).toBe(false)
    await handle.prompt('回退后续')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['mcp_service_error'])
    expect(mcp.calls).toHaveLength(0)
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).some((n) => n.startsWith('mcp__'))).toBe(false)
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
  })

  it('模型切换后能力不兼容：自动回退 A，本轮即声明完整授权集合', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([{ type: 'text', text: '切换模型后完成' }])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, {
        secondModelId: 'r2441-mock-model-2',
        verifiedModelIds: ['r2441-mock-model'],
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.session.setModel(handle.modelBundle.secondModel!, { persist: false })
    await handle.prompt('切换模型后请求')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['model_switch_incompatible'])
    const request = provider.requests[0]!
    expect(request.body?.model).toBe('r2441-mock-model-2')
    expect(request.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(request.tools.map((tool) => tool.name)).not.toContain('tool_search')
    expect(finalAssistantText(handle.session.messages)).toContain('切换模型后完成')
  })

  it('会话恢复元数据不兼容：自动按回退 A 应用并保留原因，重复应用不重复累计', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([{ type: 'text', text: '不兼容恢复完成' }])
    const handle = await createRealSdkSession(
      baseArgs(env, provider, runtime, {
        overrideMode: 'A',
        authorizedToolNames: runtime.effective.map((tool) => tool.name),
      }),
    )
    cleanups.push(() => handle.cleanup())
    const corrupt = {
      version: 2,
      policy: 'D',
      fallbackActive: false,
      fallbackReasons: [],
      discoveredToolNames: [],
      categoryAtCreation: null,
      confidenceAtCreation: null,
    } as unknown as Parameters<typeof reconcileRestoredLoadout>[0]['metadata']
    const decision = reconcileRestoredLoadout({
      metadata: corrupt,
      currentAuthorizedToolNames: runtime.effective.map((tool) => tool.name),
      registeredToolNames: runtime.effective.map((tool) => tool.name),
      userInput: '不兼容恢复',
      toolSearchAvailable: true,
    })
    expect(decision.policy).toBe('A')
    expect(decision.reason).toBe('incompatible_metadata_default_A')
    for (let index = 0; index < 3; index += 1) {
      applyRestoredLoadout({
        session: handle.session,
        decision,
        adapter: handle.adapter,
        metadata: corrupt,
        toolSearchAvailable: true,
      })
    }
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackActive).toBe(true)
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toContain('restore_metadata_incompatible')
    await handle.prompt('恢复后请求')
    const request = provider.requests[0]!
    expect(request.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(request.tools.map((tool) => tool.name)).not.toContain('tool_search')
  })

  it('普通网络/限流/认证/余额错误：不回退、不重试（Provider 请求数保持 1）', async () => {
    const cases: Array<{ name: string; status: number; message: string; expected: string }> = [
      { name: '429', status: 429, message: 'rate limit exceeded', expected: 'rate_limited_429' },
      { name: '401', status: 401, message: 'invalid api key', expected: 'auth_failed' },
      { name: '402', status: 402, message: 'insufficient balance', expected: 'insufficient_balance' },
      { name: 'timeout', status: 504, message: 'upstream timeout', expected: 'network_timeout' },
    ]
    for (const item of cases) {
      const env = setup()
      const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
      const provider = await env.provider(
        [],
        { responder: () => ({ type: 'error', status: item.status, message: item.message }) },
      )
      const handle = await createRealSdkSession(baseArgs(env, provider, runtime))
      cleanups.push(() => handle.cleanup())
      await handle.prompt('普通错误不应触发回退')
      expect(provider.requests).toHaveLength(1)
      expect(handle.adapter.policy, item.name).toBe('D')
      expect(handle.adapter.fallbackActive, item.name).toBe(false)
      expect(handle.adapter.fallbackCount, item.name).toBe(0)
      expect(handle.adapter.state().pendingFailureReasons, item.name).toEqual([])
      const diagnostics = handle.adapter.state().failureDiagnostics
      expect(diagnostics.some((d) => d.failure === item.expected && d.fallbackWorthy === false), item.name).toBe(true)
    }
  })
})

void collectToolCalls
