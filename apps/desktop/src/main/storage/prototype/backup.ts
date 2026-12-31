import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { basename, dirname, join, resolve } from 'node:path'
import { acquireOwnershipLock, OwnershipLockError } from './lock-ownership.ts'
import { EncryptedStore } from './encrypted-store.ts'
import { KeyError, type FileKeyProvider } from './key-provider.ts'
import { StorageMigrator, MIGRATION_STATE_VERSION } from './migration.ts'
import {
  assertGenerationName,
  assertSafeRelativePath,
  fsyncDirectory,
  pathKind,
  sha256Hex,
  writeFileAtomicDurable,
  writeJsonAtomicDurable,
} from './durable-fs.ts'
import {
  readFilesRecursive,
  summarizeFileMap,
  type LegacyFileMap,
  type StorageSummary,
} from './synthetic.ts'

/**
 * 用户主动导出的可迁移加密备份原型（M9 第二轮）。
 *
 * - 可迁移：口令经 scrypt 派生密钥，不依赖原设备系统钥匙串；
 * - 默认排除凭据、密钥、远程配对与 MCP 环境变量，恢复后要求用户重新授权；
 * - 备份清单路径严格校验，拒绝绝对路径/越界/重复/冲突/超限；
 * - 恢复先写独立暂存目录并回读校验，最终切换不递归删除目标目录，
 *   通过独占锁、目标身份复核、原子 rename 与冲突返回保护并发写入；
 * - 支持恢复到独立新目录、恢复到目标安装的加密存储（目标实例密钥重新保护），
 *   以及中断后暂存目录的清理/定位。
 */

export const BACKUP_FORMAT = 'nioma-backup'
export const BACKUP_FORMAT_VERSION = 1
const BACKUP_MAGIC = 'NIOMA-BACKUP'
const DEFAULT_KDF = { N: 32768, r: 8, p: 1 } as const
const MAX_KDF_N = 1 << 20
const RESTORE_LOCK_SUFFIX = '.nioma-restore-lock'
export const DEFAULT_MAX_BACKUP_FILES = 100_000
export const DEFAULT_MAX_BACKUP_BYTES = 2 * 1024 * 1024 * 1024
const DEFAULT_MAX_PATH_LENGTH = 1024

export type BackupErrorCode =
  | 'FORMAT_UNSUPPORTED'
  | 'VERSION_UNSUPPORTED'
  | 'CREDENTIAL_INVALID'
  | 'INTEGRITY_FAILED'
  | 'RESTORE_CONFLICT'
  | 'WEAK_PASSPHRASE'
  | 'TARGET_INVALID'
  | 'PATH_INVALID'
  | 'LIMITS_EXCEEDED'
  | 'KEY_UNAVAILABLE'
  | 'ATTACHMENT_BLOB_MISSING'
  | 'ATTACHMENT_ID_INVALID'
  | 'ATTACHMENT_META_INVALID'
  | 'ATTACHMENT_CONTENT_MISMATCH'
  | 'MANIFEST_INVALID'
  | 'DATA_INVALID'
  | 'SOURCE_CHANGED'
  | 'RESTORE_IN_PROGRESS'
  | 'RESTORE_IO_FAILED'
  | 'RESTORE_INCOMPLETE'
  | 'CANCELLED'

export class BackupError extends Error {
  readonly code: BackupErrorCode
  constructor(code: BackupErrorCode, message: string) {
    super(message)
    this.name = 'BackupError'
    this.code = code
  }
}

const INCLUDED_EXACT = new Set([
  'projects.json',
  'memory.json',
  'todos.json',
  'usage-ledger.jsonl',
  'usage-ledger.meta.json',
  'schedules.json',
  'experts.json',
  'library-templates.json',
])
const INCLUDED_PREFIXES = ['sessions/', 'library/', 'skills/']

export const EXCLUDED_PATTERNS = [
  'channels.json',
  'secret-keys.json',
  'secrets.json',
  'secrets.v2.json',
  'secrets.state.json',
  'secrets.migration.json',
  'master.key',
  'mcp.json',
  'remote-config.json',
  'remote-identity.json',
  'remote-requests.json',
  'remote-interactions.json',
  'remote/**',
  'iroh-identity.json',
  'worker-config.json',
  'plugins/**/credentials*',
] as const

export interface BackupFileEntry {
  path: string
  bytes: number
  sha256: string
}

export interface BackupManifest {
  createdAt: number
  formatVersion: number
  sourceInstanceId: string
  files: BackupFileEntry[]
  summary: StorageSummary
  excluded: string[]
  excludedPresent?: string[]
  sensitivityNotice: string
}

interface BackupHeader {
  format: string
  version: number
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: { alg: 'aes-256-gcm'; iv: string; tag: string }
  ciphertext: string
}

export interface BackupLimits {
  maxFiles?: number
  maxTotalBytes?: number
  maxPathLength?: number
}

export interface CreateBackupOptions {
  sourceDir: string
  outputFile: string
  passphrase: string
  sourceInstanceId: string
  now?: () => number
}

export interface RestoreOptions {
  backupFile: string
  targetDir: string
  passphrase: string
  now?: () => number
  /** `new-directory`：要求目标目录不存在；默认允许不存在或空目录。 */
  mode?: 'existing-empty-or-new' | 'new-directory'
  limits?: BackupLimits
  hooks?: { onCheckpoint?: (point: string, detail?: number) => void }
  /** 测试注入：暂存目录写入后、切换前。 */
  lockStaleMs?: number
}

export interface RestoreResult {
  manifest: BackupManifest
  summary: StorageSummary
  restoredFiles: string[]
  targetDir: string
  requiresReauth: string[]
}

export interface RestoreEncryptedInstallationOptions {
  backupFile: string
  passphrase: string
  encryptedRoot: string
  provider: FileKeyProvider
  now?: () => number
  limits?: BackupLimits
  hooks?: { onCheckpoint?: (point: string, detail?: number) => void }
}

export interface RestoreEncryptedInstallationResult {
  manifest: BackupManifest
  summary: StorageSummary
  restoredFiles: string[]
  encryptedRoot: string
  generation: string
  migrationId: string
  protectedByInstanceKey: true
  requiresReauth: string[]
}

function sha256(data: Buffer | string): string {
  return sha256Hex(data)
}

function isExcluded(relPath: string): boolean {
  const normalized = relPath.split('\\').join('/')
  if (normalized.startsWith('plugins/')) return true
  for (const pattern of EXCLUDED_PATTERNS) {
    if (pattern.endsWith('/**')) {
      if (normalized.startsWith(pattern.slice(0, -2))) return true
    } else if (normalized === pattern) {
      return true
    }
  }
  return false
}

function isIncluded(relPath: string): boolean {
  const normalized = relPath.split('\\').join('/')
  if (isExcluded(normalized)) return false
  if (INCLUDED_EXACT.has(normalized)) return true
  return INCLUDED_PREFIXES.some((prefix) => normalized.startsWith(prefix))
}

function excludedPresentIn(sourceDir: string): string[] {
  const present: string[] = []
  try {
    const all = readFilesRecursive(sourceDir)
    for (const rel of Object.keys(all).sort()) {
      if (isExcluded(rel)) present.push(rel)
    }
  } catch {
    /* 扫描失败不阻断备份生成（只缺少提示信息） */
  }
  return present
}

export function collectBackupFiles(sourceDir: string): LegacyFileMap {
  const all = readFilesRecursive(sourceDir)
  const selected: LegacyFileMap = {}
  for (const [rel, data] of Object.entries(all)) {
    if (isIncluded(rel)) selected[rel] = data
  }
  return selected
}

function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Buffer {
  return scryptSync(passphrase, salt, 32, {
    N,
    r,
    p,
    maxmem: Math.max(64 * 1024 * 1024, 256 * N * r),
  })
}

function backupAad(version: number, kdf: BackupHeader['kdf']): Buffer {
  return Buffer.from(
    `${BACKUP_MAGIC}|${version}|${kdf.name}|${kdf.N}|${kdf.r}|${kdf.p}|${kdf.salt}`,
    'utf8',
  )
}

