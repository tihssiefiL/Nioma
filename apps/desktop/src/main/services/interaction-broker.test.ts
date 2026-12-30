import { describe, expect, it } from 'vitest'
import {
  AUTO_ALL_SIGNATURE,
  createHostRequest,
  type ApprovalAnswer,
  type AskUserAnswer,
  type ApprovalPayload,
  type AskUserPayload,
  type HostRequest,
  type PlanAnswer,
  type PlanPayload,
  type RuntimeEvent,
} from '@nioma/protocol'
import {
  InteractionBroker,
  PLAN_BYPASS_SIGNATURE,
  type SettledInteraction,
} from './interaction-broker'

function approvalPayload(overrides: Partial<ApprovalPayload> = {}): ApprovalPayload {
  return {
    sessionId: 'session-1',
    runId: 'run-1',
    toolName: 'bash',
    command: 'pkill -f vite',
    cwd: '/work/project',
    signature: '["/work/project","pkill -f vite"]',
    rule: { id: 'kill-by-name', title: '按名称杀进程', reason: '会误杀其他进程。' },
    preview: ['将终止 2 个进程'],
    timeoutMs: 5000,
    ...overrides,
  }
}

function askPayload(overrides: Partial<AskUserPayload> = {}): AskUserPayload {
  return {
    sessionId: 'session-1',
    runId: 'run-1',
    questions: [
      {
        id: 'q1',
        header: '框架',
        question: '用哪个框架？',
        options: [{ label: 'Vue' }, { label: 'React' }],
      },
    ],
    timeoutMs: 5000,
    ...overrides,
  }
}

function setup(
  overrides: {
    approvalTimeoutMs?: number
    askUserTimeoutMs?: number
    planTimeoutMs?: number
    decide?: (request: HostRequest) => { answer: unknown } | null
  } = {},
) {
  const events: RuntimeEvent[] = []
  const settled: SettledInteraction[] = []
  const broker = new InteractionBroker({
    emit: (event) => events.push(event),
    approvalTimeoutMs: 1000,
    askUserTimeoutMs: 1000,
    onSettled: (record) => settled.push(record),
    ...overrides,
  })
  return { broker, events, settled }
}

