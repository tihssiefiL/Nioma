import { setFixtureMode } from '../test-permissions'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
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
import { BackupError, createEncryptedArchive, readEncryptedArchive } from './prototype/backup'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { AttachmentService } from '../services/attachment-service'
import {
  exportExperimentRecoveryArchive,
  hasIncompleteRestore,
  inspectExperimentRestoreState,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'
import {
  cleanupOrphanStagingDirs,
  readRestoreJournal,
  restoreJournalPath,
  restoreLockPath,
  stagingDirFor,
  writeRestoreJournal,
} from './experiment-restore-journal'
import { recoverCommittedRestore } from './experiment-recovery'
import { assessEncryptedStorageStartup } from './encrypted-experiment'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      setFixtureMode(dir, 0o700)
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

const now = () => 1_700_000_000_000
const PASSPHRASE = 'r24-recovery-passphrase'

interface Install {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
}

function createInstall(prefix: string, salt: string, rootKey?: Buffer): Install {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(`r24-acct-${salt}`, rootKey ?? randomBytes(32))
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

function freshTarget(prefix: string, salt: string, rootKey?: Buffer): {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
} {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(`r24-acct-${salt}`, rootKey ?? randomBytes(32))
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  return { home, root, keyring, provider }
}

function seedAndExport(prefix: string, nonce: string): {
  installA: Install
  sessionId: string
  archive: string
  manifest: ReturnType<typeof exportExperimentRecoveryArchive>['manifest']
} {
  const installA = createInstall(prefix, nonce)
  const projectRoot = tempDir('nioma-r24-project-')
  const store = installA.bundle.projectStoreFactory(installA.home)
  const project = store.createProject({ name: `R24_PROJECT_${nonce}`, root: projectRoot })
  const session = store.createSession({
    projectId: project.id,
    id: `r24-session-${nonce}`,
    title: `R24_SESSION_${nonce}`,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const service = new AttachmentService(
    join(installA.home, 'sessions'),
    undefined,
    installA.bundle.attachmentsPersistence,
  )
  service.createText(session.id, `R24_ATTACH_${nonce}`)
  const archive = join(installA.home, `recovery-${nonce}.niomabak`)
  const result = exportExperimentRecoveryArchive({
    rootDir: installA.root,
    provider: installA.provider,
    outputFile: archive,
    passphrase: PASSPHRASE,
    now,
  })
  try {
    installA.bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  return { installA, sessionId: session.id, archive, manifest: result.manifest }
}

function expectBackupError(fn: () => unknown): BackupError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(BackupError)
    return error as BackupError
  }
  throw new Error('expected BackupError')
}

describe('round24 restore transaction safety', () => {
  it('P0 post-commit exception must not recursively delete unrelated user data', () => {
    const nonce = randomBytes(4).toString('hex')
    const { sessionId, archive } = seedAndExport('nioma-r24-p0-a-', nonce)
    const target = freshTarget('nioma-r24-p0-b-', `target-${nonce}`)

    let thrown: unknown
    try {
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'after-commit-before-cleanup') {
              writeFileSync(join(target.root, 'unrelated.txt'), 'keep')
              throw new Error('simulated post-commit failure')
            }
          },
        },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BackupError)
    // 无关文件必须保留，不能被递归删除
    expect(existsSync(join(target.root, 'unrelated.txt'))).toBe(true)
    expect(readFileSync(join(target.root, 'unrelated.txt'), 'utf8')).toBe('keep')
    // 未完成验证的安装不得被视为健康
    expect(hasIncompleteRestore(target.root)).toBe(true)
    expect(inspectExperimentRestoreState(target.root).target).not.toBe('healthy')
    // 已恢复的业务数据也保留（不因失败被删除）
    expect(existsSync(join(target.root, 'sessions'))).toBe(true)
    expect(sessionId.length).toBeGreaterThan(0)
  })

  const crashScript = join(__dirname, '__fixtures__', 'restore-crash-child-r24.ts')

  function recoveryProviderFor(target: { root: string; keyring: MockSystemKeyring }, rootKey: Buffer) {
    return new FileKeyProvider({
      dataDir: join(target.root, 'keys'),
      keyring: new MockSystemKeyring('r24-crash-account', rootKey),
      namespace: 'experiment',
    })
  }

  it('R15 post-commit unrelated file preserved when final verification fails', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r15-a-', nonce)
    const target = freshTarget('nioma-r24-r15-b-', `r15-${nonce}`)
    let thrown: unknown
    try {
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'after-commit-before-cleanup') {
              writeFileSync(join(target.root, 'unrelated.txt'), 'keep-r15')
            }
            if (step === 'final-verifying') {
              writeFileSync(join(target.root, 'meta', 'projects.json.enc'), 'corrupted-by-test')
            }
          },
        },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BackupError)
    expect(readFileSync(join(target.root, 'unrelated.txt'), 'utf8')).toBe('keep-r15')
    expect(existsSync(join(target.root, 'sessions'))).toBe(true)
    const journal = readRestoreJournal(target.root)
    expect(journal.kind).toBe('ok')
    if (journal.kind === 'ok') {
      expect(journal.record.status).toBe('recovery-required')
      expect(journal.record.failure?.code).toBeTruthy()
    }
    expect(existsSync(join(target.root, 'state', 'restore-failure.json'))).toBe(true)
    expect(hasIncompleteRestore(target.root)).toBe(true)
    expect(inspectExperimentRestoreState(target.root).target).toBe('recovery-required')
    // 失败后显式复查仍失败，不掩盖错误、不删除用户数据
    expect(() =>
      recoverCommittedRestore({
        rootDir: target.root,
        provider: target.provider,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        now,
      }),
    ).toThrow(BackupError)
    expect(readFileSync(join(target.root, 'unrelated.txt'), 'utf8')).toBe('keep-r15')
  })

  it('R16 post-commit unrelated subdirectory preserved on failure', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r16-a-', nonce)
    const target = freshTarget('nioma-r24-r16-b-', `r16-${nonce}`)
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'after-commit-before-cleanup') {
              mkdirSync(join(target.root, 'userdir', 'nested'), { recursive: true })
              writeFileSync(join(target.root, 'userdir', 'nested', 'keep.txt'), 'keep-r16')
              throw new Error('post-commit failure')
            }
          },
        },
      }),
    ).toThrow(BackupError)
    expect(readFileSync(join(target.root, 'userdir', 'nested', 'keep.txt'), 'utf8')).toBe('keep-r16')
    expect(hasIncompleteRestore(target.root)).toBe(true)
  })

  it('R17 another instance opening target during post-commit window sees blocked install', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r17-a-', nonce)
    const rootKey = randomBytes(32)
    const target = freshTarget('nioma-r24-r17-b-', `r17-${nonce}`, rootKey)
    let observed: ReturnType<typeof assessEncryptedStorageStartup> | null = null
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'after-commit-before-cleanup') {
              observed = assessEncryptedStorageStartup({
                env: {
                  NIOMA_HOME: target.home,
                  NIOMA_ENCRYPTION_EXPERIMENT: '1',
                  NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
                  NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: rootKey.toString('hex'),
                },
                configDir: target.home,
              })
              throw new Error('post-commit observed then failed')
            }
          },
        },
      }),
    ).toThrow(BackupError)
    expect(observed).not.toBeNull()
    expect(observed!.mode).toBe('blocked')
    expect(observed!.code).toBe('RESTORE_INCOMPLETE')
  })

  it('R18 independent subprocess crash in every post-commit window never yields a healthy unverified install', () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const { archive } = seedAndExport('nioma-r24-r18-a-', nonce)
    const bunBin = process.env.NIOMA_BUN_BIN ?? 'bun'
    const blockedSteps = [
      'before-rename',
      'after-rename',
      'committed',
      'after-commit-before-cleanup',
      'final-verifying',
      'final-verify-passed',
    ]
    for (const step of blockedSteps) {
      const target = freshTarget(`nioma-r24-r18-${step}-`, `r18-${step}-${nonce}`, rootKey)
      const result = spawnSync(
        bunBin,
        ['run', crashScript, archive, PASSPHRASE, target.root, step, rootKey.toString('hex')],
        { encoding: 'utf8', timeout: 60_000 },
      )
      expect(result.status).toBe(86)
      if (step === 'before-rename') {
        // 目标尚未发布：保持不存在，staging 残留可重试
        expect(existsSync(target.root)).toBe(false)
        const retry = restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: target.root,
          provider: target.provider,
          now,
        })
        expect(retry.sessions.length).toBe(1)
        expect(hasIncompleteRestore(target.root)).toBe(false)
        continue
      }
      expect(existsSync(target.root)).toBe(true)
      expect(hasIncompleteRestore(target.root)).toBe(true)
      expect(inspectExperimentRestoreState(target.root).target).not.toBe('healthy')
      // 显式复查（与崩溃子进程相同账户）后进入健康状态
      const provider = recoveryProviderFor(target, rootKey)
      const recovered = recoverCommittedRestore({
        rootDir: target.root,
        provider,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        now,
      })
      expect(recovered.recovered).toBe(true)
      expect(hasIncompleteRestore(target.root)).toBe(false)
      expect(inspectExperimentRestoreState(target.root).target).toBe('healthy')
    }

    // 最终成功状态持久化后被终止：安装为健康，只需收尾清理
    const healthyTarget = freshTarget('nioma-r24-r18-final-', `r18-final-${nonce}`, rootKey)
    const result = spawnSync(
      bunBin,
      [
        'run',
        crashScript,
        archive,
        PASSPHRASE,
        healthyTarget.root,
        'final-verified',
        rootKey.toString('hex'),
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )
    expect(result.status).toBe(86)
    expect(hasIncompleteRestore(healthyTarget.root)).toBe(false)
    expect(inspectExperimentRestoreState(healthyTarget.root).target).toBe('committed-pending-cleanup')
    const journal = readRestoreJournal(healthyTarget.root)
    expect(journal.kind).toBe('ok')
    if (journal.kind === 'ok') expect(journal.record.status).toBe('committed')
  }, 180_000)

  it('R19 failure state write disk error still leaves install blocked and data intact', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r19-a-', nonce)
    const target = freshTarget('nioma-r24-r19-b-', `r19-${nonce}`)
    let threw = false
    try {
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'final-verifying') {
              writeFileSync(join(target.root, 'user-note.txt'), 'keep-r19')
              setFixtureMode(join(target.root, 'state'), 0o500)
              // 让状态写入（journal / failure evidence）发生磁盘错误
              throw new Error('injected failure while state dir read-only')
            }
          },
        },
      })
    } catch {
      threw = true
    } finally {
      setFixtureMode(join(target.root, 'state'), 0o700)
    }
    expect(threw).toBe(true)
    // 失败状态写入失败时事务日志保持 final-verifying → 仍被判定为未完成
    const journal = readRestoreJournal(target.root)
    expect(journal.kind).toBe('ok')
    if (journal.kind === 'ok') expect(journal.record.status).toBe('final-verifying')
    expect(hasIncompleteRestore(target.root)).toBe(true)
    expect(readFileSync(join(target.root, 'user-note.txt'), 'utf8')).toBe('keep-r19')
    // 显式复查成功，且用户文件保留
    const provider = new FileKeyProvider({
      dataDir: join(target.root, 'keys'),
      keyring: target.keyring,
      namespace: 'experiment',
    })
    expect(
      recoverCommittedRestore({
        rootDir: target.root,
        provider,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        now,
      }).recovered,
    ).toBe(true)
    expect(readFileSync(join(target.root, 'user-note.txt'), 'utf8')).toBe('keep-r19')
    expect(hasIncompleteRestore(target.root)).toBe(false)
  })

  it('R20 restore retry over failed transaction with user data refuses and never overwrites', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r20-a-', nonce)
    const target = freshTarget('nioma-r24-r20-b-', `r20-${nonce}`)
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'after-commit-before-cleanup') {
              mkdirSync(join(target.root, 'mine'), { recursive: true })
              writeFileSync(join(target.root, 'mine', 'data.txt'), 'user-data-r20')
              throw new Error('fail after commit')
            }
          },
        },
      }),
    ).toThrow(BackupError)
    // 直接重试恢复到同一目录必须拒绝，且不能覆盖/删除用户数据
    const retryProvider = new FileKeyProvider({
      dataDir: join(target.root, 'keys'),
      keyring: target.keyring,
      namespace: 'experiment',
    })
    expectBackupError(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: retryProvider,
        now,
      }),
    )
    expect(readFileSync(join(target.root, 'mine', 'data.txt'), 'utf8')).toBe('user-data-r20')
    // 显式复查不覆盖用户数据
    recoverCommittedRestore({
      rootDir: target.root,
      provider: retryProvider,
      archiveFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    expect(readFileSync(join(target.root, 'mine', 'data.txt'), 'utf8')).toBe('user-data-r20')
    expect(hasIncompleteRestore(target.root)).toBe(false)
  })

  it('R21 staging cleanup never deletes another active restore task', () => {
    const nonce = randomBytes(4).toString('hex')
    const target = freshTarget('nioma-r24-r21-', `r21-${nonce}`)
    mkdirSync(target.home, { recursive: true })
    const activeId = 'active-restore-r21'
    const deadId = 'dead-restore-r21'
    const activeDir = stagingDirFor(target.root, activeId)
    const deadDir = stagingDirFor(target.root, deadId)
    mkdirSync(activeDir, { recursive: true })
    mkdirSync(deadDir, { recursive: true })
    const baseRecord = {
      format: 'nioma-experiment-restore-journal' as const,
      version: 2,
      targetRoot: target.root,
      targetInstallationId: 'pending',
      archiveVersion: 2,
      createdAt: now(),
      updatedAt: now(),
      status: 'writing' as const,
    }
    writeRestoreJournal(activeDir, {
      ...baseRecord,
      restoreId: activeId,
      ownerPid: process.pid,
    })
    writeRestoreJournal(deadDir, {
      ...baseRecord,
      restoreId: deadId,
      ownerPid: 999999,
    })
    // 未匹配归属的目录（名字符合但日志 restoreId 不同）也不得删除
    const mismatched = stagingDirFor(target.root, 'mismatch-name')
    mkdirSync(mismatched, { recursive: true })
    writeRestoreJournal(mismatched, { ...baseRecord, restoreId: 'other-id', ownerPid: 999999 })
    const removed = cleanupOrphanStagingDirs(target.root, { activePid: process.pid })
    expect(removed).toContain(deadDir)
    expect(existsSync(activeDir)).toBe(true)
    expect(existsSync(mismatched)).toBe(true)
    expect(existsSync(deadDir)).toBe(false)
  })

  it('R22 concurrent restore to the same target is rejected (no double write)', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r22-a-', nonce)
    const target = freshTarget('nioma-r24-r22-b-', `r22-${nonce}`)
    let nestedError: unknown = null
    const result = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: target.root,
      provider: target.provider,
      now,
      hooks: {
        onStep(step) {
          if (step === 'sessions-written') {
            try {
              restoreExperimentRecoveryArchive({
                archiveFile: archive,
                passphrase: PASSPHRASE,
                rootDir: target.root,
                provider: new FileKeyProvider({
                  dataDir: join(target.root, 'keys'),
                  keyring: target.keyring,
                  namespace: 'experiment',
                }),
                now,
              })
            } catch (error) {
              nestedError = error
            }
          }
        },
      },
    })
    expect(nestedError).toBeInstanceOf(BackupError)
    expect((nestedError as BackupError).code).toBe('RESTORE_IN_PROGRESS')
    expect(result.sessions.length).toBe(1)
    expect(hasIncompleteRestore(target.root)).toBe(false)
    expect(inspectExperimentRestoreState(target.root).stagingDirs).toEqual([])
  })

  it('R23 target ownership change during restore is rejected without deleting user data', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r23-a-', nonce)
    const target = freshTarget('nioma-r24-r23-b-', `r23-${nonce}`)
    // 提交前把目标替换为软链接，拒绝跟随或替换
    const other = tempDir('nioma-r24-r23-other-')
    writeFileSync(join(other, 'user.txt'), 'keep-r23')
    expectBackupError(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'before-commit') {
              mkdirSync(target.root, { recursive: true })
              rmSync(target.root, { recursive: true, force: true })
              const symlinkTarget = join(other, 'linked')
              mkdirSync(symlinkTarget, { recursive: true })
              writeFileSync(join(symlinkTarget, 'inner.txt'), 'keep-inner')
              // 使用符号链接占位
              // eslint-disable-next-line @typescript-eslint/no-var-requires
              require('node:fs').symlinkSync(symlinkTarget, target.root, 'dir')
            }
          },
        },
      }),
    )
    expect(readFileSync(join(other, 'user.txt'), 'utf8')).toBe('keep-r23')
    expect(readFileSync(join(other, 'linked', 'inner.txt'), 'utf8')).toBe('keep-inner')
    // 不误判为健康安装（符号链接目标被启动准入判定为不安全）；不覆盖用户目录
    expect(inspectExperimentRestoreState(target.root).target).toBe('occupied')
  })

  it('R24 key suddenly unavailable during final verification blocks install, then recovers safely', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-r24-a-', nonce)
    const target = freshTarget('nioma-r24-r24-b-', `r24-${nonce}`)
    let thrown: unknown
    try {
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
        hooks: {
          onStep(step) {
            if (step === 'final-verifying') {
              target.keyring.setMode('locked')
            }
          },
        },
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(BackupError)
    expect((thrown as BackupError).code).toBe('KEY_UNAVAILABLE')
    expect(hasIncompleteRestore(target.root)).toBe(true)
    const journal = readRestoreJournal(target.root)
    expect(journal.kind).toBe('ok')
    if (journal.kind === 'ok') expect(journal.record.status).toBe('recovery-required')
    // 密钥恢复可用后显式复查成功
    target.keyring.setMode('available')
    const provider = new FileKeyProvider({
      dataDir: join(target.root, 'keys'),
      keyring: target.keyring,
      namespace: 'experiment',
    })
    expect(
      recoverCommittedRestore({
        rootDir: target.root,
        provider,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        now,
      }).recovered,
    ).toBe(true)
    expect(hasIncompleteRestore(target.root)).toBe(false)
  })


  it('cancel semantics: export cancel leaves no archive; restore cancel before commit leaves target untouched; cancel after publish is ignored', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive, sessionId } = seedAndExport('nioma-r24-cancel-a-', nonce)
    // 导出中取消
    let cancelExport = false
    const canceledArchive = join(tempDir('nioma-r24-cancel-out-'), 'canceled.niomabak')
    const src = seedAndExport('nioma-r24-cancel-src2-', `cancel2-${nonce}`)
    expectBackupError(() =>
      exportExperimentRecoveryArchive({
        rootDir: src.installA.root,
        provider: src.installA.provider,
        outputFile: canceledArchive,
        passphrase: PASSPHRASE,
        now,
        progress(p) {
          if (p.phase === 'export-writing-archive' && (p.processedFiles ?? 0) >= 1) {
            cancelExport = true
          }
        },
        cancel: { isCancelled: () => cancelExport },
      }),
    )
    expect(existsSync(canceledArchive)).toBe(false)
    expect(readdirSync(join(canceledArchive, '..')).filter((n) => n.includes('canceled.niomabak'))).toEqual([])

    // 提交前取消（before-commit 后检查）→ 不创建目标，清理 staging
    const target1 = freshTarget('nioma-r24-cancel-b-', `cancel-b-${nonce}`)
    let cancelRestore = false
    const err = expectBackupError(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target1.root,
        provider: target1.provider,
        now,
        cancel: { isCancelled: () => cancelRestore },
        hooks: {
          onStep(step) {
            if (step === 'before-commit') cancelRestore = true
          },
        },
      }),
    )
    expect(err.code).toBe('CANCELLED')
    expect(existsSync(target1.root)).toBe(false)
    expect(inspectExperimentRestoreState(target1.root).stagingDirs).toEqual([])

    // 原子发布后取消请求被忽略：数据不被删除，恢复仍成功
    const target2 = freshTarget('nioma-r24-cancel-c-', `cancel-c-${nonce}`)
    let cancelAfterPublish = false
    const result = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: target2.root,
      provider: target2.provider,
      now,
      cancel: { isCancelled: () => cancelAfterPublish },
      hooks: {
        onStep(step) {
          if (step === 'after-rename' || step === 'committed') cancelAfterPublish = true
        },
      },
    })
    expect(result.sessions).toEqual([sessionId])
    expect(existsSync(target2.root)).toBe(true)
    expect(hasIncompleteRestore(target2.root)).toBe(false)
    expect(inspectExperimentRestoreState(target2.root).target).toBe('healthy')
  })

  it('backward compatibility: round23 style archive written by legacy createEncryptedArchive restores via streaming path', () => {
    const nonce = randomBytes(4).toString('hex')
    const { archive } = seedAndExport('nioma-r24-compat-a-', nonce)
    // 用旧写入 API 重建一份同内容归档（旧版本生成格式）
    const legacyFiles = readEncryptedArchive(archive, PASSPHRASE).files
    const legacyArchive = join(tempDir('nioma-r24-compat-out-'), 'legacy.niomabak')
    createEncryptedArchive({
      files: legacyFiles,
      outputFile: legacyArchive,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'legacy-compat',
      now,
    })
    const target = freshTarget('nioma-r24-compat-b-', `compat-${nonce}`)
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: legacyArchive,
      passphrase: PASSPHRASE,
      rootDir: target.root,
      provider: target.provider,
      now,
    })
    expect(restored.sessions.length).toBe(1)
    expect(hasIncompleteRestore(target.root)).toBe(false)
  })

})
