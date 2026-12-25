import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemoryStore } from './memory-store'

let tempDir: string | null = null

function createStore(): MemoryStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
  return new MemoryStore(join(tempDir, 'memory.json'))
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('MemoryStore', () => {
  it('adds a user item with confidence 1 and version 1', () => {
    const store = createStore()
    const item = store.add({ text: '称呼牛马' })

    expect(item.text).toBe('称呼牛马')
    expect(item.source).toBe('user')
    expect(item.confidence).toBe(1)
    expect(item.version).toBe(1)
    expect(store.list()).toHaveLength(1)
  })

  it('defaults inferred confidence to 0.6 and clamps out-of-range values', () => {
    const store = createStore()
    expect(store.add({ text: 'a', source: 'inferred' }).confidence).toBe(0.6)
    expect(store.add({ text: 'b', source: 'inferred', confidence: 5 }).confidence).toBe(1)
    expect(store.add({ text: 'c', source: 'inferred', confidence: -2 }).confidence).toBe(0)
  })

  it('rejects empty text', () => {
    const store = createStore()
    expect(() => store.add({ text: '   ' })).toThrow('记忆内容不能为空')
  })

  it('bumps version on update and persists across reload', () => {
    const store = createStore()
    const item = store.add({ text: 'v1' })
    const updated = store.update(item.id, { text: 'v2' })

    expect(updated.text).toBe('v2')
    expect(updated.version).toBe(2)
    expect(updated.createdAt).toBe(item.createdAt)

    const reloaded = new MemoryStore(join(tempDir!, 'memory.json'))
    expect(reloaded.list()[0]).toMatchObject({ text: 'v2', version: 2 })
  })

  it('updates only the targeted item', () => {
    const store = createStore()
    const a = store.add({ text: 'a' })
    store.add({ text: 'b' })
    store.update(a.id, { text: 'a2' })

    const texts = store.list().map((item) => item.text).sort()
    expect(texts).toEqual(['a2', 'b'])
  })

  it('removes an item and throws on unknown update', () => {
    const store = createStore()
    const item = store.add({ text: 'x' })
    store.remove(item.id)
    expect(store.list()).toHaveLength(0)
    expect(() => store.update('missing', { text: 'y' })).toThrow('记忆条目不存在')
  })

  it('stores an optional project scope and round-trips it', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    const store = new MemoryStore(path)
    const scoped = store.add({ text: '本项目用 pnpm', projectId: 'p1' })
    const global = store.add({ text: '称呼牛马' })

    expect(scoped.projectId).toBe('p1')
    expect(global.projectId).toBeUndefined()

    const reloaded = new MemoryStore(path)
    expect(reloaded.list().find((entry) => entry.id === scoped.id)?.projectId).toBe('p1')
    expect(reloaded.list().find((entry) => entry.id === global.id)?.projectId).toBeUndefined()
  })

  it('can rewrite or clear the project scope on update', () => {
    const store = createStore()
    const item = store.add({ text: 'scope', projectId: 'p1' })

    expect(store.update(item.id, { projectId: 'p2' }).projectId).toBe('p2')
    // Empty string clears the scope (the panel's "move to global" action).
    expect(store.update(item.id, { projectId: '' }).projectId).toBeUndefined()
    // Omitting the field keeps the current scope untouched.
    const keep = store.add({ text: 'keep', projectId: 'p3' })
    expect(store.update(keep.id, { text: 'keep2' }).projectId).toBe('p3')
  })

  it('survives a corrupt store file', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    writeFileSync(path, 'not-json')
    const store = new MemoryStore(path)
    expect(store.list()).toEqual([])
  })
})
it('isolates session memory across reloads and clears only the deleted session', () => {
  const store = createStore()
  const global = store.add({ text: 'global' })
  const local = store.add({ text: 'private', sessionId: 'a' })
  const other = store.add({ text: 'other', sessionId: 'b' })
  expect(() => store.add({ text: 'bad', sessionId: '', projectId: 'p' })).toThrow()
  expect(() => store.add({ text: 'bad', sessionId: 'a', projectId: 'p' })).toThrow()
  const path = join(tempDir!, 'memory.json')
  const restored = new MemoryStore(path)
  expect(restored.list()).toEqual([global])
  expect(restored.list('a')).toEqual(expect.arrayContaining([global, local]))
  expect(restored.list('a')).not.toContainEqual(other)
  restored.clearSession('a')
  expect(new MemoryStore(path).list('a')).toEqual([global])
  expect(new MemoryStore(path).list('b')).toContainEqual(other)
})

