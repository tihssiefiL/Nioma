import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TodoItem } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

interface StoreShape {
  version: 1
  items: TodoItem[]
}

/**
 * Session-scoped checklist shown and editable in the side panel. Each session
 * keeps its own todo.json next to its event log; entries are item-wise like
 * memory (single-item writes, atomic whole-file persist).
 */
export class SessionTodoStore {
  private readonly sessionsDir: string

  constructor(sessionsDir: string = join(getConfigDir(), 'sessions')) {
    this.sessionsDir = sessionsDir
  }

  list(sessionId: string): TodoItem[] {
    return this.load(sessionId).sort((a, b) => a.createdAt - b.createdAt)
  }

  add(sessionId: string, text: string): TodoItem {
    const trimmed = text.trim()
    if (!trimmed) throw new Error('待办内容不能为空')

    const now = Date.now()
    const item: TodoItem = {
      id: randomUUID(),
      text: trimmed,
      done: false,
      createdAt: now,
      updatedAt: now,
    }

    writeJsonFileAtomic(this.pathFor(sessionId), { version: 1, items: [...this.load(sessionId), item] })
    return item
  }

  toggle(sessionId: string, id: string): TodoItem {
    const items = this.load(sessionId)
    const existing = items.find((item) => item.id === id)
    if (!existing) throw new Error('待办条目不存在')

    const next: TodoItem = { ...existing, done: !existing.done, updatedAt: Date.now() }
    writeJsonFileAtomic(this.pathFor(sessionId), {
      version: 1,
      items: items.map((item) => (item.id === id ? next : item)),
    })
    return next
  }

  remove(sessionId: string, id: string): void {
    writeJsonFileAtomic(this.pathFor(sessionId), {
      version: 1,
      items: this.load(sessionId).filter((item) => item.id !== id),
    })
  }

  removeSession(sessionId: string): void {
    // Removing a session drops its index row; its todo list is disposable
    // state, so clean the file when present (missing is fine).
    const path = this.pathFor(sessionId)
    if (existsSync(path)) writeJsonFileAtomic(path, { version: 1, items: [] })
  }

  private load(sessionId: string): TodoItem[] {
    const path = this.pathFor(sessionId)
    if (!existsSync(path)) return []

    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return []
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return []
      return items.filter(
        (item): item is TodoItem =>
          typeof item?.id === 'string' && typeof item?.text === 'string' && typeof item?.done === 'boolean',
      )
    } catch {
      return []
    }
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, sessionId, 'todo.json')
  }
}
