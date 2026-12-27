import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@nioma/protocol'
import {
  parseSessionLogRecords,
  type ReadSessionOptions,
  type SessionLogStorage,
  type SessionTurnsPage,
} from '../../services/session-log'
import type { SourceStat, SessionSourceReader } from '../../services/search-index/engine'
import type { TurnRecord } from '@nioma/protocol'
import { EncryptedAppendLog, AppendLogError } from './encrypted-append-store.ts'
import { EncryptedStore } from './encrypted-store.ts'
import { writeFileAtomicDurable } from './durable-fs.ts'
import { KeyError, type FileKeyProvider } from './key-provider.ts'

/**
 * 会话日志的加密存储适配（第十八轮：有限业务接入 + 读状态模型 + 分页）。
 *
 * 关键语义：
 * - 新会话（目录不存在 / 空目录）合法为空（fresh）；
 * - 已有会话目录但日志缺失 => missing，绝不返回空会话；
 * - 不可读 / 密钥不可用 / 锁冲突 / 损坏 / 尾部不完整 / 格式不支持分别报告，
 *   且读取失败后 appendEvent 不会自动创建新空日志覆盖恢复路径；
 * - 写句柄有界（LRU + 显式释放），只读扫描使用短生命周期只读句柄，不占写锁；
 * - 最近/历史分页按完整轮次边界反向按需解密，不要求全量解密历史。
 */

export type SessionStorageState =
  | 'fresh'
  | 'available'
  | 'empty'
  | 'missing'
  | 'unavailable'
  | 'locked'
  | 'corrupted'
  | 'incomplete'
  | 'recovery-required'
  | 'format-unsupported'

export interface SessionStorageResult {
  state: SessionStorageState
  text?: string
  recordCount?: number
  error?: {
    code: string
    message: string
    retryable: boolean
    recoveryRequired: boolean
  }
}

export class SessionStorageError extends Error {
  readonly code: string
  readonly state: SessionStorageState
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    state: SessionStorageState,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'SessionStorageError'
    this.code = code
    this.state = state
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

export interface EncryptedSessionLogStorageOptions {
  /** 加密会话根目录（每个会话一个子目录）。 */
  rootDir: string
  provider: FileKeyProvider
  purpose?: string
  syncMode?: 'each' | 'close'
  now?: () => number
  /** 写句柄缓存上限（按会话），默认 8；空闲句柄按 LRU 关闭并释放锁。 */
  maxOpenWriteLogs?: number
}

export interface SessionStorageDiagnostics {
  openWriteLogs: number
  peakWriteLogs: number
  peakReadHandles: number
  activeWrites: number
  evictions: number
  releaseErrors: string[]
}

export class EncryptedSessionLogStorage implements SessionLogStorage {
  private readonly rootDir: string
  private readonly provider: FileKeyProvider
  private readonly purpose: string
  private readonly syncMode: 'each' | 'close'
  private readonly now: () => number
  private readonly maxOpenWriteLogs: number
  /** 写句柄缓存（Map 插入顺序模拟 LRU）。 */
  private readonly logs = new Map<string, EncryptedAppendLog>()
  private readonly activeWrites = new Set<string>()
  private openReadHandles = 0
  private peakWriteLogs = 0
  private peakReadHandles = 0
  private evictions = 0
  private readonly releaseErrors: string[] = []
  private closed = false

  constructor(options: EncryptedSessionLogStorageOptions) {
    this.rootDir = options.rootDir
    this.provider = options.provider
    this.purpose = options.purpose ?? 'session-events'
    this.syncMode = options.syncMode ?? 'each'
    this.now = options.now ?? Date.now
    this.maxOpenWriteLogs = Math.max(1, Math.floor(options.maxOpenWriteLogs ?? 8))
  }

  private sessionDir(sessionId: string): string {
    return join(this.rootDir, sessionId)
  }

  private eventsPath(sessionId: string): string {
    return join(this.rootDir, sessionId, 'events.append.enc')
  }

  /**
   * 会话日志存在性标记（放在会话目录之外，只含 sessionId/格式版本/创建时间等
   * 非敏感元数据）。用于区分「从未写入过的新会话」与「已有会话日志被删除」，
   * 否则整目录丢失会被误判为合法的空会话。
   */
  private markerPath(sessionId: string): string {
    return join(this.rootDir, '.session-generations', `${encodeURIComponent(sessionId)}.json`)
  }

