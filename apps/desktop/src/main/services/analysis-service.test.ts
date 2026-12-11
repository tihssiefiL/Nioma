import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChildRunPolicy, DelegationOutcome, DelegationTask } from '@nioma/protocol'
import { AnalysisStore } from './analysis-store'
import { AnalysisService, type AnalysisDispatcher } from './analysis-service'
import type { ChannelService } from './channel-service'
import { ExpertStore } from './expert-store'
import { ProjectSessionStore } from './project-session-store'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

interface DispatchCall {
  sessionId: string
  runId: string
  items: DelegationTask[]
  policy: ChildRunPolicy | ChildRunPolicy[]
}

interface FakeDispatcher extends AnalysisDispatcher {
  calls: DispatchCall[]
  cancelled: string[]
  /** 设置后这批任务直接抛错。 */
  failNext?: string
  /** 协调者返回的计划 JSON；默认一份单任务计划。 */
  planFactory: () => string
  /** 标题里包含这些字样的执行任务返回失败。 */
  failTitles: Set<string>
}

function proposalJson(understanding: string): string {
  return [
    '我的判断如下。',
    '```json',
    JSON.stringify({
      understanding,
      fitness: 'suitable',
      scope: '前端组件',
      expectedOutput: '两个组件',
      assumptions: ['接口不变'],
      risks: ['状态冲突'],
      dependencies: [],
      verification: ['单测'],
    }),
    '```',
  ].join('\n')
}

function planJson(): string {
  return [
    '```json',
    JSON.stringify({
      goal: '支持筛选',
      scope: ['新增面板'],
      outOfScope: ['不改接口'],
      approach: '复用现有表格',
      roles: [{ name: '前端专家', responsibility: '组件与状态' }],
      tasks: [
        { title: '加面板', objective: '用户能筛', owner: '前端专家', acceptanceCriteria: ['能筛出结果'] },
      ],
      verification: ['单测'],
      strategy: '串行',
      budget: '1 位专家',
    }),
    '```',
  ].join('\n')
}

function fakeDispatcher(): FakeDispatcher {
  const dispatcher: FakeDispatcher = {
    calls: [],
    cancelled: [],
    planFactory: planJson,
    failTitles: new Set<string>(),
    delegateWith: async (input) => {
      if (dispatcher.failNext) {
        const message = dispatcher.failNext
        dispatcher.failNext = undefined
        throw new Error(message)
      }
      dispatcher.calls.push({
        sessionId: input.sessionId,
        runId: input.runId,
        items: input.items,
        policy: input.policy,
      })
      return input.items.map((item, index): DelegationOutcome => {
        const isProposal = item.title?.startsWith('评估：') === true
        const isExecution = item.title?.startsWith('实施：') === true
        const shouldFail =
          isExecution &&
          [...dispatcher.failTitles].some((marker) => (item.title ?? '').includes(marker))
        return {
          childSessionId: `child-${index}`,
          title: item.title ?? '子任务',
          status: shouldFail ? 'failed' : 'done',
          output: isProposal ? proposalJson(item.title ?? '') : shouldFail ? '' : dispatcher.planFactory(),
          ...(shouldFail ? { diagnostic: '命令执行失败：类型检查不通过' } : {}),
          durationMs: 1,
        }
      })
    },
    cancelForRun: async (runId) => {
      dispatcher.cancelled.push(runId)
    },
  }
  return dispatcher
}

interface Harness {
  service: AnalysisService
  store: ProjectSessionStore
  experts: ExpertStore
  dispatcher: FakeDispatcher
  projectId: string
  expertIds: string[]
  changes: string[]
}