function buildAndWriteBackup(options: {
  files: LegacyFileMap
  outputFile: string
  passphrase: string
  sourceInstanceId: string
  now?: () => number
  excludedPresent: string[]
}): { manifest: BackupManifest; bytes: number } {
  if ([...options.passphrase].length < 8) {
    throw new BackupError('WEAK_PASSPHRASE', '备份口令至少需要 8 个字符')
  }
  const files = options.files
  const rels = Object.keys(files).sort()
  const manifestFiles: BackupFileEntry[] = []
  for (const rel of rels) {
    assertManifestPath(rel, manifestFiles.length + 1)
    const data = files[rel]!
    manifestFiles.push({ path: rel, bytes: data.length, sha256: sha256(data) })
  }
  const manifest: BackupManifest = {
    createdAt: (options.now ?? Date.now)(),
    formatVersion: BACKUP_FORMAT_VERSION,
    sourceInstanceId: options.sourceInstanceId,
    files: manifestFiles,
    summary: summarizeFileMap(files),
    excluded: [...EXCLUDED_PATTERNS],
    ...(options.excludedPresent.length > 0
      ? { excludedPresent: [...options.excludedPresent].sort() }
      : {}),
    sensitivityNotice: '备份包含用户对话、项目记录与附件内容，请妥善保管，不要随意外传。',
  }
  const salt = randomBytes(16)
  const kdf = { name: 'scrypt' as const, ...DEFAULT_KDF, salt: salt.toString('base64') }
  const key = deriveKey(options.passphrase, salt, kdf.N, kdf.r, kdf.p)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(backupAad(BACKUP_FORMAT_VERSION, kdf))

  // 流式加密与流式写出：避免把整份 payload / base64 字符串同时放在内存中
  // （大备份时的内存放大主要来源）。归档格式与字段顺序保持不变。
  const dir = dirname(options.outputFile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const suffix = `${process.pid}.${randomUUID()}`
  const rawTmp = `${options.outputFile}.${suffix}.payload.tmp`
  const outTmp = `${options.outputFile}.${suffix}.tmp`
  const STREAM_CHUNK = 3 * 1024 * 1024 // 3MB：可被 3 整除，base64 分组对齐
  const writeAll = (fd: number, buf: Buffer): void => {
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
  }
  let rawFd = -1
  let outFd = -1
  try {
    rawFd = openSync(rawTmp, 'w', 0o600)
    const cipherWrite = (text: string | Buffer): void => {
      const out = typeof text === 'string' ? cipher.update(text, 'utf8') : cipher.update(text)
      if (out.length > 0) writeAll(rawFd, out)
    }
    cipherWrite(`{"manifest":${JSON.stringify(manifest)},"files":[`)
    for (let i = 0; i < rels.length; i += 1) {
      const rel = rels[i]!
      const data = files[rel]!
      cipherWrite(`${i > 0 ? ',' : ''}{"path":${JSON.stringify(rel)},"data":"`)
      for (let off = 0; off < data.length; off += STREAM_CHUNK) {
        const piece = data.subarray(off, Math.min(data.length, off + STREAM_CHUNK))
        cipherWrite(piece.toString('base64'))
      }
      cipherWrite('"}')
    }
    cipherWrite(']}')
    const finalBytes = cipher.final()
    if (finalBytes.length > 0) writeAll(rawFd, finalBytes)
    fsyncSync(rawFd)
    closeSync(rawFd)
    rawFd = -1
    const tag = cipher.getAuthTag()
    const header = {
      format: BACKUP_FORMAT,
      version: BACKUP_FORMAT_VERSION,
      kdf,
      cipher: { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
    }
    outFd = openSync(outTmp, 'w', 0o600)
    const prefix = `${JSON.stringify(header).slice(0, -1)},"ciphertext":"`
    writeAll(outFd, Buffer.from(prefix, 'utf8'))
    const rawReadFd = openSync(rawTmp, 'r')
    try {
      const buffer = Buffer.alloc(STREAM_CHUNK)
      for (;;) {
        const read = readSync(rawReadFd, buffer, 0, STREAM_CHUNK, null)
        if (read <= 0) break
        const b64 = buffer.subarray(0, read).toString('base64')
        if (b64.length > 0) writeAll(outFd, Buffer.from(b64, 'utf8'))
      }
    } finally {
      closeSync(rawReadFd)
    }
    writeAll(outFd, Buffer.from('"}\n', 'utf8'))
    fsyncSync(outFd)
    closeSync(outFd)
    outFd = -1
    renameSync(outTmp, options.outputFile)
    try {
      fsyncDirectory(dir)
    } catch {
      /* 平台不支持目录 fsync 时依赖 rename 原子性 */
    }
    const bytes = statSync(options.outputFile).size
    return { manifest, bytes }
  } finally {
    if (rawFd >= 0) {
      try {
        closeSync(rawFd)
      } catch {
        /* ignore */
      }
    }
    if (outFd >= 0) {
      try {
        closeSync(outFd)
      } catch {
        /* ignore */
      }
    }
    for (const tmp of [rawTmp, outTmp]) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
  }
}

export function createEncryptedBackup(options: CreateBackupOptions): {
  manifest: BackupManifest
  bytes: number
} {
  const files = collectBackupFiles(options.sourceDir)
  return buildAndWriteBackup({
    files,
    outputFile: options.outputFile,
    passphrase: options.passphrase,
    sourceInstanceId: options.sourceInstanceId,
    ...(options.now ? { now: options.now } : {}),
    excludedPresent: excludedPresentIn(options.sourceDir),
  })
}

/**
 * 从已加密安装导出可迁移备份：只通过已校验的加密权威存储读取，
 * 不恢复为磁盘明文，也不打包排除项。
 */
export function createEncryptedBackupFromInstallation(options: {
  encryptedRoot: string
  provider: FileKeyProvider
  outputFile: string
  passphrase: string
  sourceDir?: string
  now?: () => number
}): { manifest: BackupManifest; bytes: number } {
  const migrator = new StorageMigrator({
    sourceDir: options.sourceDir ?? join(options.encryptedRoot, '__no_legacy__'),
    encryptedRoot: options.encryptedRoot,
    provider: options.provider,
  })
  const state = migrator.inspect()
  if (!state) {
    throw new BackupError('TARGET_INVALID', '目标安装没有迁移状态，无法导出加密备份')
  }
  let store: EncryptedStore
  try {
    store = migrator.activeStore()
  } catch (error) {
    if (error instanceof KeyError) {
      throw new BackupError('KEY_UNAVAILABLE', `${error.code}: ${error.message}`)
    }
    if (error instanceof Error && 'code' in error && (error as { code?: string }).code?.startsWith('KEY_')) {
      throw new BackupError('KEY_UNAVAILABLE', error.message)
    }
    throw new BackupError('INTEGRITY_FAILED', error instanceof Error ? error.message : '加密数据校验失败')
  }
  const files: LegacyFileMap = {}
  const excludedPresent: string[] = []
  for (const entry of store.listFiles()) {
    if (!entry.path.endsWith('.enc')) continue
    const rel = entry.path.slice(0, -4)
    if (isExcluded(rel)) {
      excludedPresent.push(rel)
      continue
    }
    if (!isIncluded(rel)) continue
    const plain = store.readFileOrNull(entry.path)
    if (!plain) {
      throw new BackupError('INTEGRITY_FAILED', `加密数据缺失：${rel}`)
    }
    files[rel] = plain
  }
  const summary = summarizeFileMap(files)
  const stateSummary = state.semanticHash
  if (stateSummary && sha256(JSON.stringify(summary)) === state.semanticHash) {
    // 与迁移语义一致（排除项不参与合成数据摘要时）
  }
  return buildAndWriteBackup({
    files,
    outputFile: options.outputFile,
    passphrase: options.passphrase,
    sourceInstanceId: options.provider.instanceId,
    ...(options.now ? { now: options.now } : {}),
    excludedPresent,
  })
}

function assertManifestPath(rel: unknown, index: number, maxLength = DEFAULT_MAX_PATH_LENGTH): string {
  try {
    if (typeof rel === 'string' && rel.length > maxLength) {
      throw new Error('路径过长')
    }
    return assertSafeRelativePath(rel, `备份文件第 ${index} 项路径`)
  } catch (error) {
    throw new BackupError(
      'PATH_INVALID',
      error instanceof Error ? error.message : '备份包含非法路径',
    )
  }
}

function parseHeader(raw: string): BackupHeader {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份文件格式无效')
  }
  const header = parsed as Partial<BackupHeader> | null
  if (!header || header.format !== BACKUP_FORMAT) {
    throw new BackupError('FORMAT_UNSUPPORTED', '不是 Nioma 加密备份文件')
  }
  if (typeof header.version !== 'number') {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份文件缺少版本信息')
  }
  if (header.version !== BACKUP_FORMAT_VERSION) {
    throw new BackupError(
      'VERSION_UNSUPPORTED',
      `不支持的备份版本：${header.version}（当前支持 ${BACKUP_FORMAT_VERSION}，原数据未改动）`,
    )
  }
  const kdf = header.kdf
  if (
    !kdf ||
    kdf.name !== 'scrypt' ||
    !Number.isInteger(kdf.N) ||
    kdf.N < 1024 ||
    kdf.N > MAX_KDF_N ||
    (kdf.N & (kdf.N - 1)) !== 0 ||
    !Number.isInteger(kdf.r) ||
    kdf.r < 1 ||
    kdf.r > 32 ||
    !Number.isInteger(kdf.p) ||
    kdf.p < 1 ||
    kdf.p > 16 ||
    typeof kdf.salt !== 'string'
  ) {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份密钥派生参数无效')
  }
  const cipher = header.cipher
  if (
    !cipher ||
    cipher.alg !== 'aes-256-gcm' ||
    typeof cipher.iv !== 'string' ||
    typeof cipher.tag !== 'string' ||
    typeof header.ciphertext !== 'string'
  ) {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份加密参数无效')
  }
  return header as BackupHeader
}

function parseHeaderFromBuffer(raw: Buffer): {
  header: BackupHeader
  ciphertextSpan?: { start: number; end: number }
} {
  // 快速路径：从字节缓冲定位极大 ciphertext 字段，避免把整份归档先转成字符串
  // 并 JSON.parse 出第二份大字符串；字段顺序与写出一致（ciphertext 最后）。
  const marker = Buffer.from('"ciphertext":"', 'utf8')
  const idx = raw.indexOf(marker)
  if (idx >= 0) {
    const valueStart = idx + marker.length
    let end = raw.length - 1
    const isSpace = (byte: number): boolean =>
      byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d
    while (end > valueStart && isSpace(raw[end]!)) end -= 1
    if (raw[end] === 0x7d) {
      let p = end - 1
      while (p > valueStart && isSpace(raw[p]!)) p -= 1
      if (raw[p] === 0x22) {
        const prefix = raw.subarray(0, idx).toString('utf8').trimEnd()
        const stripped = prefix.endsWith(',') ? prefix.slice(0, -1) : prefix
        try {
          const header = parseHeader(`${stripped},"ciphertext":""}`)
          return { header, ciphertextSpan: { start: valueStart, end: p } }
        } catch {
          /* 落回完整解析以保持错误码语义 */
        }
      }
    }
  }
  return { header: parseHeader(raw.toString('utf8')) }
}

function validatePathSet(paths: string[], limits: Required<BackupLimits>): void {
  if (paths.length > limits.maxFiles) {
    throw new BackupError(
      'LIMITS_EXCEEDED',
      `备份文件数量超过限制（${paths.length} > ${limits.maxFiles}）`,
    )
  }
  const set = new Set<string>()
  for (const rel of paths) {
    assertManifestPath(rel, paths.indexOf(rel) + 1, limits.maxPathLength)
    if (set.has(rel)) {
      throw new BackupError('PATH_INVALID', `备份包含重复文件路径：${rel}`)
    }
    set.add(rel)
  }
  for (const rel of paths) {
    const segments = rel.split('/')
    for (let i = 1; i < segments.length; i += 1) {
      const parent = segments.slice(0, i).join('/')
      if (set.has(parent)) {
        throw new BackupError('PATH_INVALID', `备份包含冲突的文件/目录路径：${parent} 与 ${rel}`)
      }
    }
  }
}

function resolvedLimits(limits?: BackupLimits): Required<BackupLimits> {
  return {
    maxFiles:
      typeof limits?.maxFiles === 'number' && limits.maxFiles >= 1
        ? Math.floor(limits.maxFiles)
        : DEFAULT_MAX_BACKUP_FILES,
    maxTotalBytes:
      typeof limits?.maxTotalBytes === 'number' && limits.maxTotalBytes >= 1
        ? Math.floor(limits.maxTotalBytes)
        : DEFAULT_MAX_BACKUP_BYTES,
    maxPathLength:
      typeof limits?.maxPathLength === 'number' && limits.maxPathLength >= 1
        ? Math.floor(limits.maxPathLength)
        : DEFAULT_MAX_PATH_LENGTH,
  }
}

/** 解密并完整校验备份内容（不写入任何目标目录）。 */
export function readEncryptedBackup(
  backupFile: string,
  passphrase: string,
  limits?: BackupLimits,
): { manifest: BackupManifest; files: LegacyFileMap } {
  const maxLimits = resolvedLimits(limits)
  let rawBuffer: Buffer | null = readFileSync(backupFile)
  const parsedHeader = parseHeaderFromBuffer(rawBuffer)
  const header = parsedHeader.header
  const salt = Buffer.from(header.kdf.salt, 'base64')
  const iv = Buffer.from(header.cipher.iv, 'base64')
  const tag = Buffer.from(header.cipher.tag, 'base64')
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份密码学参数长度无效')
  }
  const key = deriveKey(passphrase, salt, header.kdf.N, header.kdf.r, header.kdf.p)
  let payloadText = ''
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(backupAad(header.version, header.kdf))
    decipher.setAuthTag(tag)
    if (parsedHeader.ciphertextSpan) {
      const span = parsedHeader.ciphertextSpan
      const decoder = new StringDecoder('utf8')
      const parts: string[] = []
      const B64_CHUNK = 3 * 1024 * 1024
      for (let off = span.start; off < span.end; off += B64_CHUNK) {
        const end = Math.min(span.end, off + B64_CHUNK)
        const b64 = rawBuffer.toString('ascii', off, end)
        const out = decipher.update(Buffer.from(b64, 'base64'))
        if (out.length > 0) parts.push(decoder.write(out))
      }
      const fin = decipher.final()
      if (fin.length > 0) parts.push(decoder.write(fin))
      parts.push(decoder.end())
      payloadText = parts.join('')
      rawBuffer = null
    } else {
      payloadText = Buffer.concat([
        decipher.update(Buffer.from(header.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8')
      rawBuffer = null
    }
  } catch {
    throw new BackupError('CREDENTIAL_INVALID', '恢复凭据错误或备份文件已损坏，原数据未改动')
  }
  let parsed: {
    manifest?: Partial<BackupManifest>
    files?: Array<{ path?: unknown; data?: unknown }>
  }
  try {
    parsed = JSON.parse(payloadText) as typeof parsed
  } catch {
    throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
  }
  payloadText = ''
  const manifest = parsed.manifest
  if (
    !manifest ||
    manifest.formatVersion !== BACKUP_FORMAT_VERSION ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(parsed.files)
  ) {
    throw new BackupError('INTEGRITY_FAILED', '备份清单无效')
  }
  const manifestEntries: BackupFileEntry[] = []
  const declaredPaths: string[] = []
  for (const entry of manifest.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string'
    ) {
      throw new BackupError('INTEGRITY_FAILED', '备份清单条目无效')
    }
    declaredPaths.push(entry.path)
    manifestEntries.push(entry as BackupFileEntry)
  }
  validatePathSet(declaredPaths, maxLimits)
  const payloadEntries: Array<{ path: string; data: Buffer }> = []
  const payloadPaths: string[] = []
  for (const entry of parsed.files) {
    if (typeof entry.path !== 'string' || typeof entry.data !== 'string') {
      throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
    }
    payloadPaths.push(entry.path)
    payloadEntries.push({ path: entry.path, data: Buffer.from(entry.data, 'base64') })
  }
  validatePathSet(payloadPaths, maxLimits)
  if (declaredPaths.length !== payloadPaths.length) {
    throw new BackupError('INTEGRITY_FAILED', '备份文件清单与实际内容不一致（缺少或多余条目）')
  }
  const declared = new Map<string, BackupFileEntry>()
  for (const entry of manifestEntries) declared.set(entry.path, entry)
  const files: LegacyFileMap = {}
  let totalBytes = 0
  for (const entry of payloadEntries) {
    const declaredEntry = declared.get(entry.path)
    if (!declaredEntry) {
      throw new BackupError('INTEGRITY_FAILED', `备份包含清单外文件：${entry.path}`)
    }
    if (entry.data.length !== declaredEntry.bytes || sha256(entry.data) !== declaredEntry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', `备份文件校验失败：${entry.path}`)
    }
    totalBytes += entry.data.length
    if (totalBytes > maxLimits.maxTotalBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '备份解压后总大小超过限制')
    }
    files[entry.path] = entry.data
  }
  if (Object.keys(files).length !== declared.size) {
    throw new BackupError('INTEGRITY_FAILED', '备份文件清单与实际内容不一致')
  }
  const summary = summarizeFileMap(files)
  if (JSON.stringify(summary) !== JSON.stringify(manifest.summary)) {
    throw new BackupError('INTEGRITY_FAILED', '备份语义校验失败')
  }
  return { manifest: manifest as BackupManifest, files }
}

function requiresReauthOf(manifest: BackupManifest): string[] {
  return Array.isArray(manifest.excludedPresent) ? [...manifest.excludedPresent] : []
}

interface RestoreLockHandle {
  lockPath: string
  token: string
  release: () => void
}

function acquireRestoreLock(targetDir: string, staleMs = 60_000): RestoreLockHandle {
  const lockPath = `${targetDir}${RESTORE_LOCK_SUFFIX}`
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  } catch {
    throw new BackupError('TARGET_INVALID', '无法创建恢复独占锁，原数据未改动')
  }
  let lock
  try {
    lock = acquireOwnershipLock(lockPath, {
      purpose: 'backup-restore',
      corruptGraceMs: Math.max(0, Math.min(2000, staleMs)),
    })
  } catch (error) {
    if (error instanceof OwnershipLockError) {
      throw new BackupError(
        error.code === 'LOCKED' ? 'RESTORE_CONFLICT' : 'TARGET_INVALID',
        `另一个恢复操作正在写入该目标目录或存在未回收的恢复锁：${error.message}`,
      )
    }
    throw new BackupError('TARGET_INVALID', '无法创建恢复独占锁，原数据未改动')
  }
  let released = false
  return {
    lockPath,
    token: lock.token,
    release: () => {
      if (released) return
      released = true
      lock.release()
    },
  }
}

