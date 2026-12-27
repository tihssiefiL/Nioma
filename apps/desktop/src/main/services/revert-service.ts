import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import type {
  ChangedFile,
  CheckpointRestoreResult,
  RevertFilePlan,
  RevertOptions,
  RevertPreview,
  RevertResult,
  RevertTurnResult,
} from '@nioma/protocol'
import type { SessionLog } from './session-log'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'
import { hashContent } from './granted-write-tools'
import { resolveWriteTarget } from './file-coordination'
import { mergeThreeWay } from './merge3'
import {
  createPlaintextChangeBackupStore,
  type ChangeBackupStore,
} from '../storage/change-backup'

/**
 * Restores file changes made by an agent turn without silently clobbering
 * edits the user made afterwards.
 *
 * - Clean: the file on disk still matches the version the agent wrote.
 * - Conflict: something changed since; the caller gets a diff (and a 3-way
 *   merge result when the agent's post-write snapshot exists) and must choose
 *   abort / overwrite / merge explicitly.
 * - Unverified: legacy records without content hashes are previewed first.
 *
 * The content before a revert is snapshotted under the session directory so a
 * revert itself can be undone or inspected after a restart.
 */
export class RevertService {
  private readonly backupStore: ChangeBackupStore
  private readonly resolveChangePath?: (
    sessionId: string,
    change: { path: string; targetPath?: string },
  ) => string

  constructor(
    private readonly sessionLog: SessionLog,
    /**
     * 写入前复核（B1.1）：撤销、检查点恢复同样是真实写入，必须在落盘前按最新
     * 项目登记表判断目标是否受保护；拒绝时抛出带 PROJECT_PROTECTED 码的错误。
     */
    private readonly guard?: (sessionId: string, paths: readonly string[]) => void,
    options: {
      backupStore?: ChangeBackupStore
      /** 项目移动后把录制路径映射到当前绑定根（映射后仍走写授权检查）。 */
      resolveChangePath?: (
        sessionId: string,
        change: { path: string; targetPath?: string },
      ) => string
    } = {},
  ) {
    this.backupStore = options.backupStore ?? createPlaintextChangeBackupStore()
    this.resolveChangePath = options.resolveChangePath
  }

  private effectiveChange(sessionId: string, change: ChangedFile): ChangedFile {
    if (!this.resolveChangePath) return change
    const mappedPath = this.resolveChangePath(sessionId, {
      path: change.path,
      ...(change.targetPath ? { targetPath: change.targetPath } : {}),
    })
    const mappedTarget =
      change.targetPath && change.targetPath !== change.path
        ? this.resolveChangePath(sessionId, { path: change.targetPath })
        : undefined
    if (mappedPath === change.path && (!mappedTarget || mappedTarget === change.targetPath)) {
      return change
    }
    return {
      ...change,
      path: mappedPath,
      ...(mappedTarget ? { targetPath: mappedTarget } : {}),
    }
  }

  preview(
    sessionId: string,
    turnId: string,
    path: string,
    grants: WorkspaceGrant[],
  ): RevertPreview {
    const { turn, change } = this.locate(sessionId, turnId, path)
    this.assertUsable(change)
    const effective = this.effectiveChange(sessionId, change)
    assertWriteGrant(effective.path, grants)
    this.guard?.(sessionId, [effective.path])
    return { turnId: turn.id, files: [this.plan(effective, grants)] }
  }

  previewTurn(sessionId: string, turnId: string, grants: WorkspaceGrant[]): RevertPreview {
    const turn = this.turnOf(sessionId, turnId)
    const files: RevertFilePlan[] = []
    for (const change of turn.changes) {
      if (change.reverted) continue
      const effective = this.effectiveChange(sessionId, change)
      assertWriteGrant(effective.path, grants)
      this.guard?.(sessionId, [effective.path])
      files.push(this.plan(effective, grants))
    }
    return { turnId: turn.id, files }
  }

