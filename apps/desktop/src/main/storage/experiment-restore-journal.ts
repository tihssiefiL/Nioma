import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { writeFileAtomicDurable } from './prototype/durable-fs.ts'

/**
 * 加密实验目录恢复事务日志（第二十四轮强化）。
 *
 * 恢复过程不在目标目录原地写入，而是在同文件系统的独立 staging 目录完成
 * 初始化、写入与全量校验，再通过原子 rename 发布，最后在目标目录内完成
 * 提交后最终验证。只有最终验证成功并持久化 `committed` 状态后，安装才可以
 * 被业务读取/写入；其余任何状态（包括发布后验证中、失败、recovery-required、
 * 损坏或缺失验证标记）都会被启动准入视为未完成恢复并阻断。
 *
 * 事务日志只含非敏感元数据（格式/版本/阶段/时间/目标安装实例/进程归属），
 * 不含业务数据或密钥。
 */

export const RESTORE_JOURNAL_FORMAT = 'nioma-experiment-restore-journal' as const
export const RESTORE_JOURNAL_VERSION = 2

export type RestoreJournalStatus =
  | 'preparing'
  | 'writing'
  | 'verifying'
  | 'verified'
  | 'published'
  | 'final-verifying'
  | 'committed'
  | 'failed'
  | 'recovery-required'

export interface RestoreJournalFailure {
  code: string
  message: string
  step?: string
  at: number
}

export interface RestoreJournalRecord {
  format: typeof RESTORE_JOURNAL_FORMAT
  version: number
  restoreId: string
  status: RestoreJournalStatus
  targetRoot: string
  targetInstallationId: string
  archiveVersion: number
  createdAt: number
  updatedAt: number
  step?: string
  ownerPid?: number
  failure?: RestoreJournalFailure
  /**
   * 恢复时按当前安装重新绑定/降级授权后的文件内容哈希（目前是
   * meta/projects.json 与 schedules/schedules.json）。最终验证/恢复复查
   * 用它与恢复后实际内容比对，而不是与归档原文哈希比对。
   */
  expectedRestoredHashes?: Record<string, string>
}

export type RestoreJournalReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; record: RestoreJournalRecord }
  | { kind: 'corrupt'; message: string }

export function restoreJournalPath(rootDir: string): string {
  return join(resolve(rootDir), 'state', 'restore-journal.json')
}

export function lastRestoreRecordPath(rootDir: string): string {
  return join(resolve(rootDir), 'state', 'last-restore.json')
}

export function restoreFailureEvidencePath(rootDir: string): string {
  return join(resolve(rootDir), 'state', 'restore-failure.json')
}

export function writeRestoreJournal(rootDir: string, record: RestoreJournalRecord): void {
  const path = restoreJournalPath(rootDir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileAtomicDurable(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

const V2_STATUSES: RestoreJournalStatus[] = [
  'preparing',
  'writing',
  'verifying',
  'verified',
  'published',
  'final-verifying',
  'committed',
  'failed',
  'recovery-required',
]

export function readRestoreJournal(rootDir: string): RestoreJournalReadResult {
  const path = restoreJournalPath(rootDir)
  if (!existsSync(path)) return { kind: 'absent' }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { kind: 'corrupt', message: '恢复事务日志格式无效' }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { kind: 'corrupt', message: '恢复事务日志格式无效' }
  }
  const record = parsed as Partial<RestoreJournalRecord>
  if (record.format !== RESTORE_JOURNAL_FORMAT) {
    return { kind: 'corrupt', message: '恢复事务日志格式或版本不支持' }
  }
  if (
    typeof record.restoreId !== 'string' ||
    typeof record.targetRoot !== 'string' ||
    typeof record.targetInstallationId !== 'string' ||
    typeof record.status !== 'string'
  ) {
    return { kind: 'corrupt', message: '恢复事务日志字段无效' }
  }
  if (record.version === 1) {
    // 旧版 v1 日志的 committed 写入于最终验证之前，不能直接信任为健康；
    // 统一归一化为 published（需要重新最终验证）。
    const legacyStatus = record.status as string
    if (legacyStatus === 'committed') {
      record.status = 'published'
    } else if (!V2_STATUSES.includes(legacyStatus as RestoreJournalStatus)) {
      return { kind: 'corrupt', message: '恢复事务日志状态无效' }
    }
    record.version = RESTORE_JOURNAL_VERSION
  } else if (record.version !== RESTORE_JOURNAL_VERSION) {
    return { kind: 'corrupt', message: '恢复事务日志格式或版本不支持' }
  }
  if (!V2_STATUSES.includes(record.status as RestoreJournalStatus)) {
    return { kind: 'corrupt', message: '恢复事务日志状态无效' }
  }
  return { kind: 'ok', record: record as RestoreJournalRecord }
}

/**
 * 目标目录存在未完成/未最终验证的恢复事务时，不得视为健康安装。
 * 只有缺省日志（已完成收尾）或最终验证后持久化的 committed 状态才是健康。
 */
export function hasIncompleteRestore(rootDir: string): boolean {
  const journal = readRestoreJournal(rootDir)
  if (journal.kind === 'corrupt') return true
  if (journal.kind === 'ok' && journal.record.status !== 'committed') return true
  return false
}

export function restoreLockPath(rootDir: string): string {
  return `${resolve(rootDir)}.nioma-restore-lock`
}

export function stagingDirPrefix(rootDir: string): string {
  return `${basename(resolve(rootDir))}.restore-staging-`
}

export function stagingDirFor(rootDir: string, restoreId: string): string {
  return join(dirname(resolve(rootDir)), `${stagingDirPrefix(rootDir)}${restoreId}`)
}

/** 列出同父目录下所有属于该目标根目录的 staging 目录（仅名字匹配）。 */
export function listStagingDirs(rootDir: string): string[] {
  const parent = dirname(resolve(rootDir))
  const prefix = stagingDirPrefix(rootDir)
  if (!existsSync(parent)) return []
  const result: string[] = []
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(prefix)) continue
    const full = join(parent, name)
    try {
      if (statSync(full).isDirectory()) result.push(full)
    } catch {
      /* 竞态消失忽略 */
    }
  }
  return result.sort()
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code !== 'ESRCH'
  }
}

