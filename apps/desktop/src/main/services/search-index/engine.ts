import { createHash } from 'node:crypto'
import {
  closeSync,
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
  SessionSearchHit,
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
 * - 用量：`usage_sources` 记录账本文件标识、已处理字节偏移与边界锚点
 *   （4 KiB 前缀哈希 + 处理边界前 4 KiB 尾部哈希 + size/mtime/ctime 快照）；
 *   账本按固定块大小流式读取（跨块行/UTF-8 按字节 `\n` 切分后再解码，
 *   每块一个事务与偏移同事务提交）；行解析复用 `parseUsageLedgerLine`，
 *   聚合复用 `aggregateUsage`，结果与 `aggregateUsage(ledger.readAll(), ...)` 深等。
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
      errorCode: string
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

/**
 * 会话来源最小读取抽象（可选；缺省读取 sessionsDir 下的 events.jsonl）。
 * 加密存储适配原型通过它让真实索引引擎从加密权威数据重建索引，而不落明文。
 */
export interface SessionSourceReader {
  stat(sessionId: string): SourceStat | null
  read(sessionId: string): Buffer | null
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
  /** 用量账本分块读取的字节数（测试注入小值覆盖跨块边界）；默认 4 MiB。 */
  usageChunkBytes?: number
  /** 可选：从非明文文件来源读取会话事件（默认沿用 sessionsDir 明文文件）。 */
  sessionSource?: SessionSourceReader
}

interface StoredSourceRow {
  stat: string | null
  state: string
  error_code: string | null
}

interface FtsCandidateRow {
  doc_id: number
  session_id: string
  turn_id: string
  turn_index: number
  field: string
  field_rank: number
}

interface FtsCandidate {
  docId: number
  turnId: string
  turnIndex: number
  field: string
  fieldRank: number
}

interface UsageSourceRow {
  file_id: string
  size: number
  processed_offset: number
  prefix_hash: string
  tail_hash: string
  mtime_ms: number
  ctime_ms: number
  updated_at: number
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
// O5 实测：200 会话按需建索引时，100 会话/4MiB 批预算峰值约 +164 MiB；
// 20 会话/512KiB 批预算把峰值压到约 +61 MiB（总 RSS 292 vs 396 MiB），
// 总耗时基本持平（约 8.1s）。仍可通过环境变量/构造参数覆盖。
const DEFAULT_BATCH_LIMITS: Required<SearchIndexBatchLimits> = {
  maxSessions: 20,
  maxTextBytes: 512 * 1024,
  maxDurationMs: 100,
}
// O5/O10 实测调优：SQLite 页缓存上限（KiB）。默认 4 MiB（实测按需索引峰值
// 比 16 MiB 缓存低约 17 MiB，耗时增加约 0.5s），可用环境变量覆盖。
function cacheSizeKib(): number {
  const raw = process.env.NIOMA_SEARCH_INDEX_CACHE_KIB
  if (raw === undefined || raw.trim() === '') return 4096
  const value = Number(raw)
  return Number.isFinite(value) && value >= 512 ? Math.floor(value) : 4096
}

const PREFIX_HASH_BYTES = 4096
const TAIL_HASH_BYTES = 4096
const DEFAULT_USAGE_CHUNK_BYTES = 4 * 1024 * 1024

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

/** 计算文件 [start, start+length) 窗口的 sha256；读到的字节不足时只哈希实际读到的部分。 */
function hashFileWindow(fd: number, start: number, length: number): string {
  const hash = createHash('sha256')
  if (length <= 0) return hash.digest('hex')
  const buffer = Buffer.allocUnsafe(length)
  const got = readFully(fd, buffer, length, start)
  if (got > 0) hash.update(buffer.subarray(0, got))
  return hash.digest('hex')
}

function sourceFailureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(code)) return code
  return 'READ_FAILED'
}

export class SearchIndexEngine {
  private readonly dbPath: string
  private readonly sessionsDir: string
  private readonly sessionSource: SessionSourceReader | undefined
  private readonly ledgerPath: string
  private readonly now: () => number
  private readonly driver: SqliteDriver
  private readonly hooks: SearchIndexEngineHooks
  private readonly batchLimits: Required<SearchIndexBatchLimits>
  private readonly usageChunkBytes: number
  /** 后台分步用量同步迭代器（worker runtime 在消息间推进，避免大账本首次同步阻塞搜索）。 */
  private usageSyncIterator: Generator<void, void, void> | null = null

