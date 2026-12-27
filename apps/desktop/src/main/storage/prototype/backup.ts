import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  readFilesRecursive,
  summarizeFileMap,
  type LegacyFileMap,
  type StorageSummary,
} from './synthetic'


/**
 * 用户主动导出的可迁移加密备份原型（M9 第一阶段）。
 *
 * 与「同设备本地自动备份」的区别：
 * - 该备份不依赖原设备的系统钥匙串：用用户口令经 scrypt 派生独立密钥，
 *   换电脑/重装/系统钥匙串不可用时也能恢复；
 * - 但口令丢失后无法恢复——这是有意的设计（不把恢复能力绑定在旧设备上）；
 * - 默认不打包 API Key、系统凭据与远程配对信息（见 EXCLUDED_PATTERNS），
 *   恢复后这些项需要用户重新授权；
 * - 文件格式带明确版本；口令错误、密文被篡改、版本不支持都给出明确错误，
 *   且不会修改现有目录。
 */

export const BACKUP_FORMAT = 'nioma-backup'
export const BACKUP_FORMAT_VERSION = 1
const BACKUP_MAGIC = 'NIOMA-BACKUP'
/** 默认 scrypt 成本参数（N=2^15, r=8, p=1 ≈ 32 MiB 内存）。 */
const DEFAULT_KDF = { N: 32768, r: 8, p: 1 } as const
const MAX_KDF_N = 1 << 20

export type BackupErrorCode =
  | 'FORMAT_UNSUPPORTED'
  | 'VERSION_UNSUPPORTED'
  | 'CREDENTIAL_INVALID'
  | 'INTEGRITY_FAILED'
  | 'RESTORE_CONFLICT'
  | 'WEAK_PASSPHRASE'
  | 'TARGET_INVALID'

export class BackupError extends Error {
  readonly code: BackupErrorCode
  constructor(code: BackupErrorCode, message: string) {
    super(message)
    this.name = 'BackupError'
    this.code = code
  }
}

/** 备份包含的可迁移用户数据（按路径前缀/精确文件名）。 */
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

/**
 * 默认排除项：凭据、系统保护密钥、远程配对/身份、MCP 环境变量、外部接管令牌。
 * 恢复后需要用户重新填写或重新授权。
 */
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
  /** 提示：备份包含用户对话与项目内容，属于敏感文件。 */
  sensitivityNotice: string
}

interface BackupHeader {
  format: string
  version: number
  kdf: { name: 'scrypt'; N: number; r: number; p: number; salt: string }
  cipher: { alg: 'aes-256-gcm'; iv: string; tag: string }
  ciphertext: string
}

export interface CreateBackupOptions {
  sourceDir: string
  outputFile: string
  passphrase: string
  /** 原安装实例标识（仅记录在备份清单中，不参与恢复密钥派生）。 */
  sourceInstanceId: string
  now?: () => number
  /** 备份紧凑 JSON（便于比较体积）；默认 false。 */
}

export interface RestoreOptions {
  backupFile: string
  targetDir: string
  passphrase: string
  now?: () => number
}

