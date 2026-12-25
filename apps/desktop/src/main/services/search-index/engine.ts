import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import type {
  SearchField,
  SearchIndexStats,
  SearchIndexUsageStatus,
  SessionSearchResult,
  UsageQuery,
  UsageSource,
  UsageSummary,
} from '@nioma/protocol'
import {
  isSessionFormatUnsupportedError,
  parseSessionLogText,
  readSessionLogView,
  sessionEventsPath,
} from '../session-log'
import {
  HITS_PER_SESSION,
  HITS_TOTAL_DEFAULT,
  assembleSearchResult,
  buildSearchHit,
  extractTurnCandidates,
  makeSnippet,
  searchTurnsFromSource,
  type SessionDescriptor,
  type SessionSearchOutcome,
} from '../session-search-core'
import { aggregateUsage } from '../usage-aggregate'
import { parseUsageLedgerLine, type UsageLedgerEntry } from '../usage-ledger'
import type { QueryOptions, UsageLabels } from './messages'
import {
  DROP_SCHEMA_SQL,
  ENGINE_TAG,
  FTS_QUERY_SQL,
  FTS_TOKENIZER,
  INSERT_USAGE_ENTRY_SQL,
  SCHEMA_SQL,
  SCHEMA_VERSION,
  UPSERT_META_SQL,
  UPSERT_SESSION_SOURCE_SQL,
  UPSERT_USAGE_SOURCE_SQL,
} from './schema'

/**
 * 加密索引引擎（worker 线程独占）。
 *
 * - 连接：b3mc（better-sqlite3-multiple-ciphers），SQLCipher 兼容模式
 *   （`cipher='sqlcipher'` + `legacy=4`），32 字节随机密钥经 `PRAGMA key` 传入；
 *   `temp_store = MEMORY` 强制临时存储不进磁盘明文。
 * - 内容：`session_docs` 只来自当前分支的 `input` / `text` / `steps[].output`
 *   （截断 4000），与 `searchSessions` 的扫描语义共用 `session-search-core`。
 * - 一致性：每会话 `session_sources` 记录 `events.jsonl` 的 stat 快照与内容
 *   哈希、当前分支 turn id 序列哈希；查询时 stat 匹配才用 FTS，否则直接读
 *   来源并异步入队重建。
 * - 用量：`usage_sources` 记录账本文件标识、已处理字节偏移与前缀哈希；行解析
 *   复用 `parseUsageLedgerLine`，聚合复用 `aggregateUsage`，结果与
 *   `aggregateUsage(ledger.readAll(), ...)` 深等。
 *
 * 主进程不 import 本模块（见 `search-index-service.ts`）；密钥只在内存里，
 * 不写日志、不派生明文库。
 */

export type SearchIndexEngineErrorCode =
  | 'DRIVER_UNAVAILABLE'
  | 'KEY_OR_CORRUPT'
  | 'KEY_MISMATCH'
  | 'INIT_FAILED'

export class SearchIndexEngineError extends Error {
  readonly code: SearchIndexEngineErrorCode
  constructor(code: SearchIndexEngineErrorCode, message: string) {
    super(message)
    this.name = 'SearchIndexEngineError'
    this.code = code
  }
}

/** better-sqlite3 的最小结构类型，便于单测注入假驱动。 */
export interface SqliteStatement {
  run(...params: unknown[]): unknown
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqliteDatabase {
  pragma(source: string, options?: { simple?: boolean }): unknown
  exec(source: string): unknown
  prepare(source: string): SqliteStatement
  close(): unknown
}

export type SqliteDriver = (filename: string) => SqliteDatabase

function defaultDriver(filename: string): SqliteDatabase {
  return new Database(filename) as unknown as SqliteDatabase
}

export interface SourceStat {
  size: number
  mtimeMs: number
  ctimeMs: number
  ino: string
  dev: string
}

export interface DocRow {
  turnId: string
  turnIndex: number
  fieldRank: number
  field: SearchField
  text: string
  textNorm: string
}

type PreparedSession =
  | {
      kind: 'indexed'
      sessionId: string
      stat: SourceStat | null
      statJson: string | null
      contentHash: string
      branchId: string
      formatVersion: number
      damagedLines: number
      turnCount: number
      docs: DocRow[]
      readBytes: number
    }
  | {
      kind: 'failed'
      sessionId: string
      stat: SourceStat | null
      statJson: string | null
      errorCode: 'SESSION_FORMAT_UNSUPPORTED' | 'READ_FAILED'
      readBytes: number
    }
  | { kind: 'missing'; sessionId: string; stat: null; statJson: null; readBytes: 0 }

export interface SearchIndexEngineHooks {
  /** 读取并解析完一个会话之后、事务提交前（测试用于模拟文件在读写之间变化）。 */
  afterSessionRead?: (sessionId: string) => void
  /** 会话批次 COMMIT 前（测试用于注入事务失败）。 */
  beforeSessionCommit?: () => void
  /** 用量事务 COMMIT 前（测试用于注入事务失败）。 */
  beforeUsageCommit?: () => void
}

export interface SearchIndexBatchLimits {
  maxSessions?: number
  maxTextBytes?: number
  maxDurationMs?: number
}

export interface SearchIndexEngineOptions {
  dbPath: string
  sessionsDir: string
  ledgerPath: string
  key: Uint8Array
  keyId: string
  now?: () => number
  driver?: SqliteDriver
  hooks?: SearchIndexEngineHooks
  batchLimits?: SearchIndexBatchLimits
}

interface StoredSourceRow {
  stat: string | null
  state: string
  error_code: string | null
}

interface FtsRow {
  turn_id: string
  turn_index: number
  field: string
  text: string
}

interface UsageSourceRow {
  file_id: string
  size: number
  processed_offset: number
  prefix_hash: string
}

interface UsageRow {
  turn_id: string
  session_id: string
  project_id: string | null
  mode: string | null
  source: string
  channel_id: string | null
  provider: string | null
  model_id: string | null
  status: string
  at: number
  timings: string | null
  duration_ms: number | null
  input: number
  output: number
  cache_read: number
  cache_write: number
  tool_calls: number | null
  changed_files: number | null
  estimated: number
}

const LEDGER_SOURCE_KEY = 'ledger'
const MAX_INDEX_ATTEMPTS = 3
const DEFAULT_BATCH_LIMITS: Required<SearchIndexBatchLimits> = {
  maxSessions: 100,
  maxTextBytes: 4 * 1024 * 1024,
  maxDurationMs: 100,
}
const PREFIX_HASH_BYTES = 4096
const USAGE_READ_CHUNK_LIMIT = 64 * 1024 * 1024

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === code
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** 读来源文件的 stat 快照；文件不存在（ENOENT）返回 null，其他错误上抛。 */
export function statSourceFile(filePath: string): SourceStat | null {
  try {
    const st = statSync(filePath)
    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: String(st.ino),
      dev: String(st.dev),
    }
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return null
    throw error
  }
}