  private key: Buffer
  private keyId: string
  private db: SqliteDatabase | null = null
  private statements: ReturnType<SearchIndexEngine['prepareStatements']> | null = null

  /** 测试/诊断计数：FTS 路径、来源扫描、跳过（failed）各触发了多少次。 */
  readonly counters = { ftsQueries: 0, sourceScans: 0, skipped: 0, usageRebuilds: 0, usageChunkCommits: 0 }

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
    this.sessionSource = options.sessionSource
    this.ledgerPath = options.ledgerPath
    this.now = options.now ?? (() => Date.now())
    this.driver = options.driver ?? defaultDriver
    this.hooks = options.hooks ?? {}
    this.batchLimits = { ...DEFAULT_BATCH_LIMITS, ...options.batchLimits }
    const chunkBytes = options.usageChunkBytes
    this.usageChunkBytes =
      typeof chunkBytes === 'number' && Number.isFinite(chunkBytes) && chunkBytes >= 1
        ? Math.floor(chunkBytes)
        : DEFAULT_USAGE_CHUNK_BYTES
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

      // 仅对非干净退出/未知状态的现有库做启动完整性检查：数百 MiB 的加密库
      // 整库 quick_check 需要数秒，每次冷启动都扫描会明显拖慢启动；干净退出
      // 的库直接打开，后续读写若遇到损坏错误仍按既有回退/显式重建路径处理。
      let needsIntegrityCheck = true
      try {
        const userVersion = Number(db.pragma('user_version', { simple: true }))
        const hasMeta =
          Number(
            (
              db
                .prepare(
                  "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'index_meta'",
                )
                .get() as { n: number }
            ).n,
          ) > 0
        if (userVersion === SCHEMA_VERSION && hasMeta) {
          const row = db
            .prepare("SELECT value FROM index_meta WHERE key = 'last_clean_shutdown'")
            .get() as { value?: unknown } | undefined
          const priorClean = typeof row?.value === 'string' ? row.value : undefined
          needsIntegrityCheck = priorClean !== '1'
        }
      } catch {
        needsIntegrityCheck = true
      }

      if (needsIntegrityCheck) {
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
      }

