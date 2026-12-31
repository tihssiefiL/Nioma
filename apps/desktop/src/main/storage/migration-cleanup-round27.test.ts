/**
 * 第二十七轮：事务归属安全清理与回滚的故障注入回归（C1–C20）。
 *
 * 全部使用隔离临时目录与合成数据；不触碰真实用户目录、真实系统钥匙串或付费模型。
 * 真正涉及崩溃的场景（C13/C14）使用独立子进程验证。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupLegacyPlaintext,
  createMigrationProvider,
  preflightLegacyCleanup,
  readMigrationReport,
  rollbackExperimentMigration,
  runExperimentMigration,
} from './experiment-migration'
import {
  ownershipManifestPath,
  readOwnershipManifest,
} from './transaction-owned-cleanup'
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
import { acquireOwnershipLock } from './prototype/lock-ownership'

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

const PASSPHRASE = 'r27-migration-passphrase'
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
  const projectDir = tempDir('nioma-r27-project-')
  const linkedDir = tempDir('nioma-r27-linked-')
  writeFileSync(join(projectDir, 'readme.txt'), 'project file\n')
  writeFileSync(join(linkedDir, 'linked.txt'), 'linked file\n')
  const projectStore = new ProjectSessionStore(join(home, 'projects.json'))
  const project = projectStore.createProject({ name: 'r27-project', root: projectDir })
  projectStore.setLinkedRoots(project.id, addLinkedRoots(project, [linkedDir], 'write'))
  const session = projectStore.createSession({
    projectId: project.id,
    id: 'r27-session',
    title: 'r27-session',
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
    `${JSON.stringify({ type: 'session', version: 3, id: 'pi-r27', cwd: projectDir })}\n` +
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
  const skillDir = join(home, 'skills', 'r27-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: r27-skill\ndescription: d\n---\n\n# s\n')
  writeFileSync(join(skillDir, 'notes.txt'), 'resource\n')
  writeFileSync(
    join(home, 'library-templates.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'tpl-r27',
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
  return join(tempDir('nioma-r27-backup-'), 'recovery.niomabak')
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

describe('round27 transaction-owned cleanup and rollback (C1–C20)', () => {
  it('records a transaction ownership manifest and cleans only covered unchanged legacy files', async () => {
    const fx = buildFixture('nioma-r27-c0-')
    await migrate(fx)
    const manifestRead = readOwnershipManifest(fx.home)
    expect(manifestRead.kind).toBe('ok')
    if (manifestRead.kind !== 'ok') return
    const report = readMigrationReport(fx.home)!
    expect(manifestRead.manifest.transactionId).toBe(report.migrationId)
    expect(manifestRead.manifest.installationId).toBe(report.installationId)
    expect(manifestRead.manifest.entries.filter((e) => e.root === 'source' && e.kind === 'file').length).toBeGreaterThan(5)
    expect(manifestRead.manifest.entries.filter((e) => e.root === 'target' && e.kind === 'file').length).toBeGreaterThan(2)

    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.status).toBe('ready')
    expect(preflight.migratedFiles).toBeGreaterThan(5)
    expect(preflight.verifiedFiles).toBe(preflight.migratedFiles)
    expect(preflight.safeToCleanFiles).toBe(preflight.migratedFiles)
    expect(preflight.reclaimableBytes).toBeGreaterThan(0)
    expect(preflight.unrecognizedFiles).toBe(0)
    expect(preflight.changedFiles).toBe(0)
    expect(preflight.recoveryMaterial.verified).toBe(true)
    expect(preflight.storageHealth.ok).toBe(true)

    const before = readEncryptedAll(fx)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('cleaned')
    expect(cleaned.removed).toBeGreaterThan(5)
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(existsSync(fx.files.memory)).toBe(false)
    expect(existsSync(fx.files.tasks)).toBe(false)
    // 未参与迁移的文件保留。
    expect(existsSync(join(fx.projectDir, 'readme.txt'))).toBe(true)
    expect(readEncryptedAll(fx)).toBe(before)
  })

  it('C1/C2: keeps files and subdirectories added after migration', async () => {
    const fx = buildFixture('nioma-r27-c1-')
    await migrate(fx)
    const extraFile = join(fx.home, 'sessions', 'after-migration.txt')
    const extraDir = join(fx.home, 'sessions', fx.sessionId, 'new-module')
    writeFileSync(extraFile, 'keep')
    mkdirSync(extraDir, { recursive: true })
    writeFileSync(join(extraDir, 'data.bin'), 'keep-dir')
    const extraSkillDir = join(fx.home, 'skills', 'r27-skill', 'generated')
    mkdirSync(extraSkillDir, { recursive: true })
    writeFileSync(join(extraSkillDir, 'out.txt'), 'keep-skill')

    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.unrecognizedFiles).toBe(3)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('partial')
    expect(cleaned.retryable).toBe(true)
    expect(cleaned.unrecognizedFiles).toBe(3)
    expect(existsSync(extraFile)).toBe(true)
    expect(existsSync(join(extraDir, 'data.bin'))).toBe(true)
    expect(existsSync(join(extraSkillDir, 'out.txt'))).toBe(true)
    // 覆盖的旧明文仍被清理。
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(existsSync(fx.files.skill)).toBe(false)
  })

  it('C3/C4: keeps modified legacy files and same-path replacements, reports them', async () => {
    const fx = buildFixture('nioma-r27-c3-')
    await migrate(fx)
    writeFileSync(fx.files.projects, `${readFileSync(fx.files.projects, 'utf8')}\n`)
    writeFileSync(fx.files.memory, readFileSync(fx.files.memory, 'utf8'))
    // 同名替换：先删除再写新内容。
    unlinkSync(fx.files.tasks)
    writeFileSync(fx.files.tasks, JSON.stringify({ tasks: ['replacement'] }))

    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.changedFiles).toBeGreaterThanOrEqual(2)
    expect(preflight.safeToCleanFiles).toBeLessThan(preflight.migratedFiles)

    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('partial')
    expect(cleaned.changedFiles).toBeGreaterThanOrEqual(2)
    expect(existsSync(fx.files.projects)).toBe(true)
    expect(existsSync(fx.files.tasks)).toBe(true)
    // 未变化的文件仍被安全清理。
    expect(existsSync(fx.files.ui)).toBe(false)
    expect(existsSync(fx.files.template)).toBe(false)
    const retained = cleaned.retained.map((item) => item.rel)
    expect(retained).toContain('projects.json')
    expect(retained).toContain(`sessions/${fx.sessionId}/tasks.json`)
  })

  it('C5: keeps a file that changes during cleanup', async () => {
    const fx = buildFixture('nioma-r27-c5-')
    await migrate(fx)
    const target = fx.files.ui
    const cleaned = cleanupLegacyPlaintext({
      configDir: fx.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
      hooks: {
        beforeDelete: (_abs, rel) => {
          if (rel === 'projects.json') {
            // 清理进程运行期间，另一路写入修改了之后才会被处理的文件。
            writeFileSync(target, JSON.stringify({ theme: 'light', changedDuringCleanup: true }))
          }
        },
      },
    })
    expect(cleaned.status).toBe('partial')
    expect(existsSync(target)).toBe(true)
    expect(cleaned.retained.some((item) => item.rel === 'ui.json' && item.reason === 'changed')).toBe(true)
  })

  it('C6/C7: rollback keeps target files and subdirectories added after cancel, reports partial and retries', async () => {
    const fx = buildFixture('nioma-r27-c6-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const extraFile = join(targetRoot, 'unrelated.txt')
    const extraDir = join(targetRoot, 'other-module')
    writeFileSync(extraFile, 'keep')
    mkdirSync(extraDir, { recursive: true })
    writeFileSync(join(extraDir, 'x.dat'), 'keep-dir')

    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.complete).toBe(false)
    expect(existsSync(extraFile)).toBe(true)
    expect(existsSync(join(extraDir, 'x.dat'))).toBe(true)
    expect(rolled.rollback?.retained.map((item) => item.rel)).toEqual(
      expect.arrayContaining(['unrelated.txt', 'other-module/x.dat']),
    )
    // 迁移创建的内容被清理。
    expect(existsSync(join(targetRoot, 'keys'))).toBe(false)
    // 源明文未被触碰。
    expect(existsSync(fx.files.projects)).toBe(true)
    // 残留导致状态仍为 partial：不能声称完整回滚。
    expect(readMigrationReport(fx.home)?.state).toBe('rollback-partial')
  })

  it('C8: detects ownership change during rollback and keeps the changed entry', async () => {
    const fx = buildFixture('nioma-r27-c8-')
    await cancelledMigration(fx)
    const targetRoot = join(fx.home, 'encrypted-experiment')
    const rolled = rollbackExperimentMigration({
      configDir: fx.home,
      now: NOW,
      hooks: {
        beforeDelete: (abs, rel) => {
          if (rel === 'state/storage-state.json') {
            // 回滚过程中，目标根被替换为符号链接（归属发生变化）。
            rmSync(targetRoot, { recursive: true, force: true })
            mkdirSync(join(fx.home, 'outside'), { recursive: true })
            writeFileSync(join(fx.home, 'outside', 'precious.txt'), 'keep')
            try {
              symlinkSync(join(fx.home, 'outside'), targetRoot)
            } catch {
              /* 符号链接不可用时保持删除后的状态 */
            }
          }
        },
      },
    })
    // 目标根被替换后不再信任：不删除符号链接指向的外部内容，也不声称成功。
    expect(existsSync(join(fx.home, 'outside', 'precious.txt'))).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.complete).toBe(false)
  })

  it('C9: refuses cleanup and reports blocked when the ownership manifest is corrupt', async () => {
    const fx = buildFixture('nioma-r27-c9-')
    await migrate(fx)
    writeFileSync(ownershipManifestPath(fx.home), '{not json')
    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.status).toBe('blocked')
    expect(preflight.blockedReasons.length).toBeGreaterThan(0)
    expect(() => cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })).toThrow(
      /OWNERSHIP_CONFLICT/,
    )
    expect(existsSync(fx.files.projects)).toBe(true)
    // 回滚同样拒绝且不删除任何内容。
    const fx2 = buildFixture('nioma-r27-c9b-')
    await cancelledMigration(fx2)
    writeFileSync(ownershipManifestPath(fx2.home), JSON.stringify({ format: 'bad' }))
    expect(() => rollbackExperimentMigration({ configDir: fx2.home, now: NOW })).toThrow(/OWNERSHIP_CONFLICT/)
    expect(existsSync(join(fx2.home, 'encrypted-experiment'))).toBe(true)
  })

  it('C10: blocks cleanup when the migration report is missing', async () => {
    const fx = buildFixture('nioma-r27-c10-')
    await migrate(fx)
    unlinkSync(join(fx.home, 'data-security', 'migration-report.json'))
    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.status).toBe('blocked')
    expect(() => cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })).toThrow(
      /NO_MIGRATION/,
    )
    expect(existsSync(fx.files.projects)).toBe(true)
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(/NO_MIGRATION/)
  })

  it('C11/C12: reports disk error and permission denial failures without losing files; retry succeeds', async () => {
    const fx = buildFixture('nioma-r27-c11-')
    await migrate(fx)
    let seen = 0
    const failed = cleanupLegacyPlaintext({
      configDir: fx.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
      hooks: {
        unlink: (abs) => {
          seen += 1
          if (seen === 1) {
            throw Object.assign(new Error('disk io error'), { code: 'EIO' })
          }
          if (seen === 2) {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
          }
          unlinkSync(abs)
        },
      },
    })
    expect(failed.status).toBe('partial')
    expect(failed.retryable).toBe(true)
    expect(failed.errors.map((e) => e.code).sort()).toEqual(['EACCES', 'EIO'])
    expect(failed.retained.filter((item) => item.reason === 'delete-failed')).toHaveLength(2)

    // 重试（无故障）：剩余可清理文件全部清理。
    const retried = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(['cleaned', 'nothing-to-clean']).toContain(retried.status)
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(readEncryptedAll(fx)).toContain('"project":"r27-project"')
  })

  it('C13: cleanup interrupted mid-run by process exit is resumable and idempotent', async () => {
    const fx = buildFixture('nioma-r27-c13-')
    await migrate(fx)
    const modulePath = fileURLToPath(new URL('./experiment-migration.ts', import.meta.url))
    const child = runChildScript({
      source:
        `import { cleanupLegacyPlaintext } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n` +
        `export async function run() {\n` +
        `  let n = 0\n` +
        `  cleanupLegacyPlaintext({ configDir: ${JSON.stringify(fx.home)}, confirm: true, testRootKeyHex: ${JSON.stringify(KEY_HEX)}, hooks: { beforeDelete: () => { n += 1; if (n > 2) process.exit(9) } } })\n` +
        `}\n`,
    })
    // 必须是子进程真正进入业务阶段后由故障注入点退出（而非模块加载失败）。
    expect(child.loaded, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(true)
    expect(child.status, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(9)
    // 前 2 个文件已清理后进程退出，其余保留；加密数据仍可读。
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(existsSync(fx.files.ui)).toBe(true)
    expect(readEncryptedAll(fx)).toContain('"project":"r27-project"')

    const resumed = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(['cleaned', 'nothing-to-clean']).toContain(resumed.status)
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(existsSync(fx.files.ui)).toBe(false)
  })

  it('C14: rollback interrupted mid-run by process exit is resumable and idempotent', async () => {
    const fx = buildFixture('nioma-r27-c14-')
    await cancelledMigration(fx)
    const modulePath = fileURLToPath(new URL('./experiment-migration.ts', import.meta.url))
    const child = runChildScript({
      source:
        `import { rollbackExperimentMigration } from ${JSON.stringify(pathToFileURL(modulePath).href)}\n` +
        `export async function run() {\n` +
        `  let n = 0\n` +
        `  rollbackExperimentMigration({ configDir: ${JSON.stringify(fx.home)}, hooks: { beforeDelete: () => { n += 1; if (n > 1) process.exit(9) } } })\n` +
        `}\n`,
    })
    expect(child.loaded, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(true)
    expect(child.status, `${child.runtime}: ${child.stderr}\n${child.stdout}`).toBe(9)
    expect(readMigrationReport(fx.home)?.state).toBe('interrupted')

    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
    expect(existsSync(join(fx.home, 'encrypted-experiment'))).toBe(false)
    expect(existsSync(fx.files.projects)).toBe(true)
  })

  it('C15/C16: repeated cleanup and repeated rollback are idempotent', async () => {
    const fx = buildFixture('nioma-r27-c15-')
    await migrate(fx)
    const first = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(first.status).toBe('cleaned')
    const second = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(second.status).toBe('nothing-to-clean')
    expect(second.removed).toBe(0)
    expect(existsSync(join(fx.home, 'encrypted-experiment'))).toBe(true)
    expect(readEncryptedAll(fx)).toContain('"project":"r27-project"')

    const fx2 = buildFixture('nioma-r27-c16-')
    await cancelledMigration(fx2)
    const rolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
    const again = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(again.state).toBe('rolled-back')
    expect(again.rollback?.complete).toBe(true)
  })

  it('C17/C18: another running transaction or concurrent cleanup blocks the operation safely', async () => {
    const fx = buildFixture('nioma-r27-c17-')
    await migrate(fx)
    const lockPath = join(fx.home, 'data-security', 'migration.lock')
    const lock = acquireOwnershipLock(lockPath, { purpose: 'restore-in-progress', maxAttempts: 1 })
    try {
      const blocked = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
      expect(blocked.status).toBe('blocked')
      expect(blocked.blockedReasons.join('')).toMatch(/活跃/)
      expect(existsSync(fx.files.projects)).toBe(true)
    } finally {
      lock.release()
    }

    const fx2 = buildFixture('nioma-r27-c18-')
    await cancelledMigration(fx2)
    const lock2 = acquireOwnershipLock(join(fx2.home, 'data-security', 'migration.lock'), {
      purpose: 'other-cleanup',
      maxAttempts: 1,
    })
    try {
      expect(() => rollbackExperimentMigration({ configDir: fx2.home, now: NOW })).toThrow(/ACTIVE_WRITES/)
      expect(existsSync(join(fx2.home, 'encrypted-experiment'))).toBe(true)
    } finally {
      lock2.release()
    }
    const rolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
  })

  it('C19: refuses rollback when source data is missing but target exists; cleanup is a safe no-op', async () => {
    const fx = buildFixture('nioma-r27-c19-')
    await cancelledMigration(fx)
    rmSync(join(fx.home, 'projects.json'), { force: true })
    rmSync(join(fx.home, 'sessions'), { recursive: true, force: true })
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(/ROLLBACK_UNAVAILABLE/)
    expect(existsSync(join(fx.home, 'encrypted-experiment'))).toBe(true)

    const fx2 = buildFixture('nioma-r27-c19b-')
    await migrate(fx2)
    rmSync(fx2.files.projects, { force: true })
    rmSync(join(fx2.home, 'sessions'), { recursive: true, force: true })
    const cleaned = cleanupLegacyPlaintext({ configDir: fx2.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(['cleaned', 'nothing-to-clean']).toContain(cleaned.status)
    expect(cleaned.errors).toEqual([])
    // 缺失的源文件不阻断其余旧明文的安全清理，也不影响加密目标。
    expect(existsSync(fx2.files.memory)).toBe(false)
    expect(readEncryptedAll(fx2)).toContain('"project":"r27-project"')
  })

  it('C20: blocks cleanup when encrypted target verification fails', async () => {
    const fx = buildFixture('nioma-r27-c20-')
    await migrate(fx)
    // 破坏加密权威：删除项目元数据密文，使目标数据不可验证。
    const metaDir = join(fx.home, 'encrypted-experiment', 'meta')
    expect(existsSync(metaDir)).toBe(true)
    for (const name of readdirSync(metaDir)) unlinkSync(join(metaDir, name))

    const preflight = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.status).toBe('blocked')
    expect(preflight.storageHealth.ok).toBe(false)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.status).toBe('blocked')
    expect(cleaned.blockedReasons.join('')).toMatch(/加密权威校验未通过/)
    expect(existsSync(fx.files.projects)).toBe(true)
    expect(existsSync(fx.files.memory)).toBe(true)
    expect(existsSync(fx.files.events)).toBe(true)
  })

  it('never deletes through symlinks and reports conflicts', async () => {
    const fx = buildFixture('nioma-r27-symlink-')
    await migrate(fx)
    const outside = join(tempDir('nioma-r27-outside-'), 'precious.txt')
    writeFileSync(outside, 'precious')
    // 用指向外部的符号链接替换一个已迁移的旧文件。
    unlinkSync(fx.files.ui)
    try {
      symlinkSync(outside, fx.files.ui)
    } catch {
      return
    }
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(existsSync(outside)).toBe(true)
    expect(
      cleaned.retained.some(
        (item) =>
          item.rel === 'ui.json' && (item.reason === 'type-changed' || item.reason === 'scope-unsafe'),
      ),
    ).toBe(true)
  })
})