  private hasMarker(sessionId: string): boolean {
    return existsSync(this.markerPath(sessionId))
  }

  private recordGeneration(sessionId: string): void {
    const path = this.markerPath(sessionId)
    if (existsSync(path)) return
    try {
      mkdirSync(join(this.rootDir, '.session-generations'), { recursive: true, mode: 0o700 })
      writeFileAtomicDurable(
        path,
        `${JSON.stringify({ sessionId, format: 'nioma-encrypted-append', createdAt: this.now() })}\n`,
        { mode: 0o600 },
      )
    } catch (error) {
      this.releaseErrors.push(
        `写入会话 generation 标记失败（${sessionId}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  getDiagnostics(): SessionStorageDiagnostics {
    return {
      openWriteLogs: this.logs.size,
      peakWriteLogs: this.peakWriteLogs,
      peakReadHandles: this.peakReadHandles,
      activeWrites: this.activeWrites.size,
      evictions: this.evictions,
      releaseErrors: [...this.releaseErrors],
    }
  }

  private touch(sessionId: string, log: EncryptedAppendLog): void {
    this.logs.delete(sessionId)
    this.logs.set(sessionId, log)
  }

  private mapOpenError(error: unknown): SessionStorageError {
    if (error instanceof SessionStorageError) return error
    if (error instanceof KeyError) {
      if (error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED') {
        return new SessionStorageError(error.code, 'locked', error.message, { retryable: true })
      }
      if (error.code === 'KEY_MISSING' || error.code === 'KEY_MISMATCH' || error.code === 'KEY_CORRUPT') {
        return new SessionStorageError(error.code, 'unavailable', error.message, {
          recoveryRequired: true,
        })
      }
      return new SessionStorageError(error.code, 'unavailable', error.message)
    }
    if (error instanceof AppendLogError) {
      switch (error.code) {
        case 'LOCKED':
          return new SessionStorageError('LOCKED', 'locked', error.message, { retryable: true })
        case 'INCOMPLETE_TAIL':
          return new SessionStorageError('INCOMPLETE_TAIL', 'incomplete', error.message, {
            recoveryRequired: true,
          })
        case 'FORMAT_UNSUPPORTED':
          return new SessionStorageError('FORMAT_UNSUPPORTED', 'format-unsupported', error.message, {
            recoveryRequired: false,
          })
        case 'CORRUPT':
        case 'INTEGRITY_FAILED':
        case 'RECORD_SESSION_MISMATCH':
        case 'SESSION_MISMATCH':
          return new SessionStorageError(error.code, 'corrupted', error.message, {
            recoveryRequired: true,
          })
        case 'OWNERSHIP_LOST':
          return new SessionStorageError('OWNERSHIP_LOST', 'unavailable', error.message, {
            retryable: true,
          })
        default:
          return new SessionStorageError(error.code, 'unavailable', error.message)
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    return new SessionStorageError('STORAGE_UNAVAILABLE', 'unavailable', message)
  }

  private fileState(sessionId: string): SessionStorageState | 'exists' {
    const dir = this.sessionDir(sessionId)
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        // 目录不存在但 generation 标记存在：已有会话日志被删除，不能当作新会话。
        return this.hasMarker(sessionId) ? 'missing' : 'fresh'
      }
      if (code === 'EACCES' || code === 'EPERM') return 'unavailable'
      return 'unavailable'
    }
    if (!dirStat.isDirectory()) return 'unavailable'
    const file = this.eventsPath(sessionId)
    try {
      const st = statSync(file)
      if (!st.isFile()) return 'unavailable'
      return 'exists'
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        // 已有会话目录：若目录里有任何持久化内容，缺失日志属于异常而非新会话。
        try {
          const entries = readdirSync(dir).filter((name) => !name.endsWith('.lock'))
          if (entries.length > 0) return 'missing'
          return this.hasMarker(sessionId) ? 'missing' : 'fresh'
        } catch {
          return 'unavailable'
        }
      }
      return 'unavailable'
    }
  }

  private errorResult(error: SessionStorageError): SessionStorageResult {
    return {
      state: error.state,
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        recoveryRequired: error.recoveryRequired,
      },
    }
  }

  private withReadLog<T>(
    sessionId: string,
    fn: (log: EncryptedAppendLog) => T,
  ): { fresh: true } | { fresh: false; value: T } {
    const probe = this.fileState(sessionId)
    if (probe === 'fresh') return { fresh: true }
    if (probe !== 'exists') {
      throw new SessionStorageError(
        probe === 'missing' ? 'SESSION_LOG_MISSING' : 'SESSION_LOG_UNAVAILABLE',
        probe,
        probe === 'missing'
          ? `会话 ${sessionId} 的加密日志缺失（会话目录仍存在），拒绝视为空会话`
          : `会话 ${sessionId} 的加密日志不可访问`,
        { retryable: probe === 'unavailable', recoveryRequired: probe === 'missing' },
      )
    }
    let log: EncryptedAppendLog | null = null
    this.openReadHandles += 1
    this.peakReadHandles = Math.max(this.peakReadHandles, this.openReadHandles)
    try {
      try {
        log = EncryptedAppendLog.open({
          filePath: this.eventsPath(sessionId),
          sessionId,
          provider: this.provider,
          purpose: this.purpose,
          syncMode: this.syncMode,
          access: 'read',
          create: false,
          ...(this.now ? { now: this.now } : {}),
        })
      } catch (error) {
        throw this.mapOpenError(error)
      }
      return { fresh: false, value: fn(log) }
    } finally {
      if (log) {
        try {
          log.close()
        } catch {
          /* 只读句柄关闭失败不影响读取结果 */
        }
      }
      this.openReadHandles -= 1
    }
  }

  /** 详细读取结果（区分空会话 / 日志缺失 / 不可用 / 损坏 / 锁等）。 */
  readTextResult(sessionId: string): SessionStorageResult {
    try {
      const outcome = this.withReadLog(sessionId, (log) => {
        if (log.info.incompleteTail) {
          throw new SessionStorageError(
            'INCOMPLETE_TAIL',
            'incomplete',
            `会话加密日志尾部不完整（偏移 ${log.info.incompleteTail.offset}），需显式修复后再读取`,
            { recoveryRequired: true },
          )
        }
        if (log.info.recordCount === 0) return { state: 'empty' as const, text: '' }
        const lines: string[] = []
        for (const item of log.iterateAll()) {
          lines.push(JSON.stringify(item.record))
        }
        return {
          state: lines.length > 0 ? ('available' as const) : ('empty' as const),
          text: lines.length > 0 ? `${lines.join('\n')}\n` : '',
        }
      })
      if (outcome.fresh) return { state: 'fresh' }
      return outcome.value
    } catch (error) {
      const mapped = this.mapOpenError(error)
      return this.errorResult(mapped)
    }
  }

  /** 轻量健康检查：不解密全部记录，只确认文件/密钥/索引/尾部状态。 */
  getSessionHealth(sessionId: string): SessionStorageResult & { recordCount?: number } {
    try {
      const outcome = this.withReadLog(sessionId, (log) => {
        if (log.info.incompleteTail) {
          return {
            state: 'incomplete' as const,
            recordCount: log.info.recordCount,
            error: {
              code: 'INCOMPLETE_TAIL',
              message: `日志尾部不完整（偏移 ${log.info.incompleteTail.offset}）`,
              retryable: false,
              recoveryRequired: true,
            },
          }
        }
        return {
          state: log.info.recordCount === 0 ? ('empty' as const) : ('available' as const),
          recordCount: log.info.recordCount,
        }
      })
      if (outcome.fresh) return { state: 'fresh', recordCount: 0 }
      return outcome.value
    } catch (error) {
      return this.errorResult(this.mapOpenError(error))
    }
  }

  readText(sessionId: string): string | null {
    const result = this.readTextResult(sessionId)
    if (result.state === 'fresh') return null
    if (result.text !== undefined) return result.text
    const error = result.error
    throw new SessionStorageError(
      error?.code ?? 'STORAGE_UNAVAILABLE',
      result.state,
      error?.message ?? `会话 ${sessionId} 加密日志不可读取`,
      { retryable: error?.retryable, recoveryRequired: error?.recoveryRequired },
    )
  }

  private validateNewSessionWritable(sessionId: string): void {
    const probe = this.fileState(sessionId)
    if (probe === 'exists') return
    if (probe === 'fresh') return
    throw new SessionStorageError(
      probe === 'missing' ? 'SESSION_LOG_MISSING' : 'SESSION_LOG_UNAVAILABLE',
      probe,
      probe === 'missing'
        ? `会话 ${sessionId} 的加密日志缺失，拒绝自动创建空日志覆盖恢复路径`
        : `会话 ${sessionId} 的加密日志目录不可用`,
      { retryable: probe === 'unavailable', recoveryRequired: probe === 'missing' },
    )
  }

  private evictOneWrite(): void {
    for (const [id, log] of this.logs) {
      if (this.activeWrites.has(id)) continue
      try {
        log.flush()
      } catch (error) {
        const message = `flush 会话 ${id} 失败：${error instanceof Error ? error.message : String(error)}`
        this.releaseErrors.push(message)
        throw new SessionStorageError('FLUSH_FAILED', 'unavailable', message, { retryable: true })
      }
      this.logs.delete(id)
      try {
        log.close()
        const failure = log.closeFailureReason
        if (failure) {
          const message = `close 会话 ${id} 失败：${failure}`
          this.releaseErrors.push(message)
        }
      } catch (error) {
        const message = `close 会话 ${id} 失败：${error instanceof Error ? error.message : String(error)}`
        this.releaseErrors.push(message)
      }
      this.evictions += 1
      return
    }
    throw new SessionStorageError(
      'RESOURCE_LIMIT',
      'unavailable',
      '所有已打开写句柄都在活跃写入中，无法淘汰空闲句柄',
      { retryable: true },
    )
  }

  private openWriteLog(sessionId: string): EncryptedAppendLog {
    const cached = this.logs.get(sessionId)
    if (cached) {
      this.touch(sessionId, cached)
      return cached
    }
    this.validateNewSessionWritable(sessionId)
    const fileExists = existsSync(this.eventsPath(sessionId))
    if (!fileExists) {
      // 新建日志前先确认密钥可用/可创建，避免系统钥匙串不可用时留下空日志文件。
      try {
        this.provider.getOrCreateKey(this.purpose, { create: true })
      } catch (error) {
        throw this.mapOpenError(error)
      }
    }
    if (this.logs.size >= this.maxOpenWriteLogs) this.evictOneWrite()
    let log: EncryptedAppendLog
    try {
      log = EncryptedAppendLog.open({
        filePath: this.eventsPath(sessionId),
        sessionId,
        provider: this.provider,
        purpose: this.purpose,
        syncMode: this.syncMode,
        create: fileExists ? false : true,
        ...(this.now ? { now: this.now } : {}),
      })
    } catch (error) {
      throw this.mapOpenError(error)
    }
    if (!fileExists) this.recordGeneration(sessionId)
    this.logs.set(sessionId, log)
    this.peakWriteLogs = Math.max(this.peakWriteLogs, this.logs.size)
    return log
  }

  appendEvent(sessionId: string, event: unknown): void {
    const log = this.openWriteLog(sessionId)
    this.activeWrites.add(sessionId)
    try {
      if (log.info.recordCount === 0) {
        log.append({
          type: 'session/header',
          formatVersion: SESSION_FORMAT_VERSION,
          createdAt: this.now(),
        })
      }
      log.append(event as Record<string, unknown>)
    } catch (error) {
      throw this.mapOpenError(error)
    } finally {
      this.activeWrites.delete(sessionId)
    }
  }

  private thinkingStore(sessionId: string): EncryptedStore {
    return new EncryptedStore({
      dir: join(this.rootDir, sessionId, 'thinking-enc'),
      provider: this.provider,
      purpose: this.purpose,
    })
  }

  readThinking(sessionId: string, turnId: string): string | null {
    const store = this.thinkingStore(sessionId)
    const data = store.readFileOrNull(`${turnId}.md.enc`)
    return data ? data.toString('utf8') : null
  }

  writeThinking(sessionId: string, turnId: string, text: string): void {
    this.thinkingStore(sessionId).writeFile(`${turnId}.md.enc`, Buffer.from(text, 'utf8'))
  }

  dirFor(sessionId: string): string {
    return join(this.rootDir, sessionId)
  }

  /**
   * 兼容真实索引引擎的来源读取器。
   * - 只读打开，不获取写锁，不长期占用文件描述符；
   * - 已有会话日志缺失/不可读/密钥不可用时抛错（引擎记为 failed 并保留旧索引），
   *   只有真正的新会话（目录不存在/空）才返回 null。
   */
  createSearchSessionSource(): SessionSourceReader {
    return {
      stat: (sessionId: string): SourceStat | null => {
        const probe = this.fileState(sessionId)
        if (probe === 'fresh') return null
        if (probe === 'missing') {
          throw new SessionStorageError(
            'SESSION_LOG_MISSING',
            'missing',
            `会话 ${sessionId} 的加密日志缺失`,
            { recoveryRequired: true },
          )
        }
        if (probe !== 'exists') {
          throw new SessionStorageError(
            'SESSION_LOG_UNAVAILABLE',
            probe,
            `会话 ${sessionId} 的加密日志不可访问`,
            { retryable: true },
          )
        }
        try {
          const st = statSync(this.eventsPath(sessionId))
          return {
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            ino: String(st.ino),
            dev: String(st.dev),
          }
        } catch (error) {
          throw this.mapOpenError(error)
        }
      },
      read: (sessionId: string): Buffer | null => {
        const result = this.readTextResult(sessionId)
        if (result.state === 'fresh') return null
        if (result.text !== undefined) return Buffer.from(result.text, 'utf8')
        const error = result.error
        throw new SessionStorageError(
          error?.code ?? 'STORAGE_UNAVAILABLE',
          result.state,
          error?.message ?? '加密日志读取失败',
          { retryable: error?.retryable, recoveryRequired: error?.recoveryRequired },
        )
      },
    }
  }

  // ---------------------------------------------------------------- pagination

  private openReadForWindow(sessionId: string): EncryptedAppendLog | null {
    const probe = this.fileState(sessionId)
    if (probe === 'fresh') return null
    if (probe !== 'exists') {
      throw new SessionStorageError(
        probe === 'missing' ? 'SESSION_LOG_MISSING' : 'SESSION_LOG_UNAVAILABLE',
        probe,
        probe === 'missing'
          ? `会话 ${sessionId} 的加密日志缺失（会话目录仍存在），拒绝视为空会话`
          : `会话 ${sessionId} 的加密日志不可访问`,
        { retryable: probe === 'unavailable', recoveryRequired: probe === 'missing' },
      )
    }
    try {
      const log = EncryptedAppendLog.open({
        filePath: this.eventsPath(sessionId),
        sessionId,
        provider: this.provider,
        purpose: this.purpose,
        syncMode: this.syncMode,
        access: 'read',
        create: false,
        ...(this.now ? { now: this.now } : {}),
      })
      if (log.info.incompleteTail) {
        const offset = log.info.incompleteTail.offset
        log.close()
        throw new SessionStorageError(
          'INCOMPLETE_TAIL',
          'incomplete',
          `会话加密日志尾部不完整（偏移 ${offset}），需显式修复后再读取`,
          { recoveryRequired: true },
        )
      }
      return log
    } catch (error) {
      throw this.mapOpenError(error)
    }
  }

  private headerRecord(log: EncryptedAppendLog): unknown | null {
    if (log.info.recordCount === 0) return null
    try {
      return log.readRecord(0)
    } catch {
      return null
    }
  }

  private collectWindow(
    log: EncryptedAppendLog,
    options: { limit: number; beforeTurnId?: string },
  ): { records: unknown[]; turns: number; cursorFound: boolean; hasMore: boolean } {
    const count = log.info.recordCount
    const collectedRev: unknown[] = []
    const seen = new Set<string>()
    const order: string[] = []
    let skipping = false
    let skipUntil: string | null = null
    let passedCursor = options.beforeTurnId === undefined
    let cursorFound = options.beforeTurnId === undefined
    let skipCursorTurn: string | null = null
    let stopIndex = -1
    const limit = Math.max(1, options.limit)

    for (let i = count - 1; i >= 0; i -= 1) {
      const rec = log.readRecord(i) as Record<string, unknown> | null
      if (!rec || typeof rec !== 'object') continue
      const type = typeof rec.type === 'string' ? rec.type : ''
      if (type === 'session/header') continue
      if (type === 'turn/branch') {
        if (passedCursor) collectedRev.push(rec)
        const from = typeof rec.fromTurnId === 'string' ? rec.fromTurnId : null
        if (from === null) {
          stopIndex = i
          break
        }
        skipping = true
        skipUntil = from
        continue
      }
      const turnId = typeof rec.turnId === 'string' ? rec.turnId : null
      if (!turnId) continue
      if (skipping) {
        if (skipUntil !== null && turnId === skipUntil) {
          skipping = false
          skipUntil = null
        } else {
          continue
        }
      }
      if (!passedCursor) {
        if (turnId === options.beforeTurnId) {
          passedCursor = true
          cursorFound = true
          skipCursorTurn = type === 'turn/start' ? null : turnId
        }
        continue
      }
      if (skipCursorTurn !== null) {
        if (skipCursorTurn === turnId) {
          if (type === 'turn/start') skipCursorTurn = null
          continue
        }
        skipCursorTurn = null
      }
      const isNew = !seen.has(turnId)
      if (isNew) {
        if (order.length >= limit) {
          stopIndex = i
          break
        }
        seen.add(turnId)
        order.push(turnId)
      }
      collectedRev.push(rec)
      if (type === 'turn/start' && turnId === order[order.length - 1]) {
        if (order.length >= limit) {
          stopIndex = i
          break
        }
      }
    }

    if (!cursorFound) return { records: [], turns: 0, cursorFound: false, hasMore: false }
    let hasMore = false
    if (stopIndex > 0) {
      for (let j = stopIndex - 1; j >= 0; j -= 1) {
        const rec = log.readRecord(j) as Record<string, unknown> | null
        const type = rec && typeof rec.type === 'string' ? rec.type : ''
        if (type === 'session/header' || type === 'turn/branch') continue
        const tid = rec && typeof rec.turnId === 'string' ? rec.turnId : null
        if (tid && !seen.has(tid)) {
          hasMore = true
          break
        }
        break
      }
    }
    const header = this.headerRecord(log)
    const records = header ? [header, ...collectedRev.reverse()] : collectedRev.reverse()
    return { records, turns: order.length, cursorFound: true, hasMore }
  }

  readRecentTurns(
    sessionId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): SessionTurnsPage {
    const log = this.openReadForWindow(sessionId)
    if (!log) {
      return { turns: [], hasMore: false, branched: false, formatVersion: SESSION_FORMAT_VERSION, damagedLines: 0 }
    }
    try {
      const window = this.collectWindow(log, { limit })
      const view = parseSessionLogRecords(window.records, options)
      return {
        turns: view.turns,
        hasMore: window.hasMore,
        branched: view.branched,
        formatVersion: view.formatVersion,
        damagedLines: view.damagedLines,
      }
    } catch (error) {
      throw this.mapOpenError(error)
    } finally {
      log.close()
    }
  }

  readTurnsBefore(
    sessionId: string,
    cursorTurnId: string,
    limit: number,
    options: ReadSessionOptions = {},
  ): SessionTurnsPage | null {
    const log = this.openReadForWindow(sessionId)
    if (!log) return null
    try {
      const window = this.collectWindow(log, { limit, beforeTurnId: cursorTurnId })
      if (!window.cursorFound) return null
      const view = parseSessionLogRecords(window.records, options)
      return {
        turns: view.turns,
        hasMore: window.hasMore,
        branched: view.branched,
        formatVersion: view.formatVersion,
        damagedLines: view.damagedLines,
      }
    } catch (error) {
      throw this.mapOpenError(error)
    } finally {
      log.close()
    }
  }

  readTurnById(
    sessionId: string,
    turnId: string,
    options: ReadSessionOptions = {},
  ): TurnRecord | null {
    const log = this.openReadForWindow(sessionId)
    if (!log) return null
    try {
      const count = log.info.recordCount
      const collectedRev: unknown[] = []
      let skipping = false
      let skipUntil: string | null = null
      let found = false
      let done = false
      for (let i = count - 1; i >= 0 && !done; i -= 1) {
        const rec = log.readRecord(i) as Record<string, unknown> | null
        if (!rec || typeof rec !== 'object') continue
        const type = typeof rec.type === 'string' ? rec.type : ''
        if (type === 'session/header') continue
        if (type === 'turn/branch') {
          const from = typeof rec.fromTurnId === 'string' ? rec.fromTurnId : null
          if (from === null) {
            if (!found) return null
            break
          }
          skipping = true
          skipUntil = from
          continue
        }
        const tid = typeof rec.turnId === 'string' ? rec.turnId : null
        if (!tid) continue
        if (!found) {
          if (skipping) {
            if (skipUntil !== null && tid === skipUntil) {
              skipping = false
              skipUntil = null
            } else {
              continue
            }
          }
          if (tid !== turnId) continue
          found = true
        } else if (tid !== turnId) {
          done = true
          break
        }
        collectedRev.push(rec)
        if (type === 'turn/start') done = true
      }
      if (!found) return null
      const header = this.headerRecord(log)
      const records = header ? [header, ...collectedRev.reverse()] : collectedRev.reverse()
      const view = parseSessionLogRecords(records, options)
      return view.turns.find((turn) => turn.id === turnId) ?? null
    } catch (error) {
      throw this.mapOpenError(error)
    } finally {
      log.close()
    }
  }

  /** 释放某会话的写句柄（删除会话、项目关闭时调用）。 */
  releaseSession(sessionId: string): { released: boolean; error?: string } {
    const log = this.logs.get(sessionId)
    if (!log) return { released: false }
    if (this.activeWrites.has(sessionId)) {
      return { released: false, error: '会话正在写入中，稍后重试释放' }
    }
    try {
      log.flush()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.releaseErrors.push(`flush 会话 ${sessionId} 失败：${message}`)
      return { released: false, error: message }
    }
    this.logs.delete(sessionId)
    try {
      log.close()
      const failure = log.closeFailureReason
      if (failure) {
        this.releaseErrors.push(`close 会话 ${sessionId} 失败：${failure}`)
        return { released: true, error: failure }
      }
      return { released: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.releaseErrors.push(`close 会话 ${sessionId} 失败：${message}`)
      return { released: true, error: message }
    }
  }

  /** 纯逻辑分叉：把源会话截至指定事件序号（含）的记录以新会话 ID 重新加密写入。 */
  forkPrefix(sourceSessionId: string, targetSessionId: string, upToEventIndex: number): number {
    const source = this.openReadForWindow(sourceSessionId)
    if (!source) {
      throw new AppendLogError('CORRUPT', '源会话加密日志不存在')
    }
    try {
      if (source.info.incompleteTail) {
        throw new AppendLogError('INCOMPLETE_TAIL', '源会话尾部不完整，拒绝分叉')
      }
      const target = this.openWriteLog(targetSessionId)
      if (target.info.recordCount > 0) {
        throw new AppendLogError('RESTORE_CONFLICT', '分叉目标会话已存在记录，拒绝覆盖')
      }
      let copied = 0
      const limit = Math.min(source.info.recordCount, Math.max(0, upToEventIndex + 1))
      for (let i = 0; i < limit; i += 1) {
        const record = source.readRecord(i) as Record<string, unknown>
        target.append(record)
        copied += 1
      }
      return copied
    } finally {
      source.close()
    }
  }

  /** 显式 flush 所有已打开写句柄；失败向上抛出而不是吞掉。 */
  flush(): void {
    const errors: string[] = []
    for (const [id, log] of this.logs) {
      try {
        log.flush()
      } catch (error) {
        errors.push(`会话 ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (errors.length > 0) {
      this.releaseErrors.push(...errors)
      throw new SessionStorageError(
        'FLUSH_FAILED',
        'unavailable',
        `加密日志 flush 失败：${errors.join('; ')}`,
        { retryable: true },
      )
    }
  }

  /** 关闭所有写句柄并返回释放诊断（不吞掉 close 失败）。 */
  close(): { released: number; errors: string[] } {
    const errors: string[] = []
    let released = 0
    for (const [id, log] of this.logs) {
      try {
        log.close()
        const failure = log.closeFailureReason
        if (failure) errors.push(`会话 ${id}: ${failure}`)
      } catch (error) {
        errors.push(`会话 ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      released += 1
    }
    this.logs.clear()
    if (errors.length > 0) this.releaseErrors.push(...errors)
    return { released, errors }
  }
}
