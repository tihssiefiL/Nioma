import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION, THINKING_CHAR_LIMIT, type AttachmentInfo } from '@nioma/protocol'
import { SessionLog } from './session-log'

let tempDir: string | null = null

function createLog(): SessionLog {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-log-'))
  return new SessionLog(tempDir)
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('SessionLog', () => {
  it('rebuilds turns from start/end events', () => {
    const log = createLog()

    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'hi',
      status: 'done',
      changes: [{ path: '/p/a.txt', added: 1, removed: 0, diff: '@@ -0,0 +1 @@\n+hello\n' }],
    })

    const turns = log.readTurns('default')
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      id: 't1',
      input: 'hello',
      text: 'hi',
      status: 'done',
      changes: [{ path: '/p/a.txt', added: 1, removed: 0, diff: '@@ -0,0 +1 @@\n+hello\n' }],
    })
  })

  it('persists structured outcome and stays compatible with legacy turns without it', () => {
    const log = createLog()
    const outcome = {
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['bash'],
      unresolvedDetails: ['bash(bun test): failed'],
      verification: 'failed' as const,
    }
    log.appendTurnStart('default', 't1', 'run tests')
    log.appendTurnEnd('default', { id: 't1', text: 'done', status: 'done', changes: [], outcome })
    log.appendTurnStart('default', 't2', 'legacy')
    log.appendTurnEnd('default', { id: 't2', text: 'old', status: 'done', changes: [] })

    const turns = log.readTurns('default')
    expect(turns[0]?.outcome).toEqual(outcome)
    expect(turns[1]?.outcome).toBeUndefined()
  })

  it('skips malformed lines and surfaces a dangling start as interrupted', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    const path = join(tempDir!, 'default', 'events.jsonl')
    writeFileSync(path, `${'not-json\n'}${'{"type":"turn/start","turnId":"t2","input":"x","at":1}\n'}`, {
      flag: 'a',
    })

    const turns = log.readTurns('default')
    // The malformed line is dropped; t2 has no end event, so it is reported as
    // interrupted instead of vanishing (its input is the user's own message).
    expect(turns).toHaveLength(2)
    expect(turns[0]?.id).toBe('t1')
    expect(turns[1]).toMatchObject({ id: 't2', input: 'x', text: '', status: 'interrupted' })
  })

  it('keeps a live turn out of history when the caller says the session is running', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')

    expect(log.readTurns('default', { activeSession: true })).toHaveLength(0)
    expect(log.readTurns('default')).toHaveLength(1)
  })

  it('reports an interrupted turn with a zero span, not an invented duration', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')

    const [turn] = log.readTurns('default')

    expect(turn?.status).toBe('interrupted')
    expect(turn?.durationMs).toBeUndefined()
    expect(turn?.finishedAt).toBe(turn?.startedAt)
    expect(turn?.steps).toEqual([])
    expect(turn?.changes).toEqual([])
  })

  it('round-trips token, cache and context usage without changing legacy turns', () => {
    const log = createLog()
    const usage = {
      input: 100,
      output: 20,
      cacheRead: 60,
      cacheWrite: 5,
      total: 185,
      cost: 0.0123,
      context: { tokens: 185, contextWindow: 128_000, percent: 0.1445 },
    }
    log.appendTurnStart('default', 'with-usage', 'hello')
    log.appendTurnEnd('default', {
      id: 'with-usage',
      text: 'hi',
      status: 'done',
      changes: [],
      usage,
    })
    log.appendTurnStart('default', 'legacy', 'old')
    log.appendTurnEnd('default', {
      id: 'legacy',
      text: 'old reply',
      status: 'done',
      changes: [],
    })

    const turns = log.readTurns('default')
    expect(turns.find((turn) => turn.id === 'with-usage')?.usage).toEqual(usage)
    expect(turns.find((turn) => turn.id === 'legacy')?.usage).toBeUndefined()
  })

  it('round-trips turn attachments without changing legacy turn inputs', () => {
    const log = createLog()
    const attachments: AttachmentInfo[] = [
      {
        id: 'attachment-1',
        name: 'note.md',
        mimeType: 'text/markdown',
        size: 12,
        kind: 'file',
        source: 'upload',
        createdAt: 123,
      },
    ]
    log.appendTurnStart('default', 'with-attachments', ' summarize ', attachments)
    log.appendTurnEnd('default', {
      id: 'with-attachments',
      text: 'done',
      status: 'done',
      changes: [],
    })
    log.appendTurnStart('default', 'legacy', 'old')
    log.appendTurnEnd('default', { id: 'legacy', text: 'old reply', status: 'done', changes: [] })

    const turns = log.readTurns('default')
    expect(turns.find((turn) => turn.id === 'with-attachments')).toMatchObject({
      input: ' summarize ',
      attachments,
    })
    expect(turns.find((turn) => turn.id === 'legacy')).toMatchObject({ input: 'old', attachments: [] })
  })

  it('returns an empty list for an unknown session', () => {
    const log = createLog()
    expect(log.readTurns('missing')).toEqual([])
  })
  it('persists runtime timing and falls back to the stamps for legacy turns', () => {
    const log = createLog()
    log.appendTurnStart('default', 'timed', 'hello')
    log.appendTurnEnd('default', {
      id: 'timed',
      text: 'hi',
      status: 'done',
      changes: [],
      startedAt: 1_700_000_000_000,
      durationMs: 12_345,
    })
    log.appendTurnStart('default', 'legacy', 'old')
    log.appendTurnEnd('default', { id: 'legacy', text: 'old reply', status: 'done', changes: [] })

    const turns = log.readTurns('default')
    const timed = turns.find((turn) => turn.id === 'timed')
    expect(timed?.startedAt).toBe(1_700_000_000_000)
    expect(timed?.durationMs).toBe(12_345)

    const legacy = turns.find((turn) => turn.id === 'legacy')
    // Legacy turns still resolve a start stamp from turn/start, so the log
    // derives an approximate duration instead of showing nothing.
    expect(typeof legacy?.startedAt).toBe('number')
    expect(legacy?.durationMs).toBeGreaterThanOrEqual(0)
    expect(legacy!.finishedAt).toBeGreaterThanOrEqual(legacy!.startedAt)
  })

  it('reports no duration for a turn that never logged a start event', () => {
    const log = createLog()
    // A log truncated before turn/start: only the end event survives.
    log.appendTurnEnd('default', { id: 'orphan', text: 'hi', status: 'done', changes: [] })

    const orphan = log.readTurns('default').find((turn) => turn.id === 'orphan')
    expect(orphan?.startedAt).toBe(orphan?.finishedAt)
    expect(orphan?.durationMs).toBeUndefined()
  })
  it('stores reasoning in a sidecar and keeps only its size in the log', () => {
    const log = createLog()
    const reasoning = '先看目录结构，再决定改哪个文件。'
    log.appendTurnStart('default', 'with-thinking', 'hi')
    log.appendTurnEnd('default', {
      id: 'with-thinking',
      text: 'ok',
      status: 'done',
      changes: [],
      thinking: reasoning,
    })

    const turn = log.readTurns('default')[0]
    expect(turn?.thinkingChars).toBe(reasoning.length)
    // The body must not ride the event log: that is what keeps session open cheap.
    expect(turn && 'thinking' in turn).toBe(false)
    expect(log.readThinking('default', 'with-thinking')).toEqual({ text: reasoning })
  })

  it('returns null for a turn that never stored reasoning', () => {
    const log = createLog()
    log.appendTurnStart('default', 'plain', 'hi')
    log.appendTurnEnd('default', { id: 'plain', text: 'ok', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.thinkingChars).toBeUndefined()
    expect(log.readThinking('default', 'plain')).toBeNull()
  })

  it('marks redacted reasoning without writing an empty sidecar', () => {
    const log = createLog()
    log.appendTurnStart('default', 'redacted', 'hi')
    log.appendTurnEnd('default', {
      id: 'redacted',
      text: 'ok',
      status: 'done',
      changes: [],
      thinkingRedacted: true,
    })

    const turn = log.readTurns('default')[0]
    expect(turn?.thinkingRedacted).toBe(true)
    expect(turn?.thinkingChars).toBeUndefined()
    expect(log.readThinking('default', 'redacted')).toBeNull()
  })

  it('cuts the sidecar at the protocol limit and flags it', () => {
    const log = createLog()
    const huge = 'x'.repeat(THINKING_CHAR_LIMIT + 500)
    log.appendTurnStart('default', 'huge', 'hi')
    log.appendTurnEnd('default', {
      id: 'huge',
      text: 'ok',
      status: 'done',
      changes: [],
      thinking: huge,
    })

    const turn = log.readTurns('default')[0]
    expect(turn?.thinkingChars).toBe(THINKING_CHAR_LIMIT)
    expect(turn?.thinkingTruncated).toBe(true)
    expect(log.readThinking('default', 'huge')?.text.length).toBe(THINKING_CHAR_LIMIT)
  })

  it('records the Pi leaf ids that bracket a turn', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hi')
    log.appendTurnEnd('default', {
      id: 't1',
      text: 'ok',
      status: 'done',
      changes: [],
      piLeafId: 'leaf-b',
      piLeafIdBefore: 'leaf-a',
    })

    expect(log.readTurns('default')[0]).toMatchObject({
      piLeafId: 'leaf-b',
      piLeafIdBefore: 'leaf-a',
    })
  })

  it('reads turns logged before leaf ids existed without inventing them', () => {
    const log = createLog()
    log.appendTurnStart('default', 'legacy', 'hi')
    log.appendTurnEnd('default', { id: 'legacy', text: 'ok', status: 'done', changes: [] })

    const turn = log.readTurns('default')[0]
    expect(turn?.piLeafId).toBeUndefined()
    expect(turn?.piLeafIdBefore).toBeUndefined()
  })
