import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { getConfigDir } from '../config-paths'
import { EncryptedStore } from './prototype/encrypted-store.ts'
import { EnvelopeError } from './prototype/envelope.ts'
import { fsyncDirectory } from './prototype/durable-fs.ts'
import {
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer.ts'
import { KeyError, type FileKeyProvider } from './prototype/key-provider.ts'
import { createEncryptedFileStorage, isProtectedStorageError } from './protected-file-storage.ts'
import { readStorageState } from './prototype/storage-state.ts'
import { resolveExperimentRuntimeContext } from './encrypted-experiment'

/**
 * 文件变更备份存储（第十九轮，隔离实验模式接入）。
 *
 * - 明文模式：沿用 `<configDir>/backups/<runId>/*.bak` 与 `journal.jsonl`；
 * - 加密模式：备份镜像写入 `<rootDir>/change-backups/...`，文件逐份加密为
 *   AES-256-GCM 信封（purpose=`change-backups`），日志为加密 JSON；
 * - 阻塞模式：所有写入/读取明确失败，避免编辑在无法可靠备份时覆盖用户文件；
 * - 读取失败明确区分 missing / unavailable（密钥不可用）/ corrupt，绝不用空内容替代。
 */

export type ChangeBackupMode = 'plaintext' | 'encrypted' | 'blocked'

export type ChangeBackupErrorCode =
  | 'BACKUP_BLOCKED'
  | 'BACKUP_WRITE_FAILED'
  | 'BACKUP_MISSING'
  | 'BACKUP_UNAVAILABLE'
  | 'BACKUP_CORRUPT'

export class ChangeBackupError extends Error {
  readonly code: ChangeBackupErrorCode
  constructor(code: ChangeBackupErrorCode, message: string) {
    super(message)
    this.name = 'ChangeBackupError'
    this.code = code
  }
}

export type BackupReadResult =
  | { state: 'ok'; text: string }
  | { state: 'missing' }
  | { state: 'unavailable'; message: string }
  | { state: 'corrupt'; message: string }

export interface ChangeBackupStore {
  readonly mode: ChangeBackupMode
  readonly reason?: string
  /** 逻辑目录 → 实际存放目录（明文原样返回；加密镜像到加密根目录）。 */
  directoryFor(logicalDir: string): string
  /** 写入一个备份文件，返回可再次读取的存储路径。失败抛 ChangeBackupError。 */
  writeFile(logicalDir: string, name: string, content: string | Buffer): string
  /** 读取备份文本，返回明确状态（不抛异常、不用空内容替代）。 */
  readText(storedPath: string): BackupReadResult
  exists(storedPath: string): boolean
  writeJournal(logicalDir: string, lines: readonly unknown[]): string
  readJournal(storedPath: string): unknown[]
  /** 列出某逻辑根目录下所有可恢复的写入日志路径。 */
  listJournals(logicalRoot: string): string[]
}

const BLOB_MARKER = 'nioma-encrypted-blob'

/** 判断该变更备份是否是第二十六轮分块密文格式（大文件流式）。 */
export function isChunkedChangeBackupFile(path: string): boolean {
  try {
    const fd = openSync(path, 'r')
    try {
      const buf = Buffer.alloc(256)
      const n = readSync(fd, buf, 0, buf.length, 0)
      return n > 0 && buf.subarray(0, n).toString('utf8').includes(BLOB_MARKER)
    } finally {
      closeSync(fd)
    }
  } catch {
    return false
  }
}

function mapBlobError(error: unknown): never {
  if (isProtectedStorageError(error)) {
    if (error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED' || error.code === 'KEY_MISSING' || error.code === 'KEY_MISMATCH') {
      throw new KeyError(error.code as never, error.message)
    }
    throw error
  }
  throw error
}

function blobStorage(
  rootDir: string,
  dir: string,
  provider: FileKeyProvider,
  writeContext?: TransactionWriteContext | null,
) {
  return createEncryptedFileStorage({
    rootDir,
    dir,
    provider,
    purpose: 'change-backups',
    ...(writeContext ? { writeContext } : {}),
  })
}

/** 写入单个变更备份密文（分块 blob 格式，流式读取/校验不整文件驻留内存）。 */
export function writeChangeBackupFileAt(options: {
  rootDir: string
  provider: FileKeyProvider
  targetPath: string
  content: Buffer | string
  writeContext?: TransactionWriteContext | null
}): void {
  const dir = dirname(options.targetPath)
  const name = basename(options.targetPath)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // 仅在已初始化的加密存储根下使用统一分块格式；独立/遗留目录保持旧信封格式兼容。
    if (readStorageState(options.rootDir).kind === 'ok') {
      blobStorage(options.rootDir, dir, options.provider, options.writeContext).writeBlob(
        name,
        typeof options.content === 'string' ? Buffer.from(options.content, 'utf8') : options.content,
      )
    } else {
      new EncryptedStore({
        dir,
        provider: options.provider,
        purpose: 'change-backups',
        writeContext: options.writeContext,
      }).writeFile(
        name,
        typeof options.content === 'string' ? Buffer.from(options.content, 'utf8') : options.content,
      )
    }
  } catch (error) {
    mapBlobError(error)
  }
}