/**
 * 来源版本比较：size/mtimeMs/ctimeMs 全等，且两边 ino/dev 都非 0 时相等。
 * 两边都为 null（文件不存在）视为相等，对应 `missing` 状态的新鲜判定。
 */
export function statEquals(a: SourceStat | null, b: SourceStat | null): boolean {
  if (a === null || b === null) return a === b
  if (a.size !== b.size || a.mtimeMs !== b.mtimeMs || a.ctimeMs !== b.ctimeMs) return false
  const meaningful = (value: string): boolean => value !== '' && value !== '0'
  if (meaningful(a.ino) && meaningful(b.ino) && a.ino !== b.ino) return false
  if (meaningful(a.dev) && meaningful(b.dev) && a.dev !== b.dev) return false
  return true
}

/** 存储的 stat JSON 严格校验：任何字段缺失/类型不对都视为不等（ok:false）。 */
export function parseStoredStat(json: string | null): { ok: boolean; stat: SourceStat | null } {
  if (json === null) return { ok: true, stat: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { ok: false, stat: null }
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, stat: null }
  const raw = parsed as Record<string, unknown>
  if (
    typeof raw.size !== 'number' ||
    !Number.isFinite(raw.size) ||
    typeof raw.mtimeMs !== 'number' ||
    !Number.isFinite(raw.mtimeMs) ||
    typeof raw.ctimeMs !== 'number' ||
    !Number.isFinite(raw.ctimeMs) ||
    typeof raw.ino !== 'string' ||
    typeof raw.dev !== 'string'
  ) {
    return { ok: false, stat: null }
  }
  return {
    ok: true,
    stat: {
      size: raw.size,
      mtimeMs: raw.mtimeMs,
      ctimeMs: raw.ctimeMs,
      ino: raw.ino,
      dev: raw.dev,
    },
  }
}

/** FTS5 短语：双引号包裹，内部 `"` 翻倍；作为绑定参数传入，不拼 SQL 文本。 */
export function ftsPhrase(needle: string): string {
  return `"${needle.replaceAll('"', '""')}"`
}

function cipherInfoIsSqlcipher(info: unknown): boolean {
  try {
    return JSON.stringify(info ?? null).toLowerCase().includes('sqlcipher')
  } catch {
    return false
  }
}

function readFully(fd: number, buffer: Buffer, length: number, position: number): number {
  let total = 0
  while (total < length) {
    const n = readSync(fd, buffer, total, length - total, position + total)
    if (n <= 0) break
    total += n
  }
  return total
}

export class SearchIndexEngine {
  private readonly dbPath: string
  private readonly sessionsDir: string
  private readonly ledgerPath: string
  private readonly now: () => number
  private readonly driver: SqliteDriver
  private readonly hooks: SearchIndexEngineHooks
  private readonly batchLimits: Required<SearchIndexBatchLimits>

  private key: Buffer
  private keyId: string
  private db: SqliteDatabase | null = null
  private statements: ReturnType<SearchIndexEngine['prepareStatements']> | null = null

  /** 测试/诊断计数：FTS 路径、来源扫描、跳过（failed）各触发了多少次。 */
  readonly counters = { ftsQueries: 0, sourceScans: 0, skipped: 0 }

  private members = new Set<string>()
  private pendingOrder: string[] = []
  private pendingSet = new Set<string>()
  private staleSet = new Set<string>()
  private attempts = new Map<string, number>()
  private lastErrorCode: string | undefined
  private wasCleanShutdown = false

  constructor(options: SearchIndexEngineOptions) {
    this.dbPath = options.dbPath
    this.sessionsDir = options.sessionsDir
    this.ledgerPath = options.ledgerPath
    this.now = options.now ?? (() => Date.now())
    this.driver = options.driver ?? defaultDriver
    this.hooks = options.hooks ?? {}
    this.batchLimits = { ...DEFAULT_BATCH_LIMITS, ...options.batchLimits }
    this.key = Buffer.from(options.key)
    this.keyId = options.keyId

    try {
      this.probeCapabilities()
      this.db = this.openAndInit(true)
      this.statements = this.prepareStatements()
    } catch (error) {
      this.close()
      if (error instanceof SearchIndexEngineError) throw error
      throw new SearchIndexEngineError('INIT_FAILED', `索引库初始化失败：${errorMessage(error)}`)
    }
  }

  // ------------------------------------------------------------ open / schema

