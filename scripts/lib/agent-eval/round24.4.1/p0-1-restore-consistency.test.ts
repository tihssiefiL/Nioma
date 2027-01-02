/**
 * Round 24.4.1.1 P0-1 回归：真实 Pi SDK 会话恢复状态一致性。
 * 同时核对决策、适配器、SDK active、Provider 实际收到的工具声明与最终持久化元数据。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { createIsolatedToolRuntime, createIsolatedWorkspace } from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockStep } from './mock-provider'
import {
  applyRestoredLoadout,
  createRealSdkSession,
  readToolLoadingMetadata,
  type RealSdkSessionHandle,
} from './pi-sdk-session'
import { reconcileRestoredLoadout, type PersistedToolLoadingMetadata } from './d-mode-adapter'
import { createFixtureMcpServer } from './mcp-fixture'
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
  const workspace = createIsolatedWorkspace({ files: { 'README.md': '# fixture\nhello\n' } })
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

function webRuntime(env: ReturnType<typeof setup>) {
  return createIsolatedToolRuntime({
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
}

function fullAuthorized(runtime: ReturnType<typeof createIsolatedToolRuntime>): string[] {
  return runtime.effective.map((tool) => tool.name).sort()
}

async function createPersistedD(env: ReturnType<typeof setup>) {
  const sessionDir = join(env.workspace.base, 'sessions-d')
  const runtime = webRuntime(env)
  const provider = await env.provider([
    { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
    { type: 'text', text: '首次会话完成' },
  ])
  const first = await createRealSdkSession({
    agentDir: env.agentDir,
    projectDir: env.workspace.root,
    baseUrl: provider.baseUrl,
    tools: runtime.effective,
    mode: 'D',
    userInput: '查询官方 SDK 文档',
    planApproval: false,
    sessionDir,
    persistMetadata: true,
    secondModelId: 'r2441-mock-model-2',
  })
  cleanups.push(() => first.cleanup())
  await first.prompt('发现 web_search 并完成')
  const sessionFile = first.sessionFile!
  expect(readToolLoadingMetadata(first.sessionManager)?.policy).toBe('D')
  return { sessionFile, runtime }
}

async function openRestored(input: {
  env: ReturnType<typeof setup>
  sessionFile: string
  runtime: ReturnType<typeof createIsolatedToolRuntime>
  providerBaseUrl: string
  authorizedToolNames: string[]
  metadata?: PersistedToolLoadingMetadata | null
  toolSearchAvailable?: boolean
  verifiedModelIds?: string[]
  persistMetadata?: boolean
  secondModelId?: string
  compactionEnabled?: boolean
}) {
  const manager = pi.SessionManager.open(input.sessionFile)
  const metadata = input.metadata !== undefined ? input.metadata : readToolLoadingMetadata(manager)
  const handle = await createRealSdkSession({
    agentDir: input.env.agentDir,
    projectDir: input.env.workspace.root,
    baseUrl: input.providerBaseUrl,
    tools: input.runtime.effective,
    mode: 'D',
    userInput: '恢复后继续',
    planApproval: false,
    sessionManager: manager,
    authorizedToolNames: input.authorizedToolNames,
    overrideMode: 'D',
    persistMetadata: input.persistMetadata === true,
    ...(input.verifiedModelIds ? { verifiedModelIds: input.verifiedModelIds } : {}),
    ...(input.secondModelId ? { secondModelId: input.secondModelId } : {}),
    ...(input.compactionEnabled ? { compactionEnabled: true } : {}),
  })
  cleanups.push(() => handle.cleanup())
  const decision = reconcileRestoredLoadout({
    metadata,
    currentAuthorizedToolNames: input.authorizedToolNames,
    registeredToolNames: input.runtime.effective.map((tool) => tool.name),
    userInput: '恢复后继续',
    toolSearchAvailable: input.toolSearchAvailable !== false,
  })
  applyRestoredLoadout({
    session: handle.session,
    decision,
    adapter: handle.adapter,
    metadata,
    toolSearchAvailable: input.toolSearchAvailable !== false,
  })
  return { handle, metadata, decision }
}

describe('P0-1 会话恢复状态一致性（真实 Pi SDK）', () => {
  it('D 正常恢复：决策/适配器/SDK active/Provider 声明/持久化元数据一致', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const provider2 = await env.provider([{ type: 'text', text: '恢复后已完成' }])
    const authorized = fullAuthorized(runtime)
    const { handle, decision } = await openRestored({
      env,
      sessionFile,
      runtime,
      providerBaseUrl: provider2.baseUrl,
      authorizedToolNames: authorized,
      persistMetadata: true,
      secondModelId: 'r2441-mock-model-2',
    })
    expect(decision.policy).toBe('D')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.adapter.fallbackActive).toBe(false)
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(decision.declared.slice().sort())
    expect(handle.adapter.state().currentDeclared.slice().sort()).toEqual(decision.declared.slice().sort())
    await handle.prompt('恢复后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name).sort()
    expect(declared).toEqual(decision.declared.slice().sort())
    expect(declared).toContain('web_search')
    expect(declared).toContain('tool_search')
    const saved = readToolLoadingMetadata(handle.sessionManager)!
    expect(saved.policy).toBe('D')
    expect(saved.fallbackActive).toBe(false)
    expect(saved.fallbackReasons).toEqual([])
    expect(saved.discoveredToolNames).toContain('web_search')
  })

  it('A 正常恢复：保持 A、声明完整授权集合、不含 tool_search 与未授权工具', async () => {
    const env = setup()
    const sessionDir = join(env.workspace.base, 'sessions-a')
    const runtime = webRuntime(env)
    const provider1 = await env.provider([{ type: 'text', text: 'A 首次完成' }])
    const first = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider1.baseUrl,
      tools: runtime.effective,
      mode: 'A',
      userInput: '普通任务',
      planApproval: false,
      sessionDir,
      persistMetadata: true,
    })
    cleanups.push(() => first.cleanup())
    await first.prompt('普通任务')
    const sessionFile = first.sessionFile!
    const savedBefore = readToolLoadingMetadata(first.sessionManager)!
    expect(savedBefore.policy).toBe('A')
    const provider2 = await env.provider([{ type: 'text', text: 'A 恢复完成' }])
    const authorized = fullAuthorized(runtime)
    const { handle, decision } = await openRestored({
      env,
      sessionFile,
      runtime,
      providerBaseUrl: provider2.baseUrl,
      authorizedToolNames: authorized,
      persistMetadata: true,
    })
    expect(decision.policy).toBe('A')
    expect(decision.fallbackActive).toBe(false)
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackActive).toBe(false)
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(authorized.slice().sort())
    await handle.prompt('A 恢复后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name).sort()
    expect(declared).toEqual(authorized.slice().sort())
    expect(declared).not.toContain('tool_search')
    const saved = readToolLoadingMetadata(handle.sessionManager)!
    expect(saved.policy).toBe('A')
    expect(saved.fallbackActive).toBe(false)
  })

  it('D → A 回退后恢复：永久单向 A，不重复累计回退，再次落盘保留历史', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const providerFallback = await env.provider([{ type: 'text', text: '回退后完成' }])
    const manager0 = pi.SessionManager.open(sessionFile)
    const runtime2 = webRuntime(env)
    const fallbackHandle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: providerFallback.baseUrl,
      tools: runtime2.effective,
      mode: 'D',
      userInput: '触发回退',
      planApproval: false,
      sessionManager: manager0,
      authorizedToolNames: fullAuthorized(runtime2),
      overrideMode: 'D',
      persistMetadata: true,
    })
    cleanups.push(() => fallbackHandle.cleanup())
    expect(fallbackHandle.adapter.fallbackToFull('provider_rejected_declaration_change')).toBe(true)
    await fallbackHandle.prompt('回退后完成')
    const fallbackMeta = readToolLoadingMetadata(fallbackHandle.sessionManager)!
    expect(fallbackMeta.policy).toBe('A')
    expect(fallbackMeta.fallbackActive).toBe(true)
    expect(fallbackMeta.fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    const fallbackFile = fallbackHandle.sessionFile!

    const provider2 = await env.provider([{ type: 'text', text: '恢复回退会话完成' }])
    const authorized = fullAuthorized(runtime2)
    const { handle, decision } = await openRestored({
      env,
      sessionFile: fallbackFile,
      runtime: runtime2,
      providerBaseUrl: provider2.baseUrl,
      authorizedToolNames: authorized,
      persistMetadata: true,
    })
    expect(decision.policy).toBe('A')
    expect(decision.reason).toBe('restored_fallback_A')
    expect(decision.fallbackActive).toBe(true)
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackActive).toBe(true)
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(authorized.slice().sort())
    expect(handle.session.getActiveToolNames()).not.toContain('tool_search')
    // 连续恢复三次：不重复累计回退，不回 D
    const metaNow = readToolLoadingMetadata(handle.sessionManager)
    for (let index = 0; index < 3; index += 1) {
      const decisionAgain = reconcileRestoredLoadout({
        metadata: metaNow,
        currentAuthorizedToolNames: authorized,
        registeredToolNames: runtime2.effective.map((tool) => tool.name),
        userInput: '重复恢复',
        toolSearchAvailable: true,
      })
      expect(decisionAgain.policy).toBe('A')
      applyRestoredLoadout({
        session: handle.session,
        decision: decisionAgain,
        adapter: handle.adapter,
        metadata: metaNow,
        toolSearchAvailable: true,
      })
    }
    expect(handle.adapter.policy).toBe('A')
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(handle.adapter.state().fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    await handle.prompt('恢复回退后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name).sort()
    expect(declared).toEqual(authorized.slice().sort())
    expect(declared).not.toContain('tool_search')
    const saved = readToolLoadingMetadata(handle.sessionManager)!
    expect(saved.policy).toBe('A')
    expect(saved.fallbackActive).toBe(true)
    expect(saved.fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    expect(handle.adapter.fallbackCount).toBe(1)
    expect(runtime2.state.webSearchCalls).toEqual([])
    // 恢复后回退会话里的历史仍在
    expect(provider2.requests[0]!.bodyText).toContain('回退后完成')
  })

  it('恢复后授权撤销：已发现工具被重新求交剔除，Provider 声明与持久化同步移除', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const provider2 = await env.provider([{ type: 'text', text: '撤销后恢复完成' }])
    const authorized = fullAuthorized(runtime).filter((name) => name !== 'web_search')
    const { handle, decision } = await openRestored({
      env,
      sessionFile,
      runtime,
      providerBaseUrl: provider2.baseUrl,
      authorizedToolNames: authorized,
      persistMetadata: true,
      secondModelId: 'r2441-mock-model-2',
    })
    expect(decision.policy).toBe('D')
    expect(decision.droppedRevoked).toContain('web_search')
    expect(decision.declared).not.toContain('web_search')
    expect(handle.session.getActiveToolNames()).not.toContain('web_search')
    expect(handle.adapter.state().discoveredClosedList).not.toContain('web_search')
    await handle.prompt('恢复后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name).sort()
    expect(declared).not.toContain('web_search')
    expect(declared).toEqual(decision.declared.slice().sort())
    const saved = readToolLoadingMetadata(handle.sessionManager)!
    expect(saved.discoveredToolNames).not.toContain('web_search')
  })

  it('已发现 MCP 工具恢复时已离线/未注册：不恢复不可用工具，不声明不执行', async () => {
    const env = setup()
    const sessionDir = join(env.workspace.base, 'sessions-mcp')
    const runtime = webRuntime(env)
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [
        {
          name: 'tool_0',
          description: '测试记录查询工具 tool_0',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        },
      ],
    })
    const provider1 = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_0' } }] },
      { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'x' } }] },
      { type: 'text', text: 'MCP 发现完成' },
    ])
    const first = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider1.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '你好',
      planApproval: false,
      mcpServers: [mcp],
      authorizedMcpToolNames: ['mcp__server0__tool_0'],
      authorizedToolNames: [...fullAuthorized(runtime), 'mcp__server0__tool_0'],
      sessionDir,
      persistMetadata: true,
    })
    cleanups.push(() => first.cleanup())
    await first.prompt('查询 MCP 记录')
    const saved = readToolLoadingMetadata(first.sessionManager)!
    expect(saved.discoveredToolNames).toContain('mcp__server0__tool_0')
    const sessionFile = first.sessionFile!
    expect(sessionFile).toBeTruthy()

    // 恢复时 MCP 离线且未注册
    mcp.setOnline(false)
    const provider2 = await env.provider([{ type: 'text', text: '离线 MCP 恢复完成' }])
    const manager = pi.SessionManager.open(sessionFile)
    const metadata = readToolLoadingMetadata(manager)!
    const restored = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider2.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '恢复后继续',
      planApproval: false,
      sessionManager: manager,
      mcpServers: [mcp],
      authorizedMcpToolNames: ['mcp__server0__tool_0'],
      authorizedToolNames: [...fullAuthorized(runtime), 'mcp__server0__tool_0'],
      overrideMode: 'D',
      persistMetadata: true,
    })
    cleanups.push(() => restored.cleanup())
    const decision = reconcileRestoredLoadout({
      metadata,
      currentAuthorizedToolNames: [...fullAuthorized(runtime), 'mcp__server0__tool_0'],
      registeredToolNames: restored.session.getAllTools().map((tool) => tool.name),
      userInput: '恢复后继续',
      toolSearchAvailable: true,
    })
    expect(decision.declared).not.toContain('mcp__server0__tool_0')
    applyRestoredLoadout({
      session: restored.session,
      decision,
      adapter: restored.adapter,
      metadata,
      toolSearchAvailable: true,
    })
    expect(restored.session.getActiveToolNames()).not.toContain('mcp__server0__tool_0')
    await restored.prompt('恢复后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name)
    expect(declared).not.toContain('mcp__server0__tool_0')
    const savedAfter = readToolLoadingMetadata(restored.sessionManager)!
    expect(savedAfter.discoveredToolNames).not.toContain('mcp__server0__tool_0')
  })

  it('损坏/旧版/缺失元数据：按安全策略回退 A，不复活撤销工具', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const provider2 = await env.provider([{ type: 'text', text: '坏元数据恢复完成' }])
    const authorized = fullAuthorized(runtime).filter((name) => name !== 'web_search')
    const corruptShapes: Array<PersistedToolLoadingMetadata | null> = [
      null,
      { version: 2, policy: 'D' } as unknown as PersistedToolLoadingMetadata,
      { version: 1, policy: 'X', fallbackActive: false, fallbackReasons: [], discoveredToolNames: [] } as unknown as PersistedToolLoadingMetadata,
      { version: 1, policy: 'D', fallbackActive: false, fallbackReasons: [], discoveredToolNames: 'web_search' } as unknown as PersistedToolLoadingMetadata,
    ]
    for (const metadata of corruptShapes) {
      const manager = pi.SessionManager.open(sessionFile)
      const handle = await createRealSdkSession({
        agentDir: env.agentDir,
        projectDir: env.workspace.root,
        baseUrl: provider2.baseUrl,
        tools: runtime.effective,
        mode: 'D',
        userInput: '坏元数据恢复',
        planApproval: false,
        sessionManager: manager,
        authorizedToolNames: authorized,
        overrideMode: 'D',
      })
      cleanups.push(() => handle.cleanup())
      const decision = reconcileRestoredLoadout({
        metadata,
        currentAuthorizedToolNames: authorized,
        registeredToolNames: runtime.effective.map((tool) => tool.name),
        userInput: '坏元数据恢复',
        toolSearchAvailable: true,
      })
      expect(decision.policy).toBe('A')
      expect(decision.declared).toEqual(authorized.slice().sort())
      applyRestoredLoadout({
        session: handle.session,
        decision,
        adapter: handle.adapter,
        ...(metadata !== undefined ? { metadata } : {}),
        toolSearchAvailable: true,
      })
      expect(handle.adapter.policy).toBe('A')
      if (metadata !== null) {
        expect(handle.adapter.fallbackActive).toBe(true)
        expect(handle.adapter.state().fallbackReasons).toContain('restore_metadata_incompatible')
      }
      expect(handle.session.getActiveToolNames().slice().sort()).toEqual(authorized.slice().sort())
      expect(handle.session.getActiveToolNames()).not.toContain('web_search')
      expect(handle.session.getActiveToolNames()).not.toContain('tool_search')
    }
  })

  it('恢复过程中 setActiveToolsByName 抛错：不留半完成状态，回滚后可重试', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const provider2 = await env.provider([{ type: 'text', text: '重试恢复完成' }])
    const authorized = fullAuthorized(runtime)
    const manager = pi.SessionManager.open(sessionFile)
    const metadata = readToolLoadingMetadata(manager)
    const handle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider2.baseUrl,
      tools: runtime.effective,
      mode: 'A',
      userInput: '恢复抛错',
      planApproval: false,
      sessionManager: manager,
      authorizedToolNames: authorized,
      overrideMode: 'A',
    })
    cleanups.push(() => handle.cleanup())
    const decision = reconcileRestoredLoadout({
      metadata,
      currentAuthorizedToolNames: authorized,
      registeredToolNames: runtime.effective.map((tool) => tool.name),
      userInput: '恢复抛错',
      toolSearchAvailable: true,
    })
    const beforeActive = handle.session.getActiveToolNames().slice().sort()
    const originalSet = handle.session.setActiveToolsByName.bind(handle.session)
    handle.session.setActiveToolsByName = () => {
      throw new Error('INJECTED_SET_ACTIVE_FAILURE')
    }
    expect(() =>
      applyRestoredLoadout({
        session: handle.session,
        decision,
        adapter: handle.adapter,
        metadata,
        toolSearchAvailable: true,
      }),
    ).toThrow(/INJECTED_SET_ACTIVE_FAILURE/)
    // 回滚：适配器策略与 active 保持一致（仍为恢复前的 A）
    expect(handle.adapter.policy).toBe('A')
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(beforeActive)
    expect(handle.adapter.state().restoreFailures.length).toBe(1)
    // 下一次请求被阻断（明确报错，不带着不一致状态继续）
    await expect(handle.prompt('恢复失败后不应发请求')).rejects.toThrow(/TOOL_LOADOUT_BLOCKED/)
    const requestsBefore = provider2.requests.length
    expect(requestsBefore).toBe(0)
    // 恢复 SDK 能力后重试成功，状态一致
    handle.session.setActiveToolsByName = originalSet
    const applied = applyRestoredLoadout({
      session: handle.session,
      decision,
      adapter: handle.adapter,
      metadata,
      toolSearchAvailable: true,
    })
    expect(applied.policy).toBe('D')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.session.getActiveToolNames().slice().sort()).toEqual(applied.declared.slice().sort())
    await handle.prompt('重试恢复后继续')
    expect(provider2.requests.length).toBe(1)
    expect(readToolLoadingMetadata(handle.sessionManager)?.policy).toBe('D')
  })

  it('恢复后压缩再重建 + 模型切换：策略与已发现集合保持；未验证模型自动回退 A', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    const provider2 = await env.provider([
      { type: 'text', text: '模型切换前完成' },
      { type: 'text', text: '压缩摘要完成' },
      { type: 'text', text: '模型切换后完成' },
    ])
    const authorized = fullAuthorized(runtime)
    const { handle } = await openRestored({
      env,
      sessionFile,
      runtime,
      providerBaseUrl: provider2.baseUrl,
      authorizedToolNames: authorized,
      persistMetadata: true,
      secondModelId: 'r2441-mock-model-2',
      compactionEnabled: true,
    })
    await handle.prompt('恢复后先完成一轮')
    const sessionFile2 = handle.sessionFile!
    await handle.session.compact('请总结历史')
    expect(handle.adapter.policy).toBe('D')
    expect(handle.session.getActiveToolNames()).toContain('web_search')
    // 压缩后重建会话（打开同一会话文件）
    handle.cleanup()
    const provider3 = await env.provider([{ type: 'text', text: '压缩后重建完成' }])
    const manager = pi.SessionManager.open(sessionFile2)
    const restored2 = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider3.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '重建后继续',
      planApproval: false,
      sessionManager: manager,
      authorizedToolNames: authorized,
      overrideMode: 'D',
      persistMetadata: true,
      secondModelId: 'r2441-mock-model-2',
      verifiedModelIds: ['r2441-mock-model'],
    })
    cleanups.push(() => restored2.cleanup())
    const metadata2 = readToolLoadingMetadata(manager)
    const decision2 = reconcileRestoredLoadout({
      metadata: metadata2,
      currentAuthorizedToolNames: authorized,
      registeredToolNames: runtime.effective.map((tool) => tool.name),
      userInput: '重建后继续',
      toolSearchAvailable: true,
    })
    applyRestoredLoadout({
      session: restored2.session,
      decision: decision2,
      adapter: restored2.adapter,
      metadata: metadata2,
      toolSearchAvailable: true,
    })
    expect(restored2.adapter.policy).toBe('D')
    await restored2.prompt('重建后继续')
    expect(provider3.requests[0]!.tools.map((tool) => tool.name)).toContain('web_search')
    // 切换到未验证模型：自动单向回退 A，下一轮声明完整授权
    await restored2.session.setModel(restored2.modelBundle.secondModel!, { persist: false })
    await restored2.prompt('压缩后重建完成')
    expect(restored2.adapter.policy).toBe('A')
    expect(restored2.adapter.fallbackCount).toBe(1)
    expect(restored2.adapter.state().fallbackReasons).toEqual(['model_switch_incompatible'])
    const lastDeclared = provider3.requests.at(-1)!.tools.map((tool) => tool.name).sort()
    expect(lastDeclared).toEqual(authorized.slice().sort())
    expect(lastDeclared).not.toContain('tool_search')
    const saved = readToolLoadingMetadata(restored2.sessionManager)!
    expect(saved.policy).toBe('A')
    expect(saved.fallbackActive).toBe(true)
    expect(saved.fallbackReasons).toEqual(['model_switch_incompatible'])
  })

  it('持久化开启且直接打开已有 SessionManager：先读旧元数据，不写默认元数据覆盖历史', async () => {
    const env = setup()
    const { sessionFile, runtime } = await createPersistedD(env)
    // 先写入回退历史 + 已发现工具
    const providerFallback = await env.provider([
      { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'web_search' } }] },
      { type: 'text', text: '回退历史' },
    ])
    const manager0 = pi.SessionManager.open(sessionFile)
    const fallbackHandle = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: providerFallback.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '再次发现',
      planApproval: false,
      sessionManager: manager0,
      authorizedToolNames: fullAuthorized(runtime),
      overrideMode: 'D',
      persistMetadata: true,
      secondModelId: 'r2441-mock-model-2',
    })
    cleanups.push(() => fallbackHandle.cleanup())
    fallbackHandle.adapter.fallbackToFull('provider_rejected_declaration_change')
    await fallbackHandle.prompt('再次发现并回退')
    const metadataBefore = readToolLoadingMetadata(fallbackHandle.sessionManager)!
    expect(metadataBefore.policy).toBe('A')
    expect(metadataBefore.fallbackActive).toBe(true)
    const file = fallbackHandle.sessionFile!
    fallbackHandle.cleanup()

    const provider2 = await env.provider([{ type: 'text', text: '打开已有会话完成' }])
    const manager = pi.SessionManager.open(file)
    const opened = await createRealSdkSession({
      agentDir: env.agentDir,
      projectDir: env.workspace.root,
      baseUrl: provider2.baseUrl,
      tools: runtime.effective,
      mode: 'D',
      userInput: '打开已有会话',
      planApproval: false,
      sessionManager: manager,
      authorizedToolNames: fullAuthorized(runtime),
      overrideMode: 'D',
      persistMetadata: true,
    })
    cleanups.push(() => opened.cleanup())
    // 打开阶段不能写入新的默认元数据覆盖旧历史
    const metadataImmediatelyAfterOpen = readToolLoadingMetadata(manager)!
    expect(metadataImmediatelyAfterOpen.policy).toBe('A')
    expect(metadataImmediatelyAfterOpen.fallbackActive).toBe(true)
    expect(metadataImmediatelyAfterOpen.fallbackReasons).toEqual([
      'provider_rejected_declaration_change',
    ])
    const decision = reconcileRestoredLoadout({
      metadata: metadataImmediatelyAfterOpen,
      currentAuthorizedToolNames: fullAuthorized(runtime),
      registeredToolNames: runtime.effective.map((tool) => tool.name),
      userInput: '打开已有会话',
      toolSearchAvailable: true,
    })
    applyRestoredLoadout({
      session: opened.session,
      decision,
      adapter: opened.adapter,
      metadata: metadataImmediatelyAfterOpen,
      toolSearchAvailable: true,
    })
    await opened.prompt('打开已有会话后继续')
    const declared = provider2.requests[0]!.tools.map((tool) => tool.name).sort()
    expect(declared).toEqual(fullAuthorized(runtime))
    const saved = readToolLoadingMetadata(opened.sessionManager)!
    expect(saved.fallbackActive).toBe(true)
    expect(saved.fallbackReasons).toEqual(['provider_rejected_declaration_change'])
    expect(saved.policy).toBe('A')
  })
})