  revert(
    sessionId: string,
    turnId: string,
    path: string,
    grants: WorkspaceGrant[],
    options: RevertOptions = {},
  ): RevertResult {
    const { turn, change } = this.locate(sessionId, turnId, path)
    this.assertUsable(change)
    const effective = this.effectiveChange(sessionId, change)
    assertWriteGrant(effective.path, grants)
    this.guard?.(sessionId, [effective.path])

    const plan = this.plan(effective, grants)
    if (plan.reason === 'backup-missing') throw new Error('备份缺失，无法撤销该改动')
    if (plan.reason === 'backup-unavailable') {
      throw new Error('备份暂时无法解开（密钥不可用或备份损坏），无法撤销该改动')
    }
    const strategy = options.strategy ?? 'abort'

    if (plan.status !== 'clean' && strategy === 'abort') {
      return {
        turnId: turn.id,
        changes: turn.changes,
        status: plan.status,
        conflict: plan,
      }
    }
    if (plan.status !== 'clean' && strategy === 'merge') {
      if (!plan.canMerge || plan.mergeText === undefined || plan.mergeText === null) {
        return {
          turnId: turn.id,
          changes: turn.changes,
          status: plan.status,
          conflict: plan,
        }
      }
    }

    const diskPath = this.targetOf(effective, grants).path
    const snapshotPath = this.snapshot(sessionId, turn.id, diskPath)
    if (effective.isNew) {
      if (existsSync(diskPath)) rmSync(diskPath, { force: true })
    } else {
      const backupPath = change.backupPath
      if (!backupPath) throw new Error('备份缺失，无法撤销该改动')
      const backupRead = this.backupStore.readText(backupPath)
      if (backupRead.state === 'missing') throw new Error('备份缺失，无法撤销该改动')
      if (backupRead.state !== 'ok') {
        throw new Error('备份暂时无法解开（密钥不可用或备份损坏），无法撤销该改动')
      }
      const content =
        strategy === 'merge' && plan.mergeText !== undefined && plan.mergeText !== null
          ? plan.mergeText
          : backupRead.text
      writeFileSync(diskPath, content, 'utf8')
    }

    this.sessionLog.appendRevert(sessionId, turn.id, path)
    const changes: ChangedFile[] = turn.changes.map((item) =>
      item.path === path ? { ...item, reverted: true } : item,
    )
    return {
      turnId: turn.id,
      changes,
      status: 'reverted',
      ...(snapshotPath ? { snapshotPath } : {}),
    }
  }

