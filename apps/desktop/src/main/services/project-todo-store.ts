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

interface LegacyShape {
  items?: unknown
}

/** A session without a project (chat mode) has no scope key of its own. */
type Scope = string | undefined

function normalizeScope(value: unknown): Scope {
  return typeof value === 'string' && value ? value : undefined
}

function sameScope(item: TodoItem, scope: Scope): boolean {
  return normalizeScope(item.projectId) === scope
}

/**
 * Project-scoped checklist. Todos follow the project rather than the session,
 * so a list stays visible after the user opens another session in the same
 * project; chat sessions keep an unscoped bucket.
 *
 * Entries are written item-wise (single add/toggle/remove per persist) so the
 * Agent tool path and the side panel can share one store without either one
 * rewriting a whole list from a blob it read earlier.
 */
export class ProjectTodoStore {
  private data: StoreShape
  private readonly storePath: string
  private readonly sessionsDir: string

  constructor(
    storePath: string = join(getConfigDir(), 'todos.json'),
    sessionsDir: string = join(getConfigDir(), 'sessions'),
  ) {
    this.storePath = storePath
    this.sessionsDir = sessionsDir
    this.data = this.load()
  }

  list(scope: Scope): TodoItem[] {
    return this.data.items
      .filter((item) => sameScope(item, scope))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  add(scope: Scope, text: string): TodoItem {
    const trimmed = text.trim()
    if (!trimmed) throw new Error('待办内容不能为空')

    const now = Date.now()
    const item: TodoItem = {
      id: randomUUID(),
      text: trimmed,
      done: false,
      ...(scope ? { projectId: scope } : {}),
      createdAt: now,
      updatedAt: now,
    }

    this.data = { ...this.data, items: [...this.data.items, item] }
    this.flush()
    return item
  }

  toggle(scope: Scope, id: string): TodoItem {
    const existing = this.findInScope(scope, id)
    const next: TodoItem = { ...existing, done: !existing.done, updatedAt: Date.now() }
    this.data = {
      ...this.data,
      items: this.data.items.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  remove(scope: Scope, id: string): void {
    this.findInScope(scope, id)
    this.data = { ...this.data, items: this.data.items.filter((item) => item.id !== id) }
    this.flush()
  }

  /**
   * Move a session's legacy `todo.json` entries into the owning project once.
   * Sessions created before the project-scoped store would otherwise lose
   * their list the moment the panel stops reading per-session files.
   */
  migrateSession(sessionId: string, scope: Scope): number {
    if (!sessionId) return 0
    const legacyPath = join(this.sessionsDir, sessionId, 'todo.json')
    if (!existsSync(legacyPath)) return 0

    const legacy = this.readLegacy(legacyPath)
    if (legacy.length === 0) {
      writeJsonFileAtomic(legacyPath, { version: 1, items: [] })
      return 0
    }

    const existing = new Set(
      this.data.items.filter((item) => sameScope(item, scope)).map((item) => item.text),
    )
    const migrated: TodoItem[] = []
    for (const entry of legacy) {
      // Re-running the migration must not duplicate entries.
      if (existing.has(entry.text)) continue
      existing.add(entry.text)
      migrated.push({ ...entry, ...(scope ? { projectId: scope } : {}) })
    }

    if (migrated.length > 0) {
      this.data = { ...this.data, items: [...this.data.items, ...migrated] }
      this.flush()
    }
    writeJsonFileAtomic(legacyPath, { version: 1, items: [] })
    return migrated.length
  }

  private findInScope(scope: Scope, id: string): TodoItem {
    const existing = this.data.items.find((item) => item.id === id && sameScope(item, scope))
    if (!existing) throw new Error('待办条目不存在')
    return existing
  }

  private readLegacy(path: string): TodoItem[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const items = (parsed as LegacyShape)?.items
      if (!Array.isArray(items)) return []
      return items.filter(
        (item): item is TodoItem =>
          typeof item?.id === 'string' &&
          typeof item?.text === 'string' &&
          typeof item?.done === 'boolean',
      )
    } catch {
      return []
    }
  }

  private load(): StoreShape {
    if (!existsSync(this.storePath)) return { version: 1, items: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { version: 1, items: [] }
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return { version: 1, items: [] }
      return {
        version: 1,
        items: items
          .filter(
            (item): item is TodoItem =>
              typeof item?.id === 'string' &&
              typeof item?.text === 'string' &&
              typeof item?.done === 'boolean',
          )
          .map((item) => ({
            ...item,
            projectId: normalizeScope(item.projectId),
          })),
      }
    } catch {
      return { version: 1, items: [] }
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.data)
  }
}
