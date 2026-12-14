import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_ANALYSIS_BUDGET, MAX_ANALYSIS_ROUNDS } from '@nioma/protocol'
import type { AnalysisBudget } from '@nioma/protocol'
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
  timeoutMs?: number
}

interface FakeDispatcher extends AnalysisDispatcher {
  calls: DispatchCall[]
  cancelled: string[]
  /** 设置后这批任务直接抛错。 */
  failNext?: string
  /** 协调者返回的计划 JSON；默认一份单任务计划。 */
  planFactory: () => string
  /** 「列出待确认问题」任务的返回值；默认两条问题。 */
  questionsFactory: () => string
  /** 标题里包含这些字样的执行任务返回失败。 */
  failTitles: Set<string>
  /** 评估任务的返回值；默认一份合法提案。测试要注入证据时覆盖它。 */
  proposalFactory?: (title: string) => string
  /** 独立验收任务的返回值；默认把清单里的命令都报成退出码 0。 */
  verificationFactory?: (task: string) => string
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

function questionsJson(): string {
  return [
    '```json',
    JSON.stringify({ questions: ['筛选状态要保留到刷新后吗？', '空结果时显示什么？'] }),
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

/** 默认验收回报：把提示词里清单的命令逐条报成真实执行且退出码 0。 */
function verificationJson(task: string): string {
  const commands = [...task.matchAll(/^\d+\.\s+(.+)$/gm)].map((match) =>
    (match[1] ?? '').replace(/（来自 .*）$/, '').trim(),
  )
  return JSON.stringify({
    checks: commands.map((command) => ({ command, executed: true, exitCode: 0, summary: '通过' })),
  })
}

function fakeDispatcher(): FakeDispatcher {
  const dispatcher: FakeDispatcher = {
    calls: [],
    cancelled: [],
    planFactory: planJson,
    questionsFactory: questionsJson,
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
        ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      })
      const outcomes = input.items.map((item, index): DelegationOutcome => {
        const isProposal = item.title?.startsWith('评估：') === true
        const isExecution = item.title?.startsWith('实施：') === true
        const isQuestions = item.title === '列出待确认问题'
        const isVerification = item.title?.startsWith('独立验收：') === true
        const shouldFail =
          (isExecution || isVerification) &&
          [...dispatcher.failTitles].some((marker) => (item.title ?? '').includes(marker))
        return {
          childSessionId: `child-${index}`,
          title: item.title ?? '子任务',
          status: shouldFail ? 'failed' : 'done',
          output: isProposal
            ? (dispatcher.proposalFactory ?? proposalJson)(item.title ?? '')
            : isQuestions
              ? dispatcher.questionsFactory()
              : isVerification
                ? (dispatcher.verificationFactory ?? verificationJson)(item.task ?? '')
                : shouldFail
                ? ''
                : dispatcher.planFactory(),
          ...(shouldFail ? { diagnostic: '命令执行失败：类型检查不通过' } : {}),
          durationMs: 1,
        }
      })
      // 与服务层一致：每个子会话落定就回调一次，供逐位落库。
      outcomes.forEach((outcome, index) => input.onSettled?.(index, outcome))
      return outcomes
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

function harness(budget?: () => AnalysisBudget): Harness {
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
    ...(budget ? { budget } : {}),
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

  // 审批粒度：用户可以取消勾选部分任务，它们不参与派发。
  it('skips unchecked tasks on approval and records them', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: '支持筛选',
        tasks: [
          { title: 'A', objective: 'A' },
          { title: 'B', objective: 'B' },
          { title: 'C', objective: 'C' },
        ],
      })
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    const approved = h.service.approve(created.sessionId, 1, ['t2', 't3'])
    expect(approved.stage).toBe('approved')
    expect(approved.approval?.skippedTaskIds).toEqual(['t2', 't3'])
    expect(approved.approval?.summary).toContain('跳过 2 项')
    expect(approved.plan?.plan.tasks.map((task) => task.status)).toEqual([
      'pending',
      'cancelled',
      'cancelled',
    ])
    // 版本历史里的同一版也要同步，否则对比与导出看到的还是旧的。
    expect(
      approved.versions.find((version) => version.version === 1)?.plan.tasks[1]?.status,
    ).toBe('cancelled')
  })

