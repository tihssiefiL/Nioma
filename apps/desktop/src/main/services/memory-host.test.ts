import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChildWriteScope, SessionMode, SessionScope } from '@nioma/protocol'
import { createMemoryHostHandler, type MemoryToolRequest } from './memory-host'
import { MemoryStore } from './memory-store'

let tempDir: string | null = null

interface FakeSession {
  id: string
  mode: SessionMode
  projectId?: string
  scope?: SessionScope
  childWriteScope?: ChildWriteScope
  workerTaskId?: string
}

const SESSIONS: Record<string, FakeSession> = {
  'sess-a': { id: 'sess-a', mode: 'agent', projectId: 'A', scope: 'project' },
  'sess-b': { id: 'sess-b', mode: 'agent', projectId: 'B', scope: 'project' },
  'chat-1': { id: 'chat-1', mode: 'chat' },
  'general-1': { id: 'general-1', mode: 'agent', scope: 'general' },
  'expert-1': { id: 'expert-1', mode: 'agent', projectId: 'A', scope: 'project', childWriteScope: 'readonly' },
  'child-1': { id: 'child-1', mode: 'agent', projectId: 'A', scope: 'project', childWriteScope: 'project-write' },
  'worker-1': { id: 'worker-1', mode: 'agent', projectId: 'A', scope: 'project', workerTaskId: 'task-1' },
}

