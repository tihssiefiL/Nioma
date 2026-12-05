import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AttachmentInfo } from '@nioma/protocol'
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

  it('skips malformed lines instead of failing the whole session', () => {
    const log = createLog()
    log.appendTurnStart('default', 't1', 'hello')
    log.appendTurnEnd('default', { id: 't1', text: 'hi', status: 'done', changes: [] })

    const path = join(tempDir!, 'default', 'events.jsonl')
    writeFileSync(path, `${'not-json\n'}${'{"type":"turn/start","turnId":"t2","input":"x","at":1}\n'}`, {
      flag: 'a',
    })

    const turns = log.readTurns('default')
    expect(turns).toHaveLength(1)
    expect(turns[0]?.id).toBe('t1')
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
})