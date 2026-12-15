import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hashContent } from './granted-write-tools'
import { recoverWriteJournals } from './write-recovery'
import { SessionLog } from './session-log'

let root: string | null = null

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('recoverWriteJournals', () => {
  it('recovers a change whose write succeeded before the process died', () => {
    root = mkdtempSync(join(tmpdir(), 'nioma-journal-'))
    const target = join(root, 'a.txt')
    writeFileSync(target, 'after crash\n')
    const backupDir = join(root, 'backups', 'turn-1')
    mkdirSync(backupDir, { recursive: true })
    const backupPath = join(backupDir, '0.bak')
    writeFileSync(backupPath, 'before\n')
    writeFileSync(
      join(backupDir, 'journal.jsonl'),
      `${JSON.stringify({
        sessionId: 's1',
        runId: 'turn-1',
        path: target,
        isNew: false,
        beforeHash: hashContent('before\n'),
        afterHash: hashContent('after crash\n'),
        backupPath,
        afterBackupPath: null,
        at: Date.now(),
      })}\n`,
    )

    const log = new SessionLog(join(root, 'sessions'))
    log.appendTurnStart('s1', 'turn-1', 'do it')
    expect(recoverWriteJournals(join(root, 'backups'), log)).toBe(1)

    const turn = log.getTurn('s1', 'turn-1')
    expect(turn?.changes).toHaveLength(1)
    expect(turn?.changes[0]).toMatchObject({ path: target, isNew: false, backupPath })
    // 幂等：重复启动不重复追加。
    recoverWriteJournals(join(root, 'backups'), log)
    expect(log.getTurn('s1', 'turn-1')?.changes).toHaveLength(1)
  })

  it('skips entries whose file no longer matches the written hash', () => {
    root = mkdtempSync(join(tmpdir(), 'nioma-journal-'))
    const target = join(root, 'a.txt')
    writeFileSync(target, 'user edited later\n')
    const backupDir = join(root, 'backups', 'turn-2')
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(
      join(backupDir, 'journal.jsonl'),
      `${JSON.stringify({
        sessionId: 's1',
        runId: 'turn-2',
        path: target,
        isNew: false,
        beforeHash: null,
        afterHash: hashContent('agent wrote\n'),
        backupPath: null,
        afterBackupPath: null,
        at: Date.now(),
      })}\n`,
    )
    const log = new SessionLog(join(root, 'sessions'))
    log.appendTurnStart('s1', 'turn-2', 'do it')
    expect(recoverWriteJournals(join(root, 'backups'), log)).toBe(0)
    expect(readFileSync(target, 'utf8')).toBe('user edited later\n')
  })
})
