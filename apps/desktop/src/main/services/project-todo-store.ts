import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeError, sanitizeSavedContent } from '@nioma/protocol'
import type { SavedContent, TaskRun, TodoItem } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

export interface TodoStoreShape {
  version: 1
  items: TodoItem[]
}

export interface TodoPersistenceError {
  code: string
  message: string
  retryable: boolean
  recoveryRequired: boolean
}

export type TodoPersistenceReadResult =
  | { kind: 'ok'; value: unknown }
  | { kind: 'missing' }
  | { kind: 'error'; error: TodoPersistenceError }

export interface TodoPersistence {
  read(): TodoPersistenceReadResult
  write(value: TodoStoreShape): void
}

export class ProjectTodoStoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'ProjectTodoStoreError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

interface StoreShape extends TodoStoreShape {}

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

function isLive(item: TodoItem): boolean {
  return typeof item.deletedAt !== 'number'
}

function isTaskRun(value: unknown): value is TaskRun {
  if (typeof value !== 'object' || value === null) return false
  const run = value as Partial<TaskRun>
  return (
    typeof run.id === 'string' &&
    typeof run.requestId === 'string' &&
    typeof run.taskId === 'string' &&
    typeof run.status === 'string'
  )
}

/**
 * 清洗一条记录：只保留已知字段与合法扩展字段。
 * 旧版本没有扩展字段，缺失即按普通待办处理；损坏的详情直接丢弃而不是猜测。
 */
function normalizeItem(raw: unknown): TodoItem | null {
  if (typeof raw !== 'object' || raw === null) return null
  const item = raw as Partial<TodoItem>
  if (
    typeof item.id !== 'string' ||
    typeof item.text !== 'string' ||
    typeof item.done !== 'boolean'
  ) {
    return null
  }
  const normalized: TodoItem = {
    id: item.id,
    text: item.text,
    done: item.done,
    projectId: normalizeScope(item.projectId),
    createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
  }
  if (typeof item.title === 'string' && item.title.trim()) normalized.title = item.title
  if (typeof item.pinned === 'boolean') normalized.pinned = item.pinned
  if (typeof item.rank === 'number' && Number.isFinite(item.rank)) normalized.rank = item.rank
  if (typeof item.revision === 'number' && Number.isFinite(item.revision) && item.revision > 0) {
    normalized.revision = item.revision
  }
  if (typeof item.deletedAt === 'number' && Number.isFinite(item.deletedAt)) {
    normalized.deletedAt = item.deletedAt
  }
  if (isTaskRun(item.run)) normalized.run = item.run
  if (Array.isArray(item.runs)) {
    const runs = item.runs.filter(isTaskRun).slice(0, 20)
    if (runs.length > 0) normalized.runs = runs
  }
  const content = sanitizeSavedContent(item.content)
  if (content) normalized.content = content
  return normalized
}

export interface TodoDetailInput {
  /** 更新已有任务时提供。 */
  id?: string
  /** 冲突检测：必须等于磁盘上的 revision。 */
  revision?: number
  /** 另存为：忽略 id/revision，新建一条。 */
  asCopy?: boolean
  title: string
  /** 一句话摘要（工具可读）。省略时取标题。 */
  text?: string
  content: SavedContent
  pinned?: boolean
  done?: boolean
}

/**
 * Project-scoped checklist. Todos follow the project rather than the session,
 * so a list stays visible after the user opens another session in the same
 * project; chat sessions keep an unscoped bucket.
 *
 * 同时是「任务库 · 待执行」的唯一清单：扩展字段（详情正文、引用、置顶、
 * 执行记录、软删除时间）都是可选的，旧记录缺详情时仍按普通待办工作。
 *
 * Entries are written item-wise (single add/toggle/remove per persist) so the
 * Agent tool path and the side panel can share one store without either one
 * rewriting a whole list from a blob it read earlier.
 */
export class ProjectTodoStore {
  private data: StoreShape
  private readonly storePath: string
  private readonly sessionsDir: string
  private readonly persistence: TodoPersistence | undefined
  private loadError: ProjectTodoStoreError | null = null

  constructor(
    storePath: string = join(getConfigDir(), 'todos.json'),
    sessionsDir: string = join(getConfigDir(), 'sessions'),
    persistence?: TodoPersistence,
  ) {
    this.storePath = storePath
    this.sessionsDir = sessionsDir
    this.persistence = persistence
    if (!persistence) this.backupBeforeUpgrade()
    this.data = this.load()
  }

  /** 加密模式读取失败后所有业务入口显式失败，绝不当作空清单覆盖原数据。 */
  private ensureReadable(): void {
    if (this.loadError) {
      throw new ProjectTodoStoreError(this.loadError.code, this.loadError.message, this.loadError)
    }
  }