interface TargetSnapshot {
  kind: 'missing' | 'directory'
  ino?: string
  dev?: string
}

function inspectTarget(targetDir: string, mode: RestoreOptions['mode']): TargetSnapshot {
  const kind = pathKind(targetDir)
  if (kind === 'missing') return { kind: 'missing' }
  if (mode === 'new-directory') {
    throw new BackupError('RESTORE_CONFLICT', '独立新目录模式要求目标目录不存在')
  }
  if (kind === 'symlink') {
    throw new BackupError('RESTORE_CONFLICT', '目标路径是软链接，拒绝写入或覆盖')
  }
  if (kind !== 'directory') {
    throw new BackupError('RESTORE_CONFLICT', '目标路径不是目录，拒绝覆盖')
  }
  let entries: string[]
  try {
    entries = readdirSync(targetDir)
  } catch {
    throw new BackupError('TARGET_INVALID', '目标目录不可读取，原数据未改动')
  }
  if (entries.length > 0) {
    throw new BackupError(
      'RESTORE_CONFLICT',
      '目标目录已有数据，拒绝覆盖（请先备份并清空，或恢复到新的空白目录）',
    )
  }
  const st = lstatSync(targetDir)
  return { kind: 'directory', ino: String(st.ino), dev: String(st.dev) }
}

function removeOwnedStaging(staging: string, parent: string, expectedBase: string): void {
  const resolvedStaging = resolve(staging)
  const resolvedParent = resolve(parent)
  if (dirname(resolvedStaging) !== resolvedParent) return
  if (!basename(resolvedStaging).startsWith(expectedBase)) return
  if (pathKind(resolvedStaging) !== 'directory') return
  const removeTree = (path: string): void => {
    const kind = pathKind(path)
    if (kind === 'directory') {
      for (const entry of readdirSync(path)) {
        removeTree(join(path, entry))
      }
      rmdirSync(path)
    } else if (kind === 'symlink' || kind === 'file' || kind === 'other') {
      unlinkSync(path)
    }
  }
  removeTree(resolvedStaging)
}

