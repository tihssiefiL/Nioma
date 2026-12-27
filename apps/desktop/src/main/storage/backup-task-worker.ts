import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  BackupTaskCancelOutcome,
  BackupTaskPhase,
  BackupTaskProgress,
  BackupTaskResultSummary,
} from '@nioma/protocol'
import { BackupError } from './prototype/backup.ts'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider.ts'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
  type ExperimentRecoveryExportResult,
  type ExperimentRecoveryRestoreResult,
} from './experiment-recovery.ts'

/** 后台任务运行规格（仅在主进程内部与 worker 之间传递，不含渲染层路径）。 */
export interface BackupTaskSpec {
  kind: 'export' | 'restore'
  /** 导出为源安装根目录；恢复为目标安装根目录。 */
  rootDir: string
  archiveFile: string
  passphrase: string
  keyringAccount: string
  /** 隔离测试根密钥（十六进制）；仅经主进程→worker 私有通道传递，不写日志。 */
  rootKeyHex: string
  /** 仅 isolated-test：在指定阶段暂停，用于验证取消/提交竞态。 */
  testPauseAtPhase?: BackupTaskPhase
  testPauseMs?: number
}

export type BackupTaskWorkerInbound =
  | { type: 'run'; taskId: string; spec: BackupTaskSpec; cancelFile: string }
  | { type: 'cancel'; taskId: string; cancelFile?: string }

export type BackupTaskWorkerOutbound =
  | { type: 'phase'; taskId: string; phase: BackupTaskPhase }
  | { type: 'progress'; taskId: string; progress: BackupTaskProgress }
  | {
      type: 'done'
      taskId: string
      ok: boolean
      result?: BackupTaskResultSummary
      error?: { code: string; message: string }
      canceled?: boolean
      cancelOutcome?: BackupTaskCancelOutcome
    }

function redactSecrets(message: string, spec: BackupTaskSpec): string {
  let out = message
  if (spec.passphrase) out = out.split(spec.passphrase).join('[redacted]')
  if (spec.rootKeyHex) out = out.split(spec.rootKeyHex).join('[redacted]')
  return out.slice(0, 500)
}

function phaseFromProgress(phase: string): BackupTaskPhase {
  switch (phase) {
    case 'export-preparing':
      return 'preparing'
    case 'export-collecting':
      return 'collecting'
    case 'export-writing-archive':
      return 'writing-archive'
    case 'export-verifying-archive':
      return 'verifying-archive'
    case 'restore-preparing':
      return 'preparing'
    case 'restore-scanning':
      return 'scanning'
    case 'restore-staging':
      return 'staging'
    case 'restore-verifying':
      return 'verifying-staging'
    case 'restore-final-verifying':
      return 'final-verifying'
    default:
      return 'preparing'
  }
}

/**
 * 在后台 worker 中顺序执行单个导出或恢复任务。同步调用导出/恢复实现，
 * 通过进度回调与阶段钩子把状态发回主进程；取消通过取消标记文件协作检查。
 */
