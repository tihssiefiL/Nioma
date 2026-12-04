import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import type { ChangedFile, RuntimeEvent, ToolStep, TurnRecord } from '@nioma/protocol'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import {
  appendUserTurn,
  applyEvent,
  applyHistory,
  createSessionChat,
  markLoaded,
  removeTurn,
  setSendError,
  type SessionChatState,
} from './chat-reducer'

function delta(runId: string, text: string, sessionId = 'sess-a'): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', runId, sessionId, seq: 0, delta: { type: 'text', text } }
}

function started(runId: string, sessionId = 'sess-a'): RuntimeEvent {
  return { kind: 'event', type: 'run.started', runId, sessionId }
}

function finished(
  runId: string,
  extra: Partial<Extract<RuntimeEvent, { type: 'run.finished' }>> = {},
): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.finished',
    runId,
    sessionId: 'sess-a',
    status: 'done',
    ...extra,
  }
}

function toolStep(id: string, status: ToolStep['status'] = 'running'): ToolStep {
  return { id, name: 'read', input: { path: `/tmp/${id}` }, status }
}

function turn(id: string, text = `reply-${id}`): TurnRecord {
  return {
    id,
    input: `input-${id}`,
    text,
    status: 'done',
    changes: [] as ChangedFile[],
    steps: [],
    startedAt: 1,
    finishedAt: 2,
  }
}

function lastText(state: SessionChatState): string {
  const last = state.messages[state.messages.length - 1]
  return last?.text ?? ''
}

describe('chat-reducer live events', () => {
  it('appends user echo + streaming placeholder keyed by run id', () => {
    const state = appendUserTurn(createSessionChat(), '你好', 'run-1')
    expect(state.messages.map((m) => `${m.role}:${m.turnId}`)).toEqual(['user:run-1', 'assistant:run-1'])
    expect(state.status).toBe('streaming')
    expect(state.messages[1]?.status).toBe('streaming')
  })

  it('accumulates deltas onto the matching streaming turn', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, delta('run-1', 'Hel'))
    state = applyEvent(state, delta('run-1', 'lo'))
    expect(state.messages).toHaveLength(2)
    expect(lastText(state)).toBe('Hello')
  })

  it('starts a new assistant message when the tail is not the live run', () => {
    // A finished assistant message from a restored turn must never absorb
    // deltas of a new run — that glued two turns into one message before.
    const restored = applyHistory(createSessionChat(), [turn('t-1')])
    expect(restored.loaded).toBe(true)
    let state = applyEvent(restored, started('run-9'))
    state = applyEvent(state, delta('run-9', 'new'))
    expect(state.messages).toHaveLength(3)
    expect(state.messages[2]).toMatchObject({ role: 'assistant', turnId: 'run-9', text: 'new' })
    expect(lastText(state)).toBe('new')
  })

  it('replaces streamed fragments with the canonical finished text', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, delta('run-1', 'partial'))
    state = applyEvent(
      state,
      finished('run-1', { text: 'final', steps: [toolStep('s1', 'ok')] }),
    )
    expect(state.messages).toHaveLength(2)
    expect(lastText(state)).toBe('final')
    expect(state.status).toBe('done')
    expect(state.turnId).toBe('run-1')
    expect(state.toolSteps.map((s) => s.id)).toEqual(['s1'])
  })

  it('settles the streamed fragment when a run stops without final text', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, delta('run-1', 'partial answer'))
    state = applyEvent(state, finished('run-1', { status: 'stopped', text: undefined }))
    expect(lastText(state)).toBe('partial answer')
    expect(state.messages[1]?.status).toBe('stopped')
    expect(state.status).toBe('stopped')
  })

  it('resets the step list on a new run and upserts tool steps by id', () => {
    let state = createSessionChat()
    state = { ...state, toolSteps: [toolStep('old')] }
    state = applyEvent(state, started('run-1'))
    expect(state.toolSteps).toHaveLength(0)

    state = applyEvent(state, {
      kind: 'event',
      type: 'run.tool',
      runId: 'run-1',
      sessionId: 'sess-a',
      step: toolStep('s1'),
    })
    state = applyEvent(state, {
      kind: 'event',
      type: 'run.tool',
      runId: 'run-1',
      sessionId: 'sess-a',
      step: toolStep('s1', 'ok'),
    })
    expect(state.toolSteps).toHaveLength(1)
    expect(state.toolSteps[0]?.status).toBe('ok')
  })

  it('drops a failed turn and records the error', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = setSendError(state, 'run-1', '渠道尚未配置 API Key')
    expect(state.messages).toHaveLength(0)
    expect(state.error).toBe('渠道尚未配置 API Key')
    expect(state.status).toBe('failed')
  })

  it('removeTurn removes both sides of one turn only', () => {
    let state = applyHistory(createSessionChat(), [turn('t-1')])
    state = appendUserTurn(state, 'second', 'run-2')
    state = removeTurn(state, 'run-2')
    expect(state.messages.map((m) => m.turnId)).toEqual(['t-1', 't-1'])
  })
})