      db.pragma('journal_mode = WAL')
      db.pragma('synchronous = NORMAL')
      db.pragma('busy_timeout = 5000')
      db.pragma(`cache_size = -${cacheSizeKib()}`)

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
      selectAllSources: db.prepare('SELECT session_id, stat, state, error_code FROM session_sources'),
      deleteSource: db.prepare('DELETE FROM session_sources WHERE session_id = ?'),
      ftsQuery: db.prepare(FTS_QUERY_SQL),
      selectDocText: db.prepare('SELECT text FROM session_docs WHERE doc_id = ?'),
      selectUsageSource: db.prepare(
        `SELECT file_id, size, processed_offset, prefix_hash, tail_hash, mtime_ms, ctime_ms, updated_at
         FROM usage_sources WHERE source_key = ?`,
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

  private sessionStat(sessionId: string): SourceStat | null {
    if (this.sessionSource) return this.sessionSource.stat(sessionId)
    return statSourceFile(sessionEventsPath(this.sessionsDir, sessionId))
  }

  private currentStat(sessionId: string): { ok: boolean; stat: SourceStat | null } {
    try {
      return { ok: true, stat: this.sessionStat(sessionId) }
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
    let stat: SourceStat | null
    try {
      stat = this.sessionStat(sessionId)
    } catch (error) {
      return {
        kind: 'failed',
        sessionId,
        stat: null,
        statJson: null,
        errorCode: sourceFailureCode(error),
        readBytes: 0,
      }
    }
    if (stat === null) {
      return { kind: 'missing', sessionId, stat: null, statJson: null, readBytes: 0 }
    }
    const statJson = JSON.stringify(stat)
    let bytes: Buffer
    try {
      if (this.sessionSource) {
        const fromSource = this.sessionSource.read(sessionId)
        if (fromSource === null) {
          return { kind: 'missing', sessionId, stat: null, statJson: null, readBytes: 0 }
        }
        bytes = fromSource
      } else {
        bytes = readFileSync(sessionEventsPath(this.sessionsDir, sessionId))
      }
    } catch (error) {
      return {
        kind: 'failed',
        sessionId,
        stat,
        statJson,
        errorCode: sourceFailureCode(error),
        readBytes: 0,
      }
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
        return this.sessionStat(item.sessionId) === null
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
            // 瞬时读取失败（密钥不可用/文件不可访问/锁冲突/尾部不完整）必须保留
            // 既有有效索引文档：误删会让恢复后整段历史从索引中消失。只更新来源
            // 状态为 failed；来源恢复后下次 touch/重建会以新内容覆盖。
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
    const stmts = this.requireStatements()

    // 来源版本行一次性取出只读快照，避免每个会话一次 SQL。
    const sourceRows = new Map<string, StoredSourceRow>()
    for (const raw of stmts.selectAllSources.all() as Array<{
      session_id: string
      stat: string | null
      state: string
      error_code: string | null
    }>) {
      sourceRows.set(raw.session_id, {
        stat: raw.stat,
        state: raw.state,
        error_code: raw.error_code,
      })
    }
    // 长查询只做一次全局 FTS 候选查询，避免按会话重复扫 FTS 倒排表。
    const ftsCandidates = short ? null : this.loadFtsCandidates(needle)

    return assembleSearchResult(
      input.sessions,
      (session) =>
        this.sessionOutcome(
          session,
          needle,
          perSessionLimit,
          short,
          sourceRows.get(session.id),
          ftsCandidates,
        ),
      { limit },
    )
  }

  private loadFtsCandidates(needle: string): Map<string, FtsCandidate[]> | null {
    this.counters.ftsQueries += 1
    const stmts = this.requireStatements()
    let rawRows: unknown[]
    try {
      rawRows = stmts.ftsQuery.all(ftsPhrase(needle))
    } catch {
      this.lastErrorCode = 'FTS_ERROR'
      return null
    }
    const bySession = new Map<string, Map<string, FtsCandidate>>()
    for (const raw of rawRows) {
      const row = raw as Partial<FtsCandidateRow>
      if (
        typeof row.doc_id !== 'number' ||
        typeof row.session_id !== 'string' ||
        typeof row.turn_id !== 'string' ||
        typeof row.turn_index !== 'number' ||
        !Number.isFinite(row.turn_index) ||
        typeof row.field !== 'string' ||
        typeof row.field_rank !== 'number' ||
        !Number.isFinite(row.field_rank)
      ) {
        // 查询返回与 schema 不符（驱动注入/损坏）：整次退回来源扫描。
        this.lastErrorCode = 'FTS_ERROR'
        return null
      }
      let turns = bySession.get(row.session_id)
      if (!turns) {
        turns = new Map()
        bySession.set(row.session_id, turns)
      }
      const existing = turns.get(row.turn_id)
      // 一轮只保留 field_rank 最靠前的候选，复刻 searchSessions 的候选顺序。
      if (!existing || row.field_rank < existing.fieldRank) {
        turns.set(row.turn_id, {
          docId: row.doc_id,
          turnId: row.turn_id,
          turnIndex: row.turn_index,
          field: row.field,
          fieldRank: row.field_rank,
        })
      }
    }
    const result = new Map<string, FtsCandidate[]>()
    for (const [sessionId, turns] of bySession) {
      result.set(
        sessionId,
        [...turns.values()].sort((a, b) => a.turnIndex - b.turnIndex),
      )
    }
    return result
  }

  private sessionOutcome(
    session: SessionDescriptor,
    needle: string,
    perSessionLimit: number,
    short: boolean,
    row: StoredSourceRow | undefined,
    ftsCandidates: Map<string, FtsCandidate[]> | null,
  ): SessionSearchOutcome {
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
          return this.ftsSessionOutcome(session, needle, perSessionLimit, ftsCandidates)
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
    let turns
    try {
      if (this.sessionSource) {
        const bytes = this.sessionSource.read(session.id)
        if (bytes === null) return { kind: 'skipped' }
        turns = parseSessionLogText(bytes.toString('utf8')).turns
      } else {
        const filePath = sessionEventsPath(this.sessionsDir, session.id)
        turns = readSessionLogView(filePath).turns
      }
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
    ftsCandidates: Map<string, FtsCandidate[]> | null,
  ): SessionSearchOutcome {
    if (ftsCandidates === null) return this.sourceScan(session, needle, perSessionLimit)
    const candidates = ftsCandidates.get(session.id)
    if (!candidates || candidates.length === 0) return { kind: 'ok', hits: [], truncated: false }
    const stmts = this.requireStatements()
    let truncated = candidates.length > perSessionLimit
    const hits: SessionSearchHit[] = []
    // 与旧 SQL 的 per_session 窗口一致：只考虑按 turn_index 排序的前 limit+1 个轮次。
    for (const candidate of candidates.slice(0, perSessionLimit + 1)) {
      let text: unknown
      try {
        text = (stmts.selectDocText.get(candidate.docId) as { text?: unknown } | undefined)?.text
      } catch {
        this.lastErrorCode = 'FTS_ERROR'
        return this.sourceScan(session, needle, perSessionLimit)
      }
      if (typeof text !== 'string') {
        this.lastErrorCode = 'FTS_ERROR'
        return this.sourceScan(session, needle, perSessionLimit)
      }
      const at = text.toLowerCase().indexOf(needle)
      if (at < 0) {
        // FTS 与扫描不一致（理论不应发生）：该会话整段回退来源扫描。
        this.lastErrorCode = 'FTS_ERROR'
        return this.sourceScan(session, needle, perSessionLimit)
      }
      if (hits.length >= perSessionLimit) {
        truncated = true
        break
      }
      const { snippet, matchStart } = makeSnippet(text, at, needle.length)
      hits.push(
        buildSearchHit({
          session,
          turnId: candidate.turnId,
          turnNumber: candidate.turnIndex,
          field: candidate.field as SearchField,
          snippet,
          matchStart,
          matchLength: needle.length,
        }),
      )
    }
    return { kind: 'ok', hits, truncated }
  }

  // --------------------------------------------------------------- usage

  /**
   * 把 `usage-ledger.jsonl` 的增量镜像到 `usage_entries`。
   *
   * 账本按固定大小块顺序读取（默认 4 MiB，可用 `usageChunkBytes` 注入小值
   * 覆盖跨块边界），不一次性加载整个文件。每块只按原始字节里的 `0x0a`
   * （UTF-8 多字节序列中不会出现该字节）切分，跨块行/中文字符/emoji 先拼接
   * 原始字节再整体解码，末尾未完成行留在 pending 等后续块补齐或 EOF 处理，
   * 行语义与 `UsageLedger.readAll()` 一致。
   *
   * 变更判定（只做固定大小读，不重读整个账本）：
   * - 文件标识（inode/dev；inode 为 0 时用 dev:birthtime）、storedOffset 可读性；
   * - 前缀锚点：`[0, min(4 KiB, storedOffset))` 的 sha256；
   * - 边界尾锚点：`[max(0, storedOffset - 4 KiB), storedOffset)` 的 sha256；
   * - size/mtime/ctime 快照。
   * 锚点均匹配且 size/mtime/ctime 全等 → 未变化直接返回；仅在 `fileSize >
   * storedOffset`（追加/中断续读）时从 storedOffset 续读；其余（同尺寸原地
   * 改写、仅时间戳变化、截断到边界等）保守全量重建。
   *
   * 每个有进展的块单独一个事务：该块完成的行插入 + `usage_sources` 偏移与
   * 锚点元数据同一事务提交。提交前崩溃/抛错只回滚该块，已提交块保留；下次
   * 从持久化偏移继续（跨块半行未提交，从行首重读；`UNIQUE(source_key,
   * byte_offset)` 兜底幂等），不重不漏。
   */
  syncUsage(): void {
    // 已有分步同步未完成时先同步驱动完成，保持公开同步 API 的语义。
    if (this.usageSyncIterator) {
      while (!this.stepUsageSync()) {
        // continue
      }
      return
    }
    const task = this.usageSyncGenerator()
    for (const _step of task) {
      // 同步 API：连续推进所有分块，不让出事件循环。
    }
  }

  /**
   * 后台分步用量同步（供 worker runtime 使用）：
   * - beginUsageSync() 打开账本文件并初始化一次同步（若已有任务则幂等）；
   * - 每次 stepUsageSync() 处理并提交一个分块（默认 4 MiB 事务）；
   * - 返回 true 表示同步已完成；抛错时迭代器会自动清理并关闭 fd。
   *
   * 调用者在 step 之间让出事件循环（worker runtime 的 schedule），因此大账本
   * 首次同步期间同一 worker 上的搜索请求可在分块之间得到响应。
   */
  beginUsageSync(): void {
    this.requireDb()
    this.requireStatements()
    if (!this.usageSyncIterator) this.usageSyncIterator = this.usageSyncGenerator()
  }

  stepUsageSync(): boolean {
    const task = this.usageSyncIterator
    if (!task) return true
    try {
      const step = task.next()
      if (step.done) {
        this.usageSyncIterator = null
        return true
      }
      return false
    } catch (error) {
      this.usageSyncIterator = null
      throw error
    }
  }

  usageSyncPending(): boolean {
    return this.usageSyncIterator !== null
  }

  cancelUsageSync(): void {
    const task = this.usageSyncIterator
    this.usageSyncIterator = null
    if (!task) return
    try {
      task.return(undefined)
    } catch {
      // ignore
    }
  }

  private *usageSyncGenerator(): Generator<void, void, void> {
    this.requireDb()
    this.requireStatements()
    let fd: number
    try {
      fd = openSync(this.ledgerPath, 'r')
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) {
        this.clearUsageIndex()
        return
      }
      throw error
    }
    try {
      yield* this.syncUsageFromFd(fd)
    } finally {
      try {
        closeSync(fd)
      } catch {
        // ignore
      }
    }
  }

  /** 账本文件不存在：清掉镜像行与来源行（只在自己的事务里做）。 */
  private clearUsageIndex(): void {
    const db = this.requireDb()
    const stmts = this.requireStatements()
    const row = stmts.selectUsageSource.get(LEDGER_SOURCE_KEY)
    if (row === undefined) return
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

  private *syncUsageFromFd(fd: number): Generator<void, void, void> {
    const stmts = this.requireStatements()
    const st = fstatSync(fd)
    const fileSize = st.size
    const fileId = st.ino === 0 ? `${st.dev}:bt:${st.birthtimeMs}` : `${st.dev}:${st.ino}`
    const mtimeMs = st.mtimeMs
    const ctimeMs = st.ctimeMs

    const sourceRow = stmts.selectUsageSource.get(LEDGER_SOURCE_KEY) as
      | UsageSourceRow
      | undefined

    let startOffset = 0
    let rebuild = true

    if (sourceRow !== undefined) {
      const storedOffset = Number(sourceRow.processed_offset)
      const storedSize = Number(sourceRow.size)
      if (
        sourceRow.file_id === fileId &&
        Number.isFinite(storedOffset) &&
        storedOffset >= 0 &&
        storedOffset <= fileSize
      ) {
        // 锚点都相对已提交边界界定，只读两段固定大小窗口。
        const prefixHash = hashFileWindow(fd, 0, Math.min(PREFIX_HASH_BYTES, storedOffset))
        const tailHash = hashFileWindow(
          fd,
          Math.max(0, storedOffset - TAIL_HASH_BYTES),
          Math.min(TAIL_HASH_BYTES, storedOffset),
        )
        if (prefixHash === sourceRow.prefix_hash && tailHash === sourceRow.tail_hash) {
          const unchangedStat =
            storedSize === fileSize &&
            sourceRow.mtime_ms === mtimeMs &&
            sourceRow.ctime_ms === ctimeMs
          if (unchangedStat) {
            // 大小、时间戳、边界锚点全等：没有变化（包括末尾半行仍未补齐）。
            return
          }
          if (fileSize > storedOffset) {
            // 追加增长，或上次块间中断（storedSize 记录了中间边界）：从边界续读。
            startOffset = storedOffset
            rebuild = false
          }
          // 其余情况（fileSize === storedOffset 且元数据有变、或 storedOffset >
          // fileSize 的截断）保持 rebuild=true：同尺寸原地改写/触碰保守重建。
          //
          // 残余限制：已提交区间内部、距两端锚点窗口都超过 4 KiB 的原地改写，
          // 若恰好随后又发生追加（fileSize > storedOffset，此时 mtime/ctime 变化
          // 与正常追加不可区分），会被当作增量续读而保留旧行。append-only 账本
          // 不会出现这种改写；外部篡改需截断/替换文件或显式 rebuild() 才能纠正。
        }
      }
    }

    const chunkBytes = this.usageChunkBytes
    const snapshotSize = fileSize
    let readPos = startOffset
    let lineStart = startOffset
    let boundary = startOffset
    let committedBoundary = startOffset
    let pendingParts: Buffer[] = []
    let pendingLength = 0
    let rebuildPending = rebuild
    let finished = false

    const commit = (
      entries: Array<{ byteOffset: number; entry: UsageLedgerEntry }>,
      isFinal: boolean,
      effectiveEnd: number,
    ): void => {
      const prefixHash = hashFileWindow(fd, 0, Math.min(PREFIX_HASH_BYTES, boundary))
      const tailHash = hashFileWindow(
        fd,
        Math.max(0, boundary - TAIL_HASH_BYTES),
        Math.min(TAIL_HASH_BYTES, boundary),
      )
      this.commitUsageChunk({
        rebuild: rebuildPending,
        entries,
        boundary,
        fileId,
        // 只有同步到快照末尾的提交才记录真实文件大小；中间块记录 boundary
        // （与 processed_offset 相等），表示还有未读尾部，下次必须续读。
        size: isFinal ? effectiveEnd : boundary,
        mtimeMs,
        ctimeMs,
        prefixHash,
        tailHash,
      })
      rebuildPending = false
      committedBoundary = boundary
    }

    while (readPos < snapshotSize) {
      const toRead = Math.min(chunkBytes, snapshotSize - readPos)
      const chunk = Buffer.allocUnsafe(toRead)
      const got = readFully(fd, chunk, toRead, readPos)
      if (got <= 0) break
      const chunkStart = readPos
      const chunkEnd = chunkStart + got
      const atEnd = got < toRead || chunkEnd >= snapshotSize
      const entries: Array<{ byteOffset: number; entry: UsageLedgerEntry }> = []
      let cursor = 0

      while (cursor < got) {
        const newline = chunk.indexOf(0x0a, cursor)
        if (newline < 0) {
          // 本块剩余字节是未完成行的一部分：保留原始字节，等跨块拼接。
          if (got > cursor) {
            pendingParts.push(chunk.subarray(cursor, got))
            pendingLength += got - cursor
          }
          break
        }
        const headLength = newline - cursor
        let lineBytes: Buffer
        if (pendingParts.length === 0) {
          lineBytes = chunk.subarray(cursor, newline)
        } else {
          pendingParts.push(chunk.subarray(cursor, newline))
          pendingLength += headLength
          lineBytes = Buffer.concat(pendingParts, pendingLength)
          pendingParts = []
          pendingLength = 0
        }
        const line = lineBytes.toString('utf8').replace(/\r$/, '')
        const entry = parseUsageLedgerLine(line)
        if (entry) entries.push({ byteOffset: lineStart, entry })
        cursor = newline + 1
        lineStart = chunkStart + cursor
        boundary = lineStart
      }

      readPos = chunkEnd

      if (atEnd) {
        if (pendingLength > 0) {
          const tailBytes =
            pendingParts.length === 1
              ? pendingParts[0]!
              : Buffer.concat(pendingParts, pendingLength)
          const tail = tailBytes.toString('utf8').replace(/\r$/, '')
          const tailEntry = tail.trim() ? parseUsageLedgerLine(tail) : null
          if (tailEntry) {
            // 合法尾行（无换行）：计入一次并把偏移推进到文件尾；之后若追加
            // 换行 + 新行，从文件尾续读不会重复计入。
            entries.push({ byteOffset: lineStart, entry: tailEntry })
            boundary = chunkEnd
          } else {
            // 半行/坏行：不插入，偏移停在最后一个完整行边界之后。
            boundary = lineStart
          }
          pendingParts = []
          pendingLength = 0
        } else {
          boundary = lineStart
        }
        commit(entries, true, chunkEnd)
        finished = true
        break
      }

      // 非末尾块：只提交本块完成的行与推进后的边界；无换行的块不写事务。
      if (boundary !== committedBoundary) {
        commit(entries, false, boundary)
      }
      // 每个分块处理并提交后让出：worker runtime 可在此处理搜索 / 同步等消息。
      yield
    }

    if (!finished) {
      // 空账本（snapshotSize === 0），或读取期间文件被截断（got <= 0）：
      // 以当前边界收尾并持久化元数据。
      const entries: Array<{ byteOffset: number; entry: UsageLedgerEntry }> = []
      if (pendingLength > 0) {
        const tailBytes =
          pendingParts.length === 1
            ? pendingParts[0]!
            : Buffer.concat(pendingParts, pendingLength)
        const tail = tailBytes.toString('utf8').replace(/\r$/, '')
        const tailEntry = tail.trim() ? parseUsageLedgerLine(tail) : null
        if (tailEntry) {
          entries.push({ byteOffset: lineStart, entry: tailEntry })
          boundary = readPos
        } else {
          boundary = lineStart
        }
        pendingParts = []
        pendingLength = 0
      } else {
        boundary = lineStart
      }
      commit(entries, true, readPos)
    }
  }

  private commitUsageChunk(input: {
    rebuild: boolean
    entries: ReadonlyArray<{ byteOffset: number; entry: UsageLedgerEntry }>
    boundary: number
    fileId: string
    size: number
    mtimeMs: number
    ctimeMs: number
    prefixHash: string
    tailHash: string
  }): void {
    const db = this.requireDb()
    const stmts = this.requireStatements()
    const updatedAt = this.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (input.rebuild) {
        stmts.deleteUsageEntries.run(LEDGER_SOURCE_KEY)
        stmts.deleteUsageSource.run(LEDGER_SOURCE_KEY)
      }
      for (const item of input.entries) {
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
        input.fileId,
        input.size,
        input.boundary,
        input.prefixHash,
        input.tailHash,
        input.mtimeMs,
        input.ctimeMs,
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
    this.counters.usageChunkCommits += 1
    if (input.rebuild) this.counters.usageRebuilds += 1
  }

  /** 全量读回索引里的用量行（按 byte_offset 升序，等价于账本文件行序）。 */
  usageEntries(): UsageLedgerEntry[] {
    const stmts = this.requireStatements()
    const rows = stmts.selectUsageEntries.all(LEDGER_SOURCE_KEY) as unknown as UsageRow[]
    return rows.map((row) => this.toLedgerEntry(row))
  }

  /** 诊断：读取用量来源行的版本/锚点元数据（测试断言用）。 */
  usageSourceRecord():
    | {
        fileId: string
        size: number
        processedOffset: number
        prefixHash: string
        tailHash: string
        mtimeMs: number
        ctimeMs: number
        updatedAt: number
      }
    | undefined {
    const stmts = this.requireStatements()
    const row = stmts.selectUsageSource.get(LEDGER_SOURCE_KEY) as UsageSourceRow | undefined
    if (!row) return undefined
    return {
      fileId: row.file_id,
      size: Number(row.size),
      processedOffset: Number(row.processed_offset),
      prefixHash: row.prefix_hash,
      tailHash: row.tail_hash,
      mtimeMs: Number(row.mtime_ms),
      ctimeMs: Number(row.ctime_ms),
      updatedAt: Number(row.updated_at),
    }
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

  /** 诊断用 SQLite 页级数字（不返回任何内容）；库未打开或 PRAGMA 失败时省略。 */
  diagnostics(): { sqlitePages?: number; sqlitePageSize?: number; sqliteCachePages?: number } {
    const db = this.db
    if (!db) return {}
    try {
      const pages = Number(db.pragma('page_count', { simple: true }))
      const size = Number(db.pragma('page_size', { simple: true }))
      const cache = Number(db.pragma('cache_size', { simple: true }))
      return {
        ...(Number.isFinite(pages) && pages >= 0 ? { sqlitePages: pages } : {}),
        ...(Number.isFinite(size) && size > 0 ? { sqlitePageSize: size } : {}),
        ...(Number.isFinite(cache) ? { sqliteCachePages: Math.abs(cache) } : {}),
      }
    } catch {
      return {}
    }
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
    this.cancelUsageSync()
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
