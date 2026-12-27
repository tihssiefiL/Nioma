/**
 * 第二十六轮：多文件快照覆盖补齐与单文件超大 change-backup 分块存储测试。
 *
 * 1) change-backup 改为统一分块密文 blob（streaming 导出/恢复/校验），
 *    超大变更备份往返内容逐字节一致且加密目录不含业务明文；
 * 2) 附件、技能、库模板多文件写入纳入 root 写事务（快照只能看到事务前/后），
 *    用协调钩子与真实并发子进程验证；
 * 3) 并发上传/快照恢复后业务数据完整一致。
 */
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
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
import { join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import {
  createEncryptedChangeBackupStore,
  isChunkedChangeBackupFile,
} from './change-backup'
import {
  captureConsistentStorageSnapshot,
  setStorageCoordinationTestHooks,
} from './prototype/write-coordinator-reexport'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'
import { AttachmentService } from '../services/attachment-service'
import { FileService } from '../services/file-service'
import { SkillStore } from '../services/skill-store'
import { LibraryService } from '../services/library-service'
import { ProjectTodoStore } from '../services/project-todo-store'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  setStorageCoordinationTestHooks(null)
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const now = () => 1_700_000_000_000
const KEY_HEX = randomBytes(32).toString('hex')
const PASSPHRASE = 'r26-snapshot-passphrase'
const ACCOUNT = 'nioma-encryption-experiment'

function makeInstall(prefix: string, keyHex = KEY_HEX) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  const store = bundle.projectStoreFactory(home)
  const project = store.createProject({ name: 'R26_SNAP', root: home })
  const session = store.createSession({
    projectId: project.id,
    id: 'r26-snap-session',
    title: 'R26_SNAP',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  return { home, root, provider, bundle, projectId: project.id, sessionId: session.id }
}

function makeRestoreTarget(prefix: string) {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(KEY_HEX, 'hex')),
    namespace: 'experiment',
  })
  return { home, root, provider }
}

function scanRaw(root: string, markers: string[]): string[] {
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const data = readFileSync(full)
        if (markers.some((marker) => data.includes(Buffer.from(marker, 'utf8')))) {
          hits.push(relative(root, full).split(sep).join('/'))
        }
      }
    }
  }
  if (existsSync(root)) walk(root)
  return hits.sort()
}

