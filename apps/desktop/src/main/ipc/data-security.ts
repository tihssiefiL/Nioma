import { join } from 'node:path'
import { DATA_SECURITY_IPC } from '@nioma/protocol'
import type {
  DataSecurityBackupStartInput,
  DataSecurityMigrationStartInput,
  DataSecurityRestoreInspectInput,
  DataSecurityRestoreStartInput,
} from '@nioma/protocol'
import type { DataSecurityService } from '../services/data-security-service'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs } from '../core/platform'

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}参数无效`)
  }
  return value as Record<string, unknown>
}

export function registerDataSecurityIpc(
  service: DataSecurityService,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  documentsDir: string,
): void {
  router.handle(DATA_SECURITY_IPC.STATUS, () => service.status())
  router.handle(DATA_SECURITY_IPC.DIAGNOSTICS, () => service.diagnostics())
  router.handle(DATA_SECURITY_IPC.BACKUP_LIST, () => service.listTasks())

  router.handle(DATA_SECURITY_IPC.PICK_BACKUP_SAVE, async () => {
    const result = await dialogs.showSaveDialog({
      title: '保存加密备份',
      defaultPath: join(documentsDir, `nioma-backup-${new Date().toISOString().slice(0, 10)}.niomabak`),
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  router.handle(DATA_SECURITY_IPC.PICK_BACKUP_OPEN, async () => {
    const result = await dialogs.showOpenDialog({
      title: '选择加密备份文件',
      properties: ['openFile'],
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  router.handle(DATA_SECURITY_IPC.MIGRATION_PICK_BACKUP_SAVE, async () => {
    const result = await dialogs.showSaveDialog({
      title: '保存迁移前恢复材料',
      defaultPath: join(
        documentsDir,
        `nioma-migration-recovery-${new Date().toISOString().slice(0, 10)}.niomabak`,
      ),
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  router.handle(DATA_SECURITY_IPC.BACKUP_START, (_event, input: unknown) => {
    const raw = requireObject(input, '备份')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('备份参数无效')
    }
    return service.startBackup({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityBackupStartInput)
  })

  router.handle(DATA_SECURITY_IPC.BACKUP_CANCEL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return service.cancelTask(taskId)
  })

  router.handle(DATA_SECURITY_IPC.BACKUP_INSPECT, (_event, input: unknown) => {
    const raw = requireObject(input, '备份检查')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('备份检查参数无效')
    }
    return service.inspectRestore({ passphrase: raw.passphrase, archiveFile: raw.archiveFile })
  })

  router.handle(DATA_SECURITY_IPC.RESTORE_INSPECT, (_event, input: unknown) => {
    const raw = requireObject(input, '恢复检查')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('恢复检查参数无效')
    }
    return service.inspectRestore({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityRestoreInspectInput)
  })

  router.handle(DATA_SECURITY_IPC.RESTORE_START, (_event, input: unknown) => {
    const raw = requireObject(input, '恢复')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('恢复参数无效')
    }
    return service.startRestore({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityRestoreStartInput)
  })

  router.handle(DATA_SECURITY_IPC.RESTORE_CANCEL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return service.cancelTask(taskId)
  })

  router.handle(DATA_SECURITY_IPC.MIGRATION_PREFLIGHT, () => service.migrationPreflight())
  router.handle(DATA_SECURITY_IPC.MIGRATION_STATUS, () => service.migrationStatus())

  const parseMigrationInput = (input: unknown): DataSecurityMigrationStartInput => {
    const raw = requireObject(input, '迁移')
    if (typeof raw.passphrase !== 'string' || typeof raw.backupFile !== 'string') {
      throw new Error('迁移参数无效')
    }
    return {
      passphrase: raw.passphrase,
      backupFile: raw.backupFile,
      ...(typeof raw.testAvailableDiskBytes === 'number' && Number.isFinite(raw.testAvailableDiskBytes)
        ? { testAvailableDiskBytes: raw.testAvailableDiskBytes }
        : {}),
    }
  }

  router.handle(DATA_SECURITY_IPC.MIGRATION_START, (_event, input: unknown) =>
    service.startMigration(parseMigrationInput(input)),
  )
  router.handle(DATA_SECURITY_IPC.MIGRATION_RESUME, (_event, input: unknown) =>
    service.resumeMigration(parseMigrationInput(input)),
  )
  router.handle(DATA_SECURITY_IPC.MIGRATION_CANCEL, () => service.cancelMigration())
  router.handle(DATA_SECURITY_IPC.MIGRATION_ROLLBACK, () => service.rollbackMigration())
  router.handle(DATA_SECURITY_IPC.MIGRATION_ROLLBACK_PREVIEW, () => service.rollbackMigrationPreview())
  router.handle(DATA_SECURITY_IPC.CLEANUP_PREFLIGHT, () => service.cleanupLegacyPreflight())
  router.handle(DATA_SECURITY_IPC.CLEANUP_LEGACY, (_event, confirm: unknown) => {
    if (confirm !== true) throw new Error('清理旧明文数据需要用户明确确认')
    return service.cleanupLegacy(true)
  })
}

export function broadcastDataSecurityEvent(
  event: import('@nioma/protocol').DataSecurityMigrationProgressEvent,
  router: CoreIpcRouter,
): void {
  router.broadcast(DATA_SECURITY_IPC.EVENT, event)
}
