import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { writeFileAtomicDurable } from './prototype/durable-fs.ts'

/**
 * 加密实验目录恢复事务日志（第二十三轮）。
 *
 * 恢复过程不在目标目录原地写入，而是在同文件系统的独立 staging 目录完成
 * 初始化、写入与全量校验，最后通过原子 rename 提交。事务日志只含非敏感
 * 元数据（格式/版本/阶段/时间/目标安装实例），不含业务数据或密钥。
 */

export const RESTORE_JOURNAL_FORMAT = 'nioma-experiment-restore-journal' as const
export const RESTORE_JOURNAL_VERSION = 1

export type RestoreJournalStatus =
  | 'preparing'
  | 'writing'
  | 'verifying'
  | 'verified'
  | 'committed'
  | 'failed'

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

export function writeRestoreJournal(rootDir: string, record: RestoreJournalRecord): void {
  const path = restoreJournalPath(rootDir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileAtomicDurable(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
}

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
  if (record.format !== RESTORE_JOURNAL_FORMAT || record.version !== RESTORE_JOURNAL_VERSION) {
    return { kind: 'corrupt', message: '恢复事务日志格式或版本不支持' }
  }
  const validStatus: RestoreJournalStatus[] = [
    'preparing',
    'writing',
    'verifying',
    'verified',
    'committed',
    'failed',
  ]
  if (
    typeof record.restoreId !== 'string' ||
    typeof record.targetRoot !== 'string' ||
    typeof record.targetInstallationId !== 'string' ||
    typeof record.status !== 'string' ||
    !validStatus.includes(record.status as RestoreJournalStatus)
  ) {
    return { kind: 'corrupt', message: '恢复事务日志字段无效' }
  }
  return { kind: 'ok', record: record as RestoreJournalRecord }
}

/**
 * 目标目录存在未完成的恢复事务（非 committed）时，不得视为健康安装。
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

/**
 * 清理当前目标根目录遗留的孤儿 staging 目录。只删除包含合法恢复事务日志、
 * 且日志 targetRoot 精确匹配的目录；不删除无法确认归属的其他目录。
 */
export function cleanupOrphanStagingDirs(rootDir: string): string[] {
  const target = resolve(rootDir)
  const removed: string[] = []
  for (const dir of listStagingDirs(target)) {
    const journal = readRestoreJournal(dir)
    if (journal.kind !== 'ok') continue
    if (resolve(journal.record.targetRoot) !== target) continue
    if (journal.record.status === 'committed') continue
    rmSync(dir, { recursive: true, force: true })
    removed.push(dir)
  }
  return removed
}