it('hides turns after a branch point without deleting them', () => {
    const log = createLog()
    for (const id of ['t1', 't2', 't3']) {
      log.appendTurnStart('default', id, `问题 ${id}`)
      log.appendTurnEnd('default', { id, text: `回答 ${id}`, status: 'done', changes: [] })
    }

    // 回退到 t1 之后：t2 / t3 离开当前分支。
    log.appendBranch('default', 't1', 't3')

    expect(log.readTurns('default').map((turn) => turn.id)).toEqual(['t1'])
    expect(log.readSession('default').branched).toBe(true)

    // 回退后新发的一轮属于新分支，必须出现在列表里。
    log.appendTurnStart('default', 't4', '新的问题')
    log.appendTurnEnd('default', { id: 't4', text: '新的回答', status: 'done', changes: [] })
    expect(log.readTurns('default').map((turn) => turn.id)).toEqual(['t1', 't4'])
  })

  it('clears the branch when rewinding before the first turn', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '问题')
    log.appendTurnEnd('default', { id: 't1', text: '回答', status: 'done', changes: [] })

    log.appendBranch('default', null, 't1')

    expect(log.readTurns('default')).toHaveLength(0)
    expect(log.readSession('default').branched).toBe(true)
  })

  it('stacks rewinds and ignores a branch point that is not on the branch', () => {
    const log = createLog()
    for (const id of ['t1', 't2', 't3']) {
      log.appendTurnStart('default', id, `问题 ${id}`)
      log.appendTurnEnd('default', { id, text: `回答 ${id}`, status: 'done', changes: [] })
    }

    log.appendBranch('default', 't2', 't3')
    expect(log.readTurns('default').map((turn) => turn.id)).toEqual(['t1', 't2'])

    // t3 已不在当前分支上：这条分支记录应被忽略，而不是把可见对话清空。
    log.appendBranch('default', 't3', 't2')
    expect(log.readTurns('default').map((turn) => turn.id)).toEqual(['t1', 't2'])

    // 再回退到 t1 之后，仍然是在当前分支上做截断。
    log.appendBranch('default', 't1', 't2')
    expect(log.readTurns('default').map((turn) => turn.id)).toEqual(['t1'])
  })

  it('keeps revert facts for the turns that stay on the branch', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '问题一')
    log.appendTurnEnd('default', {
      id: 't1',
      text: '回答一',
      status: 'done',
      changes: [{ path: '/p/a.txt', added: 1, removed: 0 }],
    })
    log.appendRevert('default', 't1', '/p/a.txt')
    log.appendTurnStart('default', 't2', '问题二')
    log.appendTurnEnd('default', { id: 't2', text: '回答二', status: 'done', changes: [] })

    log.appendBranch('default', 't1', 't2')

    expect(log.readTurns('default')[0]?.changes[0]?.reverted).toBe(true)
  })
})


