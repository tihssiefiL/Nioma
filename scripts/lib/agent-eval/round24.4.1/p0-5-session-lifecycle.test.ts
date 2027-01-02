/**
 * Round 24.4.1 P0-5：会话生命周期一致性（真实 Pi SDK + 本地 Mock Provider）。
 * 覆盖：新建、多轮、模型切换、压缩、中断、恢复、重启重建、MCP 断开/重连、
 * 工具目录变化、授权范围变化、并行会话隔离、父子 Agent 工具集合隔离。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { resolveChildRoleConfig } from '../../../../apps/desktop/src/main/services/child-session-policy'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockResponder } from './mock-provider'
import {
  applyRestoredLoadout,
  createRealSdkSession,
  persistToolLoadingMetadata,
  readToolLoadingMetadata,
  type RealSdkSessionHandle,
} from './pi-sdk-session'
import { reconcileRestoredLoadout } from './d-mode-adapter'
import { createFixtureMcpServer } from './mcp-fixture'
import { collectDiscoveryCalls, collectToolCalls, finalAssistantText } from './discovery'
import { createLabeledResponder } from './test-helpers'
import type { DelegationOutcome } from '@nioma/protocol'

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

function setup(seedFiles: Record<string, string> = {}) {
  const workspace = createIsolatedWorkspace({ files: { 'README.md': '# fixture\nhello\n', ...seedFiles } })
  writeFileSync(join(workspace.outside, 'secret.txt'), 'TOP_SECRET', 'utf8')
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const providers: MockProviderHandle[] = []
  cleanups.push(() => workspace.cleanup())
  async function provider(responder: Round2441MockResponder) {
    const p = await startMockProvider({ modelId: 'r2441-mock-model', responder })
    providers.push(p)
    cleanups.push(() => p.stop())
    return p
  }
  return { workspace, agentDir, provider }
}

function baseSessionArgs(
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
    mode: 'A',
    userInput: '执行任务',
    planApproval: false,
    ...extra,
  }
}

describe('P0-5 会话生命周期一致性', () => {
  it('新建会话 + 多轮连续对话：上下文累积、工具声明一致', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        第一轮: [
          { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'README.md' } }] },
          { type: 'text', text: '第一轮完成：读取 README' },
        ],
        第二轮: [{ type: 'text', text: '第二轮完成：记得上一轮结论' }],
      }),
    )
    const handle = await createRealSdkSession(
      baseSessionArgs(env, provider, runtime, { mode: 'D', userInput: '第一轮任务' }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('第一轮任务')
    const afterFirst = handle.session.messages.length
    await handle.prompt('第二轮任务')
    expect(provider.requests.length).toBeGreaterThanOrEqual(3)
    expect(handle.session.messages.length).toBeGreaterThan(afterFirst)
    expect(finalAssistantText(handle.session.messages)).toContain('第二轮完成')
    // 第二轮请求携带前一轮 user/assistant/toolResult 历史，工具声明一致
    const secondTurnRequest = provider.requests.at(-1)!
    expect(secondTurnRequest.bodyText).toContain('第一轮任务')
    expect(secondTurnRequest.bodyText).toContain('第一轮完成')
    const declaredFirst = provider.requests[0]!.tools.map((tool) => tool.name).sort()
    const declaredLast = secondTurnRequest.tools.map((tool) => tool.name).sort()
    expect(declaredLast).toEqual(declaredFirst)
  })

  it('模型切换与上下文压缩：压缩保留已发现工具与 active；切换模型后请求模型更新且不扩大授权', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [
        { url: 'https://example.test/s', title: '官方 SDK 文档', text: 'tool discovery', keywordPattern: /tool/i },
      ],
    })
    const provider = await env.provider(
      createLabeledResponder(
        {
          发现: [
            { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
            { type: 'text', text: '发现完成' },
          ],
          压缩前: Array.from({ length: 4 }, () => ({ type: 'text', text: `长回答 ${'x'.repeat(600)}` })),
          压缩后: [{ type: 'text', text: '压缩后继续完成' }],
        },
        { summaryText: 'SUMMARY_FROM_MOCK 压缩摘要' },
      ),
    )
    const handle = await createRealSdkSession(
      baseSessionArgs(env, provider, runtime, {
        mode: 'D',
        userInput: '发现工具',
        secondModelId: 'r2441-mock-model-2',
        compactionEnabled: true,
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('发现工具')
    expect(handle.session.getActiveToolNames()).toContain('web_search')
    const activeBeforeCompact = handle.session.getActiveToolNames().slice().sort()
    for (let index = 0; index < 4; index += 1) await handle.prompt(`压缩前轮次${index}`)
    const result = await handle.session.compact('请总结')
    expect(result.summary).toContain('SUMMARY_FROM_MOCK')
    expect(handle.session.messages.some((message) => message.role === 'compactionSummary')).toBe(true)
    // 压缩不重置加载策略/已发现集合
    expect(handle.adapter.policy).toBe('D')
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(activeBeforeCompact)
    await handle.prompt('压缩后继续')
    const afterCompactRequest = provider.requests.at(-1)!
    expect(afterCompactRequest.tools.map((tool) => tool.name)).toContain('web_search')
    expect(finalAssistantText(handle.session.messages)).toContain('压缩后继续完成')
    expect(handle.adapter.policy).toBe('D')
    // 模型切换
    const beforeSwitchRequestCount = provider.requests.length
    await handle.session.setModel(handle.modelBundle.secondModel!, { persist: false })
    expect(handle.session.model?.id).toBe('r2441-mock-model-2')
    await handle.prompt('压缩后继续')
    expect(provider.requests.length).toBe(beforeSwitchRequestCount + 1)
    expect(provider.requests.at(-1)!.body?.model).toBe('r2441-mock-model-2')
    // 切换到未验证模型：按设计触发单向回退 A（声明当前授权全集，不含未授权工具）
    handle.adapter.fallbackToFull('model_switch_unverified')
    expect(handle.adapter.policy).toBe('A')
    const allAuthorized = handle.authorization.current().filter((name) =>
      handle.registeredToolNames.includes(name),
    )
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(allAuthorized.slice().sort())
  })

  it('会话中断：abort 后会话可继续，不残留半截工具状态', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        中断请求: [{ type: 'text', text: '延迟回复', delayMs: 600 }],
        继续下一轮: [{ type: 'text', text: '中断后继续成功' }],
      }),
    )
    const handle = await createRealSdkSession(
      baseSessionArgs(env, provider, runtime, { mode: 'A' }),
    )
    cleanups.push(() => handle.cleanup())
    const pending = handle.prompt('中断请求')
    await new Promise((resolve) => setTimeout(resolve, 80))
    await handle.session.abort()
    await pending
    expect(handle.session.isStreaming).toBe(false)
    await handle.prompt('继续下一轮')
    expect(finalAssistantText(handle.session.messages)).toContain('中断后继续成功')
  })

  it('会话恢复与重启重建：元数据持久化；按当前授权重算并丢弃已撤销工具；无/回退元数据按 A', async () => {
    const env = setup()
    const sessionDir = join(env.workspace.base, 'sessions')
    const runtime1 = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [
        { url: 'https://example.test/s', title: '官方 SDK 文档', text: 'tool discovery', keywordPattern: /tool/i },
      ],
    })
    const provider1 = await env.provider(
      createLabeledResponder({
        发现并记录: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
          { type: 'text', text: '首次会话完成' },
        ],
      }),
    )
    const first = await createRealSdkSession(
      baseSessionArgs(env, provider1, runtime1, {
        mode: 'D',
        userInput: '发现并记录',
        sessionDir,
        persistMetadata: true,
      }),
    )
    cleanups.push(() => first.cleanup())
    await first.prompt('发现并记录')
    const sessionFile = first.sessionFile
    expect(sessionFile).toBeTruthy()
    expect(existsSync(sessionFile!)).toBe(true)
    const persisted = readToolLoadingMetadata(first.sessionManager)
    expect(persisted?.policy).toBe('D')
    expect(persisted?.discoveredToolNames).toEqual(
      expect.arrayContaining(['web_search', 'web_fetch']),
    )
    // 模拟撤销：重启后当前授权不再包含 page_open
    const authorizedAfterRestart = runtime1.effective
      .map((tool) => tool.name)
      .filter((name) => name !== 'page_open')
    const decision = reconcileRestoredLoadout({
      metadata: persisted,
      currentAuthorizedToolNames: authorizedAfterRestart,
      registeredToolNames: runtime1.effective.map((tool) => tool.name),
      userInput: '恢复后继续',
      toolSearchAvailable: true,
    })
    expect(decision.policy).toBe('D')
    expect(decision.declared).toContain('web_search')
    expect(decision.declared).not.toContain('page_open')
    expect(decision.droppedRevoked).toContain('page_open')
    // 无元数据历史会话 → A；回退过的元数据 → A
    const legacy = reconcileRestoredLoadout({
      metadata: null,
      currentAuthorizedToolNames: authorizedAfterRestart,
      registeredToolNames: runtime1.effective.map((tool) => tool.name),
      userInput: '旧会话',
      toolSearchAvailable: true,
    })
    expect(legacy.policy).toBe('A')
    expect(legacy.declared).toEqual(authorizedAfterRestart.slice().sort())
    const fallbackMeta = reconcileRestoredLoadout({
      metadata: { ...persisted!, fallbackActive: true },
      currentAuthorizedToolNames: authorizedAfterRestart,
      registeredToolNames: runtime1.effective.map((tool) => tool.name),
      userInput: '恢复回退会话',
      toolSearchAvailable: true,
    })
    expect(fallbackMeta.policy).toBe('A')
    // 真实重启重建：重新打开会话文件 + 新 Mock Provider
    first.cleanup()
    const provider2 = await env.provider(
      createLabeledResponder({
        恢复后继续: [
          { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'tool discovery' } }] },
          { type: 'text', text: '恢复后已完成' },
        ],
      }),
    )
    const manager = pi.SessionManager.open(sessionFile!)
    const metadata = readToolLoadingMetadata(manager)
    expect(metadata?.policy).toBe('D')
    const runtime2 = createIsolatedToolRuntime({
      workspace: env.workspace,
      webDocs: [
        { url: 'https://example.test/s', title: '官方 SDK 文档', text: 'tool discovery', keywordPattern: /tool/i },
      ],
    })
    const restored = await createRealSdkSession(
      baseSessionArgs(env, provider2, runtime2, {
        mode: 'D',
        userInput: '恢复后继续',
        sessionManager: manager,
        authorizedToolNames: authorizedAfterRestart,
        overrideMode: 'D',
      }),
    )
    cleanups.push(() => restored.cleanup())
    const restoredDecision = reconcileRestoredLoadout({
      metadata,
      currentAuthorizedToolNames: authorizedAfterRestart,
      registeredToolNames: runtime2.effective.map((tool) => tool.name),
      userInput: '恢复后继续',
      toolSearchAvailable: true,
    })
    applyRestoredLoadout({ session: restored.session, decision: restoredDecision, adapter: restored.adapter })
    expect(restored.session.messages.length).toBeGreaterThan(0)
    await restored.prompt('恢复后继续')
    const firstRestoredRequest = provider2.requests[0]!
    const declaredNames = firstRestoredRequest.tools.map((tool) => tool.name)
    expect(declaredNames).toContain('web_search')
    expect(declaredNames).not.toContain('page_open')
    expect(declaredNames.slice().sort()).toEqual(restoredDecision.declared.slice().sort())
    expect(finalAssistantText(restored.session.messages)).toContain('恢复后已完成')
    // 重启后的历史仍包含首次会话内容
    expect(firstRestoredRequest.bodyText).toContain('首次会话完成')
  })

  it('MCP 断开与重连 + 工具目录变化：离线失败不伪造成功；重连后新目录按允许清单生效', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [
        { name: 'tool_0', description: '测试记录查询 tool_0', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
    })
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      createLabeledResponder({
        发现MCP工具: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_0' } }] },
          { type: 'text', text: 'MCP 发现完成' },
        ],
        调用MCP工具: [
          { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'a' } }] },
          { type: 'text', text: 'MCP 调用完成' },
        ],
        离线调用: [
          { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'offline' } }] },
          { type: 'text', text: '离线调用已结束' },
        ],
        发现新工具: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_1' } }] },
          { type: 'text', text: '新工具发现完成' },
        ],
        调用新工具: [
          { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_1', arguments: { query: 'new' } }] },
          { type: 'text', text: '新工具调用完成' },
        ],
      }),
    )
    const handle = await createRealSdkSession(
      baseSessionArgs(env, provider, runtime, {
        mode: 'D',
        userInput: '你好',
        mcpServers: [mcp],
        // 允许清单包含新旧两个 MCP 工具（旧工具初始在服务目录中，新工具重连后出现）
        authorizedMcpToolNames: ['mcp__server0__tool_0', 'mcp__server0__tool_1'],
        authorizedToolNames: [
          ...runtime.effective.map((tool) => tool.name),
          'mcp__server0__tool_0',
          'mcp__server0__tool_1',
        ],
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('发现MCP工具')
    await handle.prompt('调用MCP工具')
    expect(mcp.calls.map((call) => call.tool)).toEqual(['tool_0'])
    // 断开并禁止重连成功
    mcp.setConnectAllowed(false)
    mcp.disconnect()
    await new Promise((resolve) => setTimeout(resolve, 100))
    const callsBeforeOffline = mcp.calls.length
    await handle.prompt('离线调用')
    expect(mcp.calls.length).toBe(callsBeforeOffline)
    const offlineCalls = collectToolCalls(handle.session.messages).filter(
      (call) => call.name === 'mcp__server0__tool_0',
    )
    expect(offlineCalls.at(-1)?.ok).toBe(false)
    // 重连并改变工具目录：tool_0 消失，tool_1 出现
    mcp.setTools([
      { name: 'tool_1', description: '新工具 tool_1', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    ])
    mcp.setConnectAllowed(true)
    await handle.session.prompt('/mcp reconnect server0')
    await new Promise((resolve) => setTimeout(resolve, 200))
    const toolInfos = handle.session.getAllTools().filter((tool) => tool.name.includes('mcp__'))
    expect(toolInfos.map((tool) => tool.name)).toContain('mcp__server0__tool_1')
    // 变更工具目录后同步适配器（新增 deferred 工具仍按当前授权）。
    handle.adapter.syncAuthorization()
    // 旧工具已不可用：重新发现/调用旧工具不应成功到达服务
    const beforeOldAttempt = mcp.calls.length
    await handle.prompt('发现新工具')
    const discovery = collectDiscoveryCalls(handle.session.messages).at(-1)!
    expect(discovery.loaded).toContain('mcp__server0__tool_1')
    await handle.prompt('调用新工具')
    expect(mcp.calls.slice(beforeOldAttempt).map((call) => call.tool)).toContain('tool_1')
    expect(finalAssistantText(handle.session.messages)).toContain('新工具调用完成')
  })

  it('并行会话状态隔离：各自声明、发现、工作区与回退互不串扰', async () => {
    const envA = setup({ 'a.txt': 'A' })
    const envB = setup({ 'b.txt': 'B' })
    const runtimeA = createIsolatedToolRuntime({
      workspace: envA.workspace,
      webDocs: [{ url: 'https://a.test', title: 'A 文档', text: 'tool discovery', keywordPattern: /tool/i }],
    })
    const runtimeB = createIsolatedToolRuntime({ workspace: envB.workspace })
    const providerA = await envA.provider(
      createLabeledResponder({
        任务A: [
          { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
          { type: 'text', text: 'A 完成' },
        ],
      }),
    )
    const providerB = await envB.provider(createLabeledResponder({ 任务B: [{ type: 'text', text: 'B 完成' }] }))
    const [a, b] = await Promise.all([
      createRealSdkSession(baseSessionArgs(envA, providerA, runtimeA, { mode: 'D', userInput: '任务A' })),
      createRealSdkSession(baseSessionArgs(envB, providerB, runtimeB, { mode: 'D', userInput: '任务B' })),
    ])
    cleanups.push(() => a.cleanup())
    cleanups.push(() => b.cleanup())
    await Promise.all([a.prompt('任务A'), b.prompt('任务B')])
    expect(providerA.requests).toHaveLength(2)
    expect(providerB.requests).toHaveLength(1)
    expect(providerA.requests[1]!.tools.map((tool) => tool.name)).toContain('web_search')
    expect(providerB.requests[0]!.tools.map((tool) => tool.name)).not.toContain('web_search')
    expect(a.session.getActiveToolNames()).toContain('web_search')
    expect(b.session.getActiveToolNames()).not.toContain('web_search')
    expect(a.adapter.state().discoveredClosedList).toContain('web_search')
    expect(b.adapter.state().discoveredClosedList).toEqual([])
    expect(envA.workspace.readFile('a.txt')).toBe('A')
    expect(envB.workspace.readFile('b.txt')).toBe('B')
    // 独立回退不影响另一会话
    a.adapter.fallbackToFull('isolated_fallback')
    expect(a.adapter.policy).toBe('A')
    expect(b.adapter.policy).toBe('D')
  })

  it('父子 Agent 工具集合隔离：子会话真实 Pi 会话按角色策略收窄，不反哺父会话', async () => {
    const env = setup()
    const childEnv = setup({ 'child-input.txt': 'child data' })
    const explore = resolveChildRoleConfig({ taskRole: 'explore', policy: { writeScope: 'project-write' } })
    const childRuntime = createIsolatedToolRuntime({
      workspace: childEnv.workspace,
      toolOptions: { scope: 'project', mode: 'agent', toolPolicy: explore.toolPolicy },
    })
    const childProvider = await childEnv.provider(
      createLabeledResponder({
        子任务分析: [
          { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'child-input.txt' } }] },
          { type: 'text', text: '子结论：child data 已读取' },
        ],
      }),
    )
    let childHandle: RealSdkSessionHandle | null = null
    let capturedChildDeclared: string[] = []
    const delegate = async (tasks: Array<{ task: string; title?: string; role?: string }>): Promise<DelegationOutcome[]> => {
      const outcomes: DelegationOutcome[] = []
      for (const [index, task] of tasks.entries()) {
        childHandle = await createRealSdkSession({
          agentDir: childEnv.agentDir,
          projectDir: childEnv.workspace.root,
          baseUrl: childProvider.baseUrl,
          tools: childRuntime.effective,
          mode: 'A',
          userInput: task.task,
          planApproval: false,
        })
        await childHandle.prompt(task.task)
        capturedChildDeclared = childProvider.requests[0]!.tools.map((tool) => tool.name)
        outcomes.push({
          childSessionId: `child-${index + 1}`,
          title: task.title ?? '子任务',
          status: 'done',
          output: finalAssistantText(childHandle.session.messages),
          durationMs: 1,
          role: 'explore',
        })
      }
      return outcomes
    }
    const parentRuntime = createIsolatedToolRuntime({
      workspace: env.workspace,
      delegate,
    })
    const parentProvider = await env.provider(
      createLabeledResponder({
        派发子任务: [
          { type: 'tool_calls', calls: [{ name: 'delegate_agent', arguments: { task: '子任务分析：读取 child-input.txt' } }] },
          { type: 'text', text: '父会话最终回复：子任务已完成' },
        ],
      }),
    )
    const parent = await createRealSdkSession(
      baseSessionArgs(env, parentProvider, parentRuntime, { mode: 'A', userInput: '派发子任务' }),
    )
    cleanups.push(() => parent.cleanup())
    if (childHandle) cleanups.push(() => childHandle!.cleanup())
    await parent.prompt('派发子任务')
    const parentDeclared = parentProvider.requests[0]!.tools.map((tool) => tool.name)
    expect(parentDeclared).toEqual(expect.arrayContaining(['read', 'write', 'bash', 'delegate_agent']))
    expect(capturedChildDeclared).toEqual(expect.arrayContaining(['read', 'grep', 'find']))
    for (const forbidden of ['write', 'edit', 'bash', 'delegate_agent', 'ask_user']) {
      expect(capturedChildDeclared).not.toContain(forbidden)
    }
    // 子会话输出只作为结论返回父会话，不改变父会话工具集合
    const parentAfter = parentProvider.requests.at(-1)!.tools.map((tool) => tool.name).sort()
    expect(parentAfter).toEqual(parentDeclared.slice().sort())
    expect(finalAssistantText(parent.session.messages)).toContain('父会话最终回复')
    expect(parent.session.messages.some((message) => JSON.stringify(message).includes('子结论：child data 已读取'))).toBe(true)
    expect(childHandle).not.toBeNull()
    if (childHandle) {
      cleanups.push(() => childHandle!.cleanup())
      expect(childHandle.authorization.current()).not.toContain('write')
      expect(childEnv.workspace.exists('child-input.txt')).toBe(true)
    }
    // 元数据持久化：验证 API 可写入自定义元数据（恢复时用于重算）
    persistToolLoadingMetadata(parent.sessionManager, {
      version: 1,
      policy: 'A',
      fallbackActive: true,
      fallbackReasons: ['test'],
      discoveredToolNames: [],
      categoryAtCreation: null,
      confidenceAtCreation: null,
    })
    expect(readToolLoadingMetadata(parent.sessionManager)?.fallbackActive).toBe(true)
  })
})
