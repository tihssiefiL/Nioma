/**
 * 第二十八轮：迁移事务归属修复与存储专项冻结回归（C21–C40）。
 *
 * 全部使用隔离临时目录与合成数据；不触碰真实用户目录、真实系统钥匙串或付费模型。
 * 崩溃场景使用独立子进程（可移植子进程 harness 见 ./test-child-harness.ts）。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupLegacyPlaintext,
  createMigrationProvider,
  preflightLegacyCleanup,
  readMigrationReport,
  rollbackExperimentMigration,
  runExperimentMigration,
} from './experiment-migration'
import { readOwnershipManifest } from './transaction-owned-cleanup'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { ProjectSessionStore } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { MemoryStore } from '../services/memory-store'
import { ProjectTodoStore } from '../services/project-todo-store'
import { ScheduleStore } from '../services/schedule-store'
import { SessionTaskStore } from '../services/session-task-store'
import { AnalysisStore } from '../services/analysis-store'
import { AttachmentService } from '../services/attachment-service'
import { addLinkedRoots } from '../services/project-workspace'
import { createPlaintextChangeBackupStore } from './change-backup'
import { runChildScript } from './test-child-harness'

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

const PASSPHRASE = 'r28-migration-passphrase'
const KEY_HEX = randomBytes(32).toString('hex')
const NOW = () => 1_700_000_000_000

interface Fixture {
  home: string
  projectDir: string
  linkedDir: string
  projectId: string
  sessionId: string
  attachmentId: string
  files: {
    projects: string
    memory: string
    todos: string
    events: string
    tasks: string
    attachment: string
    skill: string
    template: string
    ui: string
  }
}

function buildFixture(prefix: string): Fixture {
  const home = tempDir(prefix)
  const projectDir = tempDir('nioma-r28-project-')
  const linkedDir = tempDir('nioma-r28-linked-')
  writeFileSync(join(projectDir, 'readme.txt'), 'project file\n')
  writeFileSync(join(linkedDir, 'linked.txt'), 'linked file\n')
  const projectStore = new ProjectSessionStore(join(home, 'projects.json'))
  const project = projectStore.createProject({ name: 'r28-project', root: projectDir })
  projectStore.setLinkedRoots(project.id, addLinkedRoots(project, [linkedDir], 'write'))
  const session = projectStore.createSession({
    projectId: project.id,
    id: 'r28-session',
    title: 'r28-session',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const sessionsDir = join(home, 'sessions')
  const log = new SessionLog(sessionsDir)
  const plainBackupStore = createPlaintextChangeBackupStore()
  const runDir = join(home, 'backups', 'run-1')
  const oldBackup = plainBackupStore.writeFile(runDir, '0.bak', 'before\n')
  const oldAfter = plainBackupStore.writeFile(runDir, '1.after.bak', 'after\n')
  plainBackupStore.writeJournal(runDir, [
    { path: join(projectDir, 'readme.txt'), backupPath: oldBackup, afterBackupPath: oldAfter, at: 1 },
  ])
  log.appendTurnStart(session.id, 't1', 'hello')
  log.appendTurnEnd(session.id, {
    id: 't1',
    text: 'world',
    status: 'done',
    changes: [
      {
        path: join(projectDir, 'readme.txt'),
        added: 1,
        removed: 1,
        isNew: false,
        backupPath: oldBackup,
        afterBackupPath: oldAfter,
        beforeHash: 'a',
        afterHash: 'b',
      },
    ],
  } as never)
  const piDir = join(sessionsDir, session.id, 'pi')
  mkdirSync(piDir, { recursive: true })
  const piFile = join(piDir, 'legacy-pi.jsonl')
  writeFileSync(
    piFile,
    `${JSON.stringify({ type: 'session', version: 3, id: 'pi-r28', cwd: projectDir })}\n` +
      `${JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'hi' } })}\n`,
  )
  writeFileSync(join(piDir, 'current.json'), JSON.stringify({ path: piFile }))
  new SessionTaskStore(sessionsDir).plan(session.id, ['task-one'])
  new AnalysisStore(sessionsDir).save({
    sessionId: session.id,
    stage: 'analyzing',
    requirement: 'req',
    expertIds: [],
    expertsSnapshot: [],
    proposals: [],
    versions: [],
    rounds: 1,
    createdAt: 1,
    updatedAt: 2,
  } as never)
  new ProjectTodoStore(join(home, 'todos.json'), sessionsDir).add(project.id, 'todo-one')
  new MemoryStore(join(home, 'memory.json')).add({
    text: 'memory-one',
    source: 'user',
    scope: 'project',
    projectId: project.id,
  })
  const attachment = new AttachmentService(sessionsDir).createText(session.id, '# attach\nbody\n')
  new ScheduleStore(join(home, 'schedules.json')).create(
    {
      title: 'schedule-one',
      projectId: project.id,
      prompt: 'schedule-one',
      kind: 'interval',
      intervalMinutes: 30,
    },
    1_700_000_000_000,
  )
  const skillDir = join(home, 'skills', 'r28-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: r28-skill\ndescription: d\n---\n\n# s\n')
  writeFileSync(join(skillDir, 'notes.txt'), 'resource\n')
  writeFileSync(
    join(home, 'library-templates.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'tpl-r28',
          kind: 'prompt',
          title: 'tpl',
          body: 'body',
          scope: 'global',
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    }),
  )
  writeFileSync(join(home, 'ui.json'), JSON.stringify({ theme: 'dark' }))
  return {
    home,
    projectDir,
    linkedDir,
    projectId: project.id,
    sessionId: session.id,
    attachmentId: attachment.id,
    files: {
      projects: join(home, 'projects.json'),
      memory: join(home, 'memory.json'),
      todos: join(home, 'todos.json'),
      events: join(sessionsDir, session.id, 'events.jsonl'),
      tasks: join(sessionsDir, session.id, 'tasks.json'),
      attachment: join(sessionsDir, session.id, 'uploads', attachment.id),
      skill: join(skillDir, 'SKILL.md'),
      template: join(home, 'library-templates.json'),
      ui: join(home, 'ui.json'),
    },
  }
}

function backupPath(): string {
  return join(tempDir('nioma-r28-backup-'), 'recovery.niomabak')
}

async function migrate(fx: Fixture, backupFile = backupPath()): Promise<void> {
  const report = await runExperimentMigration({
    configDir: fx.home,
    passphrase: PASSPHRASE,
    backupFile,
    testRootKeyHex: KEY_HEX,
    now: NOW,
  })
  expect(report.state).toBe('completed')
}

async function cancelledMigration(fx: Fixture): Promise<string> {
  const backupFile = backupPath()
  let cancel = false
  await expect(
    runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: NOW,
      cancel: { isCancelled: () => cancel },
      progress: (event) => {
        if (event.phase === 'copying') cancel = true
      },
    }),
  ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
  return backupFile
}

function readEncryptedAll(fx: Fixture): string {
  const provider = createMigrationProvider(KEY_HEX, join(fx.home, 'encrypted-experiment'))
  const bundle = createEncryptedExperimentStorage({
    rootDir: join(fx.home, 'encrypted-experiment'),
    provider,
    now: NOW,
  })
  try {
    const meta = bundle.metaPersistence.readState?.() ?? { kind: 'ok' as const, text: '' }
    const store = bundle.projectStoreFactory(fx.home)
    const project = store.getProject(fx.projectId)
    const events = bundle.sessionLog.readRawEvents(fx.sessionId) ?? []
    return JSON.stringify({
      metaKind: meta.kind,
      project: project?.name ?? null,
      events: events.length,
      attachment: bundle.attachmentsPersistence.blobExists(fx.sessionId, fx.attachmentId),
      memory: bundle.memoryPersistence.readState().kind,
      todo: bundle.todoPersistence.read().kind,
      schedule: bundle.schedulePersistence.read().kind,
    })
  } finally {
    bundle.storage.close?.()
  }
}

function listAll(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else out.push(abs)
    }
  }
  walk(root)
  return out.sort()
}

function targetRels(fx: Fixture): string[] {
  const read = readOwnershipManifest(fx.home)
  if (read.kind !== 'ok') return []
  return read.manifest.entries.filter((e) => e.root === 'target').map((e) => e.rel).sort()
}

function sourceRels(fx: Fixture): string[] {
  const read = readOwnershipManifest(fx.home)
  if (read.kind !== 'ok') return []
  return read.manifest.entries.filter((e) => e.root === 'source' && e.kind === 'file').map((e) => e.rel).sort()
}

function readMarker(path: string): boolean {
  return existsSync(path) && readFileSync(path, 'utf8').includes('KEEP_R28')
}

describe('round28 transaction ownership regression (C21–C40)', () => {
  it('C21: keeps an unrelated file created during copying before cancel when rolling back', async () => {
    const fx = buildFixture('nioma-r28-c21-')
    const backup = backupPath()
    let cancel = false
    const extra = join(fx.home, 'encrypted-experiment', 'unrelated.txt')
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') {
            if (!existsSync(extra)) writeFileSync(extra, 'KEEP_R28_C21')
            cancel = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('unrelated.txt')
    const manifest = readOwnershipManifest(fx.home)
    expect(manifest.kind).toBe('ok')
    if (manifest.kind === 'ok') {
      expect(manifest.manifest.version).toBe(2)
      expect(manifest.manifest.provenance).toBe('write-registered')
    }

    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.complete).toBe(false)
    expect(rolled.rollback?.retained.some((e) => e.rel === 'unrelated.txt' && e.reason === 'unrecognized')).toBe(true)
    // 正常事务文件被清理，源明文未被触碰。
    expect(existsSync(join(fx.home, 'encrypted-experiment', 'keys'))).toBe(false)
    expect(existsSync(join(fx.home, 'encrypted-experiment', 'state'))).toBe(false)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C22: keeps an unrelated subdirectory created during copying before cancel', async () => {
    const fx = buildFixture('nioma-r28-c22-')
    const extraDir = join(fx.home, 'encrypted-experiment', 'other-module')
    const extraFile = join(extraDir, 'nested', 'x.dat')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') {
            if (!existsSync(extraFile)) {
              mkdirSync(join(extraDir, 'nested'), { recursive: true })
              writeFileSync(extraFile, 'KEEP_R28_C22')
            }
            cancel = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(targetRels(fx).some((rel) => rel.startsWith('other-module'))).toBe(false)
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extraFile)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'other-module/nested/x.dat')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C23: keeps an unrelated file created during preparing stage', async () => {
    const fx = buildFixture('nioma-r28-c23-')
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const extra = join(targetRoot, 'preparing-early.txt')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'backup') {
            mkdirSync(targetRoot, { recursive: true })
            if (!existsSync(extra)) writeFileSync(extra, 'KEEP_R28_C23')
          }
          if (event.phase === 'copying') cancel = true
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('preparing-early.txt')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'preparing-early.txt')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C24: keeps a file added during verification when migration then fails verification', async () => {
    const fx = buildFixture('nioma-r28-c24-')
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const extra = join(targetRoot, 'verify-added.txt')
    const metaFile = join(targetRoot, 'meta', 'projects.json.enc')
    let tampered = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backupPath(),
        testRootKeyHex: KEY_HEX,
        now: NOW,
        progress: (event) => {
          if (event.phase === 'verifying' && !tampered) {
            writeFileSync(extra, 'KEEP_R28_C24')
            writeFileSync(metaFile, 'corrupted-by-test')
            tampered = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'VERIFY_FAILED' })
    expect(tampered).toBe(true)
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('verify-added.txt')
    expect(readMigrationReport(fx.home)?.state).toBe('failed')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'verify-added.txt' && e.reason === 'unrecognized')).toBe(true)
    // 被篡改的已登记文件按 changed 保留而非删除。
    expect(rolled.rollback?.retained.some((e) => e.rel === 'meta/projects.json.enc' && e.reason === 'changed')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C25: keeps an unrelated file added during cancel handling', async () => {
    const fx = buildFixture('nioma-r28-c25-')
    const extra = join(fx.home, 'encrypted-experiment', 'during-cancel.txt')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') cancel = true
          if (event.phase === 'interrupted' && !existsSync(extra)) {
            writeFileSync(extra, 'KEEP_R28_C25')
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMigrationReport(fx.home)?.state).toBe('interrupted')
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('during-cancel.txt')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'during-cancel.txt')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C26: unrelated file added before an ownership refresh is never claimed by the refresh', async () => {
    const fx = buildFixture('nioma-r28-c26-')
    const extra = join(fx.home, 'encrypted-experiment', 'before-refresh.txt')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') {
            if (!existsSync(extra)) writeFileSync(extra, 'KEEP_R28_C26')
            cancel = false
          }
          if (event.phase === 'copying' && event.step === 'backups') cancel = true
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('before-refresh.txt')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'before-refresh.txt')).toBe(true)
    expect(existsSync(join(fx.home, 'encrypted-experiment', 'keys'))).toBe(false)
  })

  it('C27: unrelated file added after the last ownership refresh is never claimed at finalization', async () => {
    const fx = buildFixture('nioma-r28-c27-')
    const extra = join(fx.home, 'encrypted-experiment', 'after-refresh.txt')
    const eventsFile = join(fx.home, 'encrypted-experiment', 'sessions', fx.sessionId, 'events.append.enc')
    let done = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backupPath(),
        testRootKeyHex: KEY_HEX,
        now: NOW,
        progress: (event) => {
          if (event.phase === 'verifying' && !done) {
            writeFileSync(extra, 'KEEP_R28_C27')
            // 破坏已登记的会话日志，使迁移在验证阶段失败以便检查回滚行为。
            if (existsSync(eventsFile)) writeFileSync(eventsFile, 'corrupted-by-test')
            done = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'VERIFY_FAILED' })
    expect(readMarker(extra)).toBe(true)
    expect(targetRels(fx)).not.toContain('after-refresh.txt')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'after-refresh.txt' && e.reason === 'unrecognized')).toBe(true)
    expect(rolled.rollback?.retained.some((e) => e.rel.endsWith('events.append.enc'))).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C28: keeps a business-format lookalike file with a known migrated name', async () => {
    const fx = buildFixture('nioma-r28-c28-')
    const lookalikeDir = join(fx.home, 'encrypted-experiment', 'sessions', 'foreign-session')
    const lookalike = join(lookalikeDir, 'tasks.json')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        testHooks: {
          afterTargetInitialized: () => {
            mkdirSync(lookalikeDir, { recursive: true })
            writeFileSync(lookalike, 'KEEP_R28_C28 {"tasks":["foreign"]}')
            cancel = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(lookalike)).toBe(true)
    expect(targetRels(fx)).not.toContain('sessions/foreign-session/tasks.json')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(lookalike)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'sessions/foreign-session/tasks.json')).toBe(true)
  })

  it('C29: keeps an unknown-extension file created during migration', async () => {
    const fx = buildFixture('nioma-r28-c29-')
    const extra = join(fx.home, 'encrypted-experiment', 'mystery.xyz')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') {
            if (!existsSync(extra)) writeFileSync(extra, 'KEEP_R28_C29')
            cancel = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(targetRels(fx)).not.toContain('mystery.xyz')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'mystery.xyz')).toBe(true)
  })

  it('C30: keeps files created by another transaction (even under control-looking paths)', async () => {
    const fx = buildFixture('nioma-r28-c30-')
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const otherSession = join(targetRoot, 'sessions', 'other-active-session')
    const otherEvents = join(otherSession, 'events.append.enc')
    const otherKey = join(targetRoot, 'keys', 'other-transaction-instance.json')
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        testHooks: {
          afterTargetInitialized: () => {
            mkdirSync(otherSession, { recursive: true })
            writeFileSync(otherEvents, 'KEEP_R28_C30_EVENTS')
            mkdirSync(join(targetRoot, 'keys'), { recursive: true })
            writeFileSync(otherKey, 'KEEP_R28_C30_KEY')
            cancel = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(targetRels(fx)).not.toContain('sessions/other-active-session/events.append.enc')
    expect(targetRels(fx)).not.toContain('keys/other-transaction-instance.json')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(otherEvents)).toBe(true)
    expect(readMarker(otherKey)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    const retained = rolled.rollback?.retained.map((e) => e.rel) ?? []
    expect(retained).toEqual(expect.arrayContaining([otherEvents && 'sessions/other-active-session/events.append.enc', 'keys/other-transaction-instance.json']))
  })

  it('C31: process exit between file write and ownership record commit preserves the file on rollback', async () => {
    const fx = buildFixture('nioma-r28-c31-')
    const modulePath = fileURLToPath(new URL('./experiment-migration.ts', import.meta.url))
    const backup = backupPath()
    const crashedRel = `sessions/${fx.sessionId}/events.append.enc`
    const child = runChildScript({
      source:
        `import { runExperimentMigration } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n` +
        `export async function run() {\n` +
        `  await runExperimentMigration({\n` +
        `    configDir: ${JSON.stringify(fx.home)},\n` +
        `    passphrase: ${JSON.stringify(PASSPHRASE)},\n` +
        `    backupFile: ${JSON.stringify(backup)},\n` +
        `    testRootKeyHex: ${JSON.stringify(KEY_HEX)},\n` +
        `    now: () => 1700000000000,\n` +
        `    testHooks: {\n` +
        `      afterFileWriteBeforeOwnership: ({ rel }) => {\n` +
        `        if (rel === ${JSON.stringify(crashedRel)}) process.exit(31)\n` +
        `      },\n` +
        `    },\n` +
        `  })\n` +
        `}\n`,
    })
    expect(child.loaded, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(true)
    expect(child.status, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(31)
    const crashedAbs = join(fx.home, 'encrypted-experiment', crashedRel)
    expect(existsSync(crashedAbs)).toBe(true)
    expect(targetRels(fx)).not.toContain(crashedRel)
    // 崩溃前已提交的归属仍然存在。
    expect(targetRels(fx).length).toBeGreaterThan(0)
    expect(targetRels(fx)).not.toContain(crashedRel)

    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(existsSync(crashedAbs)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === crashedRel && e.reason === 'unrecognized')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C32: ownership manifest persistence failure is safe (transient recovers; persistent blocks completion)', async () => {
    // 1) 瞬时失败：后续检查点完整持久化，迁移仍可用于安全清理。
    const fx = buildFixture('nioma-r28-c32a-')
    let failures = 0
    const report = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile: backupPath(),
      testRootKeyHex: KEY_HEX,
      now: NOW,
      testHooks: {
        beforeOwnershipPersist: ({ attempt }) => {
          if (attempt <= 2) {
            failures += 1
            throw new Error('EIO: injected manifest persist failure')
          }
        },
      },
    })
    expect(failures).toBe(2)
    expect(report.state).toBe('completed')
    expect(readOwnershipManifest(fx.home).kind).toBe('ok')
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('cleaned')

    // 2) 持续失败：迁移失败且不删除任何源数据/目标数据；缺清单时回滚拒绝。
    const fx2 = buildFixture('nioma-r28-c32b-')
    await expect(
      runExperimentMigration({
        configDir: fx2.home,
        passphrase: PASSPHRASE,
        backupFile: backupPath(),
        testRootKeyHex: KEY_HEX,
        now: NOW,
        testHooks: {
          beforeOwnershipPersist: () => {
            throw new Error('EIO: persisted ownership unavailable')
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'MIGRATION_FAILED' })
    expect(readMigrationReport(fx2.home)?.state).toBe('failed')
    expect(readOwnershipManifest(fx2.home).kind).toBe('absent')
    expect(existsSync(fx2.files.projects)).toBe(true)
    const backup = readMigrationReport(fx2.home)?.backup
    expect(backup?.verified).toBe(true)
    expect(existsSync(backup!.path)).toBe(true)
    expect(() => rollbackExperimentMigration({ configDir: fx2.home, now: NOW })).toThrow(/OWNERSHIP_CONFLICT/)
    // 目标数据未被删除（缺少归属证据时一律保留）。
    expect(listAll(join(fx2.home, 'encrypted-experiment')).length).toBeGreaterThan(0)
    expect(existsSync(fx2.files.projects)).toBe(true)
  })

  it('C33: corrupt or legacy ownership manifest blocks rollback without deleting anything', async () => {
    const fx = buildFixture('nioma-r28-c33-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const extra = join(targetRoot, 'after-cancel.txt')
    writeFileSync(extra, 'KEEP_R28_C33')
    writeFileSync(join(fx.home, 'data-security', 'migration-ownership.json'), '{broken json')
    const before = listAll(targetRoot)
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(/OWNERSHIP_CONFLICT/)
    expect(listAll(targetRoot)).toEqual(before)
    expect(readMarker(extra)).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)

    // 旧版 v1（目录扫描认领）清单同样拒绝用于删除。
    const fx2 = buildFixture('nioma-r28-c33b-')
    await cancelledMigration(fx2)
    const manifestPath = join(fx2.home, 'data-security', 'migration-ownership.json')
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    parsed.version = 1
    delete parsed.provenance
    writeFileSync(manifestPath, JSON.stringify(parsed))
    const target2 = join(fx2.home, 'encrypted-experiment')
    const before2 = listAll(target2)
    expect(() => rollbackExperimentMigration({ configDir: fx2.home, now: NOW })).toThrow(/OWNERSHIP_CONFLICT/)
    expect(listAll(target2)).toEqual(before2)
  })

  it('C34: registered migrated-data file replaced by same path is retained on rollback', async () => {
    const fx = buildFixture('nioma-r28-c34-')
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const victim = join(targetRoot, 'meta', 'projects.json.enc')
    // 在 meta 已写入后取消，确保存在已登记的 migrated-data 目标文件。
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backupPath(),
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => existsSync(victim) },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(existsSync(victim)).toBe(true)
    expect(targetRels(fx)).toContain('meta/projects.json.enc')
    unlinkSync(victim)
    writeFileSync(victim, 'KEEP_R28_C34_REPLACED')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readFileSync(victim, 'utf8')).toBe('KEEP_R28_C34_REPLACED')
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'meta/projects.json.enc' && e.reason === 'changed')).toBe(true)
    // 其他未变化的事务文件仍被清理。
    expect(existsSync(join(targetRoot, 'keys'))).toBe(false)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C35: registered control file replaced externally is retained (mutable does not bypass identity)', async () => {
    const fx = buildFixture('nioma-r28-c35-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const keyFile = join(targetRoot, 'keys', 'experiment-instance.json')
    expect(existsSync(keyFile)).toBe(true)
    const owned = readOwnershipManifest(fx.home)
    expect(owned.kind).toBe('ok')
    if (owned.kind === 'ok') {
      const entry = owned.manifest.entries.find((e) => e.root === 'target' && e.rel === 'keys/experiment-instance.json')
      expect(entry?.category).toBe('control')
      expect(entry?.mutable).toBe(true)
      expect(entry?.identity).toBeTruthy()
    }
    unlinkSync(keyFile)
    writeFileSync(keyFile, 'KEEP_R28_C35_KEY')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readFileSync(keyFile, 'utf8')).toBe('KEEP_R28_C35_KEY')
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.retained.some((e) => e.rel === 'keys/experiment-instance.json' && e.reason === 'changed')).toBe(true)
    expect(existsSync(join(targetRoot, 'state'))).toBe(false)
  })

  it('C36: target directory replaced before rollback deletes nothing in the new directory', async () => {
    const fx = buildFixture('nioma-r28-c36-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const movedAside = join(fx.home, 'encrypted-experiment-moved')
    renameSync(targetRoot, movedAside)
    mkdirSync(join(targetRoot, 'keys'), { recursive: true })
    mkdirSync(join(targetRoot, 'meta'), { recursive: true })
    const newFile = join(targetRoot, 'meta', 'projects.json.enc')
    const newControl = join(targetRoot, 'keys', 'experiment-instance.json')
    writeFileSync(newFile, 'KEEP_R28_C36_NEW_META')
    writeFileSync(newControl, 'KEEP_R28_C36_NEW_KEY')
    const movedFilesBefore = listAll(movedAside)
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readFileSync(newFile, 'utf8')).toBe('KEEP_R28_C36_NEW_META')
    expect(readFileSync(newControl, 'utf8')).toBe('KEEP_R28_C36_NEW_KEY')
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.complete).toBe(false)
    expect(listAll(movedAside)).toEqual(movedFilesBefore)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C37: unrelated file added after interrupted migration survives resume, retry and later cleanup', async () => {
    const fx = buildFixture('nioma-r28-c37-')
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const extra = join(targetRoot, 'survives-resume.txt')
    // 迁移复制阶段新增（取消前），模拟真实并发写入。
    const backup = backupPath()
    let cancel = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile: backup,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel },
        progress: (event) => {
          if (event.phase === 'copying') {
            if (!existsSync(extra)) writeFileSync(extra, 'KEEP_R28_C37')
            cancel = true
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    // 取消后再次新增（两种时机都要保留）。
    const extra2 = join(targetRoot, 'after-cancel-before-resume.txt')
    writeFileSync(extra2, 'KEEP_R28_C37_SECOND')
    const resumed = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile: backup,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(resumed.state).toBe('completed')
    expect(readMarker(extra)).toBe(true)
    expect(readMarker(extra2)).toBe(true)
    expect(targetRels(fx)).not.toContain('survives-resume.txt')
    expect(targetRels(fx)).not.toContain('after-cancel-before-resume.txt')
    expect(readEncryptedAll(fx)).toContain('"project":"r28-project"')
    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.unrecognizedFiles).toBe(0) // 旧明文目录未新增；目标目录未知文件不影响旧明文预检
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('cleaned')
    expect(readMarker(extra)).toBe(true)
    expect(readMarker(extra2)).toBe(true)
  })

  it('C38: new unrelated files added between partial rollback attempts are preserved on retry', async () => {
    const fx = buildFixture('nioma-r28-c38-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const first = join(targetRoot, 'first-unrelated.txt')
    writeFileSync(first, 'KEEP_R28_C38_FIRST')
    const rolled1 = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled1.state).toBe('rollback-partial')
    expect(readMarker(first)).toBe(true)
    const second = join(targetRoot, 'second-unrelated.txt')
    writeFileSync(second, 'KEEP_R28_C38_SECOND')
    const rolled2 = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled2.state).toBe('rollback-partial')
    expect(readMarker(first)).toBe(true)
    expect(readMarker(second)).toBe(true)
    expect(rolled2.rollback?.retained.some((e) => e.rel === 'first-unrelated.txt')).toBe(true)
    expect(rolled2.rollback?.retained.some((e) => e.rel === 'second-unrelated.txt')).toBe(true)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C39: scanned-but-not-actually-migrated source files are retained and never cleaned', async () => {
    const fx = buildFixture('nioma-r28-c39-')
    // 1) 空事件文件（迁移模块扫描到但没有实际写入记录）。
    const projectStore = new ProjectSessionStore(fx.files.projects)
    const extraSession = projectStore.createSession({
      projectId: fx.projectId,
      id: 'r28-empty-session',
      title: 'empty',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const emptyEvents = join(fx.home, 'sessions', extraSession.id, 'events.jsonl')
    mkdirSync(join(fx.home, 'sessions', extraSession.id), { recursive: true })
    writeFileSync(emptyEvents, '')
    // 2) 扫描范围内未被迁移模块处理的文件：非 .md 思考文件与未入索引附件。
    const unsupportedThinking = join(fx.home, 'sessions', fx.sessionId, 'thinking', 'note.txt')
    mkdirSync(join(fx.home, 'sessions', fx.sessionId, 'thinking'), { recursive: true })
    writeFileSync(unsupportedThinking, 'KEEP_R28_C39_THINKING')
    const orphanUpload = join(fx.home, 'sessions', fx.sessionId, 'uploads', 'orphan.bin')
    writeFileSync(orphanUpload, 'KEEP_R28_C39_UPLOAD')

    await migrate(fx)
    const entries = sourceRels(fx)
    expect(entries).toContain(`sessions/${extraSession.id}/events.jsonl`)
    const manifest = readOwnershipManifest(fx.home)
    expect(manifest.kind).toBe('ok')
    if (manifest.kind === 'ok') {
      const emptyEntry = manifest.manifest.entries.find(
        (e) => e.root === 'source' && e.rel === `sessions/${extraSession.id}/events.jsonl`,
      )
      expect(emptyEntry?.migrated).toBe(false)
      expect(emptyEntry?.verified).toBe(false)
      // 真正迁移过的文件必须同时有写入证据与未变化校验。
      const migratedEntry = manifest.manifest.entries.find((e) => e.root === 'source' && e.rel === 'projects.json')
      expect(migratedEntry?.migrated).toBe(true)
      expect(migratedEntry?.verified).toBe(true)
    }
    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.notVerifiedFiles).toBeGreaterThanOrEqual(1)
    expect(preflight.unrecognizedFiles).toBeGreaterThanOrEqual(2)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('partial')
    expect(existsSync(emptyEvents)).toBe(true)
    expect(readFileSync(emptyEvents, 'utf8')).toBe('')
    expect(readMarker(unsupportedThinking)).toBe(true)
    expect(readMarker(orphanUpload)).toBe(true)
    // 正常迁移文件按预期清理，加密权威仍健康可读。
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(readEncryptedAll(fx)).toContain('"project":"r28-project"')
  })

  it('C40: full migrate→verify→cleanup→rollback→re-migrate lifecycle has no functional regression', async () => {
    const fx = buildFixture('nioma-r28-c40-')
    const backup = backupPath()
    const report = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile: backup,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(report.state).toBe('completed')
    expect(report.verification?.classes['project-meta']?.ok).toBe(true)
    expect(readEncryptedAll(fx)).toContain('"project":"r28-project"')
    const manifest = readOwnershipManifest(fx.home)
    expect(manifest.kind).toBe('ok')
    if (manifest.kind === 'ok') {
      for (const entry of manifest.manifest.entries) {
        if (entry.kind === 'file') expect(entry.identity).toBeTruthy()
      }
    }
    // 已完成不可回滚。
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(/ROLLBACK_UNAVAILABLE/)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('cleaned')
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(readEncryptedAll(fx)).toContain('"project":"r28-project"')

    // 新建实例：取消 → 回滚完整 → 重新迁移成功 → 清理成功。
    const fx2 = buildFixture('nioma-r28-c40b-')
    const backup2 = await cancelledMigration(fx2)
    const rolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
    expect(rolled.rollback?.complete).toBe(true)
    expect(existsSync(join(fx2.home, 'encrypted-experiment'))).toBe(false)
    expect(existsSync(fx2.files.projects)).toBe(true)
    const backup3 = backupPath()
    const remigrated = await runExperimentMigration({
      configDir: fx2.home,
      passphrase: PASSPHRASE,
      backupFile: backup3,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(remigrated.state).toBe('completed')
    expect(readEncryptedAll(fx2)).toContain('"project":"r28-project"')
    const cleaned2 = cleanupLegacyPlaintext({ configDir: fx2.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned2.status).toBe('cleaned')
    expect(readEncryptedAll(fx2)).toContain('"project":"r28-project"')
    expect(backup2).toBeTruthy()
  })

  it('rejects migrated-data entries marked mutable and control entries without identity (manifest validation)', async () => {
    const fx = buildFixture('nioma-r28-manifest-guard-')
    await migrate(fx)
    const manifestPath = join(fx.home, 'data-security', 'migration-ownership.json')
    const original = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>
    }
    const copy = (): void => writeFileSync(manifestPath, JSON.stringify(original))
    // migrated-data 标记 mutable。
    const mutableData = JSON.parse(JSON.stringify(original)) as typeof original
    const dataEntry = mutableData.entries.find((e) => e.root === 'target' && e.kind === 'file' && e.category === 'migrated-data')
    dataEntry!.mutable = true
    writeFileSync(manifestPath, JSON.stringify(mutableData))
    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.status).toBe('blocked')
    // 控制文件缺少身份。
    const noIdentity = JSON.parse(JSON.stringify(original)) as typeof original
    const controlEntry = noIdentity.entries.find((e) => e.root === 'target' && e.kind === 'file' && e.category === 'control')
    delete controlEntry!.identity
    writeFileSync(manifestPath, JSON.stringify(noIdentity))
    expect(preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX }).status).toBe('blocked')
    copy()
    expect(readOwnershipManifest(fx.home).kind).toBe('ok')
  })
})
