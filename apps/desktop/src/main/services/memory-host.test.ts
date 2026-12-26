import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ChildWriteScope, SessionMode, SessionScope } from '@nioma/protocol'
import { createMemoryHostHandler, type MemoryToolRequest } from './memory-host'
import { recordInferredMemories } from './memory-inference'
import { deriveTurnMemoryCeiling, MemoryTurnScopes } from './memory-turn-policy'
import { viewerOfSession } from './memory-scope'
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

function setup(options?: {
  maxEntries?: number
  ttlMs?: number
  now?: () => number
}): {
  store: MemoryStore
  call: (sessionId: string) => <M extends MemoryToolRequest['method']>(
    method: M,
    payload: Record<string, unknown>,
  ) => unknown
  notified: string[]
  scopes: MemoryTurnScopes
  path: string
} {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-host-'))
  const path = join(tempDir, 'memory.json')
  const store = new MemoryStore(path)
  const notified: string[] = []
  const scopes = new MemoryTurnScopes(options)
  const handle = createMemoryHostHandler({
    memory: store,
    session: (id) => SESSIONS[id],
    notify: (id) => notified.push(id),
    resolveRun: (sessionId, runId) => scopes.resolve(sessionId, runId),
  })
  const call = (sessionId: string) => (method: string, payload: Record<string, unknown>) =>
    handle({ method, payload: { sessionId, ...payload } } as MemoryToolRequest)
  return { store, call, notified, scopes, path }
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

/** 权限拒绝前后对比：原始记忆文件内容、条目数、版本号、更新时间。 */
function snapshot(store: MemoryStore, path: string) {
  return {
    file: existsSync(path) ? readFileSync(path, 'utf8') : null,
    items: store.all().map((item) => ({
      id: item.id,
      text: item.text,
      version: item.version,
      updatedAt: item.updatedAt,
      projectId: item.projectId,
      sessionId: item.sessionId,
    })),
  }
}

type CallFn = ReturnType<typeof setup>['call']

function callWithRun(
  call: CallFn,
  sessionId: string,
  runId: string,
  method: 'memoryAdd' | 'memoryUpdate' | 'memoryRemove',
  payload: Record<string, unknown>,
): unknown {
  return call(sessionId)(method as never, { ...payload, runId })
}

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

describe('memory tools — 第四轮 P0 复现：模型 memory_add 不得扩大自动推断的会话限定', () => {
  it('session-only tool replay：会话私有的推断记忆不被 memory_add 扩大为项目记忆', () => {
    const { store, call } = setup()
    const text = '仅本会话使用中文回复'

    recordInferredMemories(store, `记住：${text}`, { projectId: 'A', sessionId: 'sess-a' })
    expect(store.all()[0]?.sessionId).toBe('sess-a')
    expect(store.all()[0]?.projectId).toBeUndefined()

    call('sess-a')('memoryAdd', { text })

    // 同项目另一个会话（child-1）不应看到这条仅本会话的记忆
    expect(call('child-1')('memoryList', {})).toEqual({ items: [] })
    // 也不能生成任何项目级条目
    expect(store.all().every((item) => item.projectId === undefined)).toBe(true)
    expect(store.all().every((item) => item.sessionId === 'sess-a')).toBe(true)
  })
})

describe('memory tools — 第四轮 P0：写入上限与自动推断共享同一授权边界', () => {
  const VIEW_A = { projectId: 'A', sessionId: 'sess-a' }

  function addWithRun(
    call: ReturnType<typeof setup>['call'],
    sessionId: string,
    runId: string,
    method: string,
    payload: Record<string, unknown>,
  ): unknown {
    return call(sessionId)(method as never, { ...payload, runId })
  }

  it('模型重复写入时省略「仅本会话」限定词：不扩大作用域、不重复新建、不增加版本', () => {
    const { store, call, scopes, notified } = setup()
    recordInferredMemories(store, '记住：仅本会话使用中文回复', VIEW_A)
    const before = store.all()
    expect(before).toHaveLength(1)
    expect(notified).toEqual([])

    const text = '使用中文回复'
    const ceiling = deriveTurnMemoryCeiling('记住：仅本会话使用中文回复', VIEW_A)
    expect(ceiling).toBe('session')
    scopes.register('sess-a', 'run-1', ceiling)

    const result = addWithRun(call, 'sess-a', 'run-1', 'memoryAdd', { text }) as {
      item: { text: string; projectId?: string; sessionId?: string; version: number; id: string }
      duplicated?: boolean
    }
    expect(result.duplicated).toBe(true)
    expect(result.item.id).toBe(before[0]?.id)
    expect(result.item.version).toBe(1)
    expect(result.item.sessionId).toBe('sess-a')
    expect(result.item.projectId).toBeUndefined()
    // 没有新增、没有版本变化、没有再次通知渲染层
    expect(store.all()).toHaveLength(1)
    expect(store.all()[0]).toMatchObject({ version: 1, sessionId: 'sess-a' })
    expect(notified).toEqual([])
    // 同项目另一个会话与项目 B 都看不到
    expect(addWithRun(call, 'child-1', 'run-child', 'memoryList', {})).toEqual({ items: [] })
    expect((call('sess-b')('memoryList', {}) as { items: unknown[] }).items).toEqual([])
  })

  it('模型使用同义改写（仍属会话限定）：只写当前会话，不进入项目或其他会话', () => {
    const { store, call, scopes } = setup()
    recordInferredMemories(store, '记住：仅本会话使用中文回复', VIEW_A)
    scopes.register('sess-a', 'run-1', deriveTurnMemoryCeiling('记住：仅本会话使用中文回复', VIEW_A))

    const result = addWithRun(call, 'sess-a', 'run-1', 'memoryAdd', {
      text: '中文回答就好，别用英文',
    }) as { item: { sessionId?: string; projectId?: string } }
    expect(result.item.sessionId).toBe('sess-a')
    expect(result.item.projectId).toBeUndefined()
    expect(store.all().every((item) => item.sessionId === 'sess-a' && !item.projectId)).toBe(true)
    expect(addWithRun(call, 'child-1', 'run-child', 'memoryList', {})).toEqual({ items: [] })
    expect((call('sess-b')('memoryList', {}) as { items: unknown[] }).items).toEqual([])
  })

  it('同项目两个会话分别运行：会话级上限互不污染，项目级会话仍可写项目', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-a', deriveTurnMemoryCeiling('记住：仅本会话使用中文回复', VIEW_A))
    scopes.register('sess-b', 'run-b', deriveTurnMemoryCeiling('记住：项目使用 Bun', { projectId: 'B', sessionId: 'sess-b' }))

    const a = addWithRun(call, 'sess-a', 'run-a', 'memoryAdd', { text: '使用中文回复' }) as {
      item: { sessionId?: string; projectId?: string }
    }
    const b = addWithRun(call, 'sess-b', 'run-b', 'memoryAdd', { text: '项目 B 使用 Bun' }) as {
      item: { sessionId?: string; projectId?: string }
    }
    expect(a.item.sessionId).toBe('sess-a')
    expect(a.item.projectId).toBeUndefined()
    expect(b.item.projectId).toBe('B')
    expect(b.item.sessionId).toBeUndefined()
    const textsA = (call('sess-a')('memoryList', {}) as { items: Array<{ text: string }> }).items.map(
      (item) => item.text,
    )
    expect(textsA).not.toContain('项目 B 使用 Bun')
    const textsB = (call('sess-b')('memoryList', {}) as { items: Array<{ text: string }> }).items.map(
      (item) => item.text,
    )
    expect(textsB).not.toContain('使用中文回复')
  })

  it('本轮临时要求与用户明确禁止保存：模型再次 memory_add 被拒绝且不落盘', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-temp', deriveTurnMemoryCeiling('记住：仅本轮使用英文', VIEW_A))
    scopes.register('sess-a', 'run-deny', deriveTurnMemoryCeiling('不要记住这个，不需要保存到长期记忆', VIEW_A))

    expect(() => addWithRun(call, 'sess-a', 'run-temp', 'memoryAdd', { text: '使用英文' })).toThrow(
      '不保存长期记忆',
    )
    expect(() => addWithRun(call, 'sess-a', 'run-deny', 'memoryAdd', { text: '使用英文' })).toThrow(
      '不保存长期记忆',
    )
    // 模型换一种说法也不行：本轮上限是 deny
    expect(() => addWithRun(call, 'sess-a', 'run-deny', 'memoryAdd', { text: '用户偏好短回复' })).toThrow(
      '不保存长期记忆',
    )
    expect(store.all()).toEqual([])
  })

  it('项目规则正常 memory_add 仍写入当前项目；自动推断已保存同规则时不重复创建', () => {
    const { store, call, scopes } = setup()
    const input = '记住：仅项目 A 使用 Bun'
    expect(deriveTurnMemoryCeiling(input, VIEW_A)).toBe('project')
    recordInferredMemories(store, input, VIEW_A)
    expect(store.all()).toHaveLength(1)
    const inferred = store.all()[0]

    scopes.register('sess-a', 'run-p', 'project')
    const duplicate = addWithRun(call, 'sess-a', 'run-p', 'memoryAdd', { text: '仅项目 A 使用 Bun' }) as {
      item: { id: string; projectId?: string; version: number }
      duplicated?: boolean
    }
    expect(duplicate.duplicated).toBe(true)
    expect(duplicate.item.id).toBe(inferred?.id)
    expect(duplicate.item.version).toBe(1)
    expect(duplicate.item.projectId).toBe('A')
    expect(store.all()).toHaveLength(1)

    const fresh = addWithRun(call, 'sess-a', 'run-p', 'memoryAdd', { text: '提交前必须跑全量测试' }) as {
      item: { id: string; projectId?: string; sessionId?: string }
    }
    expect(fresh.item.projectId).toBe('A')
    expect(fresh.item.sessionId).toBeUndefined()
  })

  it('memory_update / memory_delete 不能越出本轮上限（会话限定时不能改删项目条目）', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-s', 'session')
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const globalItem = store.add({ text: '默认使用 Bun', source: 'user' })
    scopes.register('sess-a', 'run-p', 'project')

    expect(() =>
      addWithRun(call, 'sess-a', 'run-s', 'memoryUpdate', { id: projectItem.id, text: '改成 pnpm' }),
    ).toThrow('记忆条目不存在')
    expect(addWithRun(call, 'sess-a', 'run-s', 'memoryRemove', { id: projectItem.id })).toEqual({
      removed: false,
    })
    // delete + add 不能绕出授权：删除失败，新增只能落会话
    const added = addWithRun(call, 'sess-a', 'run-s', 'memoryAdd', { text: '项目 A 改用 pnpm' }) as {
      item: { sessionId?: string; projectId?: string }
    }
    expect(added.item.sessionId).toBe('sess-a')
    expect(added.item.projectId).toBeUndefined()
    // 会话限定时也不能改全局；项目限定时同样不能改全局
    expect(() =>
      addWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', { id: globalItem.id, text: '改成 pnpm' }),
    ).toThrow('记忆条目不存在')
    expect(addWithRun(call, 'sess-a', 'run-p', 'memoryRemove', { id: globalItem.id })).toEqual({
      removed: false,
    })
    expect(store.all().find((item) => item.id === projectItem.id)?.text).toBe('项目 A 使用 Bun')
    expect(store.all().find((item) => item.id === globalItem.id)).toMatchObject({
      text: '默认使用 Bun',
      version: 1,
    })
  })

  it('memory_update 新文本声明更窄作用域（仅本会话）时拒绝改写项目条目，原条目不变', () => {
    const { store, call, scopes, notified, path } = setup()
    scopes.register('sess-a', 'run-p', 'project')
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const beforeFile = readFileSync(path, 'utf8')

    expect(() =>
      addWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: projectItem.id,
        text: '仅本会话使用中文回复',
      }),
    ).toThrow('记忆条目不存在')
    // 拒绝无任何副作用：文件内容、条目版本/更新时间、通知次数都不变
    expect(readFileSync(path, 'utf8')).toBe(beforeFile)
    expect(store.all().find((item) => item.id === projectItem.id)).toMatchObject({
      text: '项目 A 使用 Bun',
      version: 1,
      updatedAt: projectItem.updatedAt,
      projectId: 'A',
    })
    expect(notified).toEqual([])

    // 合法的同作用域（项目）更新仍正常：作用域不随改写改变
    const updated = addWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
      id: projectItem.id,
      text: '项目 A 改用 pnpm',
    }) as { item: { text: string; projectId?: string; sessionId?: string; version: number } }
    expect(updated.item).toMatchObject({ text: '项目 A 改用 pnpm', projectId: 'A', version: 2 })
    expect(updated.item.sessionId).toBeUndefined()

    // 会话限定的本轮（run-s）仍不能改项目条目
    scopes.register('sess-a', 'run-s', 'session')
    expect(() =>
      addWithRun(call, 'sess-a', 'run-s', 'memoryUpdate', { id: projectItem.id, text: '又改一次' }),
    ).toThrow('记忆条目不存在')
  })

  it('同一会话连续两轮：按新 runId 切换上限，旧 runId 不残留；活跃运行中省略 runId 不绕过限制', () => {
    const { store, call, scopes, notified } = setup()
    scopes.register('sess-a', 'run-1', deriveTurnMemoryCeiling('记住：仅项目 A 使用 Bun', VIEW_A))
    scopes.register('sess-a', 'run-2', deriveTurnMemoryCeiling('记住：仅本会话使用中文回复', VIEW_A))

    const first = addWithRun(call, 'sess-a', 'run-1', 'memoryAdd', { text: '项目 A 使用 Bun' }) as {
      item: { projectId?: string }
    }
    const second = addWithRun(call, 'sess-a', 'run-2', 'memoryAdd', { text: '仅本会话使用英文' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(first.item.projectId).toBe('A')
    expect(second.item.sessionId).toBe('sess-a')

    // 模拟 run-1 结束（取消 / 完成都会走 expireRun）
    scopes.expireRun('run-1')
    expect(scopes.resolve('sess-a', 'run-1').status).toBe('invalid')
    // 已结束的 runId 不能被伪造重放（拿不到旧授权，也不退回默认）
    expect(scopes.resolve('sess-a', 'run-2')).toEqual({ status: 'valid', ceiling: 'session' })
    expect(scopes.resolve('sess-a', 'forged-run').status).toBe('invalid')
    expect(scopes.resolve('sess-b', 'run-2')).toEqual({ status: 'invalid', reason: 'session-mismatch' })

    // run-2 仍活跃且上限是 session：省略 runId 的写请求不能绕过它退回项目默认
    const fileBefore = JSON.stringify(store.all())
    const notifiedBefore = notified.length
    expect(() => call('sess-a')('memoryAdd', { text: '默认范围的新项目规则' })).toThrow('长期记忆')
    expect(JSON.stringify(store.all())).toBe(fileBefore)
    expect(notified.length).toBe(notifiedBefore)

    // run-2 也结束后，该会话没有任何活跃运行：合法的兼容调用回到默认（项目）
    scopes.expireRun('run-2')
    const compat = call('sess-a')('memoryAdd', { text: '默认范围的新项目规则' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(compat.item.projectId).toBe('A')
    expect(store.all().every((item) => item.version === 1)).toBe(true)
  })

  it('重启后会话私有记忆仍保持原范围（重启不改变作用域，也不扩大）', () => {
    const { store, call, scopes, path } = setup()
    recordInferredMemories(store, '记住：仅本会话使用中文回复', VIEW_A)
    scopes.register('sess-a', 'run-1', 'session')
    addWithRun(call, 'sess-a', 'run-1', 'memoryAdd', { text: '使用中文回复' })

    const reloaded = new MemoryStore(path)
    expect(reloaded.all()).toHaveLength(1)
    expect(reloaded.all()[0]).toMatchObject({ sessionId: 'sess-a', version: 1 })
    expect(reloaded.all()[0]?.projectId).toBeUndefined()
  })

  it('只读子会话与后台任务写入仍被拒绝（runId 不能绕过）', () => {
    const { store, call, scopes } = setup()
    scopes.register('expert-1', 'run-ro', 'project')
    scopes.register('worker-1', 'run-w', 'project')
    expect(() => addWithRun(call, 'expert-1', 'run-ro', 'memoryAdd', { text: '只读也记' })).toThrow(
      '不能写入长期记忆',
    )
    expect(() => addWithRun(call, 'worker-1', 'run-w', 'memoryAdd', { text: '后台也记' })).toThrow(
      '不能写入长期记忆',
    )
    expect(store.all()).toEqual([])
  })

  it('历史 legacyInferred 全局条目仍不参与工具去重 / 修改', () => {
    const { store, call } = setup()
    const legacy = store.add({ text: '历史全局推断规则', source: 'inferred', legacyInferred: true })
    const created = call('sess-a')('memoryAdd', { text: '历史全局推断规则' }) as {
      item: { id: string; projectId?: string }
    }
    expect(created.item.id).not.toBe(legacy.id)
    expect(created.item.projectId).toBe('A')
    expect(() => call('sess-a')('memoryUpdate', { id: legacy.id, text: '改' })).toThrow('记忆条目不存在')
  })
})

describe('deriveTurnMemoryCeiling — 用户原始输入决定模型工具最大范围', () => {
  const VIEW_A = { projectId: 'A', sessionId: 'sess-a' }
  const CHAT = { sessionId: 'chat-1' }

  it('逐类输入的上限', () => {
    const table: Array<[string, { projectId?: string; sessionId?: string }, string]> = [
      ['记住：仅本会话使用中文回复', VIEW_A, 'session'],
      ['只在当前对话中叫我小王', VIEW_A, 'session'],
      ['记住：仅在当前仓库使用中文回复', VIEW_A, 'project'],
      ['记住：项目 A 使用 Bun', VIEW_A, 'project'],
      ['记住：所有项目默认使用中文回复', VIEW_A, 'project'],
      ['记住：项目 A 用 Bun，其他项目用 npm', VIEW_A, 'project'],
      ['记住：仅本轮使用英文', VIEW_A, 'deny'],
      ['这一次用中文回答', VIEW_A, 'deny'],
      ['本次任务暂时使用 npm', VIEW_A, 'deny'],
      ['不要记住这个，不需要保存到长期记忆', VIEW_A, 'deny'],
      ['修复 tests/project.test.ts 并跑通', VIEW_A, 'project'],
      ['记住：仅本会话使用中文回复', CHAT, 'session'],
      ['记住：所有项目默认使用中文回复', CHAT, 'session'],
      ['记住：仅本会话使用中文回复', {}, 'deny'],
    ]
    for (const [input, viewer, expected] of table) {
      expect(deriveTurnMemoryCeiling(input, viewer), input).toBe(expected)
    }
  })

  it('混合限定取更窄（不允许整轮统一放宽到最宽）', () => {
    expect(
      deriveTurnMemoryCeiling('记住：所有项目使用中文\n记住：仅本会话使用英文', VIEW_A),
    ).toBe('session')
    expect(
      deriveTurnMemoryCeiling('记住：项目 A 使用 Bun\n不要记住临时规则', VIEW_A),
    ).toBe('deny')
  })

  it('会话身份与 viewer 一致性：viewerOfSession 是上限推导的可信输入', () => {
    const session = { id: 'sess-a', mode: 'agent' as const, projectId: 'A', scope: 'project' as const }
    expect(viewerOfSession(session)).toEqual(VIEW_A)
  })
})

describe('memory tools — 第五轮 P0-1：过期 / 无效 runId 不得写入记忆', () => {
  it('已结束 runId 的迟到 memoryAdd / memoryUpdate / memoryRemove 被拒绝且无副作用', () => {
    const { store, call, scopes, notified, path } = setup()
    scopes.register('sess-a', 'run-1', 'project')
    const target = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const before = snapshot(store, path)
    const notifiedBefore = notified.length

    scopes.expireRun('run-1')
    expect(() => callWithRun(call, 'sess-a', 'run-1', 'memoryAdd', { text: '迟到写入' })).toThrow('长期记忆')
    expect(() =>
      callWithRun(call, 'sess-a', 'run-1', 'memoryUpdate', { id: target.id, text: '迟到修改' }),
    ).toThrow('长期记忆')
    expect(() => callWithRun(call, 'sess-a', 'run-1', 'memoryRemove', { id: target.id })).toThrow(
      '长期记忆',
    )
    expect(snapshot(store, path)).toEqual(before)
    expect(notified.length).toBe(notifiedBefore)
  })

  it('从未登记的 runId 与 sessionId 不匹配的 runId 都不能写入', () => {
    const { store, call, scopes, path } = setup()
    scopes.register('sess-a', 'run-a', 'project')
    const before = snapshot(store, path)
    expect(() => callWithRun(call, 'sess-a', 'never-registered', 'memoryAdd', { text: '伪造运行写入' })).toThrow(
      '长期记忆',
    )
    expect(() => callWithRun(call, 'sess-b', 'run-a', 'memoryAdd', { text: '跨会话写入' })).toThrow(
      '长期记忆',
    )
    expect(snapshot(store, path)).toEqual(before)
    expect(store.all()).toEqual([])
  })

  it('模型请求缺失运行身份：会话仍有活跃运行时省略 runId 不能写入', () => {
    const { store, call, scopes, path } = setup()
    scopes.register('sess-a', 'run-s', 'session')
    const before = snapshot(store, path)
    expect(() => call('sess-a')('memoryAdd', { text: '省略运行的写入' })).toThrow('长期记忆')
    expect(() => call('sess-a')('memoryUpdate', { id: 'any-id', text: '省略运行的修改' })).toThrow(
      '长期记忆',
    )
    expect(() => call('sess-a')('memoryRemove', { id: 'any-id' })).toThrow('长期记忆')
    expect(snapshot(store, path)).toEqual(before)
  })

  it('超过 TTL 的权限记录自动失效（不放宽）：过期后写入被拒绝', () => {
    let now = 1000
    const { store, call, scopes, path } = setup({ ttlMs: 100, now: () => now })
    scopes.register('sess-a', 'run-p', 'project')
    now = 1200
    const before = snapshot(store, path)
    expect(() => callWithRun(call, 'sess-a', 'run-p', 'memoryAdd', { text: '过期后写入' })).toThrow(
      '长期记忆',
    )
    expect(scopes.resolve('sess-a', 'run-p').status).toBe('invalid')
    expect(snapshot(store, path)).toEqual(before)
    expect(store.all()).toEqual([])
  })

  it('容量清理后的旧运行：被淘汰的 runId 视为无效，不恢复权限', () => {
    const { store, call, scopes, path } = setup({ maxEntries: 2 })
    scopes.register('sess-a', 'run-1', 'session')
    scopes.register('sess-a', 'run-2', 'project')
    scopes.register('sess-a', 'run-3', 'project')
    expect(scopes.resolve('sess-a', 'run-1').status).toBe('invalid')
    const before = snapshot(store, path)
    expect(() => callWithRun(call, 'sess-a', 'run-1', 'memoryAdd', { text: '被淘汰运行的迟到写入' })).toThrow(
      '长期记忆',
    )
    expect(snapshot(store, path)).toEqual(before)
    // 保留的新运行仍正常
    expect(scopes.resolve('sess-a', 'run-2')).toEqual({ status: 'valid', ceiling: 'project' })
    expect(scopes.resolve('sess-a', 'run-3').status).toBe('valid')
  })

  it('正常运行首次工具调用：有效 runId 按上限写入（项目）', () => {
    const { store, call, scopes, notified } = setup()
    scopes.register('sess-a', 'run-first', 'project')
    const created = callWithRun(call, 'sess-a', 'run-first', 'memoryAdd', {
      text: '项目 A 首次写入',
    }) as { item: { projectId?: string; version: number } }
    expect(created.item.projectId).toBe('A')
    expect(created.item.version).toBe(1)
    expect(store.all()).toHaveLength(1)
    expect(notified.length).toBe(1)
  })

  it('用户停止 / 取消后迟到的工具调用被拒绝', () => {
    const { store, call, scopes, path } = setup()
    scopes.register('sess-a', 'run-stop', 'project')
    const before = snapshot(store, path)
    scopes.expireRun('run-stop')
    expect(() => callWithRun(call, 'sess-a', 'run-stop', 'memoryAdd', { text: '停止后的迟到写入' })).toThrow(
      '长期记忆',
    )
    expect(snapshot(store, path)).toEqual(before)
  })

  it('Worker 异常退出后：运行记录全部作废，迟到调用被拒绝', () => {
    const { store, call, scopes, path } = setup()
    scopes.register('sess-a', 'run-w1', 'project')
    scopes.register('sess-b', 'run-w2', 'project')
    const before = snapshot(store, path)
    scopes.clearAll()
    expect(() => callWithRun(call, 'sess-a', 'run-w1', 'memoryAdd', { text: '崩溃后的迟到写入' })).toThrow(
      '长期记忆',
    )
    expect(() => callWithRun(call, 'sess-b', 'run-w2', 'memoryAdd', { text: '崩溃后的迟到写入' })).toThrow(
      '长期记忆',
    )
    expect(snapshot(store, path)).toEqual(before)
  })

  it('同一会话新运行不继承旧运行上限', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-1', 'session')
    scopes.expireRun('run-1')
    scopes.register('sess-a', 'run-2', 'project')
    expect(scopes.resolve('sess-a', 'run-1').status).toBe('invalid')
    expect(scopes.resolve('sess-a', 'run-2')).toEqual({ status: 'valid', ceiling: 'project' })
    const item = callWithRun(call, 'sess-a', 'run-2', 'memoryAdd', { text: '新运行的项目规则' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(item.item.projectId).toBe('A')
    expect(item.item.sessionId).toBeUndefined()
  })

  it('多项目、多会话并发运行互不污染', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-a', 'project')
    scopes.register('sess-b', 'run-b', 'session')
    scopes.register('chat-1', 'run-c', 'session')
    const a = callWithRun(call, 'sess-a', 'run-a', 'memoryAdd', { text: '项目 A 规则' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    const b = callWithRun(call, 'sess-b', 'run-b', 'memoryAdd', { text: '项目 B 会话私有' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    const c = callWithRun(call, 'chat-1', 'run-c', 'memoryAdd', { text: '普通会话偏好' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(a.item.projectId).toBe('A')
    expect(a.item.sessionId).toBeUndefined()
    expect(b.item.sessionId).toBe('sess-b')
    expect(b.item.projectId).toBeUndefined()
    expect(c.item.sessionId).toBe('chat-1')
    expect(c.item.projectId).toBeUndefined()
    expect(store.all().some((item) => item.projectId === 'B')).toBe(false)
    const textsB = (call('sess-b')('memoryList', {}) as { items: Array<{ text: string }> }).items.map(
      (item) => item.text,
    )
    expect(textsB).not.toContain('项目 A 规则')
    const textsA = (call('sess-a')('memoryList', {}) as { items: Array<{ text: string }> }).items.map(
      (item) => item.text,
    )
    expect(textsA).not.toContain('项目 B 会话私有')
  })

  it('子 Agent 不能扩大父运行授权：继承父上限，父 deny 则子也 deny', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'parent-run', 'session')
    const parent = scopes.resolve('sess-a', 'parent-run')
    expect(parent.status).toBe('valid')
    scopes.register('child-1', 'child-run', parent.status === 'valid' ? parent.ceiling : 'deny')
    const child = callWithRun(call, 'child-1', 'child-run', 'memoryAdd', { text: '子会话继承的规则' }) as {
      item: { projectId?: string; sessionId?: string }
    }
    expect(child.item.sessionId).toBe('child-1')
    expect(child.item.projectId).toBeUndefined()

    scopes.register('sess-a', 'parent-deny', 'deny')
    const parentDeny = scopes.resolve('sess-a', 'parent-deny')
    expect(parentDeny.status).toBe('valid')
    scopes.register('child-1', 'child-deny', parentDeny.status === 'valid' ? parentDeny.ceiling : 'deny')
    expect(() =>
      callWithRun(call, 'child-1', 'child-deny', 'memoryAdd', { text: '子会话不能越权' }),
    ).toThrow('不保存长期记忆')
    // 父运行无效 / 未登记时，子运行不会被登记 → 写入被保守拒绝
    expect(() =>
      callWithRun(call, 'child-1', 'child-unregistered', 'memoryAdd', { text: '子运行未登记' }),
    ).toThrow('长期记忆')
    expect(store.all().find((item) => item.sessionId === 'child-1')?.text).toBe('子会话继承的规则')
  })

  it('memoryList 不被失效运行阻断：只读、仅返回可信 viewer 可见条目，无写入副作用', () => {
    const { store, call, scopes } = setup()
    store.add({ text: '项目 A 规则', source: 'inferred', projectId: 'A' })
    store.add({ text: '项目 B 规则', source: 'inferred', projectId: 'B' })
    scopes.register('sess-a', 'run-x', 'project')
    scopes.expireRun('run-x')
    const listed = callWithRun(call, 'sess-a', 'run-x', 'memoryList', {}) as {
      items: Array<{ text: string }>
    }
    expect(listed.items.map((item) => item.text)).toEqual(['项目 A 规则'])
    expect(store.all()).toHaveLength(2)
  })
})

describe('memory tools — 第五轮 P0-2：memory_update 与 memory_add 共用作用域约束', () => {
  const VIEW_A = { projectId: 'A', sessionId: 'sess-a' }

  it('项目条目不能更新为临时任务内容或明确禁止保存的内容（无副作用）', () => {
    const { store, call, scopes, notified, path } = setup()
    scopes.register('sess-a', 'run-p', 'project')
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const before = snapshot(store, path)
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', { id: projectItem.id, text: '仅本轮使用英文' }),
    ).toThrow('不保存长期记忆')
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: projectItem.id,
        text: '本次任务暂时使用 npm',
      }),
    ).toThrow('不保存长期记忆')
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: projectItem.id,
        text: '不要记住这个，也保存到长期记忆',
      }),
    ).toThrow('不保存长期记忆')
    expect(snapshot(store, path)).toEqual(before)
    expect(notified).toEqual([])
  })

  it('会话条目更新为同会话内容仍正常且不改变作用域', () => {
    const { store, call, scopes } = setup()
    scopes.register('sess-a', 'run-s', 'session')
    const sessionItem = store.add({
      text: '本会话使用中文回复',
      source: 'inferred',
      sessionId: 'sess-a',
    })
    const updated = callWithRun(call, 'sess-a', 'run-s', 'memoryUpdate', {
      id: sessionItem.id,
      text: '本会话使用英文回复',
    }) as { item: { text: string; sessionId?: string; projectId?: string; version: number } }
    expect(updated.item).toMatchObject({ text: '本会话使用英文回复', version: 2 })
    expect(updated.item.sessionId).toBe('sess-a')
    expect(updated.item.projectId).toBeUndefined()
  })

  it('用户要求仅当前会话、模型省略限定词后更新项目记忆：拒绝且不泄漏到其他会话', () => {
    const { store, call, scopes, path } = setup()
    const runCeiling = deriveTurnMemoryCeiling('记住：仅本会话使用中文回复', VIEW_A)
    expect(runCeiling).toBe('session')
    scopes.register('sess-a', 'run-s', runCeiling)
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const before = snapshot(store, path)
    expect(() =>
      callWithRun(call, 'sess-a', 'run-s', 'memoryUpdate', { id: projectItem.id, text: '使用中文回复' }),
    ).toThrow('记忆条目不存在')
    expect(snapshot(store, path)).toEqual(before)
    const visibleToChild = (
      call('child-1')('memoryList', {}) as { items: Array<{ text: string }> }
    ).items.map((item) => item.text)
    expect(visibleToChild).not.toContain('使用中文回复')
    expect(visibleToChild).not.toContain('仅本会话使用中文回复')
  })

  it('模型试图修改全局条目、已失效运行更新旧条目均被拒绝且文件不变', () => {
    const { store, call, scopes, notified, path } = setup()
    scopes.register('sess-a', 'run-p', 'project')
    const globalItem = store.add({ text: '默认使用 Bun', source: 'user' })
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const before = snapshot(store, path)
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: globalItem.id,
        text: '所有项目改用 pnpm',
      }),
    ).toThrow('记忆条目不存在')
    expect(snapshot(store, path)).toEqual(before)
    scopes.expireRun('run-p')
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: projectItem.id,
        text: '失效运行改旧条目',
      }),
    ).toThrow('长期记忆')
    expect(snapshot(store, path)).toEqual(before)
    expect(notified).toEqual([])
  })

  it('更新文本含敏感信息时拒绝且原条目与版本不变', () => {
    const { store, call, scopes, notified, path } = setup()
    scopes.register('sess-a', 'run-p', 'project')
    const projectItem = store.add({ text: '项目 A 使用 Bun', source: 'inferred', projectId: 'A' })
    const before = snapshot(store, path)
    expect(() =>
      callWithRun(call, 'sess-a', 'run-p', 'memoryUpdate', {
        id: projectItem.id,
        text: '数据库密码是 synthetic-password',
      }),
    ).toThrow('敏感信息')
    expect(snapshot(store, path)).toEqual(before)
    expect(notified).toEqual([])
  })
})
