/**
 * 事务归属清单与安全清理（第二十七轮）。
 *
 * 解决第二十六轮两个已独立复现的 P0 数据误删：
 * - 迁移完成后清理旧明文时用递归删除业务根目录（sessions/skills/backups/...）误删迁移后新增文件；
 * - 回滚未完成迁移时用递归删除整个 encrypted-experiment 目录误删并发新增的无关文件。
 *
 * 设计原则（复用第二十四轮恢复事务的安全归属思路，不新增第二套存储体系）：
 * - 只有被**当前事务清单**记录、且在删除前重新校验通过与创建时一致的普通文件才允许删除；
 * - 不以目录路径、文件名或字符串前缀判断归属；路径必须是清单内安全相对路径，
 *   且从根到目标的每一级都不能是符号链接；
 * - 清单外的文件（迁移后新增、其他模块写入、无法识别）一律保留并报告；
 * - 内容/身份发生变化的文件一律保留并报告；控制文件（事务独占的 keys/state/门禁）
 *   标记为 mutable，仅在明确允许时清理；
 * - 目录仅在清单记录过（属于本次事务）且**实际为空**时才用非递归 rmdir 回收；
 * - 不提供「递归删除业务目录」入口；部分成功/失败如实返回，可安全重复执行（幂等）。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  assertSafeRelativePath,
  pathKind,
  resolveInside,
  writeJsonAtomicDurable,
} from './prototype/durable-fs.ts'

export const OWNERSHIP_MANIFEST_FORMAT = 'nioma-transaction-ownership' as const
export const OWNERSHIP_MANIFEST_VERSION = 2 as const
export const OWNERSHIP_MANIFEST_FILE = 'migration-ownership.json'

export type OwnershipRoot = 'source' | 'target'
export type OwnershipEntryKind = 'file' | 'directory'
/**
 * - control：事务独占的控制数据（密钥目录、storage-state、迁移门禁），允许在事务内变化；
 * - migrated-data：迁移写入的业务数据或已核实被迁移覆盖的旧明文业务文件。
 */
export type OwnershipCategory = 'control' | 'migrated-data'

export interface OwnershipEntry {
  root: OwnershipRoot
  /** 相对事务根的 POSIX 路径；绝不使用绝对路径。 */
  rel: string
  kind: OwnershipEntryKind
  category: OwnershipCategory
  bytes?: number
  /** 文件内容完整性信息（普通文件且非 mutable 时必填）。 */
  sha256?: string
  /** 创建时文件身份（dev:ino），用于识别「删除后同名重建」与原子替换。 */
  identity?: string
  /** 控制文件允许在事务内变化，不要求清理时内容一致。 */
  mutable?: boolean
  /** 已纳入本次迁移。 */
  migrated?: boolean
  /** 迁移回读验证通过。 */
  verified?: boolean
  recordedAt: number
}

export interface OwnershipScope {
  root: OwnershipRoot
  /** 目录相对路径；`''` 表示事务根自身。 */
  rel: string
}

export interface TransactionOwnershipManifest {
  format: typeof OWNERSHIP_MANIFEST_FORMAT
  version: typeof OWNERSHIP_MANIFEST_VERSION
  transactionId: string
  installationId: string
  storageGeneration: number | null
  /** 归属来源：v2 起清单只接受「实际写入注册」（write-registered），不接受目录扫描认领。 */
  provenance: 'write-registered'
  operation: 'plaintext-to-encrypted-migration'
  sourceRoot: string
  targetRoot: string
  createdAt: number
  updatedAt: number
  completedAt?: number
  scopes: OwnershipScope[]
  entries: OwnershipEntry[]
}

export type OwnershipManifestReadResult =
  | { kind: 'ok'; manifest: TransactionOwnershipManifest }
  | { kind: 'absent' }
  | { kind: 'corrupt'; message: string }

export function ownershipManifestPath(configDir: string): string {
  return join(resolve(configDir), 'data-security', OWNERSHIP_MANIFEST_FILE)
}

const SHA256_RE = /^[0-9a-f]{64}$/

