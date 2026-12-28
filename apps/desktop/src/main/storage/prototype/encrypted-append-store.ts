import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import { decryptRecord, encryptRecord, validateEnvelopeShape, type EnvelopeContext } from './envelope.ts'
import { KeyError, type DataKey, type FileKeyProvider } from './key-provider.ts'
import { writeFileAtomicDurable } from './durable-fs.ts'
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from '../transaction-write-observer.ts'
import { acquireOwnershipLock, OwnershipLockError, type OwnershipLock } from './lock-ownership.ts'
import { withStorageWriteCoordination } from './write-coordinator.ts'
import type { LegacyFileMap } from './synthetic.ts'
import {
  createEncryptedArchive,
  readEncryptedArchive,
} from './backup.ts'

/**
 * 追加式会话记录加密原型（M9 第二轮，隔离验证；未接入生产默认路径）。
 *
 * 文件格式：
 *   header 行（明文非敏感元数据）：{"format":"nioma-encrypted-append","v":1,"sessionId":...}\n
 *   frame 序列：uint32BE 长度 + AES-256-GCM 信封 JSON（AAD 绑定 purpose/instance/sessionId#序号）
 *   sidecar 索引 `.idx`：16B 头 + 每条 16B（u64 偏移 + u32 长度 + u32 序号），可重建
 *
 * 关键属性：
 * - 单条追加 O(1)：只追加一帧与一个索引项，不重写历史文件；
 * - 最新 N 条/中间区间读取只解密被访问的记录，不无条件解密全部历史；
 * - 不完整尾部帧被明确报告（incompleteTail），不静默当作正常结束；
 *   修复需显式调用 repairIncompleteTail()；
 * - 中间记录损坏（认证失败/上下文不匹配）显式抛错并指明序号；
 * - 文件锁（PID + token）串行化同一会话写入，残留锁按进程存活回收；
 * - 追加写入按 syncMode 刷盘；索引缺失/落后时从主文件重建（不涉及解密）。
 */

export const APPEND_FORMAT = 'nioma-encrypted-append'
export const APPEND_FORMAT_VERSION = 1
const HEADER_MAX_BYTES = 4096
const FRAME_LENGTH_BYTES = 4
const INDEX_MAGIC = Buffer.from('NIOMAIDX', 'ascii')
const INDEX_HEADER_BYTES = 16
const INDEX_ENTRY_BYTES = 16
const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024
const DEFAULT_PURPOSE = 'session-events'

export type AppendLogErrorCode =
  | 'LOCKED'
  | 'SESSION_MISMATCH'
  | 'RECORD_SESSION_MISMATCH'
  | 'INCOMPLETE_TAIL'
  | 'CORRUPT'
  | 'INTEGRITY_FAILED'
  | 'FORMAT_UNSUPPORTED'
  | 'RESTORE_CONFLICT'
  | 'OWNERSHIP_LOST'

export class AppendLogError extends Error {
  readonly code: AppendLogErrorCode
  constructor(code: AppendLogErrorCode, message: string) {
    super(message)
    this.name = 'AppendLogError'
    this.code = code
  }
}

export interface AppendLogCheckpointHooks {
  onCheckpoint?: (point: string, detail?: number) => void
}

export interface EncryptedAppendLogOptions {
  filePath: string
  sessionId: string
  provider: FileKeyProvider
  purpose?: string
  syncMode?: 'each' | 'close'
  now?: () => number
  maxFrameBytes?: number
  lockStaleMs?: number
  /** 只读打开：不获取写锁、不创建文件、不修复索引，适合搜索/归档扫描。 */
  access?: 'write' | 'read'
  create?: boolean
  hooks?: AppendLogCheckpointHooks
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

export interface AppendInfo {
  sessionId: string
  recordCount: number
  mainBytes: number
  incompleteTail?: { offset: number; bytes: number }
  seedHeaderBytes: number
}

export interface AppendResult {
  index: number
  offset: number
  bytes: number
}

interface IndexEntry {
  offset: number
  length: number
  index: number
}

function isValidSessionId(sessionId: string): boolean {
  return (
    typeof sessionId === 'string' &&
    sessionId.length > 0 &&
    sessionId.length <= 256 &&
    !/[\u0000-\u001f\u007f]/.test(sessionId)
  )
}

function encodeIndexHeader(): Buffer {
  const header = Buffer.alloc(INDEX_HEADER_BYTES)
  INDEX_MAGIC.copy(header, 0)
  header.writeUInt32BE(1, 8)
  header.writeUInt32BE(0, 12)
  return header
}

function encodeIndexEntry(entry: IndexEntry): Buffer {
  const buf = Buffer.alloc(INDEX_ENTRY_BYTES)
  buf.writeBigUInt64BE(BigInt(entry.offset), 0)
  buf.writeUInt32BE(entry.length, 8)
  buf.writeUInt32BE(entry.index, 12)
  return buf
}

function decodeIndexEntry(buf: Buffer): IndexEntry {
  return {
    offset: Number(buf.readBigUInt64BE(0)),
    length: buf.readUInt32BE(8),
    index: buf.readUInt32BE(12),
  }
}

function readExact(fd: number, length: number, position: number): Buffer | null {
  const buf = Buffer.alloc(length)
  let got = 0
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, position + got)
    if (n <= 0) return null
    got += n
  }
  return buf
}

function fileKey(stats: { dev: number | bigint; ino: number | bigint }): string {
  return `${String(stats.dev)}:${String(stats.ino)}`
}

