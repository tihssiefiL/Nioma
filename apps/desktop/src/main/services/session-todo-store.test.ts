import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionTodoStore } from './session-todo-store'

let tempDir: string | null = null

function store(): SessionTodoStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-todo-'))
  return new SessionTodoStore(tempDir)
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('SessionTodoStore', () => {
  it('adds, lists, toggles and removes items per session', () => {
    const todos = store()
    const first = todos.add('s1', '先跑测试')
    todos.add('s1', '再改文档')

    expect(todos.list('s1').map((item) => item.text)).toEqual(['先跑测试', '再改文档'])

    const toggled = todos.toggle('s1', first.id)
    expect(toggled.done).toBe(true)
    expect(todos.list('s1')[0]?.done).toBe(true)

    todos.remove('s1', first.id)
    expect(todos.list('s1').map((item) => item.text)).toEqual(['再改文档'])
  })

  it('keeps sessions isolated and survives reload (persistence)', () => {
    const todos = store()
    todos.add('s-a', 'A 的待办')
    todos.add('s-b', 'B 的待办')

    const reloaded = new SessionTodoStore(tempDir as string)
    expect(reloaded.list('s-a').map((item) => item.text)).toEqual(['A 的待办'])
    expect(reloaded.list('s-b').map((item) => item.text)).toEqual(['B 的待办'])
  })

  it('rejects empty text and unknown ids', () => {
    const todos = store()
    expect(() => todos.add('s1', '   ')).toThrow('待办内容不能为空')
    expect(() => todos.toggle('s1', 'nope')).toThrow('待办条目不存在')
  })

  it('removeSession clears a session list for good', () => {
    const todos = store()
    todos.add('s1', '将被清理')
    todos.removeSession('s1')
    expect(todos.list('s1')).toEqual([])
  })
})
