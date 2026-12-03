import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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
      changes: [{ path: '/p/a.txt', added: 1, removed: 0 }],
    })

    const turns = log.readTurns('default')
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      id: 't1',
      input: 'hello',
      text: 'hi',
      status: 'done',
      changes: [{ path: '/p/a.txt', added: 1, removed: 0 }],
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

  it('returns an empty list for an unknown session', () => {
    const log = createLog()
    expect(log.readTurns('missing')).toEqual([])
  })
})