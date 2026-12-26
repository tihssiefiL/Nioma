import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHostRequest,
  type ApprovalAnswer,
  type ApprovalPayload,
  type AskUserAnswer,
  type AskUserPayload,
  type PlanAnswer,
  type PlanPayload,
  type RuntimeEvent,
} from '@nioma/protocol'
import { InteractionBroker, type SettledInteraction } from './interaction-broker'

const TIMEOUT = 10_000

function approvalPayload(sessionId: string, runId: string, overrides: Partial<ApprovalPayload> = {}): ApprovalPayload {
  return {
    sessionId,
    runId,
    toolName: 'bash',
    command: `pkill -f ${sessionId}`,
    cwd: `/work/${sessionId}`,
    signature: `["/work/${sessionId}","pkill -f ${sessionId}"]`,
    rule: { id: 'kill-by-name', title: '按名称杀进程', reason: '会误杀其他进程。' },
    preview: ['将终止 2 个进程'],
    timeoutMs: TIMEOUT,
    ...overrides,
  }
}

function planPayload(sessionId: string, runId: string, goal = `方案 ${sessionId}`): PlanPayload {
  return {
    sessionId,
    runId,
    goal,
    steps: ['读代码', '改代码'],
    scope: ['src/index.ts'],
    verification: ['bun test'],
    timeoutMs: TIMEOUT,
  }
}

function askPayload(sessionId: string, runId: string): AskUserPayload {
  return {
    sessionId,
    runId,
    questions: [
      {
        id: 'q1',
        header: '范围',
        question: '要处理哪些？',
        options: [{ label: '桌面端' }, { label: '远程端' }],
      },
    ],
    timeoutMs: TIMEOUT,
  }
}

function setup(overrides: { planTimeoutMs?: number; approvalTimeoutMs?: number; askUserTimeoutMs?: number } = {}) {
  const events: RuntimeEvent[] = []
  const settled: SettledInteraction[] = []
  const broker = new InteractionBroker({
    emit: (event) => events.push(event),
    approvalTimeoutMs: TIMEOUT,
    askUserTimeoutMs: TIMEOUT,
    planTimeoutMs: TIMEOUT,
    onSettled: (record) => settled.push(record),
    ...overrides,
  })
  return { broker, events, settled }
}