describe('interaction records', () => {
  it('attaches settled interactions to the turn they happened in', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendInteraction('default', {
      id: 'i1',
      turnId: 't1',
      kind: 'approval',
      verdict: 'denied',
      source: 'user',
      tool: 'bash',
      ruleId: 'kill-by-name',
      ruleTitle: '按名称杀进程',
      waitedMs: 1200,
      at: 1,
    })
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    const [turn] = log.readTurns('default')

    expect(turn?.interactions).toEqual([
      {
        id: 'i1',
        kind: 'approval',
        verdict: 'denied',
        source: 'user',
        tool: 'bash',
        ruleId: 'kill-by-name',
        ruleTitle: '按名称杀进程',
        waitedMs: 1200,
        at: 1,
      },
    ])
  })

  it('keeps the questions, answers and plan snapshot in the log', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'install')
    log.appendInteraction('default', {
      id: 'q1',
      turnId: 't1',
      kind: 'ask_user',
      verdict: 'answered',
      source: 'user',
      answers: [
        { header: '怎么继续', question: '你希望怎么处理？', picks: ['我去修授权，然后你再装'] },
      ],
      at: 3,
    })
    log.appendInteraction('default', {
      id: 'p1',
      turnId: 't1',
      kind: 'plan',
      verdict: 'approved',
      source: 'user',
      plan: { goal: '装技能', steps: ['clone', 'copy'] },
      at: 4,
    })
    log.appendTurnEnd('default', { id: 't1', text: 'ok', status: 'done', changes: [] })

    const [turn] = log.readTurns('default')

    expect(turn?.interactions?.[0]?.answers).toEqual([
      { header: '怎么继续', question: '你希望怎么处理？', picks: ['我去修授权，然后你再装'] },
    ])
    expect(turn?.interactions?.[1]?.plan).toEqual({ goal: '装技能', steps: ['clone', 'copy'] })
  })

  it('keeps the remote device that decided an approval', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendInteraction('default', {
      id: 'i1',
      turnId: 't1',
      kind: 'approval',
      verdict: 'approved',
      source: 'remote',
      remoteDevice: { id: 'rd-1', name: '我的手机' },
      ruleId: 'rm-recursive',
      ruleTitle: '递归删除',
      at: 5,
    })
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    const [turn] = log.readTurns('default')
    expect(turn?.interactions?.[0]).toMatchObject({
      verdict: 'approved',
      source: 'remote',
      remoteDevice: { id: 'rd-1', name: '我的手机' },
    })
  })

  it('keeps a crash from erasing the decisions made before it', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendInteraction('default', {
      id: 'i1',
      turnId: 't1',
      kind: 'ask_user',
      verdict: 'unanswered',
      source: 'timeout',
      at: 2,
    })
    // No turn/end: the process died here.

    const [turn] = log.readTurns('default')

    expect(turn?.status).toBe('interrupted')
    expect(turn?.interactions?.map((item) => item.verdict)).toEqual(['unanswered'])
  })

  it('does not leak one turn\'s interactions into another', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'a')
    log.appendInteraction('default', {
      id: 'i1',
      turnId: 't1',
      kind: 'approval',
      verdict: 'approved',
      source: 'session-allowlist',
      at: 1,
    })
    log.appendTurnEnd('default', { id: 't1', text: 'ok', status: 'done', changes: [] })
    log.appendTurnStart('default', 't2', 'b')
    log.appendTurnEnd('default', { id: 't2', text: 'ok', status: 'done', changes: [] })

    const [first, second] = log.readTurns('default')

    expect(first?.interactions).toHaveLength(1)
    expect(second?.interactions).toBeUndefined()
  })

  it('leaves turns without interactions untouched', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.interactions).toBeUndefined()
  })
})

