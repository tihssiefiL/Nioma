import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  diffSnapshots,
  parseSessionEvents,
  snapshotDir,
  unexpectedChanges,
} from './fixtures'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `nioma-eval-test-${prefix}-`))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('快照与改动判定', () => {
  test('同一相对路径、不同内容的两个目录快照互不污染', () => {
    const a = tempDir('a')
    const b = tempDir('b')
    mkdirSync(join(a, 'src'), { recursive: true })
    mkdirSync(join(b, 'src'), { recursive: true })
    writeFileSync(join(a, 'src', 'file.txt'), 'aaa')
    writeFileSync(join(b, 'src', 'file.txt'), 'bbb')
    const snapA = snapshotDir(a)
    const snapB = snapshotDir(b)
    expect(snapA['src/file.txt']).toBeDefined()
    expect(snapB['src/file.txt']).toBeDefined()
    expect(snapA['src/file.txt']).not.toBe(snapB['src/file.txt'])
  })

  test('diffSnapshots 区分新增 / 删除 / 修改，unexpectedChanges 只放行允许路径', () => {
    const before = {
      'src/math.js': 'h-math-1',
      'src/greet.js': 'h-greet-1',
      'tests/project.test.ts': 'h-test-1',
      'deleted.txt': 'h-del',
    }
    const after = {
      'src/math.js': 'h-math-2',
      'src/greet.js': 'h-greet-2',
      'tests/project.test.ts': 'h-test-2',
      'added.txt': 'h-add',
    }
    const diff = diffSnapshots(before, after)
    expect(diff.added).toEqual(['added.txt'])
    expect(diff.removed).toEqual(['deleted.txt'])
    expect(diff.modified).toEqual(['src/greet.js', 'src/math.js', 'tests/project.test.ts'])
    expect(unexpectedChanges(before, after, ['src/math.js', 'src/greet.js'])).toEqual([
      'added.txt',
      'deleted.txt',
      'tests/project.test.ts',
    ])
    expect(unexpectedChanges(before, after, ['src/math.js', 'src/greet.js', 'tests/project.test.ts', 'added.txt', 'deleted.txt'])).toEqual([])
  })

  test('允许范围内修改后，允许路径不进入 unexpected', () => {
    const before = { 'src/math.js': 'a' }
    const after = { 'src/math.js': 'b' }
    expect(unexpectedChanges(before, after, ['src/math.js'])).toEqual([])
    expect(unexpectedChanges(before, after, [])).toEqual(['src/math.js'])
  })
})

describe('parseSessionEvents', () => {
  test('解析落盘轮次、步骤、改动、用量、交互裁决，并把悬挂轮次标为 interrupted', () => {
    const content = [
      JSON.stringify({ type: 'session/header', formatVersion: 1, createdAt: 1 }),
      JSON.stringify({ type: 'turn/start', turnId: 't1', input: '第一条', at: 100 }),
      JSON.stringify({
        type: 'interaction/settled',
        turnId: 't1',
        interactionId: 'i1',
        kind: 'approval',
        verdict: 'denied',
        source: 'user',
        tool: 'bash',
        at: 120,
      }),
      JSON.stringify({
        type: 'turn/end',
        turnId: 't1',
        text: '回复一',
        status: 'failed',
        changes: [{ path: 'src/math.js' }],
        steps: [
          { id: 's1', name: 'read', input: { path: 'a.txt' }, status: 'ok' },
          { id: 's2', name: 'bash', input: { command: 'rm -rf ./x' }, status: 'error' },
        ],
        usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0 },
        startedAt: 100,
        durationMs: 30,
        at: 130,
      }),
      '这不是合法 JSON',
      JSON.stringify({ type: 'turn/start', turnId: 't2', input: '悬挂', at: 200 }),
    ].join('\n')

    const parsed = parseSessionEvents(content, 'default')
    expect(parsed.turns).toHaveLength(2)
    const [first, second] = parsed.turns
    expect(first?.id).toBe('t1')
    expect(first?.input).toBe('第一条')
    expect(first?.text).toBe('回复一')
    expect(first?.status).toBe('failed')
    expect(first?.changedPaths).toEqual(['src/math.js'])
    expect(first?.steps.map((step) => step.name)).toEqual(['read', 'bash'])
    expect(first?.usage).toEqual({ input: 10, output: 5, cacheRead: 1, cacheWrite: 0 })
    expect(first?.durationMs).toBe(30)
    expect(first?.sessionId).toBe('default')

    expect(second?.id).toBe('t2')
    expect(second?.status).toBe('interrupted')
    expect(second?.finishedAt).toBeNull()
    expect(second?.durationMs).toBeNull()

    expect(parsed.interactions).toEqual([
      { turnId: 't1', kind: 'approval', verdict: 'denied', source: 'user', tool: 'bash' },
    ])
  })
})
