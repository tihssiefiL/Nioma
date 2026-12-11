import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ShellHistoryStore } from './shell-history-store'

let tempRoot: string | null = null

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

function makeStore(): { store: ShellHistoryStore; dir: string } {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-shell-history-'))
  return { store: new ShellHistoryStore(tempRoot), dir: tempRoot }
}

describe('ShellHistoryStore', () => {
  it('returns an empty history for a session that never ran a command', () => {
    const { store } = makeStore()
    expect(store.get('s1')).toEqual({
      sessionId: 's1',
      entries: [],
      truncated: false,
      nextSeq: 1,
    })
  })

  it('numbers commands in execution order and keeps their output apart', () => {
    const { store } = makeStore()
    const first = store.begin('s1', {
      id: 'c1',
      command: 'npm test',
      source: 'bash',
      startedAt: 1_000,
    })
    store.append('s1', 'c1', 'ok 1\n')
    store.end('s1', 'c1', { status: 'ok', exitCode: 0, endedAt: 1_500 })

    const second = store.begin('s1', {
      id: 'c2',
      command: 'pwd',
      source: 'shell',
      startedAt: 2_000,
    })
    store.append('s1', 'c2', '/tmp/demo\n')
    store.end('s1', 'c2', { status: 'ok', exitCode: 0, endedAt: 2_010, cwd: '/tmp/demo' })

    const history = store.get('s1')
    expect(history.entries.map((entry) => entry.seq)).toEqual([1, 2])
    expect(history.entries[0]).toMatchObject({
      command: 'npm test',
      output: 'ok 1\n',
      status: 'ok',
      exitCode: 0,
      source: 'bash',
    })
    expect(history.entries[1]).toMatchObject({
      command: 'pwd',
      output: '/tmp/demo\n',
      cwd: '/tmp/demo',
      source: 'shell',
    })
    expect(second.entry.seq).toBe(2)
    expect(first.entry.seq).toBe(1)
  })

  it('persists records so a new store instance sees them after a restart', () => {
    const { store, dir } = makeStore()
    store.begin('s1', { id: 'c1', command: 'ls', source: 'bash', startedAt: 1 })
    store.append('s1', 'c1', 'a.txt\n')
    store.end('s1', 'c1', { status: 'ok', exitCode: 0, endedAt: 5 })
    store.flush()

    const reopened = new ShellHistoryStore(dir)
    const history = reopened.get('s1')
    expect(history.entries).toHaveLength(1)
    expect(history.entries[0]).toMatchObject({ command: 'ls', output: 'a.txt\n', status: 'ok' })
    // 序号从磁盘恢复，重启后的下一条继续排在第 2 位。
    expect(reopened.begin('s1', { id: 'c2', command: 'pwd', source: 'bash', startedAt: 6 }).entry.seq).toBe(2)
  })

  it('sends late output to the running command instead of inventing a record', () => {
    const { store } = makeStore()
    store.begin('s1', { id: 'c1', command: 'make', source: 'bash', startedAt: 1 })
    // 没有 commandId（或 id 不认识）时落到正在执行的那条上。
    store.append('s1', undefined, 'building\n')
    store.append('s1', 'unknown', 'done\n')

    const history = store.get('s1')
    expect(history.entries).toHaveLength(1)
    expect(history.entries[0]?.output).toBe('building\ndone\n')
  })

  it('creates a placeholder record when output arrives with no command at all', () => {
    const { store } = makeStore()
    store.append('s1', undefined, 'stray\n')
    const history = store.get('s1')
    expect(history.entries).toHaveLength(1)
    expect(history.entries[0]?.output).toBe('stray\n')
  })

  it('treats a corrupted file as no history', () => {
    const { store, dir } = makeStore()
    mkdirSync(join(dir, 's1'), { recursive: true })
    writeFileSync(join(dir, 's1', 'shell.json'), '{not json', 'utf8')
    expect(store.get('s1').entries).toEqual([])
  })

  it('marks an interrupted run as cancelled after a restart', () => {
    const { store, dir } = makeStore()
    store.begin('s1', { id: 'c1', command: 'sleep 600', source: 'shell', startedAt: 1 })
    store.flush()

    // 进程已经不在，重启后不可能还有命令在跑：读侧补成「已中断」。
    const reopened = new ShellHistoryStore(dir)
    expect(reopened.get('s1').entries[0]?.status).toBe('cancelled')
  })

  it('rejects a session id that could escape the sessions directory', () => {
    const { store } = makeStore()
    expect(() => store.get('../evil')).toThrow('会话 ID 无效')
  })
})