function validateEntry(raw: unknown, index: number): OwnershipEntry | string {
  if (!raw || typeof raw !== 'object') return `entries[${index}] 不是对象`
  const entry = raw as Partial<OwnershipEntry>
  if (entry.root !== 'source' && entry.root !== 'target') return `entries[${index}] 归属根无效`
  try {
    assertSafeRelativePath(entry.rel)
  } catch (error) {
    return `entries[${index}] 路径无效：${error instanceof Error ? error.message : String(error)}`
  }
  if (entry.kind !== 'file' && entry.kind !== 'directory') return `entries[${index}] 类型无效`
  if (entry.category !== 'control' && entry.category !== 'migrated-data') {
    return `entries[${index}] 分类无效`
  }
  if (entry.category === 'migrated-data' && entry.mutable === true) {
    return `entries[${index}] migrated-data 条目不允许标记为可变`
  }
  if (entry.kind === 'file' && entry.category === 'migrated-data') {
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      return `entries[${index}] 缺少有效内容哈希`
    }
  }
  // 控制文件同样必须带文件身份（dev:ino），不允许 mutable 绕过身份校验。
  if (entry.kind === 'file') {
    if (typeof entry.identity !== 'string' || entry.identity.length === 0) {
      return `entries[${index}] 缺少文件身份`
    }
  }
  if (typeof entry.recordedAt !== 'number' || !Number.isFinite(entry.recordedAt)) {
    return `entries[${index}] 缺少记录时间`
  }
  const out: OwnershipEntry = {
    root: entry.root,
    rel: entry.rel as string,
    kind: entry.kind,
    category: entry.category,
    recordedAt: entry.recordedAt,
  }
  if (typeof entry.bytes === 'number' && Number.isFinite(entry.bytes) && entry.bytes >= 0) {
    out.bytes = entry.bytes
  }
  if (typeof entry.sha256 === 'string') out.sha256 = entry.sha256
  if (typeof entry.identity === 'string' && entry.identity.length > 0) out.identity = entry.identity
  if (entry.mutable === true) out.mutable = true
  out.migrated = entry.migrated === true
  out.verified = entry.verified === true
  return out
}

export function validateOwnershipManifest(
  raw: unknown,
): { ok: true; manifest: TransactionOwnershipManifest } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, message: '归属清单不是对象' }
  const value = raw as Partial<TransactionOwnershipManifest>
  if (value.format !== OWNERSHIP_MANIFEST_FORMAT) return { ok: false, message: '归属清单格式标识不匹配' }
  if (value.version !== OWNERSHIP_MANIFEST_VERSION) {
    return {
      ok: false,
      message: `归属清单版本不支持（仅接受 v${OWNERSHIP_MANIFEST_VERSION} 写入注册清单，旧版扫描清单拒绝用于删除）`,
    }
  }
  if (value.provenance !== 'write-registered') {
    return { ok: false, message: '归属清单缺少写入注册来源标记（provenance）' }
  }
  if (typeof value.transactionId !== 'string' || !value.transactionId) {
    return { ok: false, message: '归属清单缺少事务编号' }
  }
  if (typeof value.installationId !== 'string' || !value.installationId) {
    return { ok: false, message: '归属清单缺少安装实例标识' }
  }
  if (typeof value.sourceRoot !== 'string' || typeof value.targetRoot !== 'string') {
    return { ok: false, message: '归属清单缺少事务根' }
  }
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') {
    return { ok: false, message: '归属清单缺少时间戳' }
  }
  if (!Array.isArray(value.entries)) return { ok: false, message: '归属清单缺少文件条目' }
  if (!Array.isArray(value.scopes)) return { ok: false, message: '归属清单缺少扫描范围' }
  const entries: OwnershipEntry[] = []
  for (let i = 0; i < value.entries.length; i += 1) {
    const parsed = validateEntry(value.entries[i], i)
    if (typeof parsed === 'string') return { ok: false, message: parsed }
    entries.push(parsed)
  }
  const scopes: OwnershipScope[] = []
  for (const scope of value.scopes) {
    if (!scope || typeof scope !== 'object') return { ok: false, message: '扫描范围条目无效' }
    const item = scope as Partial<OwnershipScope>
    if (item.root !== 'source' && item.root !== 'target') return { ok: false, message: '扫描范围归属根无效' }
    if (typeof item.rel !== 'string') return { ok: false, message: '扫描范围路径无效' }
    if (item.rel !== '') {
      try {
        assertSafeRelativePath(item.rel)
      } catch {
        return { ok: false, message: '扫描范围路径无效' }
      }
    }
    scopes.push({ root: item.root, rel: item.rel })
  }
  return {
    ok: true,
    manifest: {
      format: OWNERSHIP_MANIFEST_FORMAT,
      version: OWNERSHIP_MANIFEST_VERSION,
      transactionId: value.transactionId,
      installationId: value.installationId,
      storageGeneration:
        typeof value.storageGeneration === 'number' && Number.isFinite(value.storageGeneration)
          ? value.storageGeneration
          : null,
      provenance: 'write-registered',
      operation: 'plaintext-to-encrypted-migration',
      sourceRoot: value.sourceRoot,
      targetRoot: value.targetRoot,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      ...(typeof value.completedAt === 'number' ? { completedAt: value.completedAt } : {}),
      scopes,
      entries,
    },
  }
}