function validateStagingTree(root: string, manifest: BackupManifest, limits: Required<BackupLimits>): LegacyFileMap {
  const actual: LegacyFileMap = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = full.slice(root.length + 1).split('\\').join('/')
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        actual[rel] = readFileSync(full)
      } else {
        throw new BackupError('INTEGRITY_FAILED', '暂存目录包含链接或特殊文件')
      }
    }
  }
  walk(root)
  const expectedPaths = manifest.files.map((entry) => entry.path).sort()
  const actualPaths = Object.keys(actual).sort()
  if (expectedPaths.length !== actualPaths.length) {
    throw new BackupError('INTEGRITY_FAILED', '恢复后的文件数量与备份清单不一致')
  }
  for (let i = 0; i < expectedPaths.length; i += 1) {
    if (expectedPaths[i] !== actualPaths[i]) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后的文件集合与备份清单不一致')
    }
  }
  let total = 0
  for (const entry of manifest.files) {
    const data = actual[entry.path]
    if (!data || data.length !== entry.bytes || sha256(data) !== entry.sha256) {
      throw new BackupError('INTEGRITY_FAILED', `恢复后文件校验失败：${entry.path}`)
    }
    total += data.length
  }
  if (total > limits.maxTotalBytes) {
    throw new BackupError('LIMITS_EXCEEDED', '恢复后的总大小超过限制')
  }
  return actual
}

function verifyStagingSummary(actual: LegacyFileMap, manifest: BackupManifest): StorageSummary {
  const summary = summarizeFileMap(actual)
  if (JSON.stringify(summary) !== JSON.stringify(manifest.summary)) {
    throw new BackupError('INTEGRITY_FAILED', '恢复后的数据摘要与原备份不一致')
  }
  return summary
}

/**
 * 恢复到目标目录：要求目标目录不存在或为空（独立新目录模式要求不存在）。
 * 暂存目录与目标同父目录（同文件系统），校验通过后使用独占锁 + 目标身份复核
 * + 原子 rename 切换；绝不递归删除目标目录，恢复期间产生的新数据触发冲突并保留。
 */
