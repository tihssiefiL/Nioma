import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BackupError,
  createEncryptedBackupFromInstallation,
  restoreEncryptedBackupToInstallation,
} from './prototype/backup'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { StorageMigrator } from './prototype/migration'
import { createInitialStorageState } from './prototype/storage-state'
import { summarizeFileMap, writeSyntheticLegacyStorage } from './prototype/synthetic'
import { createEncryptedExperimentStorage } from './encrypted-experiment'

/**
 * 第二十一轮：跨安装备份恢复矩阵（独立验收，不把同环境目录复制包装成跨安装恢复）。
 *
 * 场景覆盖：
 * 1. 同目录/同环境目录备份恢复（只作为基线，不作为跨安装证据）；
 * 2. 新临时 home 恢复；
 * 3. 全新模拟安装身份恢复（独立 provider/instanceId）；
 * 4. 全新 MockKeyring 环境恢复（独立 rootKey）；
 * 5. 原密钥不可用明确失败；
 * 6. 使用项目已支持的恢复材料（口令加密备份）完成恢复；
 * 7. 错误恢复材料（错误口令/损坏备份）拒绝；
 * 8. 恢复后任务/分析/事件内容可读（项目当前支持的恢复材料范围）。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-r21-backup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const PASSPHRASE = 'round21-recovery-passphrase-2026'
const TASK_MARKER = 'R21_BACKUP_TASK_MARKER_5a1'
const ANALYSIS_MARKER = 'R21_BACKUP_ANALYSIS_MARKER_7b2'

function makeInstallation(name: string, withData: boolean) {
  const dataDir = tempDir(`r21-install-${name}-`)
  const legacyDir = join(dataDir, 'legacy')
  const encryptedRoot = join(dataDir, 'encrypted')
  if (withData) {
    writeSyntheticLegacyStorage(legacyDir, { sessions: 2, messagesPerSession: 3 })
    // 任务计划文件（合成存储已包含 tasks.json）与多 Agent 分析状态一起纳入备份恢复。
    writeFileSync(
      join(legacyDir, 'sessions', 's0001', 'analysis.json'),
      JSON.stringify({ sessionId: 's0001', stage: 'executing', requirement: ANALYSIS_MARKER }),
      'utf8',
    )
    writeFileSync(
      join(legacyDir, 'sessions', 's0001', 'tasks.json'),
      JSON.stringify({ version: 1, items: [{ id: 't1', sessionId: 's0001', text: TASK_MARKER, status: 'pending', order: 0 }] }),
      'utf8',
    )
  }
  const account = `r21-acct-${name}`
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring(account, rootKey)
  const provider = new FileKeyProvider({ dataDir, keyring })
  return { name, dataDir, legacyDir, encryptedRoot, keyring, provider, rootKey }
}

function activeStoreOf(inst: ReturnType<typeof makeInstallation>) {
  return new StorageMigrator({
    sourceDir: inst.legacyDir,
    encryptedRoot: inst.encryptedRoot,
    provider: inst.provider,
  })
}

function readAll(store: ReturnType<StorageMigrator['activeStore']>): Record<string, Buffer> {
  const files: Record<string, Buffer> = {}
  for (const entry of store.listFiles()) {
    if (!entry.path.endsWith('.enc')) continue
    const data = store.readFileOrNull(entry.path)
    if (!data) throw new Error(`missing ${entry.path}`)
    files[entry.path.slice(0, -4)] = data
  }
  return files
}

describe('跨安装备份恢复矩阵（第二十一轮）', () => {
  it('同目录备份恢复基线：同一安装身份/钥匙串复制备份目录后可恢复', async () => {
    const a = makeInstallation('same', true)
    await activeStoreOf(a).run()
    const backup = join(a.dataDir, 'same-env.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backup,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })
    // 同目录/同 home 的恢复目标必须是新的安装目录；对已有安装目录恢复会被拒绝
    // （避免覆盖现有数据），这里恢复到同 home 下的新目录。
    const restoredTarget = join(a.dataDir, 'restored-same-home')
    const restored = restoreEncryptedBackupToInstallation({
      backupFile: backup,
      passphrase: PASSPHRASE,
      encryptedRoot: restoredTarget,
      provider: a.provider,
    })
    expect(restored.protectedByInstanceKey).toBe(true)
    // 同环境复制只能证明备份文件可回灌，不能作为跨安装恢复证据。
    expect(restored.summary.messages).toBeGreaterThan(0)
    // 恢复到已有数据的目录被明确拒绝
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile: backup,
        passphrase: PASSPHRASE,
        encryptedRoot: a.encryptedRoot,
        provider: a.provider,
      }),
    ).toThrow(BackupError)
  })

  it('全新 home + 全新安装身份 + 全新 MockKeyring：使用口令恢复材料恢复任务/分析/事件', async () => {
    const a = makeInstallation('A', true)
    const migrated = await activeStoreOf(a).run()
    expect(migrated.state).toBe('completed')
    const backupA = join(a.dataDir, 'export-a.niomabak')
    const created = createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupA,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })
    expect(created.manifest.files.some((f) => f.path === 'sessions/s0001/tasks.json')).toBe(true)
    expect(created.manifest.files.some((f) => f.path === 'sessions/s0001/analysis.json')).toBe(true)
    const rawBackup = readFileSync(backupA, 'utf8')
    expect(rawBackup).not.toContain(TASK_MARKER)
    expect(rawBackup).not.toContain(ANALYSIS_MARKER)

    // B：全新临时 home、全新安装实例、独立 MockKeyring 根密钥。
    const b = makeInstallation('B', false)
    const restored = restoreEncryptedBackupToInstallation({
      backupFile: backupA,
      passphrase: PASSPHRASE,
      encryptedRoot: b.encryptedRoot,
      provider: b.provider,
    })
    expect(restored.summary).toEqual(created.manifest.summary)
    expect(b.provider.describe().instanceId).not.toBe(a.provider.describe().instanceId)
    expect(b.keyring).not.toBe(a.keyring)
    expect(existsSync(b.legacyDir)).toBe(false)

    const bFiles = readAll(activeStoreOf(b).activeStore())
    expect(bFiles['sessions/s0001/tasks.json']!.toString('utf8')).toContain(TASK_MARKER)
    expect(bFiles['sessions/s0001/analysis.json']!.toString('utf8')).toContain(ANALYSIS_MARKER)
    // B 的加密目录内没有明文业务标记，也没有复制 A 的密钥注册表。
    const bScanDir = join(b.encryptedRoot)
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = join(dir, e.name)
      return e.isDirectory() ? walk(full) : [full]
    })
    for (const file of walk(bScanDir)) {
      const data = readFileSync(file)
      expect(data.includes(Buffer.from(TASK_MARKER))).toBe(false)
      expect(data.includes(Buffer.from(ANALYSIS_MARKER))).toBe(false)
    }
    // 原安装 A 仍可用且未被 B 影响。
    expect(readAll(activeStoreOf(a).activeStore())['sessions/s0001/tasks.json']!.toString('utf8')).toContain(TASK_MARKER)
  })

  it('错误恢复材料拒绝恢复；原密钥不可用明确失败；目标已有数据不被覆盖', async () => {
    const a = makeInstallation('A2', true)
    await activeStoreOf(a).run()
    const backupA = join(a.dataDir, 'export-a2.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupA,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })

    // 7. 错误口令
    const b = makeInstallation('B2', false)
    try {
      restoreEncryptedBackupToInstallation({
        backupFile: backupA,
        passphrase: 'wrong-passphrase-0000',
        encryptedRoot: b.encryptedRoot,
        provider: b.provider,
      })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupError)
      expect((error as BackupError).code).toBe('CREDENTIAL_INVALID')
    }
    expect(existsSync(join(b.encryptedRoot, 'migration-state.json'))).toBe(false)

    // 7. 备份文件损坏（截断密文）
    const corrupt = join(a.dataDir, 'corrupt.niomabak')
    const raw = readFileSync(backupA, 'utf8')
    writeFileSync(corrupt, raw.slice(0, Math.floor(raw.length * 0.5)), 'utf8')
    try {
      restoreEncryptedBackupToInstallation({
        backupFile: corrupt,
        passphrase: PASSPHRASE,
        encryptedRoot: b.encryptedRoot,
        provider: b.provider,
      })
      throw new Error('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupError)
      expect(['INTEGRITY_FAILED', 'FORMAT_UNSUPPORTED']).toContain((error as BackupError).code)
    }

    // 5. 原密钥不可用：用另一个 MockKeyring 根密钥访问 A 的密文，显式失败不返回空数据
    const wrongKeyring = new MockSystemKeyring('wrong-acct', randomBytes(32))
    const wrongProvider = new FileKeyProvider({
      dataDir: a.dataDir,
      keyring: wrongKeyring,
    })
    expect(() =>
      new StorageMigrator({
        sourceDir: a.legacyDir,
        encryptedRoot: a.encryptedRoot,
        provider: wrongProvider,
      }).activeStore(),
    ).toThrow(/KEY_|原数据未改动/)
    // 原安装 A 的文件与身份未受影响。
    expect(activeStoreOf(a).activeStore().listFiles().some((f) => f.path === 'projects.json.enc')).toBe(true)
  })

  it('加密实验目录原样拷贝到新 home + 新 MockKeyring：不能作为跨安装恢复，读取明确失败', () => {
    const homeA = tempDir('r21-exp-a-')
    const rootA = join(homeA, 'encrypted-experiment')
    const keyringA = new MockSystemKeyring('exp-a', randomBytes(32))
    const providerA = new FileKeyProvider({
      dataDir: join(rootA, 'keys'),
      keyring: keyringA,
      namespace: 'experiment',
    })
    createInitialStorageState({ rootDir: rootA, installationId: providerA.instanceId })
    const bundleA = createEncryptedExperimentStorage({ rootDir: rootA, provider: providerA })
    const tasksA = bundleA.taskStoreFactory()
    const analysisA = bundleA.analysisStoreFactory()
    tasksA.plan('s1', [TASK_MARKER])
    analysisA.save({
      sessionId: 's1',
      stage: 'analyzing',
      requirement: ANALYSIS_MARKER,
      expertIds: [],
      proposals: [],
      versions: [],
      rounds: 0,
      createdAt: 1,
      updatedAt: 1,
    } as never)

    // 同目录复制几乎等于搬迁整个数据根：同环境基线可读（不算跨安装）。
    const homeSame = tempDir('r21-exp-same-')
    cpSync(rootA, join(homeSame, 'encrypted-experiment'), { recursive: true })
    const providerSame = new FileKeyProvider({
      dataDir: join(homeSame, 'encrypted-experiment', 'keys'),
      keyring: keyringA,
      namespace: 'experiment',
    })
    const sameBundle = createEncryptedExperimentStorage({
      rootDir: join(homeSame, 'encrypted-experiment'),
      provider: providerSame,
    })
    expect(sameBundle.taskStoreFactory().list('s1')[0]?.text).toBe(TASK_MARKER)

    // 新 home + 全新 MockKeyring：复制目录不是受支持的跨安装恢复材料。
    const homeB = tempDir('r21-exp-b-')
    cpSync(rootA, join(homeB, 'encrypted-experiment'), { recursive: true })
    const keyringB = new MockSystemKeyring('exp-b', randomBytes(32))
    const providerB = new FileKeyProvider({
      dataDir: join(homeB, 'encrypted-experiment', 'keys'),
      keyring: keyringB,
      namespace: 'experiment',
    })
    const bundleB = createEncryptedExperimentStorage({
      rootDir: join(homeB, 'encrypted-experiment'),
      provider: providerB,
    })
    expect(() => bundleB.taskStoreFactory().list('s1')).toThrow()
    expect(() =>
      bundleB.analysisStoreFactory().get('s1'),
    ).toThrow()
    void summarizeFileMap
  })
})
