import { createCipheriv, randomBytes, scryptSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BackupError,
  createEncryptedBackup,
  readEncryptedBackup,
  recoverInterruptedRestore,
  restoreEncryptedBackup,
} from './backup'
import { summarizeDirectory, writeSyntheticLegacyStorage } from './synthetic'

/**
 * B1–B10：备份恢复并发冲突、目标保护、暂存恢复与 manifest 路径校验。
 * 全部使用隔离临时目录与合成数据。
 */

const tempDirs: string[] = []
function tempDir(prefix = 'nioma-b-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* ignore */
    }
    for (const entry of readdirSync(dir)) {
      try {
        chmodSync(join(dir, entry), 0o700)
      } catch {
        /* ignore */
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const PASSPHRASE = 'synthetic-口令-2026-backup'

function makeBackup(root: string, sessions = 2, messages = 3): {
  sourceDir: string
  backupFile: string
  summary: ReturnType<typeof summarizeDirectory>
} {
  const sourceDir = join(root, 'source')
  writeSyntheticLegacyStorage(sourceDir, {
    sessions,
    messagesPerSession: messages,
  })
  const backupFile = join(root, 'backup.niomabak')
  createEncryptedBackup({
    sourceDir,
    outputFile: backupFile,
    passphrase: PASSPHRASE,
    sourceInstanceId: 'instance-a',
  })
  const { manifest } = readEncryptedBackup(backupFile, PASSPHRASE)
  return { sourceDir, backupFile, summary: manifest.summary }
}

function stagingEntries(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes('.restore-tmp-') || name.endsWith('.journal.json'))
}

function childFixture(): string {
  return join(__dirname, 'fixtures', 'restore-child.ts')
}

function runChild(args: string[], wait = true): ReturnType<typeof spawnSync> {
  return spawnSync(process.execPath, [childFixture(), ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    ...(wait ? {} : {}),
  })
}

describe('B1–B10 备份恢复目标并发安全', () => {
  it('B1 目标目录初始为空，恢复期间产生新文件：冲突保留新文件，不递归删除', () => {
    const root = tempDir()
    const { backupFile, summary } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    let injected = false
    expect(() =>
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point) => {
            if (point === 'staging-verified' && !injected) {
              injected = true
              writeFileSync(join(targetDir, 'concurrent-user-file.txt'), 'must survive')
            }
          },
        },
      }),
    ).toThrowError(BackupError)
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
      })
    } catch (error) {
      expect((error as BackupError).code).toBe('RESTORE_CONFLICT')
    }
    expect(readFileSync(join(targetDir, 'concurrent-user-file.txt'), 'utf8')).toBe('must survive')
    expect(readdirSync(targetDir)).toEqual(['concurrent-user-file.txt'])
    expect(stagingEntries(root)).toEqual([])
    expect(summary.projects).toBeGreaterThan(0)
  })

  it('B1 并发写入 hook 生效且新文件完整', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point) => {
            if (point === 'staging-verified') {
              writeFileSync(join(targetDir, 'concurrent.txt'), 'keep')
            }
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('RESTORE_CONFLICT')
    expect(readFileSync(join(targetDir, 'concurrent.txt'), 'utf8')).toBe('keep')
    expect(existsSync(join(targetDir, 'projects.json'))).toBe(false)
    expect(stagingEntries(root)).toEqual([])
  })

  it('B2 目标目录初始不存在，恢复期间被创建：冲突保留新目录数据', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetDir = join(root, 'new-target')
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point) => {
            if (point === 'staging-verified') {
              mkdirSync(targetDir)
              writeFileSync(join(targetDir, 'created-during-restore.txt'), 'keep')
            }
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('RESTORE_CONFLICT')
    expect(readFileSync(join(targetDir, 'created-during-restore.txt'), 'utf8')).toBe('keep')
    expect(readdirSync(targetDir)).toEqual(['created-during-restore.txt'])
    expect(stagingEntries(root)).toEqual([])
  })

  it('B3 目标目录被替换为软链接：拒绝切换并保留链接与目标数据', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    const linkDestination = join(root, 'link-destination')
    mkdirSync(linkDestination)
    writeFileSync(join(linkDestination, 'inside.txt'), 'keep-me')
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point) => {
            if (point === 'staging-verified') {
              rmSync(targetDir, { recursive: true, force: true })
              symlinkSync(linkDestination, targetDir)
            }
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('RESTORE_CONFLICT')
    expect(readFileSync(join(linkDestination, 'inside.txt'), 'utf8')).toBe('keep-me')
    expect(readdirSync(linkDestination)).toEqual(['inside.txt'])
    // 目标位置仍是软链接（没有被替换/删除）。
    expect(() => readFileSync(join(targetDir, 'inside.txt'), 'utf8')).not.toThrow()
    expect(stagingEntries(root)).toEqual([])
  })

  it('B4 恢复过程中应用退出：目标不变，可定位并清理暂存后重新恢复', () => {
    const root = tempDir()
    const { backupFile, summary } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    const child = runChild([
      backupFile,
      targetDir,
      PASSPHRASE,
      JSON.stringify({ exitAt: 'staging-file-written', exitDetail: 2 }),
    ])
    expect(child.status).toBe(70)
    expect(readdirSync(targetDir)).toEqual([])
    const leftovers = stagingEntries(root)
    expect(leftovers.length).toBeGreaterThan(0)
    const listed = recoverInterruptedRestore({ targetDir, action: 'discard' })
    expect(listed.discarded.length).toBeGreaterThan(0)
    expect(stagingEntries(root)).toEqual([])
    expect(readdirSync(targetDir)).toEqual([])

    // 中断后正常恢复仍成功且内容一致。
    const restored = restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
    expect(restored.summary).toEqual(summary)
    expect(summarizeDirectory(targetDir)).toEqual(summary)
  })

  it('B5 恢复期间空间不足/写入失败：不留下半截安装，目标原有数据不变', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    writeFileSync(join(targetDir, 'existing.txt'), 'existing')
    let code = ''
    try {
      // 目标已有数据：直接冲突，不进入写入。
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point, detail) => {
            if (point === 'staging-file-written' && detail === 1) {
              const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
              error.code = 'ENOSPC'
              throw error
            }
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('RESTORE_CONFLICT')
    expect(readFileSync(join(targetDir, 'existing.txt'), 'utf8')).toBe('existing')

    // 空目标 + 写入阶段 ENOSPC：暂存清理，目标保持空。
    const emptyTarget = join(root, 'empty-target')
    mkdirSync(emptyTarget)
    let writeErrorCode = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir: emptyTarget,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point, detail) => {
            if (point === 'staging-file-written' && detail === 1) {
              const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
              error.code = 'ENOSPC'
              throw error
            }
          },
        },
      })
    } catch (error) {
      writeErrorCode = (error as BackupError).code
    }
    expect(writeErrorCode).toBe('TARGET_INVALID')
    expect(readdirSync(emptyTarget)).toEqual([])
    expect(stagingEntries(root)).toEqual([])

    // 备份解压体积超过限制：读取阶段拒绝，不创建任何目标内容。
    const limitedTarget = join(root, 'limited-target')
    expect(() =>
      restoreEncryptedBackup({
        backupFile,
        targetDir: limitedTarget,
        passphrase: PASSPHRASE,
        limits: { maxTotalBytes: 8 },
      }),
    ).toThrowError(BackupError)
    expect(existsSync(limitedTarget)).toBe(false)
  })

  it('B6 恢复期间目标目录权限变化：明确失败，不覆盖原数据，权限恢复后可恢复', () => {
    const root = tempDir()
    const { backupFile, summary } = makeBackup(root)
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point) => {
            if (point === 'staging-verified') chmodSync(targetDir, 0o000)
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    } finally {
      chmodSync(targetDir, 0o700)
    }
    expect(['RESTORE_CONFLICT', 'TARGET_INVALID']).toContain(code)
    expect(readdirSync(targetDir)).toEqual([])
    expect(stagingEntries(root)).toEqual([])
    const restored = restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
    expect(restored.summary).toEqual(summary)
  })

  it('B7 恢复校验失败：拒绝切换并清理本次暂存，目标不变', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const fileCount = Object.keys(readEncryptedBackup(backupFile, PASSPHRASE).files).length
    const targetDir = join(root, 'target')
    mkdirSync(targetDir)
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        hooks: {
          onCheckpoint: (point, detail) => {
            if (point === 'staging-file-written' && detail === fileCount) {
              const staging = stagingEntries(root).find((name) =>
                name.includes('.restore-tmp-') && !name.endsWith('.journal.json'),
              )!
              const stagingDir = join(root, staging)
              const findFile = (dir: string): string | null => {
                for (const entry of readdirSync(dir, { withFileTypes: true })) {
                  if (entry.isFile()) return join(dir, entry.name)
                  if (entry.isDirectory()) {
                    const nested = findFile(join(dir, entry.name))
                    if (nested) return nested
                  }
                }
                return null
              }
              const first = findFile(stagingDir)
              if (first) writeFileSync(first, '{"corrupted":true}\n')
            }
          },
        },
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('INTEGRITY_FAILED')
    expect(readdirSync(targetDir)).toEqual([])
    expect(stagingEntries(root)).toEqual([])
  })

  it('B8 两个恢复操作同时指向同一目标：第二个明确冲突，不破坏第一个结果', async () => {
    const root = tempDir()
    const { backupFile, summary } = makeBackup(root)
    const targetDir = join(root, 'target')
    const readyFile = join(root, 'child-ready')
    const goFile = join(root, 'child-go')
    const child = spawn(
      process.execPath,
      [
        childFixture(),
        backupFile,
        targetDir,
        PASSPHRASE,
        JSON.stringify({ holdAt: 'staging-verified', readyFile, goFile }),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const childExit = new Promise<number | null>((resolveExit) => {
      child.on('exit', (code) => resolveExit(code))
    })
    const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
    const deadline = Date.now() + 10_000
    while (!existsSync(readyFile) && Date.now() < deadline) await sleep(20)
    expect(existsSync(readyFile)).toBe(true)
    let conflictCode = ''
    try {
      restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
    } catch (error) {
      conflictCode = (error as BackupError).code
    }
    expect(conflictCode).toBe('RESTORE_CONFLICT')
    writeFileSync(goFile, 'go')
    expect(await childExit).toBe(0)
    expect(summarizeDirectory(targetDir)).toEqual(summary)
  })

  it('B9 恢复到独立新目录成功：完整校验、无暂存/锁残留', () => {
    const root = tempDir()
    const { backupFile, summary } = makeBackup(root)
    const targetDir = join(root, 'independent-new-dir')
    const result = restoreEncryptedBackup({
      backupFile,
      targetDir,
      passphrase: PASSPHRASE,
      mode: 'new-directory',
    })
    expect(result.targetDir).toBe(targetDir)
    expect(result.summary).toEqual(summary)
    expect(summarizeDirectory(targetDir)).toEqual(summary)
    expect(readdirSync(root).filter((name) => name.includes('restore-tmp') || name.includes('restore-lock'))).toEqual([])
  })

  it('B10 恢复过程中已存在的数据保持完整（含新目录模式拒绝覆盖）', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetDir = join(root, 'existing')
    mkdirSync(targetDir)
    writeFileSync(join(targetDir, 'projects.json'), '{"existing":true}\n')
    writeFileSync(join(targetDir, 'notes.txt'), 'user data')
    let code = ''
    try {
      restoreEncryptedBackup({
        backupFile,
        targetDir,
        passphrase: PASSPHRASE,
        mode: 'new-directory',
      })
    } catch (error) {
      code = (error as BackupError).code
    }
    expect(code).toBe('RESTORE_CONFLICT')
    expect(readFileSync(join(targetDir, 'projects.json'), 'utf8')).toBe('{"existing":true}\n')
    expect(readFileSync(join(targetDir, 'notes.txt'), 'utf8')).toBe('user data')
    // 即使不是新目录模式，已有数据仍被拒绝覆盖。
    try {
      restoreEncryptedBackup({ backupFile, targetDir, passphrase: PASSPHRASE })
      throw new Error('should conflict')
    } catch (error) {
      expect((error as BackupError).code).toBe('RESTORE_CONFLICT')
    }
    expect(readdirSync(targetDir).sort()).toEqual(['notes.txt', 'projects.json'])
  })
})

