import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostRequest } from '@nioma/protocol'
import { MemoryStore } from '../services/memory-store'
import { ProjectSessionStore } from '../services/project-session-store'
import { ProjectTodoStore } from '../services/project-todo-store'
import { SessionTaskStore } from '../services/session-task-store'
import { createHeadlessAgentHostHandler } from './headless-agent-host'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-headless-agent-host-'))
  const projectRoot = join(tempDir, 'project')
  mkdirSync(projectRoot)
  const store = new ProjectSessionStore(join(tempDir, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const session = store.createSession({
    projectId: project.id,
    title: 'Agent 会话',
    channelId: 'ch-1',
    modelId: 'm-1',
  })
  const memoryStore = new MemoryStore(join(tempDir, 'memory.json'))
  const todoStore = new ProjectTodoStore(join(tempDir, 'todos.json'), join(tempDir, 'sessions'))
  const taskStore = new SessionTaskStore(join(tempDir, 'sessions'))
  const onMemoryChanged = vi.fn()
  const onTodosChanged = vi.fn()
  const onTasksChanged = vi.fn()
  const handler = createHeadlessAgentHostHandler({
    store,
    memoryStore,
    todoStore,
    taskStore,
    onMemoryChanged,
    onTodosChanged,
    onTasksChanged,
  })
  return {
    store,
    project,
    session,
    memoryStore,
    todoStore,
    taskStore,
    handler,
    onMemoryChanged,
    onTodosChanged,
    onTasksChanged,
  }
}

describe('createHeadlessAgentHostHandler', () => {
  it('allows memory, todo and task host requests and emits change callbacks', () => {
    const ctx = setup()
    const addedMemory = ctx.handler({
      kind: 'request',
      id: 'mem-1',
      method: 'memoryAdd',
      payload: { sessionId: ctx.session.id, text: '记住深色模式' },
    } as HostRequest) as { item?: { id: string; text: string } }
    expect(addedMemory.item?.text).toContain('记住深色模式')
    expect(ctx.onMemoryChanged).toHaveBeenCalled()
    const memoryList = ctx.handler({
      kind: 'request',
      id: 'mem-2',
      method: 'memoryList',
      payload: { sessionId: ctx.session.id },
    } as HostRequest) as { items: Array<{ text: string }> }
    expect(memoryList.items.some((item) => item.text.includes('记住深色模式'))).toBe(true)

    const addedTodo = ctx.handler({
      kind: 'request',
      id: 'todo-1',
      method: 'todoAdd',
      payload: { sessionId: ctx.session.id, text: '跟进 Headless' },
    } as HostRequest) as { item: { id: string; projectId?: string } }
    expect(addedTodo.item.projectId).toBe(ctx.project.id)
    const toggled = ctx.handler({
      kind: 'request',
      id: 'todo-2',
      method: 'todoToggle',
      payload: { sessionId: ctx.session.id, id: addedTodo.item.id },
    } as HostRequest) as { item: { done: boolean } }
    expect(toggled.item.done).toBe(true)
    const todos = ctx.handler({
      kind: 'request',
      id: 'todo-3',
      method: 'todoList',
      payload: { sessionId: ctx.session.id },
    } as HostRequest) as { items: Array<{ id: string }> }
    expect(todos.items.some((item) => item.id === addedTodo.item.id)).toBe(true)
    expect(ctx.onTodosChanged).toHaveBeenCalled()

    const plan = ctx.handler({
      kind: 'request',
      id: 'task-1',
      method: 'taskPlan',
      payload: { sessionId: ctx.session.id, steps: ['第一步', '第二步'], goal: 'H2-2' },
    } as HostRequest) as { items: Array<{ id: string; status: string }> }
    expect(plan.items).toHaveLength(2)
    const updated = ctx.handler({
      kind: 'request',
      id: 'task-2',
      method: 'taskSetStatus',
      payload: { sessionId: ctx.session.id, id: plan.items[0]!.id, status: 'completed' },
    } as HostRequest) as { item: { status: string } }
    expect(updated.item.status).toBe('completed')
    const listed = ctx.handler({
      kind: 'request',
      id: 'task-3',
      method: 'taskList',
      payload: { sessionId: ctx.session.id },
    } as HostRequest) as { items: Array<{ id: string }> }
    expect(listed.items).toHaveLength(2)
    expect(ctx.onTasksChanged).toHaveBeenCalled()
    const cleared = ctx.handler({
      kind: 'request',
      id: 'task-4',
      method: 'taskClear',
      payload: { sessionId: ctx.session.id },
    } as HostRequest) as { removed: number }
    expect(cleared.removed).toBe(2)
  })

  it('rejects interactive/browser/system host methods explicitly in headless mode', () => {
    const ctx = setup()
    const blocked = [
      { method: 'pageOpen', payload: { sessionId: ctx.session.id, url: 'https://example.com' } },
      { method: 'approval', payload: { sessionId: ctx.session.id } },
      { method: 'askUser', payload: { sessionId: ctx.session.id } },
      { method: 'systemOperation', payload: { sessionId: ctx.session.id } },
      { method: 'delegateAgents', payload: { sessionId: ctx.session.id } },
    ]
    for (const request of blocked) {
      expect(() => ctx.handler({ kind: 'request', id: 'x', ...request } as unknown as HostRequest))
        .toThrow(/Headless 模式暂不支持 Host 方法/)
    }
  })
  it('checks projectWriteCheck against current project write grants', () => {
    const ctx = setup()
    const agentSession = ctx.store.createSession({
      projectId: ctx.project.id,
      title: 'Agent 写会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    })
    const inside = join(ctx.project.root, 'write.txt')
    expect(ctx.handler({
      kind: 'request',
      id: 'pw-1',
      method: 'projectWriteCheck',
      payload: { sessionId: agentSession.id, operation: 'write', paths: [inside] },
    } as unknown as HostRequest)).toEqual({ allowed: true })
    expect(ctx.handler({
      kind: 'request',
      id: 'pw-2',
      method: 'projectWriteCheck',
      payload: { sessionId: agentSession.id, operation: 'write', paths: ['/tmp/outside-write.txt'] },
    } as unknown as HostRequest)).toMatchObject({ allowed: false })
    // Chat 会话没有工具与写入授权。
    const chatSession = ctx.store.createSession({
      projectId: ctx.project.id,
      title: 'Chat 会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'chat',
    })
    expect(ctx.handler({
      kind: 'request',
      id: 'pw-3',
      method: 'projectWriteCheck',
      payload: { sessionId: chatSession.id, operation: 'write', paths: [inside] },
    } as unknown as HostRequest)).toMatchObject({ allowed: false })
  })

})
