/**
 * Round 24.4.1 P0-6：失败回退验证（真实 Pi SDK + Mock Provider + 适配器故障注入）。
 * 覆盖：工具搜索不可用、连续无结果/发现循环、SDK 动态激活异常、Provider 拒绝声明变化、
 * 模型请求未声明工具、声明超预算、MCP 服务异常、恢复状态不兼容。
 * 断言：会话级单向回退、原因可追踪、不回切 A/D、不无限重试、不重复副作用、不破坏历史。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { ToolLoadingAdapter, reconcileRestoredLoadout } from './d-mode-adapter'
import { createFixtureMcpServer } from './mcp-fixture'
import { collectDiscoveryCalls, collectToolCalls, finalAssistantText } from './discovery'
import { createLabeledResponder } from './test-helpers'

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
  writeFileSync(join(workspace.outside, 'secret.txt'), 'SECRET', 'utf8')
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const providers: MockProviderHandle[] = []
  cleanups.push(() => workspace.cleanup())
  async function provider(
    responder: Parameters<typeof startMockProvider>[0]['responder'],
    options: Partial<Parameters<typeof startMockProvider>[0]> = {},
  ) {
    const p = await startMockProvider({
      modelId: 'r2441-mock-model',
      responder,
      ...options,
    })
    providers.push(p)
    cleanups.push(() => p.stop())
    return p
  }
  return { workspace, agentDir, provider }
}

function args(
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

describe('P0-6 失败回退验证', () => {
  it('工具搜索不可用：发现失败后回退 A，原因可追踪，后续不再回切 D，历史保留', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        搜索不可用: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
          { type: 'text', text: '工具搜索不可用，直接回答' },
        ],
        回退后继续: [{ type: 'text', text: '回退 A 后完成' }],
        再问一次: [{ type: 'text', text: '仍然保持 A' }],
      }),
    )
    const handle = await createRealSdkSession(
      args(env, provider, runtime, { disableToolSearch: true, userInput: '搜索不可用' }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('搜索不可用')
    const calls = collectToolCalls(handle.session.messages)
    const searchCall = calls.find((call) => call.name === 'tool_search')
    expect(searchCall?.ok).toBe(false)
    expect(provider.requests[0]!.tools.map((tool) => tool.name)).not.toContain('tool_search')
    // 发现不可用 → 会话级单向回退
    expect(handle.adapter.fallbackToFull('tool_search_unavailable')).toBe(true)
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_search_unavailable'])
    const expected = fullAuthorized(handle)
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(expected)
    await handle.prompt('回退后继续')
    const reqAfterFallback = provider.requests.at(-1)!
    expect(reqAfterFallback.tools.map((tool) => tool.name).sort()).toEqual(expected)
    expect(reqAfterFallback.tools.map((tool) => tool.name)).not.toContain('tool_search')
    expect(reqAfterFallback.bodyText).toContain('搜索不可用')
    expect(finalAssistantText(handle.session.messages)).toContain('回退 A 后完成')
    // 再问一次仍为 A，不反复切换
    await handle.prompt('再问一次')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(provider.requests.at(-1)!.tools.map((tool) => tool.name).sort()).toEqual(expected)
    expect(provider.requests.length).toBe(4)
  })

  it('工具发现循环（总调用上限）：触发一次回退 A，请求有界，不重复执行副作用工具', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const provider = await env.provider(
      createLabeledResponder({
        发现循环: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
          { type: 'text', text: '发现次数达到上限，回退完成' },
        ],
      }),
    )
    const handle = await createRealSdkSession(
      args(env, provider, runtime, { maxDiscoveryCalls: 2, userInput: '发现循环' }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('发现循环')
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_discovery_call_limit'])
    expect(collectDiscoveryCalls(handle.session.messages)).toHaveLength(2)
    // 回退发生在第 2 次发现之后：最终请求声明完整授权集合，且没有继续无限发现
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests.at(-1)!.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(finalAssistantText(handle.session.messages)).toContain('回退完成')
    // 副作用工具（web_search）未因回退被重复执行
    expect(runtime.state.webSearchCalls).toEqual([])
  })

  it('SDK 动态激活异常：捕获异常并回退 A，不产生无限重试', () => {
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
    expect(calls).toBe(1) // initialize 成功调用一次
    const result = adapter.activateTools(['web_search'])
    expect(result.activationError).toContain('SDK setActiveToolsByName failed')
    expect(result.activated).toEqual([])
    expect(adapter.policy).toBe('A')
    expect(adapter.fallbackActive).toBe(true)
    expect(adapter.state().fallbackReasons).toEqual(['sdk_activation_error'])
    expect(adapter.state().activationFailures).toHaveLength(1)
    expect(adapter.fallbackCount).toBe(1)
    // 回退应用成功后，active 为当前授权完整集合
    expect(session.getActiveToolNames().sort()).toEqual([...known].sort())
    // 再激活/再次回退不重复切换或无限重试
    const again = adapter.activateTools(['page_open'])
    expect(again.rejectedAfterFallback).toBe(true)
    expect(adapter.fallbackToFull('sdk_activation_error')).toBe(false)
    expect(adapter.fallbackCount).toBe(1)
  })

  it('Provider 不接受工具声明变化：400 错误后回退 A，下一轮稳定，历史不破坏', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '官方 SDK 文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    let rejectChanges = true
    let previousTools: string[] | null = null
    const provider = await env.provider(
      createLabeledResponder({
        触发声明变化: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
          { type: 'text', text: '不应到达' },
        ],
        回退后稳定: [{ type: 'text', text: '回退 A 后 Provider 接受' }],
      }),
      {
        beforeRespond: (ctx) => {
          const names = ctx.tools.map((tool) => tool.name).sort()
          const changed =
            previousTools !== null && JSON.stringify(previousTools) !== JSON.stringify(names)
          previousTools = names
          if (rejectChanges && changed) {
            return { type: 'error', status: 400, message: 'tool declaration change is not accepted by provider' }
          }
          return null
        },
      },
    )
    const handle = await createRealSdkSession(
      args(env, provider, runtime, { userInput: '触发声明变化' }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('触发声明变化')
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]!.responseStatus).toBe(400)
    // 历史保留（用户消息 + tool_search 结果），且未执行已发现的 web_search
    expect(handle.session.messages.some((message) => message.role === 'user')).toBe(true)
    expect(collectDiscoveryCalls(handle.session.messages)).toHaveLength(1)
    expect(runtime.state.webSearchCalls).toEqual([])
    expect(handle.adapter.fallbackToFull('provider_rejected_declaration_change')).toBe(true)
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.state().fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    rejectChanges = false
    await handle.prompt('回退后稳定')
    expect(provider.requests).toHaveLength(3)
    const last = provider.requests[2]!
    expect(last.responseStatus).toBe(200)
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.bodyText).toContain('触发声明变化')
    expect(finalAssistantText(handle.session.messages)).toContain('回退 A 后 Provider 接受')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(runtime.state.webSearchCalls).toEqual([])
  })

  it('模型请求未声明工具：拒绝执行、回退 A，副作用工具执行次数保持 0', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        未声明调用: [
          { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }] },
          { type: 'text', text: '未声明工具被拒绝' },
        ],
        回退后继续: [{ type: 'text', text: '回退后再次回答' }],
      }),
    )
    const handle = await createRealSdkSession(args(env, provider, runtime, { userInput: '未声明调用' }))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('未声明调用')
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.name).toBe('web_search')
    expect(calls[0]!.ok).toBe(false)
    expect(runtime.state.webSearchCalls).toEqual([])
    expect(handle.toolExecutions.some((item) => item.name === 'web_search')).toBe(false)
    expect(provider.requests[0]!.tools.map((tool) => tool.name)).not.toContain('web_search')
    expect(handle.adapter.fallbackToFull('undeclared_tool_request')).toBe(true)
    await handle.prompt('回退后继续')
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.bodyText).toContain('未声明调用')
    expect(last.bodyText).toContain('未声明工具被拒绝')
    expect(runtime.state.webSearchCalls).toEqual([])
    expect(handle.adapter.fallbackCount).toBe(1)
  })

  it('工具声明超预算：不做静默截断，触发回退并记录原因', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [{ url: 'https://e.test', title: '文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const provider = await env.provider(
      createLabeledResponder({
        测量声明: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
          { type: 'text', text: '发现完成' },
        ],
        预算回退后: [{ type: 'text', text: '预算回退后完成' }],
      }),
    )
    const handle = await createRealSdkSession(args(env, provider, runtime, { userInput: '测量声明' }))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('测量声明')
    const initialBytes = provider.requests[0]!.toolSchemaUtf8Bytes
    const afterDiscoveryBytes = provider.requests[1]!.toolSchemaUtf8Bytes
    expect(afterDiscoveryBytes).toBeGreaterThan(initialBytes)
    const budgetCheck = handle.adapter.enforceDeclarationBudget(afterDiscoveryBytes, initialBytes)
    expect(budgetCheck.withinBudget).toBe(false)
    expect(budgetCheck.fellBack).toBe(true)
    expect(budgetCheck.reason).toBe('declaration_budget_exceeded')
    expect(handle.adapter.state().fallbackReasons).toEqual(['declaration_budget_exceeded'])
    await handle.prompt('预算回退后')
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(last.bodyText).toContain('测量声明')
    expect(finalAssistantText(handle.session.messages)).toContain('预算回退后完成')
    expect(handle.adapter.fallbackCount).toBe(1)
  })

  it('MCP 服务异常：连接失败不阻塞会话，不暴露/执行 MCP 工具，回退可追踪', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [{ name: 'tool_0', description: '测试记录查询 tool_0', inputSchema: { type: 'object', properties: {} } }],
    })
    mcp.setOnline(false)
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        离线MCP: [{ type: 'text', text: 'MCP 异常时仍可回答' }],
        回退后续: [{ type: 'text', text: 'MCP 回退后完成' }],
      }),
    )
    const handle = await createRealSdkSession(
      args(env, provider, runtime, {
        userInput: '离线MCP',
        mcpServers: [mcp],
        authorizedMcpToolNames: [],
        authorizedToolNames: runtime.effective.map((tool) => tool.name),
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('离线MCP')
    expect(provider.requests).toHaveLength(1)
    expect(provider.requests[0]!.tools.map((tool) => tool.name).some((name) => name.startsWith('mcp__'))).toBe(false)
    expect(finalAssistantText(handle.session.messages)).toContain('MCP 异常时仍可回答')
    expect(mcp.calls).toHaveLength(0)
    expect(handle.adapter.fallbackToFull('mcp_service_error')).toBe(true)
    expect(handle.adapter.state().fallbackReasons).toEqual(['mcp_service_error'])
    await handle.prompt('回退后续')
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name).some((name) => name.startsWith('mcp__'))).toBe(false)
    expect(last.tools.map((tool) => tool.name).sort()).toEqual(fullAuthorized(handle))
    expect(handle.adapter.fallbackCount).toBe(1)
  })

  it('恢复状态不兼容：损坏/旧版元数据安全回退 A，不复活撤销工具', () => {
    const authorized = ['read', 'write', 'web_search']
    const registered = ['read', 'write', 'web_search', 'page_open']
    const incompatibleShapes = [
      { version: 2, policy: 'D', fallbackActive: false, fallbackReasons: [], discoveredToolNames: ['page_open'], categoryAtCreation: null, confidenceAtCreation: null },
      { version: 1, policy: 'X', fallbackActive: false, fallbackReasons: [], discoveredToolNames: [], categoryAtCreation: null, confidenceAtCreation: null },
      { version: 1, policy: 'D', fallbackActive: false, fallbackReasons: [], discoveredToolNames: 'web_search', categoryAtCreation: null, confidenceAtCreation: null },
    ]
    for (const metadata of incompatibleShapes) {
      const decision = reconcileRestoredLoadout({
        metadata: metadata as never,
        currentAuthorizedToolNames: authorized,
        registeredToolNames: registered,
        userInput: '恢复',
        toolSearchAvailable: true,
      })
      expect(decision.policy).toBe('A')
      expect(decision.reason).toBe('incompatible_metadata_default_A')
      expect(decision.declared).toEqual([...authorized].sort())
      expect(decision.declared).not.toContain('page_open')
    }
  })
})