function requestedEvents(events: RuntimeEvent[]) {
  return events.filter((event) => event.type === 'interaction.requested')
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('多会话计划审批并发隔离', () => {
  it('A/B/C 同时提交：只有 A 计时，批准 A、拒绝 B、批准 C 结果各自正确', async () => {
    const { broker, events } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))

    expect(requestedEvents(events)).toHaveLength(3)
    const pending = broker.listPending()
    expect(pending.map((item) => item.interactionId)).toEqual(['plan-a', 'plan-b', 'plan-c'])
    expect(pending[0]?.kind === 'plan' && pending[0].plan.expiresAt).toBeTypeOf('number')
    for (const queued of pending.slice(1)) {
      if (queued.kind !== 'plan') throw new Error('expected plan')
      // 尚未展示：没有 expiresAt，剩余预算原封不动。
      expect(queued.plan.expiresAt).toBeUndefined()
      expect(queued.plan.remainingMs).toBe(TIMEOUT)
    }

    // 批准 A
    expect(broker.respond('plan-a', { decision: 'approve' })).toBe(true)
    await expect(a).resolves.toEqual({ decision: 'approve', source: 'user', planId: 'plan-a' })
    // A 结束后 B 才被推进为当前项并开始自己的完整计时。
    const afterA = broker.listPending()
    expect(afterA[0]?.interactionId).toBe('plan-b')
    expect(afterA[0]?.kind === 'plan' && afterA[0].plan.expiresAt).toBe(Date.now() + TIMEOUT)
    expect(afterA[1]?.kind === 'plan' && afterA[1].plan.expiresAt).toBeUndefined()

    // 拒绝 B，带反馈
    expect(broker.respond('plan-b', { decision: 'reject', feedback: 'B 的计划先不动' })).toBe(true)
    await expect(b).resolves.toEqual({
      decision: 'reject',
      source: 'user',
      feedback: 'B 的计划先不动',
    })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-c'])

    // 批准 C
    expect(broker.respond('plan-c', { decision: 'approve' })).toBe(true)
    await expect(c).resolves.toEqual({ decision: 'approve', source: 'user', planId: 'plan-c' })

    expect(broker.hasPending()).toBe(false)
    expect(broker.listPending()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('拒绝 A 后 B、C 仍然等待审批，且各自使用独立预算', async () => {
    const { broker } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))

    broker.respond('plan-a', { decision: 'reject' })
    await expect(a).resolves.toMatchObject({ decision: 'reject', source: 'user' })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])

    // B 处于激活状态，仍在等待；C 排队不消耗时间。
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1)
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])
    broker.respond('plan-b', { decision: 'approve' })
    await expect(b).resolves.toMatchObject({ decision: 'approve', planId: 'plan-b' })

    // C 此时才真正开始计时，从现在起有完整的 TIMEOUT。
    const cEntry = broker.listPending()[0]
    expect(cEntry?.kind === 'plan' && cEntry.plan.expiresAt).toBe(Date.now() + TIMEOUT)
    broker.respond('plan-c', { decision: 'reject' })
    await expect(c).resolves.toMatchObject({ decision: 'reject' })
  })

  it('A 超时不影响 B、C：各自按自己的时限默认拒绝', async () => {
    const { broker } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))

    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(a).resolves.toEqual({ decision: 'reject', source: 'timeout' })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])
    const bEntry = broker.listPending()[0]
    expect(bEntry?.kind === 'plan' && bEntry.plan.expiresAt).toBe(Date.now() + TIMEOUT)

    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(b).resolves.toEqual({ decision: 'reject', source: 'timeout' })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-c'])
    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(c).resolves.toEqual({ decision: 'reject', source: 'timeout' })
    expect(broker.hasPending()).toBe(false)
  })

  it('A 跳过本会话审批，只影响 A，B、C 仍然需要审批', async () => {
    const { broker } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))

    broker.respond('plan-a', { decision: 'skip-session' })
    await expect(a).resolves.toMatchObject({
      decision: 'skip-session',
      source: 'session-allowlist',
    })
    expect(broker.isPlanBypassed('session-A')).toBe(true)
    expect(broker.isPlanBypassed('session-B')).toBe(false)
    expect(broker.isPlanBypassed('session-C')).toBe(false)
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])

    broker.respond('plan-b', { decision: 'approve' })
    await expect(b).resolves.toMatchObject({ decision: 'approve', planId: 'plan-b' })
    broker.respond('plan-c', { decision: 'reject' })
    await expect(c).resolves.toMatchObject({ decision: 'reject' })
  })

  it('A 取消/停止/删除会话不影响 B、C', async () => {
    const { broker } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))

    // 取消 A 所在 run：只结算 A，B 被推进，C 继续排队。
    broker.cancelRun('run-A')
    await expect(a).resolves.toEqual({ decision: 'reject', source: 'cancelled' })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])

    // 删除 A 会话（clearSession）不影响 B、C。
    broker.clearSession('session-A')
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-b', 'plan-c'])

    // 取消 B 时 C 仍等待；停止全部才全部取消。
    broker.cancelRun('run-B')
    await expect(b).resolves.toEqual({ decision: 'reject', source: 'cancelled' })
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-c'])
    broker.cancelAll()
    await expect(c).resolves.toEqual({ decision: 'reject', source: 'cancelled' })
    expect(broker.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('排队中的请求未展示不消耗时间，切换与刷新都不会重置或串用剩余时间', async () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    void broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))

    // 推进 4 秒：只有 A 在消耗。
    await vi.advanceTimersByTimeAsync(4_000)
    const queuedB = broker.listPending().find((item) => item.interactionId === 'plan-b')
    expect(queuedB?.kind === 'plan' && queuedB.plan.remainingMs).toBe(TIMEOUT)
    expect(queuedB?.kind === 'plan' && queuedB.plan.expiresAt).toBeUndefined()

    // 切换到 B：A 冻结剩余 6 秒，B 从完整 10 秒开始。
    const toB = broker.activate('plan-b')
    expect(toB.activeId).toBe('plan-b')
    const timingA = toB.timings.find((item) => item.interactionId === 'plan-a')
    const timingB = toB.timings.find((item) => item.interactionId === 'plan-b')
    expect(timingA).toMatchObject({ active: false, remainingMs: 6_000 })
    expect(timingA?.expiresAt).toBeUndefined()
    expect(timingB).toMatchObject({ active: true, remainingMs: TIMEOUT })
    expect(timingB?.expiresAt).toBe(Date.now() + TIMEOUT)

    await vi.advanceTimersByTimeAsync(2_000)

    // 切回 A：恢复的是之前剩下的 6 秒，不是完整 10 秒。
    const backToA = broker.activate('plan-a')
    const resumedA = backToA.timings.find((item) => item.interactionId === 'plan-a')
    expect(resumedA).toMatchObject({ active: true, remainingMs: 6_000 })
    expect(resumedA?.expiresAt).toBe(Date.now() + 6_000)
    // B 冻结在 8 秒，不是 10 秒。
    const pausedB = backToA.timings.find((item) => item.interactionId === 'plan-b')
    expect(pausedB).toMatchObject({ active: false, remainingMs: 8_000 })

    // 反复切换不会重置已消耗的时间。
    broker.activate('plan-b')
    const againB = broker.activate('plan-b')
    expect(againB.timings.find((item) => item.interactionId === 'plan-b')?.remainingMs).toBe(8_000)
    const againA = broker.activate('plan-a')
    expect(againA.timings.find((item) => item.interactionId === 'plan-a')?.remainingMs).toBe(6_000)
  })

  it('渲染层刷新后恢复：listPending 把当前激活项排在最前且保留已消耗时间', async () => {
    const { broker } = setup()
    void broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    void broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    broker.activate('plan-b')
    await vi.advanceTimersByTimeAsync(3_000)

    // 模拟刷新：新渲染层调用 pending() 后重新声明展示同一条。
    const restored = broker.listPending()
    expect(restored[0]?.interactionId).toBe('plan-b')
    const activePayload = restored[0]?.kind === 'plan' ? restored[0].plan : undefined
    expect(activePayload?.expiresAt).toBe(Date.now() + (TIMEOUT - 3_000))

    const reactivated = broker.activate('plan-b')
    const timing = reactivated.timings.find((item) => item.interactionId === 'plan-b')
    // 重复声明同一条不会重置已消耗的 3 秒。
    expect(timing?.remainingMs).toBe(TIMEOUT - 3_000)
    // A 在切换时已消耗 0 秒并冻结。
    expect(
      reactivated.timings.find((item) => item.interactionId === 'plan-a')?.remainingMs,
    ).toBe(TIMEOUT)
  })

  it('同一请求重复响应 / 本地与远程同时处理只结算一次，旧请求响应不影响新请求', async () => {
    const { broker, settled } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))

    // 重复提交：只有第一次生效。
    expect(broker.respond('plan-a', { decision: 'approve' })).toBe(true)
    expect(broker.respond('plan-a', { decision: 'reject' })).toBe(false)
    await expect(a).resolves.toMatchObject({ decision: 'approve', planId: 'plan-a' })
    expect(settled).toHaveLength(1)

    // 本地与远程同时处理同一请求：
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const device = { id: 'dev-1', name: '我的手机' }
    const localAccepted = broker.respond('plan-b', { decision: 'reject' })
    const remoteAccepted = broker.respondRemoteInteraction(
      'plan-b',
      { kind: 'plan', decision: 'approve' },
      device,
    )
    expect([localAccepted, remoteAccepted].filter(Boolean)).toHaveLength(1)
    await expect(b).resolves.toMatchObject({ decision: 'reject' })
    expect(settled.filter((record) => record.interactionId === 'plan-b')).toHaveLength(1)

    // 已失效的旧请求响应：不影响当前等待的新请求。
    const c = broker.handleHostRequest(createHostRequest('plan-c', 'planApproval', planPayload('session-C', 'run-C')))
    expect(broker.respond('plan-a', { decision: 'reject' })).toBe(false)
    expect(broker.respondRemoteInteraction('plan-b', { kind: 'plan', decision: 'reject' }, device)).toBe(false)
    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-c'])
    expect(broker.respond('plan-c', { decision: 'approve' })).toBe(true)
    await expect(c).resolves.toMatchObject({ decision: 'approve', planId: 'plan-c' })
  })

  it('远程处理排队中的请求不会干扰当前激活项的计时', async () => {
    const { broker } = setup()
    const a = broker.handleHostRequest(createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')))
    const b = broker.handleHostRequest(createHostRequest('plan-b', 'planApproval', planPayload('session-B', 'run-B')))
    const device = { id: 'dev-1', name: '我的手机' }

    await vi.advanceTimersByTimeAsync(2_000)
    const before = broker.listPending()[0]
    const deadlineBefore = before?.kind === 'plan' ? before.plan.expiresAt : undefined

    expect(
      broker.respondRemoteInteraction('plan-b', { kind: 'plan', decision: 'approve' }, device),
    ).toBe(true)
    await expect(b).resolves.toMatchObject({ decision: 'approve', source: 'remote', planId: 'plan-b' })

    // A 仍是唯一激活项，截止时间不变，没有被远程处理 B 重置或取消。
    const remainingPending = broker.listPending()
    expect(remainingPending.map((item) => item.interactionId)).toEqual(['plan-a'])
    expect(
      remainingPending[0]?.kind === 'plan' ? remainingPending[0].plan.expiresAt : undefined,
    ).toBe(deadlineBefore)
    broker.respond('plan-a', { decision: 'approve' })
    await expect(a).resolves.toMatchObject({ decision: 'approve', planId: 'plan-a' })
  })

  it('plan、approval、askUser 混合排队时行为正确且保留各自安全语义', async () => {
    const { broker } = setup()
    const plan = broker.handleHostRequest(
      createHostRequest('plan-a', 'planApproval', planPayload('session-A', 'run-A')),
    )
    const approval = broker.handleHostRequest(
      createHostRequest('appr-b', 'approval', approvalPayload('session-B', 'run-B')),
    )
    const ask = broker.handleHostRequest(
      createHostRequest('ask-c', 'askUser', askPayload('session-C', 'run-C')),
    )

    expect(broker.listPending().map((item) => item.interactionId)).toEqual(['plan-a', 'appr-b', 'ask-c'])
    // 方案超时 = 不批准（reject），不是批准。
    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(plan).resolves.toEqual({ decision: 'reject', source: 'timeout' })
    expect(broker.isPlanBypassed('session-A')).toBe(false)

    // 审批超时 = deny；不授予本会话授权。
    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(approval).resolves.toEqual({ decision: 'deny', source: 'timeout' })
    expect(broker.listGrants('session-B')).toEqual([])

    // 提问超时 = 空回答，不冒充用户答过。
    await vi.advanceTimersByTimeAsync(TIMEOUT)
    await expect(ask).resolves.toEqual({ answers: [], source: 'timeout' })
    expect(broker.hasPending()).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})