export function readOwnershipManifest(configDir: string): OwnershipManifestReadResult {
  const path = ownershipManifestPath(configDir)
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'absent' }
    return {
      kind: 'corrupt',
      message: `无法读取归属清单：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { kind: 'corrupt', message: '归属清单 JSON 损坏' }
  }
  const validated = validateOwnershipManifest(parsed)
  if (!validated.ok) return { kind: 'corrupt', message: validated.message }
  return { kind: 'ok', manifest: validated.manifest }
}

export function writeOwnershipManifest(
  configDir: string,
  manifest: TransactionOwnershipManifest,
): void {
  writeJsonAtomicDurable(ownershipManifestPath(configDir), manifest)
}

export function fileSha256(abs: string): string {
  return createHash('sha256').update(readFileSync(abs)).digest('hex')
}

export interface FileFingerprint {
  sha256: string
  bytes: number
  identity: string
}

export function fingerprintFile(abs: string): FileFingerprint | null {
  try {
    if (pathKind(abs) !== 'file') return null
    const st = lstatSync(abs)
    return { sha256: fileSha256(abs), bytes: st.size, identity: `${st.dev}:${st.ino}` }
  } catch {
    return null
  }
}

/**
 * 校验「根 → 目标相对路径」：每级路径段都必须是非符号链接的真实目录/文件，
 * 最终目标本身也不能是符号链接。任何异常都返回 null（调用方一律视为不可清理）。
 */
export function resolveOwnedPath(rootDir: string, rel: string): string | null {
  let abs: string
  try {
    abs = resolveInside(rootDir, rel)
  } catch {
    return null
  }
  // 根自身不能是符号链接。
  if (!isRealDirectory(rootDir)) return null
  const segments = rel.split('/')
  let current = resolve(rootDir)
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!)
    let kind
    try {
      kind = pathKind(current)
    } catch {
      return null
    }
    if (kind === 'missing') return null
    if (kind === 'symlink') return null
    const isLast = i === segments.length - 1
    if (!isLast && kind !== 'directory') return null
    if (isLast && (kind === 'file' || kind === 'directory')) return abs
  }
  return null
}

function isRealDirectory(dir: string): boolean {
  try {
    const st = lstatSync(dir)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

export type CleanupRetainReason =
  | 'unrecognized'
  | 'changed'
  | 'not-verified'
  | 'ownership-conflict'
  | 'type-changed'
  | 'not-eligible'
  | 'delete-failed'
  | 'scope-unsafe'

export interface CleanupRetainedEntry {
  root: OwnershipRoot
  rel: string
  reason: CleanupRetainReason
  detail?: string
}

export interface OwnedCleanupOptions {
  rootDir: string
  manifest: TransactionOwnershipManifest
  rootKind: OwnershipRoot
  /** 是否允许清理 control 类（事务独占控制文件）。rollback 允许，旧明文清理不允许。 */
  allowControl: boolean
  /** migrated-data 条目是否必须标记 verified 才可清理。 */
  requireVerified: boolean
  /** 回收清单记录过且实际为空的目录。 */
  pruneEmptyDirs: boolean
  /** 根目录在完全清空后是否用非递归 rmdir 回收（仅回滚目标根使用）。 */
  removeRootWhenEmpty?: boolean
  /** 只读预检模式：不删除任何文件，removed/bytesFreed 为「将会清理」的统计。 */
  dryRun?: boolean
  hooks?: {
    /** 删除前钩子：返回 skip 则保留并报告。 */
    beforeDelete?: (abs: string, rel: string) => { skip: CleanupRetainReason; detail?: string } | void
    unlink?: (abs: string) => void
    rmdir?: (abs: string) => void
  }
}

export interface OwnedCleanupResult {
  rootKind: OwnershipRoot
  rootDir: string
  dryRun: boolean
  removed: string[]
  retained: CleanupRetainedEntry[]
  directoriesRemoved: string[]
  rootRemoved: boolean
  bytesFreed: number
  errors: Array<{ rel: string; code: string; message: string }>
  /** 清单范围内除已删除内容外没有残留（可视为完整完成）。 */
  complete: boolean
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' ? code : 'ERROR'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 事务归属驱动的安全清理：只删除清单记录、身份与内容复核一致的普通文件；
 * 其余一律保留并报告。绝不递归删除目录。
 */
export function cleanupOwnedEntries(options: OwnedCleanupOptions): OwnedCleanupResult {
  const rootDir = resolve(options.rootDir)
  const rootKind = options.rootKind
  const manifest = options.manifest
  const unlink = options.hooks?.unlink ?? ((abs: string) => unlinkSync(abs))
  const rmdir = options.hooks?.rmdir ?? ((abs: string) => rmdirSync(abs))
  const dryRun = options.dryRun === true
  const result: OwnedCleanupResult = {
    rootKind,
    rootDir,
    dryRun,
    removed: [],
    retained: [],
    directoriesRemoved: [],
    rootRemoved: false,
    bytesFreed: 0,
    errors: [],
    complete: false,
  }
  if (!isRealDirectory(rootDir)) {
    // 目标根不存在：没有可清理内容（重复执行的正常状态）。
    result.complete = true
    return result
  }
  const entriesByRel = new Map<string, OwnershipEntry>()
  for (const entry of manifest.entries) {
    if (entry.root !== rootKind) continue
    entriesByRel.set(entry.rel, entry)
  }
  const scopes = manifest.scopes.filter((scope) => scope.root === rootKind)
  const visitedDirs = new Set<string>()

  const retain = (rel: string, reason: CleanupRetainReason, detail?: string): void => {
    result.retained.push({ root: rootKind, rel, reason, ...(detail ? { detail } : {}) })
  }

  const handleFile = (rel: string, abs: string): void => {
    const entry = entriesByRel.get(rel)
    if (!entry) {
      retain(rel, 'unrecognized', '不在本次事务清单内（可能是迁移后新增或未知归属）')
      return
    }
    if (entry.kind !== 'file') {
      retain(rel, 'ownership-conflict', '清单记录为目录但当前是文件')
      return
    }
    if (entry.category === 'control') {
      if (!options.allowControl) {
        retain(rel, 'not-eligible', '事务控制文件不在本次清理范围内')
        return
      }
      // 控制文件：允许内容在事务内变化，但仍必须核对文件身份（拒绝同名替换/外部文件）。
      let currentControl: FileFingerprint | null
      try {
        currentControl = fingerprintFile(abs)
      } catch {
        currentControl = null
      }
      if (!currentControl) {
        retain(rel, 'type-changed', '当前不是普通文件')
        return
      }
      if (!entry.identity || entry.identity !== currentControl.identity) {
        retain(rel, 'changed', '控制文件身份已变化（同名替换或被其他进程重建）')
        return
      }
    } else {
      if (entry.mutable === true) {
        retain(rel, 'ownership-conflict', 'migrated-data 条目不允许标记为可变')
        return
      }
      if (options.requireVerified && !(entry.migrated === true && entry.verified === true)) {
        retain(rel, 'not-verified', '迁移或回读验证未确认')
        return
      }
      let current: FileFingerprint | null
      try {
        current = fingerprintFile(abs)
      } catch {
        current = null
      }
      if (!current) {
        retain(rel, 'type-changed', '当前不是普通文件')
        return
      }
      if (entry.sha256 !== current.sha256) {
        retain(rel, 'changed', '文件内容与迁移时不一致')
        return
      }
      // 删除前重新校验文件身份（拒绝同名重建/原子替换）。
      if (entry.identity && entry.identity !== current.identity) {
        retain(rel, 'changed', '文件身份已变化（同名重建或被替换）')
        return
      }
    }
    const hook = dryRun ? undefined : options.hooks?.beforeDelete
    if (hook) {
      const decision = hook(abs, rel)
      if (decision && decision.skip) {
        retain(rel, decision.skip, decision.detail)
        return
      }
    }
    // 钩子之后再次确认身份/内容，避免删除期间变化（C5）。
    try {
      const recheck = fingerprintFile(abs)
      if (!recheck) {
        retain(rel, 'type-changed', '删除前文件不再是普通文件')
        return
      }
      if (entry.category === 'migrated-data') {
        if (recheck.sha256 !== entry.sha256) {
          retain(rel, 'changed', '文件在清理期间发生变化')
          return
        }
        if (entry.identity && entry.identity !== recheck.identity) {
          retain(rel, 'changed', '文件在清理期间被替换')
          return
        }
      } else if (!entry.identity || entry.identity !== recheck.identity) {
        retain(rel, 'changed', '控制文件在清理期间被替换')
        return
      }
      if (!dryRun) unlink(abs)
      result.removed.push(rel)
      result.bytesFreed += recheck.bytes
    } catch (error) {
      result.errors.push({ rel, code: errorCode(error), message: errorMessage(error) })
      retain(rel, 'delete-failed', `${errorCode(error)}: ${errorMessage(error)}`)
    }
  }

  const walkDir = (scopeRel: string): void => {
    const absDir = scopeRel === '' ? rootDir : resolveOwnedPath(rootDir, scopeRel)
    if (!absDir) {
      // 路径不存在或含符号链接：无法确认安全，跳过（不删除、也不伪装成完成）。
      if (scopeRel !== '') {
        let kind: string
        try {
          kind = pathKind(join(rootDir, scopeRel))
        } catch {
          kind = 'unknown'
        }
        if (kind !== 'missing') retain(scopeRel, 'scope-unsafe', '扫描范围路径无法安全解析')
      }
      return
    }
    if (!isRealDirectory(absDir)) {
      if (pathKind(absDir) === 'file') handleFile(scopeRel, absDir)
      return
    }
    const walk = (currentAbs: string, currentRel: string): void => {
      visitedDirs.add(currentRel)
      let names: string[]
      try {
        names = readdirSync(currentAbs).sort()
      } catch (error) {
        result.errors.push({
          rel: currentRel,
          code: errorCode(error),
          message: errorMessage(error),
        })
        return
      }
      for (const name of names) {
        const childRel = currentRel === '' ? name : `${currentRel}/${name}`
        const childAbs = join(currentAbs, name)
        let kind: ReturnType<typeof pathKind>
        try {
          kind = pathKind(childAbs)
        } catch (error) {
          result.errors.push({ rel: childRel, code: errorCode(error), message: errorMessage(error) })
          continue
        }
        if (kind === 'directory') {
          walk(childAbs, childRel)
        } else if (kind === 'file') {
          handleFile(childRel, childAbs)
        } else if (kind === 'missing') {
          continue
        } else {
          // 符号链接/其他特殊文件：一律保留并报告。
          retain(childRel, 'type-changed', '不是普通文件（符号链接或特殊文件）')
        }
      }
    }
    walk(absDir, scopeRel)
  }

  for (const scope of scopes) {
    walkDir(scope.rel)
  }

  // 清单中记录过、但当前已不存在/未被扫描到的条目无需报告：视为已清理或已被移走。
  // 被扫描范围内残留的未删除条目已经记录在 retained 中。

  if (options.pruneEmptyDirs && !dryRun) {
    const dirCandidates = new Set<string>()
    for (const rel of visitedDirs) {
      if (rel === '') continue
      const entry = entriesByRel.get(rel)
      if (entry && entry.kind === 'directory') dirCandidates.add(rel)
    }
    const sorted = [...dirCandidates].sort((a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a))
    for (const rel of sorted) {
      const abs = resolveOwnedPath(rootDir, rel)
      if (!abs) continue
      try {
        if (!isRealDirectory(abs)) continue
        if (readdirSync(abs).length > 0) continue
        rmdir(abs)
        result.directoriesRemoved.push(rel)
      } catch (error) {
        result.errors.push({ rel, code: errorCode(error), message: errorMessage(error) })
      }
    }
  }

  if (options.removeRootWhenEmpty && !dryRun) {
    try {
      if (isRealDirectory(rootDir) && readdirSync(rootDir).length === 0) {
        rmdir(rootDir)
        result.rootRemoved = true
      }
    } catch (error) {
      result.errors.push({ rel: '.', code: errorCode(error), message: errorMessage(error) })
    }
  }

  result.complete = result.retained.length === 0 && result.errors.length === 0
  return result
}

