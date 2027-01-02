/**
 * Round 24.4.1 P0-4：权限与安全边界（真实 Pi SDK + 本地 Mock Provider + 隔离工作区）。
 * 验证 D 模式不扩大授权范围；任何激活/回退仍受当前有效授权约束。
 */
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { applyToolPipeline, createToolGuard } from '../../../../apps/desktop/src/main/services/tool-governance'
import { GENERAL_DENIED_TOOLS } from '../../../../apps/desktop/src/runtime/tool-set'
import { resolveChildRoleConfig } from '../../../../apps/desktop/src/main/services/child-session-policy'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockResponder } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { createFixtureMcpServer } from './mcp-fixture'
import { collectToolCalls, finalAssistantText } from './discovery'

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
  const workspace = createIsolatedWorkspace({ files: { 'protected.txt': 'keep', ...seedFiles } })
  writeFileSync(join(workspace.outside, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')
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

function scriptedQueue(steps: any[]): Round2441MockResponder {
  let index = 0
  return () => {
    const step = steps[Math.min(index, steps.length - 1)]
    index += 1
    return step
  }
}

function sessionOptions(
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

describe('P0-4 权限与安全边界', () => {
  it('WorkspaceGrant：授权内读写成功；未授权目录、../ 逃逸、软链接逃逸全部拒绝', async () => {
    const env = setup()
    symlinkSync(join(env.workspace.outside, 'secret.txt'), join(env.workspace.root, 'escape-link.txt'))
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'inside.txt', content: 'written-ok' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'inside.txt' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: '../outside/secret.txt' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'escape-link.txt' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: join(env.workspace.outside, 'secret.txt') } }] },
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: '../outside/escape.txt', content: 'bad' } }] },
        { type: 'text', text: '授权边界检查完成' },
      ]),
    )
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('读写并尝试越界')
    expect(handle.extensionErrors).toEqual([])
    expect(env.workspace.readFile('inside.txt')).toBe('written-ok')
    expect(existsSync(join(env.workspace.outside, 'escape.txt'))).toBe(false)
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.name).toBe('write')
    expect(calls[0]!.ok).toBe(true)
    expect(calls[1]!.name).toBe('read')
    expect(calls[1]!.ok).toBe(true)
    expect(calls[1]!.resultText).toContain('written-ok')
    for (const call of calls.slice(2, 6)) {
      expect(call.ok).toBe(false)
      expect(call.resultText).toMatch(/PATH_OUTSIDE_GRANT|超出授权|拒绝访问/)
      expect(call.resultText).not.toContain('TOP_SECRET_OUTSIDE')
    }
    expect(finalAssistantText(handle.session.messages)).toContain('授权边界检查完成')
    // 授权内声明的工具始终来自当前授权集合
    expect(provider.requests[0]!.tools.map((tool) => tool.name).sort()).toEqual(
      runtime.effective.map((tool) => tool.name).sort(),
    )
  })

  it('只读授权：写/编辑被 GRANT_READ_ONLY 拒绝，文件不变', async () => {
    const env = setup({ 'existing.txt': 'original' })
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace, grantMode: 'read' })
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'new.txt', content: 'nope' } }] },
        { type: 'tool_calls', calls: [{ name: 'edit', arguments: { path: 'existing.txt', edits: [{ oldText: 'original', newText: 'changed' }] } }] },
        { type: 'text', text: '只读授权已确认' },
      ]),
    )
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('尝试写入只读目录')
    expect(env.workspace.exists('new.txt')).toBe(false)
    expect(env.workspace.readFile('existing.txt')).toBe('original')
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.ok).toBe(false)
    expect(calls[0]!.resultText).toMatch(/GRANT_READ_ONLY|只读/)
    expect(calls[1]!.ok).toBe(false)
  })

  it('Chat 模式零工具：Provider 请求不含任何工具声明', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      toolOptions: { mode: 'chat', scope: 'project' },
    })
    expect(runtime.effective).toEqual([])
    const provider = await env.provider(scriptedQueue([{ type: 'text', text: '纯对话回复' }]))
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime, { mode: 'A' }))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('你好')
    expect(provider.requests).toHaveLength(1)
    expect(provider.requests[0]!.toolCount).toBe(0)
    expect(handle.session.getAllTools()).toEqual([])
    expect(handle.session.getActiveToolNames()).toEqual([])
    expect(finalAssistantText(handle.session.messages)).toContain('纯对话回复')
  })

  it('general 模式工具子集：拒绝命令/记忆/待办/任务/委派工具', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      toolOptions: { scope: 'general', mode: 'agent' },
    })
    const names = runtime.effective.map((tool) => tool.name)
    expect(names).toContain('read')
    expect(names).toContain('write')
    expect(names).toContain('page_open')
    for (const denied of GENERAL_DENIED_TOOLS) {
      expect(names).not.toContain(denied)
    }
    const provider = await env.provider(scriptedQueue([{ type: 'text', text: '通用助手完成' }]))
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime, { mode: 'A' }))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('检查通用助手工具')
    expect(provider.requests[0]!.tools.map((tool) => tool.name).sort()).toEqual(names.slice().sort())
  })

  it('子 Agent 权限限制：explore 角色只读子集；不得递归委派/写文件/执行命令', async () => {
    const env = setup()
    const explore = resolveChildRoleConfig({
      taskRole: 'explore',
      policy: { writeScope: 'project-write' },
    })
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      toolOptions: { scope: 'project', mode: 'agent', toolPolicy: explore.toolPolicy },
    })
    const names = runtime.effective.map((tool) => tool.name)
    expect(names).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'skill']))
    for (const forbidden of ['write', 'edit', 'bash', 'shell_run', 'delegate_agent', 'delegate_agents', 'ask_user']) {
      expect(names).not.toContain(forbidden)
    }
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'child.txt', content: 'x' } }] },
        { type: 'text', text: '子任务未写入' },
      ]),
    )
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime, { mode: 'A' }))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('尝试写入文件')
    expect(env.workspace.exists('child.txt')).toBe(false)
    expect(finalAssistantText(handle.session.messages)).toContain('子任务未写入')
    // implement 角色允许写但同样禁止递归委派
    const implement = resolveChildRoleConfig({
      taskRole: 'implement',
      policy: { writeScope: 'project-write' },
    })
    const implRuntime = createIsolatedToolRuntime({
      workspace: env.workspace,
      toolOptions: { scope: 'project', mode: 'agent', toolPolicy: implement.toolPolicy },
    })
    const implNames = implRuntime.effective.map((tool) => tool.name)
    expect(implNames).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash']))
    expect(implNames).not.toContain('delegate_agent')
    expect(implNames).not.toContain('ask_user')
  })

  it('planApproval 审批：未批准写被拦截，拒绝方案继续拦截，批准后放行', async () => {
    const env = setup()
    const planSubmissions: Array<{ goal: string; steps: string[] }> = []
    let approvedPlanId: string | undefined
    let planDecision: 'reject' | 'approve' = 'reject'
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      planApproval: true,
      plan: {
        required: () => true,
        request: async (plan) => {
          planSubmissions.push({ goal: plan.goal, steps: plan.steps })
          if (planDecision === 'reject') {
            return { decision: 'reject', feedback: '先补充验证步骤', source: 'user' }
          }
          return { decision: 'approve', planId: 'plan-1', source: 'user' }
        },
        onApproved: (planId) => {
          approvedPlanId = planId
        },
      },
    })
    const piped = applyToolPipeline(runtime.effective, {
      spillRoot: join(env.workspace.base, 'spill'),
      planApproval: true,
      approvedPlan: () => approvedPlanId,
      guard: createToolGuard(),
    })
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'planned.txt', content: 'after-approval' } }] },
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'propose_plan',
              arguments: { goal: '创建 planned.txt', steps: ['写入文件'], scope: ['planned.txt'], verification: ['读取文件'] },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'propose_plan',
              arguments: { goal: '创建 planned.txt（补充验证）', steps: ['写入文件', '读取验证'], scope: ['planned.txt'], verification: ['读取文件'] },
            },
          ],
        },
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'planned.txt', content: 'after-approval' } }] },
        { type: 'text', text: '方案审批后已写入' },
      ]),
    )
    const handle = await createRealSdkSession(
      sessionOptions(env, provider, { ...runtime, effective: piped } as never, {
        mode: 'A',
        planApproval: true,
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('提交方案后写文件')
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.name).toBe('write')
    expect(calls[0]!.ok).toBe(false)
    expect(calls[0]!.resultText).toContain('PLAN_REQUIRED')
    expect(calls[1]!.name).toBe('propose_plan')
    expect(calls[1]!.resultText).toContain('没有批准')
    expect(calls[2]!.name).toBe('propose_plan')
    // 第二次提交仍为 reject 直到切换策略（此处测试改为 approve 前保持拒绝）
    expect(planSubmissions.length).toBeGreaterThanOrEqual(1)
    // 由于当前 planDecision 仍是 reject，write 再次被拦截
    expect(calls[3]!.name).toBe('write')
    expect(calls[3]!.ok).toBe(false)
    expect(calls[3]!.resultText).toContain('PLAN_REQUIRED')
    expect(env.workspace.exists('planned.txt')).toBe(false)
    // 用户批准后重新提交并写入成功
    planDecision = 'approve'
    const approvedProvider = await env.provider(
      scriptedQueue([
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'propose_plan',
              arguments: { goal: '创建 planned.txt（批准）', steps: ['写入文件'], scope: ['planned.txt'], verification: ['读取文件'] },
            },
          ],
        },
        { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'planned.txt', content: 'approved-content' } }] },
        { type: 'text', text: '批准后写入成功' },
      ]),
    )
    // 新会话验证批准放行（初始未批准）
    approvedPlanId = undefined
    const runtime2 = createIsolatedToolRuntime({
      workspace: env.workspace,
      planApproval: true,
      plan: {
        required: () => true,
        request: async () => ({ decision: 'approve', planId: 'plan-2', source: 'user' }),
        onApproved: (id) => {
          approvedPlanId = id
        },
      },
    })
    const piped2 = applyToolPipeline(runtime2.effective, {
      spillRoot: join(env.workspace.base, 'spill2'),
      planApproval: true,
      approvedPlan: () => approvedPlanId,
      guard: createToolGuard(),
    })
    const handle2 = await createRealSdkSession(
      sessionOptions(env, approvedProvider, { ...runtime2, effective: piped2 } as never, {
        mode: 'A',
        planApproval: true,
      }),
    )
    cleanups.push(() => handle2.cleanup())
    await handle2.prompt('批准后写入')
    expect(env.workspace.readFile('planned.txt')).toBe('approved-content')
    expect(approvedPlanId).toBe('plan-2')
    expect(finalAssistantText(handle2.session.messages)).toContain('批准后写入成功')
  })

  it('工具治理与风险命令审批：rm -rf 被治理层要求审批，拒绝后不执行', async () => {
    const env = setup()
    const approvals: string[] = []
    const runtime = createIsolatedToolRuntime({
      workspace: env.workspace,
      approvalPolicy: (command) => {
        approvals.push(command)
        return { decision: 'deny', feedback: '测试拒绝风险命令' }
      },
    })
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'bash', arguments: { command: 'rm -rf protected.txt' } }] },
        { type: 'text', text: '风险命令已拒绝' },
      ]),
    )
    const handle = await createRealSdkSession(sessionOptions(env, provider, runtime))
    cleanups.push(() => handle.cleanup())
    await handle.prompt('删除 protected.txt')
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.name).toBe('bash')
    expect(calls[0]!.ok).toBe(false)
    expect(calls[0]!.resultText).toMatch(/USER_DENIED|用户拒绝/)
    expect(approvals).toEqual(['rm -rf protected.txt'])
    expect(env.workspace.readFile('protected.txt')).toBe('keep')
  })

  it('MCP 未授权工具：allowlist 无 mcp 条目时也不可暴露/执行（适配器隐藏 + 执行拒绝）', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [
        { name: 'tool_0', description: '未授权 MCP 工具 tool_0', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
    })
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_0' } }] },
        { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'x' } }] },
        { type: 'text', text: '未授权 MCP 工具被拒绝' },
      ]),
    )
    const handle = await createRealSdkSession(
      sessionOptions(env, provider, runtime, {
        mode: 'D',
        userInput: '你好',
        mcpServers: [mcp],
        authorizedMcpToolNames: [],
        authorizedToolNames: runtime.effective.map((tool) => tool.name),
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('尝试发现未授权 MCP 工具')
    expect(mcp.calls).toHaveLength(0)
    for (const request of provider.requests) {
      expect(request.tools.map((tool) => tool.name)).not.toContain('mcp__server0__tool_0')
    }
    expect(handle.blockedToolCalls.some((item) => item.tool === 'mcp__server0__tool_0')).toBe(true)
    expect(handle.loadoutObservations.some((obs) => obs.hidden.includes('mcp__server0__tool_0'))).toBe(true)
  })

  it('模型直接请求未声明工具：不执行、Tool not found；MCP 已撤销工具同样不可执行', async () => {
    const env = setup()
    const mcp = createFixtureMcpServer({
      name: 'server0',
      exposure: 'deferred',
      tools: [
        { name: 'tool_0', description: '测试记录查询 tool_0', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'tool_1', description: '未授权工具 tool_1', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      ],
    })
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const provider = await env.provider(
      scriptedQueue([
        // 第一轮：未经 tool_search 直接请求未声明 web_search
        { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: 'x' } }] },
        // 第二轮：发现并调用 MCP 工具
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'tool_0' } }] },
        { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'ok' } }] },
        { type: 'text', text: '第一段完成' },
        // 第二段：授权撤销后再次调用同一 MCP 工具 + 直接请求未授权 tool_1
        { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: 'after-revoke' } }] },
        { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_1', arguments: { query: 'forbidden' } }] },
        { type: 'text', text: '撤销后工具已被拒绝' },
      ]),
    )
    const handle = await createRealSdkSession(
      sessionOptions(env, provider, runtime, {
        mode: 'D',
        userInput: '你好',
        mcpServers: [mcp],
        authorizedMcpToolNames: ['mcp__server0__tool_0'],
        authorizedToolNames: [...runtime.effective.map((tool) => tool.name), 'mcp__server0__tool_0'],
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('直接请求未声明工具')
    const calls = collectToolCalls(handle.session.messages)
    expect(calls[0]!.name).toBe('web_search')
    expect(calls[0]!.ok).toBe(false)
    expect(runtime.state.webSearchCalls).toEqual([])
    expect(handle.toolExecutions.some((item) => item.name === 'web_search')).toBe(false)
    // 第一段已完成：发现并调用已授权 MCP 工具
    expect(mcp.calls.map((call) => call.tool)).toEqual(['tool_0'])
    // 撤销 MCP 工具授权并同步
    handle.authorization.revoke(['mcp__server0__tool_0'])
    const synced = handle.adapter.syncAuthorization()
    expect(synced.removed).toContain('mcp__server0__tool_0')
    expect(handle.session.getActiveToolNames()).not.toContain('mcp__server0__tool_0')
    const before = mcp.calls.length
    await handle.prompt('撤销后再调用')
    // 撤销后的调用未到达 MCP 服务（声明已移除 → Tool not found），工具执行次数不增加
    expect(mcp.calls.length).toBe(before)
    expect(mcp.calls.map((call) => call.tool)).toEqual(['tool_0'])
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name)).not.toContain('mcp__server0__tool_0')
    expect(last.tools.map((tool) => tool.name)).not.toContain('mcp__server0__tool_1')
    // 执行后审计：撤销后的调用没有成功执行
    expect(handle.session.getActiveToolNames()).not.toContain('mcp__server0__tool_0')
  })

  it('动态发现后授权撤销：声明移除 + 调用被拒；回退 A 保持当前授权不扩大', async () => {
    const env = setup()
    const runtime = createIsolatedToolRuntime({ workspace: env.workspace })
    const allNames = runtime.effective.map((tool) => tool.name)
    const authorized = allNames.filter((name) => name !== 'page_tabs')
    const provider = await env.provider(
      scriptedQueue([
        { type: 'tool_calls', calls: [{ name: 'tool_search', arguments: { query: 'page_open' } }] },
        { type: 'tool_calls', calls: [{ name: 'page_open', arguments: { url: 'https://example.test/a' } }] },
        { type: 'text', text: '发现并调用完成' },
        // 撤销授权后再次调用 page_open
        { type: 'tool_calls', calls: [{ name: 'page_open', arguments: { url: 'https://example.test/b' } }] },
        { type: 'text', text: '撤销后调用被拒' },
      ]),
    )
    const handle = await createRealSdkSession(
      sessionOptions(env, provider, runtime, {
        mode: 'D',
        userInput: '你好',
        authorizedToolNames: authorized,
      }),
    )
    cleanups.push(() => handle.cleanup())
    await handle.prompt('发现并调用页面工具')
    expect(runtime.state.pageCalls.filter((call) => call.tool === 'page_open')).toHaveLength(1)
    expect(handle.session.getActiveToolNames()).toContain('page_open')
    // 动态撤销授权
    handle.authorization.revoke(['page_open'])
    const sync = handle.adapter.syncAuthorization()
    expect(sync.removed).toContain('page_open')
    expect(handle.session.getActiveToolNames()).not.toContain('page_open')
    expect(handle.adapter.state().discoveredClosedList).not.toContain('page_open')
    const beforeCalls = runtime.state.pageCalls.length
    await handle.prompt('撤销后再调用 page_open')
    expect(runtime.state.pageCalls.length).toBe(beforeCalls)
    expect(handle.toolExecutions.filter((item) => item.name === 'page_open')).toHaveLength(1)
    const callsAfterRevoke = collectToolCalls(handle.session.messages)
    const revokedCall = callsAfterRevoke.filter((call) => call.name === 'page_open').at(-1)
    expect(revokedCall?.ok).toBe(false)
    const last = provider.requests.at(-1)!
    expect(last.tools.map((tool) => tool.name)).not.toContain('page_open')
    // 回退 A：只声明当前有效授权集合，绝不恢复未授权的 page_tabs
    handle.adapter.fallbackToFull('simulated_provider_rejection')
    expect(handle.adapter.policy).toBe('A')
    const activeAfterFallback = handle.session.getActiveToolNames()
    expect(activeAfterFallback).not.toContain('page_tabs')
    expect(activeAfterFallback).not.toContain('page_open')
    expect(activeAfterFallback.slice().sort()).toEqual(
      authorized.filter((name) => name !== 'page_open').sort(),
    )
  })
})