describe('MemoryStore legacy (v1) migration', () => {
  it('marks unscoped inferred entries as legacy without touching text or scope, and backs up the file', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    // 1.x 的文件：版本字段缺省，自动推断条目没有作用域
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          { id: 'u1', text: '称呼牛马', source: 'user', confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
          { id: 'i1', text: '仅项目 A 使用 Bun', source: 'inferred', confidence: 0.6, createdAt: 1, updatedAt: 1, version: 1 },
          { id: 'p1', text: '本项目使用 pnpm', source: 'inferred', confidence: 0.6, projectId: 'A', createdAt: 1, updatedAt: 1, version: 1 },
          { id: 's1', text: '本会话要求', source: 'inferred', confidence: 0.6, sessionId: 'sess-1', createdAt: 1, updatedAt: 1, version: 1 },
        ],
      }),
    )

    const store = new MemoryStore(path)
    const byId = new Map(store.all().map((item) => [item.id, item]))
    expect(byId.get('u1')).toMatchObject({ text: '称呼牛马', source: 'user', legacyInferred: undefined })
    expect(byId.get('i1')).toMatchObject({ text: '仅项目 A 使用 Bun', legacyInferred: true })
    expect(byId.get('i1')?.projectId).toBeUndefined()
    expect(byId.get('p1')).toMatchObject({ projectId: 'A', legacyInferred: undefined })
    expect(byId.get('s1')).toMatchObject({ sessionId: 'sess-1', legacyInferred: undefined })
    expect(store.all()).toHaveLength(4)

    // 原文件保留可回退
    expect(JSON.parse(readFileSync(`${path}.v1.bak`, 'utf8')).items).toHaveLength(4)
    // 迁移结果可稳定重读，不会再次改动
    const reloaded = new MemoryStore(path)
    expect(reloaded.all().find((item) => item.id === 'i1')).toMatchObject({ legacyInferred: true })
  })

  it('keeps a v2 file untouched (no legacy flag invented for confirmed global entries)', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    const store = new MemoryStore(path)
    const global = store.add({ text: '所有项目都回复中文', source: 'inferred' })

    const reloaded = new MemoryStore(path)
    expect(reloaded.all().find((item) => item.id === global.id)?.legacyInferred).toBeUndefined()
  })

  it('confirms or reassigns a legacy entry and persists it', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          { id: 'i1', text: '仅项目 A 使用 Bun', source: 'inferred', confidence: 0.6, createdAt: 1, updatedAt: 1, version: 1 },
          { id: 'i2', text: '仅项目 B 使用 pnpm', source: 'inferred', confidence: 0.6, createdAt: 1, updatedAt: 1, version: 1 },
        ],
      }),
    )
    const store = new MemoryStore(path)
    const assigned = store.update('i1', { projectId: 'A' })
    expect(assigned).toMatchObject({ projectId: 'A', legacyInferred: undefined })
    const confirmed = store.update('i2', { legacyInferred: false })
    expect(confirmed.legacyInferred).toBeUndefined()

    const reloaded = new MemoryStore(path)
    expect(reloaded.all().find((item) => item.id === 'i1')).toMatchObject({ projectId: 'A' })
    expect(reloaded.all().find((item) => item.id === 'i2')?.legacyInferred).toBeUndefined()
  })

  it('survives a corrupt store file and keeps reading a valid v1 file with invalid scopes', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-mem-'))
    const path = join(tempDir, 'memory.json')
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        items: [
          // 同时带 session 与 project 的坏数据：会话私有不认项目范围，丢弃该条
          { id: 'bad', text: '无法确定范围', source: 'user', sessionId: 's', projectId: 'p' },
          { id: 'ok', text: '正常条目', source: 'user', confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
        ],
      }),
    )
    const store = new MemoryStore(path)
    expect(store.all().map((item) => item.id)).toEqual(['ok'])
  })
})
