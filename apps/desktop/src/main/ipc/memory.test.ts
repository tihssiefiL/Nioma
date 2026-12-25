import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MEMORY_IPC } from '@nioma/protocol'
import type { MemoryViewer } from '../services/memory-scope'
import { MemoryStore } from '../services/memory-store'

const { handle } = vi.hoisted(() => ({ handle: vi.fn() }))
vi.mock('electron', () => ({ ipcMain: { handle } }))

import { registerMemoryIpc } from './memory'

let tempDir: string | null = null

/** 主进程根据会话记录解析的可信身份：会话只绑定了一个项目。 */
const VIEWERS: Record<string, MemoryViewer> = {
  'sess-a': { sessionId: 'sess-a', projectId: 'A' },
  'sess-b': { sessionId: 'sess-b', projectId: 'B' },
  'chat-1': { sessionId: 'chat-1' },
}

function setup(): { store: MemoryStore; call: (channel: string) => (...args: unknown[]) => unknown } {
  handle.mockClear()
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-ipc-'))
  const store = new MemoryStore(join(tempDir, 'memory.json'))
  registerMemoryIpc(store, { resolveViewer: (sessionId) => VIEWERS[sessionId] })
  const call = (channel: string) => {
    const entry = handle.mock.calls.find(([name]) => name === channel)
    if (!entry) throw new Error(`未注册的通道：${channel}`)
    return entry[1] as (...args: unknown[]) => unknown
  }
  return { store, call }
}

beforeEach(() => {
  handle.mockReset()
})

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('memory IPC — 可见范围', () => {
  it('带会话 ID 时只返回该会话可见的作用域（全局 + 绑定项目 + 本会话）', () => {
    const { store, call } = setup()
    store.add({ text: '全局偏好' })
    store.add({ text: '项目 A 规则', projectId: 'A' })
    store.add({ text: '项目 B 规则', projectId: 'B' })
    store.add({ text: 'A 会话私有', sessionId: 'sess-a' })
    store.add({ text: 'B 会话私有', sessionId: 'sess-b' })

    const texts = (call(MEMORY_IPC.LIST)(null, 'sess-a') as Array<{ text: string }>).map((i) => i.text)
    expect(texts).toContain('全局偏好')
    expect(texts).toContain('项目 A 规则')
    expect(texts).toContain('A 会话私有')
    expect(texts).not.toContain('项目 B 规则')
    expect(texts).not.toContain('B 会话私有')
  })

  it('不带会话 ID（设置页全局管理）可以查看全部条目', () => {
    const { store, call } = setup()
    store.add({ text: '全局偏好' })
    store.add({ text: '项目 A 规则', projectId: 'A' })
    store.add({ text: 'A 会话私有', sessionId: 'sess-a' })

    expect((call(MEMORY_IPC.LIST)(null) as unknown[]).length).toBe(3)
  })
})

describe('memory IPC — 写入范围由主进程推导', () => {
  it('项目范围写入只认会话绑定，不接受渲染进程传入的其他项目 ID', () => {
    const { call } = setup()
    const add = call(MEMORY_IPC.ADD)

    const created = add(null, { text: '本项目用 Bun', source: 'user', scope: 'project', sessionId: 'sess-a' }) as {
      projectId?: string
    }
    expect(created.projectId).toBe('A')

    expect(() =>
      add(null, { text: '越权写入', source: 'user', scope: 'project', sessionId: 'sess-a', projectId: 'B' }),
    ).toThrow('无权写入该项目的记忆')

    // 未绑定项目的会话（普通 Chat）不能写项目记忆
    expect(() =>
      add(null, { text: '无项目', source: 'user', scope: 'project', sessionId: 'chat-1' }),
    ).toThrow('当前会话未绑定项目')
  })

  it('会话范围写入与会话私有读取只在本会话内', () => {
    const { call } = setup()
    const add = call(MEMORY_IPC.ADD)
    const created = add(null, {
      text: '这次只要草稿',
      source: 'user',
      scope: 'session',
      sessionId: 'chat-1',
    }) as { sessionId?: string; projectId?: string }
    expect(created.sessionId).toBe('chat-1')
    expect(created.projectId).toBeUndefined()

    const other = (call(MEMORY_IPC.LIST)(null, 'sess-a') as Array<{ text: string }>).map((i) => i.text)
    expect(other).not.toContain('这次只要草稿')
  })

  it('会话范围写入缺少会话 ID 时拒绝', () => {
    const { call } = setup()
    expect(() => call(MEMORY_IPC.ADD)(null, { text: '没有会话', scope: 'session' })).toThrow(
      '缺少会话',
    )
  })

  it('不信任渲染进程单独传入的 projectId 作为授权', () => {
    const { call } = setup()
    // 没有会话绑定，只传入 projectId：按项目范围处理但拿不到可信绑定 → 拒绝
    expect(() =>
      call(MEMORY_IPC.ADD)(null, { text: '伪造项目', scope: 'project', projectId: 'A' }),
    ).toThrow('当前会话未绑定项目')
  })
})

