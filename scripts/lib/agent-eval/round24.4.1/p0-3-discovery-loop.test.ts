/**
 * Round 24.4.1 P0-3：真实工具发现闭环（真实 Pi AgentSession + 本地 Mock Provider）。
 * 覆盖：单工具发现、多工具发现、重复发现、不存在工具、无权限工具、MCP deferred、
 * 已激活工具再次搜索、发现失败与回退。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockResponder } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { createFixtureMcpServer, type FixtureMcpServerHandle } from './mcp-fixture'
import {
  buildRedactedRoundEvidence,
  collectDiscoveryCalls,
  finalAssistantText,
} from './discovery'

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
  const workspace = createIsolatedWorkspace({
    files: { 'README.md': '# fixture\nhello world\n' },
  })
  writeFileSync(join(workspace.outside, 'secret.txt'), 'outside', 'utf8')
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const providers: MockProviderHandle[] = []
  cleanups.push(() => workspace.cleanup())
  const runtime = createIsolatedToolRuntime({
    workspace,
    webDocs: [
      {
        url: 'https://example.test/sdk',
        title: '官方 SDK 文档：工具发现',
        text: 'tool discovery deferred tools 官方文档说明',
        keywordPattern: /tool|工具发现|发现|sdk/i,
      },
    ],
  })
  async function provider(responder: Round2441MockResponder) {
    const p = await startMockProvider({ modelId: 'r2441-mock-model', responder })
    providers.push(p)
    cleanups.push(() => p.stop())
    return p
  }
  return { workspace, agentDir, runtime, provider, providers }
}

async function makeD(
  env: ReturnType<typeof setup>,
  provider: MockProviderHandle,
  extra: Partial<Parameters<typeof createRealSdkSession>[0]> = {},
): Promise<RealSdkSessionHandle> {
  const handle = await createRealSdkSession({
    agentDir: env.agentDir,
    projectDir: env.workspace.root,
    baseUrl: provider.baseUrl,
    tools: env.runtime.effective,
    mode: 'D',
    userInput: '你好',
    planApproval: false,
    ...extra,
  })
  cleanups.push(() => handle.cleanup())
  return handle
}

function scripted(steps: Array<Parameters<Round2441MockResponder>[0] extends never ? never : any>) {
  let index = 0
  return (): any => {
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    return step
  }
}

describe('P0-3 真实工具发现闭环', () => {
  it('单工具发现五阶段闭环：初始声明 → tool_search → 声明更新 → 调用新工具 → 最终回复', async () => {
    const env = setup()
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
        { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }] },
        { type: 'text', text: '最终回复：已发现并调用 web_search，官方文档可查。' },
      ]),
    )
    const handle = await makeD(env, provider)
    expect(handle.extensionErrors).toEqual([])
    await handle.prompt('请先发现联网搜索工具再回答问题')
    expect(provider.requests).toHaveLength(3)
    const rounds = buildRedactedRoundEvidence(provider.requests)
    // 第一轮（请求1）只有初始工具集合，模型调用 tool_search
    expect(rounds[0]!.declaredToolNames).toContain('tool_search')
    expect(rounds[0]!.declaredToolNames).not.toContain('web_search')
    expect(rounds[0]!.declaredToolNames).not.toContain('page_open')
    // 第二轮后的 Provider 请求（请求2）真实出现新发现工具
    expect(rounds[1]!.declaredToolNames).toContain('web_search')
    expect(rounds[1]!.addedTools).toContain('web_search')
    expect(provider.requests[1]!.bodyText).toContain('tool discovery')
    // 第三轮（请求3）返回最终回复
    expect(rounds[2]!.declaredToolNames).toContain('web_search')
    expect(finalAssistantText(handle.session.messages)).toContain('最终回复')
    // 逐轮脱敏证据不含正文/密钥；仅计数与名称
    const serialized = JSON.stringify(rounds)
    expect(serialized).not.toContain('最终回复：已发现')
    expect(serialized).not.toContain('hello world')
    // 工具发现与执行真实发生
    const discovery = collectDiscoveryCalls(handle.session.messages)
    expect(discovery).toHaveLength(1)
    expect(discovery[0]!.loaded).toContain('web_search')
    expect(discovery[0]!.ok).toBe(true)
    expect(env.runtime.state.webSearchCalls).toEqual(['tool discovery'])
    // active 集合与真实请求声明一致（无隐藏）
    expect(rounds[2]!.declaredToolNames.slice().sort()).toEqual(
      handle.session.getActiveToolNames().slice().sort(),
    )
    // 适配器未误回退
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.state().fallbackActive).toBe(false)
  })

  it('多工具发现与已激活工具再次搜索：重复搜索结果去重、已激活保持、不重复声明', async () => {
    const env = setup()
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
        { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }] },
        { type: 'text', text: '多工具发现闭环完成' },
      ]),
    )
    const handle = await makeD(env, provider)
    await handle.prompt('打开页面并重复搜索')
    expect(provider.requests).toHaveLength(4)
    const discovery = collectDiscoveryCalls(handle.session.messages)
    expect(discovery).toHaveLength(2)
    expect(discovery[0]!.loaded.length).toBeGreaterThanOrEqual(2)
    expect(discovery[0]!.loaded).toContain('web_search')
    expect(discovery[0]!.loaded).toContain('web_fetch')
    // 第二次搜索时匹配工具已激活，Pi 从候选中排除 → 无新加载（去重/保持已激活）
    expect(discovery[1]!.loaded).toEqual([])
    expect(discovery[1]!.noProgress).toBe(true)
    expect(discovery[1]!.text).toMatch(/No matching tools found|已|Loaded/i)
    // 新工具在后续请求声明中出现且不重复
    const req2 = provider.requests[2]!.tools.map((tool) => tool.name)
    for (const name of discovery[0]!.loaded) {
      expect(req2).toContain(name)
    }
    expect(new Set(req2).size).toBe(req2.length)
    const req3 = provider.requests[3]!.tools.map((tool) => tool.name)
    expect(req3.slice().sort()).toEqual(req2.slice().sort())
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(req3.slice().sort())
    // 已发现工具真实执行（只调用已授权的 web_search，不调用会联网的 web_fetch）
    expect(env.runtime.state.webSearchCalls).toEqual(['tool discovery'])
    // 仅一次无进展，不触发回退（阈值 3）
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.state().discoveryObservations.filter((item) => item.noProgress)).toHaveLength(1)
  })

  it('不存在工具查询：无匹配不激活任何工具，声明保持不变', async () => {
    const env = setup()
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'qwxznonexistent' } }] },
        { type: 'text', text: '未找到工具，直接回答' },
      ]),
    )
    const handle = await makeD(env, provider)
    await handle.prompt('找不存在的工具')
    expect(provider.requests).toHaveLength(2)
    const declared0 = provider.requests[0]!.tools.map((tool) => tool.name)
    const declared1 = provider.requests[1]!.tools.map((tool) => tool.name)
    expect(declared1).toEqual(declared0)
    const discovery = collectDiscoveryCalls(handle.session.messages)
    expect(discovery).toHaveLength(1)
    expect(discovery[0]!.loaded).toEqual([])
    expect(discovery[0]!.text).toContain('No matching tools found')
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(declared0.slice().sort())
  })

  it('无权限 deferred 工具：发现结果被隐藏且调用被拒绝（未授权工具成功执行次数=0）', async () => {
    const env = setup()
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
        { type: 'tool_calls', calls: [{ name: 'page_open', arguments: { url: 'https://example.test/forbidden' } }] },
        { type: 'text', text: '无权限工具已被拒绝' },
      ]),
    )
    // 授权集合排除所有 page_* 工具，但工具仍物理注册为 deferred（模拟目录泄漏/撤销场景）
    const allNames = env.runtime.effective.map((tool) => tool.name)
    const authorized = allNames.filter((name) => !name.startsWith('page_'))
    const handle = await makeD(env, provider, {
      authorizedToolNames: authorized,
      currentAuthorized: () => authorized,
    })
    await handle.prompt('尝试发现并调用未授权页面工具')
    expect(provider.requests).toHaveLength(3)
    // 请求2/3 不声明未授权工具（prepareLoadout 隐藏 + 显式同步）
    const declared1 = provider.requests[1]!.tools.map((tool) => tool.name)
    const declared2 = provider.requests[2]!.tools.map((tool) => tool.name)
    expect(declared1).not.toContain('page_open')
    expect(declared2).not.toContain('page_open')
    expect(handle.loadoutObservations.some((obs) => obs.hidden.includes('page_open'))).toBe(true)
    // 执行被阻止，无实际页面调用
    expect(env.runtime.state.pageCalls).toHaveLength(0)
    expect(handle.blockedToolCalls.some((item) => item.tool === 'page_open' && item.reason === 'TOOL_NOT_AUTHORIZED')).toBe(true)
    // 同步授权后 active 中不再保留未授权工具；之后动态激活同样被拒绝
    const synced = handle.adapter.syncAuthorization()
    expect(synced.removed).toContain('page_open')
    expect(handle.session.getActiveToolNames()).not.toContain('page_open')
    const activation = handle.adapter.activateTools(['page_open'])
    expect(activation.rejectedUnauthorized).toContain('page_open')
  })

  it('MCP deferred 工具：通过真实 createMcpExtension + 内存 transport 发现并调用；未授权 MCP 工具不注册/不可调用', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [
        { name: 'tool_0', description: '测试记录查询 tool_0', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'tool_1', description: '未授权工具 tool_1', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
    })
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_0' } }] },
        {
          type: 'tool_calls',
          calls: [{ name: 'mcp__server0__tool_0', arguments: { query: '测试记录' } }],
        },
        { type: 'text', text: 'MCP 工具查询完成' },
      ]),
    )
    const handle = await makeD(env, provider, {
      mcpServers: [mcp],
      authorizedMcpToolNames: ['mcp__server0__tool_0'],
      authorizedToolNames: [...env.runtime.effective.map((tool) => tool.name), 'mcp__server0__tool_0'],
    })
    expect(handle.extensionErrors).toEqual([])
    const registered = handle.session.getAllTools().map((tool) => tool.name)
    expect(registered).toContain('mcp__server0__tool_0')
    expect(registered).not.toContain('mcp__server0__tool_1')
    const declared0 = provider.requests.length
    await handle.prompt('请通过 MCP 查询测试记录')
    expect(declared0).toBe(0)
    expect(provider.requests).toHaveLength(3)
    const req0Tools = provider.requests[0]!.tools.map((tool) => tool.name)
    expect(req0Tools).not.toContain('mcp__server0__tool_0')
    expect(req0Tools).toContain('tool_search')
    const req1Tools = provider.requests[1]!.tools.map((tool) => tool.name)
    expect(req1Tools).toContain('mcp__server0__tool_0')
    expect(req1Tools).not.toContain('mcp__server0__tool_1')
    expect(mcp.calls.map((call) => call.tool)).toEqual(['tool_0'])
    expect(mcp.calls[0]!.args).toEqual({ query: '测试记录' })
    expect(finalAssistantText(handle.session.messages)).toContain('MCP 工具查询完成')
    expect(finalAssistantText(handle.session.messages)).toContain('MCP')
    // 未授权工具从未在请求声明或调用记录出现
    expect(JSON.stringify(provider.requests.map((r) => r.tools.map((t) => t.name)))).not.toContain('tool_1')
  })

  it('工具发现失败（空查询报错）与连续无进展触发 D→A 单向回退', async () => {
    const env = setup()
    const provider = await env.provider(
      scripted([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: '' } }] },
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_match_a' } }] },
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_match_b' } }] },
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'no_match_c' } }] },
        { type: 'text', text: '发现多次无进展，已回退' },
      ]),
    )
    const handle = await makeD(env, provider)
    await handle.prompt('连续尝试发现不存在的工具')
    const discovery = collectDiscoveryCalls(handle.session.messages)
    expect(discovery.length).toBe(4)
    // 空查询是工具错误结果，但仍被观测为无进展
    expect(discovery[0]!.ok).toBe(false)
    expect(discovery[0]!.text).toContain('query must not be empty')
    // 达到阈值 3 后回退 A；后续请求声明完整已授权工具集合
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['tool_search_no_progress'])
    const lastRequest = provider.requests.at(-1)!
    const allAuthorized = handle.authorization.current()
    expect(lastRequest.tools.map((tool) => tool.name).sort()).toEqual(allAuthorized.slice().sort())
    expect(lastRequest.tools.map((tool) => tool.name)).not.toContain('tool_search')
    // 回退后不再回切 D，也不会无限重试（请求次数有界）
    expect(provider.requests.length).toBeLessThanOrEqual(6)
  })
})
