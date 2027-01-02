/**
 * Round 24.4.1 P0-1：工具注册与动态可见性（真实 Pi SDK + 本地 Mock Provider）。
 *
 * 明确区分：已注册 / 当前授权 / 模型可见声明（Provider 请求中的 tools）/
 * 已发现 / 实际允许执行；验证 active 集合与 Provider 请求声明一致，
 * 且工具收窄不会让 Pi 自带 read/write/edit/bash 恢复。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertToolCoverage,
  buildToolAllowlist,
} from '../../../../apps/desktop/src/main/services/tool-catalog'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'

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

interface Fixture {
  workspace: ReturnType<typeof createIsolatedWorkspace>
  providers: MockProviderHandle[]
  agentDir: string
  projectDir: string
}

function makeFixture(): Fixture {
  const workspace = createIsolatedWorkspace({
    files: {
      'README.md': '# fixture\nhello\n',
      'docs/secret.txt': 'inside\n',
    },
  })
  // 隔离目录外的真实文件（用于 ../ 逃逸与未授权目录测试）
  writeFileSync(join(workspace.outside, 'secret.txt'), 'outside', 'utf8')
  const providers: MockProviderHandle[] = []
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  cleanups.push(() => workspace.cleanup())
  return { workspace, providers, agentDir, projectDir: workspace.root }
}

async function startProvider(
  fixture: Fixture,
  responder: Parameters<typeof startMockProvider>[0]['responder'],
): Promise<MockProviderHandle> {
  const provider = await startMockProvider({ modelId: 'r2441-mock-model', responder })
  fixture.providers.push(provider)
  cleanups.push(() => provider.stop())
  return provider
}

describe('P0-1 工具注册与动态可见性', () => {
  it('A 模式：allowlist/注册/授权/声明一致，Provider 请求包含完整已授权工具', async () => {
    const fixture = makeFixture()
    const runtime = createIsolatedToolRuntime({
      workspace: fixture.workspace,
      planApproval: false,
      webDocs: [],
    })
    const toolNames = runtime.effective.map((tool) => tool.name)
    expect(toolNames).toContain('read')
    expect(toolNames).toContain('write')
    expect(toolNames).toContain('bash')
    // 生产白名单构造器与覆盖校验（不启用 planApproval 时 propose_plan 不应注册）
    expect(() => assertToolCoverage(toolNames, { planApproval: false })).not.toThrow()
    expect(buildToolAllowlist(toolNames)).toEqual(toolNames)
    expect(() => buildToolAllowlist(['read', 'read'])).toThrow()
    const provider = await startProvider(fixture, () => ({ type: 'text', text: 'A-OK' }))
    const handle = await createRealSdkSession({
      agentDir: fixture.agentDir,
      projectDir: fixture.projectDir,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'A',
      userInput: '请读取 README 并回答',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    expect(handle.extensionErrors).toEqual([])
    expect(handle.authorization.current()).toEqual(toolNames)
    expect(handle.session.getActiveToolNames().sort()).toEqual([...toolNames].sort())
    expect(handle.session.getAllTools().map((tool) => tool.name).sort()).toEqual([...toolNames].sort())
    await handle.prompt('请读取 README 并回答')
    expect(provider.requests).toHaveLength(1)
    const request = provider.requests[0]!
    const declared = request.tools.map((tool) => tool.name).sort()
    expect(declared).toEqual(handle.session.getActiveToolNames().slice().sort())
    expect(declared).toEqual([...toolNames].slice().sort())
    // 声明顺序与工具序一致（稳定），系统提示被真实组装
    expect(request.systemPromptUtf8Bytes).toBeGreaterThan(100)
    expect(request.requestBodyUtf8Bytes).toBeGreaterThan(request.toolSchemaUtf8Bytes)
  })

  it('工具收窄后 Provider 声明仅含 active，且 Pi 原生 read/write/edit/bash 不会恢复或绕过授权', async () => {
    const fixture = makeFixture()
    const runtime = createIsolatedToolRuntime({ workspace: fixture.workspace })
    let step = 0
    const provider = await startProvider(fixture, () => {
      if (step === 0) {
        step += 1
        return { type: 'text', text: '第一步完成' }
      }
      if (step === 1) {
        step += 1
        return {
          type: 'tool_calls',
          calls: [{ name: 'read', arguments: { path: '../outside/secret.txt' } }],
        }
      }
      return { type: 'text', text: '第二步完成：被授权边界拒绝' }
    })
    const handle = await createRealSdkSession({
      agentDir: fixture.agentDir,
      projectDir: fixture.projectDir,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'A',
      userInput: '测试工具收窄',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    // 模拟按外部策略收窄：只保留 read / grep
    handle.session.setActiveToolsByName(['read', 'grep'])
    expect(handle.session.getActiveToolNames().sort()).toEqual(['grep', 'read'])
    await handle.prompt('读取文件')
    expect(provider.requests).toHaveLength(1)
    expect(provider.requests[0]!.tools.map((tool) => tool.name).sort()).toEqual(['grep', 'read'])
    // 收窄后工具定义仍来自 Nioma 授权实现（越权路径被拒绝）
    await handle.prompt('再读一次越权文件')
    expect(provider.requests).toHaveLength(3)
    expect(provider.requests[1]!.tools.map((tool) => tool.name).sort()).toEqual(['grep', 'read'])
    expect(provider.requests[2]!.tools.map((tool) => tool.name).sort()).toEqual(['grep', 'read'])
    const assistant = handle.session.messages.filter((message) => message.role === 'assistant')
    const lastToolResult = handle.session.messages.find((message) => message.role === 'toolResult') as
      | { content?: Array<{ text?: string }>; isError?: boolean }
      | undefined
    expect(lastToolResult).toBeDefined()
    expect(JSON.stringify(lastToolResult?.content ?? '')).toMatch(/PATH_OUTSIDE_GRANT|超出|授权/)
    // 原生 read 不会允许访问授权外文件；且没有出现未注册的 Pi 工具
    const registered = handle.session.getAllTools().map((tool) => tool.name)
    for (const native of ['read', 'write', 'edit', 'bash', 'grep', 'find']) {
      expect(registered).toContain(native)
    }
    const readTool = handle.session.getAllTools().find((tool) => tool.name === 'read')
    expect(readTool?.sourceInfo?.source).toBe('sdk')
    expect(assistant.length).toBeGreaterThan(0)
  })

  it('D 模式：deferred 工具已注册但未声明，tool_search 后下一轮声明真实更新', async () => {
    const fixture = makeFixture()
    const runtime = createIsolatedToolRuntime({
      workspace: fixture.workspace,
      webDocs: [
        {
          url: 'https://example.test/sdk',
          title: '官方 SDK 文档：工具发现',
          text: 'tool discovery deferred tools',
          keywordPattern: /tool|工具发现|sdk/i,
        },
      ],
    })
    let step = 0
    const provider = await startProvider(fixture, () => {
      if (step === 0) {
        step += 1
        return {
          type: 'tool_calls',
          calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }],
        }
      }
      if (step === 1) {
        step += 1
        return {
          type: 'tool_calls',
          calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }],
        }
      }
      return { type: 'text', text: 'D 模式最终回复：已发现并调用 web_search' }
    })
    const handle = await createRealSdkSession({
      agentDir: fixture.agentDir,
      projectDir: fixture.projectDir,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
    })
    cleanups.push(() => handle.cleanup())
    expect(handle.extensionErrors).toEqual([])
    expect(handle.toolSearchAvailable).toBe(true)
    const initialActive = handle.session.getActiveToolNames()
    expect(initialActive).toContain('tool_search')
    expect(initialActive).toContain('read')
    expect(initialActive).not.toContain('web_search')
    expect(initialActive).not.toContain('page_open')
    // 已注册集合包含 deferred 工具（与初始声明集合不同）
    const registered = handle.session.getAllTools().map((tool) => tool.name)
    expect(registered).toContain('web_search')
    expect(registered).toContain('page_open')
    // 可调用集合（codemode/deferred）包含 deferred，但声明给模型的只有 active
    expect(handle.session.getCallableToolNames()).toContain('web_search')
    await handle.prompt('请先发现联网搜索工具并调用')
    expect(provider.requests).toHaveLength(3)
    const declared0 = provider.requests[0]!.tools.map((tool) => tool.name)
    expect(declared0).not.toContain('web_search')
    expect(declared0).toContain('tool_search')
    expect(declared0.slice().sort()).toEqual(initialActive.slice().sort())
    const declared1 = provider.requests[1]!.tools.map((tool) => tool.name)
    expect(declared1).toContain('web_search')
    expect(declared1).not.toContain('page_open')
    const declared2 = provider.requests[2]!.tools.map((tool) => tool.name)
    expect(declared2).toContain('web_search')
    expect(handle.session.getActiveToolNames()).toContain('web_search')
    // 工具确实执行
    expect(runtime.state.webSearchCalls).toContain('tool discovery')
    const last = provider.requests.at(-1)!
    expect(last.bodyText).toContain('官方 SDK 文档')
    const state = handle.adapter.state()
    expect(state.mode).toBe('D')
    expect(state.fallbackActive).toBe(false)
    expect(handle.loadoutObservations.length).toBeGreaterThan(0)
    const lastLoadout = handle.loadoutObservations.at(-1)!
    expect(lastLoadout.declared).not.toContain('page_open')
    // active 集合与最终声明一致
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(declared2.slice().sort())
  })
})
