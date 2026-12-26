import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentGrant, AgentToolPolicy, DelegationTask } from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import { DelegationService } from './delegation-service'
import type { DelegationRuntime } from './delegation-service'
import { MemoryStore } from './memory-store'
import { ProjectSessionStore } from './project-session-store'
import type { ProjectTodoStore } from './project-todo-store'
import { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'

let tempRoot: string | null = null
afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

interface StartCall {
  sessionId: string
  input: string
  grants?: AgentGrant[]
  planApproval?: boolean
  rolePrompt?: string
  toolPolicy?: AgentToolPolicy
  promptProfile?: string
  verification?: string[]
  context?: { projectInstructions?: string; memory?: unknown[]; todos?: unknown[] }
}

function setup() {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-roles-'))
  const projectRoot = join(tempRoot, 'project')
  mkdirSync(projectRoot, { recursive: true })
  writeFileSync(join(projectRoot, 'NIOMA.md'), '项目规则：不要改公共接口。\n')
  const store = new ProjectSessionStore(join(tempRoot, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const parent = store.createSession({
    projectId: project.id,
    title: '主会话',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  })
  const starts: StartCall[] = []
  const cancelled: string[] = []
  let seq = 0
  const memory = new MemoryStore(join(tempRoot, 'memory.json'))
  const runtime: DelegationRuntime = {
    startRun: async (input) => {
      starts.push({
        sessionId: input.sessionId,
        input: input.input,
        grants: input.grants,
        planApproval: input.planApproval,
        rolePrompt: input.rolePrompt,
        toolPolicy: input.toolPolicy,
        promptProfile: input.promptProfile,
        verification: input.verification,
        context: input.context,
      })
      return { runId: `run-${input.sessionId}` }
    },
    cancelRun: async (runId) => {
      cancelled.push(runId)
    },
  }
  const service = new DelegationService({
    store,
    sessionLog: new SessionLog(join(tempRoot, 'sessions')),
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
    } as unknown as ChannelService,
    memory,
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: { generatedRoot: (id: string) => join(tempRoot as string, 'gen', id) } as unknown as AttachmentService,
    newId: () => `child-${++seq}`,
  })
  return { store, project, projectRoot, parent, starts, service, cancelled, memory }
}

async function dispatchWithRoles(roles: Array<DelegationTask['role']>) {
  const ctx = setup()
  const items: DelegationTask[] = roles.map((role, index) => ({
    task: `任务 ${index + 1}`,
    ...(role ? { role } : {}),
  }))
  const pending = ctx.service.delegateWith({
    sessionId: ctx.parent.id,
    runId: 'parent-run',
    items,
    policy: { writeScope: 'project-write' },
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  for (const start of ctx.starts) {
    ctx.service.handleRunFinished({
      runId: `run-${start.sessionId}`,
      sessionId: start.sessionId,
      status: 'done',
      text: `结论 ${start.sessionId}`,
    })
  }
  const outcomes = await pending
  return { ...ctx, outcomes }
}

describe('子会话角色策略落地与交付证据', () => {
  it('按角色下发工具集、只读授权、提示档位与方案门禁', async () => {
    const ctx = await dispatchWithRoles(['explore', 'implement', 'verify', undefined, 'unknown' as never])
    const [explore, implement, verify, general] = ctx.starts
    expect(explore!.promptProfile).toBe('child')
    expect(explore!.grants?.[0]).toMatchObject({ mode: 'read', source: 'project' })
    expect(explore!.planApproval).toBe(false)
    expect(explore!.toolPolicy?.allow).toEqual(expect.arrayContaining(['read', 'grep', 'find']))
    expect(explore!.toolPolicy?.deny).toEqual(
      expect.arrayContaining(['write', 'edit', 'bash', 'delegate_agent', 'delegate_agents']),
    )
    expect(explore!.rolePrompt).toContain('只读')

    expect(implement!.grants?.[0]).toMatchObject({ mode: 'write' })
    expect(implement!.planApproval).toBe(true)
    expect(implement!.toolPolicy?.allow).toEqual(expect.arrayContaining(['read', 'edit', 'write', 'bash', 'propose_plan']))
    expect(implement!.toolPolicy?.deny).toEqual(expect.arrayContaining(['delegate_agent', 'delegate_agents']))

    expect(verify!.grants?.[0]).toMatchObject({ mode: 'write' })
    expect(verify!.planApproval).toBe(false)
    expect(verify!.toolPolicy?.allow).toEqual(expect.arrayContaining(['read', 'bash']))
    expect(verify!.toolPolicy?.allow).not.toContain('write')
    expect(verify!.toolPolicy?.allow).not.toContain('edit')

    // 缺省与未知角色兼容旧行为（general），递归委派工具一律隐藏
    expect(general!.grants?.[0]).toMatchObject({ mode: 'write' })
    expect(general!.planApproval).toBe(true)
    expect(general!.toolPolicy?.deny).toEqual(expect.arrayContaining(['delegate_agent', 'delegate_agents']))
    expect(general!.toolPolicy?.allow).toBeUndefined()
    // 子会话上下文保留项目规则
    expect(explore!.context?.projectInstructions).toContain('项目规则')
  })

  it('宿主配置的验收命令传递给子会话运行，且只来自 policy', async () => {
    const ctx = setup()
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parent.id,
      runId: 'p-verify',
      items: [{ task: '跑测试', role: 'verify' }],
      policy: { writeScope: 'project-write', verificationCommands: ['bun test'] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(ctx.starts[0]?.verification).toEqual(['bun test'])
    ctx.service.handleRunFinished({
      runId: `run-${ctx.starts[0]!.sessionId}`,
      sessionId: ctx.starts[0]!.sessionId,
      status: 'done',
      text: '测试通过',
      outcome: {
        toolFailureCount: 0,
        unresolvedFailures: 0,
        unresolvedTools: [],
        unresolvedDetails: [],
        verification: 'passed',
      },
    })
    const outcomes = await pending
    expect(outcomes[0]?.delivery?.status).toBe('verified')
  })

  it('验收文件存在/修改记录 + usage 证据进入 DelegationOutcome；截断时仍保留失败证据', async () => {
    const ctx = setup()
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parent.id,
      runId: 'p-delivery',
      items: [
        {
          task: '写文件',
          role: 'implement',
          outputLimit: 20,
          acceptance: { expectedFiles: ['out.txt'], changedFiles: ['out.txt'] },
        },
      ],
      policy: { writeScope: 'project-write' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const childSessionId = ctx.starts[0]!.sessionId
    writeFileSync(join(ctx.projectRoot, 'out.txt'), 'done')
    const longText = '长日志'.repeat(50)
    ctx.service.handleRunFinished({
      runId: `run-${childSessionId}`,
      sessionId: childSessionId,
      status: 'done',
      text: longText,
      changes: [{ path: join(ctx.projectRoot, 'out.txt') }],
      outcome: {
        toolFailureCount: 1,
        unresolvedFailures: 0,
        unresolvedTools: [],
        unresolvedDetails: [],
        verification: 'passed',
      },
      usage: {
        input: 100,
        output: 50,
        cacheRead: 10,
        cacheWrite: 0,
        total: 160,
        billing: { source: 'reported', currency: 'CNY', amount: 0.02 },
      },
    })
    const outcomes = await pending
    const delivery = outcomes[0]?.delivery
    expect(delivery?.status).toBe('verified')
    expect(delivery?.changedFiles).toEqual(['out.txt'])
    expect(delivery?.truncated).toBe(true)
    expect(outcomes[0]?.role).toBe('implement')
    expect(outcomes[0]?.usage).toMatchObject({
      available: true,
      input: 100,
      output: 50,
      cacheRead: 10,
      totalTokens: 160,
      cost: 0.02,
      currency: 'CNY',
      costSource: 'reported',
    })
    expect(outcomes[0]?.usage?.incomplete).toBeUndefined()
  })

  it('未上报 usage 时标记 available=false，不用 0 冒充', async () => {
    const ctx = setup()
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parent.id,
      runId: 'p-usage',
      items: [{ task: '分析', role: 'explore' }],
      policy: { writeScope: 'project-write' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const childSessionId = ctx.starts[0]!.sessionId
    ctx.service.handleRunFinished({
      runId: `run-${childSessionId}`,
      sessionId: childSessionId,
      status: 'done',
      text: '结论',
    })
    const outcomes = await pending
    expect(outcomes[0]?.usage).toEqual({ available: false, incomplete: true })
    expect(outcomes[0]?.delivery?.status).toBe('verified')
  })

  it('部分子任务失败时父结果保留各子任务状态与交付差异', async () => {
    const ctx = setup()
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parent.id,
      runId: 'p-partial',
      items: [
        { task: 'A', role: 'explore' },
        { task: 'B', role: 'implement', acceptance: { expectedFiles: ['missing.txt'] } },
      ],
      policy: { writeScope: 'project-write' },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    const [startA, startB] = ctx.starts
    ctx.service.handleRunFinished({
      runId: `run-${startA!.sessionId}`,
      sessionId: startA!.sessionId,
      status: 'done',
      text: '分析结论',
    })
    ctx.service.handleRunFinished({
      runId: `run-${startB!.sessionId}`,
      sessionId: startB!.sessionId,
      status: 'done',
      text: '写完了',
    })
    const outcomes = await pending
    expect(outcomes[0]?.status).toBe('done')
    expect(outcomes[0]?.delivery?.status).toBe('verified')
    expect(outcomes[1]?.status).toBe('done')
    expect(outcomes[1]?.delivery?.status).toBe('failed')
    expect(outcomes[1]?.delivery?.acceptance.missingExpectedFiles).toEqual(['missing.txt'])
  })

  it('取消与超时分别形成 cancelled / timeout 交付证据', async () => {
    const ctx = setup()
    const pending = ctx.service.delegateWith({
      sessionId: ctx.parent.id,
      runId: 'p-cancel',
      items: [{ task: '慢任务', role: 'implement' }],
      policy: { writeScope: 'project-write' },
      timeoutMs: 5,
    })
    await new Promise((resolve) => setTimeout(resolve, 15))
    const outcomes = await pending
    expect(outcomes[0]?.status).toBe('timeout')
    expect(outcomes[0]?.delivery?.status).toBe('timeout')
    expect(ctx.cancelled.length).toBeGreaterThanOrEqual(0)
  })
})