  /**
   * 能力探测在 `:memory:` 上执行，绝不在探测失败时创建/打开磁盘文件。
   * 驱动缺失、无 SQLite3MultipleCiphers、cipher 模式不生效或 FTS5 trigram
   * 不可用都归为 DRIVER_UNAVAILABLE。
   */
  private probeCapabilities(): void {
    let probe: SqliteDatabase
    try {
      probe = this.driver(':memory:')
    } catch (error) {
      throw new SearchIndexEngineError(
        'DRIVER_UNAVAILABLE',
        `无法加载加密 SQLite 驱动：${errorMessage(error)}`,
      )
    }
    try {
      probe.pragma('temp_store = MEMORY')
      probe.pragma("cipher='sqlcipher'")
      probe.pragma('legacy=4')
      const cipherInfo = probe.pragma('cipher')
      if (!cipherInfoIsSqlcipher(cipherInfo)) {
        throw new Error('cipher 模式未生效')
      }
      const versionRow = probe.prepare('SELECT sqlite3mc_version() AS v').get() as
        | { v?: unknown }
        | undefined
      if (!versionRow || typeof versionRow.v !== 'string' || !versionRow.v) {
        throw new Error('缺少 SQLite3MultipleCiphers')
      }
      probe.exec("CREATE VIRTUAL TABLE probe_fts USING fts5(x, tokenize='trigram case_sensitive 1')")
      probe.exec('DROP TABLE probe_fts')
    } catch (error) {
      if (error instanceof SearchIndexEngineError) throw error
      throw new SearchIndexEngineError(
        'DRIVER_UNAVAILABLE',
        `加密索引能力探测失败：${errorMessage(error)}`,
      )
    } finally {
      try {
        probe.close()
      } catch {
        // 探测连接关闭失败无关紧要。
      }
    }
  }

  private keyPragma(): string {
    const passphrase = this.key.toString('base64').replaceAll("'", "''")
    return `key='${passphrase}'`
  }

  private openAndInit(allowCorruptReset: boolean): SqliteDatabase {
    if (this.key.length === 0) {
      throw new SearchIndexEngineError('KEY_OR_CORRUPT', '索引密钥为空')
    }
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
    let db: SqliteDatabase
    try {
      db = this.driver(this.dbPath)
    } catch (error) {
      throw new SearchIndexEngineError('INIT_FAILED', `打开索引库失败：${errorMessage(error)}`)
    }
    let closed = false
    try {
      // 顺序与 P0 验证一致：temp_store 先于一切；cipher/legacy 先于 key。
      db.pragma('temp_store = MEMORY')
      db.pragma("cipher='sqlcipher'")
      db.pragma('legacy=4')
      db.pragma(this.keyPragma())
      db.pragma('temp_store = MEMORY')

      try {
        db.prepare('SELECT count(*) AS n FROM sqlite_master').get()
      } catch (error) {
        // 错误密钥、普通 SQLite 文件或非数据库文件都在这里失败：保留原文件。
        throw new SearchIndexEngineError(
          'KEY_OR_CORRUPT',
          `索引库无法解密：${errorMessage(error)}`,
        )
      }

      let check: unknown
      try {
        check = db.pragma('quick_check', { simple: true })
      } catch (error) {
        check = error
      }
      if (check !== 'ok') {
        // 密钥已确认可用（sqlite_master 可读）但结构损坏：派生库允许删库重建。
        try {
          db.close()
        } catch {
          // ignore
        }
        closed = true
        if (!allowCorruptReset) {
          throw new SearchIndexEngineError('INIT_FAILED', '索引库完整性检查失败')
        }
        this.removeDbFiles()
        return this.openAndInit(false)
      }

      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('busy_timeout = 5000')
      db.pragma('cache_size = -16000')

      this.initializeSchema(db)
      return db
    } catch (error) {
      if (!closed) {
        try {
          db.close()
        } catch {
          // ignore
        }
      }
      throw error
    }
  }

  private initializeSchema(db: SqliteDatabase): void {
    const userVersion = Number(db.pragma('user_version', { simple: true }))
    const hasMeta =
      Number(
        (
          db
            .prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'index_meta'")
            .get() as { n: number }
        ).n,
      ) > 0

    let recreate = true
    let priorClean: string | undefined
    if (userVersion === SCHEMA_VERSION && hasMeta) {
      const meta = this.readMetaMap(db)
      if (meta.engine === ENGINE_TAG && meta.schema_version === String(SCHEMA_VERSION)) {
        const storedKeyId = meta.key_id
        if (storedKeyId && storedKeyId !== this.keyId) {
          throw new SearchIndexEngineError('KEY_MISMATCH', '索引密钥与库内记录的密钥标识不匹配')
        }
        recreate = false
        priorClean = meta.last_clean_shutdown
      }
    }

    if (recreate) {
      this.dropSchema(db)
      db.exec(SCHEMA_SQL)
      db.pragma(`user_version = ${SCHEMA_VERSION}`)
      this.writeMeta(db, {
        schema_version: String(SCHEMA_VERSION),
        engine: ENGINE_TAG,
        created_at: String(this.now()),
        fts_tokenizer: FTS_TOKENIZER,
        key_id: this.keyId,
      })
    }
    this.wasCleanShutdown = priorClean === '1'
    // 运行期间标记为未干净退出；shutdown 时置 '1'。
    this.setMeta(db, 'last_clean_shutdown', '0')
  }

  private readMetaMap(db: SqliteDatabase): Record<string, string> {
    const rows = db.prepare('SELECT key, value FROM index_meta').all() as Array<{
      key: string
      value: string
    }>
    const meta: Record<string, string> = {}
    for (const row of rows) meta[row.key] = row.value
    return meta
  }

  private writeMeta(db: SqliteDatabase, meta: Record<string, string>): void {
    const stmt = db.prepare(UPSERT_META_SQL)
    for (const [key, value] of Object.entries(meta)) stmt.run(key, value)
  }

  private setMeta(db: SqliteDatabase, key: string, value: string): void {
    db.prepare(UPSERT_META_SQL).run(key, value)
  }

  private dropSchema(db: SqliteDatabase): void {
    for (const statement of DROP_SCHEMA_SQL.split(';')) {
      const trimmed = statement.trim()
      if (!trimmed) continue
      db.exec(trimmed)
    }
    // 清理不属于当前 schema 的残留表（旧版本/未知布局都是派生数据）。
    const leftovers = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>
    for (const table of leftovers) {
      const quoted = table.name.replaceAll('"', '""')
      db.exec(`DROP TABLE IF EXISTS "${quoted}"`)
    }
  }