export interface CleanupStagingOptions {
  /** 当前正在执行的恢复事务 ID，永不被清理。 */
  activeRestoreId?: string
  /** 视为活跃的进程（默认当前进程）。 */
  activePid?: number
  /** 无 ownerPid 的旧日志至少静置多久才允许清理（毫秒）。 */
  legacyGraceMs?: number
}

export function stagingDirOwnedBy(
  stagingDir: string,
  rootDir: string,
  restoreId: string,
): RestoreJournalReadResult {
  const target = resolve(rootDir)
  const expected = stagingDirFor(target, restoreId)
  if (resolve(stagingDir) !== resolve(expected)) {
    return { kind: 'absent' }
  }
  const journal = readRestoreJournal(stagingDir)
  if (journal.kind !== 'ok') return journal
  if (journal.record.restoreId !== restoreId) {
    return { kind: 'corrupt', message: 'staging 事务编号与目录名不一致' }
  }
  if (resolve(journal.record.targetRoot) !== target) {
    return { kind: 'corrupt', message: 'staging 归属与目标目录不一致' }
  }
  return journal
}

/** 仅删除确认归属当前恢复事务的 staging 目录；任何不匹配都不删除。 */
export function removeOwnedStagingDir(
  stagingDir: string,
  rootDir: string,
  restoreId: string,
): boolean {
  const ownership = stagingDirOwnedBy(stagingDir, rootDir, restoreId)
  if (ownership.kind !== 'ok') return false
  if (ownership.record.status === 'committed') return false
  try {
    rmSync(resolve(stagingDir), { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 清理当前目标根目录遗留的孤儿 staging 目录。只删除：
 * - 目录名精确等于 `stagingDirFor(target, journal.restoreId)`；
 * - 包含合法恢复事务日志、targetRoot 精确匹配、非 committed；
 * - 归属进程已不存在（活跃进程/当前事务一律跳过）。
 * 不删除无法确认归属的其他目录。
 */
export function cleanupOrphanStagingDirs(
  rootDir: string,
  options: CleanupStagingOptions = {},
): string[] {
  const target = resolve(rootDir)
  const activePid = options.activePid ?? process.pid
  const legacyGraceMs = options.legacyGraceMs ?? 60_000
  const now = Date.now()
  const removed: string[] = []
  for (const dir of listStagingDirs(target)) {
    const journal = readRestoreJournal(dir)
    if (journal.kind !== 'ok') continue
    const record = journal.record
    if (record.status === 'committed') continue
    if (options.activeRestoreId && record.restoreId === options.activeRestoreId) continue
    if (resolve(record.targetRoot) !== target) continue
    if (resolve(dir) !== resolve(stagingDirFor(target, record.restoreId))) continue
    if (typeof record.ownerPid === 'number' && record.ownerPid > 0) {
      if (record.ownerPid === activePid || pidAlive(record.ownerPid)) continue
    } else {
      const updated = typeof record.updatedAt === 'number' ? record.updatedAt : 0
      if (now - updated < legacyGraceMs) continue
    }
    if (removeOwnedStagingDir(dir, target, record.restoreId)) removed.push(dir)
  }
  return removed
}