export function readChangeBackupBufferAt(options: {
  rootDir: string
  provider: FileKeyProvider
  storedPath: string
}): Buffer | null {
  if (!existsSync(options.storedPath)) return null
  if (isChunkedChangeBackupFile(options.storedPath)) {
    try {
      return blobStorage(options.rootDir, dirname(options.storedPath), options.provider).readBlob(
        basename(options.storedPath),
      )
    } catch (error) {
      mapBlobError(error)
    }
  }
  const store = new EncryptedStore({
    dir: dirname(options.storedPath),
    provider: options.provider,
    purpose: 'change-backups',
  })
  return store.readFileOrNull(basename(options.storedPath))
}

export function* iterateChangeBackupChunksAt(options: {
  rootDir: string
  provider: FileKeyProvider
  storedPath: string
}): Iterable<Buffer> {
  if (!existsSync(options.storedPath)) {
    throw new Error('变更备份文件不存在')
  }
  if (isChunkedChangeBackupFile(options.storedPath)) {
    try {
      yield* blobStorage(options.rootDir, dirname(options.storedPath), options.provider).iterateBlobChunks(
        basename(options.storedPath),
      )
    } catch (error) {
      mapBlobError(error)
    }
    return
  }
  const store = new EncryptedStore({
    dir: dirname(options.storedPath),
    provider: options.provider,
    purpose: 'change-backups',
  })
  const data = store.readFileOrNull(basename(options.storedPath))
  if (data === null) throw new Error('变更备份文件不存在')
  yield data
}

function encryptedFileName(name: string): string {
  return name.endsWith('.enc') ? name : `${name}.enc`
}

function mapEncryptedDir(rootDir: string, configDir: string, logicalDir: string): string {
  const canonicalConfig = resolve(configDir)
  const canonicalRoot = resolve(rootDir)
  const target = resolve(logicalDir)
  if (target === canonicalRoot || target.startsWith(`${canonicalRoot}${sep}`)) return target
  const rel = relative(canonicalConfig, target)
  if (rel.startsWith('..') || rel === '') {
    // 不在配置目录内的路径不回退到明文目录：仍收拢到加密镜像根。
    return join(canonicalRoot, 'change-backups', 'external', Buffer.from(target).toString('hex').slice(0, 64))
  }
  return join(canonicalRoot, 'change-backups', rel)
}

