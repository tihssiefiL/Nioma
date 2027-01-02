import { createHash, randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import {
  decryptRecord,
  encryptRecord,
  EnvelopeError,
  validateEnvelopeShape,
  type EnvelopeContext,
} from './prototype/envelope.ts'
import { KeyError, type DataKey, type FileKeyProvider } from './prototype/key-provider.ts'
import { writeFileAtomicDurable, fsyncDirectory } from './prototype/durable-fs.ts'
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer.ts'
import { withStorageWriteCoordination } from './prototype/write-coordinator.ts'
import { bumpStorageGeneration, readStorageState } from './prototype/storage-state.ts'

/**
 * 统一受保护文件存储（第二十二轮）。
 *
 * 复用既有 AES-256-GCM 信封、FileKeyProvider、存储初始化权威状态与 durable 原子写，
 * 为业务服务提供同一种原子文档 / 分块二进制 / 流式读取 / 删除 / 完整性校验抽象：
 * - plaintext：保持既有明文文件语义（正式默认行为不变）；
 * - encrypted：只写密文；文档整份信封，二进制按 256KB 分块逐块信封（AAD 绑定
 *   相对路径与块序号），临时文件同样只有密文；
 * - blocked：启动门禁拒绝任何读写（fail-closed）。
 *
 * 加密模式下key/state 不可用或已有密文损坏时一律显式抛错，绝不当作空数据，
 * 且写入前先校验旧密文可读，避免覆盖损坏/不可解数据。
 */

export type ProtectedStorageMode = 'plaintext' | 'encrypted' | 'blocked'

export const PROTECTED_STORAGE_PURPOSE = 'protected-files'

export class ProtectedStorageError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'ProtectedStorageError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

export function isProtectedStorageError(error: unknown): error is ProtectedStorageError {
  return error instanceof ProtectedStorageError
}

function mapError(error: unknown): ProtectedStorageError {
  if (error instanceof ProtectedStorageError) return error
  if (error instanceof KeyError) {
    const retryable = error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED'
    return new ProtectedStorageError(error.code, error.message, {
      retryable,
      recoveryRequired: !retryable,
    })
  }
  if (error instanceof EnvelopeError) {
    return new ProtectedStorageError('STORE_CORRUPT', `加密数据完整性校验失败（${error.code}）`, {
      recoveryRequired: true,
    })
  }
  if (error instanceof SyntaxError) {
    return new ProtectedStorageError('STORE_CORRUPT', '加密数据格式无效', { recoveryRequired: true })
  }
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
    return new ProtectedStorageError(`STORE_IO_${code}`, `存储操作失败（${code}）`, { retryable: true })
  }
  return new ProtectedStorageError(
    'STORE_UNAVAILABLE',
    `存储操作失败：${error instanceof Error ? error.message : String(error)}`,
    { retryable: true },
  )
}

function assertSafeRelative(value: unknown, label = '路径'): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtectedStorageError('STORE_PATH_INVALID', `${label}必须是非空字符串`)
  }
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new ProtectedStorageError('STORE_PATH_INVALID', `${label}不是合法相对路径`)
  }
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new ProtectedStorageError('STORE_PATH_INVALID', `${label}包含非法路径片段`)
    }
  }
  return segments.join('/')
}

function resolveInside(root: string, rel: string): string {
  const target = resolve(root, rel)
  const back = relative(root, target)
  if (!back || back.startsWith('..') || back.startsWith(`..${sep}`) || back.startsWith('/')) {
    throw new ProtectedStorageError('STORE_PATH_INVALID', '目标路径超出受保护存储目录')
  }
  return target
}

function writeAll(fd: number, buffer: Buffer, position?: number): void {
  let offset = 0
  while (offset < buffer.length) {
    const written =
      position === undefined
        ? writeSync(fd, buffer, offset, buffer.length - offset)
        : writeSync(fd, buffer, offset, buffer.length - offset, position + offset)
    if (!Number.isFinite(written) || written <= 0) {
      const error = new Error('短写：writeSync 未写入任何字节') as NodeJS.ErrnoException
      error.code = 'EIO'
      throw error
    }
    offset += written
  }
}

function readExact(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, position + offset)
    if (read <= 0) break
    offset += read
  }
  return offset === length ? buffer : buffer.subarray(0, offset)
}

export interface ProtectedFileStorage {
  readonly mode: ProtectedStorageMode
  readonly rootDir: string
  readonly purpose: string
  exists(rel: string): boolean
  stat(rel: string): { size: number } | null
  read(rel: string): Buffer
  readOrNull(rel: string): Buffer | null
  readText(rel: string): string
  readTextOrNull(rel: string): string | null
  readJson<T>(rel: string): T
  readJsonOrNull<T>(rel: string): T | null
  write(rel: string, data: Buffer): void
  writeText(rel: string, text: string): void
  writeJson(rel: string, value: unknown): void
  appendText(rel: string, text: string): void
  /** 刷出批量缓冲的文本追加（仅加密存储启用批量缓冲时需要；默认实现无缓冲）。 */
  flushTextAppends?(): void
  delete(rel: string): void
  list(prefix?: string): string[]
  verify(rel: string): boolean

  /** 分块二进制（附件/库资产/Remote 临时分块）。 */
  writeBlob(rel: string, source: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>): void
  /** 创建仅用于顺序追加分块的密文文件（Remote 临时上传）。 */
  createAppendBlob(rel: string): void
  writeBlobFromAsync(
    rel: string,
    source: AsyncIterable<Buffer>,
    options?: { append?: boolean },
  ): Promise<void>
  appendBlobChunk(rel: string, index: number, data: Buffer): void
  readBlob(rel: string): Buffer
  readBlobOrNull(rel: string): Buffer | null
  readBlobStream(rel: string): Readable
  /** 同步分块迭代读取（大文件分块验证/流式备份，不整块载入内存）。 */
  iterateBlobChunks(rel: string): Iterable<Buffer>
  /** 同步分块流式写入器：逐块加密写入临时文件，finish 时原子替换目标。 */
  createBlobSink(rel: string): ProtectedBlobSink
  readBlobRange(rel: string, offset: number, length: number): Buffer
  blobSize(rel: string): number
  verifyBlob(rel: string): boolean
  deleteBlob(rel: string): void
  listBlobPaths(prefix?: string): string[]
}