  /**
   * 升级前备份一次：旧版只认识 text/done，若旧版回写丢扩展字段还能从备份找回。
   * 幂等——备份文件存在就不再覆盖。
   */
  private backupBeforeUpgrade(): void {
    if (!existsSync(this.storePath)) return
    const backupPath = `${this.storePath}.pre-library.bak`
    if (existsSync(backupPath)) return
    try {
      copyFileSync(this.storePath, backupPath)
    } catch {
      // 备份失败不阻止启动：写入本身仍是原子的。
    }
  }

  list(scope: Scope): TodoItem[] {
    this.ensureReadable()
    return this.data.items
      .filter((item) => sameScope(item, scope) && isLive(item))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  /** 回收站中的条目（软删除），按删除时间倒序。 */
  listDeleted(scope: Scope): TodoItem[] {
    this.ensureReadable()
    return this.data.items
      .filter((item) => sameScope(item, scope) && !isLive(item))
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
  }

  get(scope: Scope, id: string): TodoItem | undefined {
    this.ensureReadable()
    return this.data.items.find((item) => item.id === id && sameScope(item, scope) && isLive(item))
  }

  add(scope: Scope, text: string): TodoItem {
    this.ensureReadable()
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
      revision: 1,
    }

    this.data = { ...this.data, items: [...this.data.items, item] }
    this.flush()
    return item
  }

  /**
   * 新建或更新一条带详情的任务。写入携带 revision，冲突时抛稳定错误码并保留
   * 磁盘上的其他窗口写入；`asCopy` 时生成新 ID 忽略原版本。
   */
  save(scope: Scope, input: TodoDetailInput): TodoItem {
    this.ensureReadable()
    const now = Date.now()
    const title = input.title.trim() || input.content.body.trim().split(/\r?\n/)[0]?.trim() || '未命名任务'
    const text = (input.text?.trim() || title).slice(0, 500)

    if (input.id && !input.asCopy) {
      const existing = this.findInScope(scope, input.id, true)
      const currentRevision = existing.revision ?? 1
      if (input.revision !== undefined && input.revision !== currentRevision) {
        throw new Error(describeError('LIBRARY_REVISION_CONFLICT'))
      }
      const next: TodoItem = {
        ...existing,
        title,
        text,
        content: input.content,
        done: input.done ?? existing.done,
        pinned: input.pinned ?? existing.pinned,
        revision: currentRevision + 1,
        updatedAt: now,
      }
      delete next.deletedAt
      this.replace(next)
      return next
    }

    const item: TodoItem = {
      id: randomUUID(),
      text,
      title,
      done: input.done ?? false,
      ...(scope ? { projectId: scope } : {}),
      createdAt: now,
      updatedAt: now,
      content: input.content,
      pinned: input.pinned ?? false,
      revision: 1,
    }
    this.data = { ...this.data, items: [...this.data.items, item] }
    this.flush()
    return item
  }

  toggle(scope: Scope, id: string): TodoItem {
    this.ensureReadable()
    const existing = this.findInScope(scope, id)
    const next: TodoItem = { ...existing, done: !existing.done, updatedAt: Date.now() }
    this.replace(next)
    return next
  }

  setDone(scope: Scope, id: string, done: boolean): TodoItem {
    this.ensureReadable()
    const existing = this.findInScope(scope, id)
    if (existing.done === done) return existing
    const next: TodoItem = { ...existing, done, updatedAt: Date.now() }
    this.replace(next)
    return next
  }

  setPinned(scope: Scope, id: string, pinned: boolean): TodoItem {
    this.ensureReadable()
    const existing = this.findInScope(scope, id)
    const next: TodoItem = { ...existing, pinned, updatedAt: Date.now() }
    this.replace(next)
    return next
  }

  /** 批量写入手动顺序：传入的 id 按顺序赋 rank，其余条目不动。 */
  setRanks(scope: Scope, ids: string[]): void {
    this.ensureReadable()
    const rankById = new Map(ids.map((id, index) => [id, index]))
    let changed = false
    const items = this.data.items.map((item) => {
      if (!sameScope(item, scope)) return item
      const rank = rankById.get(item.id)
      if (rank === undefined) return item
      if (item.rank === rank) return item
      changed = true
      return { ...item, rank }
    })
    if (!changed) return
    this.data = { ...this.data, items }
    this.flush()
  }