  private removeDbFiles(): void {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try {
        rmSync(`${this.dbPath}${suffix}`, { force: true })
      } catch {
        // 删除失败最多导致下次打开再次判定损坏。
      }
    }
  }

  private prepareStatements() {
    const db = this.requireDb()
    return {
      deleteDocs: db.prepare('DELETE FROM session_docs WHERE session_id = ?'),
      insertDoc: db.prepare(
        `INSERT INTO session_docs (session_id, turn_id, turn_index, field_rank, field, text, text_norm)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
      upsertSource: db.prepare(UPSERT_SESSION_SOURCE_SQL),
      selectSource: db.prepare(
        'SELECT stat, state, error_code FROM session_sources WHERE session_id = ?',
      ),
      selectSourceIds: db.prepare('SELECT session_id FROM session_sources'),
      deleteSource: db.prepare('DELETE FROM session_sources WHERE session_id = ?'),
      ftsQuery: db.prepare(FTS_QUERY_SQL),
      selectUsageSource: db.prepare(
        'SELECT file_id, size, processed_offset, prefix_hash FROM usage_sources WHERE source_key = ?',
      ),
      deleteUsageEntries: db.prepare('DELETE FROM usage_entries WHERE source_key = ?'),
      deleteUsageSource: db.prepare('DELETE FROM usage_sources WHERE source_key = ?'),
      insertUsage: db.prepare(INSERT_USAGE_ENTRY_SQL),
      upsertUsageSource: db.prepare(UPSERT_USAGE_SOURCE_SQL),
      selectUsageEntries: db.prepare(
        `SELECT turn_id, session_id, project_id, mode, source, channel_id, provider, model_id,
                status, at, timings, duration_ms, input, output, cache_read, cache_write,
                tool_calls, changed_files, estimated
         FROM usage_entries WHERE source_key = ? ORDER BY byte_offset`,
      ),
    }
  }

  private requireDb(): SqliteDatabase {
    if (!this.db) throw new Error('索引库已关闭')
    return this.db
  }

  private requireStatements(): NonNullable<SearchIndexEngine['statements']> {
    if (!this.statements) throw new Error('索引库已关闭')
    return this.statements
  }

  // -------------------------------------------------------------- membership

  /** 全量成员同步：清理孤儿行、按 stat 比对把缺失/过期的会话入队。 */
  syncSessions(sessionIds: readonly string[]): SearchIndexStats {
    const db = this.requireDb()
    const stmts = this.requireStatements()
    const members = new Set(sessionIds)
    this.members = members

    this.pendingOrder = this.pendingOrder.filter((id) => members.has(id))
    this.pendingSet = new Set(this.pendingOrder)
    this.staleSet = new Set([...this.staleSet].filter((id) => members.has(id)))
    for (const id of [...this.attempts.keys()]) {
      if (!members.has(id)) this.attempts.delete(id)
    }

    const existing = stmts.selectSourceIds.all() as Array<{ session_id: string }>
    const orphans = existing.map((row) => row.session_id).filter((id) => !members.has(id))
    if (orphans.length > 0) {
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const id of orphans) {
          stmts.deleteDocs.run(id)
          stmts.deleteSource.run(id)
          this.staleSet.delete(id)
        }
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        throw error
      }
    }

    for (const id of members) {
      const row = stmts.selectSource.get(id) as StoredSourceRow | undefined
      if (!row) {
        this.enqueueStale(id)
        continue
      }
      const stored = parseStoredStat(row.stat)
      const current = this.currentStat(id)
      const fresh = stored.ok && current.ok && statEquals(stored.stat, current.stat)
      if (fresh) {
        this.staleSet.delete(id)
        this.attempts.delete(id)
      } else {
        this.enqueueStale(id)
      }
    }
    return this.stats()
  }

  /** 会话日志变化通知：加入成员并排队重建（防抖由主进程合并）。 */
  touch(sessionIds: readonly string[]): SearchIndexStats {
    this.requireDb()
    for (const id of sessionIds) {
      this.members.add(id)
      this.attempts.delete(id)
      this.enqueueStale(id)
    }
    return this.stats()
  }

  /** 会话被删除/项目移除：立刻清行并从成员剔除（旧任务被成员检查挡住）。 */
  remove(sessionIds: readonly string[]): SearchIndexStats {
    const db = this.requireDb()
    const stmts = this.requireStatements()
    const ids = [...new Set(sessionIds)]
    if (ids.length === 0) return this.stats()
    const removeSet = new Set(ids)
    for (const id of ids) {
      this.members.delete(id)
      this.staleSet.delete(id)
      this.attempts.delete(id)
    }
    this.pendingOrder = this.pendingOrder.filter((id) => !removeSet.has(id))
    this.pendingSet = new Set(this.pendingOrder)

    db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of ids) {
        stmts.deleteDocs.run(id)
        stmts.deleteSource.run(id)
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
      throw error
    }
    return this.stats()
  }

  private enqueueStale(id: string): void {
    if (!this.members.has(id)) return
    this.staleSet.add(id)
    if (!this.pendingSet.has(id)) {
      this.pendingSet.add(id)
      this.pendingOrder.push(id)
    }
  }

  private requeueStale(id: string): void {
    if (!this.members.has(id)) return
    this.staleSet.add(id)
    const next = (this.attempts.get(id) ?? 0) + 1
    this.attempts.set(id, next)
    if (next <= MAX_INDEX_ATTEMPTS && !this.pendingSet.has(id)) {
      this.pendingSet.add(id)
      this.pendingOrder.push(id)
    }
  }

  private currentStat(sessionId: string): { ok: boolean; stat: SourceStat | null } {
    try {
      return { ok: true, stat: statSourceFile(sessionEventsPath(this.sessionsDir, sessionId)) }
    } catch {
      return { ok: false, stat: null }
    }
  }

  // ------------------------------------------------------------- indexing

  /**
   * 处理一批待重建会话（上限：会话数 / 文本字节 / 耗时，先到者）。
   * 返回是否还有剩余任务；runtime 在每批之间让出事件循环给查询消息。
   */
  processPendingBatch(): boolean {
    if (!this.db || this.pendingOrder.length === 0) return false
    const startedAt = this.now()
    const prepared: PreparedSession[] = []
    let textBytes = 0

    while (this.pendingOrder.length > 0) {
      if (prepared.length >= this.batchLimits.maxSessions) break
      if (prepared.length > 0 && this.now() - startedAt >= this.batchLimits.maxDurationMs) break
      if (textBytes >= this.batchLimits.maxTextBytes) break
      const id = this.pendingOrder.shift()
      if (id === undefined) break
      this.pendingSet.delete(id)
      if (!this.members.has(id)) continue
      const item = this.prepareSession(id)
      prepared.push(item)
      textBytes += item.readBytes
    }

    if (prepared.length > 0) this.commitBatch(prepared)
    return this.pendingOrder.length > 0
  }

  private prepareSession(sessionId: string): PreparedSession {
    const filePath = sessionEventsPath(this.sessionsDir, sessionId)
    let stat: SourceStat | null
    try {
      stat = statSourceFile(filePath)
    } catch {
      return {
        kind: 'failed',
        sessionId,
        stat: null,
        statJson: null,
        errorCode: 'READ_FAILED',
        readBytes: 0,
      }
    }
    if (stat === null) {
      return { kind: 'missing', sessionId, stat: null, statJson: null, readBytes: 0 }
    }
    const statJson = JSON.stringify(stat)
    let bytes: Buffer
    try {
      bytes = readFileSync(filePath)
    } catch {
      return { kind: 'failed', sessionId, stat, statJson, errorCode: 'READ_FAILED', readBytes: 0 }
    }
    const contentHash = sha256Hex(bytes)
    let turns
    let formatVersion: number
    let damagedLines: number
    try {
      const parsed = parseSessionLogText(bytes.toString('utf8'))
      turns = parsed.turns
      formatVersion = parsed.formatVersion
      damagedLines = parsed.damagedLines
    } catch (error) {
      return {
        kind: 'failed',
        sessionId,
        stat,
        statJson,
        errorCode: isSessionFormatUnsupportedError(error) ? 'SESSION_FORMAT_UNSUPPORTED' : 'READ_FAILED',
        readBytes: bytes.length,
      }
    }
    this.hooks.afterSessionRead?.(sessionId)

    const docs: DocRow[] = []
    for (const [index, turn] of turns.entries()) {
      for (const candidate of extractTurnCandidates(turn)) {
        if (!candidate.text) continue
        docs.push({
          turnId: turn.id,
          turnIndex: index + 1,
          fieldRank: candidate.fieldRank,
          field: candidate.field,
          text: candidate.text,
          textNorm: candidate.text.toLowerCase(),
        })
      }
    }
    const branchId = sha256Hex(turns.map((turn) => turn.id).join('\n'))
    return {
      kind: 'indexed',
      sessionId,
      stat,
      statJson,
      contentHash,
      branchId,
      formatVersion,
      damagedLines,
      turnCount: turns.length,
      docs,
      readBytes: bytes.length,
    }
  }

  private stillFresh(item: PreparedSession): boolean {
    if (item.kind === 'missing') {
      try {
        return statSourceFile(sessionEventsPath(this.sessionsDir, item.sessionId)) === null
      } catch {
        return false
      }
    }
    if (item.kind === 'failed' && item.stat === null) return true
    const current = this.currentStat(item.sessionId)
    return current.ok && statEquals(item.stat, current.stat)
  }

  private commitBatch(prepared: PreparedSession[]): void {
    const db = this.requireDb()
    const stmts = this.requireStatements()
    const indexedAt = this.now()
    const requeue = new Set<string>()
    try {
      db.exec('BEGIN IMMEDIATE')
      for (const item of prepared) {
        // 提交前复核：会话已被移除或来源在读取后变化 → 丢弃本次结果。
        if (!this.members.has(item.sessionId)) continue
        if (!this.stillFresh(item)) {
          requeue.add(item.sessionId)
          continue
        }
        db.exec('SAVEPOINT session_write')
        try {
          if (item.kind === 'indexed') {
            stmts.deleteDocs.run(item.sessionId)
            for (const doc of item.docs) {
              stmts.insertDoc.run(
                item.sessionId,
                doc.turnId,
                doc.turnIndex,
                doc.fieldRank,
                doc.field,
                doc.text,
                doc.textNorm,
              )
            }
            stmts.upsertSource.run(
              item.sessionId,
              item.statJson,
              item.contentHash,
              item.branchId,
              item.formatVersion,
              item.damagedLines,
              item.turnCount,
              'indexed',
              null,
              indexedAt,
            )
          } else if (item.kind === 'failed') {
            stmts.deleteDocs.run(item.sessionId)
            stmts.upsertSource.run(
              item.sessionId,
              item.statJson,
              null,
              null,
              null,
              0,
              0,
              'failed',
              item.errorCode,
              indexedAt,
            )
          } else {
            stmts.deleteDocs.run(item.sessionId)
            stmts.upsertSource.run(
              item.sessionId,
              null,
              null,
              null,
              null,
              0,
              0,
              'missing',
              null,
              indexedAt,
            )
          }
          db.exec('RELEASE session_write')
          this.staleSet.delete(item.sessionId)
          this.attempts.delete(item.sessionId)
        } catch {
          try {
            db.exec('ROLLBACK TO session_write')
            db.exec('RELEASE session_write')
          } catch {
            // 回滚到保存点失败时外层事务仍会整体回滚。
          }
          requeue.add(item.sessionId)
        }
      }
      this.hooks.beforeSessionCommit?.()
      db.exec('COMMIT')
    } catch {
      try {
        db.exec('ROLLBACK')
      } catch {
        // ignore
      }
      this.lastErrorCode = 'INDEX_UNAVAILABLE'
      for (const item of prepared) {
        if (this.members.has(item.sessionId)) requeue.add(item.sessionId)
      }
    }
    for (const id of requeue) this.requeueStale(id)
  }

  // --------------------------------------------------------------- query

  /**
   * 检索：与 `searchSessions` 同一套拼装循环与截断语义；fresh 且已索引的
   * 会话走 FTS trigram 候选（JS 复核），其余（短查询、stale、失败、缺失）
   * 按会话回退来源扫描 / 跳过 / 空结果。
   */
  query(input: {
    query: string
    options?: QueryOptions
    sessions: readonly SessionDescriptor[]
  }): SessionSearchResult {
    this.requireDb()
    const needle = input.query.trim().toLowerCase()
    if (!needle) return { hits: [], scanned: 0, skipped: 0, truncated: false }
    const limit = input.options?.limit ?? HITS_TOTAL_DEFAULT
    const perSessionLimit = input.options?.perSessionLimit ?? HITS_PER_SESSION
    const short = [...needle].length < 3

    return assembleSearchResult(
      input.sessions,
      (session) => this.sessionOutcome(session, needle, perSessionLimit, short),
      { limit },
    )
  }

  private sessionOutcome(
    session: SessionDescriptor,
    needle: string,
    perSessionLimit: number,
    short: boolean,
  ): SessionSearchOutcome {
    const stmts = this.requireStatements()
    const row = stmts.selectSource.get(session.id) as StoredSourceRow | undefined
    if (row) {
      const stored = parseStoredStat(row.stat)
      const current = this.currentStat(session.id)
      if (stored.ok && current.ok && statEquals(stored.stat, current.stat)) {
        if (row.state === 'failed') {
          // 只有未来格式（文件自身稳定属性）按 skipped 记忆；瞬时读失败（EMFILE/
          // EACCES 等）不能当成 fresh failed 永久跳过——那会与扫描结果分叉。
          if (row.error_code === 'READ_FAILED') {
            this.markStale(session.id)
            return this.sourceScan(session, needle, perSessionLimit)
          }
          this.counters.skipped += 1
          return { kind: 'skipped' }
        }
        if (row.state === 'missing') return { kind: 'ok', hits: [], truncated: false }
        if (row.state === 'indexed') {
          if (short) return this.sourceScan(session, needle, perSessionLimit)
          return this.ftsSessionOutcome(session, needle, perSessionLimit)
        }
      }
    }
    this.markStale(session.id)
    return this.sourceScan(session, needle, perSessionLimit)
  }

  private markStale(sessionId: string): void {
    if (!this.members.has(sessionId)) return
    this.staleSet.add(sessionId)
    if (!this.pendingSet.has(sessionId) && (this.attempts.get(sessionId) ?? 0) < MAX_INDEX_ATTEMPTS) {
      this.pendingSet.add(sessionId)
      this.pendingOrder.push(sessionId)
    }
  }

  private sourceScan(
    session: SessionDescriptor,
    needle: string,
    perSessionLimit: number,
  ): SessionSearchOutcome {
    this.counters.sourceScans += 1
    const filePath = sessionEventsPath(this.sessionsDir, session.id)
    let turns
    try {
      turns = readSessionLogView(filePath).turns
    } catch {
      return { kind: 'skipped' }
    }
    const found = searchTurnsFromSource(session, turns, needle, perSessionLimit)
    return { kind: 'ok', hits: found.hits, truncated: found.truncated }
  }

  private ftsSessionOutcome(
    session: SessionDescriptor,
    needle: string,
    perSessionLimit: number,
  ): SessionSearchOutcome {
    this.counters.ftsQueries += 1
    const stmts = this.requireStatements()
    let rows: FtsRow[]
    try {
      rows = stmts.ftsQuery.all(
        ftsPhrase(needle),
        session.id,
        perSessionLimit + 1,
      ) as unknown as FtsRow[]
    } catch {
      this.lastErrorCode = 'FTS_ERROR'
      return this.sourceScan(session, needle, perSessionLimit)
    }

    const hits = []
    let truncated = false
    for (const row of rows) {
      const at = row.text.toLowerCase().indexOf(needle)
      if (at < 0) {
        // FTS 与扫描不一致（理论不应发生）：该会话整段回退来源扫描。
        this.lastErrorCode = 'FTS_ERROR'
        return this.sourceScan(session, needle, perSessionLimit)
      }
      if (hits.length >= perSessionLimit) {
        truncated = true
        break
      }
      const { snippet, matchStart } = makeSnippet(row.text, at, needle.length)
      hits.push(
        buildSearchHit({
          session,
          turnId: row.turn_id,
          turnNumber: Number(row.turn_index),
          field: row.field as SearchField,
          snippet,
          matchStart,
          matchLength: needle.length,
        }),
      )
    }
    if (rows.length > perSessionLimit) truncated = true
    return { kind: 'ok', hits, truncated }
  }

  // --------------------------------------------------------------- usage

  /**
   * 把 `usage-ledger.jsonl` 的增量镜像到 `usage_entries`。
   *
   * 状态行的更新与偏移推进同一事务：提交前崩溃则整批回滚（下次从旧偏移
   * 重读，不重不漏）；提交后即幂等（按 byte_offset 唯一兜底）。
   */
  syncUsage(): void {
    const db = this.requireDb()
    const stmts = this.requireStatements()

    if (!existsSync(this.ledgerPath)) {
      const row = stmts.selectUsageSource.get(LEDGER_SOURCE_KEY)
      if (row !== undefined) {
        db.exec('BEGIN IMMEDIATE')
        try {
          stmts.deleteUsageEntries.run(LEDGER_SOURCE_KEY)
          stmts.deleteUsageSource.run(LEDGER_SOURCE_KEY)
          db.exec('COMMIT')
        } catch (error) {
          try {
            db.exec('ROLLBACK')
          } catch {
            // ignore
          }
          throw error
        }
      }
      return
    }

    let fd: number
    try {
      fd = openSync(this.ledgerPath, 'r')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return
      throw error
    }

    try {
      const st = fstatSync(fd)
      const fileSize = st.size
      const fileId = st.ino === 0 ? `${st.dev}:bt:${st.birthtimeMs}` : `${st.dev}:${st.ino}`

      const prefixLength = Math.min(PREFIX_HASH_BYTES, fileSize)
      const prefixBuffer = Buffer.allocUnsafe(prefixLength)
      const prefixRead = readFully(fd, prefixBuffer, prefixLength, 0)
      const prefixHash = sha256Hex(prefixBuffer.subarray(0, prefixRead))

      const sourceRow = stmts.selectUsageSource.get(LEDGER_SOURCE_KEY) as
        | UsageSourceRow
        | undefined
      let offset = 0
      let rebuild = true
      if (
        sourceRow !== undefined &&
        sourceRow.file_id === fileId &&
        fileSize >= Number(sourceRow.processed_offset) &&
        sourceRow.prefix_hash === prefixHash
      ) {
        offset = Number(sourceRow.processed_offset)
        rebuild = false
      }
      // 只追加且未变的常见路径：不读数据、不写事务。
      if (!rebuild && offset === fileSize) return

      const remaining = fileSize - offset
      if (remaining > USAGE_READ_CHUNK_LIMIT) {
        throw new Error('用量账本单次增量过大')
      }
      const buffer = Buffer.allocUnsafe(remaining)
      const got = readFully(fd, buffer, remaining, offset)
      const data = buffer.subarray(0, got)
      const effectiveSize = offset + got

      const toInsert: Array<{ byteOffset: number; entry: UsageLedgerEntry }> = []
      let lineStart = offset
      let cursor = 0
      while (cursor < data.length) {
        const newline = data.indexOf(0x0a, cursor)
        if (newline < 0) break
        const line = data
          .subarray(cursor, newline)
          .toString('utf8')
          .replace(/\r$/, '')
        const entry = parseUsageLedgerLine(line)
        if (entry) toInsert.push({ byteOffset: lineStart, entry })
        cursor = newline + 1
        lineStart = offset + cursor
      }

      let newOffset: number
      if (cursor < data.length) {
        const tail = data
          .subarray(cursor)
          .toString('utf8')
          .replace(/\r$/, '')
        const tailEntry = tail.trim() ? parseUsageLedgerLine(tail) : null
        if (tailEntry) {
          toInsert.push({ byteOffset: lineStart, entry: tailEntry })
          newOffset = effectiveSize
        } else {
          // 半行：不插入，偏移停在最后一个换行之后，下次从该处重读。
          newOffset = lineStart
        }
      } else {
        newOffset = lineStart
      }

      const updatedAt = this.now()
      db.exec('BEGIN IMMEDIATE')
      try {
        if (rebuild) {
          stmts.deleteUsageEntries.run(LEDGER_SOURCE_KEY)
          stmts.deleteUsageSource.run(LEDGER_SOURCE_KEY)
        }
        for (const item of toInsert) {
          const entry = item.entry
          stmts.insertUsage.run(
            LEDGER_SOURCE_KEY,
            item.byteOffset,
            entry.turnId,
            entry.sessionId,
            entry.projectId ?? null,
            entry.mode ?? null,
            entry.source,
            entry.channelId ?? null,
            entry.provider ?? null,
            entry.modelId ?? null,
            entry.status,
            entry.at,
            entry.timings === undefined ? null : JSON.stringify(entry.timings),
            entry.durationMs ?? null,
            entry.input,
            entry.output,
            entry.cacheRead,
            entry.cacheWrite,
            entry.toolCalls ?? null,
            entry.changedFiles ?? null,
            entry.estimated ? 1 : 0,
          )
        }
        stmts.upsertUsageSource.run(
          LEDGER_SOURCE_KEY,
          fileId,
          effectiveSize,
          newOffset,
          prefixHash,
          updatedAt,
        )
        this.hooks.beforeUsageCommit?.()
        db.exec('COMMIT')
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
        throw error
      }
    } finally {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }

  /** 全量读回索引里的用量行（按 byte_offset 升序，等价于账本文件行序）。 */
  usageEntries(): UsageLedgerEntry[] {
    const stmts = this.requireStatements()
    const rows = stmts.selectUsageEntries.all(LEDGER_SOURCE_KEY) as unknown as UsageRow[]
    return rows.map((row) => this.toLedgerEntry(row))
  }

  private toLedgerEntry(row: UsageRow): UsageLedgerEntry {
    const input = Number(row.input)
    const output = Number(row.output)
    const cacheRead = Number(row.cache_read)
    const cacheWrite = Number(row.cache_write)
    // 与 parseUsageLedgerLine 的输出逐字段一致（含 spread 带出的 total）。
    const entry: UsageLedgerEntry & { total: number } = {
      version: 1,
      turnId: row.turn_id,
      sessionId: row.session_id,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.mode === 'agent' || row.mode === 'chat' ? { mode: row.mode } : {}),
      source: row.source as UsageSource,
      ...(row.channel_id ? { channelId: row.channel_id } : {}),
      ...(row.provider ? { provider: row.provider } : {}),
      ...(row.model_id ? { modelId: row.model_id } : {}),
      status: row.status as UsageLedgerEntry['status'],
      ...(row.timings !== null
        ? { timings: JSON.parse(row.timings) as UsageLedgerEntry['timings'] }
        : {}),
      at: Number(row.at),
      ...(row.duration_ms !== null ? { durationMs: Number(row.duration_ms) } : {}),
      input,
      output,
      cacheRead,
      cacheWrite,
      total: input + output + cacheRead + cacheWrite,
      ...(row.tool_calls !== null ? { toolCalls: Number(row.tool_calls) } : {}),
      ...(row.changed_files !== null ? { changedFiles: Number(row.changed_files) } : {}),
      ...(Number(row.estimated) === 1 ? { estimated: true as const } : {}),
    }
    return entry
  }

  /** 同步增量后聚合并返回 `UsageSummary`；标签映射由主进程随请求传入。 */
  usageSummary(query: UsageQuery, labels: UsageLabels): UsageSummary {
    this.syncUsage()
    const entries = this.usageEntries()
    const channelNames = new Map(labels.channels.map((channel) => [channel.id, channel.label]))
    const projectNames = new Map(labels.projects.map((project) => [project.id, project.name]))
    return aggregateUsage(entries, query, {
      labelFor: (kind, key) => {
        if (kind === 'channel') return channelNames.get(key)
        if (kind === 'project') return projectNames.get(key)
        return undefined
      },
    })
  }

  private usageStats(): SearchIndexUsageStatus | undefined {
    const db = this.requireDb()
    const row = db
      .prepare(
        `SELECT processed_offset, updated_at,
                (SELECT COUNT(*) FROM usage_entries WHERE source_key = 'ledger') AS entries
         FROM usage_sources WHERE source_key = 'ledger'`,
      )
      .get() as { processed_offset: number; updated_at: number; entries: number } | undefined
    if (!row) return undefined
    return {
      processedOffset: Number(row.processed_offset),
      entries: Number(row.entries),
      lastSyncAt: Number(row.updated_at),
    }
  }

  /** 诊断：读取一个会话的来源版本行（测试断言用）。 */
  sourceRecord(sessionId: string):
    | {
        state: string
        contentHash: string | null
        branchId: string | null
        stat: SourceStat | null
        turnCount: number
        damagedLines: number
        logFormatVersion: number | null
        errorCode: string | null
      }
    | undefined {
    const row = this.requireDb()
      .prepare(
        `SELECT stat, content_hash, branch_id, log_format_version, damaged_lines, turn_count, state, error_code
         FROM session_sources WHERE session_id = ?`,
      )
      .get(sessionId) as
      | {
          stat: string | null
          content_hash: string | null
          branch_id: string | null
          log_format_version: number | null
          damaged_lines: number
          turn_count: number
          state: string
          error_code: string | null
        }
      | undefined
    if (!row) return undefined
    const parsed = parseStoredStat(row.stat)
    return {
      state: row.state,
      contentHash: row.content_hash,
      branchId: row.branch_id,
      stat: parsed.ok ? parsed.stat : null,
      turnCount: Number(row.turn_count),
      damagedLines: Number(row.damaged_lines),
      logFormatVersion: row.log_format_version === null ? null : Number(row.log_format_version),
      errorCode: row.error_code,
    }
  }

  // --------------------------------------------------------------- lifecycle

  /** worker 汇报的索引统计。 */
  stats(): SearchIndexStats {
    const db = this.db
    if (!db) {
      return {
        indexedSessions: 0,
        staleSessions: this.staleSet.size,
        pendingJobs: this.pendingOrder.length,
      }
    }
    const indexed = db
      .prepare("SELECT COUNT(*) AS n FROM session_sources WHERE state = 'indexed'")
      .get() as { n: number }
    const last = db.prepare('SELECT MAX(indexed_at) AS m FROM session_sources').get() as {
      m: number | null
    }
    const usage = this.usageStats()
    return {
      indexedSessions: Number(indexed.n),
      staleSessions: this.staleSet.size,
      pendingJobs: this.pendingOrder.length,
      ...(last.m !== null && last.m !== undefined ? { lastIndexedAt: Number(last.m) } : {}),
      ...(usage ? { usage } : {}),
    }
  }

  getLastErrorCode(): string | undefined {
    return this.lastErrorCode
  }

  /** 显式重建：可带新密钥轮换；删除旧库（含 WAL/SHM）后按当前成员全量重扫。 */
  rebuild(newKey?: { key: Uint8Array; keyId: string }): SearchIndexStats {
    if (newKey) {
      this.key.fill(0)
      this.key = Buffer.from(newKey.key)
      this.keyId = newKey.keyId
    }
    this.closeDb()
    this.removeDbFiles()
    this.db = this.openAndInit(false)
    this.statements = this.prepareStatements()
    this.pendingOrder = []
    this.pendingSet.clear()
    this.staleSet.clear()
    this.attempts.clear()
    this.lastErrorCode = undefined
    for (const id of this.members) this.enqueueStale(id)
    return this.stats()
  }

  /** 正常退出：标记 last_clean_shutdown=1 并关连接。 */
  shutdown(): void {
    const db = this.db
    if (db) {
      try {
        this.setMeta(db, 'last_clean_shutdown', '1')
      } catch {
        // 标记失败不阻塞退出。
      }
    }
    this.closeDb()
  }

  /** 仅关闭连接（不写 clean 标记；也用于测试模拟异常退出）。 */
  close(): void {
    this.closeDb()
  }

  private closeDb(): void {
    this.statements = null
    const db = this.db
    this.db = null
    if (db) {
      try {
        db.close()
      } catch {
        // ignore
      }
    }
  }

  /** 诊断信息（测试用来断言 cipher/temp_store 等连接设置）。 */
  describe(): {
    sqliteVersion: string
    sqlite3mcVersion: string
    cipher: string
    tempStore: number
    journalMode: string
    userVersion: number
    ftsTokenizer: string | undefined
    wasCleanShutdown: boolean
    keyId: string
  } {
    const db = this.requireDb()
    const sqliteRow = db.prepare('SELECT sqlite_version() AS v').get() as { v: string }
    const mcRow = db.prepare('SELECT sqlite3mc_version() AS v').get() as { v: string }
    const meta = this.readMetaMap(db)
    return {
      sqliteVersion: sqliteRow.v,
      sqlite3mcVersion: mcRow.v,
      cipher: JSON.stringify(db.pragma('cipher')),
      tempStore: Number(db.pragma('temp_store', { simple: true })),
      journalMode: String(db.pragma('journal_mode', { simple: true })),
      userVersion: Number(db.pragma('user_version', { simple: true })),
      ftsTokenizer: meta.fts_tokenizer,
      wasCleanShutdown: this.wasCleanShutdown,
      keyId: this.keyId,
    }
  }
}