function harness(): Harness {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-analysis-'))
  const projectRoot = join(tempRoot, 'project')
  mkdirSync(projectRoot, { recursive: true })

  const store = new ProjectSessionStore(join(tempRoot, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const experts = new ExpertStore(join(tempRoot, 'experts.json'))
  const dispatcher = fakeDispatcher()
  const changes: string[] = []

  const service = new AnalysisService({
    store,
    analysis: new AnalysisStore(join(tempRoot, 'sessions')),
    experts,
    delegation: dispatcher,
    channels: {
      list: () => [{ id: 'ch-1', name: '默认', provider: 'openai', models: ['m-1'] }],
    } as unknown as ChannelService,
    onChanged: (push) => changes.push(push.stage),
    now: () => 1000,
  })

  return {
    service,
    store,
    experts,
    dispatcher,
    projectId: project.id,
    expertIds: experts.list().slice(0, 2).map((expert) => expert.id),
    changes,
  }
}

describe('AnalysisService', () => {
  it('creates an agent session flagged as an analysis flow and collects proposals', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '给列表加一个筛选面板',
      expertIds: h.expertIds,
    })

    const session = h.store.getSession(created.sessionId)
    // 流程是叠加在 Agent 会话上的一层，不是第三种 mode。
    expect(session).toMatchObject({ mode: 'agent', flow: 'analysis', channelId: 'ch-1', modelId: 'm-1' })
    expect(session?.title).toBe('给列表加一个筛选面板')
    expect(created.state.stage).toBe('analyzing')

    await h.service.whenIdle(created.sessionId)
    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('analyzing')
    expect(state.proposals).toHaveLength(2)
    expect(state.proposals.every((proposal) => proposal.status === 'ok')).toBe(true)
    expect(h.changes).toContain('analyzing')
  })

  it('dispatches every expert read-only with its own role prompt', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    const call = h.dispatcher.calls[0]!
    const policies = call.policy as ChildRunPolicy[]
    expect(Array.isArray(policies)).toBe(true)
    expect(policies).toHaveLength(2)
    // 分析阶段一律只读：无论专家配置声明了什么。
    expect(policies.every((policy) => policy.writeScope === 'readonly')).toBe(true)
    expect(policies[0]?.rolePrompt).toBe(h.experts.get(h.expertIds[0]!)?.systemPrompt)
    // 工具只能收窄到分析阶段允许的读类工具。
    expect(policies[0]?.toolPolicy?.allow).not.toContain('write')
    expect(policies[0]?.toolPolicy?.allow).not.toContain('bash')
  })

  it('drafts a plan version and waits for approval', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const planning = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    const state = await planning

    expect(state.stage).toBe('awaiting_approval')
    expect(state.plan?.version).toBe(1)
    expect(state.plan?.plan.tasks).toHaveLength(1)
    expect(state.versions).toHaveLength(1)
    // 协调者那一批只有一条任务，且不带专家角色。
    expect(h.dispatcher.calls.at(-1)?.items).toHaveLength(1)
  })

  it('binds approval to the exact plan version', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const planning = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await planning

    expect(() => h.service.approve(created.sessionId, 99)).toThrow('计划已更新到 v1')

    const approved = h.service.approve(created.sessionId, 1)
    expect(approved.stage).toBe('approved')
    expect(approved.approval).toMatchObject({ version: 1 })
    expect(approved.approval?.summary).toContain('1 项任务')
  })

  it('regenerates a new version on request-changes', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const p1 = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await p1

    const p2 = h.service.requestChanges(created.sessionId, '任务太粗')
    await h.service.whenIdle(created.sessionId)
    const state = await p2

    expect(state.plan?.version).toBe(2)
    expect(state.versions.map((version) => version.version)).toEqual([1, 2])
    expect(state.approval).toBeUndefined()
    // 退回意见进了协调者的任务文本。
    expect(h.dispatcher.calls.at(-1)?.items[0]?.task).toContain('任务太粗')
  })

  it('refuses request-changes once the plan is approved', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const planning = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await planning

    h.service.approve(created.sessionId, 1)

    // 已确认后不能再退回：那等于让已审批的版本悄悄失效。
    expect(() => h.service.requestChanges(created.sessionId, '再细一点')).toThrow('当前阶段')
  })

  it('invalidates the draft when the user asks again', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const p1 = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await p1

    const asking = h.service.ask({ sessionId: created.sessionId, question: '接口改动面多大？' })
    await h.service.whenIdle(created.sessionId)
    const state = await asking

    expect(state.stage).toBe('analyzing')
    // 新信息进来后旧草案失效，但版本历史保留。
    expect(state.plan).toBeUndefined()
    expect(state.versions).toHaveLength(1)
    expect(state.rounds).toBe(1)
    expect(h.dispatcher.calls.at(-1)?.items[0]?.task).toContain('接口改动面多大')
  })

  // 追问后旧的专家子会话结论已被替换，继续挂在「最近」列表里会误导用户。
  it('archives the superseded expert sessions when a new round replaces them', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const before = h.service.getState(created.sessionId)
    const oldChild = before.proposals[0]?.childSessionId
    const archived: string[] = []
    const original = h.store.setSessionArchived.bind(h.store)
    h.store.setSessionArchived = (id: string, value: boolean) => {
      if (value) archived.push(id)
      return original(id, value)
    }
    expect(oldChild).toBeTruthy()

    const asking = h.service.ask({ sessionId: created.sessionId, question: '再补充一点' })
    await h.service.whenIdle(created.sessionId)
    const after = await asking

    // 旧子会话被归档而不是删除：过程仍在，但不再占「最近」列表。
    // 这里的 delegation 是假对象，不会真的建会话；归档走的是同一入口，
    // 用一个不存在的 id 也能验证调用发生（真实链路里会话一定存在）。
    expect(archived).toContain(oldChild)
    // 新一轮确实换了提案（假 dispatcher 每次都返回同一个 id，所以只验证归档与轮次）。
    expect(after.rounds).toBe(1)
    expect(h.dispatcher.calls.at(-1)?.items[0]?.task).toContain('你上一轮的结论')
  })

  it('stops accepting discussion past the round budget', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    for (let round = 0; round < 2; round += 1) {
      const asking = h.service.ask({ sessionId: created.sessionId, question: `第 ${round + 1} 轮` })
      await h.service.whenIdle(created.sessionId)
      await asking
    }

    expect(() => h.service.ask({ sessionId: created.sessionId, question: '还想问' })).toThrow('讨论已用完 2 轮')
  })

  it('marks the flow cancelled and keeps what already happened', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const cancelled = h.service.cancel(created.sessionId)
    expect(cancelled.stage).toBe('cancelled')
    expect(cancelled.proposals).toHaveLength(2)
    expect(() => h.service.draftPlan(created.sessionId)).toThrow('当前阶段')
  })

  it('fails the whole flow when a batch cannot be dispatched', async () => {
    const h = harness()
    h.dispatcher.failNext = '还没有可用的模型渠道'
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('还没有可用的模型渠道')
  })

  it('rejects disabled or unknown experts before creating anything', () => {
    const h = harness()
    expect(() =>
      h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: ['missing'] }),
    ).toThrow('专家不存在')

    expect(() =>
      h.service.create({ projectId: h.projectId, requirement: '   ', expertIds: h.expertIds }),
    ).toThrow('需求不能为空')
  })

  it('caps the expert count at the dispatch limit', () => {
    const h = harness()
    const many = h.experts.list().map((expert) => expert.id)
    expect(() =>
      h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: many }),
    ).toThrow('一次最多选择 4 位专家')
  })
})