export class EncryptedAppendLog {
  private readonly filePath: string
  private readonly indexPath: string
  private readonly lockPath: string
  private readonly sessionId: string
  private readonly provider: FileKeyProvider
  private readonly purpose: string
  private readonly syncMode: 'each' | 'close'
  private readonly maxFrameBytes: number
  private readonly lockToken: string
  private readonly lock: OwnershipLock | null
  private readonly readOnly: boolean
  private readonly hooks: AppendLogCheckpointHooks | undefined
  private readonly writeContext: TransactionWriteContext | null
  private readonly headerBytes: number
  private readonly mainFd: number
  private readonly mainIdentity: string
  private idxFd: number
  private idxIdentity = ''
  private readonly indexEntries: IndexEntry[] | null
  private readonly filePathForIdentity: string
  private readonly indexPathForIdentity: string
  private readonly keyCache = new Map<string, DataKey>()
  private activeKey: DataKey | null = null
  private count: number
  private mainBytes: number
  private incompleteTail: { offset: number; bytes: number } | undefined
  private ownerVerified = false
  private closed = false
  private closeFailure: string | null = null

  private constructor(init: {
    filePath: string
    indexPath: string
    lockPath: string
    sessionId: string
    provider: FileKeyProvider
    purpose: string
    syncMode: 'each' | 'close'
    maxFrameBytes: number
    lockToken: string
    lock: OwnershipLock | null
    readOnly: boolean
    hooks?: AppendLogCheckpointHooks
    writeContext?: TransactionWriteContext | null
    headerBytes: number
    mainFd: number
    mainIdentity: string
    idxFd: number
    idxIdentity: string
    indexEntries: IndexEntry[] | null
    count: number
    mainBytes: number
    incompleteTail?: { offset: number; bytes: number }
  }) {
    this.filePath = init.filePath
    this.indexPath = init.indexPath
    this.lockPath = init.lockPath
    this.sessionId = init.sessionId
    this.provider = init.provider
    this.purpose = init.purpose
    this.syncMode = init.syncMode
    this.maxFrameBytes = init.maxFrameBytes
    this.lockToken = init.lockToken
    this.lock = init.lock
    this.readOnly = init.readOnly
    this.hooks = init.hooks
    this.writeContext = init.writeContext ?? null
    this.headerBytes = init.headerBytes
    this.mainFd = init.mainFd
    this.mainIdentity = init.mainIdentity
    this.idxFd = init.idxFd
    this.idxIdentity = init.idxIdentity
    this.indexEntries = init.indexEntries
    this.filePathForIdentity = init.filePath
    this.indexPathForIdentity = init.indexPath
    this.count = init.count
    this.mainBytes = init.mainBytes
    this.incompleteTail = init.incompleteTail
  }