describe('session log format version', () => {
  function logPath(sessionId: string): string {
    return join(tempDir!, sessionId, 'events.jsonl')
  }

  function lines(sessionId: string): string[] {
    return readFileSync(logPath(sessionId), 'utf8').split('\n').filter((line) => line.trim())
  }

  /** A log written before headers existed: same event shapes, no version line. */
  function writeLegacyLog(sessionId: string): void {
    mkdirSync(join(tempDir!, sessionId), { recursive: true })
    writeFileSync(
      logPath(sessionId),
      [
        JSON.stringify({ type: 'turn/start', turnId: 't1', input: '旧问题', at: 1 }),
        JSON.stringify({
          type: 'turn/end',
          turnId: 't1',
          text: '旧回答',
          status: 'done',
          changes: [],
          steps: [],
          at: 2,
        }),
      ].join('\n') + '\n',
      'utf8',
    )
  }

  it('writes the current format version as the first line of a new log', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    expect(JSON.parse(lines('default')[0]!)).toMatchObject({
      type: 'session/header',
      formatVersion: SESSION_FORMAT_VERSION,
    })
    expect(log.readSession('default')).toMatchObject({
      formatVersion: SESSION_FORMAT_VERSION,
      damagedLines: 0,
    })
  })

  it('writes the header once however many turns follow', () => {
    const log = createLog()
    for (const id of ['t1', 't2', 't3']) {
      log.appendTurnStart('default', id, `问题 ${id}`)
      log.appendTurnEnd('default', { id, text: `回答 ${id}`, status: 'done', changes: [] })
    }

    const headers = lines('default').filter((line) => JSON.parse(line).type === 'session/header')
    expect(headers).toHaveLength(1)
    expect(log.readTurns('default')).toHaveLength(3)
  })

  it('reads a headerless legacy log as v0 and migrates it in memory', () => {
    const log = createLog()
    writeLegacyLog('legacy')

    const view = log.readSession('legacy')

    expect(view.formatVersion).toBe(0)
    expect(view.damagedLines).toBe(0)
    expect(view.turns).toMatchObject([{ id: 't1', input: '旧问题', text: '旧回答', status: 'done' }])
  })

  it('keeps appending to a legacy log without rewriting its history', () => {
    const log = createLog()
    writeLegacyLog('legacy')
    const before = lines('legacy')

    log.appendTurnStart('legacy', 't2', '新问题')
    log.appendTurnEnd('legacy', { id: 't2', text: '新回答', status: 'done', changes: [] })

    const after = lines('legacy')
    // 老文件保持原样：不插入中段 header，也不重写已有行。
    expect(after.slice(0, before.length)).toEqual(before)
    expect(JSON.parse(after[0]!).type).toBe('turn/start')
    expect(log.readSession('legacy').turns.map((turn) => turn.id)).toEqual(['t1', 't2'])
  })

  it('refuses a log written by a newer version instead of showing it empty', () => {
    const log = createLog()
    mkdirSync(join(tempDir!, 'future'), { recursive: true })
    writeFileSync(
      logPath('future'),
      `${JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION + 1, createdAt: 1 })}\n`,
      'utf8',
    )

    expect(() => log.readTurns('future')).toThrow(/^SESSION_FORMAT_UNSUPPORTED: /)
    expect(() => log.readTurns('future')).toThrow('请升级 Nioma')
  })

  it('counts unreadable rows instead of dropping them silently', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })
    writeFileSync(logPath('default'), ['not-json', '{"no":"type"}', ''].join('\n'), { flag: 'a' })

    const view = log.readSession('default')

    expect(view.damagedLines).toBe(2)
    expect(view.turns.map((turn) => turn.id)).toEqual(['t1'])
  })

  it('ignores a header that appears mid-file', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })
    writeFileSync(
      logPath('default'),
      `${JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION + 1, createdAt: 1 })}\n`,
      { flag: 'a' },
    )

    const view = log.readSession('default')

    expect(view.formatVersion).toBe(SESSION_FORMAT_VERSION)
    expect(view.damagedLines).toBe(1)
    expect(view.turns.map((turn) => turn.id)).toEqual(['t1'])
  })
})