export interface RestoreResult {
  manifest: BackupManifest
  summary: StorageSummary
  restoredFiles: string[]
  targetDir: string
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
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

/** 按白名单收集可迁移备份文件（不读取被排除的凭据文件内容）。 */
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

export function createEncryptedBackup(options: CreateBackupOptions): {
  manifest: BackupManifest
  bytes: number
} {
  if ([...options.passphrase].length < 8) {
    throw new BackupError('WEAK_PASSPHRASE', '备份口令至少需要 8 个字符')
  }
  const files = collectBackupFiles(options.sourceDir)
  const manifestFiles: BackupFileEntry[] = []
  const payloadFiles: Array<{ path: string; data: string }> = []
  for (const rel of Object.keys(files).sort()) {
    const data = files[rel]!
    manifestFiles.push({ path: rel, bytes: data.length, sha256: sha256(data) })
    payloadFiles.push({ path: rel, data: data.toString('base64') })
  }
  const manifest: BackupManifest = {
    createdAt: (options.now ?? Date.now)(),
    formatVersion: BACKUP_FORMAT_VERSION,
    sourceInstanceId: options.sourceInstanceId,
    files: manifestFiles,
    summary: summarizeFileMap(files),
    excluded: [...EXCLUDED_PATTERNS],
    sensitivityNotice: '备份包含用户对话、项目记录与附件内容，请妥善保管，不要随意外传。',
  }
  const payload = JSON.stringify({ manifest, files: payloadFiles })
  const salt = randomBytes(16)
  const kdf = { name: 'scrypt' as const, ...DEFAULT_KDF, salt: salt.toString('base64') }
  const key = deriveKey(options.passphrase, salt, kdf.N, kdf.r, kdf.p)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(backupAad(BACKUP_FORMAT_VERSION, kdf))
  const ct = Buffer.concat([cipher.update(Buffer.from(payload, 'utf8')), cipher.final()])
  const tag = cipher.getAuthTag()
  const header: BackupHeader = {
    format: BACKUP_FORMAT,
    version: BACKUP_FORMAT_VERSION,
    kdf,
    cipher: { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
    ciphertext: ct.toString('base64'),
  }
  const serialized = `${JSON.stringify(header)}\n`
  mkdirSync(dirname(options.outputFile), { recursive: true, mode: 0o700 })
  const tmp = `${options.outputFile}.${process.pid}.tmp`
  writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, options.outputFile)
  return { manifest, bytes: Buffer.byteLength(serialized, 'utf8') }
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

/** 解密并完整校验备份内容（不写入任何目标目录）。 */
export function readEncryptedBackup(
  backupFile: string,
  passphrase: string,
): { manifest: BackupManifest; files: LegacyFileMap } {
  const raw = readFileSync(backupFile, 'utf8')
  const header = parseHeader(raw)
  const salt = Buffer.from(header.kdf.salt, 'base64')
  const iv = Buffer.from(header.cipher.iv, 'base64')
  const tag = Buffer.from(header.cipher.tag, 'base64')
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16) {
    throw new BackupError('FORMAT_UNSUPPORTED', '备份密码学参数长度无效')
  }
  const key = deriveKey(passphrase, salt, header.kdf.N, header.kdf.r, header.kdf.p)
  let payloadText: string
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(backupAad(header.version, header.kdf))
    decipher.setAuthTag(tag)
    payloadText = Buffer.concat([
      decipher.update(Buffer.from(header.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  } catch {
    throw new BackupError(
      'CREDENTIAL_INVALID',
      '恢复凭据错误或备份文件已损坏，原数据未改动',
    )
  }
  let parsed: { manifest?: Partial<BackupManifest>; files?: Array<{ path?: unknown; data?: unknown }> }
  try {
    parsed = JSON.parse(payloadText) as typeof parsed
  } catch {
    throw new BackupError('INTEGRITY_FAILED', '备份内容校验失败')
  }
  const manifest = parsed.manifest
  if (
    !manifest ||
    manifest.formatVersion !== BACKUP_FORMAT_VERSION ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(parsed.files)
  ) {
    throw new BackupError('INTEGRITY_FAILED', '备份清单无效')
  }
  const files: LegacyFileMap = {}
  for (const entry of parsed.files) {
    if (typeof entry.path !== 'string' || typeof entry.data !== 'string') {
      throw new BackupError('INTEGRITY_FAILED', '备份文件条目无效')
    }
    const rel = entry.path
    if (rel.startsWith('/') || rel.includes('..') || rel.includes('\\')) {
      throw new BackupError('INTEGRITY_FAILED', '备份包含非法路径')
    }
    files[rel] = Buffer.from(entry.data, 'base64')
  }
  const declared = new Map(manifest.files.map((entry) => [entry.path, entry]))
  if (declared.size !== Object.keys(files).length) {
    throw new BackupError('INTEGRITY_FAILED', '备份文件清单与实际内容不一致')
  }
  for (const [rel, data] of Object.entries(files)) {
    const entry = declared.get(rel)
    if (!entry || entry.bytes !== data.length || entry.sha256 !== sha256(data)) {
      throw new BackupError('INTEGRITY_FAILED', `备份文件校验失败：${rel}`)
    }
  }
  const summary = summarizeFileMap(files)
  if (JSON.stringify(summary) !== JSON.stringify(manifest.summary)) {
    throw new BackupError('INTEGRITY_FAILED', '备份语义校验失败')
  }
  return { manifest: manifest as BackupManifest, files }
}

/**
 * 恢复到目标目录：要求目标目录不存在或为空，先写入独立暂存目录并校验，
 * 最后原子改名。不会删除或覆盖已有安装数据；恢复失败不留下半截目标。
 */
export function restoreEncryptedBackup(options: RestoreOptions): RestoreResult {
  const targetDir = resolve(options.targetDir)
  if (existsSync(targetDir)) {
    const entries = readdirSync(targetDir)
    if (entries.length > 0) {
      throw new BackupError(
        'RESTORE_CONFLICT',
        '目标目录已有数据，拒绝覆盖（请先备份并清空，或恢复到新的空白目录）',
      )
    }
  }
  const { manifest, files } = readEncryptedBackup(options.backupFile, options.passphrase)
  const staging = `${targetDir}.restore-tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    for (const rel of Object.keys(files).sort()) {
      const full = join(staging, rel)
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
      writeFileSync(full, files[rel]!, { mode: 0o600 })
    }
    // 回读暂存目录校验完整性，通过后再切换。
    const written = readFilesRecursive(staging)
    const summary = summarizeFileMap(written)
    if (JSON.stringify(summary) !== JSON.stringify(manifest.summary)) {
      throw new BackupError('INTEGRITY_FAILED', '恢复后的数据摘要与原备份不一致')
    }
    for (const entry of manifest.files) {
      const data = written[entry.path]
      if (!data || data.length !== entry.bytes || sha256(data) !== entry.sha256) {
        throw new BackupError('INTEGRITY_FAILED', `恢复后文件校验失败：${entry.path}`)
      }
    }
    if (existsSync(targetDir)) rmSync(targetDir, { recursive: true, force: true })
    renameSync(staging, targetDir)
    return {
      manifest,
      summary,
      restoredFiles: manifest.files.map((entry) => entry.path),
      targetDir,
    }
  } catch (error) {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
    if (error instanceof BackupError) throw error
    throw new BackupError('TARGET_INVALID', '恢复写入失败，原数据未改动')
  }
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