export function runBackupTaskRequest(
  request: Extract<BackupTaskWorkerInbound, { type: 'run' }>,
  emit: (message: BackupTaskWorkerOutbound) => void,
): void {
  const { taskId, spec, cancelFile } = request
  let phase: BackupTaskPhase = 'preparing'
  let published = false
  const phaseState: { lastCancelRelevant: BackupTaskPhase } = { lastCancelRelevant: 'preparing' }
  let lastEmittedPhase: BackupTaskPhase | null = null

  const maybeTestPause = (next: BackupTaskPhase): void => {
    if (process.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE !== 'isolated-test') return
    if (!spec.testPauseAtPhase || spec.testPauseAtPhase !== next) return
    const ms = Math.max(0, Math.min(30_000, Math.floor(spec.testPauseMs ?? 0)))
    if (ms <= 0) return
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, ms)
  }
  const emitPhase = (next: BackupTaskPhase): void => {
    if (next === lastEmittedPhase) return
    lastEmittedPhase = next
    phase = next
    emit({ type: 'phase', taskId, phase: next })
    maybeTestPause(next)
  }
  const emitProgress = (next: BackupTaskPhase, progress: BackupTaskProgress): void => {
    if (!published) phaseState.lastCancelRelevant = next
    emitPhase(next)
    emit({ type: 'progress', taskId, progress: { ...progress, phase: next } })
  }
  const cancelToken = {
    isCancelled: (): boolean => {
      // 原子发布完成后忽略取消请求：绝不因取消删除/中断已提交数据。
      if (published) return false
      return existsSync(cancelFile)
    },
  }

  try {
    const rootDir = spec.rootDir
    const provider = new FileKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring: new MockSystemKeyring(spec.keyringAccount, Buffer.from(spec.rootKeyHex, 'hex')),
      namespace: 'experiment',
    })
    emitPhase('preparing')
    if (spec.kind === 'export') {
      const result: ExperimentRecoveryExportResult = exportExperimentRecoveryArchive({
        rootDir,
        provider,
        outputFile: spec.archiveFile,
        passphrase: spec.passphrase,
        progress: (p) => {
          emitProgress(phaseFromProgress(p.phase), {
            phase: 'preparing',
            ...(p.processedFiles !== undefined ? { processedFiles: p.processedFiles } : {}),
            ...(p.totalFiles !== undefined ? { totalFiles: p.totalFiles } : {}),
            ...(p.processedBytes !== undefined ? { processedBytes: p.processedBytes } : {}),
            ...(p.totalBytes !== undefined ? { totalBytes: p.totalBytes } : {}),
          })
        },
        cancel: cancelToken,
      })
      emitPhase('completed')
      emit({
        type: 'done',
        taskId,
        ok: true,
        result: { bytes: result.bytes, fileCount: result.fileCount },
      })
      return
    }
    const result: ExperimentRecoveryRestoreResult = restoreExperimentRecoveryArchive({
      archiveFile: spec.archiveFile,
      passphrase: spec.passphrase,
      rootDir,
      provider,
      progress: (p) => {
        const next = phaseFromProgress(p.phase)
        emitProgress(next, {
          phase: 'preparing',
          ...(p.processedFiles !== undefined ? { processedFiles: p.processedFiles } : {}),
          ...(p.totalFiles !== undefined ? { totalFiles: p.totalFiles } : {}),
          ...(p.processedBytes !== undefined ? { processedBytes: p.processedBytes } : {}),
          ...(p.totalBytes !== undefined ? { totalBytes: p.totalBytes } : {}),
        })
      },
      cancel: cancelToken,
      hooks: {
        onStep(step) {
          if (step === 'before-commit') {
            emitProgress('before-commit', { phase: 'before-commit' })
          } else if (step === 'after-rename' || step === 'committed') {
            published = true
            emitPhase('published')
          } else if (step === 'final-verifying') {
            published = true
            emitPhase('final-verifying')
          } else if (step === 'final-verify-passed' || step === 'final-verified') {
            published = true
          }
        },
      },
    })
    emitPhase('completed')
    emit({
      type: 'done',
      taskId,
      ok: true,
      result: {
        restoredFiles: result.restoredFiles,
        sessions: result.sessions.length,
        formatVersion: result.formatVersion,
      },
    })
  } catch (error) {
    if (error instanceof BackupError && error.code === 'CANCELLED') {
      const cancelOutcome: BackupTaskCancelOutcome =
        spec.kind === 'export'
          ? 'canceled-during-export'
          : phaseState.lastCancelRelevant === 'before-commit' || phaseState.lastCancelRelevant === 'verifying-staging'
            ? 'canceled-before-commit'
            : 'canceled-during-staging'
      emitPhase('canceled')
      emit({
        type: 'done',
        taskId,
        ok: false,
        canceled: true,
        cancelOutcome,
        error: { code: 'CANCELLED', message: '操作已取消' },
      })
      return
    }
    const code =
      error instanceof BackupError
        ? error.code
        : error instanceof Error && error.name === 'KeyError'
          ? 'KEY_UNAVAILABLE'
          : 'BACKUP_TASK_FAILED'
    const message = redactSecrets(
      error instanceof Error ? error.message : String(error),
      spec,
    )
    emitPhase('failed')
    emit({ type: 'done', taskId, ok: false, error: { code, message } })
  }
}
