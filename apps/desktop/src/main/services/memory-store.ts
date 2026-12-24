import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryInput, MemoryItem, MemorySource } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

interface StoreShape {
  version: 1
  items: MemoryItem[]
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(1, Math.max(0, value))
}

/**
 * Entry-wise long-term memory. Each add/update/remove touches a single item
 * and bumps its version; the whole file is never rewritten from a model blob.
 */
export class MemoryStore {
  private data: StoreShape
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'memory.json')) {
    this.storePath = storePath
    this.data = this.load()
  }

  list(sessionId?: string): MemoryItem[] {
    return this.data.items
      .filter((item) => !item.sessionId || item.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  clearSession(sessionId: string): void {
    const items = this.data.items.filter((item) => item.sessionId !== sessionId)
    if (items.length === this.data.items.length) return
    this.data = { ...this.data, items }
    this.flush()
  }

  add(input: MemoryInput): MemoryItem {
    const text = input.text.trim()
    if (!text) throw new Error('记忆内容不能为空')

    const source: MemorySource = input.source ?? 'user'
    const now = Date.now()
    const projectId = typeof input.projectId === 'string' && input.projectId ? input.projectId : undefined
    const { sessionId } = input
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.trim() || projectId)) {
      throw new Error('记忆范围无效')
    }
    const item: MemoryItem = {
      id: randomUUID(),
      text,
      source,
      confidence: clampConfidence(input.confidence ?? (source === 'user' ? 1 : 0.6)),
      ...(sessionId ? { sessionId } : {}),
      ...(projectId ? { projectId } : {}),
      createdAt: now,
      updatedAt: now,
      version: 1,
    }

    this.data = { ...this.data, items: [...this.data.items, item] }
    this.flush()
    return item
  }

  update(
    id: string,
    patch: Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence' | 'projectId'>>,
  ): MemoryItem {
    const existing = this.data.items.find((item) => item.id === id)
    if (!existing) throw new Error('记忆条目不存在')

    const text = patch.text !== undefined ? patch.text.trim() : existing.text
    if (!text) throw new Error('记忆内容不能为空')

    const nextProjectId =
      patch.projectId === undefined
        ? existing.projectId
        : patch.projectId
          ? patch.projectId
          : undefined // empty string clears the project scope

    if (existing.sessionId && nextProjectId) throw new Error('记忆范围无效')
    const next: MemoryItem = {
      ...existing,
      text,
      source: patch.source ?? existing.source,
      confidence:
        patch.confidence !== undefined ? clampConfidence(patch.confidence) : existing.confidence,
      ...(nextProjectId ? { projectId: nextProjectId } : { projectId: undefined }),
      updatedAt: Date.now(),
      version: existing.version + 1,
    }

    this.data = {
      ...this.data,
      items: this.data.items.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  remove(id: string): void {
    this.data = { ...this.data, items: this.data.items.filter((item) => item.id !== id) }
    this.flush()
  }

  private load(): StoreShape {
    if (!existsSync(this.storePath)) return { version: 1, items: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { version: 1, items: [] }
      const record = parsed as Partial<StoreShape>
      const items = Array.isArray(record.items) ? record.items : []
      return {
        version: 1,
        items: items
          .filter(
            (item): item is MemoryItem =>
              typeof item?.id === 'string' && typeof item?.text === 'string' &&
              (item.sessionId === undefined ||
                (typeof item.sessionId === 'string' && !!item.sessionId.trim() && !item.projectId)),
          )
          // Scope survives round-trips only as non-empty strings.
          .map((item) => ({
            ...item,
            projectId: typeof item.projectId === 'string' && item.projectId ? item.projectId : undefined,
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