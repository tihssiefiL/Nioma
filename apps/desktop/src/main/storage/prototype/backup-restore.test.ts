import { setFixtureMode } from '../../test-permissions'
import {
  existsSync,
  mkdirSync,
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
  createEncryptedBackup,
  readEncryptedBackup,
  restoreEncryptedBackup,
} from './backup'
import {
  summarizeDirectory,
  writeSyntheticLegacyStorage,
  writeSyntheticSecrets,
  type StorageSummary,
} from './synthetic'

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-backup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      setFixtureMode(dir, 0o700)
    } catch {
      /* 忽略 */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const PASSPHRASE = 'synthetic-口令-2026-backup'

function sourceFixture(sessions = 4, messagesPerSession = 8): {
  sourceDir: string
  expected: StorageSummary
} {
  const root = tempDir()
  const sourceDir = join(root, 'device-a')
  const expected = writeSyntheticLegacyStorage(sourceDir, { sessions, messagesPerSession })
  writeSyntheticSecrets(sourceDir)
  return { sourceDir, expected }
}

describe('用户主动导出的加密备份与跨设备恢复（隔离合成数据）', () => {
  it('备份 → 新安装目录恢复：项目/会话/消息/顺序/工具/任务/记忆/费用/附件/中文一致', () => {
    const { sourceDir, expected } = sourceFixture(4, 8)
    const backupFile = join(tempDir(), 'nioma-backup.niomabak')
    const created = createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-device-a',
    })
    expect(created.manifest.files.length).toBeGreaterThan(0)
    // 敏感凭据不进入备份清单，备份密文不包含明文内容或凭据标记。
    const manifestPaths = created.manifest.files.map((file) => file.path)
    for (const excluded of [
      'channels.json',
      'secret-keys.json',
      'secrets.v2.json',
      'remote-config.json',
      'remote-identity.json',
      'mcp.json',
      'worker-config.json',
    ]) {
      expect(manifestPaths).not.toContain(excluded)
    }
    const backupRaw = readFileSync(backupFile, 'utf8')
    expect(backupRaw).not.toContain('中文消息')
    expect(backupRaw).not.toContain('SENSITIVE-CHANNEL-KEY')
    expect(backupRaw).not.toContain('SENSITIVE-PAIRING')
    expect(backupRaw).not.toContain('合成项目')

    // 模拟另一台电脑/新安装：全新临时目录，没有原设备密钥与系统钥匙串。
    const targetDir = join(tempDir('nioma-device-b-'), 'fresh-install')
    const restored = restoreEncryptedBackup({
      backupFile,
      targetDir,
      passphrase: PASSPHRASE,
    })
    // 备份按白名单导出：恢复结果与备份清单一致，且源数据的关键语义项完整保留。
    expect(restored.summary).toEqual(created.manifest.summary)
    expect(restored.summary.projects).toBe(expected.projects)
    expect(restored.summary.messageOrderHash).toBe(expected.messageOrderHash)
    expect(restored.summary.usageRecords).toBe(expected.usageRecords)
    expect(restored.summary.memoryEntries).toBe(expected.memoryEntries)
    expect(restored.summary.sessions).toBe(4)
    expect(restored.summary.messages).toBe(32)
    expect(restored.summary.hasCjkText).toBe(true)
    expect(restored.summary.binaryAttachmentSha).toBe(expected.binaryAttachmentSha)
    expect(restored.summary.taskLinks).toEqual(expected.taskLinks)
    expect(restored.summary.messageOrderHash).toBe(expected.messageOrderHash)
    expect(restored.manifest.files.some((file) => file.path === 'channels.json')).toBe(false)
    expect(existsSync(join(targetDir, 'channels.json'))).toBe(false)
    // 恢复后的明文内容与源一致（含中文与特殊字符）。
    const restoredProjects = readFileSync(join(targetDir, 'projects.json'), 'utf8')
    expect(restoredProjects).toContain('合成项目')
    expect(summarizeDirectory(targetDir)).toEqual(created.manifest.summary)
    // 源设备数据未被修改。
    const sourceSummary = summarizeDirectory(sourceDir)
    expect(sourceSummary.projects).toBe(expected.projects)
  })

  it('错误口令：明确失败且目标目录不被创建/修改', () => {
    const { sourceDir } = sourceFixture(2, 4)
    const backupFile = join(tempDir(), 'backup.niomabak')
    createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    const targetRoot = tempDir('nioma-wrong-pass-')
    const targetDir = join(targetRoot, 'target')
    try {
      restoreEncryptedBackup({ backupFile, targetDir, passphrase: 'wrong-passphrase-123' })
      throw new Error('should fail')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupError)
      expect((error as BackupError).code).toBe('CREDENTIAL_INVALID')
      expect((error as BackupError).message).not.toContain('合成')
    }
    expect(existsSync(targetDir)).toBe(false)
    expect(readdirSync(targetRoot)).toEqual([])
  })

  it('备份版本不支持与内容被篡改：安全退出，不触碰目标', () => {
    const { sourceDir } = sourceFixture(2, 3)
    const backupFile = join(tempDir(), 'backup.niomabak')
    createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    const targetRoot = tempDir('nioma-version-')
    const targetDir = join(targetRoot, 'target')

    // 版本字段改成未来版本：在解密之前就明确拒绝。
    const original = readFileSync(backupFile, 'utf8')
    const header = JSON.parse(original) as { version: number }
    header.version = 99
    const futureFile = join(tempDir(), 'future.niomabak')
    writeFileSync(futureFile, JSON.stringify(header))
    try {
      restoreEncryptedBackup({ backupFile: futureFile, targetDir, passphrase: PASSPHRASE })
      throw new Error('should fail')
    } catch (error) {
      expect((error as BackupError).code).toBe('VERSION_UNSUPPORTED')
    }
    expect(existsSync(targetDir)).toBe(false)

    // 篡改密文一个字节：认证失败，明确提示凭据错误或损坏，目标不变。
    const tampered = JSON.parse(original) as { ciphertext: string }
    const ct = Buffer.from(tampered.ciphertext, 'base64')
    ct[10] = (ct[10] ?? 0) ^ 0xff
    tampered.ciphertext = ct.toString('base64')
    const tamperedFile = join(tempDir(), 'tampered.niomabak')
    writeFileSync(tamperedFile, JSON.stringify(tampered))
    try {
      restoreEncryptedBackup({ backupFile: tamperedFile, targetDir, passphrase: PASSPHRASE })
      throw new Error('should fail')
    } catch (error) {
      expect((error as BackupError).code).toBe('CREDENTIAL_INVALID')
    }
    expect(existsSync(targetDir)).toBe(false)

    // 读接口在内容校验失败时不会返回半截数据。
    expect(() => readEncryptedBackup(tamperedFile, PASSPHRASE)).toThrowError(BackupError)
  })

  it('目标已有安装数据：拒绝覆盖并保持原目录不变', () => {
    const { sourceDir } = sourceFixture(2, 3)
    const backupFile = join(tempDir(), 'backup.niomabak')
    createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    const targetDir = join(tempDir('nioma-existing-'), 'install')
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(join(targetDir, 'projects.json'), '{"existing":true}\n')
    try {
      restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
      throw new Error('should fail')
    } catch (error) {
      expect((error as BackupError).code).toBe('RESTORE_CONFLICT')
    }
    expect(readFileSync(join(targetDir, 'projects.json'), 'utf8')).toBe('{"existing":true}\n')
    expect(readdirSync(targetDir)).toEqual(['projects.json'])
  })

  it('弱口令与恢复目录写入失败：明确错误，不留下半截安装', () => {
    const { sourceDir } = sourceFixture(1, 2)
    const backupFile = join(tempDir(), 'backup.niomabak')
    expect(() =>
      createEncryptedBackup({
        sourceDir,
        outputFile: backupFile,
        passphrase: 'short',
        sourceInstanceId: 'instance-a',
      }),
    ).toThrowError(/至少需要 8/)

    createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    const parent = tempDir('nioma-readonly-')
    setFixtureMode(parent, 0o500)
    const targetDir = join(parent, 'install')
    try {
      restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
      throw new Error('should fail')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupError)
      expect((error as BackupError).code).toBe('TARGET_INVALID')
    } finally {
      setFixtureMode(parent, 0o700)
    }
    expect(existsSync(targetDir)).toBe(false)
  })

  it('备份内容密文按口令派生：同一份数据两次导出密文不同且均可恢复', () => {
    const { sourceDir, expected } = sourceFixture(1, 2)
    const file1 = join(tempDir(), 'b1.niomabak')
    const file2 = join(tempDir(), 'b2.niomabak')
    createEncryptedBackup({
      sourceDir,
      outputFile: file1,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    createEncryptedBackup({
      sourceDir,
      outputFile: file2,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'instance-a',
    })
    expect(readFileSync(file1, 'utf8')).not.toBe(readFileSync(file2, 'utf8'))
    const restored1 = restoreEncryptedBackup({
      backupFile: file1,
      targetDir: join(tempDir('nioma-r1-'), 't'),
      passphrase: PASSPHRASE,
    })
    const restored2 = restoreEncryptedBackup({
      backupFile: file2,
      targetDir: join(tempDir('nioma-r2-'), 't'),
      passphrase: PASSPHRASE,
    })
    expect(restored1.summary.sessions).toBe(expected.sessions)
    expect(restored1.summary.messageOrderHash).toBe(expected.messageOrderHash)
    expect(restored2.summary).toEqual(restored1.summary)
  })
})
