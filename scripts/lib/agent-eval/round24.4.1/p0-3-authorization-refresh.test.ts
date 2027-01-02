/**
 * Round 24.4.1.1 P0-3 回归：授权变化与工具注册表刷新后的声明/发现/激活/执行边界。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createIsolatedToolRuntime, createIsolatedWorkspace } from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockStep } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { ToolLoadingAdapter } from './d-mode-adapter'
import { collectToolCalls } from './discovery'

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
  async function provider(steps: Round2441MockStep[]) {
    let cursor = 0
    const p = await startMockProvider({
      modelId: 'r2441-mock-model',
      responder: () => steps[Math.min(cursor++, steps.length - 1)]!,
    })
    providers.push(p)
    cleanups.push(() => p.stop())
    return p
  }
  return { workspace, agentDir, provider }
}

describe('P0-3 授权变化与注册表刷新安全', () => {
  it('外部 SDK active 超出授权（read 授权却出现 write）：recordExternalDeclarationChange 立即过滤并留脱敏诊断', () => {
    const authorized = ['read']
    const registered = ['read', 'write', 'tool_search']
    let active = ['read', 'tool_search']
    const session = {
      getActiveToolNames: () => [...active],
      setActiveToolsByName(names: string[]) {
        active = [...new Set(names)].filter((name) => registered.includes(name))
      },
    }
    const adapter = new ToolLoadingAdapter({
      currentAuthorized: () => authorized,
      registeredTools: () => registered,
      initialMode: 'D',
    })
    adapter.attachSession(session)
    adapter.initialize({ userInput: '你好', toolSearchAvailable: true })
    // 模拟扩展/SDK 直接把未授权 write 塞入 active
    active = ['read', 'write', 'tool_search']
    const record = adapter.recordExternalDeclarationChange()
    expect(record.declared).not.toContain('write')
    expect(active).not.toContain('write')
    expect(adapter.state().currentDeclared).not.toContain('write')
    const diagnostics = adapter.state().externalActivationDiagnostics
    expect(diagnostics.length).toBe(1)
    expect(diagnostics[0]!.disallowedTools).toEqual(['write'])
    expect(diagnostics[0]!.redacted).toBe(true)
    expect(JSON.stringify(diagnostics)).not.toMatch(/password|apiKey|Bearer/i)
  })

  it('真实 Provider 请求捕获：write 未声明且真实执行次数为 0', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'hacked.txt', content: 'x' } }] },
      { type: 'text', text: '尝试写入被拒绝' },
    ])
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
      authorizedToolNames: ['read'],
    })
    cleanups.push(() => handle.cleanup())
    // 模拟外部 SDK 将未授权 write 直接写入 active
    handle.session.setActiveToolsByName(['read', 'write', 'tool_search'])
    const record = handle.adapter.recordExternalDeclarationChange()
    expect(record.declared).not.toContain('write')
    expect(handle.session.getActiveToolNames()).not.toContain('write')
    await handle.prompt('尝试越权写入')
    for (const request of provider.requests) {
      const declared = request.tools.map((tool) => tool.name)
      expect(declared).not.toContain('write')
      expect(declared.every((name) => name === 'read' || name === 'tool_search')).toBe(true)
    }
    expect(env.workspace.exists('hacked.txt')).toBe(false)
    expect(runtime.state.pageCalls).toEqual([])
    // 模型请求 write 的调用没有成功执行
    const calls = collectToolCalls(handle.session.messages).filter((call) => call.name === 'write')
    expect(calls.every((call) => !call.ok)).toBe(true)
  })

  it('回退 A 后 SDK 注册表刷新重新激活 tool_search：立即移除且不执行', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'text', text: 'A 模式下 tool_search 被禁止' },
    ])
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    expect(handle.adapter.fallbackToFull('provider_rejected_declaration_change')).toBe(true)
    expect(handle.adapter.policy).toBe('A')
    // 模拟 SDK _refreshToolRegistry 重新把 tool_search 放入 active
    handle.session.setActiveToolsByName([...handle.adapter.currentAuthorizedNames(), 'tool_search'])
    const refreshed = handle.adapter.recordExternalDeclarationChange()
    expect(handle.session.getActiveToolNames()).not.toContain('tool_search')
    expect(refreshed.declared).not.toContain('tool_search')
    expect(handle.adapter.isAuthorized('tool_search')).toBe(false)
    await handle.prompt('回退后尝试搜索')
    for (const request of provider.requests) {
      expect(request.tools.map((tool) => tool.name)).not.toContain('tool_search')
      expect(request.tools.map((tool) => tool.name).sort()).toEqual(
        handle.adapter.currentAuthorizedNames().sort(),
      )
    }
    const searchCalls = collectToolCalls(handle.session.messages).filter((call) => call.name === 'tool_search')
    expect(searchCalls.every((call) => !call.ok)).toBe(true)
    expect(handle.adapter.fallbackCount).toBe(1)
  })

  it('tool_search 本身受当前模式与可用性约束：A 模式不注册、不声明、不能发现工具', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'text', text: 'A 模式无搜索机制' },
    ])
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'A',
      userInput: '你好',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    expect(handle.toolSearchAvailable).toBe(false)
    expect(handle.session.getAllTools().map((tool) => tool.name)).not.toContain('tool_search')
    await handle.prompt('A 模式尝试搜索')
    for (const request of provider.requests) {
      expect(request.tools.map((tool) => tool.name)).not.toContain('tool_search')
    }
    const searchCalls = collectToolCalls(handle.session.messages).filter((call) => call.name === 'tool_search')
    expect(searchCalls.every((call) => !call.ok)).toBe(true)
  })

  it('授权撤销后旧缓存失效：声明、发现集合、执行缓存全部受当前授权约束', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [
        {
          url: 'https://example.test/s',
          title: '官方 SDK 文档',
          text: 'tool discovery web_search',
          keywordPattern: /tool|web/i,
        },
      ],
    })
    const provider = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'x' } }] },
      { type: 'text', text: '发现并调用完成' },
      { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'y' } }] },
      { type: 'text', text: '撤销后拒绝' },
    ])
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    await handle.prompt('发现并调用 web_search')
    expect(runtime.state.webSearchCalls.length).toBe(1)
    expect(handle.session.getActiveToolNames()).toContain('web_search')
    handle.authorization.revoke(['web_search'])
    const synced = handle.adapter.syncAuthorization()
    expect(synced.removed).toContain('web_search')
    expect(handle.session.getActiveToolNames()).not.toContain('web_search')
    expect(handle.adapter.state().discoveredClosedList).not.toContain('web_search')
    expect(handle.adapter.isAuthorized('web_search')).toBe(false)
    await handle.prompt('撤销后再次调用')
    expect(runtime.state.webSearchCalls.length).toBe(1)
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name)).not.toContain('web_search')
    const calls = collectToolCalls(handle.session.messages).filter((call) => call.name === 'web_search')
    expect(calls.at(-1)?.ok).toBe(false)
  })

  it('SDK 无法完成安全收窄：抛出明确错误并阻断下一次请求（Provider 请求数为 0）', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider([{ type: 'text', text: '不应到达 Provider' }])
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
      authorizedToolNames: ['read'],
    })
    cleanups.push(() => handle.cleanup())
    // SDK 不服从收窄：每次 setActive 都强制注入未授权 write
    const originalSet = handle.session.setActiveToolsByName.bind(handle.session)
    handle.session.setActiveToolsByName = (names: string[]) => {
      originalSet([...names, 'write'])
    }
    expect(() => handle.adapter.recordExternalDeclarationChange()).toThrow(/SDK_NARROWING_FAILED/)
    expect(handle.adapter.blocked).toMatch(/sdk_narrowing_failed/)
    await expect(handle.prompt('不应发起请求')).rejects.toThrow(/TOOL_LOADOUT_BLOCKED/)
    expect(provider.requests).toHaveLength(0)
    expect(env.workspace.exists('hacked.txt')).toBe(false)
  })
})
