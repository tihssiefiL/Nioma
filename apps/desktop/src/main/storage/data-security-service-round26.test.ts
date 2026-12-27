/**
 * 第二十六轮：DataSecurityService 隔离测试（状态门禁 / 迁移编排 / 后台备份恢复）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SafeStorageAdapter } from './credential-store'
import { DataSecurityService } from '../services/data-security-service'
import { runBackupTaskRequest } from './backup-task-worker'
import type { BackupTaskSpawner } from './backup-task-manager'
import { ProjectSessionStore } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

function availableProtection(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (data) => data.toString('utf8'),
    getSelectedStorageBackend: () => 'keychain',
  }
}

const KEY_HEX = randomBytes(32).toString('hex')
const PASSPHRASE = 'r26-ds-service-passphrase'

function inProcessSpawner(): BackupTaskSpawner {
  return ({ taskId, spec, cancelFile }) => {
    const handlers: Array<(message: import('./backup-task-worker').BackupTaskWorkerOutbound) => void> = []
    let exitHandler: ((code: number | null) => void) | null = null
    let killed = false
    const timer = setTimeout(() => {
      if (killed) return
      try {
        runBackupTaskRequest({ type: 'run', taskId, spec, cancelFile }, (message) => {
          for (const handler of handlers) handler(message)
        })
      } catch (error) {
        for (const handler of handlers) {
          handler({
            type: 'done',
            taskId,
            ok: false,
            error: { code: 'IN_PROCESS_FAILED', message: String(error) },
          })
        }
      }
    }, 5)
    return {
      pid: 4242,
      send() {},
      onMessage(handler) {
        handlers.push(handler)
      },
      onExit(handler) {
        exitHandler = handler
      },
      kill() {
        killed = true
        clearTimeout(timer)
        exitHandler?.(1)
      },
    }
  }
}

async function waitForTask(
  service: DataSecurityService,
  taskId: string,
  timeoutMs = 5000,
): Promise<import('@nioma/protocol').DataSecurityTaskSnapshot> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const task = service.listTasks().find((item) => item.taskId === taskId)
    if (task && ['succeeded', 'failed', 'canceled'].includes(task.status)) return task
    if (Date.now() > deadline) throw new Error('task wait timeout')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function buildPlaintextHome(): string {
  const home = tempDir('nioma-r26-ds-home-')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const projectDir = tempDir('nioma-r26-ds-project-')
  const store = new ProjectSessionStore(join(home, 'projects.json'))
  const project = store.createProject({ name: 'DS_SECRET_MARKER', root: projectDir })
  store.createSession({
    projectId: project.id,
    id: 'ds-session',
    title: 'DS_SESSION_MARKER',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const log = new SessionLog(join(home, 'sessions'))
  log.appendTurnStart('ds-session', 'turn-1', 'DS_USER_MARKER')
  log.appendTurnEnd('ds-session', { id: 'turn-1', text: 'DS_ANSWER_MARKER', status: 'done', changes: [] })
  return home
}

describe('round26 DataSecurityService', () => {
  it('gates formal mode, reports status/diagnostics without secrets, and allows isolated backup/restore/migration', async () => {
    // 正式模式（默认明文）：所有加密写操作禁用并明确原因。
    const formalHome = buildPlaintextHome()
    const formal = new DataSecurityService({
      configDir: formalHome,
      env: { NIOMA_HOME: formalHome } as NodeJS.ProcessEnv,
      protection: availableProtection(),
      platform: 'darwin',
      appVersion: '0.0.0-test',
      spawner: inProcessSpawner(),
      now: () => 1_700_000_000_000,
    })
    const formalStatus = formal.status()
    expect(formalStatus.storageMode).toBe('plaintext')
    expect(formalStatus.isolatedTestMode).toBe(false)
    expect(formalStatus.productionReady).toBe(false)
    expect(formalStatus.capabilities.migrate.allowed).toBe(false)
    expect(formalStatus.capabilities.backup.allowed).toBe(false)
    expect(formalStatus.capabilities.restore.allowed).toBe(false)
    expect(formalStatus.capabilities.migrate.reason).toMatch(/生产准入/)
    expect(formal.migrationPreflight().canMigrate).toBe(false)
    expect(() =>
      formal.startBackup({ passphrase: PASSPHRASE, archiveFile: join(formalHome, 'x.niomabak') }),
    ).toThrow(/正式模式/)
    const formalDiag = formal.diagnostics()
    expect(formalDiag.text).not.toContain(PASSPHRASE)
    expect(formalDiag.text).not.toContain(KEY_HEX)
    expect(formalDiag.gates.productionReady).toBe(false)
    formal.dispose()

    // Linux basic_text 后端不能被识别为安全可用。
    const linux = new DataSecurityService({
      configDir: formalHome,
      env: { NIOMA_HOME: formalHome } as NodeJS.ProcessEnv,
      protection: {
        isEncryptionAvailable: () => true,
        encryptString: (text) => Buffer.from(text),
        decryptString: (data) => data.toString('utf8'),
        getSelectedStorageBackend: () => 'basic_text',
      },
      platform: 'linux',
      spawner: inProcessSpawner(),
    })
    expect(linux.status().keyring.state).toBe('insecure-backend')
    expect(linux.status().keyring.available).toBe(false)
    linux.dispose()

    // 隔离实验模式：迁移 → 加密权威 → 备份 → 错误口令拒绝 → 新安装恢复。
    const home = buildPlaintextHome()
    const env = {
      NIOMA_HOME: home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: KEY_HEX,
    } as NodeJS.ProcessEnv
    const events: import('@nioma/protocol').DataSecurityMigrationProgressEvent[] = []
    const service = new DataSecurityService({
      configDir: home,
      env,
      protection: availableProtection(),
      platform: 'darwin',
      appVersion: '0.0.0-test',
      spawner: inProcessSpawner(),
      workRoot: tempDir('nioma-r26-ds-work-'),
      onEvent: (event) => events.push(event),
      now: () => 1_700_000_000_000,
    })
    const status0 = service.status()
    expect(status0.isolatedTestMode).toBe(true)
    expect(status0.storageMode).toBe('plaintext')
    expect(status0.capabilities.migrate.allowed).toBe(true)
    expect(status0.capabilities.backup.allowed).toBe(false)
    expect(status0.keyring.state).toMatch(/available|uninitialized/)
    const pre = service.migrationPreflight()
    expect(pre.canMigrate).toBe(true)
    expect(pre.steps).toHaveLength(6)

    const recoveryFile = join(tempDir('nioma-r26-ds-bak-'), 'migration-recovery.niomabak')
    const started = service.startMigration({
      passphrase: PASSPHRASE,
      backupFile: recoveryFile,
    })
    expect(started?.state).toMatch(/preparing|copying/)
    // 防止重复提交。
    expect(() =>
      service.startMigration({ passphrase: PASSPHRASE, backupFile: recoveryFile }),
    ).toThrow(/迁移任务正在运行/)
    const done = await service.waitForMigration()
    expect(done?.state).toBe('completed')
    expect(events.some((event) => event.type === 'migration-progress')).toBe(true)
    const status1 = service.status()
    expect(status1.storageMode).toBe('encrypted')
    expect(status1.authority).toBe('encrypted-experiment')
    expect(status1.lastMigration?.state).toBe('completed')
    expect(status1.lastMigration?.verificationOk).toBe(true)
    expect(status1.restartRequired).toBe(true)
    expect(status1.capabilities.backup.allowed).toBe(false)
    expect(status1.capabilities.enableEncryption.allowed).toBe(false)
    // 模拟重启：重新创建服务读取加密权威，备份能力恢复。
    const serviceRestarted = new DataSecurityService({
      configDir: home,
      env,
      protection: availableProtection(),
      platform: 'darwin',
      appVersion: '0.0.0-test',
      spawner: inProcessSpawner(),
      workRoot: tempDir('nioma-r26-ds-work-restarted-'),
      now: () => 1_700_000_000_000,
    })
    const statusRestarted = serviceRestarted.status()
    expect(statusRestarted.storageMode).toBe('encrypted')
    expect(statusRestarted.restartRequired).toBe(false)
    expect(statusRestarted.capabilities.backup.allowed).toBe(true)
    // 诊断不含敏感信息。
    const diag = service.diagnostics()
    expect(diag.text).not.toContain(PASSPHRASE)
    expect(diag.text).not.toContain(KEY_HEX)

    // 备份：真实后台任务（in-process worker 复用真实导出实现）。
    const backupFile = join(tempDir('nioma-r26-ds-export-'), 'data.niomabak')
    const backupTask = serviceRestarted.startBackup({ passphrase: PASSPHRASE, archiveFile: backupFile })
    expect(backupTask.kind).toBe('export')
    const backupDone = await waitForTask(serviceRestarted, backupTask.taskId)
    expect(backupDone.status).toBe('succeeded')
    expect(existsSync(backupFile)).toBe(true)
    expect(serviceRestarted.status().lastBackup?.verified).toBe(true)
    expect(serviceRestarted.status().lastBackup?.archiveFile).toBe(backupFile)

    // 恢复：在同安装目标目录冲突时拒绝；错误口令安全失败。
    expect(() =>
      serviceRestarted.startRestore({ passphrase: PASSPHRASE, archiveFile: backupFile }),
    ).toThrow(/STORAGE_RESTORE_CONFLICT/)
    expect(() =>
      serviceRestarted.inspectRestore({ passphrase: 'wrong-passphrase', archiveFile: backupFile }),
    ).toThrow(/STORAGE_BACKUP_CREDENTIAL_INVALID/)
    const inspection = serviceRestarted.inspectRestore({ passphrase: PASSPHRASE, archiveFile: backupFile })
    expect(inspection.verified).toBe(true)
    expect(inspection.sessions).toContain('ds-session')
    expect(inspection.target.conflict).toBe(true)

    // 新安装环境（独立临时 home）读取同一备份并恢复。
    const newHome = tempDir('nioma-r26-ds-new-')
    const envB = {
      NIOMA_HOME: newHome,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: KEY_HEX,
    } as NodeJS.ProcessEnv
    const serviceB = new DataSecurityService({
      configDir: newHome,
      env: envB,
      protection: availableProtection(),
      platform: 'darwin',
      spawner: inProcessSpawner(),
      workRoot: tempDir('nioma-r26-ds-work-b-'),
      now: () => 1_700_000_000_000,
    })
    const inspectionB = serviceB.inspectRestore({
      passphrase: PASSPHRASE,
      archiveFile: backupFile,
    })
    expect(inspectionB.target.conflict).toBe(false)
    const restoreTask = serviceB.startRestore({
      passphrase: PASSPHRASE,
      archiveFile: backupFile,
    })
    const restoreDone = await waitForTask(serviceB, restoreTask.taskId)
    expect(restoreDone.status).toBe('succeeded')
    const statusB = serviceB.status()
    expect(statusB.storageMode).toBe('encrypted')
    expect(statusB.restartRequired).toBe(true)
    expect(statusB.capabilities.backup.allowed).toBe(false)
    const serviceBRestarted = new DataSecurityService({
      configDir: newHome,
      env: envB,
      protection: availableProtection(),
      platform: 'darwin',
      spawner: inProcessSpawner(),
      workRoot: tempDir('nioma-r26-ds-work-b2-'),
      now: () => 1_700_000_000_000,
    })
    expect(serviceBRestarted.status().restartRequired).toBe(false)
    expect(serviceBRestarted.status().capabilities.backup.allowed).toBe(true)
    service.dispose()
    serviceRestarted.dispose()
    serviceB.dispose()
    serviceBRestarted.dispose()
  })
})