/** 走完一次分析并确认计划，返回可执行的会话。 */
async function approvedSession(
  h: Harness,
  tasks: Array<Record<string, unknown>>,
): Promise<string> {
  h.dispatcher.planFactory = () =>
    JSON.stringify({
      goal: '支持筛选',
      tasks,
      verification: ['bun run typecheck', 'bun run test'],
    })
  const created = h.service.create({
    projectId: h.projectId,
    requirement: '需求',
    expertIds: h.expertIds,
  })
  await h.service.whenIdle(created.sessionId)
  const planning = h.service.draftPlan(created.sessionId)
  await h.service.whenIdle(created.sessionId)
  await planning
  h.service.approve(created.sessionId, 1)
  return created.sessionId
}

/** 等待后台那串波次跑完。 */
async function settleExecution(h: Harness, sessionId: string): Promise<void> {
  // 波次之间是异步的，whenIdle 会等到当前链结束；多等一轮覆盖尾部的 finalize。
  await h.service.whenIdle(sessionId)
  await h.service.whenIdle(sessionId)
}

describe('AnalysisService execution', () => {
  it('refuses to dispatch before the plan is approved', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    expect(() => h.service.startExecution(created.sessionId)).toThrow('当前阶段')
  })

  it('runs ready tasks and reports success with verification left unexecuted', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '加面板', objective: '用户能筛', acceptanceCriteria: ['能筛出结果'] },
    ])

    h.service.startExecution(sessionId)
    // 派发是后台跑的：状态先进入 executing。
    expect(h.service.getState(sessionId).stage).toBe('executing')

    await settleExecution(h, sessionId)
    const state = h.service.getState(sessionId)

    expect(state.stage).toBe('completed')
    expect(state.plan?.plan.tasks[0]).toMatchObject({ status: 'succeeded' })
    expect(state.plan?.plan.tasks[0]?.childSessionId).toBe('child-0')
    expect(state.plan?.plan.tasks[0]?.promptSnapshot).toContain('用户能筛')
    // 没跑的验证不能被写成通过。
    expect(state.report).toContain('未执行')
    expect(state.report).toContain('执行结果：成功 1')
  })

  it('sends the task objective, acceptance and write scope to the child', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      {
        title: '改代码',
        objective: '实现筛选',
        acceptanceCriteria: ['筛选生效'],
        writeScope: 'project',
        expectedOutputs: ['两个组件'],
      },
    ])
    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const call = h.dispatcher.calls.at(-1)!
    expect(call.items[0]?.task).toContain('实现筛选')
    expect(call.items[0]?.task).toContain('筛选生效')
    expect(call.items[0]?.task).toContain('可以修改项目文件')
    expect(call.items[0]?.task).toContain('不要声称跑过任何没真正执行的测试')
    // 写任务拿到的是项目写档位。
    const policies = call.policy as ChildRunPolicy[]
    expect(policies[0]?.writeScope).toBe('project-write')
  })

  it('waits for dependencies instead of starting a dependent task in the same wave', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '第一步', objective: 'A' },
      { title: '第二步', objective: 'B', dependencies: ['t1'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    // 两个串行波次：第一次只派 t1，第二次才派 t2。
    const waves = h.dispatcher.calls.filter((call) =>
      call.items.every((item) => item.title?.startsWith('实施：')),
    )
    expect(waves).toHaveLength(2)
    expect(waves[0]?.items).toHaveLength(1)
    expect(waves[1]?.items).toHaveLength(1)

    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('completed')
    expect(state.plan?.plan.tasks.map((task) => task.status)).toEqual(['succeeded', 'succeeded'])
  })

  it('never runs two write tasks in the same wave', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '写 A', objective: 'A', writeScope: 'project' },
      { title: '写 B', objective: 'B', writeScope: 'project' },
      { title: '读 C', objective: 'C' },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const waves = h.dispatcher.calls.filter((call) =>
      call.items.every((item) => item.title?.startsWith('实施：')),
    )
    for (const wave of waves) {
      const writings = wave.items.filter((item) => item.title?.includes('写 '))
      expect(writings.length).toBeLessThanOrEqual(1)
    }
    // 两个写任务必须分到不同波次。
    expect(waves.length).toBeGreaterThanOrEqual(2)
  })

  it('marks dependents blocked when a task fails, and keeps the report honest', async () => {
    const h = harness()
    h.dispatcher.failTitles.add('第一步')
    const sessionId = await approvedSession(h, [
      { title: '第一步', objective: 'A' },
      { title: '第二步', objective: 'B', dependencies: ['t1'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const state = h.service.getState(sessionId)
    expect(state.plan?.plan.tasks[0]).toMatchObject({ status: 'failed' })
    expect(state.plan?.plan.tasks[0]?.reason).toContain('类型检查不通过')
    // 依赖失败的任务不会被执行；它停在阻塞而不是永远 pending。
    expect(state.plan?.plan.tasks[1]).toMatchObject({ status: 'blocked' })
    expect(state.stage).toBe('failed')
    expect(state.report).toContain('阻塞 1')
  })

  it('marks queued and running tasks cancelled when the user cancels', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: '跑很久', objective: 'A' }])

    h.service.startExecution(sessionId)
    const cancelled = h.service.cancel(sessionId)
    await settleExecution(h, sessionId)

    expect(cancelled.stage).toBe('cancelled')
    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('cancelled')
    expect(state.plan?.plan.tasks[0]?.status).toBe('cancelled')
  })

  it('reconciles interrupted tasks on restart instead of re-dispatching them', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: '写 A', objective: 'A', writeScope: 'project' }])

    // 模拟「应用在执行中退出」：状态停在 executing + running。
    h.service.startExecution(sessionId)
    const before = h.service.getState(sessionId)
    const interrupted = {
      ...before,
      stage: 'executing' as const,
      plan: {
        ...before.plan!,
        plan: {
          ...before.plan!.plan,
          tasks: before.plan!.plan.tasks.map((task) => ({ ...task, status: 'running' as const })),
        },
      },
    }
    // 直接写盘，模拟上次进程留下的状态。
    ;(h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }).deps.analysis.save(
      interrupted,
    )

    h.service.reconcileAll()

    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('failed')
    expect(state.plan?.plan.tasks[0]?.status).toBe('blocked')
    expect(state.plan?.plan.tasks[0]?.reason).toContain('应用重启')
    expect(state.error).toContain('执行中断')
  })

  it('retries failed tasks explicitly and can finish successfully', async () => {
    const h = harness()
    h.dispatcher.failTitles.add('第一步')
    const sessionId = await approvedSession(h, [{ title: '第一步', objective: 'A' }])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)
    expect(h.service.getState(sessionId).stage).toBe('failed')

    h.dispatcher.failTitles.clear()
    h.service.retryTasks(sessionId)
    await settleExecution(h, sessionId)

    const state = h.service.getState(sessionId)
    expect(state.plan?.plan.tasks[0]?.status).toBe('succeeded')
    expect(state.stage).toBe('completed')
    expect(state.report).toContain('成功 1')
  })

  it('blocks scheduling instead of pretending success when dependencies cannot resolve', async () => {
    const h = harness()
    // 依赖成环：两个任务互相等。parsePlan 只删悬空与自引用，环会留住。
    const sessionId = await approvedSession(h, [
      { title: 'A', objective: 'A', dependencies: ['t2'] },
      { title: 'B', objective: 'B', dependencies: ['t1'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('无法推进')
  })
})
