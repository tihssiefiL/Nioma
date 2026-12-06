import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  openPiSessionManager,
  piSessionDir,
  recordedPiSession,
  recordPiSession,
} from './pi-session-store'

/** Minimal stand-in for Pi's SessionManager: only the file bookkeeping. */
class FakeSession {
  constructor(readonly path: string) {}
  getSessionFile(): string | undefined {
    return this.path
  }
}

function api(created: string[]) {
  return {
    open: (path: string) => new FakeSession(path),
    create: (cwd: string, dir: string) => {
      const path = join(dir, `fake-${created.length}.jsonl`)
      created.push(path)
      return new FakeSession(path)
    },
  }
}

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), 'nioma-pi-session-'))
}

describe('pi-session-store', () => {
  it('creates one transcript on the first run and resumes it afterwards', () => {
    const root = tempRoot()
    const created: string[] = []

    const first = openPiSessionManager(api(created), { root, sessionId: 's1', cwd: '/work' })
    expect(created).toHaveLength(1)
    expect(first.manager.getSessionFile()).toBe(created[0])
    // Pi only materializes the file once a message exists; simulate that.
    writeFileSync(created[0]!, '{}\n')
    recordPiSession(root, 's1', created[0]!)

    const second = openPiSessionManager(api(created), { root, sessionId: 's1', cwd: '/work' })
    expect(created).toHaveLength(1)
    expect(second.manager.getSessionFile()).toBe(created[0])

    rmSync(root, { recursive: true, force: true })
  })

  it('scopes transcripts per conversation under its own directory', () => {
    const root = tempRoot()
    expect(piSessionDir(root, 'a')).not.toBe(piSessionDir(root, 'b'))
    expect(piSessionDir(root, 'a')).toBe(join(root, 'a', 'pi'))
    rmSync(root, { recursive: true, force: true })
  })

  it('starts a fresh transcript when the recorded file was deleted', () => {
    const root = tempRoot()
    const created: string[] = []
    recordPiSession(root, 's1', join(root, 's1', 'pi', 'gone.jsonl'))

    expect(recordedPiSession(root, 's1')).toBeUndefined()
    const opened = openPiSessionManager(api(created), { root, sessionId: 's1', cwd: '/work' })
    expect(created).toHaveLength(1)
    expect(opened.manager.getSessionFile()).not.toContain('gone.jsonl')

    rmSync(root, { recursive: true, force: true })
  })

  it('survives an unreadable pointer instead of throwing', () => {
    const root = tempRoot()
    const created: string[] = []
    recordPiSession(root, 's1', join(root, 's1', 'pi', 'x.jsonl'))
    writeFileSync(join(root, 's1', 'pi', 'current.json'), 'not json')

    expect(recordedPiSession(root, 's1')).toBeUndefined()
    expect(openPiSessionManager(api(created), { root, sessionId: 's1', cwd: '/work' }).manager)
      .toBeInstanceOf(FakeSession)

    rmSync(root, { recursive: true, force: true })
  })
})
