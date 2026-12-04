import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { ChangedFile, RevertResult } from '@nioma/protocol'
import type { SessionLog } from './session-log'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'

/**
 * Restores a single file change made by an agent turn.
 *
 * - Existing file: overwrite with the persisted pre-turn backup.
 * - New file (created by the agent): delete it.
 *
 * The target must still fall inside a current write grant, and the change
 * must not have been reverted already. The revert itself is logged so the
 * state survives a restart.
 */
export class RevertService {
  constructor(private readonly sessionLog: SessionLog) {}

  revert(
    sessionId: string,
    turnId: string,
    path: string,
    grants: WorkspaceGrant[],
  ): RevertResult {
    const turn = this.sessionLog.getTurn(sessionId, turnId)
    if (!turn) throw new Error('找不到对应的会话轮次')

    const change = turn.changes.find((item) => item.path === path)
    if (!change) throw new Error('该轮次没有这个文件的改动')
    if (change.reverted) throw new Error('该改动已撤销')

    // Re-check authorization against the current project grants.
    assertWriteGrant(path, grants)

    if (change.isNew) {
      if (existsSync(path)) rmSync(path, { force: true })
    } else {
      const backupPath = change.backupPath
      if (!backupPath || !existsSync(backupPath)) {
        throw new Error('备份缺失，无法撤销该改动')
      }
      writeFileSync(path, readFileSync(backupPath, 'utf8'), 'utf8')
    }

    this.sessionLog.appendRevert(sessionId, turnId, path)

    const changes: ChangedFile[] = turn.changes.map((item) =>
      item.path === path ? { ...item, reverted: true } : item,
    )
    return { turnId, changes }
  }
}