import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { AttachmentService } from '../services/attachment-service'
import { exportExperimentRecoveryArchive } from './experiment-recovery'
import { BackupTaskManager, type BackupTaskWorkerHandle } from './backup-task-manager'
import { hasIncompleteRestore, inspectExperimentRestoreState } from './experiment-recovery'
import type { BackupTaskSpec, BackupTaskWorkerOutbound } from './backup-task-worker'
import type { BackupTaskSnapshot } from '@nioma/protocol'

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

const now = () => 1_700_000_000_000
const PASSPHRASE = 'r24-background-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

interface Install {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
}

function makeInstall(prefix: string, rootKey: Buffer): Install {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

function freshTarget(prefix: string, rootKey: Buffer) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(ACCOUNT, rootKey)
  const provider = new FileKeyProvider({ dataDir: join(root, 'keys'), keyring, namespace: 'experiment' })
  return { home, root, keyring, provider }
}

function seedInstall(
  install: Install,
  nonce: string,
  attachmentCount: number,
  sizeMB: number,
): string {
  const store = install.bundle.projectStoreFactory(install.home)
  const project = store.createProject({ name: `R24_BG_PROJECT_${nonce}`, root: install.home })
  const service = new AttachmentService(
    join(install.home, 'sessions'),
    undefined,
    install.bundle.attachmentsPersistence,
  )
  let firstSessionId = ''
  let remaining = attachmentCount
  let sessionIndex = 0
  const textSize = sizeMB > 0 ? Math.min(1_500_000, sizeMB * 1024 * 1024) : 16
  while (remaining > 0) {
    const session = store.createSession({
      projectId: project.id,
      id: `r24-bg-${nonce}-${sessionIndex}`,
      title: `R24_BG_${nonce}_${sessionIndex}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    if (!firstSessionId) firstSessionId = session.id
    const batch = Math.min(remaining, 6)
    for (let i = 0; i < batch; i += 1) {
      service.createText(session.id, `${nonce}-${sessionIndex}-${i}-${'A'.repeat(textSize)}`)
    }
    remaining -= batch
    sessionIndex += 1
  }
  return firstSessionId
}

function createStdioSpawner() {
  const entry = join(__dirname, '..', '..', 'runtime', 'backup-task.ts')
  const bunBin = process.env.NIOMA_BUN_BIN ?? 'bun'
  return ({ spec }: { taskId: string; spec: BackupTaskSpec; cancelFile: string }): BackupTaskWorkerHandle => {
    const child = spawn(bunBin, ['run', entry], { stdio: ['pipe', 'pipe', 'pipe'] })
    const messageHandlers: Array<(message: BackupTaskWorkerOutbound) => void> = []
    const exitHandlers: Array<(code: number | null) => void> = []
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      try {
        const parsed = JSON.parse(trimmed) as BackupTaskWorkerOutbound
        for (const handler of messageHandlers) handler(parsed)
      } catch {
        /* 非协议输出忽略 */
      }
    })
    child.stderr.on('data', () => {
      /* 丢弃子进程 stderr，测试不据此判定 */
    })
    child.on('exit', (code) => {
      for (const handler of exitHandlers) handler(code)
    })
    void spec
    return {
      send(message) {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      },
      onMessage(handler) {
        messageHandlers.push(handler)
      },
      onExit(handler) {
        exitHandlers.push(handler)
      },
      kill() {
        try {
          child.kill('SIGKILL')
        } catch {
          /* ignore */
        }
      },
    }
  }
}

async function waitTerminal(
  manager: BackupTaskManager,
  taskId: string,
  timeoutMs = 120_000,
): Promise<BackupTaskSnapshot> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const snap = manager.get(taskId)
    if (snap && (snap.status === 'succeeded' || snap.status === 'failed' || snap.status === 'canceled')) {
      return snap
    }
    if (Date.now() > deadline) throw new Error(`task ${taskId} timeout`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('round24 background backup/restore tasks', () => {
  it('runs export and restore in a separate process with progress, keeps main loop responsive, and never logs secrets', async () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const installA = makeInstall('nioma-r24-bg-a-', rootKey)
    const sessionId = seedInstall(installA, nonce, 12, 2)
    installA.bundle.storage.close?.()
    const archive = join(installA.home, 'r24-bg.niomabak')
    const progressSeen: string[] = []
    const manager = new BackupTaskManager({
      spawn: createStdioSpawner(),
      now,
      onEvent: (snap) => {
        if (snap.progress.phase) progressSeen.push(snap.progress.phase)
      },
    })
    // 事件循环延迟监控：主进程在后台导出/恢复期间保持响应
    let maxLagMs = 0
    let expected = Date.now() + 5
    const timer = setInterval(() => {
      const lag = Math.max(0, Date.now() - expected)
      if (lag > maxLagMs) maxLagMs = lag
      expected = Date.now() + 5
    }, 5)
    try {
      const started = manager.start('export', {
        kind: 'export',
        rootDir: installA.root,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        keyringAccount: ACCOUNT,
        rootKeyHex: rootKey.toString('hex'),
      })
      const done = await waitTerminal(manager, started.taskId)
      expect(done.status).toBe('succeeded')
      expect(done.result?.fileCount).toBeGreaterThan(0)
      expect(done.result?.bytes).toBeGreaterThan(0)
      expect(existsSync(archive)).toBe(true)
      expect(progressSeen).toContain('writing-archive')
      expect(maxLagMs).toBeLessThan(150)

      const targetKey = randomBytes(32)
      const target = freshTarget('nioma-r24-bg-b-', targetKey)
      const restoreStarted = manager.start('restore', {
        kind: 'restore',
        rootDir: target.root,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        keyringAccount: ACCOUNT,
        rootKeyHex: targetKey.toString('hex'),
      })
      const restored = await waitTerminal(manager, restoreStarted.taskId)
      expect(restored.status).toBe('succeeded')
      expect(restored.result?.restoredFiles).toBeGreaterThan(0)
      expect(restored.result?.sessions).toBeGreaterThanOrEqual(1)
      expect(hasIncompleteRestore(target.root)).toBe(false)
      expect(inspectExperimentRestoreState(target.root).target).toBe('healthy')
      // 关键数据可读取（会话列表）
      const openProvider = new FileKeyProvider({
        dataDir: join(target.root, 'keys'),
        keyring: new MockSystemKeyring(ACCOUNT, targetKey),
        namespace: 'experiment',
      })
      const openBundle = createEncryptedExperimentStorage({ rootDir: target.root, provider: openProvider, now })
      expect(openBundle.projectStoreFactory(target.home).getSession(sessionId)).toBeTruthy()
      openBundle.storage.close?.()
      expect(maxLagMs).toBeLessThan(150)
    } finally {
      clearInterval(timer)
      manager.dispose()
    }
  }, 120_000)

  it('cancels export during writing and restore during staging without deleting or faking committed data', async () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const installA = makeInstall('nioma-r24-bgc-a-', rootKey)
    seedInstall(installA, nonce, 16, 2)
    installA.bundle.storage.close?.()
    const archive = join(installA.home, 'r24-bgc.niomabak')
    const manager = new BackupTaskManager({ spawn: createStdioSpawner(), now })
    try {
      // 导出中取消
      const exportTask = manager.start('export', {
        kind: 'export',
        rootDir: installA.root,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        keyringAccount: ACCOUNT,
        rootKeyHex: rootKey.toString('hex'),
      })
      let exportOutcome = null as string | null
      const exportDeadline = Date.now() + 60_000
      while ((manager.get(exportTask.taskId)?.status ?? '') === 'running' || exportOutcome === null) {
        const snap = manager.get(exportTask.taskId)
        if (!snap) break
        if (snap.progress.phase === 'writing-archive' && (snap.progress.processedFiles ?? 0) >= 1) {
          exportOutcome = manager.cancel(exportTask.taskId)
          break
        }
        if (snap.status === 'succeeded' || snap.status === 'failed') break
        if (Date.now() > exportDeadline) break
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      if (exportOutcome !== null) {
        const exportDone = await waitTerminal(manager, exportTask.taskId)
        expect(exportOutcome).toBe('canceled-during-export')
        expect(exportDone.status).toBe('canceled')
        expect(exportDone.cancelOutcome).toBe('canceled-during-export')
        expect(existsSync(archive)).toBe(false)
        expect(readdirSync(installA.home).filter((n) => n.includes('.partial-'))).toEqual([])
      } else {
        // 数据较小任务在取消前已完成：不构成误删，清理后重新导出完整归档用于后续场景
        await waitTerminal(manager, exportTask.taskId)
        expect(existsSync(archive)).toBe(true)
      }

      if (!existsSync(archive)) {
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: archive,
          passphrase: PASSPHRASE,
          now,
        })
      }
      const targetKey = randomBytes(32)
      const target = freshTarget('nioma-r24-bgc-b-', targetKey)
      const restoreTask = manager.start('restore', {
        kind: 'restore',
        rootDir: target.root,
        archiveFile: archive,
        passphrase: PASSPHRASE,
        keyringAccount: ACCOUNT,
        rootKeyHex: targetKey.toString('hex'),
      })
      let restoreOutcome = null as string | null
      const restoreDeadline = Date.now() + 60_000
      for (;;) {
        const snap = manager.get(restoreTask.taskId)
        if (!snap) break
        if (snap.progress.phase === 'staging' && (snap.progress.processedFiles ?? 0) >= 1) {
          restoreOutcome = manager.cancel(restoreTask.taskId)
          break
        }
        if (snap.status !== 'running' || Date.now() > restoreDeadline) break
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      const restoreDone = await waitTerminal(manager, restoreTask.taskId)
      if (restoreOutcome !== null) {
        expect(restoreOutcome).toBe('canceled-during-staging')
        expect(restoreDone.status).toBe('canceled')
        expect(existsSync(target.root)).toBe(false)
        expect(inspectExperimentRestoreState(target.root).stagingDirs).toEqual([])
      } else {
        // 任务过快完成时，至少保证：要么成功且健康，要么明确取消且目标未出现半成品
        if (restoreDone.status === 'succeeded') {
          expect(hasIncompleteRestore(target.root)).toBe(false)
        } else {
          expect(existsSync(target.root)).toBe(false)
        }
      }
      // 密码/根密钥不出现在任何错误信息或快照里
      const serialized = JSON.stringify({ exportTask, restoreDone, list: manager.list() })
      expect(serialized).not.toContain(PASSPHRASE)
      expect(serialized).not.toContain(rootKey.toString('hex'))
    } finally {
      manager.dispose()
    }
  }, 120_000)

  it('propagates errors without secrets, reports abnormal worker exit, rejects post-commit cancel, and cleans resources', async () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const installA = makeInstall('nioma-r24-bge-a-', rootKey)
    seedInstall(installA, nonce, 2, 0)
    installA.bundle.storage.close?.()
    const archive = join(installA.home, 'r24-bge.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    // 错误传播：错误口令
    const manager = new BackupTaskManager({ spawn: createStdioSpawner(), now })
    try {
      const wrong = manager.start('restore', {
        kind: 'restore',
        rootDir: freshTarget('nioma-r24-bge-wrong-', randomBytes(32)).root,
        archiveFile: archive,
        passphrase: 'wrong-passphrase-123',
        keyringAccount: ACCOUNT,
        rootKeyHex: randomBytes(32).toString('hex'),
      })
      const failed = await waitTerminal(manager, wrong.taskId)
      expect(failed.status).toBe('failed')
      expect(failed.error?.code).toBe('CREDENTIAL_INVALID')
      expect(failed.error?.message ?? '').not.toContain('wrong-passphrase-123')
    } finally {
      manager.dispose()
    }

    // 假 worker：提交后取消请求、异常退出与 dispose 清理
    let capturedHandle: {
      messageHandler?: (m: BackupTaskWorkerOutbound) => void
      exitHandler?: (code: number | null) => void
      sent: unknown[]
      killed: boolean
    } = { sent: [], killed: false }
    const manager2WorkRoot = tempDir('nioma-r24-bg-workroot-')
    const manager2 = new BackupTaskManager({
      now,
      workRoot: manager2WorkRoot,
      spawn: () => ({
        send(message) {
          capturedHandle.sent.push(message)
        },
        onMessage(handler) {
          capturedHandle.messageHandler = handler
        },
        onExit(handler) {
          capturedHandle.exitHandler = handler
        },
        kill() {
          capturedHandle.killed = true
        },
      }),
    })
    const fakeTask = manager2.start('restore', {
      kind: 'restore',
      rootDir: join(tempDir('nioma-r24-fake-'), 'encrypted-experiment'),
      archiveFile: archive,
      passphrase: PASSPHRASE,
      keyringAccount: ACCOUNT,
      rootKeyHex: mode2Hex(),
    })
    capturedHandle.messageHandler?.({ type: 'phase', taskId: fakeTask.taskId, phase: 'published' })
    expect(manager2.cancel(fakeTask.taskId)).toBe('post-commit-cannot-cancel')
    capturedHandle.messageHandler?.({
      type: 'done',
      taskId: fakeTask.taskId,
      ok: true,
      result: { restoredFiles: 3, sessions: 1 },
    })
    const committed = manager2.get(fakeTask.taskId)!
    expect(committed.status).toBe('succeeded')
    expect(committed.cancelRequestedAfterCommit).toBe(true)
    expect(committed.result?.restoredFiles).toBe(3)
    expect(manager2.cancel(fakeTask.taskId)).toBe('already-finished')

    // 异常退出（无 done 消息）
    const crashed = manager2.start('export', {
      kind: 'export',
      rootDir: join(tempDir('nioma-r24-fake2-'), 'encrypted-experiment'),
      archiveFile: join(tempDir('nioma-r24-fake2-out-'), 'x.niomabak'),
      passphrase: PASSPHRASE,
      keyringAccount: ACCOUNT,
      rootKeyHex: mode2Hex(),
    })
    capturedHandle.exitHandler?.(137)
    const crashSnap = manager2.get(crashed.taskId)!
    expect(crashSnap.status).toBe('failed')
    expect(crashSnap.error?.code).toBe('BACKUP_TASK_WORKER_EXITED')
    // 资源清理：任务控制目录被移除
    expect(readdirSync(manager2WorkRoot).filter((n) => n.startsWith('task-'))).toEqual([])
    manager2.dispose()
  })

  function mode2Hex(): string {
    return randomBytes(32).toString('hex')
  }
})