describe('approval flow', () => {
  it('emits a pending request and resolves with the user answer', async () => {
    const { broker, events } = setup()
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))

    const requested = events.find((event) => event.type === 'interaction.requested')
    expect(requested?.type).toBe('interaction.requested')
    if (requested?.type === 'interaction.requested') {
      expect(requested.interaction.kind).toBe('approval')
      if (requested.interaction.kind === 'approval') {
        expect(requested.interaction.approval.expiresAt).toBeTypeOf('number')
      }
    }
    expect(broker.listPending()).toHaveLength(1)
    expect(broker.hasPending()).toBe(true)

    expect(broker.respond('a1', { decision: 'once', feedback: '小心' })).toBe(true)
    const answer = (await pending) as ApprovalAnswer
    expect(answer).toEqual({ decision: 'once', source: 'user', feedback: '小心' })

    expect(broker.listPending()).toHaveLength(0)
    expect(events.some((event) => event.type === 'interaction.resolved')).toBe(true)
  })

  it('records external controller as the interaction source for approval, ask and plan', async () => {
    const { broker, settled } = setup()
    const approval = broker.handleHostRequest(createHostRequest('c1', 'approval', approvalPayload()))
    expect(broker.respond('c1', { decision: 'once' }, 'controller')).toBe(true)
    expect(await approval).toEqual({ decision: 'once', source: 'controller' })

    const ask = broker.handleHostRequest(createHostRequest('c2', 'askUser', askPayload()))
    expect(broker.respond('c2', { answers: [['React']] }, 'controller')).toBe(true)
    expect(await ask).toEqual({ answers: [['React']], source: 'controller' })

    const planPayload: PlanPayload = {
      sessionId: 'session-1',
      runId: 'run-1',
      goal: '目标',
      steps: ['一'],
      scope: [],
      verification: [],
      timeoutMs: 5000,
    }
    const plan = broker.handleHostRequest(createHostRequest('c3', 'planApproval', planPayload))
    expect(broker.respond('c3', { decision: 'approve' }, 'controller')).toBe(true)
    expect(await plan).toMatchObject({ decision: 'approve', source: 'controller' })
    expect(settled.map((record) => record.source)).toEqual(['controller', 'controller', 'controller'])
  })

  it('remembers "this session" grants for the exact same signature', async () => {
    const { broker, events } = setup()
    const first = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await first

    const before = events.length
    const second = (await broker.handleHostRequest(
      createHostRequest('a2', 'approval', approvalPayload()),
    )) as ApprovalAnswer

    expect(second).toEqual({ decision: 'once', source: 'session-allowlist' })
    // No new dialog is emitted for the cached grant.
    expect(events.length).toBe(before)

    // A different command (different signature) still asks.
    const other = broker.handleHostRequest(
      createHostRequest('a3', 'approval', approvalPayload({ signature: 'other' })),
    )
    expect(events.length).toBe(before + 1)
    broker.respond('a3', { decision: 'deny' })
    expect((await other) as ApprovalAnswer).toMatchObject({ decision: 'deny' })
  })

  it('denies on timeout', async () => {
    const { broker } = setup({ approvalTimeoutMs: 20 })
    const answer = (await broker.handleHostRequest(
      createHostRequest('a1', 'approval', approvalPayload({ timeoutMs: 20 })),
    )) as ApprovalAnswer
    expect(answer).toEqual({ decision: 'deny', source: 'timeout' })
    expect(broker.hasPending()).toBe(false)
  })

  it('denies pending approvals when a run is cancelled', async () => {
    const { broker } = setup()
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.cancelRun('run-1')
    expect(await pending).toEqual({ decision: 'deny', source: 'cancelled' })
  })

  it('rejects malformed answers without losing the pending request', () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    expect(broker.respond('a1', { decision: 'always' })).toBe(false)
    expect(broker.listPending()).toHaveLength(1)
    broker.cancelAll()
  })

  it('drops session grants when the session is deleted', async () => {
    const { broker } = setup()
    const first = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await first

    broker.clearSession('session-1')

    const again = broker.handleHostRequest(createHostRequest('a2', 'approval', approvalPayload()))
    expect(broker.hasPending()).toBe(true)
    broker.cancelAll()
    expect(await again).toEqual({ decision: 'deny', source: 'cancelled' })
  })
})

describe('ask_user flow', () => {
  it('returns structured answers', async () => {
    const { broker, events } = setup()
    const pending = broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))

    const requested = events.find((event) => event.type === 'interaction.requested')
    expect(requested && requested.type === 'interaction.requested' && requested.interaction.kind).toBe(
      'ask_user',
    )

    expect(broker.respond('q1', { answers: [['Vue', '自定义']] })).toBe(true)
    expect(await pending).toEqual({ answers: [['Vue', '自定义']], source: 'user' })
  })

  it('returns empty answers on timeout or cancellation', async () => {
    const { broker } = setup({ askUserTimeoutMs: 20 })
    const timedOut = (await broker.handleHostRequest(
      createHostRequest('q1', 'askUser', askPayload({ timeoutMs: 20 })),
    )) as AskUserAnswer
    expect(timedOut).toEqual({ answers: [], source: 'timeout' })

    const pending = broker.handleHostRequest(createHostRequest('q2', 'askUser', askPayload()))
    broker.cancelRun('run-1')
    expect(await pending).toEqual({ answers: [], source: 'cancelled' })
  })

  it('rejects malformed answer payloads', () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))
    expect(broker.respond('q1', { answers: 'Vue' })).toBe(false)
    expect(broker.respond('q1', { answers: [['Vue', 42]] })).toBe(false)
    broker.cancelAll()
  })
})