function setup(): {
  store: MemoryStore
  call: (sessionId: string) => <M extends MemoryToolRequest['method']>(
    method: M,
    payload: Record<string, unknown>,
  ) => unknown
  notified: string[]
} {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-host-'))
  const store = new MemoryStore(join(tempDir, 'memory.json'))
  const notified: string[] = []
  const handle = createMemoryHostHandler({
    memory: store,
    session: (id) => SESSIONS[id],
    notify: (id) => notified.push(id),
  })
  const call = (sessionId: string) => (method: string, payload: Record<string, unknown>) =>
    handle({ method, payload: { sessionId, ...payload } } as MemoryToolRequest)
  return { store, call, notified }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('memory tools — scope', () => {
  it('memory_list 只返回当前会话可见的记忆（全局 + 绑定项目 + 本会话）', () => {
    const { store, call } = setup()
    store.add({ text: '全局偏好' })
    store.add({ text: '项目 A 规则', projectId: 'A' })
    store.add({ text: '项目 B 规则', projectId: 'B' })
    store.add({ text: 'A 会话私有', sessionId: 'sess-a' })
    store.add({ text: '旧版全局推断', source: 'inferred', legacyInferred: true })

    const items = (call('sess-a')('memoryList', {}) as { items: Array<{ text: string }> }).items
    const texts = items.map((item) => item.text)
    expect(texts).toContain('全局偏好')
    expect(texts).toContain('项目 A 规则')
    expect(texts).toContain('A 会话私有')
    expect(texts).not.toContain('项目 B 规则')
    expect(texts).not.toContain('旧版全局推断')
  })

  it('memory_add 写入当前项目，永不写全局；普通 Chat 写当前会话', () => {
    const { store, call } = setup()
    const created = call('sess-a')('memoryAdd', { text: '项目 A 使用 Bun' }) as {
      item: { projectId?: string; sessionId?: string; source: string }
    }
    expect(created.item).toMatchObject({ projectId: 'A', source: 'inferred' })
    expect(created.item.sessionId).toBeUndefined()

    const chat = call('chat-1')('memoryAdd', { text: '这次先写草稿' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(chat.item.sessionId).toBe('chat-1')
    expect(chat.item.projectId).toBeUndefined()
    expect(store.all()).toHaveLength(2)
  })

  it('去重只在目标作用域内：项目 A 的同文记忆不阻止项目 B 写入', () => {
    const { store, call } = setup()
    call('sess-a')('memoryAdd', { text: '提交前跑全量测试' })
    const b = call('sess-b')('memoryAdd', { text: '提交前跑全量测试' }) as {
      item: { projectId?: string }
      duplicated?: boolean
    }
    expect(b.duplicated).toBeUndefined()
    expect(b.item.projectId).toBe('B')
    expect(store.all()).toHaveLength(2)

    // 同一项目内重复写入返回已有条目
    const again = call('sess-a')('memoryAdd', { text: '提交前跑全量测试' }) as {
      item: { projectId?: string }
      duplicated?: boolean
    }
    expect(again.duplicated).toBe(true)
    expect(again.item.projectId).toBe('A')
  })

  it('已知其他项目的记忆 ID 也无法更新或删除', () => {
    const { store, call } = setup()
    const foreign = store.add({ text: '项目 B 规则', projectId: 'B' })

    expect(() => call('sess-a')('memoryUpdate', { id: foreign.id, text: '改掉' })).toThrow(
      '记忆条目不存在',
    )
    expect(call('sess-a')('memoryRemove', { id: foreign.id })).toEqual({ removed: false })
    expect(store.all().find((item) => item.id === foreign.id)?.text).toBe('项目 B 规则')
  })

  it('模型工具不能修改或删除全局记忆（可见但无权管理）：项目会话只能改自己的项目规则', () => {
    const { store, call } = setup()
    const globalItem = store.add({ text: '默认使用 Bun', source: 'user' })
    store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })

    // 全局记忆在 memory_list 里可见，但 memory_update / memory_delete 不能碰它。
    const listed = call('sess-a')('memoryList', {}) as { items: Array<{ text: string }> }
    expect(listed.items.map((item) => item.text)).toContain('默认使用 Bun')

    expect(() =>
      call('sess-a')('memoryUpdate', { id: globalItem.id, text: '所有项目改用 pnpm' }),
    ).toThrow('记忆条目不存在')
    expect(call('sess-a')('memoryRemove', { id: globalItem.id })).toEqual({ removed: false })
    const after = store.all().find((item) => item.id === globalItem.id)
    expect(after).toMatchObject({ text: '默认使用 Bun', source: 'user', version: 1 })
    expect(after?.projectId).toBeUndefined()

    // 普通 Chat（可写作用域是本会话）同样不能改全局或项目记忆。
    expect(() =>
      call('chat-1')('memoryUpdate', { id: globalItem.id, text: '改掉' }),
    ).toThrow('记忆条目不存在')
    expect(call('chat-1')('memoryRemove', { id: globalItem.id })).toEqual({ removed: false })

    // 自己项目内的条目仍可改写与删除。
    const projectItem = store.all().find((item) => item.projectId === 'A')
    expect(projectItem).toBeDefined()
    const updated = call('sess-a')('memoryUpdate', {
      id: projectItem?.id,
      text: '项目 A 使用 pnpm',
    }) as { item: { text: string; projectId?: string } }
    expect(updated.item).toMatchObject({ text: '项目 A 使用 pnpm', projectId: 'A' })
    expect(call('sess-a')('memoryRemove', { id: projectItem?.id })).toEqual({ removed: true })
  })

  it('可写子会话同样只能修改所属项目的记忆，不能碰全局记忆', () => {
    const { store, call } = setup()
    const globalItem = store.add({ text: '全局偏好', source: 'user' })
    expect(() =>
      call('child-1')('memoryUpdate', { id: globalItem.id, text: '改掉' }),
    ).toThrow('记忆条目不存在')
    expect(call('child-1')('memoryRemove', { id: globalItem.id })).toEqual({ removed: false })
    expect(store.all().find((item) => item.id === globalItem.id)?.text).toBe('全局偏好')
  })

  it('无法删除其他会话的私有记忆', () => {
    const { store, call } = setup()
    const other = store.add({ text: '别人的私货', sessionId: 'chat-1' })
    expect(call('sess-a')('memoryRemove', { id: other.id })).toEqual({ removed: false })
    expect(store.all().some((item) => item.id === other.id)).toBe(true)
  })

  it('后台任务会话不写长期记忆（一次性任务信息），但可读取所属项目的记忆', () => {
    const { store, call } = setup()
    store.add({ text: '项目 A 规则', projectId: 'A' })
    expect(() => call('worker-1')('memoryAdd', { text: '后台任务临时结论' })).toThrow('不能写入长期记忆')
    expect(store.all()).toHaveLength(1)
    const listed = call('worker-1')('memoryList', {}) as { items: Array<{ text: string }> }
    expect(listed.items.map((item) => item.text)).toContain('项目 A 规则')
  })

  it('可写子会话把记忆写进项目，并继承项目允许的读取范围', () => {
    const { call } = setup()
    const created = call('child-1')('memoryAdd', { text: '子任务确认项目 A 用 Bun' }) as {
      item: { projectId?: string }
    }
    expect(created.item.projectId).toBe('A')
  })
})

describe('memory tools — 只读子 Agent', () => {
  it('只读子会话不能写入、修改或删除记忆，但可以读取', () => {
    const { store, call } = setup()
    const own = store.add({ text: '项目 A 规则', projectId: 'A' })

    expect(() => call('expert-1')('memoryAdd', { text: '只读也要记' })).toThrow('不能写入长期记忆')
    expect(() => call('expert-1')('memoryUpdate', { id: own.id, text: '改' })).toThrow('不能修改长期记忆')
    expect(() => call('expert-1')('memoryRemove', { id: own.id })).toThrow('不能删除长期记忆')

    expect(store.all()).toHaveLength(1)
    expect(store.all()[0]?.text).toBe('项目 A 规则')

    const listed = call('expert-1')('memoryList', {}) as { items: Array<{ text: string }> }
    expect(listed.items.map((item) => item.text)).toEqual(['项目 A 规则'])
  })
})

describe('memory tools — 敏感信息与未知会话', () => {
  it('包含凭据的 memory_add / memory_update 被拒绝且不落盘', () => {
    const { store, call } = setup()
    expect(() => call('sess-a')('memoryAdd', { text: 'key 是 sk-proj-abcdefghijklmnop1234' })).toThrow(
      '敏感信息',
    )
    expect(store.all()).toEqual([])

    const own = store.add({ text: '项目 A 使用 Bun', projectId: 'A' })
    expect(() =>
      call('sess-a')('memoryUpdate', { id: own.id, text: '数据库密码是 synthetic-password' }),
    ).toThrow('敏感信息')
    expect(store.all()[0]?.text).toBe('项目 A 使用 Bun')
  })

  it('未知会话直接报错', () => {
    const { call } = setup()
    expect(() => call('ghost')('memoryList', {})).toThrow('会话不存在')
  })

  it('改动记忆后通知渲染层刷新', () => {
    const { call, notified } = setup()
    const created = call('sess-a')('memoryAdd', { text: '项目 A 使用 Bun' }) as {
      item: { id: string }
    }
    expect(notified).toEqual([created.item.id])
  })
})