export interface ProtectedBlobSink {
  write(chunk: Buffer): void
  finish(): void
  abort(): void
}

const BLOB_FORMAT = 'nioma-encrypted-blob'
const BLOB_VERSION = 1
// 分块密文大小：从 256KB 调整为 2MB，使 512MB 单文件仅需 ~256 个偏移
// 即可完整放入固定 8KB 文件头（旧文件头自带 chunkSize/offsets，读取兼容）。
export const BLOB_CHUNK_SIZE = 2 * 1024 * 1024
const BLOB_HEADER_BYTES = 8192

interface BlobHeader {
  format: typeof BLOB_FORMAT
  v: number
  chunkSize: number
  indexed: boolean
  size?: number
  offsets?: number[]
}

function encodeBlobHeader(header: BlobHeader): Buffer {
  const json = JSON.stringify(header)
  const total = Buffer.byteLength(json, 'utf8')
  if (total > BLOB_HEADER_BYTES - 1) {
    throw new ProtectedStorageError('STORE_FORMAT_UNSUPPORTED', '加密分块文件头过长')
  }
  const buffer = Buffer.alloc(BLOB_HEADER_BYTES, 0x20)
  buffer.write(json, 0, 'utf8')
  buffer[BLOB_HEADER_BYTES - 1] = 0x0a
  return buffer
}

function readBlobHeaderFromFd(fd: number): BlobHeader {
  const raw = readExact(fd, BLOB_HEADER_BYTES, 0)
  if (raw.length !== BLOB_HEADER_BYTES) {
    throw new ProtectedStorageError('STORE_CORRUPT', '加密分块文件头缺失', { recoveryRequired: true })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8').trim())
  } catch {
    throw new ProtectedStorageError('STORE_CORRUPT', '加密分块文件头格式无效', { recoveryRequired: true })
  }
  const header = parsed as Partial<BlobHeader>
  if (
    header.format !== BLOB_FORMAT ||
    header.v !== BLOB_VERSION ||
    typeof header.chunkSize !== 'number' ||
    !Number.isInteger(header.chunkSize) ||
    header.chunkSize <= 0 ||
    typeof header.indexed !== 'boolean'
  ) {
    throw new ProtectedStorageError('STORE_FORMAT_UNSUPPORTED', '不支持的加密分块文件格式')
  }
  if (header.indexed) {
    if (
      !Array.isArray(header.offsets) ||
      !header.offsets.every((n) => typeof n === 'number' && Number.isInteger(n) && n > 0) ||
      typeof header.size !== 'number' ||
      !Number.isInteger(header.size) ||
      header.size < 0
    ) {
      throw new ProtectedStorageError('STORE_CORRUPT', '加密分块索引无效', { recoveryRequired: true })
    }
  }
  return header as BlobHeader
}

interface LineReader {
  next(): Buffer | null
  close(): void
}

function openLineReader(path: string, startOffset: number, endOffset?: number): LineReader {
  const fd = openSync(path, 'r')
  const size = statSync(path).size
  const limit = endOffset ?? size
  let position = startOffset
  let carry: Buffer = Buffer.alloc(0)
  const readChunk = 64 * 1024
  return {
    next(): Buffer | null {
      for (;;) {
        const nl = carry.indexOf(0x0a)
        if (nl >= 0) {
          const line = carry.subarray(0, nl)
          carry = carry.subarray(nl + 1)
          return line
        }
        if (position >= limit) {
          if (carry.length === 0) return null
          const line = carry
          carry = Buffer.alloc(0)
          return line
        }
        const want = Math.min(readChunk, limit - position)
        const buf = readExact(fd, want, position)
        if (buf.length === 0) {
          if (carry.length === 0) return null
          const line = carry
          carry = Buffer.alloc(0)
          return line
        }
        position += buf.length
        carry = carry.length === 0 ? buf : Buffer.concat([carry, buf])
      }
    },
    close(): void {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    },
  }
}

function toAsyncIterable(
  source: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>,
): AsyncIterable<Buffer> {
  if (Buffer.isBuffer(source)) {
    return (async function* () {
      if (source.length === 0) yield Buffer.alloc(0)
      else yield source
    })()
  }
  return source as AsyncIterable<Buffer>
}

async function* chunkedSource(
  source: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>,
  chunkSize: number,
): AsyncGenerator<Buffer> {
  let pending: Buffer[] = []
  let pendingBytes = 0
  const take = (): Buffer | null => {
    if (pendingBytes < chunkSize) return null
    const all = Buffer.concat(pending)
    pending = [all.subarray(chunkSize)]
    pendingBytes = all.length - chunkSize
    return all.subarray(0, chunkSize)
  }
  const push = (input: Buffer): Buffer[] => {
    const out: Buffer[] = []
    if (input.length === 0) return out
    pending.push(input)
    pendingBytes += input.length
    while (pendingBytes >= chunkSize) {
      const chunk = take()
      if (chunk) out.push(chunk)
    }
    return out
  }
  for await (const part of toAsyncIterable(source)) {
    const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
    for (const chunk of push(buf)) yield chunk
  }
  if (pendingBytes > 0) {
    yield pending.length === 1 ? pending[0]! : Buffer.concat(pending)
  }
}

interface EncryptedOptions {
  rootDir: string
  provider: FileKeyProvider
  dir: string
  purpose?: string
  now?: () => number
  /** 仅迁移事务传入的实例级写入归属上下文。 */
  writeContext?: TransactionWriteContext | null
}

class EncryptedFileStorage implements ProtectedFileStorage {
  readonly mode = 'encrypted' as const
  readonly rootDir: string
  readonly dir: string
  readonly purpose: string
  private readonly provider: FileKeyProvider
  private readonly now: () => number
  private readonly store: EncryptedStore
  private readonly writeContext: TransactionWriteContext | null
  /** O6 保守缓冲：仅当显式配置正数时才批量合并 appendText；默认 0 保持每次立即落盘。 */
  private readonly appendBatchMs: number
  private readonly pendingAppends = new Map<string, string>()
  private appendFlushTimer: ReturnType<typeof setTimeout> | null = null
  private static readonly APPEND_BATCH_BYTES = 64 * 1024