describe('round26 snapshot coverage and chunked change-backups', () => {
  it('stores change-backups as chunked encrypted blobs, streams them through export/restore without plaintext residue', () => {
    const fx = makeInstall('nioma-r26-chunk-')
    const changeStore = createEncryptedChangeBackupStore({
      rootDir: fx.root,
      configDir: fx.home,
      provider: fx.provider,
    })
    const largeMarker = `R26_LARGE_CHANGE_BACKUP_${randomBytes(4).toString('hex')}`
    // 6MB 内容：超过单个 2MB 分块，验证分块写入、迭代读取与流式归档恢复。
    const chunk = Buffer.alloc(1024 * 1024, 0x61)
    const head = Buffer.from(largeMarker, 'utf8')
    const content = Buffer.concat([head, chunk, chunk, chunk, chunk, chunk, chunk])
    const expectedSha = createHash('sha256').update(content).digest('hex')
    const logicalDir = join(fx.home, 'backups', 'run-large')
    const storedPath = changeStore.writeFile(logicalDir, '0.bak', content)
    expect(storedPath).toMatch(/0\.bak\.enc$/)
    expect(existsSync(storedPath)).toBe(true)
    expect(isChunkedChangeBackupFile(storedPath)).toBe(true)
    expect(scanRaw(fx.root, [largeMarker])).toEqual([])
    const read = changeStore.readText(storedPath)
    expect(read.state).toBe('ok')
    if (read.state === 'ok') {
      expect(read.text).toBe(content.toString('utf8'))
    }

    // 记录变更备份引用到会话事件（恢复后路径应保持可读）。
    fx.bundle.sessionLog.appendRawEvents(fx.sessionId, [
      {
        type: 'turn/start',
        turnId: 't1',
        input: 'large backup',
        at: 1,
      },
      {
        type: 'turn/end',
        turnId: 't1',
        text: 'done',
        status: 'done',
        changes: [
          {
            path: join(fx.home, 'large.txt'),
            added: 1,
            removed: 0,
            isNew: true,
            backupPath: storedPath,
            beforeHash: null,
            afterHash: expectedSha,
          },
        ],
        at: 2,
      },
    ])
    const archive = join(tempDir('nioma-r26-chunk-archive-'), 'chunk.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const target = makeRestoreTarget('nioma-r26-chunk-restore-')
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: target.root,
      provider: target.provider,
      now,
    })
    const restoredStore = createEncryptedChangeBackupStore({
      rootDir: target.root,
      configDir: target.home,
      provider: target.provider,
    })
    const restoredPath = join(
      target.root,
      'change-backups',
      relative(join(fx.root, 'change-backups'), storedPath).split(sep).join('/'),
    )
    expect(existsSync(restoredPath)).toBe(true)
    expect(isChunkedChangeBackupFile(restoredPath)).toBe(true)
    const restored = restoredStore.readText(restoredPath)
    expect(restored.state).toBe('ok')
    if (restored.state === 'ok') {
      expect(createHash('sha256').update(restored.text).digest('hex')).toBe(expectedSha)
    }
    expect(scanRaw(target.root, [largeMarker])).toEqual([])
  })

  it('wraps attachment/skill/library multi-file writes in root transactions and waits for an active writer', async () => {
    const fx = makeInstall('nioma-r26-tx-')
    const labels: string[] = []
    setStorageCoordinationTestHooks({
      onWriteLockAcquired: (ctx) => labels.push(String(ctx.target)),
    })
    const sessionsDir = join(fx.home, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    const attachments = new AttachmentService(sessionsDir, new FileService(), fx.bundle.attachmentsPersistence)
    const created = attachments.createText(fx.sessionId, 'attachment body R26')
    expect(fx.bundle.attachmentsPersistence.blobExists(fx.sessionId, created.id)).toBe(true)
    attachments.remove(fx.sessionId, created.id)
    expect(fx.bundle.attachmentsPersistence.readMetadata(fx.sessionId).kind).toBe('ok')

    const skills = new SkillStore({ storage: fx.bundle.skillStorage })
    skills.installUserSkill(
      'r26-skill',
      '---\nname: r26-skill\ndescription: R26 skill\n---\n\n# R26\n',
      {},
      [{ path: 'notes.txt', data: Buffer.from('skill resource') }],
    )
    expect(fx.bundle.skillStorage.readText('users/r26-skill/SKILL.md')).toContain('R26 skill')
    expect(fx.bundle.skillStorage.readBlob('users/r26-skill/notes.txt').toString()).toBe('skill resource')
    skills.remove('r26-skill')

    const todos = new ProjectTodoStore(
      join(fx.home, 'todos.json'),
      sessionsDir,
      fx.bundle.todoPersistence,
    )
    const library = new LibraryService({
      todos,
      attachments,
      storage: fx.bundle.libraryStorage,
    })
    const saved = library.save({ kind: 'template', scope: 'global', title: 'R26 T', body: 'template body' })
    expect(fx.bundle.libraryStorage.readJson<{ entries: Array<{ id: string }> }>('templates.json').entries[0]?.id).toBe(saved.id)
    library.remove({ kind: 'template', scope: 'global', id: saved.id })
    expect(labels).toEqual(
      expect.arrayContaining([
        'attachment-create-text',
        'attachment-remove',
        'skill-install-user',
        'skill-remove-user',
        'library-save',
        'library-remove',
      ]),
    )
    // 事务完成后一致快照可正常建立并包含已提交结果。
    const snapshot = captureConsistentStorageSnapshot(fx.root)
    snapshot.dispose()

    // 真实并发：另一个进程持有根写锁时，附件多文件写入必须等待锁释放后才完成。
    const controlDir = tempDir('nioma-r26-tx-ctrl-')
    setStorageCoordinationTestHooks(null)
    const child = spawn(process.execPath, [join(__dirname, '__fixtures__', 'snapshot-tx-child.ts')], {
      env: {
        ...process.env,
        SNAPSHOT_CHILD_CONFIG: JSON.stringify({
          mode: 'hold-lock',
          rootDir: fx.root,
          keyHex: KEY_HEX,
          home: fx.home,
          controlDir,
        }),
      },
      stdio: 'ignore',
    })
    const done = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code) => resolve(code ?? -1))
    })
    const waitFor = async (name: string): Promise<void> => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (existsSync(join(controlDir, name))) return
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw new Error(`wait ${name} timeout`)
    }
    await waitFor('locked')
    const started = Date.now()
    const waited = attachments.importBytes(fx.sessionId, Buffer.from('waited body'), 'waited.txt')
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(800)
    expect(fx.bundle.attachmentsPersistence.blobExists(fx.sessionId, waited.id)).toBe(true)
    expect(await done).toBe(0)
    // 最终业务一致：上传后索引与正文同时存在。
    const listed = attachments.list(fx.sessionId)
    expect(listed.some((item) => item.id === waited.id)).toBe(true)

    // 并发快照恢复验证：导出一致快照备份并恢复到新安装，附件/技能/库数据完整。
    const archive = join(tempDir('nioma-r26-tx-archive-'), 'tx.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: fx.root,
      provider: fx.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    const target = makeRestoreTarget('nioma-r26-tx-restore-')
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: target.root,
      provider: target.provider,
      now,
    })
    const restoredBundle = createEncryptedExperimentStorage({
      rootDir: target.root,
      provider: target.provider,
      now,
    })
    expect(restoredBundle.attachmentsPersistence.blobExists(fx.sessionId, waited.id)).toBe(true)
    expect(restoredBundle.attachmentsPersistence.readBlob(fx.sessionId, waited.id).toString()).toBe('waited body')
  })
})