  it('refuses to approve when every pending task is skipped', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: '支持筛选',
        tasks: [
          { title: 'A', objective: 'A' },
          { title: 'B', objective: 'B' },
        ],
      })
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    expect(() => h.service.approve(created.sessionId, 1, ['t1', 't2'])).toThrow(
      '至少要保留一项',
    )
    // 被拒绝的审批不能留下痕迹。
    expect(h.service.getState(created.sessionId).stage).toBe('awaiting_approval')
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

  // 生成计划同步落 planning：否则排队期间还能追问，会生成一版基于旧信息的计划。
  it('marks planning synchronously so a follow-up cannot race the draft', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    const drafting = h.service.draftPlan(created.sessionId)
    expect(h.service.getState(created.sessionId).stage).toBe('planning')
    expect(() => h.service.ask({ sessionId: created.sessionId, question: '补充' })).toThrow(
      '当前阶段',
    )

    await h.service.whenIdle(created.sessionId)
    await drafting
  })

  // 定向专家全不在阵容：报错，而不是静默改成问全员。
  it('refuses when every targeted expert is no longer in the roster', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    expect(() =>
      h.service.ask({
        sessionId: created.sessionId,
        question: '追问',
        expertIds: ['no-such-expert'],
      }),
    ).toThrow('已不在本次分析阵容')
  })

  // 续期失败要回到进入前的阶段：硬编码 completed 会让失败看起来像「已完成」。
  it('restores the failed stage when a continuation cannot be produced', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])
    const base = h.service.getState(sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({ ...base, stage: 'failed', error: '执行失败' })

    h.dispatcher.failNext = '渠道不可用'
    const continuing = h.service.continuePlan(sessionId)
    await h.service.whenIdle(sessionId)
    await continuing

    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('渠道不可用')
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

  it('editing a task produces a new version and invalidates the approval', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '改代码', objective: '实现筛选', writeScope: 'project' },
    ])
    expect(h.service.getState(sessionId).stage).toBe('approved')

    const edited = h.service.editTask({
      sessionId,
      taskId: 't1',
      patch: { title: '加筛选面板', acceptanceCriteria: ['能按状态筛选'] },
    })

    // 编辑是对「已确认内容」的实质修改：必须退回待确认，并清掉旧审批。
    expect(edited.stage).toBe('awaiting_approval')
    expect(edited.approval).toBeUndefined()
    expect(edited.plan?.version).toBe(2)
    expect(edited.plan?.note).toContain('手动编辑 t1')
    expect(edited.plan?.plan.tasks[0]).toMatchObject({
      title: '加筛选面板',
      acceptanceCriteria: ['能按状态筛选'],
      status: 'pending',
    })
    expect(edited.versions.map((version) => version.version)).toEqual([1, 2])
  })

  it('drops dependencies that point at itself or unknown tasks when editing', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: '目标',
        tasks: [
          { title: 'A', objective: 'A' },
          { title: 'B', objective: 'B' },
        ],
        verification: [],
      })
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    const edited = h.service.editTask({
      sessionId: created.sessionId,
      taskId: 't1',
      patch: { dependencies: ['t1', 't9', 't2'] },
    })

    // 自依赖与不存在的编号会让调度器永远等下去，编辑入口必须负责净掉。
    expect(edited.plan?.plan.tasks[0]?.dependencies).toEqual(['t2'])
  })

  it('refuses to edit a task once execution started', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '改代码', objective: '实现筛选', writeScope: 'project' },
    ])
    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    expect(() => h.service.editTask({ sessionId, taskId: 't1', patch: { title: 'x' } })).toThrow()
  })

  it('stops accepting discussion past the round budget', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    // 跟着常量走：轮次上限会调整，断言不该把旧数字写死。
    for (let round = 0; round < MAX_ANALYSIS_ROUNDS; round += 1) {
      const asking = h.service.ask({ sessionId: created.sessionId, question: `第 ${round + 1} 轮` })
      await h.service.whenIdle(created.sessionId)
      await asking
    }

    expect(() => h.service.ask({ sessionId: created.sessionId, question: '还想问' })).toThrow(
      `讨论已用完 ${MAX_ANALYSIS_ROUNDS} 轮`,
    )
  })

  it('marks experts who were not asked as carrying an earlier round', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const [asked, other] = h.expertIds
    const asking = h.service.ask({
      sessionId: created.sessionId,
      question: '只补充前端这一点',
      expertIds: [asked!],
    })
    await h.service.whenIdle(created.sessionId)
    await asking

    const state = h.service.getState(created.sessionId)
    // 只问了一位：他的结论进入新一轮，另一位保留第一轮，界面据此标「沿用」。
    expect(state.rounds).toBe(1)
    expect(state.proposals.find((item) => item.expertId === asked)?.round).toBe(1)
    expect(state.proposals.find((item) => item.expertId === other)?.round).toBe(0)
    // 只派发了一位专家的子会话，而不是全员重评。
    expect(h.dispatcher.calls.at(-1)?.items).toHaveLength(1)
  })

  it('hands carried proposals to the coordinator as reference, not as current conclusions', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const [asked, other] = h.expertIds
    const otherName = h.experts.get(other!)?.name ?? ''
    const asking = h.service.ask({
      sessionId: created.sessionId,
      question: '只补充前端这一点',
      expertIds: [asked!],
    })
    await h.service.whenIdle(created.sessionId)
    await asking

    const drafted = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafted

    const task = h.dispatcher.calls.at(-1)?.items[0]?.task ?? ''
    expect(task).toContain('【更早一轮、未回应最新问题的提案】')
    // 旧结论必须出现在「仅供参考」那一段，且明确不得据此定负责人与验收。
    const carriedStart = task.indexOf('【更早一轮、未回应最新问题的提案】')
    expect(task.slice(carriedStart)).toContain(otherName)
    expect(task).toContain('不得据此单独指定负责人')
  })

  it('drops a removed expert from the plan prompt and from usable proposals', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const [kept, removed] = h.expertIds
    const removedName = h.experts.get(removed!)?.name ?? ''
    h.service.setExperts(created.sessionId, [kept!])

    const drafted = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafted

    const task = h.dispatcher.calls.at(-1)?.items[0]?.task ?? ''
    // 移除的专家不在阵容里，他的旧意见连参考区都不该出现。
    expect(task).not.toContain(removedName)
  })

  // 渠道抖动让某位专家失败，不该只能编一个追问烧掉一轮讨论预算。
  it('retries a single failed expert without spending a discussion round', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    // 模拟第二位专家失败。
    const seeded = h.service.getState(created.sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({
      ...seeded,
      proposals: seeded.proposals.map((proposal, index) =>
        index === 1 ? { ...proposal, status: 'failed' as const, reason: '超时' } : proposal,
      ),
    })

    const callsBefore = h.dispatcher.calls.length
    const retrying = h.service.retryProposal(created.sessionId, h.expertIds[1]!)
    await h.service.whenIdle(created.sessionId)
    const after = await retrying

    // 只派发了一位专家，而不是全员重评。
    expect(h.dispatcher.calls.length).toBe(callsBefore + 1)
    expect(h.dispatcher.calls.at(-1)?.items).toHaveLength(1)
    // 不消耗讨论轮次。
    expect(after.rounds).toBe(0)
    // 提案恢复为可用。
    expect(after.proposals.find((proposal) => proposal.expertId === h.expertIds[1])?.status).toBe(
      'ok',
    )

    // 已有可用结论时拒绝重试，避免白烧一次调用。
    expect(() => h.service.retryProposal(created.sessionId, h.expertIds[1]!)).toThrow('无需重试')
  })

  // 逐位落库：专家回话就写入，不等最慢的一位。
  it('stores each proposal as soon as its expert reports', async () => {
    const h = harness()
    const original = h.dispatcher.delegateWith
    let releaseSecond: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseSecond = resolve
    })
    h.dispatcher.delegateWith = async (input) => {
      const isProposalBatch = input.items.every((item) => item.title?.startsWith('评估：'))
      if (!isProposalBatch) return original(input)
      const make = (index: number): DelegationOutcome => ({
        childSessionId: `child-${index}`,
        title: input.items[index]?.title ?? '',
        status: 'done',
        output: proposalJson(`提案${index}`),
        durationMs: 1,
      })
      // 第一位立即回调，第二位等 gate。
      input.onSettled?.(0, make(0))
      await gate
      input.onSettled?.(1, make(1))
      return [make(0), make(1)]
    }

    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await new Promise((resolve) => setTimeout(resolve, 0))

    // 第二位还没回话，但第一位已经在状态里。
    expect(h.service.getState(created.sessionId).proposals).toHaveLength(1)

    releaseSecond()
    await h.service.whenIdle(created.sessionId)
    expect(h.service.getState(created.sessionId).proposals).toHaveLength(2)
  })

  it('lists questions automatically once after the first evaluation', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const state = h.service.getState(created.sessionId)
    // 用户不用记得点按钮：评估一完成，关键未知就应该出现。
    expect(state.questions).toEqual(['筛选状态要保留到刷新后吗？', '空结果时显示什么？'])
    // 只在首轮自动跑一次；之后的动作不再触发。
    const questionCalls = h.dispatcher.calls.filter((call) =>
      call.items.some((item) => item.title === '列出待确认问题'),
    )
    expect(questionCalls).toHaveLength(1)
  })

  it('lists clarifying questions without changing the stage', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const asked = h.service.askQuestions(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    const state = await asked

    expect(state.stage).toBe('analyzing')
    expect(state.questions).toEqual(['筛选状态要保留到刷新后吗？', '空结果时显示什么？'])
    // 协调者那一批只有一条任务，不带专家角色。
    expect(h.dispatcher.calls.at(-1)?.items).toHaveLength(1)
    // 提问用的角色说明不能是「汇总计划」那一份：它会诱导模型输出计划 JSON，
    // 而问题解析器只认 questions 数组。
    const policy = h.dispatcher.calls.at(-1)?.policy
    const rolePrompt = Array.isArray(policy) ? policy[0]?.rolePrompt : policy?.rolePrompt
    expect(rolePrompt).toContain('只提问题')
    expect(rolePrompt).not.toContain('汇总成一份可审阅的实施计划')
  })

  it('keeps an empty question list as a real answer', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)
    h.dispatcher.questionsFactory = () => '```json\n{"questions": []}\n```'

    const asked = h.service.askQuestions(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    const state = await asked

    // 空数组表示「列过了，没有关键未知」，与 undefined（还没列过）不同。
    expect(state.questions).toEqual([])
  })

  it('fails the question request without pushing the analysis into failed', async () => {
    const h = harness()
    // 自动整理排在首次评估之后：让它一并失败，验证「失败不推进 failed、也不写半份结果」。
    h.dispatcher.questionsFactory = () => '我建议先确认一下需求。'
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    await expect(h.service.askQuestions(created.sessionId)).rejects.toThrow()
    expect(h.service.getState(created.sessionId).stage).toBe('analyzing')
    expect(h.service.getState(created.sessionId).questions).toBeUndefined()
  })

  it('drops a stale question list once the user adds new information', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const asked = h.service.askQuestions(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await asked

    const asking = h.service.ask({ sessionId: created.sessionId, question: '补充：保留筛选状态' })
    await h.service.whenIdle(created.sessionId)
    await asking

    expect(h.service.getState(created.sessionId).questions).toBeUndefined()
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

  it('revokes an approval back to awaiting without touching the plan', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])
    const planBefore = h.service.getState(sessionId).plan

    const revoked = h.service.revokeApproval(sessionId)
    expect(revoked.stage).toBe('awaiting_approval')
    expect(revoked.approval).toBeUndefined()
    expect(revoked.plan).toEqual(planBefore)
  })

  // 撤销确认要把「跳过」一并撤销：否则跳过项在确认弹窗里看不到，也永远无法重新纳入。
  it('restores approval-skipped tasks when the approval is revoked', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: 'g',
        tasks: [
          { title: 'A', objective: 'A' },
          { title: 'B', objective: 'B' },
        ],
      })
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    h.service.approve(created.sessionId, 1, ['t2'])
    expect(h.service.getState(created.sessionId).plan?.plan.tasks[1]?.status).toBe('cancelled')

    const revoked = h.service.revokeApproval(created.sessionId)
    expect(revoked.plan?.plan.tasks.map((task) => task.status)).toEqual(['pending', 'pending'])
    expect(revoked.approval).toBeUndefined()
  })

  // 取消后可以继续执行，但审批时主动跳过的任务不因一次重试而复活。
  it('resumes a cancelled analysis but keeps approval-skipped tasks skipped', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: 'g',
        tasks: [
          { title: 'A', objective: 'A' },
          { title: 'B', objective: 'B' },
        ],
      })
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    h.service.approve(created.sessionId, 1, ['t2']) // 审批时跳过 B
    h.service.cancel(created.sessionId) // 取消：A 从未开始就取消，B 保持跳过状态

    const beforeResume = h.service.getState(created.sessionId)
    expect(beforeResume.plan?.plan.tasks.map((task) => task.status)).toEqual([
      'cancelled',
      'cancelled',
    ])

    const resumed = h.service.retryTasks(created.sessionId)
    expect(resumed.stage).toBe('executing')
    await settleExecution(h, created.sessionId)

    const state = h.service.getState(created.sessionId)
    expect(state.plan?.plan.tasks[0]?.status).toBe('succeeded')
    // 跳过的任务仍是 cancelled，不被恢复成待执行。
    expect(state.plan?.plan.tasks[1]?.status).toBe('cancelled')
  })

  // 已经排在串行链上的生成计划，轮到执行时用户已经取消：不能再写回状态,
  // 否则「取消」会被一个后到的后台操作静默撤销。
  it('does not revive a cancelled analysis when a queued draft runs', async () => {
    const h = harness()
    const created = h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds })
    await h.service.whenIdle(created.sessionId)

    const drafting = h.service.draftPlan(created.sessionId)
    h.service.cancel(created.sessionId)
    await drafting

    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('cancelled')
    expect(state.plan).toBeUndefined()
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

    // 全部任务跑完先停在 verifying：跑完不等于验收通过。
    expect(state.stage).toBe('verifying')
    expect(state.plan?.plan.tasks[0]).toMatchObject({ status: 'succeeded' })
    expect(state.plan?.plan.tasks[0]?.childSessionId).toBe('child-0')
    expect(state.plan?.plan.tasks[0]?.promptSnapshot).toContain('用户能筛')
    // 没跑的验证不能被写成通过。
    expect(state.report).toContain('未执行')
    expect(state.report).toContain('执行结果：成功 1')

    // 用户确认验收后才算完成。
    expect(h.service.acceptVerification(sessionId).stage).toBe('completed')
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

  it('binds a shortened owner name to the expert role instead of dropping it', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      // 协调者常把「前端与交互专家」简称成「前端专家」。
      { title: '改代码', objective: '实现筛选', owner: '前端专家', writeScope: 'project' },
    ])
    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const policies = h.dispatcher.calls.at(-1)?.policy as ChildRunPolicy[]
    expect(policies[0]?.rolePrompt).toBe(h.experts.get('builtin-frontend')?.systemPrompt)
  })

  it('runs without a role prompt when the owner matches no expert', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '改代码', objective: '实现筛选', owner: '法务合规专家', writeScope: 'project' },
    ])
    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const policies = h.dispatcher.calls.at(-1)?.policy as ChildRunPolicy[]
    // 解析不出来就不挂角色：宁可没有角色提示，也不要把任务挂到错误的人身上。
    expect(policies[0]?.rolePrompt).toBeUndefined()
    // 任务本身仍然要跑完，不能因为对不上专家就卡住。
    expect(h.service.getState(sessionId).plan?.plan.tasks[0]?.status).toBe('succeeded')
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
    expect(state.stage).toBe('verifying')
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

  // 评估途中退出：子会话不会回来了，停在 analyzing 会让界面永远显示「正在评估」。
  it('fails an interrupted evaluation on restart instead of leaving it analyzing', () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    // 抹掉提案并停回 analyzing，模拟上次进程在专家回话前就挂了。
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({ ...created.state, stage: 'analyzing', proposals: [] })

    h.service.reconcileAll()

    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('专家评估时退出')
  })

  // 汇总途中退出：planning 不在任何操作的白名单里，不转 failed 就只能整单取消。
  it('fails an interrupted plan draft on restart', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({ ...h.service.getState(created.sessionId), stage: 'planning' })

    h.service.reconcileAll()

    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('汇总计划时退出')
  })

  // 专家都已回话、等用户点「生成计划」的 analyzing 是稳定态，重启不该判失败。
  it('leaves a stable analyzing state untouched on restart', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    h.service.reconcileAll()

    expect(h.service.getState(created.sessionId).stage).toBe('analyzing')
  })

  // 暂停：当前波次跑完后停下，不中断在飞子会话；等它结束才能继续。
  it('pauses at the wave boundary and resumes the remaining tasks', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: 'g',
        tasks: [
          { title: 'A', objective: 'A', writeScope: 'project' },
          { title: 'B', objective: 'B', dependencies: ['t1'] },
        ],
      })
    // 执行波次门控：手动放行，模拟一波正在跑。
    const original = h.dispatcher.delegateWith
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.dispatcher.delegateWith = async (input) => {
      const isExecution = input.items.some((item) => item.title?.startsWith('实施：'))
      if (!isExecution) return original(input)
      await gate
      return input.items.map((item, index) => ({
        childSessionId: `exec-${index}`,
        title: item.title ?? '',
        status: 'done' as const,
        output: '完成',
        durationMs: 1,
      }))
    }

    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)
    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting
    h.service.approve(created.sessionId, 1)
    h.service.startExecution(created.sessionId)
    // 等第一波真的进入执行子会话（任务标成 running）。
    for (let i = 0; i < 50 && !h.service.getState(created.sessionId).plan?.plan.tasks[0]?.status.includes('running'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    expect(h.service.pause(created.sessionId).stage).toBe('paused')
    // 在飞时不能继续，否则两个写任务会并发。
    expect(() => h.service.resume(created.sessionId)).toThrow('当前波次还在执行')

    release()
    await h.service.whenIdle(created.sessionId)

    const afterWave = h.service.getState(created.sessionId)
    // 结果落了回去，但调度循环没有开下一波。
    expect(afterWave.stage).toBe('paused')
    expect(afterWave.plan?.plan.tasks[0]?.status).toBe('succeeded')
    expect(afterWave.plan?.plan.tasks[1]?.status).toBe('pending')

    h.service.resume(created.sessionId)
    await settleExecution(h, created.sessionId)
    expect(h.service.getState(created.sessionId).stage).toBe('verifying')
  })

  // 暂停态重启：波次已死，running 不能继续当成在跑，但暂停态要保留可续。
  it('keeps a paused analysis paused on restart and blocks the interrupted wave', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: 'A', objective: 'A', writeScope: 'project' },
    ])
    const base = h.service.getState(sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({
      ...base,
      stage: 'paused',
      plan: {
        ...base.plan!,
        plan: {
          ...base.plan!.plan,
          tasks: base.plan!.plan.tasks.map((task) => ({ ...task, status: 'running' as const })),
        },
      },
    })

    h.service.reconcileAll()

    const state = h.service.getState(sessionId)
    expect(state.stage).toBe('paused')
    expect(state.plan?.plan.tasks[0]?.status).toBe('blocked')
    expect(state.plan?.plan.tasks[0]?.reason).toContain('应用重启')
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
    expect(state.stage).toBe('verifying')
    expect(state.report).toContain('成功 1')
    expect(h.service.acceptVerification(sessionId).stage).toBe('completed')
  })

  // 验收只认 verifying：其它阶段不能跳过执行直接「完成」。
  it('refuses to accept verification outside the verifying stage', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])
    expect(() => h.service.acceptVerification(sessionId)).toThrow('当前阶段')
  })

  // 验收发现问题：带着执行报告回到讨论，旧计划作废、重新评估。
  it('lets the user reopen the discussion from the verifying stage', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])
    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)
    expect(h.service.getState(sessionId).stage).toBe('verifying')

    const asking = h.service.ask({ sessionId, question: '验收发现按钮位置不对' })
    await h.service.whenIdle(sessionId)
    const state = await asking

    expect(state.stage).toBe('analyzing')
    expect(state.plan).toBeUndefined()
    expect(state.rounds).toBe(1)
  })

  // 成环的依赖永远等不到：在生成计划版本时就拒绝，而不是执行到最后才报「无法推进」。
  it('rejects a plan whose dependencies form a cycle at generation time', async () => {
    const h = harness()
    h.dispatcher.planFactory = () =>
      JSON.stringify({
        goal: '支持筛选',
        tasks: [
          { title: 'A', objective: 'A', dependencies: ['t2'] },
          { title: 'B', objective: 'B', dependencies: ['t1'] },
        ],
      })
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    const drafting = h.service.draftPlan(created.sessionId)
    await h.service.whenIdle(created.sessionId)
    await drafting

    const state = h.service.getState(created.sessionId)
    expect(state.stage).toBe('failed')
    expect(state.error).toContain('成环')
  })

  // 旧会话引用迁移前的内置 id：读的时候换成新 id，不让整场分析因为一条旧引用失效。
  it('maps legacy builtin expert ids when reading an old session', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    const base = h.service.getState(created.sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({
      ...base,
      expertIds: ['builtin-vue3', 'builtin-frontend'],
      expertsSnapshot: undefined,
      proposals: [],
    })

    const state = h.service.getState(created.sessionId)
    expect(state.expertIds).toEqual(['builtin-frontend'])
    // 缺快照的历史会话按新 id 回填一次，从此稳定。
    expect(state.expertsSnapshot?.map((item) => item.id)).toEqual(['builtin-frontend'])
  })

  // 专家被删除后，旧会话不再用它，但要记下「少了谁」，并存盘不报错。
  it('retires experts that no longer exist and still saves the roster', async () => {
    const h = harness()
    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    const base = h.service.getState(created.sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({
      ...base,
      expertIds: [...base.expertIds, 'ghost-expert'],
      proposals: [
        ...base.proposals,
        {
          expertId: 'ghost-expert',
          expertName: '幽灵专家',
          understanding: '',
          fitness: 'collaborative',
          scope: [],
          expectedOutput: '',
          assumptions: [],
          risks: [],
          dependencies: [],
          verification: [],
          raw: '',
          round: 0,
          status: 'failed',
        },
      ],
    })

    const state = h.service.getState(created.sessionId)
    expect(state.expertIds).not.toContain('ghost-expert')
    expect(state.retiredExperts).toEqual([
      { id: 'ghost-expert', name: '幽灵专家', reason: 'deleted' },
    ])
    // 失效 id 混进保存请求也不会再让整体失败。
    expect(() =>
      h.service.setExperts(created.sessionId, [...state.expertIds, 'ghost-expert']),
    ).not.toThrow()
  })

  // 快照优先：专家配置被改后，旧计划仍按当时的角色提示词执行。
  it('keeps using the snapshot role prompt after the expert config changes', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '改代码', objective: 'A', owner: '前端专家' },
    ])
    const base = h.service.getState(sessionId)
    ;(
      h.service as unknown as { deps: { analysis: { save: (state: unknown) => void } } }
    ).deps.analysis.save({
      ...base,
      expertsSnapshot: (base.expertsSnapshot ?? []).map((item) =>
        item.id === 'builtin-frontend' ? { ...item, systemPrompt: 'SNAPSHOT-ROLE' } : item,
      ),
    })

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const policies = h.dispatcher.calls.at(-1)?.policy as ChildRunPolicy[]
    expect(policies[0]?.rolePrompt).toBe('SNAPSHOT-ROLE')
  })
})