describe('pending list', () => {
  it('lists both kinds and returns false for unknown ids', async () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    void broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))

    const pending = broker.listPending()
    expect(pending).toHaveLength(2)
    expect(pending.map((item) => item.kind)).toContain('approval')
    expect(pending.map((item) => item.kind)).toContain('ask_user')
    expect(broker.respond('nope', { decision: 'deny' })).toBe(false)

    broker.cancelAll()
    expect(broker.listPending()).toEqual([])
  })
})
describe('settled records', () => {
  it('records an approved command with its rule and wait time', async () => {
    let clock = 1_000
    const events: RuntimeEvent[] = []
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: (event) => events.push(event),
      now: () => clock,
      onSettled: (record) => settled.push(record),
    })

    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    clock = 4_500
    broker.respond('a1', { decision: 'session' })
    await pending

    expect(settled).toEqual([
      expect.objectContaining({
        sessionId: 'session-1',
        runId: 'run-1',
        kind: 'approval',
        verdict: 'approved',
        source: 'user',
        tool: 'bash',
        ruleId: 'kill-by-name',
        ruleTitle: '按名称杀进程',
        waitedMs: 3_500,
      }),
    ])
  })

  it('distinguishes a denial from a timeout by source', async () => {
    let clock = 10
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      approvalTimeoutMs: 20,
      now: () => clock,
      onSettled: (record) => settled.push(record),
    })

    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'deny' })
    await pending

    const timedOut = broker.handleHostRequest(createHostRequest('a2', 'approval', approvalPayload()))
    clock = 200
    await timedOut

    expect(settled.map((record) => [record.verdict, record.source])).toEqual([
      ['denied', 'user'],
      ['denied', 'timeout'],
    ])
  })

  it('records a session-allowlisted approval as such', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      onSettled: (record) => settled.push(record),
    })

    const first = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await first
    await broker.handleHostRequest(createHostRequest('a2', 'approval', approvalPayload()))

    expect(settled.map((record) => record.source)).toEqual(['user', 'session-allowlist'])
  })

  it('records an unanswered question so the gap stays visible', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      askUserTimeoutMs: 10,
      onSettled: (record) => settled.push(record),
    })

    await broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))

    expect(settled).toEqual([
      expect.objectContaining({ kind: 'ask_user', verdict: 'unanswered', source: 'timeout' }),
    ])
  })

  it('records an answered question as answered', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      onSettled: (record) => settled.push(record),
    })

    const pending = broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))
    broker.respond('q1', { answers: [['Vue']] })
    await pending

    expect(settled).toEqual([
      expect.objectContaining({ kind: 'ask_user', verdict: 'answered', source: 'user' }),
    ])
  })

  it('keeps what was asked and picked, not just the verdict', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      onSettled: (record) => settled.push(record),
    })

    const pending = broker.handleHostRequest(
      createHostRequest(
        'q1',
        'askUser',
        askPayload({
          questions: [
            {
              id: 'q1',
              header: '怎么继续',
              question: '执行和写文件都被拦住了，你希望怎么处理？',
              options: [{ label: '我去修授权，然后你再装' }],
            },
            {
              id: 'q2',
              header: '作用范围',
              question: '装成项目级还是全局？',
              options: [{ label: '全局（所有项目生效）' }],
            },
          ],
        }),
      ),
    )
    broker.respond('q1', {
      answers: [['我去修授权，然后你再装'], ['全局（所有项目生效）', '自定义说明']],
    })
    await pending

    expect(settled[0]?.answers).toEqual([
      {
        header: '怎么继续',
        question: '执行和写文件都被拦住了，你希望怎么处理？',
        picks: ['我去修授权，然后你再装'],
      },
      {
        header: '作用范围',
        question: '装成项目级还是全局？',
        picks: ['全局（所有项目生效）', '自定义说明'],
      },
    ])
  })

  it('records the questions even when nobody answered', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      askUserTimeoutMs: 10,
      onSettled: (record) => settled.push(record),
    })

    await broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))

    expect(settled[0]?.answers).toEqual([
      { header: '框架', question: '用哪个框架？', picks: [] },
    ])
  })

  it('records a cancellation as denied/cancelled', async () => {
    const settled: SettledInteraction[] = []
    const broker = new InteractionBroker({
      emit: () => undefined,
      onSettled: (record) => settled.push(record),
    })

    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.cancelRun('run-1')
    await pending

    expect(settled).toEqual([
      expect.objectContaining({ verdict: 'denied', source: 'cancelled' }),
    ])
  })

  it('keeps working when the persistence hook throws', async () => {
    const broker = new InteractionBroker({
      emit: () => undefined,
      onSettled: () => {
        throw new Error('disk full')
      },
    })

    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    expect(broker.respond('a1', { decision: 'once' })).toBe(true)
    await expect(pending).resolves.toMatchObject({ decision: 'once' })
  })
})