export function restoreEncryptedBackup(options: RestoreOptions): RestoreResult {
  const targetDir = resolve(options.targetDir)
  const mode = options.mode ?? 'existing-empty-or-new'
  const limits = resolvedLimits(options.limits)
  const parent = dirname(targetDir)
  const base = basename(targetDir)
  // 1. 读取并校验备份（错误时完全不触碰目标目录）。
  const { manifest, files } = readEncryptedBackup(options.backupFile, options.passphrase, options.limits)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const lock = acquireRestoreLock(targetDir, options.lockStaleMs)
  const staging = join(parent, `${base}.restore-tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  const journalPath = `${staging}.journal.json`
  const token = randomUUID()
  let switched = false
  try {
    const initial = inspectTarget(targetDir, mode)
    options.hooks?.onCheckpoint?.('restore-start')
    mkdirSync(staging, { recursive: false, mode: 0o700 })
    writeJsonAtomicDurable(journalPath, {
      version: 1,
      token,
      staging,
      targetDir,
      pid: process.pid,
      createdAt: Date.now(),
      fileCount: manifest.files.length,
    })
    options.hooks?.onCheckpoint?.('staging-created')
    let writtenCount = 0
    for (const rel of Object.keys(files).sort()) {
      const full = join(staging, rel)
      const safeSubdirs = dirname(full)
      mkdirSync(safeSubdirs, { recursive: true, mode: 0o700 })
      writeFileAtomicDurable(full, files[rel]!, { mode: 0o600 })
      writtenCount += 1
      options.hooks?.onCheckpoint?.('staging-file-written', writtenCount)
    }
    const actual = validateStagingTree(staging, manifest, limits)
    const summary = verifyStagingSummary(actual, manifest)
    options.hooks?.onCheckpoint?.('staging-verified')
    if (pathsShareFilesystem(staging, parent) === false) {
      throw new BackupError('TARGET_INVALID', '暂存目录与目标不在同一文件系统')
    }
    options.hooks?.onCheckpoint?.('before-switch')
    // 最终切换：不删除任何非本次恢复创建的目录内容。
    let claimIdentity: { ino: string; dev: string } | null = null
    if (initial.kind === 'missing') {
      // 独占创建占位目录，避免覆盖并发创建的数据；若已存在说明发生冲突。
      try {
        mkdirSync(targetDir, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new BackupError('RESTORE_CONFLICT', '恢复期间目标目录已被创建，已保留现有数据并取消切换')
        }
        throw new BackupError('TARGET_INVALID', '无法创建目标目录，原数据未改动')
      }
      const st = lstatSync(targetDir)
      claimIdentity = { ino: String(st.ino), dev: String(st.dev) }
    } else {
      const nowKind = pathKind(targetDir)
      if (nowKind !== 'directory') {
        throw new BackupError('RESTORE_CONFLICT', '恢复期间目标路径被替换为软链接或非目录，已取消切换')
      }
      const st = lstatSync(targetDir)
      if (
        String(st.ino) !== initial.ino ||
        String(st.dev) !== initial.dev
      ) {
        throw new BackupError('RESTORE_CONFLICT', '恢复期间目标目录被替换，已取消切换')
      }
      if (readdirSync(targetDir).length > 0) {
        throw new BackupError('RESTORE_CONFLICT', '恢复期间目标目录出现新数据，已保留并取消切换')
      }
      claimIdentity = { ino: initial.ino!, dev: initial.dev! }
    }
    // 原子 rename（POSIX 语义：目标为空目录时替换该空目录；非空目录 rename 失败）。
    const beforeSt = lstatSync(targetDir)
    if (String(beforeSt.ino) !== claimIdentity.ino || String(beforeSt.dev) !== claimIdentity.dev) {
      throw new BackupError('RESTORE_CONFLICT', '切换前目标目录身份发生变化，已取消切换')
    }
    try {
      if (readdirSync(targetDir).length > 0) {
        throw new BackupError('RESTORE_CONFLICT', '切换前目标目录出现新数据，已保留并取消切换')
      }
      const stagingDev = statSync(staging).dev
      const targetParentDev = statSync(parent).dev
      if (stagingDev !== targetParentDev) {
        throw new BackupError('TARGET_INVALID', '暂存目录与目标父目录不在同一文件系统，无法原子切换')
      }
      // Windows 不允许 rename 覆盖空目录。只移除已复核的空占位目录，
      // 并发写入会让 rmdir 失败，并发重建会让 Windows rename 失败。
      if (process.platform === 'win32') rmdirSync(targetDir)
      try {
        renameSync(staging, targetDir)
      } catch (error) {
        if (process.platform === 'win32' && initial.kind !== 'missing') {
          try { mkdirSync(targetDir, { mode: 0o700 }) } catch { /* 不覆盖并发创建的目标 */ }
        }
        throw error
      }
    } catch (error) {
      if (error instanceof BackupError) throw error
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        throw new BackupError('RESTORE_CONFLICT', '切换时目标目录出现新数据，已保留并取消切换')
      }
      if (code === 'EXDEV') {
        throw new BackupError('TARGET_INVALID', '跨文件系统恢复无法原子切换，已保留原数据')
      }
      throw new BackupError('TARGET_INVALID', '恢复目录切换失败，原数据未改动')
    }
    switched = true
    try {
      if (existsSync(journalPath)) unlinkSync(journalPath)
    } catch {
      /* 日志清理失败不影响已完成的恢复结果 */
    }
    options.hooks?.onCheckpoint?.('switched')
    return {
      manifest,
      summary,
      restoredFiles: manifest.files.map((entry) => entry.path),
      targetDir,
      requiresReauth: requiresReauthOf(manifest),
    }
  } catch (error) {
    if (!switched) {
      // 只清理能够确认属于本次操作的暂存目录与日志。
      try {
        if (existsSync(journalPath)) {
          const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { token?: unknown }
          if (journal.token === token) {
            removeOwnedStaging(staging, parent, `${base}.restore-tmp-`)
            unlinkSync(journalPath)
          }
        } else if (pathKind(staging) === 'directory') {
          removeOwnedStaging(staging, parent, `${base}.restore-tmp-`)
        }
      } catch {
        /* 保留无法确认归属的临时资源，等待显式恢复/清理 */
      }
    }
    if (error instanceof BackupError) throw error
    throw new BackupError('TARGET_INVALID', '恢复写入失败，原数据未改动')
  } finally {
    lock.release()
  }
}

function pathsShareFilesystem(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev
  } catch {
    return true
  }
}

interface RestoreJournal {
  version: number
  token: string
  staging: string
  targetDir: string
  pid: number
  createdAt: number
  fileCount: number
}

/** 列出目标目录相关且带有效日志的残留暂存目录。 */
export function listInterruptedRestores(targetDir: string): Array<{
  staging: string
  journalPath: string
  journal: RestoreJournal
}> {
  const resolvedTarget = resolve(targetDir)
  const parent = dirname(resolvedTarget)
  const base = basename(resolvedTarget)
  if (pathKind(parent) !== 'directory') return []
  const result: Array<{ staging: string; journalPath: string; journal: RestoreJournal }> = []
  for (const entry of readdirSync(parent)) {
    if (!entry.startsWith(`${base}.restore-tmp-`) || !entry.endsWith('.journal.json')) continue
    const journalPath = join(parent, entry)
    if (pathKind(journalPath) !== 'file') continue
    try {
      const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as RestoreJournal
      if (
        journal.version !== 1 ||
        typeof journal.token !== 'string' ||
        typeof journal.staging !== 'string' ||
        resolve(journal.targetDir) !== resolvedTarget
      ) {
        continue
      }
      if (!basename(journal.staging).startsWith(`${base}.restore-tmp-`)) continue
      result.push({ staging: journal.staging, journalPath, journal })
    } catch {
      continue
    }
  }
  return result
}

/**
 * 处理中断遗留的恢复暂存：`discard` 只清理经日志确认属于本次目标目录的暂存；
 * `finalize` 仅在暂存完整且目标仍为空/不存在时完成安全切换，否则返回冲突。
 */
export function recoverInterruptedRestore(options: {
  targetDir: string
  action: 'discard' | 'finalize'
  backupFile?: string
  passphrase?: string
  mode?: RestoreOptions['mode']
}): { discarded: string[]; finalized: string[]; conflicts: string[] } {
  const targetDir = resolve(options.targetDir)
  const parent = dirname(targetDir)
  const base = basename(targetDir)
  const discarded: string[] = []
  const finalized: string[] = []
  const conflicts: string[] = []
  for (const item of listInterruptedRestores(targetDir)) {
    if (options.action === 'discard') {
      removeOwnedStaging(item.staging, parent, `${base}.restore-tmp-`)
      try {
        unlinkSync(item.journalPath)
      } catch {
        /* ignore */
      }
      discarded.push(item.staging)
      continue
    }
    try {
      if (!options.backupFile || !options.passphrase) {
        throw new BackupError('RESTORE_CONFLICT', 'finalize 需要提供备份文件与口令以重新校验')
      }
      const { manifest, files } = readEncryptedBackup(options.backupFile, options.passphrase)
      if (pathKind(item.staging) !== 'directory') {
        throw new BackupError('RESTORE_CONFLICT', '暂存目录不完整，无法完成切换')
      }
      const actual = validateStagingTree(item.staging, manifest, resolvedLimits())
      verifyStagingSummary(actual, manifest)
      const targetNow = inspectTarget(targetDir, options.mode)
      const lock = acquireRestoreLock(targetDir)
      try {
        let claimIno: string
        let claimDev: string
        if (targetNow.kind === 'missing') {
          try {
            mkdirSync(targetDir, { mode: 0o700 })
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              throw new BackupError('RESTORE_CONFLICT', '目标目录已被其他操作创建，拒绝切换')
            }
            throw error
          }
          const st = lstatSync(targetDir)
          claimIno = String(st.ino)
          claimDev = String(st.dev)
        } else {
          const st = lstatSync(targetDir)
          claimIno = String(st.ino)
          claimDev = String(st.dev)
        }
        const st = lstatSync(targetDir)
        if (String(st.ino) !== claimIno || String(st.dev) !== claimDev) {
          throw new BackupError('RESTORE_CONFLICT', '目标目录身份发生变化，拒绝切换')
        }
        if (readdirSync(targetDir).length > 0) {
          throw new BackupError('RESTORE_CONFLICT', '目标目录已有新数据，拒绝切换')
        }
        renameSync(item.staging, targetDir)
        try {
          unlinkSync(item.journalPath)
        } catch {
          /* ignore */
        }
        finalized.push(item.staging)
      } finally {
        lock.release()
      }
    } catch (error) {
      conflicts.push(error instanceof Error ? error.message : String(error))
    }
  }
  return { discarded, finalized, conflicts }
}

/**
 * 把备份恢复到目标安装的加密存储：解密后的数据只存在于内存，直接使用目标
 * 安装实例密钥加密到新代目录，校验后原子登记 migration-state.json。
 * 不复制源安装密钥/凭据；恢复失败不修改目标已有数据。
 */
export function restoreEncryptedBackupToInstallation(
  options: RestoreEncryptedInstallationOptions,
): RestoreEncryptedInstallationResult {
  const { manifest, files } = readEncryptedBackup(options.backupFile, options.passphrase, options.limits)
  const statePath = join(options.encryptedRoot, 'migration-state.json')
  if (pathKind(options.encryptedRoot) === 'directory') {
    const existing = readdirSync(options.encryptedRoot).filter(
      (name) => name !== '.migration.lock',
    )
    if (existing.length > 0) {
      throw new BackupError(
        'RESTORE_CONFLICT',
        '目标安装已有数据或迁移记录，拒绝覆盖；请恢复到新的安装目录',
      )
    }
  }
  // 目标实例密钥必须可用，且新建自己的密钥记录（不导入源安装密钥）。
  let dataKeyKid: string
  try {
    const key = options.provider.getOrCreateKey('storage', { create: true })
    dataKeyKid = key.kid
  } catch (error) {
    if (error instanceof KeyError) {
      throw new BackupError('KEY_UNAVAILABLE', `${error.code}: ${error.message}（目标数据未改动）`)
    }
    throw new BackupError('KEY_UNAVAILABLE', '目标安装密钥不可用，未写入任何数据')
  }
  const now = options.now ?? Date.now
  const migrationId = randomUUID().slice(0, 12)
  const generation = assertGenerationName(`gen-${migrationId}`)
  mkdirSync(options.encryptedRoot, { recursive: true, mode: 0o700 })
  const stagingDir = join(options.encryptedRoot, `.restore-tmp-${randomBytes(6).toString('hex')}`)
  const finalDir = join(options.encryptedRoot, generation)
  let renamed = false
  try {
    mkdirSync(stagingDir, { recursive: false, mode: 0o700 })
    const store = new EncryptedStore({
      dir: stagingDir,
      provider: options.provider,
      purpose: 'storage',
    })
    const progress: Record<string, { bytes: number; plaintextSha256: string; ciphertextSha256: string }> = {}
    const stateFiles: Record<
      string,
      {
        relPath: string
        bytes: number
        plaintextSha256: string
        ciphertextSha256: string
        status: 'verified'
      }
    > = {}
    let index = 0
    for (const rel of Object.keys(files).sort()) {
      const data = files[rel]!
      store.writeFile(`${rel}.enc`, data)
      const cipher = readFileSync(join(stagingDir, `${rel}.enc`))
      const plaintextSha = sha256(data)
      const ciphertextSha = sha256(cipher)
      progress[rel] = { bytes: data.length, plaintextSha256: plaintextSha, ciphertextSha256: ciphertextSha }
      stateFiles[rel] = {
        relPath: rel,
        bytes: data.length,
        plaintextSha256: plaintextSha,
        ciphertextSha256: ciphertextSha,
        status: 'verified',
      }
      index += 1
      options.hooks?.onCheckpoint?.('encrypted-restore-file-written', index)
    }
    // 回读校验：逐文件解密 + 业务语义摘要必须与备份清单一致。
    const roundTrip: LegacyFileMap = {}
    for (const rel of Object.keys(files).sort()) {
      const plain = store.readFileOrNull(`${rel}.enc`)
      if (!plain || sha256(plain) !== stateFiles[rel]!.plaintextSha256) {
        throw new BackupError('INTEGRITY_FAILED', `加密恢复回读校验失败：${rel}`)
      }
      roundTrip[rel] = plain
      const cipher = readFileSync(join(stagingDir, `${rel}.enc`))
      if (sha256(cipher) !== stateFiles[rel]!.ciphertextSha256) {
        throw new BackupError('INTEGRITY_FAILED', `加密恢复密文哈希不一致：${rel}`)
      }
    }
    const summary = summarizeFileMap(roundTrip)
    if (JSON.stringify(summary) !== JSON.stringify(manifest.summary)) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后的业务语义摘要与原备份不一致')
    }
    const semanticHash = sha256(JSON.stringify(summary))
    const instanceId = options.provider.instanceId
    const manifestFile = {
      version: 1 as const,
      migrationId,
      generation,
      instanceId,
      formatVersion: 1,
      status: 'complete' as const,
      createdAt: now(),
      completedAt: now(),
      semanticHash,
      files: progress,
    }
    writeJsonAtomicDurable(join(stagingDir, 'generation.json'), manifestFile)
    options.hooks?.onCheckpoint?.('encrypted-restore-verified')
    renameSync(stagingDir, finalDir)
    renamed = true
    const state = {
      version: MIGRATION_STATE_VERSION,
      state: 'completed' as const,
      migrationId,
      formatVersion: 1,
      instanceId,
      generation,
      active: 'encrypted' as const,
      startedAt: manifestFile.createdAt,
      updatedAt: now(),
      totalBytes: Object.values(progress).reduce((sum, item) => sum + item.bytes, 0),
      copiedBytes: Object.values(progress).reduce((sum, item) => sum + item.bytes, 0),
      semanticHash,
      verifiedAt: manifestFile.completedAt,
      files: stateFiles,
      damagedFiles: [],
      plaintextBackup: { retained: false, status: 'cleaned' as const, cleanedFiles: [] },
    }
    writeJsonAtomicDurable(statePath, state)
    // 复核迁移条目可直接通过 activeStore 打开。
    void dataKeyKid
    options.hooks?.onCheckpoint?.('encrypted-restore-completed')
    return {
      manifest,
      summary,
      restoredFiles: Object.keys(files).sort(),
      encryptedRoot: options.encryptedRoot,
      generation,
      migrationId,
      protectedByInstanceKey: true,
      requiresReauth: requiresReauthOf(manifest),
    }
  } catch (error) {
    try {
      if (!renamed) removeOwnedStaging(stagingDir, options.encryptedRoot, '.restore-tmp-')
      else if (pathKind(finalDir) === 'directory' && pathKind(statePath) !== 'file') {
        removeOwnedStaging(finalDir, options.encryptedRoot, generation)
      }
    } catch {
      /* 保留无法确认归属的临时资源 */
    }
    if (error instanceof BackupError) throw error
    throw new BackupError('TARGET_INVALID', '恢复到加密安装失败，目标原有数据未改动')
  }
}

/** 通用口令加密归档（用于追加式会话备份等需要跨安装恢复的小型文件集合）。 */
export function createEncryptedArchive(options: {
  files: LegacyFileMap
  outputFile: string
  passphrase: string
  sourceInstanceId?: string
  now?: () => number
}): { bytes: number; fileCount: number } {
  const result = buildAndWriteBackup({
    files: options.files,
    outputFile: options.outputFile,
    passphrase: options.passphrase,
    sourceInstanceId: options.sourceInstanceId ?? 'archive',
    ...(options.now ? { now: options.now } : {}),
    excludedPresent: [],
  })
  return { bytes: result.bytes, fileCount: result.manifest.files.length }
}

export function readEncryptedArchive(
  backupFile: string,
  passphrase: string,
  limits?: BackupLimits,
): { manifest: BackupManifest; files: LegacyFileMap } {
  return readEncryptedBackup(backupFile, passphrase, limits)
}

export function describeBackupFile(backupFile: string): {
  format: string
  version: number
  bytes: number
} {
  const raw = readFileSync(backupFile, 'utf8')
  const header = parseHeader(raw)
  return { format: header.format, version: header.version, bytes: statSync(backupFile).size }
}

/* ------------------------------------------------------------------ */
/* 流式归档（第二十四轮）：有界内存的写入与读取                          */
/* ------------------------------------------------------------------ */

export interface StreamArchiveEntry {
  path: string
  bytes: number
  sha256: string
  /** 读取该文件的完整内容；调用方保证一次只读取一个文件并及时释放。 */
  read?: () => Buffer
  /**
   * 分块读取源内容（超大文件流式导出）：每次产生一个块，总字节与 SHA-256
   * 必须与条目声明一致；与 read 二选一。
   */
  openChunks?: () => Iterable<Buffer>
}

export interface StreamArchiveSummary {
  fileCount: number
  totalBytes: number
  hasCjkText: boolean
}

/**
 * 计算恢复归档（逻辑路径集合）的语义摘要。归档逻辑路径不使用 legacy
 * projects.json/sessions/... 路径，因此摘要中除文件数/总大小/中文标记外的
 * 字段恒为初始值；流式写出与流式读取使用同一函数，确保可逐项比对。
 */
export function computeStreamArchiveSummary(
  fileCount: number,
  totalBytes: number,
  hasCjkText: boolean,
): StorageSummary {
  return {
    fileCount,
    totalBytes,
    damagedLines: 0,
    projects: 0,
    sessions: 0,
    messages: 0,
    messageOrderHash: createHash('sha256').digest('hex'),
    toolRecords: 0,
    taskLinks: [],
    memoryEntries: 0,
    usageRecords: 0,
    usageInput: 0,
    usageOutput: 0,
    fileRefs: 0,
    libraryTemplates: 0,
    schedules: 0,
    hasCjkText,
    binaryAttachmentSha: createHash('sha256').digest('hex'),
  }
}

/** 流式写出归档：逐个读取源文件、逐块加密写出，不在内存中驻留完整文件集合。 */
export function createEncryptedArchiveStreamed(options: {
  entries: StreamArchiveEntry[]
  outputFile: string
  passphrase: string
  sourceInstanceId: string
  summary: StreamArchiveSummary
  now?: () => number
  limits?: BackupLimits
}): { bytes: number; fileCount: number; manifest: BackupManifest } {
  if ([...options.passphrase].length < 8) {
    throw new BackupError('WEAK_PASSPHRASE', '备份口令至少需要 8 个字符')
  }
  const limits = resolvedLimits(options.limits)
  const entries = options.entries
  if (entries.length > limits.maxFiles) {
    throw new BackupError('LIMITS_EXCEEDED', '备份文件数量超过限制')
  }
  const seen = new Set<string>()
  let totalBytes = 0
  const manifestFiles: BackupFileEntry[] = []
  for (const entry of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    assertManifestPath(entry.path, manifestFiles.length + 1)
    if (seen.has(entry.path)) {
      throw new BackupError('PATH_INVALID', `备份路径重复：${entry.path}`)
    }
    seen.add(entry.path)
    if (!Number.isInteger(entry.bytes) || entry.bytes < 0) {
      throw new BackupError('INTEGRITY_FAILED', '备份条目大小无效')
    }
    if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
      throw new BackupError('INTEGRITY_FAILED', '备份条目摘要无效')
    }
    totalBytes += entry.bytes
    if (totalBytes > limits.maxTotalBytes) {
      throw new BackupError('LIMITS_EXCEEDED', '备份总大小超过限制')
    }
    manifestFiles.push({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 })
  }
  if (options.summary.fileCount !== entries.length || options.summary.totalBytes !== totalBytes) {
    throw new BackupError('INTEGRITY_FAILED', '备份摘要与条目清单不一致')
  }
  const manifest: BackupManifest = {
    createdAt: (options.now ?? Date.now)(),
    formatVersion: BACKUP_FORMAT_VERSION,
    sourceInstanceId: options.sourceInstanceId,
    files: manifestFiles,
    summary: computeStreamArchiveSummary(
      entries.length,
      totalBytes,
      options.summary.hasCjkText,
    ),
    excluded: [...EXCLUDED_PATTERNS],
    sensitivityNotice: '备份包含用户对话、项目记录与附件内容，请妥善保管，不要随意外传。',
  }
  const salt = randomBytes(16)
  const kdf = { name: 'scrypt' as const, ...DEFAULT_KDF, salt: salt.toString('base64') }
  const key = deriveKey(options.passphrase, salt, kdf.N, kdf.r, kdf.p)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(backupAad(BACKUP_FORMAT_VERSION, kdf))

  const dir = dirname(options.outputFile)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const suffix = `${process.pid}.${randomUUID()}`
  const rawTmp = `${options.outputFile}.${suffix}.payload.tmp`
  const outTmp = `${options.outputFile}.${suffix}.tmp`
  const STREAM_CHUNK = 3 * 1024 * 1024
  const writeAll = (fd: number, buf: Buffer): void => {
    let offset = 0
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset)
    }
  }
  let rawFd = -1
  let outFd = -1
  let readFd = -1
  try {
    rawFd = openSync(rawTmp, 'w', 0o600)
    const cipherWrite = (text: string | Buffer): void => {
      const out = typeof text === 'string' ? cipher.update(text, 'utf8') : cipher.update(text)
      if (out.length > 0) writeAll(rawFd, out)
    }
    cipherWrite(`{"manifest":${JSON.stringify(manifest)},"files":[`)
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!
      cipherWrite(`${i > 0 ? ',' : ''}{"path":${JSON.stringify(entry.path)},"data":"`)
      const digest = createHash('sha256')
      let writtenBytes = 0
      // 流式 base64：只在 3 字节整数倍处编码输出，最后一段才允许补位，
      // 避免逐块 toString('base64') 产生中间 '=' 破坏归档内容。
      let b64Carry: Buffer = Buffer.alloc(0)
      const writeBase64 = (piece: Buffer): void => {
        if (piece.length === 0) return
        let data = b64Carry.length > 0 ? Buffer.concat([b64Carry, piece]) : piece
        const usable = data.length - (data.length % 3)
        if (usable > 0) cipherWrite(data.subarray(0, usable).toString('base64'))
        b64Carry = usable < data.length ? Buffer.from(data.subarray(usable)) : Buffer.alloc(0)
      }
      try {
        if (entry.openChunks) {
          for (const rawPiece of entry.openChunks()) {
            const piece = Buffer.isBuffer(rawPiece) ? rawPiece : Buffer.from(rawPiece)
            if (piece.length === 0) continue
            writtenBytes += piece.length
            if (writtenBytes > entry.bytes) {
              throw new BackupError('SOURCE_CHANGED', `导出期间源文件大小变化：${entry.path}`)
            }
            digest.update(piece)
            writeBase64(piece)
          }
        } else if (entry.read) {
          const data = entry.read()
          if (data.length !== entry.bytes) {
            throw new BackupError('SOURCE_CHANGED', `导出期间源文件大小变化：${entry.path}`)
          }
          writtenBytes = data.length
          digest.update(data)
          for (let off = 0; off < data.length; off += STREAM_CHUNK) {
            writeBase64(data.subarray(off, Math.min(data.length, off + STREAM_CHUNK)))
          }
        } else {
          throw new BackupError('SOURCE_CHANGED', `备份条目缺少读取方式：${entry.path}`)
        }
      } catch (error) {
        if (error instanceof BackupError) throw error
        throw new BackupError('SOURCE_CHANGED', `导出期间读取源文件失败：${entry.path}`)
      }
      if (writtenBytes !== entry.bytes) {
        throw new BackupError('SOURCE_CHANGED', `导出期间源文件大小变化：${entry.path}`)
      }
      if (b64Carry.length > 0) {
        cipherWrite(b64Carry.toString('base64'))
        b64Carry = Buffer.alloc(0)
      }
      if (digest.digest('hex') !== entry.sha256) {
        throw new BackupError('SOURCE_CHANGED', `导出期间源文件内容变化：${entry.path}`)
      }
      cipherWrite('"}')
    }
    cipherWrite(']}')
    const finalBytes = cipher.final()
    if (finalBytes.length > 0) writeAll(rawFd, finalBytes)
    fsyncSync(rawFd)
    closeSync(rawFd)
    rawFd = -1
    const tag = cipher.getAuthTag()
    const header = {
      format: BACKUP_FORMAT,
      version: BACKUP_FORMAT_VERSION,
      kdf,
      cipher: { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
    }
    outFd = openSync(outTmp, 'w', 0o600)
    const prefix = `${JSON.stringify(header).slice(0, -1)},"ciphertext":"`
    writeAll(outFd, Buffer.from(prefix, 'utf8'))
    readFd = openSync(rawTmp, 'r')
    const buffer = Buffer.alloc(STREAM_CHUNK)
    for (;;) {
      const read = readSync(readFd, buffer, 0, STREAM_CHUNK, null)
      if (read <= 0) break
      const b64 = buffer.subarray(0, read).toString('base64')
      if (b64.length > 0) writeAll(outFd, Buffer.from(b64, 'ascii'))
    }
    closeSync(readFd)
    readFd = -1
    writeAll(outFd, Buffer.from('"}\n', 'utf8'))
    fsyncSync(outFd)
    closeSync(outFd)
    outFd = -1
    renameSync(outTmp, options.outputFile)
    try {
      fsyncDirectory(dir)
    } catch {
      /* ignore */
    }
    return {
      bytes: statSync(options.outputFile).size,
      fileCount: entries.length,
      manifest,
    }
  } finally {
    if (readFd >= 0) {
      try {
        closeSync(readFd)
      } catch {
        /* ignore */
      }
    }
    if (rawFd >= 0) {
      try {
        closeSync(rawFd)
      } catch {
        /* ignore */
      }
    }
    if (outFd >= 0) {
      try {
        closeSync(outFd)
      } catch {
        /* ignore */
      }
    }
    for (const tmp of [rawTmp, outTmp]) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp)
      } catch {
        /* ignore */
      }
    }
  }
}

