import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkerTaskStore } from './worker-task-store'

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

const input = { projectId: 'p1', title: '实现登录页', description: '按设计稿实现' }

describe('WorkerTaskStore', () => {
  it('creates queued tasks and persists them', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-worker-task-'))
    const file = join(dir, 'tasks.json')
    const store = new WorkerTaskStore(file)
    const created = store.create(input, 1000)
    expect(created.status).toBe('queued')
    expect(created.attempt).toBe(1)
    expect(created.messages).toEqual([])

    const reloaded = new WorkerTaskStore(file)
    expect(reloaded.get(created.id)?.input.title).toBe('实现登录页')
  })

  it('marks leftover active tasks as interrupted on load', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-worker-task-'))
    const file = join(dir, 'tasks.json')
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        tasks: [
          {
            id: 'wt-1',
            projectId: 'p1',
            input: { ...input, mode: 'write' },
            status: 'running',
            attempt: 1,
            createdAt: 1000,
            startedAt: 2000,
            messages: [],
          },
          {
            id: 'wt-2',
            projectId: 'p1',
            input: { ...input, mode: 'write' },
            status: 'completed',
            attempt: 1,
            createdAt: 500,
            finishedAt: 800,
            messages: [],
          },
        ],
      }),
    )
    const store = new WorkerTaskStore(file)
    const interrupted = store.get('wt-1')
    expect(interrupted?.status).toBe('interrupted')
    expect(interrupted?.error).toContain('重启')
    expect(store.get('wt-2')?.status).toBe('completed')
  })

  it('lists newest first and appends messages without losing others', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-worker-task-'))
    const store = new WorkerTaskStore(join(dir, 'tasks.json'))
    const a = store.create(input, 1000)
    const b = store.create({ ...input, title: '第二个' }, 2000)
    expect(store.list().map((task) => task.id)).toEqual([b.id, a.id])
    store.appendMessage(a.id, { id: 'm1', at: 3000, content: '补充要求', attempt: 2 })
    expect(store.get(a.id)?.messages).toHaveLength(1)
  })
})
