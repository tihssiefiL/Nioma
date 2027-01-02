import { beforeEach, describe, expect, it } from 'vitest'
import { getDefaultStore } from 'jotai'
import type { AttachmentInfo, ChangedFile, RuntimeEvent, ToolStep, TurnRecord } from '@nioma/protocol'
import { sessionChatsAtom } from '../atoms/chat-atoms'
import { LARGE_PASTE_CHARACTERS, shouldCreateTextAttachment } from './attachments'
import {
  adoptPendingTurn,
  appendUserTurn,
  applyEvent,
  applyHistory,
  cancelPendingTurn,
  replaceWithHistory,
  createSessionChat,
  markConsulting,
  markLoaded,
  removeTurn,
  setCompacting,
  setContext,
  setSendError,
  updateTurnChanges,
  type SessionChatState,
} from './chat-reducer'

function delta(runId: string, text: string, sessionId = 'sess-a'): RuntimeEvent {
  return { kind: 'event', type: 'run.delta', runId, sessionId, seq: 0, delta: { type: 'text', text } }
}

function started(
  runId: string,
  sessionId = 'sess-a',
  startedAt = 1_000,
  modelId?: string,
): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.started',
    runId,
    sessionId,
    startedAt,
    ...(modelId ? { modelId } : {}),
  }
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