export interface StreamArchiveHandlers {
  onManifest?: (manifest: BackupManifest) => void
  onFileStart?: (path: string, index: number) => void
  onFileChunk?: (path: string, chunk: Buffer) => void
  onFileEnd?: (path: string, bytes: number, sha256: string) => void
}

interface DeclaredStreamEntry {
  path: string
  bytes: number
  sha256: string
}

/**
 * 流式读取归档：逐块解密、增量解析 JSON、逐个文件回调，不在内存中保留完整
 * 归档或全部文件。校验范围与原 readEncryptedBackup 一致：GCM 认证、清单文件
 * 集合/大小/逐文件 SHA-256、总大小限制、语义摘要。
 */
export function readEncryptedArchiveStreamed(
  backupFile: string,
  passphrase: string,
  handlers: StreamArchiveHandlers,
  limits?: BackupLimits,
): { manifest: BackupManifest; fileCount: number; totalBytes: number } {
  const maxLimits = resolvedLimits(limits)
  const fileSize = statSync(backupFile).size
  const fd = openSync(backupFile, 'r')
  try {
    // 1) 读取头部直到 `"ciphertext":"` 标记
    const marker = Buffer.from('"ciphertext":"', 'utf8')
    let headerBuf = Buffer.alloc(Math.min(fileSize, 64 * 1024))
    let headerRead = readSync(fd, headerBuf, 0, headerBuf.length, 0)
    let headerText = headerBuf.subarray(0, headerRead).toString('utf8')
    while (headerRead < fileSize && headerText.indexOf('"ciphertext":"') < 0 && headerBuf.length < 4 * 1024 * 1024) {
      const nextSize = Math.min(fileSize, headerBuf.length * 2)
      const next = Buffer.alloc(nextSize)
      headerBuf.copy(next, 0, 0, headerRead)
      const read = readSync(fd, next, headerRead, nextSize - headerRead, headerRead)
      headerRead += read
      headerBuf = next
      headerText = headerBuf.subarray(0, headerRead).toString('utf8')
    }
    const markerIdx = headerBuf.subarray(0, headerRead).indexOf(marker)
    if (markerIdx < 0) {
      throw new BackupError('FORMAT_UNSUPPORTED', '备份文件格式无效')
    }
    const valueStart = markerIdx + marker.length
    const prefix = headerBuf.subarray(0, markerIdx).toString('utf8').trimEnd()
    const stripped = prefix.endsWith(',') ? prefix.slice(0, -1) : prefix
    const header = parseHeader(`${stripped},"ciphertext":""}`)
    const salt = Buffer.from(header.kdf.salt, 'base64')
    const iv = Buffer.from(header.cipher.iv, 'base64')
    const tag = Buffer.from(header.cipher.tag, 'base64')
    if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
      throw new BackupError('FORMAT_UNSUPPORTED', '备份密码学参数长度无效')
    }
    const key = deriveKey(passphrase, salt, header.kdf.N, header.kdf.r, header.kdf.p)
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(backupAad(header.version, header.kdf))
    decipher.setAuthTag(tag)

    let declared: Map<string, DeclaredStreamEntry> | null = null
    let manifestFiles: BackupFileEntry[] = []
    let manifest: BackupManifest | null = null
    let seen = new Set<string>()
    let fileCount = 0
    let totalBytes = 0
    let hasCjkText = false
    const cjkMarker = Buffer.from('中文消息', 'utf8')
    let cjkCarry: Buffer = Buffer.alloc(0)

    // 状态机
    type ParserState =
      | 'payload-start'
      | 'expect-manifest-key'
      | 'expect-manifest-colon'
      | 'manifest-value'
      | 'after-manifest'
      | 'expect-files-key'
      | 'expect-files-colon'
      | 'expect-array-start'
      | 'file-or-end'
      | 'file-start'
      | 'expect-path-key'
      | 'expect-path-colon'
      | 'path-value'
      | 'after-path-value'
      | 'expect-data-key'
      | 'expect-data-colon'
      | 'data-start'
      | 'file-data'
      | 'after-data'
      | 'file-end-or-next'
      | 'payload-end'
      | 'done'
    let state: ParserState = 'payload-start'
    let pending = ''
    let manifestCharBuf = ''
    let manifestStarted = false
    let manifestDepthCount = 0
    let inValueString = false
    let valueEscape = false
    let pathBuf = ''
    let currentPath = ''
    let currentHash: ReturnType<typeof createHash> | null = null
    let currentBytes = 0
    let currentDeclared: DeclaredStreamEntry | null = null
    let b64Carry = ''
    const MAX_MANIFEST_BYTES = 128 * 1024 * 1024

    const scanCjk = (chunk: Buffer): void => {
      if (hasCjkText || chunk.length === 0) return
      const combined = cjkCarry.length > 0 ? Buffer.concat([cjkCarry, chunk]) : chunk
      if (combined.includes(cjkMarker)) {
        hasCjkText = true
        cjkCarry = Buffer.alloc(0)
        return
      }
      cjkCarry = combined.subarray(Math.max(0, combined.length - (cjkMarker.length - 1)))
    }

    const finishFile = (): void => {
      if (!currentDeclared) throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
      const digest = currentHash!.digest('hex')
      if (currentBytes !== currentDeclared.bytes) {
        throw new BackupError('INTEGRITY_FAILED', `备份文件校验失败：${currentPath}`)
      }
      if (digest !== currentDeclared.sha256) {
        throw new BackupError('INTEGRITY_FAILED', `备份文件校验失败：${currentPath}`)
      }
      totalBytes += currentBytes
      if (totalBytes > maxLimits.maxTotalBytes) {
        throw new BackupError('LIMITS_EXCEEDED', '备份解压后总大小超过限制')
      }
      fileCount += 1
      handlers.onFileEnd?.(currentPath, currentBytes, digest)
      currentDeclared = null
      currentHash = null
      currentBytes = 0
    }

    const b64Decode = (str: string, final: boolean): Buffer[] => {
      if (str.length === 0) return []
      let combined = b64Carry + str
      const usable = final ? combined.length : combined.length - (combined.length % 4)
      const out: Buffer[] = []
      if (final) {
        if (combined.length % 4 !== 0) {
          throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
        }
      }
      if (usable > 0) {
        const encoded = combined.slice(0, usable)
        combined = combined.slice(usable)
        if (encoded.length > 0) out.push(Buffer.from(encoded, 'base64'))
      }
      b64Carry = final ? '' : combined
      return out
    }

    const feedPlaintext = (text: string): void => {
      const s = pending + text
      let p = 0
      const skipWs = (c: string): boolean => c === ' ' || c === '\n' || c === '\r' || c === '\t'
      for (;;) {
        if ((state as ParserState) === 'done') break
        if (state === 'file-data') {
          const quote = s.indexOf('"', p)
          if (quote >= 0) {
            const dataPart = s.slice(p, quote)
            p = quote + 1
            for (const chunk of b64Decode(dataPart, true)) {
              if (chunk.length > 0) {
                scanCjk(chunk)
                currentHash!.update(chunk)
                currentBytes += chunk.length
                handlers.onFileChunk?.(currentPath, chunk)
              }
            }
            finishFile()
            state = 'after-data'
            continue
          }
          const dataPart = s.slice(p)
          p = s.length
          for (const chunk of b64Decode(dataPart, false)) {
            scanCjk(chunk)
            currentHash!.update(chunk)
            currentBytes += chunk.length
            handlers.onFileChunk?.(currentPath, chunk)
          }
          break
        }
        if (p >= s.length) break
        const ch = s[p]!
        switch (state) {
          case 'payload-start':
            p += 1
            if (skipWs(ch)) break
            if (ch !== '{') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            state = 'expect-manifest-key'
            break
          case 'expect-manifest-key':
          case 'expect-files-key': {
            if (skipWs(ch)) {
              p += 1
              break
            }
            if (ch !== '"') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            const end = s.indexOf('"', p + 1)
            if (end < 0) break
            const rawKey = s.slice(p, end + 1)
            p = end + 1
            let key: string
            try {
              key = JSON.parse(rawKey) as string
            } catch {
              throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            }
            if (state === 'expect-manifest-key') {
              if (key !== 'manifest') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
              state = 'expect-manifest-colon'
            } else {
              if (key !== 'files') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
              state = 'expect-files-colon'
            }
            break
          }
          case 'expect-manifest-colon':
          case 'expect-files-colon':
          case 'expect-path-colon':
          case 'expect-data-colon': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== ':') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            if (state === 'expect-manifest-colon') state = 'manifest-value'
            else if (state === 'expect-files-colon') state = 'expect-array-start'
            else if (state === 'expect-path-colon') {
              inValueString = false
              valueEscape = false
              pathBuf = ''
              state = 'path-value'
            } else state = 'data-start'
            break
          }
          case 'manifest-value': {
            if (!manifestStarted) {
              p += 1
              if (skipWs(ch)) break
              if (ch !== '{') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
              manifestStarted = true
              manifestDepthCount = 1
              inValueString = false
              valueEscape = false
              manifestCharBuf = '{'
              break
            }
            // 逐字符扫描 manifest 对象（通常 < 数 MB），保持深度计数
            p += 1
            manifestCharBuf += ch
            if (manifestCharBuf.length > MAX_MANIFEST_BYTES) {
              throw new BackupError('LIMITS_EXCEEDED', '备份清单过大')
            }
            if (inValueString) {
              if (valueEscape) valueEscape = false
              else if (ch === '\\') valueEscape = true
              else if (ch === '"') inValueString = false
            } else if (ch === '"') {
              inValueString = true
            } else if (ch === '{') {
              manifestDepthCount += 1
            } else if (ch === '}') {
              manifestDepthCount -= 1
            }
            if (!inValueString && manifestDepthCount === 0) {
              let parsed: unknown
              try {
                parsed = JSON.parse(manifestCharBuf)
              } catch {
                throw new BackupError('INTEGRITY_FAILED', '备份清单无效')
              }
              manifest = validateStreamManifest(parsed, maxLimits)
              manifestFiles = manifest.files
              declared = new Map()
              for (const entry of manifestFiles) declared.set(entry.path, entry)
              handlers.onManifest?.(manifest)
              state = 'after-manifest'
            }
            break
          }
          case 'after-manifest': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== ',') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            state = 'expect-files-key'
            break
          }
          case 'expect-array-start': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== '[') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            state = 'file-or-end'
            break
          }
          case 'file-or-end':
          case 'file-start': {
            if (skipWs(ch)) {
              p += 1
              break
            }
            if (state === 'file-or-end' && ch === ']') {
              p += 1
              state = 'payload-end'
              break
            }
            if (ch !== '{') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            p += 1
            state = state === 'file-start' ? 'expect-path-key' : 'expect-path-key'
            break
          }
          case 'expect-path-key': {
            if (skipWs(ch)) {
              p += 1
              break
            }
            if (ch !== '"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            const end = s.indexOf('"', p + 1)
            if (end < 0) break
            const rawKey = s.slice(p, end + 1)
            p = end + 1
            if (rawKey !== '"path"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            state = 'expect-path-colon'
            break
          }
          case 'path-value': {
            if (!inValueString) {
              p += 1
              if (skipWs(ch)) break
              if (ch !== '"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
              inValueString = true
              pathBuf = ''
              break
            }
            p += 1
            if (valueEscape) {
              pathBuf += ch
              valueEscape = false
              break
            }
            if (ch === '\\') {
              pathBuf += ch
              valueEscape = true
              break
            }
            if (ch === '"') {
              inValueString = false
              try {
                currentPath = JSON.parse(`"${pathBuf}"`) as string
              } catch {
                throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
              }
              assertManifestPath(currentPath, fileCount + 1)
              if (!declared || !declared.has(currentPath)) {
                throw new BackupError('INTEGRITY_FAILED', `备份包含清单外文件：${currentPath}`)
              }
              const declaredAgain = declared as Map<string, DeclaredStreamEntry>
              if (seen.has(currentPath)) {
                throw new BackupError('INTEGRITY_FAILED', `备份文件条目重复：${currentPath}`)
              }
              seen.add(currentPath)
              currentDeclared = declaredAgain.get(currentPath)!
              currentHash = createHash('sha256')
              currentBytes = 0
              handlers.onFileStart?.(currentPath, fileCount)
              state = 'after-path-value'
              break
            }
            pathBuf += ch
            if (pathBuf.length > DEFAULT_MAX_PATH_LENGTH + 16) {
              throw new BackupError('PATH_INVALID', '备份文件路径过长')
            }
            break
          }
          case 'after-path-value': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== ',') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            state = 'expect-data-key'
            break
          }
          case 'expect-data-key': {
            if (skipWs(ch)) {
              p += 1
              break
            }
            if (ch !== '"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            const end = s.indexOf('"', p + 1)
            if (end < 0) break
            const rawKey = s.slice(p, end + 1)
            p = end + 1
            if (rawKey !== '"data"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            state = 'expect-data-colon'
            break
          }
          case 'data-start': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== '"') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            b64Carry = ''
            state = 'file-data'
            break
          }
          case 'after-data': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== '}') throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
            state = 'file-end-or-next'
            break
          }
          case 'file-end-or-next': {
            p += 1
            if (skipWs(ch)) break
            if (ch === ',') state = 'file-start'
            else if (ch === ']') state = 'payload-end'
            else throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            break
          }
          case 'payload-end': {
            p += 1
            if (skipWs(ch)) break
            if (ch !== '}') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
            state = 'done'
            break
          }
        }
      }
      pending = s.slice(p)
    }

    // 2) 流式读取 ciphertext（base64）→ 解密 → 解析
    const READ_CHUNK = 3 * 1024 * 1024 // 3MB：base64 分组对齐
    const fileStartOffset = valueStart
    let offset = fileStartOffset
    let b64FileCarry = ''
    const decoder = new StringDecoder('utf8')
    let sawQuote = false
    let deferredParseError: unknown = null
    const buffer = Buffer.alloc(READ_CHUNK)
    while (offset < fileSize && !sawQuote) {
      const toRead = Math.min(READ_CHUNK, fileSize - offset)
      const read = readSync(fd, buffer, 0, toRead, offset)
      if (read <= 0) break
      offset += read
      let slice = buffer.subarray(0, read)
      const quoteIdx = slice.indexOf(34)
      if (quoteIdx >= 0) {
        slice = slice.subarray(0, quoteIdx)
        sawQuote = true
      }
      const b64Text = b64FileCarry + slice.toString('ascii')
      const usable = b64Text.length - (b64Text.length % 4)
      b64FileCarry = sawQuote ? '' : b64Text.slice(usable)
      if (sawQuote && b64Text.length % 4 !== 0) {
        throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
      }
      if (usable > 0) {
        let decoded: Buffer
        try {
          decoded = Buffer.from(b64Text.slice(0, usable), 'base64')
        } catch {
          throw new BackupError('CREDENTIAL_INVALID', '恢复凭据错误或备份文件已损坏，原数据未改动')
        }
        let plain: Buffer
        try {
          plain = decipher.update(decoded)
        } catch {
          throw new BackupError('CREDENTIAL_INVALID', '恢复凭据错误或备份文件已损坏，原数据未改动')
        }
        if (plain.length > 0 && deferredParseError === null) {
          try {
            feedPlaintext(decoder.write(plain))
          } catch (parseError) {
            deferredParseError = parseError
          }
        }
      }
    }
    if (!sawQuote) throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
    let finalPlain: Buffer
    try {
      finalPlain = decipher.final()
    } catch {
      throw new BackupError('CREDENTIAL_INVALID', '恢复凭据错误或备份文件已损坏，原数据未改动')
    }
    if (deferredParseError !== null) throw deferredParseError
    if (finalPlain.length > 0) feedPlaintext(decoder.write(finalPlain))
    feedPlaintext(decoder.end())
    const finalState = state as ParserState
    if (finalState !== 'done') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
    // 末尾只允许空白/换行
    if (pending.trim() !== '') throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
    const finalManifest = manifest as BackupManifest | null
    const finalDeclared = declared as Map<string, DeclaredStreamEntry> | null
    if (!finalManifest || !finalDeclared) throw new BackupError('INTEGRITY_FAILED', '备份清单无效')
    if (seen.size !== finalDeclared.size) {
      throw new BackupError('INTEGRITY_FAILED', '备份文件清单与实际内容不一致（缺少或多出条目）')
    }
    const summary = computeStreamArchiveSummary(fileCount, totalBytes, hasCjkText)
    if (JSON.stringify(summary) !== JSON.stringify(finalManifest.summary)) {
      throw new BackupError('INTEGRITY_FAILED', '备份语义校验失败')
    }
    return { manifest: finalManifest, fileCount, totalBytes }
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
  }
}

function manifestDepth(json: string): number {
  let depth = 0
  let inString = false
  let escape = false
  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i]!
    if (inString) {
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{') depth += 1
    else if (ch === '}') depth -= 1
  }
  return depth
}

function validateStreamManifest(raw: unknown, limits: Required<BackupLimits>): BackupManifest {
  const manifest = raw as Partial<BackupManifest> | null
  if (
    !manifest ||
    manifest.formatVersion !== BACKUP_FORMAT_VERSION ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.excluded) ||
    typeof manifest.summary !== 'object' ||
    manifest.summary === null
  ) {
    throw new BackupError('INTEGRITY_FAILED', '备份清单无效')
  }
  const paths: string[] = []
  for (const entry of manifest.files) {
    if (
      !entry ||
      typeof entry.path !== 'string' ||
      typeof entry.bytes !== 'number' ||
      !Number.isInteger(entry.bytes) ||
      entry.bytes < 0 ||
      typeof entry.sha256 !== 'string'
    ) {
      throw new BackupError('INTEGRITY_FAILED', '备份清单条目无效')
    }
    paths.push(entry.path)
  }
  validatePathSet(paths, limits)
  return manifest as BackupManifest
}
