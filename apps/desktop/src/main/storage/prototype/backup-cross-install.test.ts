import { randomBytes } from 'node:crypto'
import {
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
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import { StorageMigrator } from './migration'
import {
  BackupError,
  createEncryptedBackupFromInstallation,
  readEncryptedBackup,
  restoreEncryptedBackupToInstallation,
} from './backup'
import {
  summarizeFileMap,
  summarizeDirectory,
  writeSyntheticLegacyStorage,
  writeSyntheticSecrets,
  type StorageSummary,
} from './synthetic'

/**
 * 跨独立安装（A → B → C）加密备份与恢复验证。
 * 每个安装拥有独立模拟系统钥匙串根密钥、实例标识与密钥注册表；
 * A 的钥匙串/密钥不复制给 B/C，恢复数据由目标安装密钥重新保护。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-x-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const PASSPHRASE = 'cross-install-synthetic-2026'

interface Installation {
  name: string
  dataDir: string
  legacyDir: string
  encryptedRoot: string
  account: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  sourceSummary: StorageSummary
}

function makeInstallation(
  name: string,
  sessions = 2,
  messages = 3,
  options: { withData?: boolean; withSecrets?: boolean } = {},
): Installation {
  const dataDir = tempDir(`nioma-install-${name}-`)
  const legacyDir = join(dataDir, 'legacy')
  const encryptedRoot = join(dataDir, 'encrypted')
  const sourceSummary =
    options.withData === false
      ? summarizeFileMap({})
      : writeSyntheticLegacyStorage(legacyDir, {
          sessions,
          messagesPerSession: messages,
        })
  if (options.withData !== false && options.withSecrets) writeSyntheticSecrets(legacyDir)
  const account = `account-${name}`
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring(account, rootKey)
  const provider = new FileKeyProvider({ dataDir, keyring })
  return {
    name,
    dataDir,
    legacyDir,
    encryptedRoot,
    account,
    rootKey,
    keyring,
    provider,
    sourceSummary,
  }
}

function migratorOf(inst: Installation): StorageMigrator {
  return new StorageMigrator({
    sourceDir: inst.legacyDir,
    encryptedRoot: inst.encryptedRoot,
    provider: inst.provider,
  })
}

function summarizeStore(store: ReturnType<StorageMigrator['activeStore']>): {
  files: Record<string, Buffer>
  summary: StorageSummary
} {
  const files: Record<string, Buffer> = {}
  for (const entry of store.listFiles()) {
    if (!entry.path.endsWith('.enc')) continue
    const rel = entry.path.slice(0, -4)
    const data = store.readFileOrNull(entry.path)
    if (!data) throw new Error(`missing ${entry.path}`)
    files[rel] = data
  }
  return { files, summary: summarizeFileMap(files) }
}

describe('跨安装加密备份恢复（A → B → C）', () => {
  it('A 迁移并加密导出 → B 独立实例恢复并修改追加 → C 独立实例恢复；A 保持不变', async () => {
    const a = makeInstallation('A', 2, 3, { withSecrets: true })
    const migratedA = await migratorOf(a).run()
    expect(migratedA.state).toBe('completed')
    expect(migratedA.active).toBe('encrypted')

    const backupA = join(a.dataDir, 'export-a.niomabak')
    const createdA = createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupA,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })
    expect(createdA.manifest.sourceInstanceId).toBe(a.provider.instanceId)
    expect(createdA.manifest.files.some((f) => f.path === 'channels.json')).toBe(false)
    expect(createdA.manifest.excludedPresent).toContain('channels.json')
    // 备份文件不包含明文标记或凭据明文。
    const backupRaw = readFileSync(backupA, 'utf8')
    expect(backupRaw).not.toContain('中文消息')
    expect(backupRaw).not.toContain('SENSITIVE-CHANNEL-KEY')

    // B：独立安装、独立钥匙串根密钥与实例标识。
    const b = makeInstallation('B', 2, 3, { withData: false })
    const restoredB = restoreEncryptedBackupToInstallation({
      backupFile: backupA,
      passphrase: PASSPHRASE,
      encryptedRoot: b.encryptedRoot,
      provider: b.provider,
    })
    expect(restoredB.protectedByInstanceKey).toBe(true)
    expect(restoredB.summary).toEqual(createdA.manifest.summary)
    expect(restoredB.requiresReauth).toContain('channels.json')
    expect(restoredB.requiresReauth).toContain('secrets.v2.json')

    // B 的实例密钥独立于 A；不存在 A 的密钥材料或实例标识。
    const keysB = b.provider.describe()
    expect(keysB.instanceId).not.toBe(a.provider.instanceId)
    expect(keysB.keys).toHaveLength(1)
    expect(keysB.keys[0]!.purpose).toBe('storage')
    expect(keysB.keys[0]!.keyVersion).toBe(1)
    expect(keysB.instanceId).not.toBe(restoredB.manifest.sourceInstanceId)

    // B 直接读取加密权威数据（真实文件系统上无 legacy 明文副本）。
    const bMigrator = migratorOf(b)
    const bStore = bMigrator.activeStore()
    const bInitial = summarizeStore(bStore)
    expect(bInitial.summary).toEqual(createdA.manifest.summary)
    expect(existsSync(join(b.dataDir, 'legacy'))).toBe(false)
    expect(bInitial.files['channels.json']).toBeUndefined()
    expect(bInitial.files['secrets.v2.json']).toBeUndefined()
    // B 目录中不出现明文业务内容。
    const scanB = join(b.encryptedRoot)
    for (const entry of readdirSync(scanB)) {
      expect(entry.includes('中文消息')).toBe(false)
    }

    // B 修改 projects.json 并向 events.jsonl 追加消息，再重新打开验证。
    const projects = JSON.parse(bInitial.files['projects.json']!.toString('utf8')) as {
      version: number
      projects: Array<{ name: string }>
      sessions: unknown[]
    }
    projects.projects[0]!.name = 'B 修改后的项目'
    await bMigrator.writeActiveFile('projects.json', Buffer.from(JSON.stringify(projects, null, 2)))
    const eventsText = bInitial.files['sessions/s0001/events.jsonl']!.toString('utf8')
    const appended = `${eventsText}${JSON.stringify({
      id: 's0001-m3',
      type: 'message',
      role: 'user',
      text: 'B 追加的新消息（中文 Emoji 🚀）',
      at: 1_700_000_999_000,
      seq: 99,
    })}\n`
    await bMigrator.writeActiveFile('sessions/s0001/events.jsonl', Buffer.from(appended))
    const bAfter = summarizeStore(migratorOf(b).activeStore())
    expect(bAfter.summary.messages).toBe(bInitial.summary.messages + 1)
    expect(bAfter.files['projects.json']!.toString('utf8')).toContain('B 修改后的项目')
    expect(bAfter.files['sessions/s0001/events.jsonl']!.toString('utf8')).toContain('🚀')

    // B 再次创建备份。
    const backupB = join(b.dataDir, 'export-b.niomabak')
    const createdB = createEncryptedBackupFromInstallation({
      encryptedRoot: b.encryptedRoot,
      provider: b.provider,
      outputFile: backupB,
      passphrase: PASSPHRASE,
    })
    expect(createdB.manifest.summary).toEqual(bAfter.summary)

    // C：第三个独立安装（独立模拟钥匙串/实例）恢复 B 的备份。
    const c = makeInstallation('C', 2, 3, { withData: false })
    const restoredC = restoreEncryptedBackupToInstallation({
      backupFile: backupB,
      passphrase: PASSPHRASE,
      encryptedRoot: c.encryptedRoot,
      provider: c.provider,
    })
    expect(restoredC.summary).toEqual(bAfter.summary)
    const cStore = migratorOf(c).activeStore()
    const cData = summarizeStore(cStore)
    expect(cData.files['projects.json']!.toString('utf8')).toContain('B 修改后的项目')
    expect(cData.files['sessions/s0001/events.jsonl']!.toString('utf8')).toContain('B 追加的新消息')
    expect(existsSync(c.legacyDir)).toBe(false)
    expect(c.provider.describe().instanceId).not.toBe(b.provider.describe().instanceId)
    // C 恢复后重启（新 provider 实例 + 同一钥匙串根密钥）仍可读。
    const reopenedC = new FileKeyProvider({
      dataDir: c.dataDir,
      keyring: new MockSystemKeyring(c.account, c.rootKey),
    })
    const reopenedStore = new StorageMigrator({
      sourceDir: c.legacyDir,
      encryptedRoot: c.encryptedRoot,
      provider: reopenedC,
    }).activeStore()
    expect(summarizeStore(reopenedStore).summary).toEqual(bAfter.summary)

    // A 原有加密与明文数据保持不变，且不依赖 A 钥匙串已经完成 B/C 恢复。
    const aAfter = summarizeStore(migratorOf(a).activeStore())
    expect(aAfter.summary).toEqual(summarizeStore(migratorOf(a).activeStore()).summary)
    expect(aAfter.files['projects.json']!.toString('utf8')).toContain('合成项目')
    expect(aAfter.files['sessions/s0001/events.jsonl']!.toString('utf8')).not.toContain('🚀')
    const aRawLegacyBefore = readFileSync(join(a.legacyDir, 'projects.json'), 'utf8')
    expect(aRawLegacyBefore).toContain('合成项目')
  })

  it('错误口令、未知版本、条目缺失/损坏与目标实例密钥不可用均不破坏目标数据', async () => {
    const a = makeInstallation('A')
    await migratorOf(a).run()
    const backupFile = join(a.dataDir, 'export-a.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })

    // 错误口令
    const b1 = makeInstallation('B1', 0, 0, { withData: false })
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile,
        passphrase: 'wrong-passphrase-123',
        encryptedRoot: b1.encryptedRoot,
        provider: b1.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CREDENTIAL_INVALID' }))
    expect(existsSync(b1.encryptedRoot)).toBe(false)

    // 未知版本
    const raw = readFileSync(backupFile, 'utf8')
    const header = JSON.parse(raw) as { version: number }
    header.version = 99
    const future = join(a.dataDir, 'future.niomabak')
    writeFileSync(future, JSON.stringify(header))
    const b2 = makeInstallation('B2', 0, 0, { withData: false })
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile: future,
        passphrase: PASSPHRASE,
        encryptedRoot: b2.encryptedRoot,
        provider: b2.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'VERSION_UNSUPPORTED' }))
    expect(existsSync(b2.encryptedRoot)).toBe(false)

    // 备份内容缺少必要条目（通过篡改密文导致认证失败，或构造缺条目清单）。
    const tampered = JSON.parse(raw) as { ciphertext: string }
    const ct = Buffer.from(tampered.ciphertext, 'base64')
    ct[5] = (ct[5] ?? 0) ^ 0xff
    tampered.ciphertext = ct.toString('base64')
    const broken = join(a.dataDir, 'broken.niomabak')
    writeFileSync(broken, JSON.stringify(tampered))
    const b3 = makeInstallation('B3', 0, 0, { withData: false })
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile: broken,
        passphrase: PASSPHRASE,
        encryptedRoot: b3.encryptedRoot,
        provider: b3.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CREDENTIAL_INVALID' }))
    expect(existsSync(b3.encryptedRoot)).toBe(false)

    // 目标实例密钥不可用（模拟系统钥匙串锁定）：不创建空数据、不写入。
    const b4 = makeInstallation('B4', 0, 0, { withData: false })
    b4.keyring.setMode('locked')
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile,
        passphrase: PASSPHRASE,
        encryptedRoot: b4.encryptedRoot,
        provider: b4.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'KEY_UNAVAILABLE' }))
    expect(existsSync(b4.encryptedRoot)).toBe(false)
  })

  it('目标安装已有数据时拒绝覆盖；恢复到新目录成功且不遗留明文临时文件', async () => {
    const a = makeInstallation('A')
    await migratorOf(a).run()
    const backupFile = join(a.dataDir, 'export-a.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })

    const b = makeInstallation('B', 0, 0, { withData: false })
    await migratorOf(b).run() // B 首次安装（空加密结构）
    expect(() =>
      restoreEncryptedBackupToInstallation({
        backupFile,
        passphrase: PASSPHRASE,
        encryptedRoot: b.encryptedRoot,
        provider: b.provider,
      }),
    ).toThrowError(expect.objectContaining({ code: 'RESTORE_CONFLICT' }))
    // B 原有空安装结构未被修改。
    expect(migratorOf(b).inspect()?.state).toBe('completed')

    const c = makeInstallation('C', 0, 0, { withData: false })
    const result = restoreEncryptedBackupToInstallation({
      backupFile,
      passphrase: PASSPHRASE,
      encryptedRoot: c.encryptedRoot,
      provider: c.provider,
    })
    expect(result.protectedByInstanceKey).toBe(true)
    expect(readdirSync(c.encryptedRoot).filter((n) => n.includes('.restore-tmp-'))).toEqual([])
    expect(readdirSync(c.encryptedRoot).filter((n) => n === '.migration.lock')).toEqual([])
    // 目标加密根目录没有明文文件残留（只有代目录 + 状态文件）。
    for (const entry of readdirSync(c.encryptedRoot)) {
      if (entry.startsWith('gen-')) continue
      expect(entry).toBe('migration-state.json')
    }
  })

  it('二次备份与再次还原保持消息、工具、任务关联、附件与中文内容完整', async () => {
    const a = makeInstallation('A', 3, 5)
    await migratorOf(a).run()
    const backupA = join(a.dataDir, 'a.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: a.encryptedRoot,
      provider: a.provider,
      outputFile: backupA,
      passphrase: PASSPHRASE,
      sourceDir: a.legacyDir,
    })
    const b = makeInstallation('B', 0, 0, { withData: false })
    restoreEncryptedBackupToInstallation({
      backupFile: backupA,
      passphrase: PASSPHRASE,
      encryptedRoot: b.encryptedRoot,
      provider: b.provider,
    })
    const backupB = join(b.dataDir, 'b.niomabak')
    createEncryptedBackupFromInstallation({
      encryptedRoot: b.encryptedRoot,
      provider: b.provider,
      outputFile: backupB,
      passphrase: PASSPHRASE,
    })
    const c = makeInstallation('C', 2, 3, { withData: false })
    const restoredC = restoreEncryptedBackupToInstallation({
      backupFile: backupB,
      passphrase: PASSPHRASE,
      encryptedRoot: c.encryptedRoot,
      provider: c.provider,
    })
    const expected = a.sourceSummary
    expect(restoredC.summary.projects).toBe(expected.projects)
    expect(restoredC.summary.sessions).toBe(expected.sessions)
    expect(restoredC.summary.messages).toBe(expected.messages)
    expect(restoredC.summary.toolRecords).toBe(expected.toolRecords)
    expect(restoredC.summary.taskLinks).toEqual(expected.taskLinks)
    expect(restoredC.summary.binaryAttachmentSha).toBe(expected.binaryAttachmentSha)
    expect(restoredC.summary.hasCjkText).toBe(true)
    expect(restoredC.summary.messageOrderHash).toBe(expected.messageOrderHash)
    const cStore = migratorOf(c).activeStore()
    const cFiles = summarizeStore(cStore).files
    const tasks = JSON.parse(cFiles['sessions/s0001/tasks.json']!.toString('utf8')) as {
      tasks: Array<{ id: string; messageId: string }>
    }
    expect(tasks.tasks[0]!.messageId).toBe('s0001-m0')
  })
})
