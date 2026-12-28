import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryInput, MemoryItem, MemorySource } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { reconcileConflicts } from './memory-conflict'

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
  /** 用户总开关：false 时停止注入、自动推断与模型工具写入（面板仍可查看/管理）。 */
  enabled?: boolean
}

/** 加密持久化后端的结构化读取结果（第十九轮）。 */
export type MemoryPersistenceReadState =
  | { kind: 'ok'; text: string }
  | { kind: 'fresh' }
  | { kind: 'missing'; message?: string }
  | {
      kind: 'unavailable'
      code?: string
      message?: string
      retryable?: boolean
      recoveryRequired?: boolean
    }
  | { kind: 'unsupported'; message?: string }
  | { kind: 'corrupt'; message?: string }

/** 可选：长期记忆文件的持久化后端（隔离加密实验接入；缺省沿用明文 memory.json）。 */
export interface MemoryPersistence {
  readState(): MemoryPersistenceReadState
  write(text: string): void
}

export type MemoryStoreHealth = 'ok' | 'missing' | 'unavailable' | 'unsupported' | 'corrupt'

export interface MemoryStoreStatus {
  health: MemoryStoreHealth
  readOnly: boolean
  code?: string
  message?: string
  retryable?: boolean
  recoveryRequired?: boolean
}

export class MemoryStoreError extends Error {
  readonly code: string
  readonly health: MemoryStoreHealth
  constructor(code: string, health: MemoryStoreHealth, message: string) {
    super(message)
    this.name = 'MemoryStoreError'
    this.code = code
    this.health = health
  }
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
  private readonly persistence: MemoryPersistence | undefined
  private health: MemoryStoreHealth = 'ok'
  private stateCode: string | undefined
  private loadError: string | undefined
  private retryable = false
  private recoveryRequired = false

  constructor(
    storePath: string = join(getConfigDir(), 'memory.json'),
    options: { persistence?: MemoryPersistence } = {},
  ) {
    this.storePath = storePath
    this.persistence = options.persistence
    this.data = this.load()
  }

  /** 索引是否处于只读（不可写）状态；加密读取异常时绝不用空数据覆盖原文件。 */
  isReadOnly(): boolean {
    return this.health !== 'ok'
  }

  getStatus(): MemoryStoreStatus {
    return {
      health: this.health,
      readOnly: this.isReadOnly(),
      ...(this.stateCode ? { code: this.stateCode } : {}),
      ...(this.loadError ? { message: this.loadError } : {}),
      ...(this.retryable ? { retryable: true } : {}),
      ...(this.recoveryRequired ? { recoveryRequired: true } : {}),
    }
  }

  private assertReadable(): void {
    if (!this.isReadOnly()) return
    throw new MemoryStoreError(
      this.stateCode ?? 'MEMORY_READ_ONLY',
      this.health,
      `长期记忆处于只读异常状态（${this.health}/${this.stateCode ?? 'UNKNOWN'}）：${this.loadError ?? ''}`.trim(),
    )
  }

  private assertWritable(): void {
    if (!this.isReadOnly()) return
    throw new MemoryStoreError(
      this.stateCode ?? 'MEMORY_READ_ONLY',
      this.health,
      `长期记忆处于只读异常状态，拒绝写入：${this.loadError ?? ''}`.trim(),
    )
  }

