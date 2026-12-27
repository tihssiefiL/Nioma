import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupError } from './prototype/backup'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { AttachmentService } from '../services/attachment-service'
import {
  exportExperimentRecoveryArchive,
  hasIncompleteRestore,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'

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
const PASSPHRASE = 'r24-concurrent-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

function install(prefix: string, rootKey: Buffer) {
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

describe('round24 concurrent snapshot consistency', () => {
  it('detects source changes during streaming export and never produces a mixed archive', () => {
    const nonce = randomBytes(4).toString('hex')
    const src = install('nioma-r24-conc-a-', randomBytes(32))
    const store = src.bundle.projectStoreFactory(src.home)
    const project = store.createProject({ name: `R24_CONC_${nonce}`, root: src.home })
    const session = store.createSession({
      projectId: project.id,
      id: `r24-conc-${nonce}`,
      title: `R24_CONC_${nonce}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const service = new AttachmentService(
      join(src.home, 'sessions'),
      undefined,
      src.bundle.attachmentsPersistence,
    )
    service.createText(session.id, `R24_CONC_ATTACH_${nonce}`)
    src.bundle.todoPersistence.write({
      version: 1,
      todos: [{ id: 't1', text: 'initial-todo', done: false }],
    } as never)
    src.bundle.schedulePersistence.write({
      version: 1,
      schedules: [{ id: 's1', title: 'initial-schedule', enabled: true }],
    } as never)
    src.bundle.memoryPersistence.write('{"version":1,"entries":[]}')
    const archive = join(src.home, 'recovery.niomabak')

    let mutated = false
    let thrown: unknown = null
    try {
      exportExperimentRecoveryArchive({
        rootDir: src.root,
        provider: src.provider,
        outputFile: archive,
        passphrase: PASSPHRASE,
        now,
        progress(p) {
          if (!mutated && p.phase === 'export-writing-archive' && (p.processedFiles ?? 0) >= 1) {
            mutated = true
            // 在流式写出期间修改尚未写出的业务文件（内存存储 + 待办 + 定时任务）
            src.bundle.memoryPersistence.write('{"version":1,"entries":[{"id":"m2","text":"changed"}]}')
            src.bundle.todoPersistence.write({
              version: 1,
              todos: [{ id: 't1', text: 'changed-during-export', done: true }],
            } as never)
            src.bundle.schedulePersistence.write({
              version: 1,
              schedules: [{ id: 's1', title: 'changed-during-export', enabled: false }],
            } as never)
          }
        },
      })
    } catch (error) {
      thrown = error
    }
    expect(mutated).toBe(true)
    // 第二十五轮起导出使用一致快照：写出期间对实时存储的修改不会混入本次归档，
    // 导出成功得到的是快照时刻（修改前）的完整已提交状态。
    expect(thrown).toBeNull()
    expect(existsSync(archive)).toBe(true)
    const oldTarget = freshTarget('nioma-r24-conc-old-', randomBytes(32))
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: oldTarget.root,
      provider: oldTarget.provider,
      now,
    })
    const oldVerify = createEncryptedExperimentStorage({
      rootDir: oldTarget.root,
      provider: oldTarget.provider,
      now,
    })
    const oldTodos = oldVerify.todoPersistence.read()
    expect(oldTodos.kind).toBe('ok')
    if (oldTodos.kind === 'ok') {
      expect((oldTodos.value as { todos: Array<{ text: string }> }).todos[0]!.text).toBe(
        'initial-todo',
      )
    }
    oldVerify.storage.close?.()

    // 数据稳定后重试：获得一致快照并可完整恢复（包含修改后的状态）
    const retried = exportExperimentRecoveryArchive({
      rootDir: src.root,
      provider: src.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    expect(retried.fileCount).toBeGreaterThan(0)
    const target = freshTarget('nioma-r24-conc-b-', randomBytes(32))
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: target.root,
      provider: target.provider,
      now,
    })
    expect(restored.sessions).toEqual([session.id])
    expect(hasIncompleteRestore(target.root)).toBe(false)
    const verify = createEncryptedExperimentStorage({ rootDir: target.root, provider: target.provider, now })
    const todos = verify.todoPersistence.read()
    expect(todos.kind).toBe('ok')
    if (todos.kind === 'ok') {
      expect((todos.value as { todos: Array<{ text: string }> }).todos[0]!.text).toBe(
        'changed-during-export',
      )
    }
    verify.storage.close?.()
  })

  it('active concurrent writer: export either fails with SOURCE_CHANGED or produces a fully restorable snapshot', async () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const src = install('nioma-r24-conc-live-', rootKey)
    const store = src.bundle.projectStoreFactory(src.home)
    const project = store.createProject({ name: `R24_LIVE_${nonce}`, root: src.home })
    const session = store.createSession({
      projectId: project.id,
      id: `r24-live-${nonce}`,
      title: `R24_LIVE_${nonce}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const service = new AttachmentService(
      join(src.home, 'sessions'),
      undefined,
      src.bundle.attachmentsPersistence,
    )
    service.createText(session.id, `R24_LIVE_ATTACH_${nonce}`)
    for (let i = 0; i < 40; i += 1) {
      src.bundle.attachmentsPersistence.writeBlob(session.id, `big-${i}`, Buffer.alloc(256 * 1024, 0x43))
    }
    const writer = spawn(
      'bun',
      [
        'run',
        join(__dirname, '..', '..', '..', '..', '..', 'scripts', 'lib', 'round23-concurrent-writer.ts'),
        src.root,
        rootKey.toString('hex'),
        session.id,
        '1500',
      ],
      { stdio: ['ignore', 'ignore', 'ignore'] },
    )
    const writerExited = new Promise<void>((resolve) => writer.once('exit', () => resolve()))
    await new Promise((resolve) => setTimeout(resolve, 100))
    let successes = 0
    let sourceChanged = 0
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const archive = join(src.home, `live-${attempt}.niomabak`)
        try {
          exportExperimentRecoveryArchive({
            rootDir: src.root,
            provider: src.provider,
            outputFile: archive,
            passphrase: PASSPHRASE,
            now,
          })
          // 成功快照必须能够通过完整恢复校验
          const target = freshTarget('nioma-r24-conc-live-target-', randomBytes(32))
          const restored = restoreExperimentRecoveryArchive({
            archiveFile: archive,
            passphrase: PASSPHRASE,
            rootDir: target.root,
            provider: target.provider,
            now,
          })
          expect(restored.sessions.length).toBeGreaterThan(0)
          expect(hasIncompleteRestore(target.root)).toBe(false)
          successes += 1
        } catch (error) {
          expect(error).toBeInstanceOf(BackupError)
          expect(
            (error as BackupError).code,
            `并发导出/恢复失败信息：${error instanceof Error ? error.message : String(error)}`,
          ).toBe('SOURCE_CHANGED')
          sourceChanged += 1
        }
      }
    } finally {
      writer.kill('SIGKILL')
      await writerExited
    }
    expect(successes + sourceChanged).toBe(4)
    // 第二十五轮起采用统一一致快照：活跃写入期间导出仍应成功并产生可完整恢复的
    // 点时刻快照（不再依赖源数据变化导致整体失败）；所有成功导出均已通过完整恢复校验。
    expect(successes).toBe(4)
    expect(sourceChanged).toBe(0)
  }, 120_000)
})
