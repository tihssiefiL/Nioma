import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryInput, MemoryItem, MemorySource } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

/**
 * 存储格式版本。
 *
 * - 1：仅条目列表，没有作用域确认信息；
 * - 2：区分「用户确认的全局记忆」与「1.x 自动推断出来、却没有作用域的历史条目」
 *   （`legacyInferred`）。升级只补充标记，不改文本、不猜归属，并先备份原文件。
 */
const STORE_VERSION = 2

interface StoreShape {
  version: number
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

  /**
   * 全部条目（含其他项目的项目记忆、其他会话的私有记忆）。
   * 仅供主进程内部按作用域策略筛选，不要直接交给模型或渲染层。
   */
  all(): MemoryItem[] {
    return [...this.data.items].sort((a, b) => b.updatedAt - a.updatedAt)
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
      ...(input.legacyInferred ? { legacyInferred: true } : {}),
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
    patch: Partial<Pick<MemoryItem, 'text' | 'source' | 'confidence' | 'projectId' | 'legacyInferred'>>,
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

    // 显式给定作用域（移到项目 / 移回全局）或用户确认（legacyInferred: false）
    // 都会结束「待确认的历史条目」状态。
    const legacyInferred =
      patch.legacyInferred === true
        ? true
        : patch.legacyInferred === false || patch.projectId !== undefined
          ? undefined
          : existing.legacyInferred

    const next: MemoryItem = {
      ...existing,
      text,
      source: patch.source ?? existing.source,
      confidence:
        patch.confidence !== undefined ? clampConfidence(patch.confidence) : existing.confidence,
      ...(nextProjectId ? { projectId: nextProjectId } : { projectId: undefined }),
      ...(legacyInferred ? { legacyInferred: true } : { legacyInferred: undefined }),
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
    if (!existsSync(this.storePath)) return { version: STORE_VERSION, items: [] }

    let record: Partial<StoreShape>
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { version: STORE_VERSION, items: [] }
      record = parsed as Partial<StoreShape>
    } catch {
      return { version: STORE_VERSION, items: [] }
    }

    const rawItems = Array.isArray(record.items) ? record.items : []
    const items = rawItems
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
        ...(item.legacyInferred === true ? { legacyInferred: true as const } : { legacyInferred: undefined }),
      }))

    const version = record.version === STORE_VERSION ? STORE_VERSION : 1
    if (version === STORE_VERSION) return { version: STORE_VERSION, items }

    // 1.x → 2：把「自动推断、且没有任何作用域」的全局条目标成待确认。
    // 只加标记：文本、置信度、来源都不动，也绝不猜测它属于哪个项目。
    const migrated = items.map((item) =>
      item.source === 'inferred' && !item.projectId && !item.sessionId && item.legacyInferred !== true
        ? { ...item, legacyInferred: true as const }
        : item,
    )
    this.backupLegacyFile()
    const data: StoreShape = { version: STORE_VERSION, items: migrated }
    // 迁移失败不能带走已有记忆：写盘失败时仍以内存中的条目继续服务。
    try {
      writeJsonFileAtomic(this.storePath, data)
    } catch {
      // ignore: 下次启动会再次尝试迁移
    }
    return data
  }

  /** 升级前保留一份原文件，策略可回退。已存在备份时不覆盖。 */
  private backupLegacyFile(): void {
    const backup = `${this.storePath}.v1.bak`
    if (existsSync(backup)) return
    try {
      copyFileSync(this.storePath, backup)
    } catch {
      // 备份失败不影响读取；迁移仍是纯增量标记。
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.data)
  }
}