describe('备份 manifest 路径与完整性校验', () => {
  function encodeBackup(
    manifest: Record<string, unknown>,
    files: Array<{ path: string; data: Buffer }>,
  ): Buffer {
    const salt = randomBytes(16)
    const kdf = { name: 'scrypt', N: 1024, r: 8, p: 1, salt: salt.toString('base64') }
    const key = scryptSync(PASSPHRASE, salt, 32, { N: 1024, r: 8, p: 1 })
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const aad = Buffer.from(
      `NIOMA-BACKUP|1|scrypt|${kdf.N}|${kdf.r}|${kdf.p}|${kdf.salt}`,
      'utf8',
    )
    cipher.setAAD(aad)
    const payload = JSON.stringify({
      manifest: {
        createdAt: 1,
        formatVersion: 1,
        sourceInstanceId: 'synthetic',
        files: files.map((item) => ({
          path: item.path,
          bytes: item.data.length,
          sha256: 'x',
        })),
        summary: {},
        excluded: [],
        sensitivityNotice: 'synthetic',
        ...manifest,
      },
      files: files.map((item) => ({ path: item.path, data: item.data.toString('base64') })),
    })
    const ct = Buffer.concat([cipher.update(Buffer.from(payload, 'utf8')), cipher.final()])
    const tag = cipher.getAuthTag()
    const header = {
      format: 'nioma-backup',
      version: 1,
      kdf,
      cipher: { alg: 'aes-256-gcm', iv: iv.toString('base64'), tag: tag.toString('base64') },
      ciphertext: ct.toString('base64'),
    }
    return Buffer.from(`${JSON.stringify(header)}\n`, 'utf8')
  }

  function expectRejected(buffer: Buffer, code: string): void {
    const dir = tempDir()
    const file = join(dir, 'malicious.niomabak')
    writeFileSync(file, buffer)
    try {
      readEncryptedBackup(file, PASSPHRASE)
      throw new Error('should be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(BackupError)
      expect((error as BackupError).code).toBe(code)
    }
  }

  it('拒绝绝对路径、上级逃逸、非法路径组成、重复与冲突路径与超限', () => {
    const data = Buffer.from('{}')
    expectRejected(encodeBackup({}, [{ path: '/etc/passwd', data }]), 'PATH_INVALID')
    expectRejected(encodeBackup({}, [{ path: '../escape.txt', data }]), 'PATH_INVALID')
    expectRejected(encodeBackup({}, [{ path: 'a/../../escape.txt', data }]), 'PATH_INVALID')
    expectRejected(encodeBackup({}, [{ path: 'a\\b.txt', data }]), 'PATH_INVALID')
    expectRejected(encodeBackup({}, [{ path: './a.txt', data }]), 'PATH_INVALID')
    expectRejected(
      encodeBackup({}, [
        { path: 'a.txt', data },
        { path: 'a.txt', data },
      ]),
      'PATH_INVALID',
    )
    expectRejected(
      encodeBackup({}, [
        { path: 'a', data },
        { path: 'a/b.txt', data },
      ]),
      'PATH_INVALID',
    )
    expectRejected(encodeBackup({}, [{ path: 'a.txt', data }]), 'INTEGRITY_FAILED')
    // 文件数量超限
    const dir = tempDir()
    const file = join(dir, 'limit.niomabak')
    const sourceDir = join(dir, 'src')
    writeSyntheticLegacyStorage(sourceDir, { sessions: 1, messagesPerSession: 1 })
    const backupFile = join(dir, 'b.niomabak')
    createEncryptedBackup({
      sourceDir,
      outputFile: backupFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 's',
    })
    expect(() => readEncryptedBackup(backupFile, PASSPHRASE, { maxFiles: 1 })).toThrowError(
      BackupError,
    )
    expect(file).toBeTruthy()
  })

  it('恢复路径日志可清理，不删除其他目标的暂存', () => {
    const root = tempDir()
    const { backupFile } = makeBackup(root)
    const targetA = join(root, 'target-a')
    const targetB = join(root, 'target-b')
    mkdirSync(targetA)
    mkdirSync(targetB)
    const child = runChild([
      backupFile,
      targetA,
      PASSPHRASE,
      JSON.stringify({ exitAt: 'staging-created' }),
    ])
    expect(child.status).toBe(70)
    expect(recoverInterruptedRestore({ targetDir: targetB, action: 'discard' }).discarded).toEqual([])
    const cleanedA = recoverInterruptedRestore({ targetDir: targetA, action: 'discard' })
    expect(cleanedA.discarded.length).toBe(1)
    expect(stagingEntries(root)).toEqual([])
  })
})
