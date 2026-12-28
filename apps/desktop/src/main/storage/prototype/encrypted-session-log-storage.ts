import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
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
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from '../transaction-write-observer.ts'
import {
  withStorageWriteCoordination,
  withStorageWriteTransaction,
} from './write-coordinator.ts'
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
  /**
   * 外部业务证据：项目/会话元数据里是否登记过该会话（例如 ProjectSessionStore）。
   * 标记文件与注册表都丢失时，它仍能证明「这个会话曾经存在」，避免误判为空会话。
   */
  knownSession?: (sessionId: string) => boolean
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

export interface SessionStorageDiagnostics {
  openWriteLogs: number
  peakWriteLogs: number
  peakReadHandles: number
  activeWrites: number
  evictions: number
  releaseErrors: string[]
  /** 存在性标记相关诊断（写入/激活/损坏等），绝不包含业务内容或密钥。 */
  markerErrors: string[]
  /** 当前仍处于待激活（初始化未完成）的会话数。 */
  pendingActivations: number
}

const MARKER_FORMAT = 'nioma-session-generation'
const MARKER_VERSION = 2

type MarkerRead =
  | { kind: 'none' }
  | { kind: 'pending'; createdAt: number }
  | { kind: 'active'; createdAt: number; activatedAt?: number }
  | { kind: 'corrupt'; message: string }
  | { kind: 'mismatch'; message: string }
  | { kind: 'unsupported'; message: string }
  | { kind: 'unavailable'; message: string }

function isSafeSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    sessionId !== '.' &&
    sessionId !== '..' &&
    !sessionId.includes('/') &&
    !sessionId.includes('\\') &&
    !/[\u0000-\u001f\u007f]/.test(sessionId)
  )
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
  private readonly markerErrors: string[] = []
  private readonly pendingActivations = new Set<string>()
  private readonly knownSession: ((sessionId: string) => boolean) | undefined
  private readonly writeContext: TransactionWriteContext | null
  private closed = false

  constructor(options: EncryptedSessionLogStorageOptions) {
    this.rootDir = options.rootDir
    this.provider = options.provider
    this.purpose = options.purpose ?? 'session-events'
    this.syncMode = options.syncMode ?? 'each'
    this.now = options.now ?? Date.now
    this.maxOpenWriteLogs = Math.max(1, Math.floor(options.maxOpenWriteLogs ?? 8))
    this.knownSession = options.knownSession
    this.writeContext = options.writeContext ?? null
  }

  private sessionDir(sessionId: string): string {
    return join(this.rootDir, sessionId)
  }

  private eventsPath(sessionId: string): string {
    return join(this.rootDir, sessionId, 'events.append.enc')
  }

  /**
   * 会话日志存在性标记（放在会话目录之外，只含 sessionId/格式版本/状态/时间等
   * 非敏感元数据）。用于区分「从未写入过的新会话」与「已有会话日志被删除」，
   * 否则整目录丢失会被误判为合法的空会话。
   *
   * 第十九轮起采用两阶段协议：
   * - 首次创建日志前先持久化 `pending` 标记（失败则整体失败，不创建日志、不报成功）；
   * - 日志记录成功提交后再原子替换为 `active` 并写入注册表（附加存在性证据）。
   * 标记丢失/损坏、目录不可访问都不会被静默视为 fresh。
   */
  private markerDir(): string {
    return join(this.rootDir, '.session-generations')
  }

  private markerPath(sessionId: string): string {
    return join(this.markerDir(), `${encodeURIComponent(sessionId)}.json`)
  }

  private registryPath(): string {
    return join(this.markerDir(), 'registry.jsonl')
  }

  private readMarker(sessionId: string): MarkerRead {
    const dir = this.markerDir()
    try {
      const st = statSync(dir)
      if (!st.isDirectory()) {
        return { kind: 'unavailable', message: '会话存在性标记目录被非目录占用' }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { kind: 'none' }
      return { kind: 'unavailable', message: `无法访问会话存在性标记目录（${code ?? 'unknown'}）` }
    }
    let text: string
    try {
      text = readFileSync(this.markerPath(sessionId), 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return { kind: 'none' }
      return { kind: 'unavailable', message: `无法读取会话存在性标记（${code ?? 'unknown'}）` }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { kind: 'corrupt', message: '会话存在性标记 JSON 损坏' }
    }
    const record = parsed as {
      format?: unknown
      version?: unknown
      sessionId?: unknown
      state?: unknown
      createdAt?: unknown
      activatedAt?: unknown
    } | null
    if (!record || record.format !== MARKER_FORMAT) {
      return { kind: 'corrupt', message: '会话存在性标记格式无效' }
    }
    if (record.version !== MARKER_VERSION) {
      return { kind: 'unsupported', message: `会话存在性标记版本不支持：${String(record.version)}` }
    }
    if (record.sessionId !== sessionId) {
      return { kind: 'mismatch', message: '会话存在性标记与 sessionId 不一致' }
    }
    if (typeof record.createdAt !== 'number' || !Number.isFinite(record.createdAt)) {
      return { kind: 'corrupt', message: '会话存在性标记缺少创建时间' }
    }
    if (record.state === 'pending') return { kind: 'pending', createdAt: record.createdAt }
    if (record.state === 'active') {
      return {
        kind: 'active',
        createdAt: record.createdAt,
        ...(typeof record.activatedAt === 'number' ? { activatedAt: record.activatedAt } : {}),
      }
    }
    return { kind: 'corrupt', message: '会话存在性标记状态无效' }
  }

  /**
   * 注册表是标记之外的第二存在性证据：追加式 JSONL，按 (sessionId, event) 记录
   * created / deleted。无法读取时返回 unavailable，不让调用方误判 fresh。
   */
  private registryState(sessionId: string): 'yes' | 'no' | 'unavailable' {
    let text: string
    try {
      text = readFileSync(this.registryPath(), 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return 'no'
      return 'unavailable'
    }
    let found = false
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      try {
        const record = JSON.parse(line) as { sessionId?: unknown; event?: unknown }
        if (record.sessionId !== sessionId) continue
        found = record.event === 'deleted' ? false : true
      } catch {
        // 追加式注册表可能因崩溃留下半行；已解析记录仍有效。
      }
    }
    return found ? 'yes' : 'no'
  }

  private priorEvidence(sessionId: string): 'yes' | 'no' | 'unavailable' {
    const registry = this.registryState(sessionId)
    if (registry === 'unavailable') return 'unavailable'
    if (registry === 'yes') return 'yes'
    if (this.knownSession) {
      try {
        if (this.knownSession(sessionId)) return 'yes'
      } catch {
        return 'unavailable'
      }
    }
    return 'no'
  }

  private recordMarkerError(sessionId: string, action: string, error: unknown): string {
    const message = `${action}（${sessionId}）：${error instanceof Error ? error.message : String(error)}`
    this.markerErrors.push(message)
    this.releaseErrors.push(message)
    return message
  }

  /** 首次创建日志前，确保 pending 存在性标记已可靠落盘；失败直接抛错。 */
  private ensureMarkerBeforeCreate(sessionId: string): 'active' | 'pending' {
    const marker = this.readMarker(sessionId)
    if (marker.kind === 'active') return 'active'
    if (marker.kind === 'pending') return 'pending'
    if (marker.kind === 'unavailable') {
      throw new SessionStorageError('SESSION_MARKER_UNAVAILABLE', 'unavailable', marker.message, {
        retryable: true,
      })
    }
    if (marker.kind === 'corrupt' || marker.kind === 'mismatch') {
      throw new SessionStorageError('SESSION_MARKER_CORRUPT', 'corrupted', marker.message, {
        recoveryRequired: true,
      })
    }
    if (marker.kind === 'unsupported') {
      throw new SessionStorageError('SESSION_MARKER_UNSUPPORTED', 'format-unsupported', marker.message)
    }
    try {
      mkdirSync(this.markerDir(), { recursive: true, mode: 0o700 })
      const record = {
        format: MARKER_FORMAT,
        version: MARKER_VERSION,
        sessionId,
        state: 'pending',
        createdAt: this.now(),
      }
      writeFileAtomicDurable(this.markerPath(sessionId), `${JSON.stringify(record)}\n`, {
        mode: 0o600,
        writeContext: this.writeContext,
      })
    } catch (error) {
      const message = this.recordMarkerError(sessionId, '写入会话存在性标记失败', error)
      throw new SessionStorageError('SESSION_MARKER_WRITE_FAILED', 'incomplete', message, {
        retryable: true,
      })
    }
    return 'pending'
  }

  private appendRegistry(sessionId: string, event: 'created' | 'deleted'): void {
    try {
      mkdirSync(this.markerDir(), { recursive: true, mode: 0o700 })
      const line = `${JSON.stringify({ event, sessionId, at: this.now() })}\n`
      withStorageWriteCoordination(this.registryPath(), () => {
        const fd = openSync(this.registryPath(), 'a', 0o600)
        try {
          writeSync(fd, line)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        notifyWriteCommitted(this.registryPath(), this.writeContext)
      })
    } catch (error) {
      this.recordMarkerError(sessionId, '写入会话注册表失败', error)
    }
  }

  /** 日志提交后把 pending 标记原子替换为 active；失败不破坏已提交记录。 */
  private activateMarker(sessionId: string): void {
    const marker = this.readMarker(sessionId)
    if (marker.kind === 'active') {
      this.pendingActivations.delete(sessionId)
      this.appendRegistry(sessionId, 'created')
      return
    }
    if (marker.kind !== 'pending' && marker.kind !== 'none') {
      this.recordMarkerError(sessionId, `激活会话存在性标记失败（${marker.kind}）`, marker.kind === 'corrupt' || marker.kind === 'mismatch' || marker.kind === 'unsupported' ? marker.message : marker.kind)
      this.pendingActivations.add(sessionId)
      return
    }
    const createdAt = marker.kind === 'pending' ? marker.createdAt : this.now()
    try {
      mkdirSync(this.markerDir(), { recursive: true, mode: 0o700 })
      const record = {
        format: MARKER_FORMAT,
        version: MARKER_VERSION,
        sessionId,
        state: 'active',
        createdAt,
        activatedAt: this.now(),
      }
      writeFileAtomicDurable(this.markerPath(sessionId), `${JSON.stringify(record)}\n`, {
        mode: 0o600,
        writeContext: this.writeContext,
      })
      this.pendingActivations.delete(sessionId)
      this.appendRegistry(sessionId, 'created')
    } catch (error) {
      this.recordMarkerError(sessionId, '激活会话存在性标记失败', error)
      this.pendingActivations.add(sessionId)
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
      markerErrors: [...this.markerErrors],
      pendingActivations: this.pendingActivations.size,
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
    const marker = this.readMarker(sessionId)
    if (marker.kind === 'unavailable') return 'unavailable'
    if (marker.kind === 'corrupt' || marker.kind === 'mismatch') return 'corrupted'
    if (marker.kind === 'unsupported') return 'format-unsupported'
    const prior = this.priorEvidence(sessionId)
    const dir = this.sessionDir(sessionId)
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (marker.kind === 'active') return 'missing'
        if (prior === 'unavailable') return 'unavailable'
        if (prior === 'yes') return 'missing'
        // pending 标记但尚未提交任何记录：初始化中断，可重试恢复，但绝不视为 fresh。
        if (marker.kind === 'pending') return 'incomplete'
        return 'fresh'
      }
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
        try {
          const entries = readdirSync(dir).filter((name) => !name.endsWith('.lock'))
          if (entries.length > 0) return 'missing'
        } catch {
          return 'unavailable'
        }
        if (marker.kind === 'active') return 'missing'
        if (prior === 'unavailable') return 'unavailable'
        if (prior === 'yes') return 'missing'
        if (marker.kind === 'pending') return 'incomplete'
        return 'fresh'
      }
      return 'unavailable'
    }
  }

  private probeError(sessionId: string, probe: SessionStorageState): SessionStorageError {
    if (probe === 'missing') {
      return new SessionStorageError(
        'SESSION_LOG_MISSING',
        'missing',
        `会话 ${sessionId} 的加密日志缺失（会话目录或存在性证据仍存在），拒绝视为空会话`,
        { recoveryRequired: true },
      )
    }
    if (probe === 'incomplete') {
      return new SessionStorageError(
        'SESSION_INIT_INCOMPLETE',
        'incomplete',
        `会话 ${sessionId} 初始化未完成（存在性标记为 pending，尚无已提交日志），可重试`,
        { retryable: true },
      )
    }
    if (probe === 'corrupted') {
      return new SessionStorageError(
        'SESSION_MARKER_CORRUPT',
        'corrupted',
        `会话 ${sessionId} 的存在性标记损坏或与 sessionId 不一致，拒绝当作新会话`,
        { recoveryRequired: true },
      )
    }
    if (probe === 'format-unsupported') {
      return new SessionStorageError(
        'SESSION_MARKER_UNSUPPORTED',
        'format-unsupported',
        `会话 ${sessionId} 的存在性标记版本不支持`,
      )
    }
    const marker = this.readMarker(sessionId)
    if (marker.kind === 'unavailable') {
      return new SessionStorageError('SESSION_MARKER_UNAVAILABLE', 'unavailable', marker.message, {
        retryable: true,
      })
    }
    return new SessionStorageError(
      'SESSION_LOG_UNAVAILABLE',
      'unavailable',
      `会话 ${sessionId} 的加密日志不可访问`,
      { retryable: true },
    )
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
      throw this.probeError(sessionId, probe)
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
          ...(this.writeContext ? { writeContext: this.writeContext } : {}),
        })
      } catch (error) {
        throw this.mapOpenError(error)
      }
      if (log.info.recordCount === 0 && this.readMarker(sessionId).kind === 'pending') {
        throw new SessionStorageError(
          'SESSION_INIT_INCOMPLETE',
          'incomplete',
          `会话 ${sessionId} 初始化未完成（存在性标记为 pending，尚无已提交记录），可重试`,
          { retryable: true },
        )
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
    if (!isSafeSessionId(sessionId)) {
      throw new SessionStorageError('SESSION_ID_INVALID', 'unavailable', '会话 ID 无效')
    }
    const probe = this.fileState(sessionId)
    if (probe === 'exists' || probe === 'fresh' || probe === 'incomplete') return
    throw this.probeError(sessionId, probe)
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
      // 新建日志前先确认密钥可用/可创建，避免系统钥匙串不可用时留下空日志/标记。
      try {
        this.provider.getOrCreateKey(this.purpose, { create: true })
      } catch (error) {
        throw this.mapOpenError(error)
      }
    }
    // 关键：先可靠落盘 pending 存在性标记，再创建日志；标记失败则整体失败，
    // 不创建日志、不缓存句柄、不向调用方报告追加成功。
    const markerState = this.ensureMarkerBeforeCreate(sessionId)
    if (markerState === 'pending') this.pendingActivations.add(sessionId)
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
        ...(this.writeContext ? { writeContext: this.writeContext } : {}),
      })
    } catch (error) {
      throw this.mapOpenError(error)
    }
    this.logs.set(sessionId, log)
    this.peakWriteLogs = Math.max(this.peakWriteLogs, this.logs.size)
    return log
  }

  appendEvent(sessionId: string, event: unknown): void {
    // 首次创建会话日志的 pending 标记 → header/事件追加 → active 标记激活作为一个
    // 根写事务执行，避免一致快照落在「pending 标记已写但尚无已提交记录」的瞬态。
    let entered = false
    try {
      withStorageWriteTransaction(this.rootDir, `session-log-append:${sessionId}`, () => {
        entered = true
        this.appendEventLocked(sessionId, event)
      })
    } catch (error) {
      if (!entered) {
        // 协调锁本身无法建立（只读目录/磁盘故障等）：交回既有写入路径给出
        // 精确的 SessionStorageError（例如 SESSION_MARKER_WRITE_FAILED）。
        this.appendEventLocked(sessionId, event)
        return
      }
      throw error
    }
  }

  private appendEventLocked(sessionId: string, event: unknown): void {
    const log = this.openWriteLog(sessionId)
    this.activeWrites.add(sessionId)
    let committed = false
    try {
      if (log.info.recordCount === 0) {
        log.append({
          type: 'session/header',
          formatVersion: SESSION_FORMAT_VERSION,
          createdAt: this.now(),
        })
      }
      log.append(event as Record<string, unknown>)
      committed = true
    } catch (error) {
      throw this.mapOpenError(error)
    } finally {
      this.activeWrites.delete(sessionId)
    }
    if (committed && this.pendingActivations.has(sessionId)) {
      this.activateMarker(sessionId)
      if (this.pendingActivations.has(sessionId)) {
        // 激活失败：不让下一次写入复用这个未完成初始化的实例；
        // 已提交记录保持在日志中，绝不回滚。
        this.evictUnactivated(sessionId)
      }
    }
  }

  private evictUnactivated(sessionId: string): void {
    if (this.activeWrites.has(sessionId)) return
    const log = this.logs.get(sessionId)
    if (!log) return
    this.logs.delete(sessionId)
    try {
      log.flush()
    } catch (error) {
      this.recordMarkerError(sessionId, 'flush 未完成初始化的会话失败', error)
    }
    try {
      log.close()
      const failure = log.closeFailureReason
      if (failure) this.recordMarkerError(sessionId, '关闭未完成初始化的会话失败', failure)
    } catch (error) {
      this.recordMarkerError(sessionId, '关闭未完成初始化的会话失败', error)
    }
    this.evictions += 1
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

  listThinkingTurnIds(sessionId: string): string[] {
    const dir = join(this.rootDir, sessionId, 'thinking-enc')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((name) => name.endsWith('.md.enc'))
      .map((name) => name.slice(0, -'.md.enc'.length))
      .sort()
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
        if (probe !== 'exists') {
          throw this.probeError(sessionId, probe)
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
      throw this.probeError(sessionId, probe)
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
        ...(this.writeContext ? { writeContext: this.writeContext } : {}),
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

  /**
   * 明确删除某会话的加密日志与存在性标记（仅用于显式删除语义，例如测试或
   * 明确的清理操作；普通「删除会话」只删索引、日志保留）。删除后同一 ID 再次
   * 创建视为新会话，注册表记录 deleted 事件。
   */
  deleteSession(sessionId: string): void {
    if (!isSafeSessionId(sessionId)) {
      throw new SessionStorageError('SESSION_ID_INVALID', 'unavailable', '会话 ID 无效')
    }
    if (this.activeWrites.has(sessionId)) {
      throw new SessionStorageError('LOCKED', 'locked', '会话正在写入，稍后重试删除', {
        retryable: true,
      })
    }
    const log = this.logs.get(sessionId)
    if (log) {
      this.logs.delete(sessionId)
      try {
        log.close()
      } catch {
        /* 删除场景忽略关闭失败 */
      }
    }
    this.pendingActivations.delete(sessionId)
    const dir = this.sessionDir(sessionId)
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
    const markerPath = this.markerPath(sessionId)
    try {
      unlinkSync(markerPath)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') this.recordMarkerError(sessionId, '删除会话存在性标记失败', error)
    }
    this.appendRegistry(sessionId, 'deleted')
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