  /**
   * 全部条目（含其他项目的项目记忆、其他会话的私有记忆）。
   * 仅供主进程内部按作用域策略筛选，不要直接交给模型或渲染层。
   */
  all(): MemoryItem[] {
    this.assertReadable()
    return [...this.data.items].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 记忆功能总开关（缺省启用；禁用后停止注入与后台写入）。 */
  isEnabled(): boolean {
    return this.data.enabled !== false
  }

  setEnabled(enabled: boolean): void {
    this.assertWritable()
    if ((this.data.enabled !== false) === enabled) return
    this.data = { ...this.data, ...(enabled ? { enabled: undefined } : { enabled: false }) }
    this.flush()
  }

  /** 把一条记忆标记为失效（保留原条目供面板查看，不再注入模型）。 */
  invalidate(id: string, supersededBy?: string): MemoryItem {
    this.assertWritable()
    const existing = this.data.items.find((item) => item.id === id)
    if (!existing) throw new Error('记忆条目不存在')
    const now = Date.now()
    const next: MemoryItem = {
      ...existing,
      invalidatedAt: existing.invalidatedAt ?? now,
      ...(supersededBy ? { supersededBy } : {}),
      updatedAt: now,
      version: existing.version + 1,
    }
    this.data = {
      ...this.data,
      items: this.data.items.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  list(sessionId?: string): MemoryItem[] {
    this.assertReadable()
    return this.data.items
      .filter((item) => !item.sessionId || item.sessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  clearSession(sessionId: string): void {
    this.assertWritable()
    const items = this.data.items.filter((item) => item.sessionId !== sessionId)
    if (items.length === this.data.items.length) return
    this.data = { ...this.data, items }
    this.flush()
  }

  add(input: MemoryInput): MemoryItem {
    this.assertWritable()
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
      ...(input.disabled ? { disabled: true } : {}),
      ...(source === 'user' ? { confirmedAt: now } : {}),
      createdAt: now,
      updatedAt: now,
      version: 1,
    }

    this.data = { ...this.data, items: [...this.data.items, item] }
    this.reconcile(item.id, now)
    this.flush()
    return this.data.items.find((entry) => entry.id === item.id) ?? item
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        MemoryItem,
        | 'text'
        | 'source'
        | 'confidence'
        | 'projectId'
        | 'legacyInferred'
        | 'disabled'
        | 'needsConfirmation'
      >
    > & { confirmed?: boolean },
  ): MemoryItem {
    this.assertWritable()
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

    const now = Date.now()
    const textChanged = patch.text !== undefined && patch.text.trim() !== existing.text
    const next: MemoryItem = {
      ...existing,
      text,
      source: patch.source ?? existing.source,
      confidence:
        patch.confidence !== undefined ? clampConfidence(patch.confidence) : existing.confidence,
      ...(nextProjectId ? { projectId: nextProjectId } : { projectId: undefined }),
      ...(legacyInferred ? { legacyInferred: true } : { legacyInferred: undefined }),
      ...(patch.disabled !== undefined ? { disabled: patch.disabled || undefined } : {}),
      ...(patch.needsConfirmation !== undefined
        ? { needsConfirmation: patch.needsConfirmation || undefined }
        : {}),
      // 编辑/确认会把条目变成当前用户明确指令：清除失效状态并记录确认时间。
      ...(textChanged
        ? { invalidatedAt: undefined, supersededBy: undefined, needsConfirmation: undefined }
        : {}),
      ...(patch.confirmed || textChanged ? { confirmedAt: now } : {}),
      updatedAt: now,
      version: existing.version + 1,
    }

    this.data = {
      ...this.data,
      items: this.data.items.map((item) => (item.id === id ? next : item)),
    }
    if (textChanged) this.reconcile(id, now)
    this.flush()
    return this.data.items.find((item) => item.id === id) ?? next
  }

  private reconcile(changedId: string, now: number): void {
    const result = reconcileConflicts(this.data.items, changedId, now)
    this.data = { ...this.data, items: result.items }
  }

  remove(id: string): void {
    this.assertWritable()
    this.data = { ...this.data, items: this.data.items.filter((item) => item.id !== id) }
    this.flush()
  }

  private markError(
    health: MemoryStoreHealth,
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ): StoreShape {
    this.health = health
    this.stateCode = code
    this.loadError = message
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? health !== 'unavailable'
    return { version: STORE_VERSION, items: [] }
  }

  private parseItems(record: Partial<StoreShape>): MemoryItem[] {
    const rawItems = Array.isArray(record.items) ? record.items : []
    return rawItems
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
  }

  private load(): StoreShape {
    if (this.persistence) return this.loadEncrypted()
    if (!existsSync(this.storePath)) return { version: STORE_VERSION, items: [] }

    let record: Partial<StoreShape>
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return { version: STORE_VERSION, items: [] }
      record = parsed as Partial<StoreShape>
    } catch {
      return { version: STORE_VERSION, items: [] }
    }

    const items = this.parseItems(record)
    const enabledFlag = record.enabled === false ? { enabled: false as const } : {}
    const version = record.version === STORE_VERSION ? STORE_VERSION : 1
    if (version === STORE_VERSION) return { version: STORE_VERSION, items, ...enabledFlag }

    // 1.x → 2：把「自动推断、且没有任何作用域」的全局条目标成待确认。
    // 只加标记：文本、置信度、来源都不动，也绝不猜测它属于哪个项目。
    const migrated = items.map((item) =>
      item.source === 'inferred' && !item.projectId && !item.sessionId && item.legacyInferred !== true
        ? { ...item, legacyInferred: true as const }
        : item,
    )
    this.backupLegacyFile()
    const data: StoreShape = { version: STORE_VERSION, items: migrated, ...enabledFlag }
    // 迁移失败不能带走已有记忆：写盘失败时仍以内存中的条目继续服务。
    try {
      writeJsonFileAtomic(this.storePath, data)
    } catch {
      // ignore: 下次启动会再次尝试迁移
    }
    return data
  }

  private loadEncrypted(): StoreShape {
    let state: MemoryPersistenceReadState
    try {
      state = this.persistence!.readState()
    } catch (error) {
      return this.markError(
        'unavailable',
        'MEMORY_READ_FAILED',
        error instanceof Error ? error.message : String(error),
        { retryable: true },
      )
    }
    if (state.kind === 'fresh') return { version: STORE_VERSION, items: [] }
    if (state.kind === 'missing') {
      return this.markError('missing', 'MEMORY_FILE_MISSING', state.message ?? '加密长期记忆文件缺失', {
        recoveryRequired: true,
      })
    }
    if (state.kind === 'unsupported') {
      return this.markError(
        'unsupported',
        'MEMORY_FORMAT_UNSUPPORTED',
        state.message ?? '长期记忆格式版本不支持',
      )
    }
    if (state.kind === 'unavailable') {
      return this.markError(
        'unavailable',
        state.code ?? 'MEMORY_UNAVAILABLE',
        state.message ?? '加密长期记忆读取不可用',
        { retryable: state.retryable, recoveryRequired: state.recoveryRequired },
      )
    }
    if (state.kind === 'corrupt') {
      return this.markError('corrupt', 'MEMORY_CORRUPT', state.message ?? '加密长期记忆已损坏', {
        recoveryRequired: true,
      })
    }
    let record: Partial<StoreShape>
    try {
      const parsed: unknown = JSON.parse(state.text)
      if (typeof parsed !== 'object' || parsed === null) {
        return this.markError('corrupt', 'MEMORY_CORRUPT', '长期记忆结构无效', {
          recoveryRequired: true,
        })
      }
      record = parsed as Partial<StoreShape>
    } catch {
      return this.markError('corrupt', 'MEMORY_CORRUPT', '长期记忆 JSON 损坏', {
        recoveryRequired: true,
      })
    }
    const version = typeof record.version === 'number' ? record.version : 1
    if (version > STORE_VERSION) {
      return this.markError(
        'unsupported',
        'MEMORY_FORMAT_UNSUPPORTED',
        `长期记忆格式版本不支持：${version}`,
      )
    }
    const items = this.parseItems(record)
    const enabledFlag = record.enabled === false ? { enabled: false as const } : {}
    if (version === STORE_VERSION) return { version: STORE_VERSION, items, ...enabledFlag }
    // 1.x → 2：只在加密存储内迁移，不产生明文备份副本。
    const migrated = items.map((item) =>
      item.source === 'inferred' && !item.projectId && !item.sessionId && item.legacyInferred !== true
        ? { ...item, legacyInferred: true as const }
        : item,
    )
    const data: StoreShape = { version: STORE_VERSION, items: migrated, ...enabledFlag }
    try {
      this.persistence!.write(`${JSON.stringify(data, null, 2)}\n`)
    } catch {
      // 纯增量标记；写入失败不影响当前读取。
    }
    return data
  }

  /** 升级前保留一份原文件，策略可回退。已存在备份时不覆盖。仅明文模式使用。 */
  private backupLegacyFile(): void {
    if (this.persistence) return
    const backup = `${this.storePath}.v1.bak`
    if (existsSync(backup)) return
    try {
      copyFileSync(this.storePath, backup)
    } catch {
      // 备份失败不影响读取；迁移仍是纯增量标记。
    }
  }

  private flush(): void {
    this.assertWritable()
    if (this.persistence) {
      this.persistence.write(`${JSON.stringify(this.data, null, 2)}\n`)
      return
    }
    writeJsonFileAtomic(this.storePath, this.data)
  }
}