function planPayload(overrides: Partial<PlanPayload> = {}): PlanPayload {
  return {
    sessionId: 'session-1',
    runId: 'run-1',
    goal: '给设置页加一个开关',
    steps: ['读现有设置结构', '加开关并持久化'],
    scope: ['src/components/SettingsView.tsx'],
    verification: ['bun run test'],
    timeoutMs: 5000,
    ...overrides,
  }
}

describe('plan approval', () => {
  it('shows the plan and resolves an approval with a plan id', async () => {
    const { broker, events, settled } = setup()
    const pending = broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', planPayload()),
    )

    const requested = events.find((event) => event.type === 'interaction.requested')
    if (requested?.type === 'interaction.requested') {
      expect(requested.interaction.kind).toBe('plan')
    }
    expect(broker.isPlanBypassed('session-1')).toBe(false)

    expect(broker.respond('p1', { decision: 'approve' })).toBe(true)
    const answer = (await pending) as PlanAnswer

    expect(answer).toEqual({ decision: 'approve', source: 'user', planId: 'p1' })
    expect(settled.at(-1)).toMatchObject({
      kind: 'plan',
      verdict: 'approved',
      plan: { goal: '给设置页加一个开关', steps: ['读现有设置结构', '加开关并持久化'] },
    })
    // Approving one plan must not silently disable the gate for the session.
    expect(broker.isPlanBypassed('session-1')).toBe(false)
  })

  it('returns the user feedback on rejection and keeps the gate closed', async () => {
    const { broker, settled } = setup()
    const pending = broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', planPayload()),
    )

    expect(broker.respond('p1', { decision: 'reject', feedback: '别动配置文件' })).toBe(true)
    const answer = (await pending) as PlanAnswer

    expect(answer).toEqual({ decision: 'reject', source: 'user', feedback: '别动配置文件' })
    expect(answer.planId).toBeUndefined()
    expect(settled.at(-1)).toMatchObject({ kind: 'plan', verdict: 'denied' })
    expect(broker.isPlanBypassed('session-1')).toBe(false)
  })

  it('remembers "本会话不用再问" and forgets it when the session is deleted', async () => {
    const { broker, settled } = setup()
    const pending = broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', planPayload()),
    )

    broker.respond('p1', { decision: 'skip-session' })
    const answer = (await pending) as PlanAnswer

    expect(answer).toMatchObject({ decision: 'skip-session', source: 'session-allowlist' })
    expect(broker.isPlanBypassed('session-1')).toBe(true)
    expect(settled.at(-1)).toMatchObject({ kind: 'plan', verdict: 'approved' })

    broker.clearSession('session-1')
    expect(broker.isPlanBypassed('session-1')).toBe(false)
  })

  it('treats a timeout as "not approved" instead of consent', async () => {
    const { broker } = setup({ planTimeoutMs: 20 })
    const answer = (await broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', planPayload({ timeoutMs: 20 })),
    )) as PlanAnswer

    expect(answer).toEqual({ decision: 'reject', source: 'timeout' })
    expect(broker.isPlanBypassed('session-1')).toBe(false)
  })

  it('rejects a verdict that does not belong to a plan dialog', () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('p1', 'planApproval', planPayload()))

    expect(broker.respond('p1', { decision: 'once' })).toBe(false)
    expect(broker.listPending()).toHaveLength(1)
  })
})

