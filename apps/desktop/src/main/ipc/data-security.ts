import { BrowserWindow, app, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import { DATA_SECURITY_IPC } from '@nioma/protocol'
import type {
  DataSecurityBackupStartInput,
  DataSecurityMigrationStartInput,
  DataSecurityRestoreInspectInput,
  DataSecurityRestoreStartInput,
} from '@nioma/protocol'
import type { DataSecurityService } from '../services/data-security-service'

function requireObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label}参数无效`)
  }
  return value as Record<string, unknown>
}

export function registerDataSecurityIpc(service: DataSecurityService): void {
  ipcMain.handle(DATA_SECURITY_IPC.STATUS, () => service.status())
  ipcMain.handle(DATA_SECURITY_IPC.DIAGNOSTICS, () => service.diagnostics())
  ipcMain.handle(DATA_SECURITY_IPC.BACKUP_LIST, () => service.listTasks())

  ipcMain.handle(DATA_SECURITY_IPC.PICK_BACKUP_SAVE, async () => {
    const result = await dialog.showSaveDialog({
      title: '保存加密备份',
      defaultPath: join(app.getPath('documents'), `nioma-backup-${new Date().toISOString().slice(0, 10)}.niomabak`),
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  ipcMain.handle(DATA_SECURITY_IPC.PICK_BACKUP_OPEN, async () => {
    const result = await dialog.showOpenDialog({
      title: '选择加密备份文件',
      properties: ['openFile'],
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })

  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_PICK_BACKUP_SAVE, async () => {
    const result = await dialog.showSaveDialog({
      title: '保存迁移前恢复材料',
      defaultPath: join(
        app.getPath('documents'),
        `nioma-migration-recovery-${new Date().toISOString().slice(0, 10)}.niomabak`,
      ),
      filters: [{ name: 'Nioma 加密备份', extensions: ['niomabak'] }],
    })
    if (result.canceled || !result.filePath) return null
    return result.filePath
  })

  ipcMain.handle(DATA_SECURITY_IPC.BACKUP_START, (_event, input: unknown) => {
    const raw = requireObject(input, '备份')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('备份参数无效')
    }
    return service.startBackup({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityBackupStartInput)
  })

  ipcMain.handle(DATA_SECURITY_IPC.BACKUP_CANCEL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return service.cancelTask(taskId)
  })

  ipcMain.handle(DATA_SECURITY_IPC.BACKUP_INSPECT, (_event, input: unknown) => {
    const raw = requireObject(input, '备份检查')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('备份检查参数无效')
    }
    return service.inspectRestore({ passphrase: raw.passphrase, archiveFile: raw.archiveFile })
  })

  ipcMain.handle(DATA_SECURITY_IPC.RESTORE_INSPECT, (_event, input: unknown) => {
    const raw = requireObject(input, '恢复检查')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('恢复检查参数无效')
    }
    return service.inspectRestore({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityRestoreInspectInput)
  })

  ipcMain.handle(DATA_SECURITY_IPC.RESTORE_START, (_event, input: unknown) => {
    const raw = requireObject(input, '恢复')
    if (typeof raw.passphrase !== 'string' || typeof raw.archiveFile !== 'string') {
      throw new Error('恢复参数无效')
    }
    return service.startRestore({
      passphrase: raw.passphrase,
      archiveFile: raw.archiveFile,
    } satisfies DataSecurityRestoreStartInput)
  })

  ipcMain.handle(DATA_SECURITY_IPC.RESTORE_CANCEL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return service.cancelTask(taskId)
  })

  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_PREFLIGHT, () => service.migrationPreflight())
  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_STATUS, () => service.migrationStatus())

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

  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_START, (_event, input: unknown) =>
    service.startMigration(parseMigrationInput(input)),
  )
  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_RESUME, (_event, input: unknown) =>
    service.resumeMigration(parseMigrationInput(input)),
  )
  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_CANCEL, () => service.cancelMigration())
  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_ROLLBACK, () => service.rollbackMigration())
  ipcMain.handle(DATA_SECURITY_IPC.MIGRATION_ROLLBACK_PREVIEW, () => service.rollbackMigrationPreview())
  ipcMain.handle(DATA_SECURITY_IPC.CLEANUP_PREFLIGHT, () => service.cleanupLegacyPreflight())
  ipcMain.handle(DATA_SECURITY_IPC.CLEANUP_LEGACY, (_event, confirm: unknown) => {
    if (confirm !== true) throw new Error('清理旧明文数据需要用户明确确认')
    return service.cleanupLegacy(true)
  })
}

export function broadcastDataSecurityEvent(
  event: import('@nioma/protocol').DataSecurityMigrationProgressEvent,
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(DATA_SECURITY_IPC.EVENT, event)
  }
}