  constructor(options: EncryptedOptions) {
    this.rootDir = resolve(options.rootDir)
    this.dir = resolve(options.dir)
    this.purpose = options.purpose ?? PROTECTED_STORAGE_PURPOSE
    this.provider = options.provider
    this.now = options.now ?? Date.now
    this.writeContext = options.writeContext ?? null
    const rawBatch = process.env.NIOMA_PROTECTED_TEXT_BATCH_MS
    const parsedBatch = rawBatch === undefined || rawBatch.trim() === '' ? 0 : Number(rawBatch)
    this.appendBatchMs = Number.isFinite(parsedBatch) && parsedBatch > 0 ? Math.floor(parsedBatch) : 0
    this.store = new EncryptedStore({
      dir: this.dir,
      provider: this.provider,
      purpose: this.purpose,
      writeContext: this.writeContext,
    })
  }

  private path(rel: string): string {
    const safe = assertSafeRelative(rel)
    return resolveInside(this.dir, safe)
  }

  private assertStateWritable(): void {
    const state = readStorageState(this.rootDir)
    if (state.kind === 'absent') {
      throw new ProtectedStorageError('STORAGE_STATE_MISSING', '存储初始化状态缺失，拒绝读写加密数据', {
        recoveryRequired: true,
      })
    }
    if (state.kind === 'unsupported') {
      throw new ProtectedStorageError('STORE_FORMAT_UNSUPPORTED', state.message, { recoveryRequired: true })
    }
    if (state.kind === 'corrupt') {
      throw new ProtectedStorageError('STORAGE_STATE_CORRUPT', state.message, { recoveryRequired: true })
    }
    if (state.state.installationId !== this.provider.instanceId) {
      throw new ProtectedStorageError('STORAGE_INSTANCE_MISMATCH', '存储初始化状态与当前安装实例不匹配', {
        recoveryRequired: true,
      })
    }
  }

  private assertStateReadable(): void {
    const state = readStorageState(this.rootDir)
    if (state.kind === 'absent') {
      throw new ProtectedStorageError('STORAGE_STATE_MISSING', '存储初始化状态缺失，拒绝读取加密数据', {
        recoveryRequired: true,
      })
    }
    if (state.kind === 'unsupported') {
      throw new ProtectedStorageError('STORE_FORMAT_UNSUPPORTED', state.message, { recoveryRequired: true })
    }
    if (state.kind === 'corrupt') {
      throw new ProtectedStorageError('STORAGE_STATE_CORRUPT', state.message, { recoveryRequired: true })
    }
    if (state.state.installationId !== this.provider.instanceId) {
      throw new ProtectedStorageError('STORAGE_INSTANCE_MISMATCH', '存储初始化状态与当前安装实例不匹配', {
        recoveryRequired: true,
      })
    }
  }

  private key(): DataKey {
    try {
      return this.provider.getOrCreateKey(this.purpose, { create: true })
    } catch (error) {
      throw mapError(error)
    }
  }

  private verifyExistingDocument(rel: string): void {
    const target = this.path(rel)
    if (!existsSync(target)) return
    try {
      this.store.readFileOrNull(rel)
    } catch (error) {
      const mapped = mapError(error)
      throw new ProtectedStorageError(
        mapped.code,
        `已有加密数据无法解密，拒绝覆盖：${mapped.message}`,
        { retryable: mapped.retryable, recoveryRequired: true },
      )
    }
  }

  private bump(): void {
    try {
      bumpStorageGeneration(this.rootDir, this.now, this.writeContext)
    } catch {
      /* generation 仅诊断用 */
    }
  }

  exists(rel: string): boolean {
    this.assertStateReadable()
    this.flushAppendFor(rel)
    return existsSync(this.path(rel))
  }