  /**
   * 工作区检查点：恢复到 `turnId` 执行之前。
   *
   * 把当前分支上该轮及之后的未撤销改动按逆序整体还原；预检任意一个文件冲突
   * 就整体不执行，由调用方决定覆盖或合并。没有改动时返回 nothing。
   */
  restoreCheckpoint(
    sessionId: string,
    turnId: string,
    grants: WorkspaceGrant[],
    options: RevertOptions = {},
  ): CheckpointRestoreResult {
    const turns = this.sessionLog.readTurns(sessionId)
    const startIndex = turns.findIndex((turn) => turn.id === turnId)
    if (startIndex < 0) throw new Error('找不到对应的会话轮次')

    const targets = turns
      .slice(startIndex)
      .map((turn) => ({ turn, pending: turn.changes.filter((change) => !change.reverted) }))
      .filter((entry) => entry.pending.length > 0)
    if (targets.length === 0) {
      return { status: 'nothing', fromTurnId: turnId, restoredTurnIds: [], files: [] }
    }

    const plans: RevertFilePlan[] = []
    for (const entry of targets) {
      for (const change of entry.pending) {
        const effective = this.effectiveChange(sessionId, change)
        assertWriteGrant(effective.path, grants)
        this.guard?.(sessionId, [effective.path])
        const plan = this.plan(effective, grants)
        if (plan.reason === 'backup-missing') throw new Error('备份缺失，无法撤销该改动')
        if (plan.reason === 'backup-unavailable') {
          throw new Error('备份暂时无法解开（密钥不可用或备份损坏），无法撤销该改动')
        }
        plans.push(plan)
      }
    }
    const blocking = plans.filter((plan) => plan.status !== 'clean')
    const strategy = options.strategy ?? 'abort'
    if (blocking.length > 0 && strategy === 'abort') {
      const first = blocking[0]!
      return {
        status: first.status === 'unverified' ? 'unverified' : 'conflict',
        fromTurnId: turnId,
        restoredTurnIds: [],
        files: blocking,
      }
    }
    if (
      strategy === 'merge' &&
      blocking.some(
        (plan) => !plan.canMerge || plan.mergeText === undefined || plan.mergeText === null,
      )
    ) {
      return {
        status: blocking.some((plan) => plan.status === 'unverified') ? 'unverified' : 'conflict',
        fromTurnId: turnId,
        restoredTurnIds: [],
        files: blocking,
      }
    }

    const restoredTurnIds: string[] = []
    for (const entry of targets) {
      for (const change of entry.pending) {
        const result = this.revert(sessionId, entry.turn.id, change.path, grants, options)
        if (result.status !== 'reverted') {
          return {
            status: result.status,
            fromTurnId: turnId,
            restoredTurnIds,
            files: result.conflict ? [result.conflict] : [],
          }
        }
      }
      restoredTurnIds.push(entry.turn.id)
    }
    return { status: 'restored', fromTurnId: turnId, restoredTurnIds, files: [] }
  }

  /** 按轮次整体撤销：先校验全部文件，任何一个冲突都整体不执行。 */
  revertTurn(
    sessionId: string,
    turnId: string,
    grants: WorkspaceGrant[],
    options: RevertOptions = {},
  ): RevertTurnResult {
    const turn = this.turnOf(sessionId, turnId)
    const pending = turn.changes.filter((change) => !change.reverted)
    if (pending.length === 0) {
      return { turnId: turn.id, changes: turn.changes, status: 'nothing', files: [] }
    }

    const plans = pending.map((change) => {
      const effective = this.effectiveChange(sessionId, change)
      assertWriteGrant(effective.path, grants)
      this.guard?.(sessionId, [effective.path])
      return this.plan(effective, grants)
    })
    const blocking = plans.filter((plan) => plan.status !== 'clean')
    const strategy = options.strategy ?? 'abort'

    if (blocking.length > 0 && strategy === 'abort') {
      const first = blocking[0]!
      return {
        turnId: turn.id,
        changes: turn.changes,
        status: first.status === 'unverified' ? 'unverified' : 'conflict',
        files: plans,
      }
    }
    if (
      strategy === 'merge' &&
      blocking.some((plan) => !plan.canMerge || plan.mergeText === undefined || plan.mergeText === null)
    ) {
      return {
        turnId: turn.id,
        changes: turn.changes,
        status: blocking.some((plan) => plan.status === 'unverified') ? 'unverified' : 'conflict',
        files: plans,
      }
    }

    let changes = turn.changes
    for (const change of pending) {
      const result = this.revert(sessionId, turnId, change.path, grants, options)
      if (result.status !== 'reverted') {
        return { turnId: turn.id, changes: result.changes, status: result.status, files: plans }
      }
      changes = result.changes
    }
    return { turnId: turn.id, changes, status: 'reverted', files: plans }
  }

  private locate(sessionId: string, turnId: string, path: string): { turn: ReturnType<SessionLog['getTurn']> & object; change: ChangedFile } {
    const turn = this.turnOf(sessionId, turnId)
    const change = turn.changes.find((item) => item.path === path)
    if (!change) throw new Error('该轮次没有这个文件的改动')
    return { turn, change }
  }

  private turnOf(sessionId: string, turnId: string) {
    const turn = this.sessionLog.getTurnIncludingHidden(sessionId, turnId)
    if (!turn) throw new Error('找不到对应的会话轮次')
    return turn
  }

