import { describe, expect, it } from 'vitest'
import {
  createHostRequest,
  type ApprovalAnswer,
  type AskUserAnswer,
  type ApprovalPayload,
  type AskUserPayload,
  type RuntimeEvent,
} from '@nioma/protocol'
import { InteractionBroker } from './interaction-broker'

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

function setup(overrides: { approvalTimeoutMs?: number; askUserTimeoutMs?: number } = {}) {
  const events: RuntimeEvent[] = []
  const broker = new InteractionBroker({
    emit: (event) => events.push(event),
    approvalTimeoutMs: 1000,
    askUserTimeoutMs: 1000,
    ...overrides,
  })
  return { broker, events }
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