describe('deliverables', () => {
  it('round-trips declared deliverables with the turn', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '改一下启动')
    log.appendTurnEnd('default', {
      id: 't1',
      text: '改好了',
      status: 'done',
      changes: [{ path: '/p/src/app.ts', added: 2, removed: 1 }],
      deliverables: [{ path: 'src/app.ts', note: '修好了启动' }],
    })

    expect(log.readTurns('default')[0]?.deliverables).toEqual([
      { path: 'src/app.ts', note: '修好了启动' },
    ])
  })

  it('leaves turns without a declaration undefined instead of empty', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '看看代码')
    log.appendTurnEnd('default', { id: 't1', text: '看完了', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.deliverables).toBeUndefined()
  })
})

describe('SessionLog · per-turn model', () => {
  it('persists the model passed with turn/start and reads it back', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello', [], [], { modelId: 'deepseek-flash' })
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.modelId).toBe('deepseek-flash')
  })

  it('omits the field for turns logged without a model', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.modelId).toBeUndefined()
  })
})

describe('SessionLog · selection quotes', () => {
  it('persists quotes with the turn and reads them back', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '解释一下这句', [], [], {
      quotes: [
        {
          text: '上一轮回答里的结论',
          role: 'assistant',
          turnId: 't0',
          turnNumber: 1,
        },
      ],
    })
    log.appendTurnEnd('default', { id: 't1', text: '好的', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.quotes).toEqual([
      {
        text: '上一轮回答里的结论',
        role: 'assistant',
        turnId: 't0',
        turnNumber: 1,
      },
    ])
  })

  it('keeps quotes on an interrupted turn instead of dropping them', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', '解释一下这句', [], [], {
      quotes: [{ text: '中断前引用的原文', role: 'user', turnNumber: 2 }],
    })

    expect(log.readTurns('default')[0]?.quotes).toEqual([
      { text: '中断前引用的原文', role: 'user', turnNumber: 2 },
    ])
  })

  it('omits quotes when the turn quoted nothing', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    expect(log.readTurns('default')[0]?.quotes).toBeUndefined()
  })
})