describe('session grants', () => {
  it('lists a "本会话" approval with the facts a human needs', async () => {
    const { broker } = setup()
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await pending

    expect(broker.listGrants('session-1')).toEqual([
      {
        sessionId: 'session-1',
        signature: '["/work/project","pkill -f vite"]',
        kind: 'command',
        detail: 'pkill -f vite',
        cwd: '/work/project',
        ruleTitle: '按名称杀进程',
        grantedAt: expect.any(Number),
      },
    ])
  })

  it('records a write-scope grant as a path instead of a command', async () => {
    const { broker } = setup()
    const payload = approvalPayload({
      signature: 'write-scope:/Users/me/Downloads',
      rule: { id: 'sandbox-write-scope', title: '写入授权目录之外', reason: '该目录不在授权范围内。' },
    })
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', payload))
    broker.respond('a1', { decision: 'session' })
    await pending

    expect(broker.listGrants('session-1')[0]).toMatchObject({
      kind: 'write-scope',
      detail: '/Users/me/Downloads',
      ruleTitle: '写入授权目录之外',
    })
  })

  it('redacts credentials before a command reaches the grant list', async () => {
    const { broker } = setup()
    const payload = approvalPayload({
      command: 'curl -H "Authorization: Bearer abc123" https://example.com',
    })
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', payload))
    broker.respond('a1', { decision: 'session' })
    await pending

    const detail = broker.listGrants('session-1')[0]?.detail ?? ''
    expect(detail).toContain('Authorization: ***')
    expect(detail).not.toContain('abc123')
  })

  it('asks again after the grant is revoked', async () => {
    const { broker } = setup()
    const signature = '["/work/project","pkill -f vite"]'
    const first = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await first

    expect(broker.revokeGrant('session-1', signature)).toBe(true)
    expect(broker.listGrants('session-1')).toEqual([])

    const again = broker.handleHostRequest(createHostRequest('a2', 'approval', approvalPayload()))
    expect(broker.listPending()).toHaveLength(1)
    broker.respond('a2', { decision: 'deny' })
    expect(await again).toMatchObject({ decision: 'deny', source: 'user' })
  })

  it('lists the plan bypass as a grant and revokes it', async () => {
    const { broker } = setup()
    const pending = broker.handleHostRequest(createHostRequest('p1', 'planApproval', planPayload()))
    broker.respond('p1', { decision: 'skip-session' })
    await pending

    expect(broker.listGrants('session-1')).toEqual([
      expect.objectContaining({ signature: PLAN_BYPASS_SIGNATURE, kind: 'plan-bypass' }),
    ])

    expect(broker.revokeGrant('session-1', PLAN_BYPASS_SIGNATURE)).toBe(true)
    expect(broker.isPlanBypassed('session-1')).toBe(false)
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('reports nothing for an unknown signature and drops grants with the session', async () => {
    const { broker } = setup()
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    broker.respond('a1', { decision: 'session' })
    await pending

    expect(broker.revokeGrant('session-1', 'nope')).toBe(false)
    expect(broker.revokeGrant('other-session', '["/work/project","pkill -f vite"]')).toBe(false)
    expect(broker.listGrants('other-session')).toEqual([])

    broker.clearSession('session-1')
    expect(broker.listGrants('session-1')).toEqual([])
  })
})

describe('完全自动模式', () => {
  it('已派发的子会话跟随开关，单独撤销不会影响父会话', async () => {
    const { broker } = setup()
    broker.inheritAutoMode('session-1', 'parent')
    expect(broker.isAutoMode('session-1')).toBe(false)
    broker.setAutoMode('parent', true)
    expect(broker.listGrants('session-1')).toEqual([expect.objectContaining({ kind: 'auto-all' })])
    const answer = broker.handleHostRequest(createHostRequest('auto', 'approval', approvalPayload()))
    expect(broker.hasPending()).toBe(false)
    expect(await answer).toMatchObject({ source: 'auto' })
    broker.setAutoMode('parent', false)
    expect(broker.isAutoMode('session-1')).toBe(false)
    broker.setAutoMode('parent', true)
    expect(broker.revokeGrant('session-1', AUTO_ALL_SIGNATURE)).toBe(true)
    expect(broker.isAutoMode('session-1')).toBe(false)
    expect(broker.isAutoMode('parent')).toBe(true)
  })

  it('继承自动模式仍需本人确认一次性系统操作', async () => {
    const { broker } = setup()
    broker.setAutoMode('parent', true)
    broker.inheritAutoMode('session-1', 'parent')
    const pending = broker.handleHostRequest(createHostRequest('system', 'approval', {
      ...approvalPayload(), noAuto: true,
    }))
    expect(broker.hasPending()).toBe(true)
    broker.respond('system', { decision: 'deny' })
    await pending
  })

  it('自动批准命令审批，不建待处理项，但留下审计事实', async () => {
    const { broker, events, settled } = setup()
    expect(broker.setAutoMode('session-1', true)).toBe(true)
    expect(broker.isAutoMode('session-1')).toBe(true)

    const answer = (await broker.handleHostRequest(
      createHostRequest('a1', 'approval', approvalPayload()),
    )) as ApprovalAnswer

    expect(answer).toEqual({ decision: 'once', source: 'auto' })
    // 没有弹层：渲染层不会收到任何请求，用户也就没有可点的东西。
    expect(events.filter((event) => event.type === 'interaction.requested')).toHaveLength(0)
    expect(broker.hasPending()).toBe(false)
    // 审计仍然完整：这条命令确实被批准过，只是批准人不是用户。
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({
      kind: 'approval',
      verdict: 'approved',
      source: 'auto',
      tool: 'bash',
      waitedMs: 0,
    })
  })

  it('Agent 提问回答“用户跳过”，让工具按默认判断继续', async () => {
    const { broker, events, settled } = setup()
    broker.setAutoMode('session-1', true)

    const answer = (await broker.handleHostRequest(
      createHostRequest('q1', 'askUser', askPayload()),
    )) as AskUserAnswer

    expect(answer).toEqual({ answers: [], source: 'auto' })
    expect(events.filter((event) => event.type === 'interaction.requested')).toHaveLength(0)
    expect(settled[0]).toMatchObject({ kind: 'ask_user', verdict: 'unanswered', source: 'auto' })
  })

  it('执行方案直接通过，不进入方案门禁', async () => {
    const { broker, events, settled } = setup()
    broker.setAutoMode('session-1', true)

    const answer = (await broker.handleHostRequest(
      createHostRequest('p1', 'planApproval', planPayload()),
    )) as PlanAnswer

    expect(answer).toEqual({ decision: 'approve', planId: 'p1', source: 'auto' })
    expect(events.filter((event) => event.type === 'interaction.requested')).toHaveLength(0)
    expect(settled[0]).toMatchObject({ kind: 'plan', verdict: 'approved', source: 'auto' })
  })

  it('只影响本会话：另一个会话照旧弹审批', async () => {
    const { broker, events } = setup()
    broker.setAutoMode('session-1', true)

    void broker.handleHostRequest(
      createHostRequest('a2', 'approval', approvalPayload({ sessionId: 'session-2' })),
    )
    const requested = events.filter((event) => event.type === 'interaction.requested')
    expect(requested).toHaveLength(1)
    expect(broker.listPending()).toHaveLength(1)
  })

  it('作为一条可撤回的授权出现在清单里', async () => {
    const { broker } = setup()
    broker.setAutoMode('session-1', true)

    const grant = broker.listGrants('session-1').find((item) => item.kind === 'auto-all')
    expect(grant).toMatchObject({
      signature: AUTO_ALL_SIGNATURE,
      kind: 'auto-all',
      ruleTitle: '完全自动模式',
    })

    // 与其它授权同一条撤回路径：撤回后立刻恢复逐项询问。
    expect(broker.revokeGrant('session-1', AUTO_ALL_SIGNATURE)).toBe(true)
    expect(broker.isAutoMode('session-1')).toBe(false)
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('关掉开关不会替已经在等的弹层做决定', async () => {
    const { broker } = setup()
    const pending = broker.handleHostRequest(
      createHostRequest('a1', 'approval', approvalPayload()),
    )
    expect(broker.hasPending()).toBe(true)

    // 开关是在弹层出现之后才关掉的：那个请求仍然等用户自己回答。
    broker.setAutoMode('session-1', true)
    broker.setAutoMode('session-1', false)
    expect(broker.hasPending()).toBe(true)

    broker.respond('a1', { decision: 'deny' })
    expect(await pending).toEqual({ decision: 'deny', source: 'user' })
  })

  it('会话删除时一并清除', async () => {
    const { broker } = setup()
    broker.setAutoMode('session-1', true)
    broker.clearSession('session-1')
    expect(broker.isAutoMode('session-1')).toBe(false)
    expect(broker.listGrants('session-1')).toEqual([])
  })
})

describe('remote interaction responses', () => {
  const device = { id: 'dev-1', name: '我的手机' }

  it('settles a pending approval with remote source and device', async () => {
    const { broker, events, settled } = setup()
    const pending = broker.handleHostRequest(createHostRequest('r1', 'approval', approvalPayload()))
    expect(events.some((event) => event.type === 'interaction.requested')).toBe(true)
    expect(broker.respondRemoteInteraction('r1', { kind: 'approval', decision: 'approve' }, device)).toBe(true)
    const answer = (await pending) as ApprovalAnswer
    expect(answer).toMatchObject({
      decision: 'once',
      source: 'remote',
      remoteDevice: device,
    })
    expect(events.some((event) => event.type === 'interaction.resolved')).toBe(true)
    expect(settled[0]).toMatchObject({
      kind: 'approval',
      verdict: 'approved',
      source: 'remote',
      remoteDevice: device,
    })
    // 远程审批不会授予本会话授权
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('supports deny and ignores unknown, mismatched or repeated responses', async () => {
    const { broker, settled } = setup()
    const pending = broker.handleHostRequest(createHostRequest('r2', 'approval', approvalPayload()))
    expect(broker.respondRemoteInteraction('unknown', { kind: 'approval', decision: 'approve' }, device)).toBe(false)
    expect(broker.respondRemoteInteraction('r2', { kind: 'plan', decision: 'approve' }, device)).toBe(false)
    expect(broker.respondRemoteInteraction('r2', { kind: 'approval', decision: 'deny' }, device)).toBe(true)
    expect(await pending).toMatchObject({ decision: 'deny', source: 'remote' })
    expect(settled[0]).toMatchObject({ verdict: 'denied', source: 'remote' })
    expect(broker.respondRemoteInteraction('r2', { kind: 'approval', decision: 'approve' }, device)).toBe(false)
  })

  it('answers a pending ask_user question from a remote device', async () => {
    const { broker, settled } = setup()
    const pending = broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))
    expect(broker.respondRemoteInteraction('q1', { kind: 'approval', decision: 'approve' }, device)).toBe(false)
    expect(broker.respondRemoteInteraction('q1', { kind: 'ask_user', answers: [['React']] }, device)).toBe(true)
    const answer = (await pending) as AskUserAnswer
    expect(answer).toMatchObject({ answers: [['React']], source: 'remote', remoteDevice: device })
    expect(settled[0]).toMatchObject({
      kind: 'ask_user',
      verdict: 'answered',
      source: 'remote',
      remoteDevice: device,
      answers: [{ header: '框架', question: '用哪个框架？', picks: ['React'] }],
    })
    expect(broker.listGrants('session-1')).toEqual([])
  })

  it('approves or rejects a pending plan from a remote device', async () => {
    const { broker, settled } = setup()
    const pending = broker.handleHostRequest(createHostRequest('p1', 'planApproval', planPayload()))
    expect(
      broker.respondRemoteInteraction(
        'p1',
        { kind: 'plan', decision: 'reject', feedback: '别动配置文件' },
        device,
      ),
    ).toBe(true)
    const rejected = (await pending) as PlanAnswer
    expect(rejected).toMatchObject({
      decision: 'reject',
      source: 'remote',
      remoteDevice: device,
      feedback: '别动配置文件',
    })
    expect(rejected.planId).toBeUndefined()
    expect(broker.isPlanBypassed('session-1')).toBe(false)
    expect(settled[0]).toMatchObject({
      kind: 'plan',
      verdict: 'denied',
      source: 'remote',
      remoteDevice: device,
    })

    const approvedPending = broker.handleHostRequest(createHostRequest('p2', 'planApproval', planPayload()))
    expect(broker.respondRemoteInteraction('p2', { kind: 'plan', decision: 'approve' }, device)).toBe(true)
    const approved = (await approvedPending) as PlanAnswer
    expect(approved).toMatchObject({
      decision: 'approve',
      planId: 'p2',
      source: 'remote',
      remoteDevice: device,
    })
    expect(settled[1]).toMatchObject({
      kind: 'plan',
      verdict: 'approved',
      source: 'remote',
      remoteDevice: device,
    })
  })
})

describe('task-level auto decisions', () => {
  it('consults decide before opening the dialog for approval, askUser and plan', async () => {
    const calls: string[] = []
    const { broker, events, settled } = setup({
      decide: (request) => {
        calls.push(request.method)
        if (request.method === 'approval') return { answer: { decision: 'once', source: 'auto' } }
        if (request.method === 'askUser') return { answer: { answers: [], source: 'auto' } }
        if (request.method === 'planApproval') return { answer: { decision: 'approve', source: 'auto' } }
        return null
      },
    })

    expect(await broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))).toMatchObject({
      decision: 'once',
      source: 'auto',
    })
    expect(await broker.handleHostRequest(createHostRequest('q1', 'askUser', askPayload()))).toMatchObject({
      answers: [],
      source: 'auto',
    })
    expect(await broker.handleHostRequest(createHostRequest('p1', 'planApproval', planPayload()))).toMatchObject({
      decision: 'approve',
      planId: 'p1',
      source: 'auto',
    })

    expect(calls).toEqual(['approval', 'askUser', 'planApproval'])
    expect(broker.listPending()).toEqual([])
    expect(events.some((event) => event.type === 'interaction.requested')).toBe(false)
    expect(settled.map((item) => `${item.kind}:${item.source}:${item.verdict}`)).toEqual([
      'approval:auto:approved',
      'ask_user:auto:unanswered',
      'plan:auto:approved',
    ])
  })

  it('falls back to a pending dialog when decide returns null', async () => {
    const { broker, events } = setup({ decide: () => null })
    const pending = broker.handleHostRequest(createHostRequest('a1', 'approval', approvalPayload()))
    expect(broker.listPending()).toHaveLength(1)
    expect(events.some((event) => event.type === 'interaction.requested')).toBe(true)
    broker.respond('a1', { decision: 'deny' })
    await pending
  })
})

it('includes the plan id when full-auto answers the plan gate', async () => {
  const { broker, settled } = setup()
  broker.setAutoMode('session-1', true)
  const answer = (await broker.handleHostRequest(
    createHostRequest('p1', 'planApproval', planPayload()),
  )) as PlanAnswer
  expect(answer).toMatchObject({ decision: 'approve', planId: 'p1', source: 'auto' })
  expect(settled.at(-1)).toMatchObject({ kind: 'plan', verdict: 'approved', source: 'auto' })
})