  private assertUsable(change: ChangedFile): void {
    if (change.reverted) throw new Error('该改动已撤销')
  }

  /**
   * 撤销实际作用的文件路径：软链接改动记录会带 targetPath（真实目标），
   * 撤销写真实目标以保留链接本身；同时校验链接仍指向同一目标、且目标在授权内。
   */
  private targetOf(change: ChangedFile, grants: WorkspaceGrant[]): { path: string; changed: boolean } {
    const target = change.targetPath && change.targetPath !== change.path ? change.targetPath : change.path
    assertWriteGrant(target, grants)
    if (target !== change.path) {
      try {
        const resolved = resolveWriteTarget(change.path, grants)
        if (resolved.targetPath !== target) return { path: target, changed: true }
      } catch {
        return { path: target, changed: true }
      }
    }
    return { path: target, changed: false }
  }

  private plan(change: ChangedFile, grants: WorkspaceGrant[] = []): RevertFilePlan {
    const path = change.path
    const target = this.targetOf(change, grants)
    if (target.changed) {
      return {
        path,
        action: change.isNew ? 'delete' : 'restore',
        status: 'conflict',
        reason: 'target-changed',
      }
    }
    const diskPath = target.path
    const currentExists = existsSync(diskPath)
    const currentText = currentExists ? readFileSync(diskPath, 'utf8') : null
    let targetText: string | null = null
    let backupMissing = false
    let backupUnavailable = false
    if (!change.isNew) {
      if (!change.backupPath) {
        backupMissing = true
      } else {
        const backupRead = this.backupStore.readText(change.backupPath)
        if (backupRead.state === 'ok') targetText = backupRead.text
        else if (backupRead.state === 'missing') backupMissing = true
        else backupUnavailable = true
      }
    }

    const base: RevertFilePlan = {
      path,
      action: change.isNew ? 'delete' : 'restore',
      status: 'clean',
      currentText,
      targetText,
    }

    if (!change.isNew && backupMissing) {
      return { ...base, status: 'conflict', reason: 'backup-missing' }
    }
    if (!change.isNew && backupUnavailable) {
      return { ...base, status: 'conflict', reason: 'backup-unavailable' }
    }

    if (!change.afterHash) {
      return { ...base, status: 'unverified', reason: 'unverified' }
    }

    if (currentText === null) {
      return {
        ...base,
        status: 'conflict',
        reason: 'missing',
        diff: createTwoFilesPatch(path, path, '', targetText ?? '', '', '', { context: 3 }),
      }
    }

    if (hashContent(currentText) === change.afterHash) {
      return base
    }

    const plan: RevertFilePlan = {
      ...base,
      status: 'conflict',
      reason: 'modified',
      diff: createTwoFilesPatch(path, path, currentText, targetText ?? '', '', '', {
        context: 3,
      }),
    }

    if (!change.isNew && change.afterBackupPath) {
      const afterRead = this.backupStore.readText(change.afterBackupPath)
      if (afterRead.state === 'ok') {
        const merged = mergeThreeWay(afterRead.text, currentText, targetText ?? '')
        if (merged) {
          plan.mergeText = merged.text
          plan.canMerge = true
        }
      }
    }
    return plan
  }

  /** 撤销前保存当前内容；文件不存在时不留快照。 */
  private snapshot(sessionId: string, turnId: string, path: string): string | undefined {
    if (!existsSync(path)) return undefined
    try {
      const content = readFileSync(path)
      const dir = join(this.sessionLog.dirFor(sessionId), 'revert-snapshots')
      mkdirSync(dir, { recursive: true })
      const file = this.backupStore.writeFile(
        dir,
        `${turnId}-${hashContent(path).slice(0, 10)}-${Date.now()}.bak`,
        content,
      )
      return file
    } catch {
      // 快照失败不应阻断撤销本身，但返回结果里就不声称有快照。
      return undefined
    }
  }
}