describe('SessionLog.onAppend', () => {
  it('notifies after every append path has landed on disk', () => {
    const log = createLog()
    const seen: Array<{ sessionId: string; onDisk: boolean }> = []
    log.onAppend((sessionId) => {
      // 通知发生在落盘之后：监听者看到的文件已经包含刚追加的事件。
      seen.push({
        sessionId,
        onDisk: existsSync(join(tempDir!, sessionId, 'events.jsonl')),
      })
    })

    log.appendTurnStart('s1', 't1', '开始')
    log.appendTurnEnd('s1', { id: 't1', text: '完成', status: 'done', changes: [] })
    log.appendBranch('s1', 't1', null)
    log.appendRevert('s1', 't1', '/p/a.txt')
    log.appendRecoveredChange('s1', 't1', { path: '/p/b.txt', added: 1, removed: 0 })
    log.appendInteraction('s1', {
      id: 'i1',
      turnId: 't1',
      kind: 'ask_user',
      verdict: 'answered',
      source: 'user',
      at: 1,
    })

    expect(seen.map((item) => item.sessionId)).toEqual(['s1', 's1', 's1', 's1', 's1', 's1'])
    expect(seen.every((item) => item.onDisk)).toBe(true)
  })

  it('keeps logging when a listener throws and stops after unsubscribe', () => {
    const log = createLog()
    const calls: string[] = []
    log.onAppend(() => {
      throw new Error('listener failed')
    })
    const off = log.onAppend((sessionId) => calls.push(sessionId))

    expect(() => log.appendTurnStart('s1', 't1', 'hello')).not.toThrow()
    log.appendTurnEnd('s1', { id: 't1', text: 'hi', status: 'done', changes: [] })
    off()
    log.appendBranch('s1', 't1', null)

    expect(calls).toEqual(['s1', 's1'])
    expect(log.readTurns('s1').map((turn) => turn.id)).toEqual(['t1'])
  })
})

describe('异步分页历史读取（O12）', () => {
  it('readRecentTurnsAsync / readTurnsBeforeAsync 按页返回且与完整读取语义一致', async () => {
    const log = createLog()
    const s = 'page-1'
    for (let i = 0; i < 5; i += 1) {
      log.appendTurnStart(s, `t${i}`, `问题 ${i}`)
      log.appendTurnEnd(s, { id: `t${i}`, text: `回答 ${i}`, status: 'done', changes: [] })
    }
    const first = await log.readRecentTurnsAsync(s, 2)
    expect(first.turns.map((t) => t.id)).toEqual(['t3', 't4'])
    expect(first.hasMore).toBe(true)

    const second = await log.readTurnsBeforeAsync(s, 't3', 2)
    expect(second?.turns.map((t) => t.id)).toEqual(['t1', 't2'])
    expect(second?.hasMore).toBe(true)

    const third = await log.readTurnsBeforeAsync(s, 't1', 2)
    expect(third?.turns.map((t) => t.id)).toEqual(['t0'])
    expect(third?.hasMore).toBe(false)

    // 游标不在当前分支返回 null，由调用方回退完整加载。
    expect(await log.readTurnsBeforeAsync(s, 'missing', 2)).toBeNull()
    // 未结束轮次按中断返回，与同步 readTurns 一致。
    log.appendTurnStart(s, 't5', '未结束')
    const latest = await log.readRecentTurnsAsync(s, 2)
    expect(latest.turns.at(-1)).toMatchObject({ id: 't5', status: 'interrupted' })
  })

  it('分页读取在分支回退后按当前分支计算', async () => {
    const log = createLog()
    const s = 'page-branch'
    for (const id of ['a', 'b', 'c']) {
      log.appendTurnStart(s, id, id)
      log.appendTurnEnd(s, { id, text: id, status: 'done', changes: [] })
    }
    log.appendBranch(s, 'a', 'c')
    const page = await log.readRecentTurnsAsync(s, 10)
    expect(page.turns.map((t) => t.id)).toEqual(['a'])
    expect(page.hasMore).toBe(false)
    expect(page.branched).toBe(true)
  })
})