describe('chat-reducer history merge', () => {
  it('restores persisted turns into an empty cache', () => {
    const state = applyHistory(createSessionChat(), [turn('t-1'), turn('t-2')])
    expect(state.loaded).toBe(true)
    expect(state.messages.map((m) => `${m.role}:${m.turnId}`)).toEqual([
      'user:t-1',
      'assistant:t-1',
      'user:t-2',
      'assistant:t-2',
    ])
    expect(state.turnId).toBe('t-2')
  })

  it('merges a mid-flight stream behind the persisted turns', () => {
    // Renderer restarted while a run was active: the cache picked up deltas
    // with no persisted turn yet; restored history must not lose or dupe it.
    let state = createSessionChat()
    state = applyEvent(state, started('run-live'))
    state = applyEvent(state, delta('run-live', '流式片段'))
    state = applyHistory(state, [turn('t-1'), turn('t-2')])
    expect(state.messages.map((m) => m.turnId)).toEqual([
      't-1',
      't-1',
      't-2',
      't-2',
      'run-live',
    ])
    expect(lastText(state)).toBe('流式片段')
  })

  it('keeps each cache authoritative and deduplicates persisted live turns', () => {
    // The live turn finished while the user was away; the log now contains
    // it too. Merging must not render that reply twice.
    let state = createSessionChat()
    state = applyEvent(state, started('run-1'))
    state = applyEvent(state, delta('run-1', 'answer'))
    state = applyEvent(state, finished('run-1', { text: 'answer' }))
    const merged = applyHistory(state, [turn('t-0'), turn('run-1', 'answer')])
    expect(merged.messages.map((m) => m.turnId)).toEqual(['t-0', 't-0', 'run-1', 'run-1'])
    expect(lastText(merged)).toBe('answer')

    // And once loaded, later history responses are ignored entirely.
    const again = applyHistory(merged, [turn('t-9')])
    expect(again).toBe(merged)
  })

  it('preserves optimistic turns when a freshly created session backfills', () => {
    // First send in a brand-new session: no history on disk, but the user
    // echo must survive the (empty) backlog load.
    let state = appendUserTurn(createSessionChat(), 'first', 'run-1')
    state = applyHistory(state, [])
    expect(state.loaded).toBe(true)
    expect(state.messages.map((m) => `${m.role}:${m.turnId}`)).toEqual(['user:run-1', 'assistant:run-1'])
  })

  it('markLoaded unlocks the pane exactly once', () => {
    const state = markLoaded(createSessionChat())
    expect(state.loaded).toBe(true)
    expect(markLoaded(state)).toBe(state)
  })
})

describe('chat-reducer store routing', () => {
  beforeEach(() => {
    getDefaultStore().set(sessionChatsAtom, new Map())
  })

  async function loadStore() {
    // Import after the store reset so module-scope state stays predictable.
    const { pushRuntimeEvent, updateSessionChat } = await import('../atoms/chat-atoms')
    return { pushRuntimeEvent, updateSessionChat }
  }

  it('routes events only into the session that owns them', async () => {
    const { pushRuntimeEvent, updateSessionChat } = await loadStore()
    updateSessionChat('sess-a', (state) => appendUserTurn(state, 'A 的问题', 'run-1'))
    updateSessionChat('sess-b', (state) => ({ ...state, loaded: true }))

    let state: SessionChatState | undefined
    let map = getDefaultStore().get(sessionChatsAtom)
    state = map.get('sess-a')

    // The pane currently shows session B while session A's run streams.
    pushRuntimeEvent(delta('run-1', 'A 的回复', 'sess-a'))
    map = getDefaultStore().get(sessionChatsAtom)
    state = map.get('sess-a')
    const aMessages = state?.messages.map((m) => m.text)

    const b = map.get('sess-b')
    expect(aMessages).toEqual(['A 的问题', 'A 的回复'])
    expect(b?.messages).toEqual([])
    expect(b?.status).toBe('idle')
  })

  it('drops events without session attribution', async () => {
    const { pushRuntimeEvent } = await loadStore()
    const unattributed = {
      kind: 'event',
      type: 'run.delta',
      runId: 'run-x',
      seq: 0,
      delta: { type: 'text', text: 'ghost' },
    } as unknown as RuntimeEvent
    pushRuntimeEvent(unattributed)
    expect(getDefaultStore().get(sessionChatsAtom).size).toBe(0)
  })
})

describe('chat-reducer interaction events', () => {
  function approvalRequested(runId: string, sessionId = 'sess-a'): RuntimeEvent {
    return {
      kind: 'event',
      type: 'interaction.requested',
      runId,
      sessionId,
      interaction: {
        interactionId: 'int-1',
        kind: 'approval',
        approval: {
          sessionId,
          runId,
          toolName: 'bash',
          command: 'pkill -f vite',
          cwd: '/proj',
          signature: 'sig',
          rule: { id: 'pkill', title: '按名称杀进程', reason: '可能误杀用户进程' },
          preview: ['匹配进程: vite (pid 123)'],
          timeoutMs: 120000,
        },
      },
    }
  }

  function resolved(runId: string, sessionId = 'sess-a'): RuntimeEvent {
    return {
      kind: 'event',
      type: 'interaction.resolved',
      runId,
      sessionId,
      interactionId: 'int-1',
    }
  }

  it('ignores interaction events without touching the streaming state', () => {
    // The run.finished tail of applyEvent must never see these: an approval
    // popup mid-run must not settle the streamed fragment or close the turn.
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, delta('run-1', 'partial'))
    const before = state

    state = applyEvent(state, approvalRequested('run-1'))
    expect(state).toBe(before)
    state = applyEvent(state, resolved('run-1'))
    expect(state).toBe(before)

    expect(state.status).toBe('streaming')
    expect(lastText(state)).toBe('partial')
    expect(state.messages[1]?.status).toBe('streaming')
  })

  it('ignores interaction events on an idle session', () => {
    const state = createSessionChat()
    expect(applyEvent(state, approvalRequested('run-1'))).toBe(state)
    expect(applyEvent(state, resolved('run-1'))).toBe(state)
    expect(state.status).toBe('idle')
    expect(state.messages).toHaveLength(0)
  })
})
