/**
 * 第二十七轮：DataSecurityService 的清理预检 / 回滚预检 / 安全清理交互（隔离测试）。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { SafeStorageAdapter } from './credential-store'
import { DataSecurityService } from '../services/data-security-service'
import { runExperimentMigration, readMigrationReport } from './experiment-migration'
import { ProjectSessionStore } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { MemoryStore } from '../services/memory-store'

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
const PASSPHRASE = 'r27-ds-service-passphrase'

function buildPlaintextHome(): string {
  const home = tempDir('nioma-r27-ds-home-')
  mkdirSync(join(home, 'sessions'), { recursive: true })
  const projectDir = tempDir('nioma-r27-ds-project-')
  const store = new ProjectSessionStore(join(home, 'projects.json'))
  const project = store.createProject({ name: 'DS27_PROJECT', root: projectDir })
  store.createSession({
    projectId: project.id,
    id: 'ds27-session',
    title: 'DS27_SESSION',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const log = new SessionLog(join(home, 'sessions'))
  log.appendTurnStart('ds27-session', 'turn-1', 'DS27_USER')
  log.appendTurnEnd('ds27-session', { id: 'turn-1', text: 'DS27_ANSWER', status: 'done', changes: [] })
  new MemoryStore(join(home, 'memory.json')).add({
    text: 'DS27_MEMORY',
    source: 'user',
    scope: 'project',
    projectId: project.id,
  })
  writeFileSync(join(home, 'ui.json'), JSON.stringify({ theme: 'dark' }))
  return home
}

function envFor(home: string): NodeJS.ProcessEnv {
  return {
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: KEY_HEX,
  } as NodeJS.ProcessEnv
}

function serviceFor(home: string): DataSecurityService {
  return new DataSecurityService({
    configDir: home,
    env: envFor(home),
    protection: availableProtection(),
    platform: 'darwin',
    appVersion: '0.0.0-test',
    workRoot: tempDir('nioma-r27-ds-work-'),
    now: () => 1_700_000_000_000,
  })
}

describe('round27 DataSecurityService cleanup and rollback preflight', () => {
  it('shows a real cleanup preflight, keeps changed/unrecognized files and reports partial status', async () => {
    const home = buildPlaintextHome()
    const backupFile = join(tempDir('nioma-r27-ds-bak-'), 'recovery.niomabak')
    const service = serviceFor(home)
    await runExperimentMigration({
      configDir: home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: () => 1_700_000_000_000,
    })
    const extra = join(home, 'sessions', 'after-migration.txt')
    writeFileSync(extra, 'keep')
    const changed = join(home, 'ui.json')
    writeFileSync(changed, JSON.stringify({ theme: 'light', changedAfterMigration: true }))

    const preflight = service.cleanupLegacyPreflight()
    expect(preflight.status).toBe('ready')
    expect(preflight.migratedFiles).toBeGreaterThan(0)
    expect(preflight.safeToCleanFiles).toBeGreaterThan(0)
    expect(preflight.unrecognizedFiles).toBeGreaterThanOrEqual(1)
    expect(preflight.changedFiles).toBeGreaterThanOrEqual(1)
    expect(preflight.retainFiles).toBeGreaterThanOrEqual(2)
    expect(preflight.reclaimableBytes).toBeGreaterThan(0)
    expect(preflight.recoveryMaterial.verified).toBe(true)
    expect(preflight.storageHealth.ok).toBe(true)
    expect(preflight.details.some((item) => item.rel === 'sessions/after-migration.txt' && item.action === 'retain')).toBe(true)

    expect(() => service.cleanupLegacy(false)).toThrow(/CONFIRM_REQUIRED/)
    const result = service.cleanupLegacy(true)
    expect(result.status).toBe('partial')
    expect(result.retryable).toBe(true)
    expect(result.removed).toBeGreaterThan(0)
    expect(result.unrecognizedFiles).toBeGreaterThanOrEqual(1)
    expect(result.changedFiles).toBeGreaterThanOrEqual(1)
    expect(existsSync(extra)).toBe(true)
    expect(existsSync(changed)).toBe(true)
    expect(existsSync(join(home, 'projects.json'))).toBe(false)
    // 加密权威仍完整可读（隔离服务状态）。
    const restarted = serviceFor(home)
    expect(restarted.status().storageMode).toBe('encrypted')
    expect(restarted.status().health).toBe('healthy')
    service.dispose()
    restarted.dispose()
  })

  it('shows a real rollback preview with created/preserved counts and ownership conflicts', async () => {
    const home = buildPlaintextHome()
    const backupFile = join(tempDir('nioma-r27-ds-bak2-'), 'recovery.niomabak')
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: home,
        passphrase: PASSPHRASE,
        backupFile,
        testRootKeyHex: KEY_HEX,
        now: () => 1_700_000_000_000,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') cancel = true
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    const service = serviceFor(home)
    const previewClean = service.rollbackMigrationPreview()
    expect(previewClean.allowed).toBe(true)
    expect(previewClean.createdFiles).toBeGreaterThan(0)
    expect(previewClean.conflicts).toBe(0)
    expect(previewClean.preservedSourceFiles).toBeGreaterThan(0)
    expect(previewClean.ownershipManifestOk).toBe(true)

    // 回滚前新增无关文件：预检必须显示归属冲突。
    const unrelated = join(home, 'encrypted-experiment', 'unrelated.txt')
    writeFileSync(unrelated, 'keep')
    const preview = service.rollbackMigrationPreview()
    expect(preview.conflicts).toBe(1)
    expect(preview.conflictDetails[0]?.rel).toBe('unrelated.txt')
    const summary = service.rollbackMigration()
    expect(summary.state).toBe('rollback-partial')
    expect(summary.rollback?.complete).toBe(false)
    expect(summary.rollback?.retained).toBe(1)
    expect(existsSync(unrelated)).toBe(true)
    expect(readMigrationReport(home)?.state).toBe('rollback-partial')
    expect(existsSync(join(home, 'projects.json'))).toBe(true)
    service.dispose()
  })

  it('formal mode keeps cleanup and rollback disabled', () => {
    const home = buildPlaintextHome()
    const formal = new DataSecurityService({
      configDir: home,
      env: { NIOMA_HOME: home } as NodeJS.ProcessEnv,
      protection: availableProtection(),
      platform: 'darwin',
    })
    expect(() => formal.cleanupLegacy(true)).toThrow(/正式模式/)
    expect(() => formal.cleanupLegacyPreflight()).toThrow(/正式模式/)
    const preview = formal.rollbackMigrationPreview()
    expect(preview.allowed).toBe(false)
    expect(preview.reasons.join('')).toMatch(/正式模式|没有可回滚/)
    formal.dispose()
  })
})
