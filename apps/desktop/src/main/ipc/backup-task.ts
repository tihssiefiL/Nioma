import { app, ipcMain, BrowserWindow } from 'electron'
import { resolve } from 'node:path'
import {
  BACKUP_TASK_IPC,
  isBackupTaskKind,
  type BackupTaskSnapshot,
  type BackupTaskStartInput,
} from '@nioma/protocol'
import { BackupTaskManager } from '../storage/backup-task-manager'
import { createElectronBackupTaskSpawner } from '../storage/backup-task-electron'
import type { BackupTaskSpec } from '../storage/backup-task-worker'
import { toReal } from '../services/workspace'

const KEYRING_ACCOUNT = 'nioma-encryption-experiment'
const HEX_KEY = /^[0-9a-fA-F]{64}$/

/**
 * 后台备份/恢复任务测试入口只在「未打包 + isolated-test 加密实验」下启用。
 * 正式安装与普通开发模式不注册这些 IPC，也不存在任意路径任务执行入口。
 */
export function backupTaskTestModeEnabled(
  env: NodeJS.ProcessEnv = process.env,
  packaged: boolean = app.isPackaged,
): boolean {
  if (packaged) return false
  if (env.NIOMA_ENCRYPTION_EXPERIMENT !== '1') return false
  if (env.NIOMA_ENCRYPTION_EXPERIMENT_MODE !== 'isolated-test') return false
  return HEX_KEY.test(env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? '')
}

export function createBackupTaskTestManager(options: {
  onEvent?: (snapshot: BackupTaskSnapshot) => void
} = {}): BackupTaskManager {
  return new BackupTaskManager({
    spawn: createElectronBackupTaskSpawner(),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  })
}

function isInsideHome(home: string, candidate: string): boolean {
  const base = toReal(home)
  const target = toReal(candidate)
  return target === base || target.startsWith(`${base}/`) || target.startsWith(`${base}\\`)
}

function assertTestPath(value: unknown, home: string, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${label}无效`)
  }
  const resolved = resolve(value)
  if (!isInsideHome(home, resolved)) {
    throw new Error(`${label}必须位于隔离 NIOMA_HOME 内`)
  }
  return resolved
}

export function registerBackupTaskTestIpc(
  manager: BackupTaskManager,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!backupTaskTestModeEnabled(env)) {
    throw new Error('后台备份测试入口仅在隔离实验模式下可用')
  }
  const home = env.NIOMA_HOME ?? ''
  const envRootKey = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? ''
  if (!home) throw new Error('隔离测试缺少 NIOMA_HOME')

  ipcMain.handle(BACKUP_TASK_IPC.LIST, () => manager.list())
  ipcMain.handle(BACKUP_TASK_IPC.STATUS, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return manager.get(taskId)
  })
  ipcMain.handle(BACKUP_TASK_IPC.CANCEL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return manager.cancel(taskId)
  })
  ipcMain.handle(BACKUP_TASK_IPC.START, (_event, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('任务参数无效')
    const raw = input as Partial<BackupTaskStartInput>
    if (!isBackupTaskKind(raw.kind)) throw new Error('任务类型无效')
    if (typeof raw.passphrase !== 'string' || raw.passphrase.length < 8) {
      throw new Error('口令至少 8 个字符')
    }
    const rootDir = assertTestPath(raw.rootDir, home, 'rootDir')
    const archiveFile = assertTestPath(raw.archiveFile, home, 'archiveFile')
    const testRootKeyHex =
      typeof raw.testRootKeyHex === 'string' && HEX_KEY.test(raw.testRootKeyHex)
        ? raw.testRootKeyHex
        : undefined
    const spec: BackupTaskSpec = {
      kind: raw.kind,
      rootDir,
      archiveFile,
      passphrase: raw.passphrase,
      keyringAccount: KEYRING_ACCOUNT,
      rootKeyHex: testRootKeyHex ?? envRootKey,
      ...(raw.testPauseAtPhase && typeof raw.testPauseAtPhase === 'string'
        ? { testPauseAtPhase: raw.testPauseAtPhase }
        : {}),
      ...(typeof raw.testPauseMs === 'number' && Number.isFinite(raw.testPauseMs)
        ? { testPauseMs: raw.testPauseMs }
        : {}),
    }
    return manager.start(raw.kind, spec)
  })
  ipcMain.handle(BACKUP_TASK_IPC.TEST_KILL, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return manager.testKillWorker(taskId)
  })
  ipcMain.handle(BACKUP_TASK_IPC.TEST_INFO, (_event, taskId: unknown) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('任务 ID 无效')
    return manager.testInspect(taskId)
  })
}

export function broadcastBackupTaskEvent(snapshot: BackupTaskSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(BACKUP_TASK_IPC.EVENT, snapshot)
  }
}
