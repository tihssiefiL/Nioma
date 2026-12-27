import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createTwoFilesPatch, diffLines } from 'diff'
import type { ChangedFile } from '@nioma/protocol'
import { hashContent } from './granted-write-tools'
import type { SessionLog } from './session-log'

interface JournalLine {
  sessionId?: string
  runId?: string
  path: string
  isNew: boolean
  beforeHash: string | null
  afterHash: string
  backupPath: string | null
  afterBackupPath: string | null
  at: number
}

/**
 * 启动对账：扫描每轮的写入日志（journal.jsonl），把「磁盘已经是 Agent 写入
 * 后的内容、但轮次记录里没有这条改动」的文件补成可追溯的改动记录。
 *
 * 只补哈希匹配的条目：写入失败或之后又被改过的文件不臆造成改动。幂等——
 * 已经记录过的路径会跳过。
 */
export function recoverWriteJournals(backupsDir: string, sessionLog: SessionLog): number {
  if (!existsSync(backupsDir)) return 0
  let recoveredCount = 0

  for (const runDir of safeReaddir(backupsDir)) {
    const journal = join(backupsDir, runDir, 'journal.jsonl')
    if (!existsSync(journal)) continue
    const lines = readFileSync(journal, 'utf8').split('\n')
    for (const line of lines) {
      if (!line.trim()) continue
      let entry: JournalLine
      try {
        entry = JSON.parse(line) as JournalLine
      } catch {
        continue
      }
      if (!entry.sessionId || !entry.runId || typeof entry.path !== 'string' || !entry.afterHash) continue
      if (!existsSync(entry.path)) continue

      let current: string
      try {
        current = readFileSync(entry.path, 'utf8')
      } catch {
        continue
      }
      if (hashContent(current) !== entry.afterHash) continue

      // 会话日志暂时不可读（缺失/密钥锁定/损坏）时：保留 journal 与磁盘现状，
      // 不因为启动对账把主进程带崩，也不误写恢复事件覆盖缺失日志。
      let turn: ReturnType<typeof sessionLog.getTurn>
      try {
        turn = sessionLog.getTurn(entry.sessionId, entry.runId)
      } catch {
        continue
      }
      if (turn?.changes.some((change) => change.path === entry.path)) continue

      const before =
        entry.backupPath && existsSync(entry.backupPath)
          ? readFileSync(entry.backupPath, 'utf8')
          : null
      let added = 0
      let removed = 0
      for (const part of diffLines(before ?? '', current)) {
        const count = part.count ?? 0
        if (part.added) added += count
        if (part.removed) removed += count
      }
      const patch = createTwoFilesPatch(entry.path, entry.path, before ?? '', current, '', '', {
        context: 3,
      })
      const change: ChangedFile = {
        path: entry.path,
        added,
        removed,
        diff: patch.length > 256_000 ? patch.slice(0, 256_000) : patch,
        isNew: entry.isNew,
        backupPath: entry.backupPath,
        beforeHash: entry.beforeHash,
        afterHash: entry.afterHash,
        afterBackupPath: entry.afterBackupPath,
        ...(patch.length > 256_000 ? { diffTruncated: true } : {}),
      }
      try {
        sessionLog.appendRecoveredChange(entry.sessionId, entry.runId, change)
        recoveredCount += 1
      } catch {
        // 会话目录不存在/被清理：留作 journal 记录即可，不为它重建已删除的会话。
      }
    }
  }

  return recoveredCount
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