/**
 * 这一组钉的是「宿主保证」而不是「提示词期望」：证据要真的核过、批量编辑只
 * 产生一个版本、负责人按 id 绑定、验收退出码来自真实执行、预算由宿主强制。
 */
describe('AnalysisService host guarantees', () => {
  it('applies a batch of task edits as one new version and invalidates approval once', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: 'A', objective: 'A' },
      { title: 'B', objective: 'B' },
      { title: 'C', objective: 'C' },
    ])

    const edited = h.service.editTasks({
      sessionId,
      edits: [
        { taskId: 't1', patch: { title: 'A2' } },
        { taskId: 't3', patch: { objective: 'C2' } },
      ],
    })

    // 改两项只该有一个新版本：逐项保存会在历史里塞满没人看过的中间态。
    expect(edited.plan?.version).toBe(2)
    expect(edited.versions.map((version) => version.version)).toEqual([1, 2])
    expect(edited.stage).toBe('awaiting_approval')
    expect(edited.approval).toBeUndefined()
    expect(edited.plan?.note).toContain('批量编辑')
    expect(edited.plan?.plan.tasks.map((task) => task.title)).toEqual(['A2', 'B', 'C'])
    expect(edited.plan?.plan.tasks[2]?.objective).toBe('C2')
  })

  it('rejects the whole batch when one edit is invalid, leaving the plan untouched', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: 'A', objective: 'A' },
      { title: 'B', objective: 'B' },
    ])

    expect(() =>
      h.service.editTasks({
        sessionId,
        edits: [
          { taskId: 't1', patch: { title: 'A2' } },
          { taskId: 't9', patch: { title: 'X' } },
        ],
      }),
    ).toThrow('t9')

    // 半改状态比报错更糟：用户会以为第一项已经生效。
    const after = h.service.getState(sessionId)
    expect(after.plan?.version).toBe(1)
    expect(after.plan?.plan.tasks[0]?.title).toBe('A')
    expect(after.approval).toBeDefined()
    expect(after.stage).toBe('approved')
  })

  it('refuses an empty batch and duplicate task ids', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])

    expect(() => h.service.editTasks({ sessionId, edits: [] })).toThrow()
    expect(() =>
      h.service.editTasks({
        sessionId,
        edits: [
          { taskId: 't1', patch: { title: 'X' } },
          { taskId: 't1', patch: { title: 'Y' } },
        ],
      }),
    ).toThrow('多次')
  })

  it('binds the owner by expert id and backfills the display name from it', async () => {
    const h = harness()
    const target = h.expertIds[1]!
    const sessionId = await approvedSession(h, [
      {
        title: '改代码',
        objective: 'A',
        // 名字故意写错：id 才是绑定依据，名字只是展示。
        owner: '完全对不上的名字',
        ownerExpertId: target,
        writeScope: 'project',
      },
    ])

    const task = h.service.getState(sessionId).plan?.plan.tasks[0]
    expect(task?.ownerExpertId).toBe(target)
    expect(task?.ownerAgentId).toBe(h.experts.get(target)?.name)

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const policies = h.dispatcher.calls.at(-1)?.policy as ChildRunPolicy[]
    expect(policies[0]?.rolePrompt).toBe(h.experts.get(target)?.systemPrompt)
  })

  it('falls back to name matching when the plan cites an id outside the roster', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      { title: '改代码', objective: 'A', owner: '前端专家', ownerExpertId: 'e-not-in-roster' },
    ])

    const task = h.service.getState(sessionId).plan?.plan.tasks[0]
    expect(task?.ownerExpertId).toBeUndefined()
    expect(task?.ownerAgentId).toBe('前端专家')
  })

  it('refuses an edit that points the owner at an expert outside the roster', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: 'A', objective: 'A' }])

    expect(() =>
      h.service.editTask({ sessionId, taskId: 't1', patch: { ownerExpertId: 'nope' } }),
    ).toThrow('阵容')
  })

  it('clears the owner id when the edit empties it', async () => {
    const h = harness()
    const target = h.expertIds[0]!
    const sessionId = await approvedSession(h, [
      { title: 'A', objective: 'A', ownerExpertId: target },
    ])
    expect(h.service.getState(sessionId).plan?.plan.tasks[0]?.ownerExpertId).toBe(target)

    const edited = h.service.editTask({ sessionId, taskId: 't1', patch: { ownerExpertId: '' } })
    expect(edited.plan?.plan.tasks[0]?.ownerExpertId).toBeUndefined()
    expect(edited.plan?.plan.tasks[0]?.ownerAgentId).toBe('')
  })

  it('verifies proposal evidence against the project and flags what it cannot find', async () => {
    const h = harness()
    const root = h.store.getProject(h.projectId)!.root
    writeFileSync(join(root, 'real.ts'), 'export const a = 1\n')
    h.dispatcher.proposalFactory = () =>
      JSON.stringify({
        understanding: '加面板',
        fitness: 'suitable',
        evidence: [{ path: 'real.ts', note: '读过' }, 'missing.ts', '../outside.ts'],
      })

    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: h.expertIds,
    })
    await h.service.whenIdle(created.sessionId)

    const evidence = h.service.getState(created.sessionId).proposals[0]?.evidence
    expect(evidence?.[0]).toMatchObject({ path: 'real.ts', verified: true, note: '读过' })
    expect(evidence?.[1]).toMatchObject({ path: 'missing.ts', verified: false })
    expect(evidence?.[1]?.note).toContain('找不到')
    // 越界路径不能因为「存在」就被当成证据。
    expect(evidence?.[2]?.verified).toBe(false)
    expect(evidence?.[2]?.note).toContain('超出项目范围')
  })

  it('runs an independent verification child locked to the declared commands', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [
      {
        title: '加面板',
        objective: 'A',
        verificationCommands: ['bun run typecheck', 'bun run test'],
      },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)
    const state = h.service.getState(sessionId)

    expect(state.verification?.status).toBe('ok')
    expect(state.verification?.checks.map((check) => check.exitCode)).toEqual([0, 0])
    expect(state.verification?.checks.every((check) => check.passed)).toBe(true)
    // 验收不改变任务状态，也不替用户接受验收。
    expect(state.plan?.plan.tasks[0]?.status).toBe('succeeded')
    expect(state.stage).toBe('verifying')
    expect(state.report).toContain('退出码 0')

    const call = h.dispatcher.calls.at(-1)!
    expect(call.items[0]?.title).toContain('独立验收')
    const policy = call.policy as ChildRunPolicy
    expect(policy.writeScope).toBe('project-write')
    expect(policy.commandAllowlist).toEqual(['bun run typecheck', 'bun run test'])
    expect(policy.toolPolicy?.allow).toContain('bash')
    expect(policy.toolPolicy?.allow).not.toContain('write')
    expect(policy.toolPolicy?.allow).not.toContain('edit')
  })

  it('records a failing exit code honestly and marks unreported commands unexecuted', async () => {
    const h = harness()
    h.dispatcher.verificationFactory = () =>
      JSON.stringify({
        checks: [{ command: 'bun run test', executed: true, exitCode: 1, summary: '2 个用例失败' }],
      })
    const sessionId = await approvedSession(h, [
      { title: '加面板', objective: 'A', verificationCommands: ['bun run typecheck', 'bun run test'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)
    const state = h.service.getState(sessionId)

    expect(state.verification?.status).toBe('failed')
    const failed = state.verification?.checks.find((check) => check.command === 'bun run test')
    expect(failed).toMatchObject({ executed: true, exitCode: 1, passed: false })
    // 漏报不等于通过。
    const missing = state.verification?.checks.find((check) => check.command === 'bun run typecheck')
    expect(missing).toMatchObject({ executed: false, passed: false })
    expect(state.report).toContain('未执行')
  })

  it('skips verification when the plan declares no commands', async () => {
    const h = harness()
    const sessionId = await approvedSession(h, [{ title: '加面板', objective: 'A' }])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    expect(h.service.getState(sessionId).verification).toMatchObject({ status: 'skipped', checks: [] })
    expect(h.dispatcher.calls.some((call) => (call.items[0]?.title ?? '').includes('独立验收'))).toBe(false)
  })

  it('skips verification when the budget turns it off', async () => {
    const h = harness(() => ({ ...DEFAULT_ANALYSIS_BUDGET, runVerification: false }))
    const sessionId = await approvedSession(h, [
      { title: '加面板', objective: 'A', verificationCommands: ['bun run test'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const verification = h.service.getState(sessionId).verification
    expect(verification?.status).toBe('skipped')
    expect(verification?.note).toContain('停用')
  })

  it('keeps task results when the verification child itself fails', async () => {
    const h = harness()
    h.dispatcher.failTitles.add('独立验收')
    const sessionId = await approvedSession(h, [
      { title: '加面板', objective: 'A', verificationCommands: ['bun run test'] },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)
    const state = h.service.getState(sessionId)

    expect(state.verification?.status).toBe('failed')
    expect(state.verification?.checks[0]).toMatchObject({ executed: false, passed: false })
    // 验收失败是补充证据，不该把已经成功的实施改判失败。
    expect(state.plan?.plan.tasks[0]?.status).toBe('succeeded')
    expect(state.stage).toBe('verifying')
  })

  it('honours the host budget for wave concurrency and wave timeout', async () => {
    const h = harness(() => ({ ...DEFAULT_ANALYSIS_BUDGET, maxPerWave: 1, waveTimeoutMinutes: 7 }))
    const sessionId = await approvedSession(h, [
      { title: '读A', objective: 'A', writeScope: 'readonly' },
      { title: '读B', objective: 'B', writeScope: 'readonly' },
    ])

    h.service.startExecution(sessionId)
    await settleExecution(h, sessionId)

    const waves = h.dispatcher.calls.filter((call) => (call.items[0]?.title ?? '').startsWith('实施：'))
    expect(waves).toHaveLength(2)
    expect(waves.every((call) => call.items.length === 1)).toBe(true)
    expect(waves.every((call) => call.timeoutMs === 7 * 60_000)).toBe(true)
    expect(h.service.getState(sessionId).plan?.plan.tasks.every((task) => task.status === 'succeeded')).toBe(true)
  })

  it('caps experts and discussion rounds by the host budget', async () => {
    const h = harness(() => ({ ...DEFAULT_ANALYSIS_BUDGET, maxExperts: 1, maxRounds: 1 }))
    // 超配直接拒绝而不是静默截断：选了两个人却只跑一个，比报错更难发现。
    expect(() =>
      h.service.create({ projectId: h.projectId, requirement: '需求', expertIds: h.expertIds }),
    ).toThrow('最多选择 1 位专家')

    const created = h.service.create({
      projectId: h.projectId,
      requirement: '需求',
      expertIds: [h.expertIds[0]!],
    })
    expect(created.state.expertIds).toHaveLength(1)
    await h.service.whenIdle(created.sessionId)

    const asking = h.service.ask({ sessionId: created.sessionId, question: '第一轮' })
    await h.service.whenIdle(created.sessionId)
    await asking

    expect(() => h.service.ask({ sessionId: created.sessionId, question: '还想问' })).toThrow('1 轮')
  })
})