export function createPlaintextChangeBackupStore(): ChangeBackupStore {
  return {
    mode: 'plaintext',
    directoryFor: (logicalDir) => logicalDir,
    writeFile: (logicalDir, name, content) => {
      try {
        mkdirSync(logicalDir, { recursive: true })
        const path = join(logicalDir, name)
        writeFileSync(path, content, typeof content === 'string' ? 'utf8' : undefined)
        notifyWriteCommitted(path)
        return path
      } catch (error) {
        throw new ChangeBackupError(
          'BACKUP_WRITE_FAILED',
          `写入变更备份失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    exists: (storedPath) => existsSync(storedPath),
    readText: (storedPath) => {
      if (!existsSync(storedPath)) return { state: 'missing' }
      try {
        return { state: 'ok', text: readFileSync(storedPath, 'utf8') }
      } catch (error) {
        return {
          state: 'unavailable',
          message: `读取变更备份失败：${error instanceof Error ? error.message : String(error)}`,
        }
      }
    },
    writeJournal: (logicalDir, lines) => {
      try {
        mkdirSync(logicalDir, { recursive: true })
        const path = join(logicalDir, 'journal.jsonl')
        writeFileSync(
          path,
          lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
          'utf8',
        )
        notifyWriteCommitted(path)
        return path
      } catch (error) {
        throw new ChangeBackupError(
          'BACKUP_WRITE_FAILED',
          `写入变更日志失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    readJournal: (storedPath) => {
      if (!existsSync(storedPath)) return []
      const lines = readFileSync(storedPath, 'utf8').split('\n')
      const entries: unknown[] = []
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          entries.push(JSON.parse(line))
        } catch {
          // 追加式日志可能因崩溃留下半行，已解析条目仍有效。
        }
      }
      return entries
    },
    listJournals: (logicalRoot) => {
      const result: string[] = []
      try {
        for (const entry of readdirSync(logicalRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const journal = join(logicalRoot, entry.name, 'journal.jsonl')
          if (existsSync(journal)) result.push(journal)
        }
      } catch {
        /* 目录不存在时返回空列表 */
      }
      return result.sort()
    },
  }
}

export function createBlockedChangeBackupStore(reason: string): ChangeBackupStore {
  const fail = (): never => {
    throw new ChangeBackupError('BACKUP_BLOCKED', `加密存储启动门禁阻止备份：${reason}`)
  }
  return {
    mode: 'blocked',
    reason,
    directoryFor: (logicalDir) => logicalDir,
    writeFile: fail,
    exists: () => false,
    readText: () => ({ state: 'unavailable', message: reason }),
    writeJournal: fail,
    readJournal: () => [],
    listJournals: () => [],
  }
}

function mapEncryptedReadError(error: unknown): BackupReadResult {
  if (error instanceof ChangeBackupError) {
    if (error.code === 'BACKUP_MISSING') return { state: 'missing' }
    if (error.code === 'BACKUP_CORRUPT') return { state: 'corrupt', message: error.message }
    return { state: 'unavailable', message: error.message }
  }
  if (error instanceof KeyError) {
    if (error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED') {
      return { state: 'unavailable', message: '系统安全存储暂时不可用，无法解开变更备份' }
    }
    return { state: 'unavailable', message: `备份密钥不可用（${error.code}）` }
  }
  if (error instanceof EnvelopeError) {
    return { state: 'corrupt', message: `变更备份密文校验失败（${error.code}）` }
  }
  if (error instanceof SyntaxError) {
    return { state: 'corrupt', message: '变更备份密文格式无效' }
  }
  return {
    state: 'unavailable',
    message: `读取加密变更备份失败：${error instanceof Error ? error.message : String(error)}`,
  }
}

export function createEncryptedChangeBackupStore(options: {
  rootDir: string
  configDir: string
  provider: FileKeyProvider
  writeContext?: TransactionWriteContext | null
}): ChangeBackupStore {
  const purpose = 'change-backups'
  const { rootDir, configDir, provider, writeContext } = options
  const storeFor = (dir: string): EncryptedStore =>
    new EncryptedStore({
      dir,
      provider,
      purpose,
      ...(writeContext ? { writeContext } : {}),
    })

  const dirFor = (logicalDir: string): string => mapEncryptedDir(rootDir, configDir, logicalDir)

  /**
   * 跨安装恢复后，会话记录里的 backupPath 仍携带源安装的绝对 rootDir。
   * 若原路径不可用，则按 change-backups/ 之后的相对后缀在本安装 rootDir 下重定位，
   * 只允许落在本安装加密 change-backups 根内，不跟随任意外部路径。
   */
  const rebaseStoredPath = (storedPath: string): string => {
    const canonicalRoot = resolve(rootDir)
    const resolvedStored = resolve(storedPath)
    if (resolvedStored === canonicalRoot || resolvedStored.startsWith(`${canonicalRoot}${sep}`)) {
      return storedPath
    }
    const normalized = storedPath.split('\\').join('/')
    const markerPos = normalized.lastIndexOf('/change-backups/')
    if (markerPos < 0) return storedPath
    const suffix = normalized.slice(markerPos + '/change-backups/'.length)
    const segments = suffix.split('/')
    if (
      segments.length === 0 ||
      segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.includes('\0'))
    ) {
      return storedPath
    }
    const candidate = join(rootDir, 'change-backups', ...segments)
    return existsSync(candidate) ? candidate : storedPath
  }

  const readBackupText = (storedPath: string): BackupReadResult => {
    storedPath = rebaseStoredPath(storedPath)
    if (!existsSync(storedPath)) return { state: 'missing' }
    try {
      const file = basename(storedPath)
      if (!file.endsWith('.enc')) {
        return { state: 'corrupt', message: '加密模式下备份文件缺少加密后缀' }
      }
      const raw = readChangeBackupBufferAt({ rootDir, provider, storedPath })
      if (raw === null) return { state: 'missing' }
      return { state: 'ok', text: raw.toString('utf8') }
    } catch (error) {
      return mapEncryptedReadError(error)
    }
  }

  const syncFile = (dir: string, path: string): void => {
    try {
      const fd = openSync(path, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      fsyncDirectory(dir)
    } catch {
      /* 目录/文件 fsync 在个别平台不可用，不影响原子替换语义 */
    }
  }

  return {
    mode: 'encrypted',
    directoryFor: dirFor,
    writeFile: (logicalDir, name, content) => {
      const dir = dirFor(logicalDir)
      const fileName = encryptedFileName(name)
      try {
        provider.getOrCreateKey(purpose, { create: true })
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeChangeBackupFileAt({
          rootDir,
          provider,
          targetPath: join(dir, fileName),
          content,
          writeContext,
        })
        const path = join(dir, fileName)
        syncFile(dir, path)
        return path
      } catch (error) {
        if (error instanceof KeyError) {
          const message =
            error.code === 'KEY_UNAVAILABLE' || error.code === 'KEY_DENIED'
              ? '系统安全存储暂时不可用，无法写入加密变更备份'
              : `备份密钥不可用（${error.code}）`
          throw new ChangeBackupError('BACKUP_UNAVAILABLE', message)
        }
        if (isProtectedStorageError(error) && error.code.startsWith('KEY_')) {
          throw new ChangeBackupError('BACKUP_UNAVAILABLE', `备份密钥不可用（${error.code}）`)
        }
        throw new ChangeBackupError(
          'BACKUP_WRITE_FAILED',
          `写入加密变更备份失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    exists: (storedPath) => existsSync(rebaseStoredPath(storedPath)),
    readText: readBackupText,
    writeJournal: (logicalDir, lines) => {
      const dir = dirFor(logicalDir)
      try {
        provider.getOrCreateKey(purpose, { create: true })
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        storeFor(dir).writeJson('journal.json', lines)
        const path = join(dir, 'journal.json')
        syncFile(dir, path)
        return path
      } catch (error) {
        if (error instanceof KeyError) {
          throw new ChangeBackupError(
            'BACKUP_UNAVAILABLE',
            '系统安全存储暂时不可用，无法写入加密变更日志',
          )
        }
        throw new ChangeBackupError(
          'BACKUP_WRITE_FAILED',
          `写入加密变更日志失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
    readJournal: (storedPath) => {
      storedPath = rebaseStoredPath(storedPath)
      if (!existsSync(storedPath)) return []
      try {
        const dir = dirname(storedPath)
        const raw = storeFor(dir).readJson<unknown>(basename(storedPath))
        return Array.isArray(raw) ? raw : []
      } catch {
        return []
      }
    },
    listJournals: (logicalRoot) => {
      const mappedRoot = dirFor(logicalRoot)
      const result: string[] = []
      try {
        for (const entry of readdirSync(mappedRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const journal = join(mappedRoot, entry.name, 'journal.json')
          if (existsSync(journal)) result.push(journal)
        }
      } catch {
        /* 目录不存在时返回空列表 */
      }
      return result.sort()
    },
  }
}

export interface ResolveChangeBackupOptions {
  env?: NodeJS.ProcessEnv
  configDir: string
}

/** 根据当前启动环境返回文件变更备份存储（明文 / 加密 / 阻塞）。 */
export function resolveChangeBackupStore(options: ResolveChangeBackupOptions): ChangeBackupStore {
  const env = options.env ?? process.env
  const context = resolveExperimentRuntimeContext({ env, configDir: options.configDir })
  if (context.mode === 'blocked') {
    return createBlockedChangeBackupStore(context.reason ?? '加密存储启动门禁')
  }
  if (context.mode === 'encrypted' && context.rootDir && context.provider) {
    return createEncryptedChangeBackupStore({
      rootDir: context.rootDir,
      configDir: options.configDir,
      provider: context.provider,
    })
  }
  return createPlaintextChangeBackupStore()
}

export function defaultChangeBackupStore(configDir: string = getConfigDir()): ChangeBackupStore {
  return resolveChangeBackupStore({ env: process.env, configDir })
}
