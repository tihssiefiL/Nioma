import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION, type AttachmentInfo } from '@nioma/protocol'
import { ProjectSessionStore } from './project-session-store'
import { SessionLog } from './session-log'
import { forkSession, forkTitle, type ForkRuntime } from './session-fork'

interface Harness {
  root: string
  store: ProjectSessionStore
  log: SessionLog
  projectId: string
  parentId: string
}

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

/** A store + log sharing one temp root, with one agent session already bound. */
function harness(): Harness {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-fork-'))
  const projectRoot = join(tempRoot, 'project')
  mkdirSync(projectRoot, { recursive: true })

  const store = new ProjectSessionStore(join(tempRoot, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const parent = store.createSession({
    projectId: project.id,
    title: '原对话',
    channelId: 'ch-1',
    modelId: 'm-1',
  })

  return {
    root: tempRoot,
    store,
    log: new SessionLog(join(tempRoot, 'sessions')),
    projectId: project.id,
    parentId: parent.id,
  }
}

/** Runtime double: records the call and hands back a transcript path. */
function fakeRuntime(options: { status?: string; file?: string } = {}): ForkRuntime & {
  calls: Array<{
    sessionId: string
    targetSessionId: string
    leafId?: string
    beforeIndex?: number
    cwd?: string
  }>
} {
  const calls: Array<{
    sessionId: string
    targetSessionId: string
    leafId?: string
    beforeIndex?: number
    cwd?: string
  }> = []
  return {
    calls,
    getState: async () => ({ status: options.status ?? 'idle' }),
    forkSession: async (input) => {
      calls.push(input)
      if (options.file === undefined) return { file: `/pi/${input.targetSessionId}.jsonl` }
      return options.file ? { file: options.file } : {}
    },
  }
}

/** Three turns, each with a leaf id, a reasoning sidecar, and one revert. */
function seedTurns(h: Harness): void {
  for (const [index, leaf] of ['leaf-1', 'leaf-2', 'leaf-3'].entries()) {
    const turnId = `t${index + 1}`
    h.log.appendTurnStart(h.parentId, turnId, `问题 ${index + 1}`)
    h.log.appendTurnEnd(h.parentId, {
      id: turnId,
      text: `回答 ${index + 1}`,
      status: 'done',
      changes: [],
      thinking: `思考 ${index + 1}`,
      piLeafId: leaf,
      piLeafIdBefore: index === 0 ? undefined : `leaf-${index}`,
    })
  }
  h.log.appendRevert(h.parentId, 't1', '/p/a.txt')
}

function readLogLines(h: Harness, sessionId: string): Array<{ type: string; turnId: string }> {
  const path = join(h.log.dirFor(sessionId), 'events.jsonl')
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { type: string; turnId: string })
}

describe('forkSession', () => {
  it('copies only the turns up to the fork point and leaves the source alone', async () => {
    const h = harness()
    seedTurns(h)
    const runtime = fakeRuntime()

    const created = await forkSession(
      { store: h.store, sessionLog: h.log, runtime, newId: () => 'copy-1' },
      { sessionId: h.parentId, fromTurnId: 't2' },
    )

    expect(created.id).toBe('copy-1')
    expect(created.parentSessionId).toBe(h.parentId)
    expect(created.origin).toBe('fork')
    expect(created.forkedFromTurnId).toBe('t2')
    expect(created.title).toBe('原对话 · 分支 1')
    // The copy starts where the pointed turn ended, not at the live leaf.
    expect(runtime.calls[0]).toMatchObject({ sessionId: h.parentId, leafId: 'leaf-2' })

    const copied = readLogLines(h, 'copy-1')
    expect(copied.filter((event) => event.type === 'turn/start').map((event) => event.turnId)).toEqual([
      't1',
      't2',
    ])
    expect(copied.filter((event) => event.type === 'turn/end').map((event) => event.turnId)).toEqual([
      't1',
      't2',
    ])
    // The revert belongs to t1, which travelled — dropping it would resurrect
    // a file the user already rolled back.
    expect(copied.some((event) => event.type === 'turn/revert')).toBe(true)

    // Source untouched: still three turns and its own revert, plus the header.
    expect(h.log.readTurns(h.parentId)).toHaveLength(3)
    expect(readLogLines(h, h.parentId)).toHaveLength(8)
  })

  it('copies reasoning sidecars only for the kept turns', async () => {
    const h = harness()
    seedTurns(h)

    await forkSession(
      { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
      { sessionId: h.parentId, fromTurnId: 't1' },
    )

    const thinkingDir = join(h.log.dirFor('copy-1'), 'thinking')
    expect(existsSync(join(thinkingDir, 't1.md'))).toBe(true)
    expect(existsSync(join(thinkingDir, 't2.md'))).toBe(false)
    expect(readFileSync(join(thinkingDir, 't1.md'), 'utf8')).toBe('思考 1')
  })

  it('keeps only the attachments the kept turns used', async () => {
    const h = harness()
    seedTurns(h)

    const dir = h.log.dirFor(h.parentId)
    mkdirSync(join(dir, 'uploads'), { recursive: true })
    writeFileSync(join(dir, 'uploads', 'a1-one.txt'), 'one')
    writeFileSync(join(dir, 'uploads', 'a2-two.txt'), 'two')

    const one: AttachmentInfo = {
      id: 'a1',
      name: 'one.txt',
      mimeType: 'text/plain',
      size: 3,
      kind: 'file',
      source: 'upload',
      createdAt: 1,
    }
    const two: AttachmentInfo = { ...one, id: 'a2', name: 'two.txt' }
    writeFileSync(join(dir, 'attachments.json'), JSON.stringify({ version: 1, items: [one, two] }))

    // Re-seed turn 1 so it references a1; turn 2 references a2 (dropped).
    rmSync(join(dir, 'events.jsonl'))
    h.log.appendTurnStart(h.parentId, 't1', '问题 1', [one])
    h.log.appendTurnEnd(h.parentId, {
      id: 't1',
      text: '回答 1',
      status: 'done',
      changes: [],
      piLeafId: 'leaf-1',
    })
    h.log.appendTurnStart(h.parentId, 't2', '问题 2', [two])
    h.log.appendTurnEnd(h.parentId, {
      id: 't2',
      text: '回答 2',
      status: 'done',
      changes: [],
      piLeafId: 'leaf-2',
    })

    await forkSession(
      { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
      { sessionId: h.parentId, fromTurnId: 't1' },
    )

    const copyDir = h.log.dirFor('copy-1')
    expect(existsSync(join(copyDir, 'uploads', 'a1-one.txt'))).toBe(true)
    expect(existsSync(join(copyDir, 'uploads', 'a2-two.txt'))).toBe(false)

    const items = (
      JSON.parse(readFileSync(join(copyDir, 'attachments.json'), 'utf8')) as {
        items: AttachmentInfo[]
      }
    ).items
    expect(items.map((item) => item.id)).toEqual(['a1'])
  })

  it('copies only generated files referenced up to the fork point and rewrites paths', async () => {
    const h = harness()
    seedTurns(h)
    const generated = join(h.log.dirFor(h.parentId), 'generated', 'out')
    mkdirSync(generated, { recursive: true })
    writeFileSync(join(generated, 'note.md'), '# hi')
    writeFileSync(join(generated, 'unrelated.txt'), 'not referenced')

    h.log.appendTurnStart(h.parentId, 't4', '生成文件')
    h.log.appendTurnEnd(h.parentId, {
      id: 't4',
      text: 'ok',
      status: 'done',
      changes: [
        {
          path: join(generated, 'note.md'),
          added: 1,
          removed: 0,
          isNew: true,
          backupPath: null,
          diff: `--- ${join(generated, 'note.md')}\n+++ ${join(generated, 'note.md')}`,
        },
      ],
    })
    h.log.appendTurnStart(h.parentId, 't5', '分叉点之后')
    h.log.appendTurnEnd(h.parentId, {
      id: 't5',
      text: 'ok',
      status: 'done',
      changes: [
        {
          path: join(generated, 'later.md'),
          added: 1,
          removed: 0,
          isNew: true,
          backupPath: null,
        },
      ],
    })
    writeFileSync(join(generated, 'later.md'), 'later')

    await forkSession(
      { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
      { sessionId: h.parentId, fromTurnId: 't4' },
    )

    const targetGenerated = join(h.log.dirFor('copy-1'), 'generated', 'out')
    expect(readFileSync(join(targetGenerated, 'note.md'), 'utf8')).toBe('# hi')
    // 分叉点之后生成的文件与未被引用的文件都不进入分支。
    expect(existsSync(join(targetGenerated, 'later.md'))).toBe(false)
    expect(existsSync(join(targetGenerated, 'unrelated.txt'))).toBe(false)

    // 事件里的路径与 diff 头重映射到新会话生成目录。
    const copied = h.log.readTurns('copy-1')
    const turn4 = copied.find((turn) => turn.id === 't4')
    expect(turn4?.changes[0]?.path).toBe(join(targetGenerated, 'note.md'))
    expect(turn4?.changes[0]?.diff).toContain(targetGenerated)
    expect(turn4?.changes[0]?.diff).not.toContain(generated)
  })

  it('clones the whole conversation when no turn is named', async () => {
    const h = harness()
    seedTurns(h)
    const runtime = fakeRuntime()

    const created = await forkSession(
      { store: h.store, sessionLog: h.log, runtime, newId: () => 'copy-1' },
      { sessionId: h.parentId },
    )

    expect(created.forkedFromTurnId).toBeUndefined()
    // No leaf id: the runtime copies from the transcript's current leaf.
    expect(runtime.calls[0]?.leafId).toBeUndefined()
    expect(h.log.readTurns('copy-1')).toHaveLength(3)
  })

  it('locates a turn logged before leaf ids by user-message index', async () => {
    const h = harness()
    h.log.appendTurnStart(h.parentId, 'old', '问题')
    h.log.appendTurnEnd(h.parentId, {
      id: 'old',
      text: '回答',
      status: 'done',
      changes: [],
    })
    const runtime = fakeRuntime()

    await forkSession(
      { store: h.store, sessionLog: h.log, runtime, newId: () => 'copy-1' },
      { sessionId: h.parentId, fromTurnId: 'old' },
    )

    // One kept turn → copy everything before user message #1 (0-based 1 →
    // the second message), which is Pi's structure for "up to turn 1".
    expect(runtime.calls[0]).toMatchObject({ beforeIndex: 1 })
    expect(runtime.calls[0]?.leafId).toBeUndefined()
    expect(h.log.readTurns('copy-1')).toHaveLength(1)
  })

  it('refuses an unknown turn', async () => {
    const h = harness()
    seedTurns(h)

    await expect(
      forkSession(
        { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
        { sessionId: h.parentId, fromTurnId: 'nope' },
      ),
    ).rejects.toThrow(/^FORK_TARGET_MISSING: /)
  })

  it('refuses while a run or compaction owns the transcript', async () => {
    const h = harness()
    seedTurns(h)

    await expect(
      forkSession(
        {
          store: h.store,
          sessionLog: h.log,
          runtime: fakeRuntime({ status: 'running' }),
          newId: () => 'copy-1',
        },
        { sessionId: h.parentId, fromTurnId: 't1' },
      ),
    ).rejects.toThrow(/^FORK_SESSION_RUNNING: /)
  })

  it('refuses an empty conversation', async () => {
    const h = harness()

    await expect(
      forkSession(
        { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
        { sessionId: h.parentId },
      ),
    ).rejects.toThrow(/^FORK_NO_TRANSCRIPT: /)
  })

  it('cleans the half-written directory when the transcript is missing', async () => {
    const h = harness()
    seedTurns(h)

    await expect(
      forkSession(
        {
          store: h.store,
          sessionLog: h.log,
          runtime: fakeRuntime({ file: '' }),
          newId: () => 'copy-1',
        },
        { sessionId: h.parentId, fromTurnId: 't1' },
      ),
    ).rejects.toThrow(/^FORK_NO_TRANSCRIPT: /)

    expect(existsSync(h.log.dirFor('copy-1'))).toBe(false)
    expect(h.store.getSession('copy-1')).toBeUndefined()
  })

  it('wraps an unexpected copy failure in FORK_COPY_FAILED and rolls the directory back', async () => {
    const h = harness()
    seedTurns(h)
    // Reasoning sidecar replaced by a directory: every read of it fails, and the
    // failure happens after the record could have been created.
    const sidecar = join(h.log.dirFor(h.parentId), 'thinking', 't1.md')
    rmSync(sidecar, { force: true })
    mkdirSync(sidecar, { recursive: true })

    await expect(
      forkSession(
        { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-1' },
        { sessionId: h.parentId, fromTurnId: 't2' },
      ),
    ).rejects.toThrow(/^FORK_COPY_FAILED: /)

    expect(existsSync(h.log.dirFor('copy-1'))).toBe(false)
    expect(h.store.getSession('copy-1')).toBeUndefined()
  })
})

describe('forkTitle', () => {
  it('numbers forks from 1 and keeps counting on the same base title', () => {
    expect(forkTitle('原对话', [])).toBe('原对话 · 分支 1')
    expect(forkTitle('原对话', ['原对话', '原对话 · 分支 1'])).toBe('原对话 · 分支 2')
    // 从分支再分叉：母标题还是「原对话」，不会嵌成「· 分支 · 分支」。
    expect(forkTitle('原对话 · 分支 1', ['原对话', '原对话 · 分支 1'])).toBe('原对话 · 分支 2')
  })

  it('treats legacy unnumbered branches as fork 1 so the next one does not collide', () => {
    expect(forkTitle('原对话', ['原对话 · 分支'])).toBe('原对话 · 分支 2')
  })

  it('counts only titles of the same base, and falls back to 会话 for a blank parent', () => {
    expect(forkTitle('原对话', ['别的对话 · 分支 4', '原对话 · 分支 9 附录'])).toBe('原对话 · 分支 1')
    expect(forkTitle('   ', [])).toBe('会话 · 分支 1')
  })
})

describe('fork title numbering in the session list', () => {
  it('gives each fork of the same parent the next free number', async () => {
    const h = harness()
    seedTurns(h)
    const runtime = fakeRuntime()
    let seq = 0
    const deps = { store: h.store, sessionLog: h.log, runtime, newId: () => `copy-${++seq}` }

    const first = await forkSession(deps, { sessionId: h.parentId })
    const second = await forkSession(deps, { sessionId: h.parentId })
    const nested = await forkSession(deps, { sessionId: first.id })

    expect(first.title).toBe('原对话 · 分支 1')
    expect(second.title).toBe('原对话 · 分支 2')
    expect(nested.title).toBe('原对话 · 分支 3')
  })
})

describe('fork log format', () => {
  it('writes its own format header instead of inheriting the source log', async () => {
    const h = harness()
    seedTurns(h)

    await forkSession(
      { store: h.store, sessionLog: h.log, runtime: fakeRuntime(), newId: () => 'copy-h' },
      { sessionId: h.parentId },
    )

    const copied = readLogLines(h, 'copy-h')
    expect(copied[0]).toMatchObject({ type: 'session/header' })
    expect(copied.filter((event) => event.type === 'session/header')).toHaveLength(1)
    expect(h.log.readSession('copy-h').formatVersion).toBe(SESSION_FORMAT_VERSION)
  })
})
