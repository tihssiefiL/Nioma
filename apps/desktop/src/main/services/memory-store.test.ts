import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