function changeEvent(changes: ChangedFile[], runId = 'run-1'): RuntimeEvent {
  return { kind: 'event', type: 'run.change', runId, sessionId: 'sess-a', changes }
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

function attachment(id = 'attachment-1'): AttachmentInfo {
  return {
    id,
    name: 'note.md',
    mimeType: 'text/markdown',
    size: 20,
    kind: 'file',
    source: 'upload',
    createdAt: 1,
  }
}

describe('large paste conversion', () => {
  it('keeps text at the threshold inline and converts only larger pastes', () => {
    expect(shouldCreateTextAttachment('x'.repeat(LARGE_PASTE_CHARACTERS))).toBe(false)
    expect(shouldCreateTextAttachment('x'.repeat(LARGE_PASTE_CHARACTERS + 1))).toBe(true)
  })
})


describe('appendUserTurn · picked element', () => {
  it('keeps the picked element on the user message so history is self-explanatory', () => {
    // 用户只打了「这是啥」时，回头看必须知道当时指的是哪个元素；
    // 只放在输入框的临时状态里，历史就只剩一句没头没尾的话。
    const state = appendUserTurn(createSessionChat(), '这是啥', 'run-9', [], [
      {
        selector: '#root > main > span.price',
        label: 'App',
        source: { path: '/src/App.tsx', line: 8 },
        text: '¥NaN',
        note: '字号改成 14px',
      },
    ])
    const userMessage = state.messages.find((message) => message.role === 'user')
    expect(userMessage?.pickedElements).toEqual([
      {
        selector: '#root > main > span.price',
        label: 'App',
        source: { path: '/src/App.tsx', line: 8 },
        text: '¥NaN',
        note: '字号改成 14px',
      },
    ])
  })

  it('omits the field when nothing was picked', () => {
    const state = appendUserTurn(createSessionChat(), '你好', 'run-10')
    const userMessage = state.messages.find((message) => message.role === 'user')
    expect(userMessage?.pickedElements).toBeUndefined()
  })
})

describe('appendUserTurn · selection quotes', () => {
  it('keeps quoted excerpts on the user message', () => {
    const quotes = [
      { text: '被引用的原文', role: 'assistant' as const, turnId: 't0', turnNumber: 1 },
    ]
    const state = appendUserTurn(createSessionChat(), '解释一下', 'run-11', [], undefined, undefined, quotes)
    const userMessage = state.messages.find((message) => message.role === 'user')
    expect(userMessage?.quotes).toEqual(quotes)
  })

  it('omits quotes when nothing was quoted', () => {
    const state = appendUserTurn(createSessionChat(), '你好', 'run-12')
    const userMessage = state.messages.find((message) => message.role === 'user')
    expect(userMessage?.quotes).toBeUndefined()
  })
})

describe('chat-reducer live events', () => {
  it('stamps the user message with the send time', () => {
    const before = Date.now()
    const state = appendUserTurn(createSessionChat(), '你好', 'run-1')
    const after = Date.now()
    const startedAt = state.messages[0]?.startedAt
    expect(typeof startedAt).toBe('number')
    expect(startedAt).toBeGreaterThanOrEqual(before)
    expect(startedAt).toBeLessThanOrEqual(after)
  })

  it('restores the user message send time from the turn record', () => {
    const state = applyHistory(createSessionChat(), [
      { ...turn('t-1'), startedAt: 1_700_000_000_000, finishedAt: 1_700_000_003_000 },
    ])
    expect(state.messages[0]).toMatchObject({ role: 'user', startedAt: 1_700_000_000_000 })
    expect(state.messages[1]).toMatchObject({ role: 'assistant', startedAt: 1_700_000_000_000 })
  })

  it('appends user echo + streaming placeholder keyed by run id', () => {
    const state = appendUserTurn(createSessionChat(), '你好', 'run-1')
    expect(state.messages.map((m) => `${m.role}:${m.turnId}`)).toEqual(['user:run-1', 'assistant:run-1'])
    expect(state.status).toBe('streaming')
    expect(state.messages[1]?.status).toBe('streaming')
  })

  it('attaches selected files only to the optimistic user message', () => {
    const attachments = [attachment()]
    const state = appendUserTurn(createSessionChat(), '总结附件', 'run-1', attachments)

    expect(state.messages[0]).toMatchObject({ role: 'user', text: '总结附件', attachments })
    expect(state.messages[1]?.attachments).toBeUndefined()
    expect(appendUserTurn(createSessionChat(), '普通消息', 'run-2').messages[0]?.attachments).toBeUndefined()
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

  it('keeps file changes attached to their own assistant turn', () => {
    const firstChanges: ChangedFile[] = [{ path: 'src/a.ts', added: 3, removed: 1 }]
    const secondChanges: ChangedFile[] = [{ path: 'src/b.ts', added: 5, removed: 0 }]
    let state = appendUserTurn(createSessionChat(), 'first', 'run-1')
    state = applyEvent(state, finished('run-1', { text: 'first reply', changes: firstChanges }))
    state = appendUserTurn(state, 'second', 'run-2')
    state = applyEvent(state, finished('run-2', { text: 'second reply', changes: secondChanges }))

    expect(state.messages[1]?.changes).toEqual(firstChanges)
    expect(state.messages[3]?.changes).toEqual(secondChanges)

    const reverted = updateTurnChanges(state, 'run-1', [{ ...firstChanges[0]!, reverted: true }])
    expect(reverted.messages[1]?.changes?.[0]?.reverted).toBe(true)
    expect(reverted.messages[3]?.changes).toEqual(secondChanges)
    // The latest-turn compatibility snapshot still belongs to run-2.
    expect(reverted.changes).toEqual(secondChanges)
  })

  it('attaches token, cache and context usage to the finished assistant turn', () => {
    const usage = {
      input: 100,
      output: 20,
      cacheRead: 60,
      cacheWrite: 5,
      total: 185,
      cost: 0.0123,
      context: { tokens: 185, contextWindow: 128_000, percent: 0.1445 },
    }
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, finished('run-1', { text: 'final', usage }))
    expect(state.messages[1]?.usage).toEqual(usage)

    state = appendUserTurn(state, 'again', 'run-2')
    state = applyEvent(state, delta('run-2', 'partial'))
    state = applyEvent(state, finished('run-2', { status: 'stopped', usage: { ...usage, output: 7 } }))
    expect(state.messages[3]?.usage?.output).toBe(7)
    expect(state.messages[1]?.usage).toEqual(usage)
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

  it('accumulates live changes by path and clears them when the run settles', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    expect(state.liveChanges).toEqual([])

    state = applyEvent(
      state,
      changeEvent([{ path: 'src/a.ts', added: 3, removed: 1, diff: '@@ -1 +1 @@' }]),
    )
    state = applyEvent(state, changeEvent([{ path: 'src/b.ts', added: 5, removed: 0 }]))
    expect(state.liveChanges.map((item) => item.path)).toEqual(['src/a.ts', 'src/b.ts'])

    // 同一文件再写一次只留最新一版，且保留原位置。
    state = applyEvent(
      state,
      changeEvent([{ path: 'src/a.ts', added: 9, removed: 2, diff: '@@ -9 +9 @@' }]),
    )
    expect(state.liveChanges).toHaveLength(2)
    expect(state.liveChanges[0]).toMatchObject({ path: 'src/a.ts', added: 9, removed: 2 })

    // 轮次结束后实时列表让位给总账，两套不能并存。
    state = applyEvent(state, finished('run-1', { text: 'done', changes: state.liveChanges }))
    expect(state.liveChanges).toEqual([])
    expect(state.changes.map((item) => item.path)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('resets live changes when the next run starts', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, changeEvent([{ path: 'src/a.ts', added: 3, removed: 1 }]))
    state = applyEvent(state, started('run-2'))
    expect(state.liveChanges).toEqual([])
  })

  it('rebuilds live changes from the recovery snapshot', () => {
    let state = applyEvent(createSessionChat(), started('run-1'))
    state = applyEvent(state, changeEvent([{ path: 'src/a.ts', added: 3, removed: 1 }]))
    const changes: ChangedFile[] = [{ path: 'src/b.ts', added: 1, removed: 0, isNew: true }]
    state = applyEvent(state, {
      kind: 'event',
      type: 'run.snapshot',
      runId: 'run-1',
      sessionId: 'sess-a',
      input: 'hi',
      attachments: [],
      startedAt: 1_000,
      text: '',
      steps: [],
      changes,
    })
    expect(state.liveChanges).toEqual(changes)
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

describe('chat-reducer reload recovery (run.snapshot)', () => {
  function snapshot(
    runId: string,
    extra: Partial<Extract<RuntimeEvent, { type: 'run.snapshot' }>> = {},
  ): RuntimeEvent {
    return {
      kind: 'event',
      type: 'run.snapshot',
      runId,
      sessionId: 'sess-a',
      input: '帮我修复这个 bug',
      attachments: [],
      startedAt: 1_000,
      text: '已定位到问题，',
      steps: [toolStep('s1', 'ok')],
      ...extra,
    }
  }

  it('restores quoted excerpts from both history and a live snapshot', () => {
    const quotes = [
      { text: '历史里的引用', role: 'user' as const, turnId: 't0', turnNumber: 2 },
    ]
    const history = applyHistory(createSessionChat(), [{ ...turn('t-1'), quotes }])
    expect(history.messages[0]?.quotes).toEqual(quotes)

    const snap = applyEvent(
      createSessionChat(),
      snapshot('run-1', { quotes: [{ text: '快照里的引用', role: 'assistant', turnNumber: 3 }] }),
    )
    expect(snap.messages[0]?.quotes).toEqual([
      { text: '快照里的引用', role: 'assistant', turnNumber: 3 },
    ])
  })

  it('rebuilds the live turn from a snapshot after a renderer reload', () => {
    const state = applyEvent(createSessionChat(), snapshot('run-1', { thinking: '先看日志' }))
    expect(state.messages.map((m) => `${m.role}:${m.turnId}`)).toEqual(['user:run-1', 'assistant:run-1'])
    expect(state.messages[0]).toMatchObject({ role: 'user', text: '帮我修复这个 bug', startedAt: 1_000 })
    expect(state.messages[1]).toMatchObject({
      role: 'assistant',
      text: '已定位到问题，',
      status: 'streaming',
      thinking: '先看日志',
      startedAt: 1_000,
    })
    expect(state.status).toBe('streaming')
    expect(state.toolSteps.map((step) => step.id)).toEqual(['s1'])
    expect(state.startedAt).toBe(1_000)
  })

  it('is idempotent: applying the same snapshot twice never duplicates the turn', () => {
    let state = applyEvent(createSessionChat(), snapshot('run-1'))
    state = applyEvent(state, snapshot('run-1'))
    expect(state.messages).toHaveLength(2)
    expect(lastText(state)).toBe('已定位到问题，')
  })

  it('replaces post-reload partial deltas instead of duplicating text', () => {
    // 刷新后先到的增量只能拼出尾巴；快照是累计视图，必须整轮替换。
    let state = applyEvent(createSessionChat(), delta('run-1', '问题，'))
    state = applyEvent(state, snapshot('run-1'))
    expect(state.messages).toHaveLength(2)
    expect(lastText(state)).toBe('已定位到问题，')
  })

  it('lets later deltas append and run.finished settle the recovered turn', () => {
    let state = applyEvent(createSessionChat(), snapshot('run-1'))
    state = applyEvent(state, delta('run-1', '正在修复。'))
    expect(lastText(state)).toBe('已定位到问题，正在修复。')
    state = applyEvent(state, finished('run-1', { text: '已定位到问题，正在修复。完成。' }))
    expect(state.status).toBe('done')
    expect(state.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(lastText(state)).toBe('已定位到问题，正在修复。完成。')
  })

  it('applyHistory keeps the recovered turn as live-only alongside persisted turns', () => {
    // 日志对运行中的轮次只有 turn/start，历史接口跳过它；快照重建的轮次
    // 必须作为 live-only 保留，而不是被历史合并丢弃。
    let state = applyEvent(createSessionChat(), snapshot('run-2'))
    state = applyHistory(state, [turn('t-1')])
    expect(state.loaded).toBe(true)
    expect(state.messages.map((m) => m.turnId)).toEqual(['t-1', 't-1', 'run-2', 'run-2'])
    expect(state.status).toBe('streaming')
    expect(state.toolSteps.map((step) => step.id)).toEqual(['s1'])
  })

  it('carries the compaction lock so the composer stays locked after recovery', () => {
    const state = applyEvent(createSessionChat(), snapshot('run-1', { compacting: true }))
    expect(state.compacting).toBe(true)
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

  it('restores each persisted turn with its own change list', () => {
    const first = {
      ...turn('t-1'),
      changes: [{ path: 'README.md', added: 2, removed: 0 }],
    }
    const second = {
      ...turn('t-2'),
      changes: [{ path: 'src/main.ts', added: 4, removed: 1, reverted: true }],
    }
    const state = applyHistory(createSessionChat(), [first, second])
    expect(state.messages[1]?.changes?.[0]?.path).toBe('README.md')
    expect(state.messages[3]?.changes?.[0]).toMatchObject({ path: 'src/main.ts', reverted: true })
  })

  it('restores usage independently for each persisted turn', () => {
    const first = {
      ...turn('t-1'),
      usage: {
        input: 10,
        output: 2,
        cacheRead: 4,
        cacheWrite: 1,
        total: 17,
        context: { tokens: 17, contextWindow: 1000, percent: 1.7 },
      },
    }
    const second = {
      ...turn('t-2'),
      usage: { input: 20, output: 3, cacheRead: 0, cacheWrite: 0, total: 23 },
    }
    const state = applyHistory(createSessionChat(), [first, second])
    expect(state.messages[1]?.usage).toEqual(first.usage)
    expect(state.messages[3]?.usage).toEqual(second.usage)
  })

  it('restores attachments independently for each persisted user turn', () => {
    const firstAttachments = [attachment('attachment-1')]
    const secondAttachments = [
      {
        ...attachment('attachment-2'),
        name: 'pixel.png',
        mimeType: 'image/png',
        kind: 'image' as const,
        source: 'paste' as const,
      },
    ]
    const state = applyHistory(createSessionChat(), [
      { ...turn('t-1'), attachments: firstAttachments },
      { ...turn('t-2'), attachments: secondAttachments },
    ])

    expect(state.messages[0]?.attachments).toEqual(firstAttachments)
    expect(state.messages[2]?.attachments).toEqual(secondAttachments)
    expect(state.messages[1]?.attachments).toBeUndefined()
    expect(state.messages[3]?.attachments).toBeUndefined()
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

describe('context meter and manual compaction', () => {
  function compacted(
    extra: Partial<Extract<RuntimeEvent, { type: 'context.compacted' }>> = {},
  ): RuntimeEvent {
    return {
      kind: 'event',
      type: 'context.compacted',
      runId: 'compact-1',
      sessionId: 'sess-a',
      ok: true,
      ...extra,
    }
  }

  it('starts with no context and no compaction in flight', () => {
    const state = createSessionChat()
    expect(state.context).toBeUndefined()
    expect(state.compacting).toBe(false)
    expect(state.contextNotice).toBe('')
    expect(state.contextError).toBe('')
  })

  it('takes the context snapshot from the finished turn', () => {
    const context = { tokens: 4096, contextWindow: 128_000, percent: 3.2 }
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(
      state,
      finished('run-1', {
        text: 'ok',
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12, context },
      }),
    )
    expect(state.context).toEqual(context)
  })

  it('applies a successful compaction with the estimated size after summarization', () => {
    let state = setCompacting(createSessionChat(), true)
    expect(state.compacting).toBe(true)

    state = applyEvent(state, compacted({ tokensBefore: 90_000, tokensAfter: 12_000, contextWindow: 128_000 }))
    expect(state.compacting).toBe(false)
    expect(state.contextError).toBe('')
    expect(state.contextNotice).toContain('上下文已压缩')
    expect(state.context).toEqual({
      tokens: 12_000,
      contextWindow: 128_000,
      percent: (12_000 / 128_000) * 100,
    })
  })

  // 压缩不改动会话消息，界面上看不出变化；前后数字是唯一证据。
  it('records the before/after sizes and states them in the notice', () => {
    const state = applyEvent(
      setCompacting(createSessionChat(), true),
      compacted({ tokensBefore: 90_000, tokensAfter: 12_000, contextWindow: 128_000 }),
    )
    expect(state.lastCompaction).toEqual({
      tokensBefore: 90_000,
      tokensAfter: 12_000,
      contextWindow: 128_000,
      auto: false,
      at: expect.any(Number),
    })
    expect(state.contextNotice).toBe(
      '上下文已压缩：90,000 → 12,000 tokens（省 87%），原始历史仍保留在会话日志中',
    )
  })

  it('keeps the summary of the latest compaction only', () => {
    let state = applyEvent(createSessionChat(), compacted({ tokensBefore: 9000, tokensAfter: 1000 }))
    state = applyEvent(
      { ...state, compacting: true },
      compacted({ tokensBefore: 2000, tokensAfter: 800 }),
    )
    expect(state.lastCompaction?.tokensBefore).toBe(2000)
    expect(state.lastCompaction?.tokensAfter).toBe(800)
  })

  it('still records a compaction when Pi omits the estimate', () => {
    const state = applyEvent(
      createSessionChat(),
      compacted({ tokensBefore: 5000, contextWindow: 128_000 }),
    )
    expect(state.lastCompaction).toMatchObject({ tokensBefore: 5000, tokensAfter: null })
    expect(state.contextNotice).toContain('5,000 tokens')
  })

  it('turns a compaction_start into the locked composer state', () => {
    const withError = { ...createSessionChat(), contextError: 'COMPACT_FAILED: 旧错误', contextNotice: '旧提示' }
    const state = applyEvent(withError, {
      kind: 'event',
      type: 'context.compacting',
      runId: 'run-1',
      sessionId: 'sess-a',
      reason: 'threshold',
    })
    expect(state.compacting).toBe(true)
    expect(state.contextError).toBe('')
    expect(state.contextNotice).toBe('')
  })

  it('labels an automatic compaction differently from the manual button', () => {
    const automatic = applyEvent(
      applyEvent(createSessionChat(), {
        kind: 'event',
        type: 'context.compacting',
        runId: 'run-1',
        sessionId: 'sess-a',
        reason: 'threshold',
      }),
      compacted({ auto: true, reason: 'threshold', tokensBefore: 190_000, tokensAfter: 20_000, contextWindow: 200_000 }),
    )
    expect(automatic.compacting).toBe(false)
    expect(automatic.contextNotice).toBe('已自动压缩上下文：190,000 → 20,000 tokens（省 89%）')
    expect(automatic.context).toEqual({
      tokens: 20_000,
      contextWindow: 200_000,
      percent: 10,
    })
  })

  it('clears the lock on an aborted compaction without reporting an error', () => {
    const state = applyEvent(
      setCompacting(createSessionChat(), true),
      compacted({ ok: false, aborted: true }),
    )
    expect(state.compacting).toBe(false)
    expect(state.contextError).toBe('')
    expect(state.contextNotice).toBe('')
  })

  it('keeps the percent unknown when Pi only knows the window after compaction', () => {
    const state = applyEvent(
      createSessionChat(),
      compacted({ tokensAfter: undefined, contextWindow: 128_000 }),
    )
    expect(state.context).toEqual({ tokens: null, contextWindow: 128_000, percent: null })
  })

  it('reports a failed compaction without losing the previous snapshot', () => {
    const before = setContext(createSessionChat(), { tokens: 1000, contextWindow: 128_000, percent: 0.78 })
    const state = applyEvent(
      setCompacting(before, true),
      compacted({ ok: false, error: 'COMPACT_FAILED: 上下文压缩失败' }),
    )
    expect(state.compacting).toBe(false)
    expect(state.contextError).toContain('COMPACT_FAILED')
    expect(state.context).toEqual(before.context)
    expect(state.contextNotice).toBe('')
  })

  it('clears the compaction note when the next turn starts', () => {
    let state = applyEvent(createSessionChat(), compacted({ tokensAfter: 100, contextWindow: 1000 }))
    expect(state.contextNotice).not.toBe('')
    state = applyEvent(state, started('run-2'))
    expect(state.contextNotice).toBe('')
    expect(state.context).toEqual({ tokens: 100, contextWindow: 1000, percent: 10 })
  })

  it('seeds the ring from the last persisted turn when history loads', () => {
    const context = { tokens: 2048, contextWindow: 128_000, percent: 1.6 }
    const turns: TurnRecord[] = [
      {
        id: 't1',
        input: 'hi',
        text: 'hello',
        status: 'done',
        changes: [],
        steps: [],
        usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12, context },
        startedAt: 1,
        finishedAt: 2,
      },
    ]
    const state = applyHistory(createSessionChat(), turns)
    expect(state.context).toEqual(context)
    // A live reading that already landed must win over the persisted snapshot.
    const live = setContext(state, { tokens: 3000, contextWindow: 128_000, percent: 2.34 })
    const replayed = applyHistory(live, turns)
    expect(replayed.context).toEqual({ tokens: 3000, contextWindow: 128_000, percent: 2.34 })
  })

  it('ignores a context read without a payload instead of wiping the ring', () => {
    const before = setContext(createSessionChat(), { tokens: 5, contextWindow: 10, percent: 50 })
    expect(setContext(before, undefined)).toBe(before)
  })

  // Pi 在「最新一条记录就是压缩摘要」时故意返回 tokens:null；直接采纳会让
  // 圆环与百分比凭空消失（用户看到的「压缩后统计没了」）。
  it('keeps the known token count when Pi reports an unknown size after compaction', () => {
    const after = setContext(createSessionChat(), { tokens: 1000, contextWindow: 128_000, percent: 0.78 })
    const merged = setContext(after, { tokens: null, contextWindow: 128_000, percent: null })
    expect(merged.context).toEqual({ tokens: 1000, contextWindow: 128_000, percent: (1000 / 128_000) * 100 })
  })

  it('accepts a genuinely unknown size when nothing was measured yet', () => {
    const state = setContext(createSessionChat(), { tokens: null, contextWindow: 128_000, percent: null })
    expect(state.context).toEqual({ tokens: null, contextWindow: 128_000, percent: null })
  })

  it('does not clear the compaction estimate when a finished turn reports unknown size', () => {
    let state = applyEvent(createSessionChat(), compacted({ tokensAfter: 900, contextWindow: 10_000 }))
    expect(state.context?.tokens).toBe(900)
    state = appendUserTurn(state, 'hi', 'run-3')
    state = applyEvent(
      state,
      finished('run-3', {
        text: 'ok',
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          total: 12,
          context: { tokens: null, contextWindow: 10_000, percent: null },
        },
      }),
    )
    expect(state.context).toEqual({ tokens: 900, contextWindow: 10_000, percent: 9 })
  })
})

describe('turn timing', () => {
  function assistantOf(state: SessionChatState) {
    return state.messages.filter((message) => message.role === 'assistant')
  }

  it('carries the runtime start stamp onto the streaming message', () => {
    const state = applyEvent(
      applyEvent(createSessionChat(), started('run-1', 'sess-a', 1_700_000_000_000)),
      delta('run-1', 'hi'),
    )
    expect(assistantOf(state)[0]?.startedAt).toBe(1_700_000_000_000)
    expect(assistantOf(state)[0]?.durationMs).toBeUndefined()
  })

  it('records the measured duration when the turn finishes', () => {
    const state = applyEvent(
      applyEvent(
        applyEvent(createSessionChat(), started('run-1', 'sess-a', 1_700_000_000_000)),
        delta('run-1', 'hi'),
      ),
      finished('run-1', { text: 'hi', startedAt: 1_700_000_000_000, finishedAt: 1_700_000_012_400, durationMs: 12_400 }),
    )
    expect(assistantOf(state)[0]).toMatchObject({
      startedAt: 1_700_000_000_000,
      durationMs: 12_400,
      status: 'done',
    })
  })

  it('derives the duration from the stamps when only they are reported', () => {
    const state = applyEvent(
      applyEvent(createSessionChat(), started('run-1', 'sess-a', 1_000)),
      finished('run-1', { text: 'hi', startedAt: 1_000, finishedAt: 4_500 }),
    )
    expect(assistantOf(state)[0]?.durationMs).toBe(3_500)
  })

  it('keeps a stopped turn’s elapsed time instead of hiding it', () => {
    const state = applyEvent(
      applyEvent(
        applyEvent(createSessionChat(), started('run-1', 'sess-a', 1_000)),
        delta('run-1', 'partial'),
      ),
      finished('run-1', { status: 'stopped', startedAt: 1_000, finishedAt: 8_000, durationMs: 7_000 }),
    )
    expect(assistantOf(state)[0]).toMatchObject({ status: 'stopped', durationMs: 7_000 })
  })

  it('restores duration from history, approximating legacy turns from the stamps', () => {
    const pending = applyEvent(createSessionChat(), started('run-live', 'sess-a', 9_000))
    const state = applyHistory(pending, [turn('t1'), { ...turn('t2'), durationMs: 4_200 }])
    const [first, second] = assistantOf(state)
    expect(first).toMatchObject({ turnId: 't1', durationMs: 1 })
    expect(second).toMatchObject({ turnId: 't2', durationMs: 4_200 })
  })

  it('restores an interrupted turn as such, with no invented duration', () => {
    const state = applyHistory(createSessionChat(), [
      {
        ...turn('t1'),
        text: '',
        status: 'interrupted',
        startedAt: 5_000,
        finishedAt: 5_000,
      },
    ])

    const [assistant] = assistantOf(state)
    expect(assistant).toMatchObject({ turnId: 't1', status: 'interrupted', text: '' })
    expect(assistant?.durationMs).toBeUndefined()
    // The user's own message survives the crash, which is the whole point.
    expect(state.messages[0]).toMatchObject({ role: 'user' })
  })
})

describe('turn reasoning and tool steps', () => {
  function thinkingDelta(runId: string, text: string): RuntimeEvent {
    return {
      kind: 'event',
      type: 'run.delta',
      runId,
      sessionId: 'sess-a',
      seq: 0,
      delta: { type: 'thinking', text },
    }
  }

  function assistant(state: SessionChatState) {
    return state.messages.filter((message) => message.role === 'assistant').at(-1)
  }

  it('accumulates reasoning on the same message that will hold the answer', () => {
    const state = [thinkingDelta('run-1', '先看'), thinkingDelta('run-1', '目录'), delta('run-1', '答案')].reduce(
      (acc, event) => applyEvent(acc, event),
      applyEvent(createSessionChat(), started('run-1')),
    )

    expect(state.messages).toHaveLength(1)
    expect(assistant(state)).toMatchObject({ text: '答案', thinking: '先看目录' })
  })

  it('reports the character count once the turn finishes', () => {
    const state = applyEvent(
      applyEvent(createSessionChat(), started('run-1')),
      finished('run-1', { text: '答案', thinking: '一段思考' }),
    )

    expect(assistant(state)).toMatchObject({
      thinking: '一段思考',
      thinkingChars: 4,
    })
  })

  it('keeps streamed reasoning when the runtime reports none', () => {
    const streamed = applyEvent(
      applyEvent(applyEvent(createSessionChat(), started('run-1')), thinkingDelta('run-1', '想到了')),
      delta('run-1', '答案'),
    )
    const state = applyEvent(streamed, finished('run-1', { text: '答案' }))

    expect(assistant(state)?.thinking).toBe('想到了')
    expect(assistant(state)?.thinkingChars).toBe(3)
  })

  it('restores only the size from history, never the body', () => {
    const state = applyHistory(createSessionChat(), [
      { ...turn('t1'), thinkingChars: 120, thinkingTruncated: true },
    ])

    expect(assistant(state)).toMatchObject({ thinkingChars: 120, thinkingTruncated: true })
    expect(assistant(state)?.thinking).toBeUndefined()
  })

  it('marks redacted reasoning so the UI can explain the empty block', () => {
    const state = applyEvent(
      applyEvent(createSessionChat(), started('run-1')),
      finished('run-1', { text: '答案', thinkingRedacted: true }),
    )

    expect(assistant(state)?.thinkingRedacted).toBe(true)
    expect(assistant(state)?.thinking).toBeUndefined()
  })

  it('attaches this turn’s tool steps to its own message', () => {
    const steps = [toolStep('s1', 'ok'), toolStep('s2', 'error')]
    const state = applyEvent(
      applyEvent(createSessionChat(), started('run-1')),
      finished('run-1', { text: '答案', steps }),
    )

    expect(assistant(state)?.steps).toEqual(steps)
  })

  it('restores per-message steps with history so old turns stay inspectable', () => {
    const steps = [toolStep('s1', 'ok')]
    const state = applyHistory(createSessionChat(), [{ ...turn('t1'), steps }])

    expect(assistant(state)?.steps).toEqual(steps)
  })
it('replaces the pane wholesale after a rewind', () => {
    const state = applyHistory(createSessionChat(), [turn('t1'), turn('t2'), turn('t3')])
    expect(state.messages).toHaveLength(6)

    // 回退到 t2 之前：t2 / t3 必须真的从界面上消失，不能像 applyHistory 那样合并。
    const rewound = replaceWithHistory(state, [turn('t1')])

    expect(rewound.messages.map((item) => item.turnId)).toEqual(['t1', 't1'])
    expect(rewound.turnId).toBe('t1')
    expect(rewound.loaded).toBe(true)
    expect(rewound.error).toBe('')
  })

  it('drops every message when the rewind clears the branch', () => {
    const state = applyHistory(createSessionChat(), [turn('t1'), turn('t2')])
    const cleared = replaceWithHistory(state, [])

    expect(cleared.messages).toHaveLength(0)
    expect(cleared.turnId).toBeNull()
    expect(cleared.toolSteps).toHaveLength(0)
    expect(cleared.changes).toHaveLength(0)
  })
})

describe('interaction records in history', () => {
  const assistants = (state: SessionChatState) =>
    state.messages.filter((message) => message.role === 'assistant')

  it('restores settled approvals and questions onto the assistant message', () => {
    const interactions = [
      {
        id: 'i1',
        kind: 'approval' as const,
        verdict: 'denied' as const,
        source: 'user' as const,
        tool: 'bash',
        ruleId: 'kill-by-name',
        ruleTitle: '按名称杀进程',
        waitedMs: 900,
        at: 1,
      },
    ]

    const state = applyHistory(createSessionChat(), [{ ...turn('t1'), interactions }])

    expect(assistants(state)[0]?.interactions).toEqual(interactions)
  })

  it('leaves turns without interactions free of the field', () => {
    const state = applyHistory(createSessionChat(), [turn('t1')])

    expect(assistants(state)[0]?.interactions).toBeUndefined()
  })
})

describe('per-turn model labelling', () => {
  it('puts the send-time model on the assistant placeholder only', () => {
    const state = appendUserTurn(
      createSessionChat(),
      'hi',
      'run-1',
      [],
      undefined,
      'deepseek-flash',
    )

    expect(state.messages[1]?.modelId).toBe('deepseek-flash')
    // The user's own message is not "produced by" a model.
    expect(state.messages[0]?.modelId).toBeUndefined()
  })

  it('takes the runtime model on run.started, overriding the send-time guess', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1', [], undefined, 'guessed')
    state = applyEvent(state, started('run-1', 'sess-a', 5_000, 'claude-sonnet-4-6'))

    expect(state.messages[1]?.modelId).toBe('claude-sonnet-4-6')
    expect(state.runModelId).toBe('claude-sonnet-4-6')
  })

  it('keeps the model when the final canonical reply replaces the streamed one', () => {
    let state = appendUserTurn(createSessionChat(), 'hi', 'run-1')
    state = applyEvent(state, started('run-1', 'sess-a', 1_000, 'glm-5.3'))
    state = applyEvent(state, delta('run-1', 'partial'))
    state = applyEvent(state, finished('run-1', { text: 'final' }))

    expect(state.messages[1]?.modelId).toBe('glm-5.3')
  })

  it('carries the model through a mid-run snapshot after a reload', () => {
    const snapshot: RuntimeEvent = {
      kind: 'event',
      type: 'run.snapshot',
      runId: 'run-1',
      sessionId: 'sess-a',
      input: 'hi',
      attachments: [],
      startedAt: 1_000,
      text: 'partial',
      steps: [],
      modelId: 'qwen4-max',
    }
    const state = applyEvent(createSessionChat(), snapshot)

    expect(state.messages[1]?.modelId).toBe('qwen4-max')
    expect(state.runModelId).toBe('qwen4-max')
  })

  it('restores the model from persisted history', () => {
    const state = applyHistory(createSessionChat(), [{ ...turn('t1'), modelId: 'kimi-k3.1-pro' }])

    expect(state.messages[1]?.modelId).toBe('kimi-k3.1-pro')
  })

  it('leaves the field absent when the turn never recorded a model', () => {
    const state = applyHistory(createSessionChat(), [turn('t1')])

    expect(state.messages[1]?.modelId).toBeUndefined()
  })
})

describe('expert advice on a turn', () => {
  // `#专家` 的建议在发送后才产出：事件到达时应补到本轮 user 消息上。
  it('attaches advisor advice to the user message of the same turn', () => {
    let state = createSessionChat()
    state = appendUserTurn(state, '#前端与交互专家 加个筛选', 'run-1')
    state = applyEvent(state, {
      kind: 'event',
      type: 'expert.advice',
      runId: 'run-1',
      sessionId: 'sess-a',
      expertName: '前端与交互专家',
      advice: '先确认列表有没有虚拟滚动',
    })

    const user = state.messages.find((message) => message.role === 'user')
    expect(user?.advisor).toEqual({
      expertName: '前端与交互专家',
      advice: '先确认列表有没有虚拟滚动',
    })
  })
})

describe('顾问咨询阶段', () => {
  const consulting = (expertName = 'Linux 系统与发行版专家'): RuntimeEvent => ({
    kind: 'event',
    type: 'expert.consulting',
    sessionId: 'sess-a',
    expertName,
  })

  // 咨询发生在主 run 之前：没有 runId、没有流式输出，只有这一段等待。
  it('marks the session as consulting before any run exists', () => {
    const state = applyEvent(createSessionChat(), consulting())
    expect(state.consulting).toEqual({ expertName: 'Linux 系统与发行版专家' })
  })

  it('clears the consulting mark once the run starts', () => {
    let state = applyEvent(createSessionChat(), consulting())
    state = applyEvent(state, started('run-1'))
    expect(state.consulting).toBeNull()
  })

  it('clears the consulting mark when advice lands', () => {
    let state = applyEvent(createSessionChat(), consulting())
    state = appendUserTurn(state, '你可以干什么', 'pending-1')
    state = applyEvent(state, {
      kind: 'event',
      type: 'expert.advice',
      runId: 'run-1',
      sessionId: 'sess-a',
      expertName: 'Linux 系统与发行版专家',
      advice: '主会话应该给完整版',
    })
    expect(state.consulting).toBeNull()
  })

  // 事件走 150ms 轮询，发送结果走 IPC 回复：建议先到时没有 runId 可对，也不能丢。
  it('keeps advice that arrives before the optimistic echo', () => {
    let state = applyEvent(createSessionChat(), {
      kind: 'event',
      type: 'expert.advice',
      runId: 'run-1',
      sessionId: 'sess-a',
      expertName: 'Linux 系统与发行版专家',
      advice: '先确认发行版',
    })
    expect(state.pendingAdvisor?.advice).toBe('先确认发行版')

    state = adoptPendingTurn(
      appendUserTurn(state, '装个 nginx', 'pending-1'),
      'pending-1',
      'run-1',
    )
    const user = state.messages.find((message) => message.role === 'user')
    expect(user?.turnId).toBe('run-1')
    expect(user?.advisor?.expertName).toBe('Linux 系统与发行版专家')
    expect(state.pendingAdvisor).toBeUndefined()
  })

  it('falls back to the latest user message when the echo still has a pending id', () => {
    let state = appendUserTurn(createSessionChat(), '装个 nginx', 'pending-1')
    state = applyEvent(state, {
      kind: 'event',
      type: 'expert.advice',
      runId: 'run-1',
      sessionId: 'sess-a',
      expertName: 'Linux 系统与发行版专家',
      advice: '先确认发行版',
    })
    const user = state.messages.find((message) => message.role === 'user')
    expect(user?.advisor?.advice).toBe('先确认发行版')
  })
})

describe('adoptPendingTurn', () => {
  it('re-keys the optimistic echo and placeholder to the real run id', () => {
    const state = adoptPendingTurn(
      appendUserTurn(createSessionChat(), '你好', 'pending-7'),
      'pending-7',
      'run-9',
      'deepseek-v4.1-flash',
    )

    expect(state.messages.map((message) => `${message.role}:${message.turnId}`)).toEqual([
      'user:run-9',
      'assistant:run-9',
    ])
    expect(state.messages.map((message) => message.id)).toEqual(['u-run-9', 'a-run-9'])
    expect(state.runModelId).toBe('deepseek-v4.1-flash')
  })

  // 极少数情况：delta 比发送结果先到，它已按真实 runId 建了流式回答，
  // 这时占位必须让位，否则同一轮会出现两条回答。
  it('keeps the streamed reply when a delta arrived before the send resolved', () => {
    let state = appendUserTurn(createSessionChat(), '你好', 'pending-3')
    state = applyEvent(state, delta('run-4', '已经开'))
    state = adoptPendingTurn(state, 'pending-3', 'run-4')

    expect(state.messages.map((message) => `${message.role}:${message.turnId}`)).toEqual([
      'user:run-4',
      'assistant:run-4',
    ])
    expect(state.messages[1]?.text).toBe('已经开')
  })

  it('does nothing when the pending id already is the run id', () => {
    const state = appendUserTurn(createSessionChat(), '你好', 'run-1')
    expect(adoptPendingTurn(state, 'run-1', 'run-1')).toBe(state)
  })
})

describe('cancelPendingTurn', () => {
  // 用户在咨询阶段按停止：这一轮没有起跑，不是失败，也不该留下「咨询中」。
  it('drops the pending turn and returns to idle without an error', () => {
    const state = cancelPendingTurn(
      markConsulting(appendUserTurn(createSessionChat(), '你好', 'pending-2'), '专家'),
      'pending-2',
    )

    expect(state.messages).toHaveLength(0)
    expect(state.status).toBe('idle')
    expect(state.error).toBe('')
    expect(state.consulting).toBeNull()
  })
})

describe('worker-sourced turns in history', () => {
  it('marks external worker turns so they render differently from user messages', () => {
    const state = applyHistory(createSessionChat(), [
      { ...turn('t-w'), source: 'worker' as const },
      turn('t-u'),
    ])
    expect(state.messages[0]).toMatchObject({ role: 'user', turnId: 't-w', source: 'worker' })
    expect(state.messages[2]?.source).toBeUndefined()
  })

  it('keeps the controller self-reported sourceLabel from history and live events', () => {
    const history = applyHistory(createSessionChat(), [
      { ...turn('t-w'), source: 'worker' as const, sourceLabel: 'codex' },
    ])
    expect(history.messages[0]).toMatchObject({ source: 'worker', sourceLabel: 'codex' })

    const event = started('second')
    if (event.type !== 'run.started') throw new Error('expected start')
    const live = applyEvent(history, {
      ...event,
      source: 'worker' as const,
      sourceLabel: 'claude',
      visibleInput: '继续下一步',
    })
    const message = live.messages.find((item) => item.turnId === 'second' && item.role === 'user')
    expect(message).toMatchObject({ source: 'worker', sourceLabel: 'claude' })
  })
})

it('echoes each scheduled prompt once in an already loaded conversation', () => {
  const prompt = '/research 今日新闻'
  const event = { kind: 'event', type: 'run.started', sessionId: 'sess-a', runId: 'one',
    scheduledInput: prompt, startedAt: 125, modelId: 'model' } as const
  let state = applyEvent(applyHistory(createSessionChat(), []), event)
  expect(state.messages[0]).toMatchObject({ text: prompt, role: 'user', startedAt: 125 })
  state = applyEvent(state, delta('one', '内容'))
  state = applyEvent(state, event)
  expect(state.messages[1]?.text).toBe('内容')
  state = applyEvent(state, finished('one', { text: '内容' }))
  state = applyEvent(state, { ...event, runId: 'two' })
  state = applyEvent(state, finished('two', { text: '第二次' }))
  expect(state.messages.map(m => m.text)).toEqual([prompt, '内容', prompt, '第二次'])
})

it('keeps progress out of history and rejects stale usage after final settlement', () => {
  const usage = { input: 1, output: 2, total: 3, cacheRead: 0, cacheWrite: 0 }
  const progress = { kind: 'event', type: 'run.usage', runId: 'r', sessionId: 'sess-a', usage: { ...usage, live: true } } as const
  const running = applyEvent(appendUserTurn(createSessionChat(), '任务', 'r'), started('r'))
  const live = applyEvent(running, progress)
  expect(live.liveUsage).toEqual(progress.usage)
  expect(live.messages).toBe(running.messages)
  const done = applyEvent(live, finished('r', { usage }))
  expect(done.liveUsage).toBeUndefined()
  expect(done.messages.at(-1)?.usage).toEqual(usage)
  expect(applyEvent(done, progress)).toBe(done)
})

it('shows an MCP follow-up once in an open conversation', () => {
  const event = started('second')
  if (event.type !== 'run.started') throw new Error('expected start')
  const followUp = { ...event, source: 'worker' as const, visibleInput: '再用 Python 实现一个' }
  const previous = appendUserTurn(createSessionChat(), 'Java 快排', 'first')
  const next = applyEvent(previous, followUp)
  expect(next.messages.slice(2)).toMatchObject([
    { role: 'user', source: 'worker', text: followUp.visibleInput },
    { role: 'assistant', turnId: 'second' },
  ])
  expect(applyEvent(next, followUp).messages).toHaveLength(4)
})

describe('分页历史（O12）', () => {
  it('applyHistoryPage 首屏只装载当前页并记录 hasMore', async () => {
    const { applyHistoryPage } = await import('./chat-reducer')
    const turns = [turn('t-1'), turn('t-2')]
    const state = applyHistoryPage(createSessionChat(), turns, true)
    expect(state.loaded).toBe(true)
    expect(state.historyHasMore).toBe(true)
    expect(state.messages.map((m) => m.turnId)).toEqual(['t-1', 't-1', 't-2', 't-2'])
    expect(state.turnId).toBe('t-2')
  })

  it('prependHistoryPage 向前插入更早轮次并按 turnId 去重，不修改入参', async () => {
    const { applyHistoryPage, prependHistoryPage } = await import('./chat-reducer')
    const base = applyHistoryPage(createSessionChat(), [turn('t-2'), turn('t-3')], true)
    const snapshot = base.messages.slice()
    const next = prependHistoryPage(base, [turn('t-1'), turn('t-2')], false)
    expect(next.historyHasMore).toBe(false)
    expect(next.messages.map((m) => `${m.turnId}:${m.role}`)).toEqual([
      't-1:user',
      't-1:assistant',
      't-2:user',
      't-2:assistant',
      't-3:user',
      't-3:assistant',
    ])
    // 最新轮次元数据不因向前翻页回退。
    expect(next.turnId).toBe('t-3')
    expect(base.messages).toEqual(snapshot)
    expect(base.historyHasMore).toBe(true)
  })

  it('完整历史合并会清除 hasMore 标记并按顺序重建', async () => {
    const { applyHistoryPage, mergeFullHistory } = await import('./chat-reducer')
    const paged = applyHistoryPage(createSessionChat(), [turn('t-2')], true)
    const full = mergeFullHistory(paged, [turn('t-1'), turn('t-2'), turn('t-3')])
    expect(full.historyHasMore).toBe(false)
    expect(full.messages.map((m) => m.turnId).filter((v, i, a) => i === 0 || v !== a[i - 1])).toEqual(['t-1', 't-2', 't-3'])
  })
})