  stat(rel: string): { size: number } | null {
    this.assertStateReadable()
    this.flushAppendFor(rel)
    const target = this.path(rel)
    if (!existsSync(target)) return null
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
      const envelope = validateEnvelopeShape(parsed)
      const key = this.resolveKey(envelope.kid)
      const ctx: EnvelopeContext = {
        purpose: this.purpose,
        instanceId: this.provider.instanceId,
        recordId: `file:${rel}`,
      }
      const plain = decryptRecord(envelope, () => key, ctx)
      return { size: plain.length }
    } catch (error) {
      throw mapError(error)
    }
  }

  read(rel: string): Buffer {
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    if (!existsSync(target)) {
      throw new ProtectedStorageError('STORE_NOT_FOUND', `加密文件不存在：${safe}`)
    }
    try {
      const data = this.store.readFileOrNull(safe)
      if (data === null) throw new ProtectedStorageError('STORE_NOT_FOUND', `加密文件不存在：${safe}`)
      return data
    } catch (error) {
      throw mapError(error)
    }
  }

  readOrNull(rel: string): Buffer | null {
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    this.flushAppendFor(safe)
    if (!existsSync(this.path(safe))) return null
    return this.read(safe)
  }

  readText(rel: string): string {
    return this.read(rel).toString('utf8')
  }

  readTextOrNull(rel: string): string | null {
    const data = this.readOrNull(rel)
    return data === null ? null : data.toString('utf8')
  }

  readJson<T>(rel: string): T {
    const text = this.readText(rel)
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ProtectedStorageError('STORE_CORRUPT', '加密文档 JSON 格式无效', { recoveryRequired: true })
    }
  }

  readJsonOrNull<T>(rel: string): T | null {
    const text = this.readTextOrNull(rel)
    if (text === null) return null
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ProtectedStorageError('STORE_CORRUPT', '加密文档 JSON 格式无效', { recoveryRequired: true })
    }
  }

  write(rel: string, data: Buffer): void {
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    this.flushAppendFor(safe)
    this.verifyExistingDocument(safe)
    const key = this.key()
    try {
      const envelope = encryptRecord(key, data, {
        purpose: this.purpose,
        instanceId: this.provider.instanceId,
        recordId: `file:${safe}`,
      })
      const target = this.path(safe)
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileAtomicDurable(target, `${JSON.stringify(envelope)}\n`, {
        mode: 0o600,
        writeContext: this.writeContext,
      })
      this.bump()
    } catch (error) {
      throw mapError(error)
    }
  }

  writeText(rel: string, text: string): void {
    this.write(rel, Buffer.from(text, 'utf8'))
  }

  writeJson(rel: string, value: unknown): void {
    this.writeText(rel, JSON.stringify(value))
  }

  appendText(rel: string, text: string): void {
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    if (this.appendBatchMs <= 0) {
      this.appendTextNow(safe, text)
      return
    }
    const combined = (this.pendingAppends.get(safe) ?? '') + text
    if (Buffer.byteLength(combined, 'utf8') >= EncryptedFileStorage.APPEND_BATCH_BYTES) {
      this.pendingAppends.delete(safe)
      this.appendTextNow(safe, combined)
      this.scheduleAppendFlush()
      return
    }
    this.pendingAppends.set(safe, combined)
    this.scheduleAppendFlush()
  }

  /** 立即执行一次整份追加（仍写完整密文信封，不改变加密格式/强度）。 */
  private appendTextNow(safe: string, text: string): void {
    const existing = this.readTextOrNull(safe) ?? ''
    this.writeText(safe, existing + text)
  }

  private scheduleAppendFlush(): void {
    if (this.appendFlushTimer !== null || this.pendingAppends.size === 0) return
    this.appendFlushTimer = setTimeout(() => {
      this.appendFlushTimer = null
      try {
        this.flushTextAppends()
      } catch {
        // 定时刷出失败不能抛出未捕获异常；原同步路径由调用方自行 catch。
      }
    }, this.appendBatchMs)
    this.appendFlushTimer.unref?.()
  }

  /** 刷出所有已缓冲的文本追加（进程退出/读取同一文件前调用）。 */
  flushTextAppends(): void {
    if (this.appendFlushTimer !== null) {
      clearTimeout(this.appendFlushTimer)
      this.appendFlushTimer = null
    }
    if (this.pendingAppends.size === 0) return
    const entries = [...this.pendingAppends]
    this.pendingAppends.clear()
    for (const [safe, text] of entries) {
      try {
        this.appendTextNow(safe, text)
      } catch (error) {
        // 失败的缓冲内容不能静默丢失：重新放回队列，等下次刷出或显式 flush。
        this.pendingAppends.set(safe, text + (this.pendingAppends.get(safe) ?? ''))
        throw error
      }
    }
  }

  private flushAppendFor(rel: string): void {
    if (this.pendingAppends.size === 0) return
    const safe = assertSafeRelative(rel)
    const buffered = this.pendingAppends.get(safe)
    if (buffered === undefined) return
    this.pendingAppends.delete(safe)
    this.appendTextNow(safe, buffered)
  }

  delete(rel: string): void {
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    this.flushAppendFor(safe)
    const target = this.path(safe)
    if (!existsSync(target)) return
    try {
      unlinkSync(target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') return
      throw mapError(error)
    }
  }

  list(prefix = ''): string[] {
    this.assertStateReadable()
    this.flushTextAppends()
    if (!existsSync(this.dir)) return []
    const result: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          const rel = relative(this.dir, full).split(sep).join('/')
          if (!prefix || rel.startsWith(prefix)) result.push(rel)
        }
      }
    }
    walk(this.dir)
    return result.sort()
  }

  verify(rel: string): boolean {
    try {
      this.read(rel)
      return true
    } catch {
      return false
    }
  }

  private resolveKey(kid: string): DataKey {
    try {
      return this.provider.getKeyById(kid)
    } catch (error) {
      throw mapError(error)
    }
  }

  private blobContext(rel: string, index: number): EnvelopeContext {
    return {
      purpose: this.purpose,
      instanceId: this.provider.instanceId,
      recordId: `blob:${rel}#${index}`,
    }
  }

  private verifyExistingBlob(rel: string): void {
    if (!existsSync(this.path(rel))) return
    try {
      for (const _chunk of this.readBlobChunks(rel)) {
        // 逐块解密验证旧密文完整可读
      }
    } catch (error) {
      const mapped = mapError(error)
      throw new ProtectedStorageError(
        mapped.code,
        `已有加密分块文件无法解密，拒绝覆盖：${mapped.message}`,
        { recoveryRequired: true },
      )
    }
  }

  writeBlob(rel: string, source: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>): void {
    // 同步接口供 Buffer/同步 Iterable 使用；异步 Iterable 由 writeBlobAsync 处理。
    if (!Buffer.isBuffer(source) && Symbol.asyncIterator in (source as object)) {
      throw new ProtectedStorageError('STORE_INVALID_INPUT', '异步数据源请使用 writeBlobFromAsync')
    }
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    this.verifyExistingBlob(safe)
    const key = this.key()
    const target = this.path(safe)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = null
    try {
      fd = openSync(tmp, 'wx', 0o600)
      writeAll(fd, Buffer.alloc(BLOB_HEADER_BYTES, 0x20))
      let position = BLOB_HEADER_BYTES
      const offsets: number[] = []
      let totalSize = 0
      let index = 0
      let pending: Buffer[] = []
      let pendingBytes = 0
      const flushChunk = (chunk: Buffer): void => {
        const envelope = encryptRecord(key, chunk, this.blobContext(safe, index))
        const line = Buffer.from(`${JSON.stringify(envelope)}\n`, 'utf8')
        offsets.push(position)
        writeAll(fd!, line, position)
        position += line.length
        totalSize += chunk.length
        index += 1
      }
      const inputs: Iterable<Buffer> = Buffer.isBuffer(source) ? [source] : (source as Iterable<Buffer>)
      for (const part of inputs) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part)
        if (buf.length === 0) continue
        pending.push(buf)
        pendingBytes += buf.length
        while (pendingBytes >= BLOB_CHUNK_SIZE) {
          const all = Buffer.concat(pending)
          const chunk = all.subarray(0, BLOB_CHUNK_SIZE)
          const rest = all.subarray(BLOB_CHUNK_SIZE)
          pending = rest.length > 0 ? [rest] : []
          pendingBytes = rest.length
          flushChunk(chunk)
        }
      }
      if (pendingBytes > 0) {
        flushChunk(pending.length === 1 ? pending[0]! : Buffer.concat(pending))
      }
      const header = encodeBlobHeader({
        format: BLOB_FORMAT,
        v: BLOB_VERSION,
        chunkSize: BLOB_CHUNK_SIZE,
        indexed: true,
        size: totalSize,
        offsets,
      })
      writeAll(fd, header, 0)
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, target)
      fsyncDirectory(dirname(target))
      notifyWriteCommitted(target, this.writeContext)
      this.bump()
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
  }

  createAppendBlob(rel: string): void {
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    if (existsSync(target)) {
      throw new ProtectedStorageError('STORE_CONFLICT', '加密分块文件已存在')
    }
    const header = encodeBlobHeader({
      format: BLOB_FORMAT,
      v: BLOB_VERSION,
      chunkSize: BLOB_CHUNK_SIZE,
      indexed: false,
    })
    try {
      writeFileAtomicDurable(target, header, {
        mode: 0o600,
        writeContext: this.writeContext,
      })
      this.bump()
    } catch (error) {
      throw mapError(error)
    }
  }

  async writeBlobFromAsync(
    rel: string,
    source: AsyncIterable<Buffer>,
    options?: { append?: boolean },
  ): Promise<void> {
    if (options?.append) {
      let index = 0
      for await (const part of source) {
        this.appendBlobChunk(rel, index, Buffer.isBuffer(part) ? part : Buffer.from(part))
        index += 1
      }
      return
    }
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    this.verifyExistingBlob(safe)
    const key = this.key()
    const target = this.path(safe)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = null
    try {
      fd = openSync(tmp, 'wx', 0o600)
      writeAll(fd, Buffer.alloc(BLOB_HEADER_BYTES, 0x20))
      let position = BLOB_HEADER_BYTES
      const offsets: number[] = []
      let totalSize = 0
      let index = 0
      for await (const chunk of chunkedSource(source, BLOB_CHUNK_SIZE)) {
        const envelope = encryptRecord(key, chunk, this.blobContext(safe, index))
        const line = Buffer.from(`${JSON.stringify(envelope)}\n`, 'utf8')
        offsets.push(position)
        writeAll(fd, line, position)
        position += line.length
        totalSize += chunk.length
        index += 1
      }
      const header = encodeBlobHeader({
        format: BLOB_FORMAT,
        v: BLOB_VERSION,
        chunkSize: BLOB_CHUNK_SIZE,
        indexed: true,
        size: totalSize,
        offsets,
      })
      writeAll(fd, header, 0)
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, target)
      fsyncDirectory(dirname(target))
      notifyWriteCommitted(target, this.writeContext)
      this.bump()
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
  }

  appendBlobChunk(rel: string, index: number, data: Buffer): void {
    this.assertStateWritable()
    if (!Number.isInteger(index) || index < 0) {
      throw new ProtectedStorageError('STORE_INVALID_INPUT', '分块序号无效')
    }
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    const key = this.key()
    const envelope = encryptRecord(key, data, this.blobContext(safe, index))
    const line = `${JSON.stringify(envelope)}\n`
    try {
      withStorageWriteCoordination(target, () => {
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        if (!existsSync(target)) {
          const header = encodeBlobHeader({
            format: BLOB_FORMAT,
            v: BLOB_VERSION,
            chunkSize: BLOB_CHUNK_SIZE,
            indexed: false,
          })
          writeFileAtomicDurable(target, Buffer.concat([header, Buffer.from(line, 'utf8')]), {
            mode: 0o600,
            writeContext: this.writeContext,
          })
        } else {
          appendFileSync(target, line, { encoding: 'utf8', mode: 0o600 })
          chmodSync(target, 0o600)
          notifyWriteCommitted(target, this.writeContext)
        }
      })
      this.bump()
    } catch (error) {
      throw mapError(error)
    }
  }

  *iterateBlobChunks(rel: string): Iterable<Buffer> {
    yield* this.readBlobChunks(rel)
  }

  createBlobSink(rel: string): ProtectedBlobSink {
    this.assertStateWritable()
    const safe = assertSafeRelative(rel)
    this.verifyExistingBlob(safe)
    const key = this.key()
    const target = this.path(safe)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = openSync(tmp, 'wx', 0o600)
    try {
      writeAll(fd, Buffer.alloc(BLOB_HEADER_BYTES, 0x20))
    } catch (error) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
    let position = BLOB_HEADER_BYTES
    const offsets: number[] = []
    let totalSize = 0
    let index = 0
    let pending: Buffer | null = null
    let pendingBytes = 0
    let finished = false
    let aborted = false
    const fail = (error: unknown): never => {
      aborted = true
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
        fd = null
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
    const flushChunk = (chunk: Buffer): void => {
      const envelope = encryptRecord(key, chunk, this.blobContext(safe, index))
      const line = Buffer.from(`${JSON.stringify(envelope)}\n`, 'utf8')
      offsets.push(position)
      writeAll(fd!, line, position)
      position += line.length
      totalSize += chunk.length
      index += 1
    }
    return {
      write: (chunk: Buffer): void => {
        if (finished || aborted) {
          throw new ProtectedStorageError('STORE_INVALID_INPUT', '流式写入器已结束或已中止')
        }
        try {
          let part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          if (pendingBytes > 0 && part.length > 0) {
            const take = Math.min(BLOB_CHUNK_SIZE - pendingBytes, part.length)
            const piece = part.subarray(0, take)
            pending = pending ? Buffer.concat([pending, piece]) : Buffer.from(piece)
            pendingBytes += piece.length
            part = part.subarray(take)
            if (pendingBytes >= BLOB_CHUNK_SIZE) {
              flushChunk(pending!)
              pending = null
              pendingBytes = 0
            }
          }
          let offset = 0
          while (part.length - offset >= BLOB_CHUNK_SIZE) {
            flushChunk(part.subarray(offset, offset + BLOB_CHUNK_SIZE))
            offset += BLOB_CHUNK_SIZE
          }
          if (offset < part.length) {
            const rest = Buffer.from(part.subarray(offset))
            pending = pending ? Buffer.concat([pending, rest]) : rest
            pendingBytes += rest.length
          }
        } catch (error) {
          fail(error)
        }
      },
      finish: (): void => {
        if (finished) return
        if (aborted) throw new ProtectedStorageError('STORE_INVALID_INPUT', '流式写入器已中止')
        try {
          if (pendingBytes > 0 && pending) flushChunk(pending)
          pending = null
          pendingBytes = 0
          const header = encodeBlobHeader({
            format: BLOB_FORMAT,
            v: BLOB_VERSION,
            chunkSize: BLOB_CHUNK_SIZE,
            indexed: true,
            size: totalSize,
            offsets,
          })
          writeAll(fd!, header, 0)
          fsyncSync(fd!)
          closeSync(fd!)
          fd = null
          renameSync(tmp, target)
          fsyncDirectory(dirname(target))
          notifyWriteCommitted(target, this.writeContext)
          finished = true
          this.bump()
        } catch (error) {
          fail(error)
        }
      },
      abort: (): void => {
        if (aborted || finished) return
        aborted = true
        if (fd !== null) {
          try {
            closeSync(fd)
          } catch {
            /* ignore */
          }
          fd = null
        }
        try {
          unlinkSync(tmp)
        } catch {
          /* ignore */
        }
      },
    }
  }

  private *readBlobChunks(rel: string): Generator<Buffer> {
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    if (!existsSync(target)) {
      throw new ProtectedStorageError('STORE_NOT_FOUND', `加密分块文件不存在：${safe}`)
    }
    let fd: number | null = null
    try {
      fd = openSync(target, 'r')
      const header = readBlobHeaderFromFd(fd)
      const fileSize = statSync(target).size
      const decryptAt = (offset: number, length: number, index: number): Buffer => {
        const line = readExact(fd!, length, offset)
        const text = line.toString('utf8').trim()
        if (!text) {
          throw new ProtectedStorageError('STORE_CORRUPT', '加密分块内容缺失', { recoveryRequired: true })
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          throw new ProtectedStorageError('STORE_CORRUPT', '加密分块格式无效', { recoveryRequired: true })
        }
        const envelope = validateEnvelopeShape(parsed)
        const key = this.resolveKey(envelope.kid)
        return decryptRecord(envelope, () => key, this.blobContext(safe, index))
      }
      if (header.indexed) {
        const offsets = header.offsets!
        for (let i = 0; i < offsets.length; i += 1) {
          const start = offsets[i]!
          const end = i + 1 < offsets.length ? offsets[i + 1]! : fileSize
          if (end <= start || end > fileSize) {
            throw new ProtectedStorageError('STORE_CORRUPT', '加密分块索引越界', { recoveryRequired: true })
          }
          yield decryptAt(start, end - start, i)
        }
        return
      }
      const reader = openLineReader(target, BLOB_HEADER_BYTES, fileSize)
      try {
        let index = 0
        for (;;) {
          const line = reader.next()
          if (line === null) break
          const text = line.toString('utf8').trim()
          if (!text) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(text)
          } catch {
            throw new ProtectedStorageError('STORE_CORRUPT', '加密分块格式无效', { recoveryRequired: true })
          }
          const envelope = validateEnvelopeShape(parsed)
          const key = this.resolveKey(envelope.kid)
          yield decryptRecord(envelope, () => key, this.blobContext(safe, index))
          index += 1
        }
      } finally {
        reader.close()
      }
    } catch (error) {
      throw mapError(error)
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

  readBlob(rel: string): Buffer {
    const chunks: Buffer[] = []
    for (const chunk of this.readBlobChunks(rel)) chunks.push(chunk)
    return chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks)
  }

  readBlobOrNull(rel: string): Buffer | null {
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    if (!existsSync(this.path(safe))) return null
    return this.readBlob(safe)
  }

  readBlobStream(rel: string): Readable {
    const generator = this.readBlobChunks(rel)
    return Readable.from(
      (async function* () {
        for (const chunk of generator) yield chunk
      })(),
    )
  }

  readBlobRange(rel: string, offset: number, length: number): Buffer {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
      throw new ProtectedStorageError('STORE_INVALID_INPUT', '读取区间无效')
    }
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    if (!existsSync(target)) {
      throw new ProtectedStorageError('STORE_NOT_FOUND', `加密分块文件不存在：${safe}`)
    }
    if (length === 0) return Buffer.alloc(0)
    let fd: number | null = null
    try {
      fd = openSync(target, 'r')
      const header = readBlobHeaderFromFd(fd)
      const fileSize = statSync(target).size
      if (header.indexed && header.offsets) {
        const offsets = header.offsets
        const total = header.size ?? 0
        if (offset >= total) return Buffer.alloc(0)
        const end = Math.min(total, offset + length)
        const firstChunk = Math.floor(offset / header.chunkSize)
        const lastChunk = Math.floor((end - 1) / header.chunkSize)
        const pieces: Buffer[] = []
        for (let i = firstChunk; i <= lastChunk && i < offsets.length; i += 1) {
          const start = offsets[i]!
          const next = i + 1 < offsets.length ? offsets[i + 1]! : fileSize
          const line = readExact(fd, next - start, start)
          let parsed: unknown
          try {
            parsed = JSON.parse(line.toString('utf8').trim())
          } catch {
            throw new ProtectedStorageError('STORE_CORRUPT', '加密分块格式无效', { recoveryRequired: true })
          }
          const envelope = validateEnvelopeShape(parsed)
          const key = this.resolveKey(envelope.kid)
          const plain = decryptRecord(envelope, () => key, this.blobContext(safe, i))
          const chunkStart = i * header.chunkSize
          const from = Math.max(0, offset - chunkStart)
          const to = Math.min(plain.length, end - chunkStart)
          if (to > from) pieces.push(plain.subarray(from, to))
        }
        return pieces.length > 0 ? Buffer.concat(pieces) : Buffer.alloc(0)
      }
      // 未建索引的追加式分块（Remote 临时上传）：顺序解密到目标区间。
      const pieces: Buffer[] = []
      let chunkStart = 0
      let wantedEnd = offset + length
      for (const chunk of this.readBlobChunks(safe)) {
        const chunkEnd = chunkStart + chunk.length
        if (chunkEnd > offset && chunkStart < wantedEnd) {
          const from = Math.max(0, offset - chunkStart)
          const to = Math.min(chunk.length, wantedEnd - chunkStart)
          if (to > from) pieces.push(chunk.subarray(from, to))
        }
        chunkStart = chunkEnd
        if (chunkStart >= wantedEnd) break
      }
      return pieces.length > 0 ? Buffer.concat(pieces) : Buffer.alloc(0)
    } catch (error) {
      throw mapError(error)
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

  blobSize(rel: string): number {
    this.assertStateReadable()
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    if (!existsSync(target)) {
      throw new ProtectedStorageError('STORE_NOT_FOUND', `加密分块文件不存在：${safe}`)
    }
    let fd: number | null = null
    try {
      fd = openSync(target, 'r')
      const header = readBlobHeaderFromFd(fd)
      if (header.indexed && typeof header.size === 'number') return header.size
      let size = 0
      for (const chunk of this.readBlobChunks(safe)) size += chunk.length
      return size
    } catch (error) {
      throw mapError(error)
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

  verifyBlob(rel: string): boolean {
    try {
      for (const _chunk of this.readBlobChunks(rel)) {
        // 全部块解密成功才视为完整
      }
      return true
    } catch {
      return false
    }
  }

  deleteBlob(rel: string): void {
    this.delete(rel)
  }

  listBlobPaths(prefix = ''): string[] {
    return this.list(prefix)
  }
}

class PlaintextFileStorage implements ProtectedFileStorage {
  readonly mode = 'plaintext' as const
  readonly rootDir: string
  readonly purpose: string

  constructor(rootDir: string, purpose = PROTECTED_STORAGE_PURPOSE) {
    this.rootDir = resolve(rootDir)
    this.purpose = purpose
  }

  private path(rel: string): string {
    return resolveInside(this.rootDir, assertSafeRelative(rel))
  }

  exists(rel: string): boolean {
    return existsSync(this.path(rel))
  }

  stat(rel: string): { size: number } | null {
    const target = this.path(rel)
    if (!existsSync(target)) return null
    try {
      const st = lstatSync(target)
      if (!st.isFile()) return null
      return { size: st.size }
    } catch {
      return null
    }
  }

  read(rel: string): Buffer {
    return readFileSync(this.path(rel))
  }

  readOrNull(rel: string): Buffer | null {
    const target = this.path(rel)
    if (!existsSync(target)) return null
    return readFileSync(target)
  }

  readText(rel: string): string {
    return this.read(rel).toString('utf8')
  }

  readTextOrNull(rel: string): string | null {
    const data = this.readOrNull(rel)
    return data === null ? null : data.toString('utf8')
  }

  readJson<T>(rel: string): T {
    return JSON.parse(this.readText(rel)) as T
  }

  readJsonOrNull<T>(rel: string): T | null {
    const text = this.readTextOrNull(rel)
    return text === null ? null : (JSON.parse(text) as T)
  }

  write(rel: string, data: Buffer): void {
    const target = this.path(rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileAtomicDurable(target, data, { mode: 0o600 })
  }

  writeText(rel: string, text: string): void {
    this.write(rel, Buffer.from(text, 'utf8'))
  }

  writeJson(rel: string, value: unknown): void {
    this.writeText(rel, JSON.stringify(value))
  }

  appendText(rel: string, text: string): void {
    const target = this.path(rel)
    mkdirSync(dirname(target), { recursive: true })
    appendFileSync(target, text, 'utf8')
    notifyWriteCommitted(target)
  }

  delete(rel: string): void {
    const target = this.path(rel)
    try {
      rmSync(target, { force: true })
    } catch {
      /* ignore */
    }
  }

  list(prefix = ''): string[] {
    if (!existsSync(this.rootDir)) return []
    const result: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          const rel = relative(this.rootDir, full).split(sep).join('/')
          if (!prefix || rel.startsWith(prefix)) result.push(rel)
        }
      }
    }
    walk(this.rootDir)
    return result.sort()
  }

  verify(rel: string): boolean {
    try {
      this.read(rel)
      return true
    } catch {
      return false
    }
  }

  writeBlob(rel: string, source: Buffer | Iterable<Buffer> | AsyncIterable<Buffer>): void {
    if (!Buffer.isBuffer(source) && Symbol.asyncIterator in (source as object)) {
      throw new ProtectedStorageError('STORE_INVALID_INPUT', '异步数据源请使用 writeBlobFromAsync')
    }
    const target = this.path(rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = null
    try {
      fd = openSync(tmp, 'wx', 0o600)
      const inputs: Iterable<Buffer> = Buffer.isBuffer(source) ? [source] : (source as Iterable<Buffer>)
      for (const part of inputs) {
        writeAll(fd, Buffer.isBuffer(part) ? part : Buffer.from(part))
      }
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, target)
      fsyncDirectory(dirname(target))
      notifyWriteCommitted(target)
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
  }

  createAppendBlob(rel: string): void {
    const target = this.path(rel)
    if (existsSync(target)) {
      throw new ProtectedStorageError('STORE_CONFLICT', '分块文件已存在')
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    writeFileSync(target, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
    notifyWriteCommitted(target)
  }

  async writeBlobFromAsync(
    rel: string,
    source: AsyncIterable<Buffer>,
    options?: { append?: boolean },
  ): Promise<void> {
    if (options?.append) {
      let index = 0
      for await (const part of source) {
        this.appendBlobChunk(rel, index, Buffer.isBuffer(part) ? part : Buffer.from(part))
        index += 1
      }
      return
    }
    const target = this.path(rel)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = null
    try {
      fd = openSync(tmp, 'wx', 0o600)
      for await (const part of source) {
        writeAll(fd, Buffer.isBuffer(part) ? part : Buffer.from(part))
      }
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, target)
      fsyncDirectory(dirname(target))
      notifyWriteCommitted(target)
    } catch (error) {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
      throw mapError(error)
    }
  }

  appendBlobChunk(rel: string, _index: number, data: Buffer): void {
    const target = this.path(rel)
    mkdirSync(dirname(target), { recursive: true })
    appendFileSync(target, data, { mode: 0o600 })
  }

  *iterateBlobChunks(rel: string): Iterable<Buffer> {
    const target = this.path(rel)
    const fd = openSync(target, 'r')
    try {
      const buffer = Buffer.alloc(BLOB_CHUNK_SIZE)
      for (;;) {
        const read = readSync(fd, buffer, 0, buffer.length, null)
        if (read <= 0) break
        yield Buffer.from(buffer.subarray(0, read))
      }
    } finally {
      closeSync(fd)
    }
  }

  createBlobSink(rel: string): ProtectedBlobSink {
    const safe = assertSafeRelative(rel)
    const target = this.path(safe)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let fd: number | null = openSync(tmp, 'wx', 0o600)
    let finished = false
    let aborted = false
    const cleanup = (): void => {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          /* ignore */
        }
        fd = null
      }
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
    return {
      write: (chunk: Buffer): void => {
        if (finished || aborted || fd === null) {
          throw new ProtectedStorageError('STORE_INVALID_INPUT', '流式写入器已结束或已中止')
        }
        try {
          writeAll(fd, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        } catch (error) {
          aborted = true
          cleanup()
          throw mapError(error)
        }
      },
      finish: (): void => {
        if (finished || aborted || fd === null) return
        try {
          fsyncSync(fd)
          closeSync(fd)
          fd = null
          renameSync(tmp, target)
          fsyncDirectory(dirname(target))
          notifyWriteCommitted(target)
          finished = true
        } catch (error) {
          cleanup()
          throw mapError(error)
        }
      },
      abort: (): void => {
        if (finished || aborted) return
        aborted = true
        cleanup()
      },
    }
  }

  readBlob(rel: string): Buffer {
    return this.read(rel)
  }

  readBlobOrNull(rel: string): Buffer | null {
    return this.readOrNull(rel)
  }

  readBlobStream(rel: string): Readable {
    return createReadStream(this.path(rel))
  }

  readBlobRange(rel: string, offset: number, length: number): Buffer {
    const target = this.path(rel)
    const fd = openSync(target, 'r')
    try {
      return readExact(fd, length, offset)
    } finally {
      closeSync(fd)
    }
  }

  blobSize(rel: string): number {
    return statSync(this.path(rel)).size
  }

  verifyBlob(rel: string): boolean {
    return existsSync(this.path(rel))
  }

  deleteBlob(rel: string): void {
    this.delete(rel)
  }

  listBlobPaths(prefix = ''): string[] {
    return this.list(prefix)
  }
}

class BlockedFileStorage implements ProtectedFileStorage {
  readonly mode = 'blocked' as const
  readonly rootDir: string
  readonly purpose: string
  private readonly reason: string
  private readonly code: string

  constructor(rootDir: string, reason: string, code = 'STORAGE_BLOCKED', purpose = PROTECTED_STORAGE_PURPOSE) {
    this.rootDir = resolve(rootDir)
    this.reason = reason
    this.code = code
    this.purpose = purpose
  }

  private fail(): never {
    throw new ProtectedStorageError(this.code, `加密存储启动门禁已阻止访问：${this.reason}`, {
      recoveryRequired: true,
    })
  }

  exists(): boolean {
    return this.fail()
  }
  stat(): { size: number } | null {
    return this.fail()
  }
  read(): Buffer {
    return this.fail()
  }
  readOrNull(): Buffer | null {
    return this.fail()
  }
  readText(): string {
    return this.fail()
  }
  readTextOrNull(): string | null {
    return this.fail()
  }
  readJson<T>(): T {
    return this.fail()
  }
  readJsonOrNull<T>(): T | null {
    return this.fail()
  }
  write(): void {
    this.fail()
  }
  writeText(): void {
    this.fail()
  }
  writeJson(): void {
    this.fail()
  }
  appendText(): void {
    this.fail()
  }
  delete(): void {
    this.fail()
  }
  list(): string[] {
    return this.fail()
  }
  verify(): boolean {
    return this.fail()
  }
  writeBlob(): void {
    this.fail()
  }
  createAppendBlob(): void {
    this.fail()
  }
  async writeBlobFromAsync(): Promise<void> {
    return this.fail()
  }
  appendBlobChunk(): void {
    this.fail()
  }
  readBlob(): Buffer {
    return this.fail()
  }
  readBlobOrNull(): Buffer | null {
    return this.fail()
  }
  readBlobStream(): Readable {
    return this.fail()
  }
  iterateBlobChunks(): Iterable<Buffer> {
    return this.fail()
  }
  createBlobSink(): ProtectedBlobSink {
    return this.fail()
  }
  readBlobRange(): Buffer {
    return this.fail()
  }
  blobSize(): number {
    return this.fail()
  }
  verifyBlob(): boolean {
    return this.fail()
  }
  deleteBlob(): void {
    this.fail()
  }
  listBlobPaths(): string[] {
    return this.fail()
  }
}

export function createPlaintextFileStorage(
  rootDir: string,
  purpose = PROTECTED_STORAGE_PURPOSE,
): ProtectedFileStorage {
  return new PlaintextFileStorage(rootDir, purpose)
}

export function createEncryptedFileStorage(options: EncryptedOptions): ProtectedFileStorage {
  return new EncryptedFileStorage(options)
}

export function createBlockedFileStorage(
  rootDir: string,
  reason: string,
  code = 'STORAGE_BLOCKED',
  purpose = PROTECTED_STORAGE_PURPOSE,
): ProtectedFileStorage {
  return new BlockedFileStorage(rootDir, reason, code, purpose)
}

/**
 * 供需要异步流式写入的调用方使用的扩展接口（底层实现支持，明文/加密一致）。
 * 不放进基础接口以避免实现方被迫暴露异步写入细节。
 */
export interface AsyncBlobWriter {
  writeBlobFromAsync(
    rel: string,
    source: AsyncIterable<Buffer>,
    options?: { append?: boolean },
  ): Promise<void>
}

export function isAsyncBlobWriter(storage: ProtectedFileStorage): storage is ProtectedFileStorage & AsyncBlobWriter {
  return typeof (storage as Partial<AsyncBlobWriter>).writeBlobFromAsync === 'function'
}

/** 计算并核对存储完整性摘要（诊断/测试用，不落明文）。 */
export function storageDigest(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}