describe('memory IPC — 跨作用域 ID 无法越权', () => {
  it('拿其他项目或其他会话的 ID 更新、删除都会被拒绝', () => {
    const { store, call } = setup()
    const foreignProject = store.add({ text: '项目 B 规则', projectId: 'B' })
    const foreignSession = store.add({ text: 'B 会话私有', sessionId: 'sess-b' })

    const update = call(MEMORY_IPC.UPDATE)
    const remove = call(MEMORY_IPC.REMOVE)

    expect(() => update(null, foreignProject.id, { text: '篡改' }, 'sess-a')).toThrow('记忆条目不存在')
    expect(() => remove(null, foreignProject.id, 'sess-a')).toThrow('记忆条目不存在')
    expect(() => update(null, foreignSession.id, { text: '篡改' }, 'sess-a')).toThrow('记忆条目不存在')
    expect(() => remove(null, foreignSession.id, 'sess-a')).toThrow('记忆条目不存在')
    expect(store.all().find((i) => i.id === foreignProject.id)?.text).toBe('项目 B 规则')
  })

  it('当前项目自身可见的条目可以更新与删除', () => {
    const { store, call } = setup()
    const own = store.add({ text: '项目 A 规则', projectId: 'A' })
    const update = call(MEMORY_IPC.UPDATE)
    const remove = call(MEMORY_IPC.REMOVE)

    const updated = update(null, own.id, { text: '项目 A 新规则' }, 'sess-a') as { text: string }
    expect(updated.text).toBe('项目 A 新规则')
    remove(null, own.id, 'sess-a')
    expect(store.all().find((i) => i.id === own.id)).toBeUndefined()
  })

  it('不能把条目移动到当前会话未绑定的项目，但可以移回全局', () => {
    const { store, call } = setup()
    const own = store.add({ text: '项目 A 规则', projectId: 'A' })
    const update = call(MEMORY_IPC.UPDATE)

    expect(() => update(null, own.id, { projectId: 'B' }, 'sess-a')).toThrow('无权将记忆移动到该项目')
    const global = update(null, own.id, { projectId: '' }, 'sess-a') as { projectId?: string }
    expect(global.projectId).toBeUndefined()
  })

  it('待确认的旧版条目：在本会话面板里可归到本项目或确认全局，确认后进入模型可见范围', () => {
    const { store, call } = setup()
    store.add({ text: '旧版规则', source: 'inferred', legacyInferred: true })
    const legacy = store.all()[0]!
    const update = call(MEMORY_IPC.UPDATE)

    // 会话面板能看到待确认条目
    const visible = (call(MEMORY_IPC.LIST)(null, 'sess-a') as Array<{ id: string }>).map((i) => i.id)
    expect(visible).toContain(legacy.id)

    const assigned = update(null, legacy.id, { projectId: 'A', legacyInferred: false }, 'sess-a') as {
      projectId?: string
      legacyInferred?: boolean
    }
    expect(assigned.projectId).toBe('A')
    expect(assigned.legacyInferred).toBeUndefined()
  })

  it('设置页（无会话）可以删除任意条目，但不能把它塞进别的项目', () => {
    const { store, call } = setup()
    const projectItem = store.add({ text: '项目 A 规则', projectId: 'A' })
    const update = call(MEMORY_IPC.UPDATE)
    expect(() => update(null, projectItem.id, { projectId: 'B' })).toThrow('无权将记忆移动到该项目')

    call(MEMORY_IPC.REMOVE)(null, projectItem.id)
    expect(store.all()).toEqual([])
  })
})