  setRun(scope: Scope, id: string, run: TaskRun, runs?: TaskRun[]): TodoItem {
    this.ensureReadable()
    const existing = this.findInScope(scope, id)
    const next: TodoItem = {
      ...existing,
      run,
      ...(runs ? { runs } : {}),
      updatedAt: Date.now(),
    }
    this.replace(next)
    return next
  }

  /** 所有范围内的条目（含回收站），仅用于资源引用计数与孤儿清理。 */
  allItems(): TodoItem[] {
    this.ensureReadable()
    return [...this.data.items]
  }

  /**
   * 删除：带详情（content）的任务走可恢复的软删除，避免误删附件与正文；
   * 普通纯文本待办保持硬删除（旧行为与测试不变）。
   */
  remove(scope: Scope, id: string): void {
    this.ensureReadable()
    const existing = this.findInScope(scope, id)
    if (!existing.content) {
      this.data = { ...this.data, items: this.data.items.filter((item) => item.id !== id) }
      this.flush()
      return
    }
    const next: TodoItem = { ...existing, deletedAt: Date.now(), updatedAt: Date.now() }
    this.replace(next)
  }

  restore(scope: Scope, id: string): TodoItem {
    this.ensureReadable()
    const existing = this.findInScope(scope, id, true)
    if (isLive(existing)) return existing
    const next: TodoItem = { ...existing, updatedAt: Date.now() }
    delete next.deletedAt
    this.replace(next)
    return next
  }

  /**
   * Move a session's legacy `todo.json` entries into the owning project once.
   * Sessions created before the project-scoped store would otherwise lose
   * their list the moment the panel stops reading per-session files.
   */
  migrateSession(sessionId: string, scope: Scope): number {
    this.ensureReadable()
    if (!sessionId) return 0
    // 加密模式不读取/回写旧明文会话 todo.json，避免把明文副本重新落盘。
    if (this.persistence) return 0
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

  private replace(next: TodoItem): void {
    this.data = {
      ...this.data,
      items: this.data.items.map((item) => (item.id === next.id ? next : item)),
    }
    this.flush()
  }

  private findInScope(scope: Scope, id: string, includeDeleted = false): TodoItem {
    const existing = this.data.items.find(
      (item) => item.id === id && sameScope(item, scope) && (includeDeleted || isLive(item)),
    )
    if (!existing) {
      throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND', '待办条目不存在'))
    }
    return existing
  }

  private readLegacy(path: string): TodoItem[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const items = (parsed as LegacyShape)?.items
      if (!Array.isArray(items)) return []
      return items
        .map(normalizeItem)
        .filter((item): item is TodoItem => item !== null)
    } catch {
      return []
    }
  }

  private load(): StoreShape {
    if (this.persistence) {
      let result: TodoPersistenceReadResult
      try {
        result = this.persistence.read()
      } catch (error) {
        this.loadError = new ProjectTodoStoreError(
          'TODO_READ_FAILED',
          `项目待办读取失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: true },
        )
        return { version: 1, items: [] }
      }
      if (result.kind === 'missing') return { version: 1, items: [] }
      if (result.kind === 'error') {
        this.loadError = new ProjectTodoStoreError(result.error.code, result.error.message, result.error)
        return { version: 1, items: [] }
      }
      const parsed = result.value
      if (typeof parsed !== 'object' || parsed === null) {
        this.loadError = new ProjectTodoStoreError(
          'TODO_STORE_CORRUPT',
          '加密项目待办结构无效，拒绝按空清单覆盖',
          { recoveryRequired: true },
        )
        return { version: 1, items: [] }
      }
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) {
        this.loadError = new ProjectTodoStoreError(
          'TODO_STORE_CORRUPT',
          '加密项目待办列表无效，拒绝按空清单覆盖',
          { recoveryRequired: true },
        )
        return { version: 1, items: [] }
      }
      return {
        version: 1,
        items: items.map(normalizeItem).filter((item): item is TodoItem => item !== null),
      }
    }
    if (!existsSync(this.storePath)) return { version: 1, items: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { version: 1, items: [] }
      const items = (parsed as Partial<StoreShape>).items
      if (!Array.isArray(items)) return { version: 1, items: [] }
      return {
        version: 1,
        items: items
          .map(normalizeItem)
          .filter((item): item is TodoItem => item !== null),
      }
    } catch {
      return { version: 1, items: [] }
    }
  }

  private flush(): void {
    if (this.persistence) {
      try {
        this.persistence.write(this.data)
      } catch (error) {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : 'TODO_WRITE_FAILED'
        throw new ProjectTodoStoreError(
          code,
          `项目待办写入失败：${error instanceof Error ? error.message : String(error)}`,
          { retryable: true },
        )
      }
      return
    }
    writeJsonFileAtomic(this.storePath, this.data)
  }
}