  static open(options: EncryptedAppendLogOptions): EncryptedAppendLog {
    if (!isValidSessionId(options.sessionId)) {
      throw new AppendLogError('SESSION_MISMATCH', '会话标识无效')
    }
    const filePath = resolve(options.filePath)
    const indexPath = `${filePath}.idx`
    const lockPath = `${filePath}.lock`
    const purpose = options.purpose ?? DEFAULT_PURPOSE
    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    const syncMode = options.syncMode ?? 'each'
    const readOnly = options.access === 'read'
    if (!readOnly) mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })

    let lock: OwnershipLock | null = null
    let mainFd: number | null = null
    let idxFd: number | null = null
    let createdMain = false
    if (!readOnly) {
      try {
        lock = acquireOwnershipLock(lockPath, {
          purpose: 'append-log',
          now: options.now ?? Date.now,
          ...(options.lockStaleMs !== undefined
            ? { corruptGraceMs: Math.max(0, Math.min(2000, options.lockStaleMs)) }
            : {}),
        })
      } catch (error) {
        if (error instanceof OwnershipLockError) {
          throw new AppendLogError('LOCKED', error.message)
        }
        throw error
      }
    }
    const lockToken = lock?.token ?? ''
    try {
      if (!existsSync(filePath)) {
        if (readOnly || options.create === false) {
          throw new AppendLogError('CORRUPT', '加密追加日志不存在')
        }
        const header = {
          format: APPEND_FORMAT,
          v: APPEND_FORMAT_VERSION,
          sessionId: options.sessionId,
          createdAt: (options.now ?? Date.now)(),
          purpose,
        }
        writeFileAtomicDurable(filePath, `${JSON.stringify(header)}\n`, {
          mode: 0o600,
          writeContext: options.writeContext,
        })
        createdMain = true
      }
      const header = readHeader(filePath, options.sessionId)
      mainFd = openSync(filePath, readOnly ? 'r' : 'r+')
      const mainStat = fstatSync(mainFd)
      const mainIdentity = `${String(mainStat.dev)}:${String(mainStat.ino)}`
      const mainSize = mainStat.size

      if (readOnly) {
        // 只读句柄不获取写锁、不改动索引；按主文件帧结构得到一致快照。
        const scan = scanFramesFrom(mainFd, mainSize, header.headerBytes, maxFrameBytes)
        if (scan.corruptAt !== null) {
          throw new AppendLogError(
            'CORRUPT',
            `加密追加日志在偏移 ${scan.corruptAt} 处长度字段损坏`,
          )
        }
        return new EncryptedAppendLog({
          filePath,
          indexPath,
          lockPath,
          sessionId: options.sessionId,
          provider: options.provider,
          purpose,
          syncMode,
          maxFrameBytes,
          lockToken,
          lock: null,
          readOnly: true,
          ...(options.hooks ? { hooks: options.hooks } : {}),
          ...(options.writeContext ? { writeContext: options.writeContext } : {}),
          headerBytes: header.headerBytes,
          mainFd,
          mainIdentity,
          idxFd: -1,
          idxIdentity: '',
          indexEntries: scan.entries,
          count: scan.entries.length,
          mainBytes:
            scan.entries.length > 0
              ? scan.entries[scan.entries.length - 1]!.offset +
                FRAME_LENGTH_BYTES +
                scan.entries[scan.entries.length - 1]!.length
              : header.headerBytes,
          ...(scan.incompleteTail ? { incompleteTail: scan.incompleteTail } : {}),
        })
      }

      let entries: { count: number; lastEnd: number; overlapTail?: { offset: number; bytes: number } }
      let rebuiltEntries: IndexEntry[] | null = null
      let rebuiltIncompleteTail: { offset: number; bytes: number } | undefined
      const existingIndex = inspectIndex(indexPath, mainSize, header.headerBytes)
      if (existingIndex.status === 'valid') {
        entries = { count: existingIndex.count, lastEnd: existingIndex.lastEnd }
        // 主文件在已索引内容之后可能还有完整未索引帧或残缺尾部（崩溃恢复）。
        if (mainSize > existingIndex.lastEnd) {
          const tail = scanFramesFrom(mainFd!, mainSize, existingIndex.lastEnd, maxFrameBytes)
          if (tail.corruptAt !== null) {
            throw new AppendLogError(
              'CORRUPT',
              `加密追加日志在偏移 ${tail.corruptAt} 处长度字段损坏，拒绝继续写入`,
            )
          }
          if (tail.entries.length > 0) {
            // 完整但未登记的帧：重建索引把它纳入（不丢失已落盘记录）。
            const full = scanFramesFrom(mainFd!, mainSize, header.headerBytes, maxFrameBytes)
            if (full.corruptAt !== null) {
              throw new AppendLogError('CORRUPT', '加密追加日志帧结构损坏')
            }
            rebuiltEntries = full.entries
            rebuiltIncompleteTail = full.incompleteTail
          } else if (tail.incompleteTail) {
            entries = { ...entries, overlapTail: tail.incompleteTail }
          }
        }
      } else {
        const full = scanFramesFrom(mainFd!, mainSize, header.headerBytes, maxFrameBytes)
        if (full.corruptAt !== null) {
          throw new AppendLogError(
            'CORRUPT',
            `加密追加日志在偏移 ${full.corruptAt} 处长度字段损坏，拒绝继续写入`,
          )
        }
        rebuiltEntries = full.entries
        rebuiltIncompleteTail = full.incompleteTail
        entries = {
          count: full.entries.length,
          lastEnd:
            full.entries.length > 0
              ? full.entries[full.entries.length - 1]!.offset +
                FRAME_LENGTH_BYTES +
                full.entries[full.entries.length - 1]!.length
              : header.headerBytes,
          ...(full.incompleteTail ? { overlapTail: full.incompleteTail } : {}),
        }
      }

      if (rebuiltEntries) {
        const bytes = Buffer.concat([
          encodeIndexHeader(),
          ...rebuiltEntries.map((entry) => encodeIndexEntry(entry)),
        ])
        writeFileAtomicDurable(indexPath, bytes, {
          mode: 0o600,
          writeContext: options.writeContext,
        })
        entries = {
          count: rebuiltEntries.length,
          lastEnd:
            rebuiltEntries.length > 0
              ? rebuiltEntries[rebuiltEntries.length - 1]!.offset +
                FRAME_LENGTH_BYTES +
                rebuiltEntries[rebuiltEntries.length - 1]!.length
              : header.headerBytes,
          // 崩溃恢复：索引重建时仍保留主文件尾部的不完整帧信息，避免后续追加
          // 覆盖残留字节（文件大小校验失败）或误把不完整帧当已提交记录。
          ...(rebuiltIncompleteTail ? { overlapTail: rebuiltIncompleteTail } : {}),
        }
      }
      idxFd = openSync(indexPath, 'r+')
      const idxStat = fstatSync(idxFd)
      const idxIdentity = `${String(idxStat.dev)}:${String(idxStat.ino)}`
      const log = new EncryptedAppendLog({
        filePath,
        indexPath,
        lockPath,
        sessionId: options.sessionId,
        provider: options.provider,
        purpose,
        syncMode,
        maxFrameBytes,
        lockToken,
        lock,
        readOnly: false,
        ...(options.hooks ? { hooks: options.hooks } : {}),
        ...(options.writeContext ? { writeContext: options.writeContext } : {}),
        headerBytes: header.headerBytes,
        mainFd,
        mainIdentity,
        idxFd,
        idxIdentity,
        indexEntries: null,
        count: entries.count,
        mainBytes: entries.lastEnd,
        ...(entries.overlapTail ? { incompleteTail: entries.overlapTail } : {}),
      })
      if (createdMain || entries.count === 0) {
        log.ensureIndexHeader()
      }
      return log
    } catch (error) {
      if (mainFd !== null) {
        try {
          closeSync(mainFd)
        } catch {
          /* ignore */
        }
      }
      if (idxFd !== null) {
        try {
          closeSync(idxFd)
        } catch {
          /* ignore */
        }
      }
      if (lock) lock.release()
      throw error
    }
  }

  get closeFailureReason(): string | null {
    return this.closeFailure
  }

  get info(): AppendInfo {
    return {
      sessionId: this.sessionId,
      recordCount: this.count,
      mainBytes: this.mainBytes,
      seedHeaderBytes: this.headerBytes,
      ...(this.incompleteTail ? { incompleteTail: { ...this.incompleteTail } } : {}),
    }
  }

  private context(index: number): EnvelopeContext {
    return {
      purpose: this.purpose,
      instanceId: this.provider.instanceId,
      recordId: `session-log:${this.sessionId}#${index}`,
    }
  }

  private resolveKey(kid: string): DataKey {
    const cached = this.keyCache.get(kid)
    if (cached) {
      // 每次使用缓存 DEK 解密前重新确认系统钥匙串可用：系统重新锁定后
      // 立即拒绝继续解密，不依赖“内存密钥自然失效”的假设。
      this.provider.assertKeyringAvailable()
      this.provider.assertKeyActive(this.purpose, kid)
      return cached
    }
    const key = this.provider.getKeyById(kid)
    this.keyCache.set(kid, key)
    return key
  }

  private keyForAppend(): DataKey {
    if (this.activeKey) {
      this.provider.assertKeyringAvailable()
      this.provider.assertKeyActive(this.purpose, this.activeKey.kid)
      return this.activeKey
    }
    const key = this.provider.getOrCreateKey(this.purpose, { create: true })
    this.activeKey = key
    this.keyCache.set(key.kid, key)
    return key
  }

  /**
   * 主动锁定/会话结束：丢弃实例内缓存的 DEK 引用（不承诺覆盖 GC 前内存副本），
   * 之后的操作必须重新经过 KeyProvider（并受钥匙串可用性与密钥有效性守卫约束）。
   */
  invalidateKeyCache(): void {
    this.activeKey = null
    this.keyCache.clear()
  }

  private ensureOpen(): void {
    if (this.closed) throw new AppendLogError('CORRUPT', '加密追加日志已关闭')
  }

  /** 只读实例与写实例的能力边界。 */
  private ensureWritable(operation: string): void {
    if (this.readOnly) {
      throw new AppendLogError('CORRUPT', `只读加密追加日志实例不允许${operation}`)
    }
  }

  /**
   * 写前所有权检查：锁 token/身份 + 主文件/索引文件身份与大小必须与实例
   * 缓存一致。任何一项不符都说明发生了所有权变化、文件替换或外部追加，
   * 旧实例必须拒绝继续按过期位置写入。
   */
  private assertWriteOwnership(allowIncompleteTail = false): void {
    this.ensureOpen()
    this.ensureWritable('写入')
    const lock = this.lock
    if (!lock) throw new AppendLogError('OWNERSHIP_LOST', '实例未持有写入所有权锁')
    try {
      lock.assertOwned()
    } catch (error) {
      if (error instanceof OwnershipLockError) {
        throw new AppendLogError('OWNERSHIP_LOST', error.message)
      }
      throw error
    }
    let mainStat
    let idxStat
    try {
      mainStat = statSync(this.filePathForIdentity)
      idxStat = statSync(this.indexPathForIdentity)
    } catch {
      throw new AppendLogError('OWNERSHIP_LOST', '日志或索引文件已不可访问（可能被移动或删除）')
    }
    if (fileKey(mainStat) !== this.mainIdentity) {
      throw new AppendLogError('OWNERSHIP_LOST', '日志文件已被替换（inode 变化），旧实例拒绝写入')
    }
    if (fileKey(idxStat) !== this.idxIdentity) {
      throw new AppendLogError('OWNERSHIP_LOST', '索引文件已被替换（inode 变化），旧实例拒绝写入')
    }
    const expectedMainBytes =
      allowIncompleteTail && this.incompleteTail
        ? this.mainBytes + this.incompleteTail.bytes
        : this.mainBytes
    if (mainStat.size !== expectedMainBytes) {
      throw new AppendLogError(
        'OWNERSHIP_LOST',
        `日志文件大小与当前实例位置不一致（实例 ${expectedMainBytes}，磁盘 ${mainStat.size}），拒绝覆盖其他写入`,
      )
    }
    const expectedIndexBytes = INDEX_HEADER_BYTES + this.count * INDEX_ENTRY_BYTES
    if (idxStat.size !== expectedIndexBytes) {
      throw new AppendLogError(
        'OWNERSHIP_LOST',
        `索引文件与记录数不一致（期望 ${expectedIndexBytes}，磁盘 ${idxStat.size}）`,
      )
    }
  }

  private ensureIndexHeader(): void {
    const stat = fstatSync(this.idxFd)
    if (stat.size < INDEX_HEADER_BYTES) {
      const header = encodeIndexHeader()
      writeSync(this.idxFd, header, 0, header.length, 0)
      if (this.syncMode === 'each') fsyncSync(this.idxFd)
    }
  }

  private writeIndexEntry(entry: IndexEntry): void {
    const buf = encodeIndexEntry(entry)
    const position = INDEX_HEADER_BYTES + entry.index * INDEX_ENTRY_BYTES
    let written = 0
    while (written < buf.length) {
      const n = writeSync(this.idxFd, buf, written, buf.length - written, position + written)
      if (!Number.isFinite(n) || n <= 0) {
        throw new AppendLogError('CORRUPT', '短写：索引写入未写入任何字节')
      }
      written += n
    }
  }

  private readIndexEntry(index: number): IndexEntry {
    let entry: IndexEntry
    if (this.indexEntries) {
      const found = this.indexEntries[index]
      if (!found) throw new AppendLogError('CORRUPT', `索引条目缺失：#${index}`)
      entry = found
    } else {
      const buf = Buffer.alloc(INDEX_ENTRY_BYTES)
      const position = INDEX_HEADER_BYTES + index * INDEX_ENTRY_BYTES
      let got = 0
      while (got < buf.length) {
        const n = readSync(this.idxFd, buf, got, buf.length - got, position + got)
        if (n <= 0) throw new AppendLogError('CORRUPT', `索引条目缺失：#${index}`)
        got += n
      }
      entry = decodeIndexEntry(buf)
    }
    if (entry.index !== index) {
      throw new AppendLogError('CORRUPT', `索引条目序号不匹配：#${index}`)
    }
    if (
      entry.offset < this.headerBytes ||
      entry.offset + FRAME_LENGTH_BYTES + entry.length > this.mainBytes
    ) {
      throw new AppendLogError('CORRUPT', `索引条目指向范围无效：#${index}`)
    }
    return entry
  }

  private decryptAt(index: number): unknown {
    const entry = this.readIndexEntry(index)
    const fd = this.mainFd
    const lengthPrefix = readExact(fd, FRAME_LENGTH_BYTES, entry.offset)
    if (!lengthPrefix) {
      throw new AppendLogError('INTEGRITY_FAILED', `记录长度前缀缺失：#${index}`)
    }
    const length = lengthPrefix.readUInt32BE(0)
    if (length !== entry.length) {
      throw new AppendLogError('INTEGRITY_FAILED', `记录长度与索引不一致：#${index}`)
    }
    const payload = readExact(fd, length, entry.offset + FRAME_LENGTH_BYTES)
    if (!payload) {
      throw new AppendLogError('INTEGRITY_FAILED', `记录内容不完整：#${index}`)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(payload.toString('utf8'))
    } catch {
      throw new AppendLogError('INTEGRITY_FAILED', `记录信封不是有效 JSON：#${index}`)
    }
    let envelope
    try {
      envelope = validateEnvelopeShape(parsed)
    } catch (error) {
      throw new AppendLogError(
        'INTEGRITY_FAILED',
        `记录信封格式无效：#${index} ${error instanceof Error ? error.message : ''}`,
      )
    }
    let plain: Buffer
    try {
      plain = decryptRecord(envelope, (kid) => this.resolveKey(kid), this.context(index))
    } catch (error) {
      if (error instanceof KeyError) throw error
      throw new AppendLogError(
        'INTEGRITY_FAILED',
        `记录完整性校验失败（索引 #${index}，内容被修改或密钥/上下文不匹配）`,
      )
    }
    let record: unknown
    try {
      record = JSON.parse(plain.toString('utf8'))
    } catch {
      throw new AppendLogError('INTEGRITY_FAILED', `记录明文不是有效 JSON：#${index}`)
    }
    if (
      record &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      'sessionId' in record
    ) {
      const recordSession = (record as { sessionId?: unknown }).sessionId
      if (typeof recordSession === 'string' && recordSession !== this.sessionId) {
        throw new AppendLogError(
          'RECORD_SESSION_MISMATCH',
          `记录所属会话与日志会话不一致：#${index}`,
        )
      }
    }
    return record
  }

  append(record: Record<string, unknown>): AppendResult {
    return withStorageWriteCoordination(this.filePath, () => this.appendFrame(record))
  }

  private appendFrame(record: Record<string, unknown>): AppendResult {
    this.ensureOpen()
    this.ensureWritable('追加')
    if (this.incompleteTail) {
      throw new AppendLogError(
        'INCOMPLETE_TAIL',
        `日志尾部存在不完整记录（偏移 ${this.incompleteTail.offset}），请先调用 repairIncompleteTail()`,
      )
    }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new AppendLogError('CORRUPT', '追加记录必须是对象')
    }
    if (typeof record.sessionId === 'string' && record.sessionId !== this.sessionId) {
      throw new AppendLogError('RECORD_SESSION_MISMATCH', '记录 sessionId 与日志会话不一致')
    }
    if (this.count > 0 && !this.ownerVerified) {
      // 先确认既有记录确实属于当前安装实例/密钥，避免错误密钥向旧日志追加。
      this.decryptAt(0)
      this.ownerVerified = true
    }
    const key = this.keyForAppend()
    const index = this.count
    const context = this.context(index)
    const envelope = encryptRecord(key, JSON.stringify(record), context)
    const payload = Buffer.from(JSON.stringify(envelope), 'utf8')
    if (payload.length === 0 || payload.length > this.maxFrameBytes) {
      throw new AppendLogError('CORRUPT', '记录体积超出原型限制')
    }
    const frame = Buffer.alloc(FRAME_LENGTH_BYTES + payload.length)
    frame.writeUInt32BE(payload.length, 0)
    payload.copy(frame, FRAME_LENGTH_BYTES)
    const offset = this.mainBytes
    // 加密后、真正写入前再确认一次所有权与文件位置，缩小检查与写入之间的窗口。
    this.assertWriteOwnership()
    const beforeIndexBytes = INDEX_HEADER_BYTES + this.count * INDEX_ENTRY_BYTES
    try {
      let written = 0
      while (written < frame.length) {
        const n = writeSync(this.mainFd, frame, written, frame.length - written, offset + written)
        if (!Number.isFinite(n) || n <= 0) {
          throw new AppendLogError('CORRUPT', '短写：日志追加未写入任何字节')
        }
        written += n
      }
      if (this.syncMode === 'each') fsyncSync(this.mainFd)
      this.writeIndexEntry({ offset, length: payload.length, index })
      if (this.syncMode === 'each') fsyncSync(this.idxFd)
    } catch (error) {
      // 写入/fsync/索引任一步失败都不能把未确认记录留在可扫描位置：尽力回滚
      // 本次帧与索引项；回滚也失败时保留原失败并明确抛错（由恢复流程处理）。
      try {
        ftruncateSync(this.mainFd, offset)
        ftruncateSync(this.idxFd, beforeIndexBytes)
        if (this.syncMode === 'each') {
          fsyncSync(this.mainFd)
          fsyncSync(this.idxFd)
        }
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
      throw error
    }
    this.mainBytes += frame.length
    this.count += 1
    notifyWriteCommitted(this.filePathForIdentity, this.writeContext)
    notifyWriteCommitted(this.indexPathForIdentity, this.writeContext)
    try {
      this.assertWriteOwnership()
    } catch (error) {
      // 写入过程中所有权丢失：不要把未经确认的记录当作成功；若磁盘仍停在
      // 本次写入后的状态则安全回滚本次帧与索引项，否则保留数据并明确失败。
      try {
        const mStat = statSync(this.filePathForIdentity)
        const iStat = statSync(this.indexPathForIdentity)
        if (
          mStat.size === offset + frame.length &&
          iStat.size === beforeIndexBytes + INDEX_ENTRY_BYTES
        ) {
          ftruncateSync(this.mainFd, offset)
          fsyncSync(this.mainFd)
          ftruncateSync(this.idxFd, beforeIndexBytes)
          fsyncSync(this.idxFd)
          this.mainBytes = offset
          this.count = index
        }
      } catch {
        /* 回滚条件不满足时保留磁盘现状并如实失败 */
      }
      throw error
    }
    this.hooks?.onCheckpoint?.('appended', this.count)
    return { index, offset, bytes: frame.length }
  }

  readRecord(index: number): unknown {
    this.ensureOpen()
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      throw new AppendLogError('CORRUPT', `记录序号超出范围：#${String(index)}`)
    }
    return this.decryptAt(index)
  }

  readLatest(count: number): Array<{ index: number; record: unknown }> {
    this.ensureOpen()
    const n = Math.max(0, Math.min(this.count, Math.floor(count)))
    const start = this.count - n
    const result: Array<{ index: number; record: unknown }> = []
    for (let i = start; i < this.count; i += 1) {
      result.push({ index: i, record: this.decryptAt(i) })
    }
    return result
  }

  readRange(start: number, limit: number): Array<{ index: number; record: unknown }> {
    this.ensureOpen()
    const from = Math.max(0, Math.floor(start))
    const to = Math.min(this.count, from + Math.max(0, Math.floor(limit)))
    const result: Array<{ index: number; record: unknown }> = []
    for (let i = from; i < to; i += 1) {
      result.push({ index: i, record: this.decryptAt(i) })
    }
    return result
  }

  /** 流式逐条解密（不把解密历史整体缓存到内存）。 */
  *iterateAll(): Generator<{ index: number; record: unknown }> {
    this.ensureOpen()
    for (let i = 0; i < this.count; i += 1) {
      yield { index: i, record: this.decryptAt(i) }
    }
  }

  repairIncompleteTail(): { truncatedBytes: number; removedOffset: number | null } {
    this.ensureOpen()
    this.ensureWritable('修复尾部')
    this.assertWriteOwnership(true)
    if (!this.incompleteTail) return { truncatedBytes: 0, removedOffset: null }
    if (this.incompleteTail.bytes <= 0) {
      this.incompleteTail = undefined
      return { truncatedBytes: 0, removedOffset: null }
    }
    const removedOffset = this.incompleteTail.offset
    const truncatedBytes = this.incompleteTail.bytes
    ftruncateSync(this.mainFd, removedOffset)
    fsyncSync(this.mainFd)
    this.incompleteTail = undefined
    this.mainBytes = removedOffset
    return { truncatedBytes, removedOffset }
  }

  rebuildIndex(): { count: number } {
    this.ensureOpen()
    this.ensureWritable('重建索引')
    this.assertWriteOwnership(true)
    const fd = openSync(this.filePath, 'r')
    try {
      const stat = fstatSync(fd)
      const scan = scanFramesFrom(fd, stat.size, this.headerBytes, this.maxFrameBytes)
      if (scan.corruptAt !== null) {
        throw new AppendLogError('CORRUPT', `日志帧结构损坏：偏移 ${scan.corruptAt}`)
      }
      const entries = scan.entries
      const bytes = Buffer.concat([
        encodeIndexHeader(),
        ...entries.map((entry) => encodeIndexEntry(entry)),
      ])
      writeFileAtomicDurable(this.indexPath, bytes, {
        mode: 0o600,
        writeContext: this.writeContext,
      })
      // 重新打开索引 fd（旧 fd 可能指向被替换的旧 inode）。
      closeSync(this.idxFd)
      this.idxFd = openSync(this.indexPath, 'r+')
      const newStat = fstatSync(this.idxFd)
      this.idxIdentity = fileKey(newStat)
      this.count = entries.length
      this.mainBytes =
        entries.length > 0
          ? entries[entries.length - 1]!.offset +
            FRAME_LENGTH_BYTES +
            entries[entries.length - 1]!.length
          : this.headerBytes
      this.incompleteTail = scan.incompleteTail
      return { count: entries.length }
    } finally {
      closeSync(fd)
    }
  }

  flush(): void {
    this.ensureOpen()
    if (this.readOnly) return
    this.assertWriteOwnership()
    fsyncSync(this.mainFd)
    fsyncSync(this.idxFd)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.invalidateKeyCache()
    const failures: string[] = []
    try {
      if (!this.readOnly && this.syncMode === 'close') {
        try {
          fsyncSync(this.mainFd)
        } catch (error) {
          failures.push(`main fsync 失败：${error instanceof Error ? error.message : String(error)}`)
        }
        try {
          fsyncSync(this.idxFd)
        } catch (error) {
          failures.push(`index fsync 失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      try {
        closeSync(this.mainFd)
      } catch (error) {
        failures.push(`main fd 关闭失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (this.idxFd >= 0) {
        try {
          closeSync(this.idxFd)
        } catch (error) {
          failures.push(`index fd 关闭失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (this.lock) {
        try {
          const released = this.lock.release()
          if (!released) {
            // 锁已被替换或移除：不是本实例的锁，记录诊断但不误删新锁。
            failures.push('锁文件已不属于当前实例，未删除')
          }
        } catch (error) {
          failures.push(`锁释放失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (failures.length > 0) this.closeFailure = failures.join('；')
    }
  }
}

function readHeader(
  filePath: string,
  expectedSessionId: string,
): { headerBytes: number; sessionId: string } {
  const fd = openSync(filePath, 'r')
  try {
    const stat = fstatSync(fd)
    if (stat.size < 2) throw new AppendLogError('CORRUPT', '加密追加日志为空或不完整')
    const limit = Math.min(stat.size, HEADER_MAX_BYTES)
    const buf = Buffer.alloc(limit)
    const got = readSync(fd, buf, 0, limit, 0)
    const text = buf.subarray(0, got).toString('utf8')
    const newline = text.indexOf('\n')
    if (newline < 0) throw new AppendLogError('CORRUPT', '加密追加日志缺少文件头')
    let header: { format?: unknown; v?: unknown; sessionId?: unknown }
    try {
      header = JSON.parse(text.slice(0, newline)) as typeof header
    } catch {
      throw new AppendLogError('CORRUPT', '加密追加日志文件头格式无效')
    }
    if (header.format !== APPEND_FORMAT) {
      throw new AppendLogError('FORMAT_UNSUPPORTED', '不是受支持的加密追加日志格式')
    }
    if (header.v !== APPEND_FORMAT_VERSION) {
      throw new AppendLogError(
        'FORMAT_UNSUPPORTED',
        `不支持的加密追加日志版本：${String(header.v)}`,
      )
    }
    if (typeof header.sessionId !== 'string') {
      throw new AppendLogError('CORRUPT', '加密追加日志文件头缺少会话标识')
    }
    if (header.sessionId !== expectedSessionId) {
      throw new AppendLogError('SESSION_MISMATCH', '会话标识与日志文件不匹配')
    }
    return { headerBytes: Buffer.byteLength(text.slice(0, newline), 'utf8') + 1, sessionId: header.sessionId }
  } finally {
    closeSync(fd)
  }
}

function scanFramesFrom(
  fd: number,
  size: number,
  startOffset: number,
  maxFrameBytes: number,
): {
  entries: IndexEntry[]
  incompleteTail?: { offset: number; bytes: number }
  corruptAt: number | null
} {
  const entries: IndexEntry[] = []
  let offset = startOffset
  while (offset < size) {
    const remaining = size - offset
    if (remaining < FRAME_LENGTH_BYTES) {
      return {
        entries,
        incompleteTail: { offset, bytes: remaining },
        corruptAt: null,
      }
    }
    const lenBuf = readExact(fd, FRAME_LENGTH_BYTES, offset)
    if (!lenBuf) {
      return {
        entries,
        incompleteTail: { offset, bytes: remaining },
        corruptAt: null,
      }
    }
    const length = lenBuf.readUInt32BE(0)
    if (length === 0 || length > maxFrameBytes) {
      return { entries, corruptAt: offset }
    }
    if (size - offset - FRAME_LENGTH_BYTES < length) {
      return {
        entries,
        incompleteTail: { offset, bytes: size - offset },
        corruptAt: null,
      }
    }
    entries.push({ offset, length, index: entries.length })
    offset += FRAME_LENGTH_BYTES + length
  }
  return { entries, corruptAt: null }
}

function inspectIndex(
  indexPath: string,
  mainSize: number,
  headerBytes: number,
):
  | { status: 'valid'; count: number; lastEnd: number }
  | { status: 'invalid' } {
  if (!existsSync(indexPath)) return { status: 'invalid' }
  let fd: number | null = null
  try {
    fd = openSync(indexPath, 'r')
    const stat = fstatSync(fd)
    if (stat.size < INDEX_HEADER_BYTES) return { status: 'invalid' }
    if ((stat.size - INDEX_HEADER_BYTES) % INDEX_ENTRY_BYTES !== 0) return { status: 'invalid' }
    const header = readExact(fd, INDEX_HEADER_BYTES, 0)
    if (!header) return { status: 'invalid' }
    if (!header.subarray(0, 8).equals(INDEX_MAGIC)) return { status: 'invalid' }
    if (header.readUInt32BE(8) !== 1) return { status: 'invalid' }
    const count = (stat.size - INDEX_HEADER_BYTES) / INDEX_ENTRY_BYTES
    if (count === 0) {
      if (mainSize < headerBytes) return { status: 'invalid' }
      return { status: 'valid', count: 0, lastEnd: headerBytes }
    }
    const lastBuf = readExact(fd, INDEX_ENTRY_BYTES, INDEX_HEADER_BYTES + (count - 1) * INDEX_ENTRY_BYTES)
    if (!lastBuf) return { status: 'invalid' }
    const last = decodeIndexEntry(lastBuf)
    if (last.index !== count - 1) return { status: 'invalid' }
    if (last.offset < headerBytes || last.length === 0) return { status: 'invalid' }
    const lastEnd = last.offset + FRAME_LENGTH_BYTES + last.length
    if (lastEnd > mainSize) return { status: 'invalid' }
    return { status: 'valid', count, lastEnd }
  } catch {
    return { status: 'invalid' }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}


export interface AppendBackupMeta {
  formatVersion: 1
  sessionId: string
  recordCount: number
  exportedAt: number
  sourceInstanceId: string
}

/** 把加密追加日志导出为可迁移加密备份（备份内容按口令保护，不含明文文件）。 */
export function exportEncryptedAppendBackup(options: {
  log: EncryptedAppendLog
  outputFile: string
  passphrase: string
  now?: () => number
}): { bytes: number; recordCount: number } {
  const records: string[] = []
  for (const item of options.log.iterateAll()) {
    records.push(JSON.stringify(item.record))
  }
  const meta: AppendBackupMeta = {
    formatVersion: 1,
    sessionId: options.log.info.sessionId,
    recordCount: records.length,
    exportedAt: (options.now ?? Date.now)(),
    sourceInstanceId: '',
  }
  const files: LegacyFileMap = {
    'meta.json': Buffer.from(JSON.stringify(meta), 'utf8'),
    'records.jsonl': Buffer.from(records.length > 0 ? `${records.join('\n')}\n` : '', 'utf8'),
  }
  const archive = createEncryptedArchive({
    files,
    outputFile: options.outputFile,
    passphrase: options.passphrase,
    sourceInstanceId: 'append-log',
  })
  return { bytes: archive.bytes, recordCount: records.length }
}

/** 从加密备份恢复到目标加密追加日志（重新由目标实例密钥保护，无明文落盘）。 */
export function restoreEncryptedAppendBackup(options: {
  backupFile: string
  passphrase: string
  targetFilePath: string
  sessionId: string
  provider: FileKeyProvider
  purpose?: string
  now?: () => number
  hooks?: AppendLogCheckpointHooks
  writeContext?: TransactionWriteContext | null
}): { recordCount: number; sessionId: string } {
  const { files } = readEncryptedArchive(options.backupFile, options.passphrase)
  const metaBuf = files['meta.json']
  const recordsBuf = files['records.jsonl']
  if (!metaBuf || !recordsBuf) {
    throw new AppendLogError('CORRUPT', '追加日志备份缺少必要条目')
  }
  let meta: AppendBackupMeta
  try {
    meta = JSON.parse(metaBuf.toString('utf8')) as AppendBackupMeta
  } catch {
    throw new AppendLogError('CORRUPT', '追加日志备份元数据损坏')
  }
  if (
    meta.formatVersion !== 1 ||
    typeof meta.recordCount !== 'number' ||
    !Number.isInteger(meta.recordCount) ||
    meta.recordCount < 0 ||
    meta.sessionId !== options.sessionId
  ) {
    throw new AppendLogError('CORRUPT', '追加日志备份元数据与目标会话不一致')
  }
  const lines = recordsBuf
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
  if (lines.length !== meta.recordCount) {
    throw new AppendLogError('CORRUPT', '追加日志备份记录数量与元数据不一致')
  }
  const records = lines.map((line) => {
    try {
      return JSON.parse(line) as Record<string, unknown>
    } catch {
      throw new AppendLogError('CORRUPT', '追加日志备份记录 JSON 损坏')
    }
  })
  const target = resolve(options.targetFilePath)
  if (existsSync(target) || existsSync(`${target}.idx`)) {
    throw new AppendLogError('RESTORE_CONFLICT', '目标追加日志已存在，拒绝覆盖')
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const temp = `${target}.restore-tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  let log: EncryptedAppendLog | null = null
  try {
    log = EncryptedAppendLog.open({
      filePath: temp,
      sessionId: options.sessionId,
      provider: options.provider,
      ...(options.purpose ? { purpose: options.purpose } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.hooks ? { hooks: options.hooks } : {}),
      ...(options.writeContext ? { writeContext: options.writeContext } : {}),
    })
    for (let i = 0; i < records.length; i += 1) {
      log.append(records[i]!)
      options.hooks?.onCheckpoint?.('restore-appended', i + 1)
    }
    log.close()
    log = null
    renameSync(temp, target)
    renameSync(`${temp}.idx`, `${target}.idx`)
    notifyWriteCommitted(target, options.writeContext)
    notifyWriteCommitted(`${target}.idx`, options.writeContext)
    const verify = EncryptedAppendLog.open({
      filePath: target,
      sessionId: options.sessionId,
      provider: options.provider,
      ...(options.purpose ? { purpose: options.purpose } : {}),
      create: false,
    })
    try {
      if (verify.info.recordCount !== records.length) {
        throw new AppendLogError('CORRUPT', '恢复后记录数量校验失败')
      }
    } finally {
      verify.close()
    }
    return { recordCount: records.length, sessionId: options.sessionId }
  } catch (error) {
    if (log) {
      try {
        log.close()
      } catch {
        /* ignore */
      }
    }
    for (const path of [temp, `${temp}.idx`, `${temp}.lock`]) {
      try {
        if (existsSync(path)) unlinkSync(path)
      } catch {
        /* ignore */
      }
    }
    if (error instanceof AppendLogError) throw error
    throw new AppendLogError('CORRUPT', '从备份恢复追加日志失败')
  }
}

/** 从加密追加日志重建搜索文档（仅解密必要字段，不缓存全量历史到内存）。 */
export function buildSearchDocumentsFromAppendLog(
  log: EncryptedAppendLog,
): Array<{
  sessionId: string
  recordIndex: number
  id: string
  type: string
  text: string
  toolCallId?: string
}> {
  const docs: Array<{
    sessionId: string
    recordIndex: number
    id: string
    type: string
    text: string
    toolCallId?: string
  }> = []
  for (const { index, record } of log.iterateAll()) {
    const rec = record as Record<string, unknown>
    const text =
      typeof rec.text === 'string'
        ? rec.text
        : typeof rec.output === 'string'
          ? rec.output
          : typeof rec.content === 'string'
            ? rec.content
            : ''
    docs.push({
      sessionId: log.info.sessionId,
      recordIndex: index,
      id: typeof rec.id === 'string' ? rec.id : `${log.info.sessionId}-${index}`,
      type: typeof rec.type === 'string' ? rec.type : 'unknown',
      text,
      ...(typeof rec.toolCallId === 'string' ? { toolCallId: rec.toolCallId } : {}),
    })
  }
  return docs
}
