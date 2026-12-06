import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ProjectTodoStore } from './project-todo-store'

let tempDir: string | null = null

function paths(): { store: string; sessions: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-todos-'))
  return { store: join(tempDir, 'todos.json'), sessions: join(tempDir, 'sessions') }
}

function store(): ProjectTodoStore {
  const { store: storePath, sessions } = paths()
  return new ProjectTodoStore(storePath, sessions)
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('ProjectTodoStore', () => {
  it('adds, lists, toggles and removes items within one project', () => {
    const todos = store()
    const first = todos.add('p1', '先跑测试')
    todos.add('p1', '再改文档')

    expect(todos.list('p1').map((item) => item.text)).toEqual(['先跑测试', '再改文档'])

    expect(todos.toggle('p1', first.id).done).toBe(true)
    expect(todos.list('p1')[0]?.done).toBe(true)

    todos.remove('p1', first.id)
    expect(todos.list('p1').map((item) => item.text)).toEqual(['再改文档'])
  })

  it('keeps projects isolated and survives reload (persistence)', () => {
    const { store: storePath, sessions } = paths()
    const todos = new ProjectTodoStore(storePath, sessions)
    todos.add('p-a', 'A 的待办')
    todos.add('p-b', 'B 的待办')
    todos.add(undefined, '无项目的待办')

    const reloaded = new ProjectTodoStore(storePath, sessions)
    expect(reloaded.list('p-a').map((item) => item.text)).toEqual(['A 的待办'])
    expect(reloaded.list('p-b').map((item) => item.text)).toEqual(['B 的待办'])
    expect(reloaded.list(undefined).map((item) => item.text)).toEqual(['无项目的待办'])
  })

  it('rejects empty text, and refuses to touch another project’s item', () => {
    const todos = store()
    expect(() => todos.add('p1', '   ')).toThrow('待办内容不能为空')

    const item = todos.add('p1', '属于 p1')
    expect(() => todos.toggle('p2', item.id)).toThrow('待办条目不存在')
    expect(() => todos.remove('p2', item.id)).toThrow('待办条目不存在')
    expect(todos.list('p1')).toHaveLength(1)
  })

  it('migrates a legacy session todo.json into the project bucket once', () => {
    const { store: storePath, sessions } = paths()
    const legacyDir = join(sessions, 's1')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(
      join(legacyDir, 'todo.json'),
      JSON.stringify({
        version: 1,
        items: [
          { id: 'old-1', text: '旧待办', done: false, createdAt: 1, updatedAt: 1 },
        ],
      }),
      'utf8',
    )

    const todos = new ProjectTodoStore(storePath, sessions)
    expect(todos.migrateSession('s1', 'p1')).toBe(1)
    expect(todos.list('p1').map((item) => item.text)).toEqual(['旧待办'])

    // The legacy file is drained and a second pass adds nothing.
    expect(JSON.parse(readFileSync(join(legacyDir, 'todo.json'), 'utf8')).items).toEqual([])
    expect(todos.migrateSession('s1', 'p1')).toBe(0)
    expect(todos.list('p1')).toHaveLength(1)
  })

  it('migrates chat sessions into the unscoped bucket', () => {
    const { store: storePath, sessions } = paths()
    const legacyDir = join(sessions, 'chat-1')
    mkdirSync(legacyDir, { recursive: true })
    writeFileSync(
      join(legacyDir, 'todo.json'),
      JSON.stringify({
        version: 1,
        items: [{ id: 'old-2', text: '聊天里的待办', done: true, createdAt: 2, updatedAt: 2 }],
      }),
      'utf8',
    )

    const todos = new ProjectTodoStore(storePath, sessions)
    expect(todos.migrateSession('chat-1', undefined)).toBe(1)
    expect(todos.list(undefined).map((item) => item.text)).toEqual(['聊天里的待办'])
  })

  it('ignores a session that never had a todo file', () => {
    const todos = store()
    expect(todos.migrateSession('missing', 'p1')).toBe(0)
  })
})
