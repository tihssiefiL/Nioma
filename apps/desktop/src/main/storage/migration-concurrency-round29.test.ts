/**
 * 第二十九轮：迁移事务异步并发归属隔离永久回归（C41–C52）。
 *
 * 全部使用隔离临时目录与合成数据；不触碰真实用户目录、真实系统钥匙串或付费模型。
 * 并发时序全部使用确定性 Promise barrier / 测试钩子，不依赖随机 sleep 与调度概率。
 */
import { randomBytes } from 'node:crypto'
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
import { join, relative, resolve, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanupLegacyPlaintext,
  createMigrationProvider,
  preflightLegacyCleanup,
  readMigrationReport,
  rollbackExperimentMigration,
  runExperimentMigration,
} from './experiment-migration'
import { readOwnershipManifest, type OwnedCleanupResult } from './transaction-owned-cleanup'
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
import { writeFileAtomicDurable } from './prototype/durable-fs'
import { createPlaintextFileStorage } from './protected-file-storage'
import {
  createTransactionWriteContext,
  notifyWriteCommitted,
  type TransactionWriteContext,
} from './transaction-write-observer'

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

const PASSPHRASE = 'r29-migration-passphrase'
const KEY_HEX = randomBytes(32).toString('hex')
const NOW = () => 1_700_000_000_000

function deferred<T = void>(): {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
} {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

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
  const projectDir = tempDir('nioma-r29-project-')
  const linkedDir = tempDir('nioma-r29-linked-')
  writeFileSync(join(projectDir, 'readme.txt'), 'project file\n')
  writeFileSync(join(linkedDir, 'linked.txt'), 'linked file\n')
  const projectStore = new ProjectSessionStore(join(home, 'projects.json'))
  const project = projectStore.createProject({ name: 'r29-project', root: projectDir })
  projectStore.setLinkedRoots(project.id, addLinkedRoots(project, [linkedDir], 'write'))
  const session = projectStore.createSession({
    projectId: project.id,
    id: 'r29-session',
    title: 'r29-session',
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
  const sessionDir = join(sessionsDir, session.id)
  const piDir = join(sessionDir, 'pi')
  mkdirSync(piDir, { recursive: true })
  const piFile = join(piDir, 'legacy-pi.jsonl')
  writeFileSync(
    piFile,
    `${JSON.stringify({ type: 'session', version: 3, id: 'pi-r29', cwd: projectDir })}\n` +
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
  writeFileSync(join(sessionDir, 'references.json'), JSON.stringify({ items: [{ id: 'ref-1' }] }))
  writeFileSync(join(sessionDir, 'shell.json'), JSON.stringify({ version: 1, entries: [] }))
  const skillDir = join(home, 'skills', 'r29-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: r29-skill\ndescription: d\n---\n\n# s\n')
  writeFileSync(join(skillDir, 'notes.txt'), 'resource\n')
  writeFileSync(join(home, 'skills-index.json'), JSON.stringify({ version: 1, entries: [] }))
  writeFileSync(join(home, 'skill-usage.jsonl'), '{"skill":"r29-skill"}\n')
  writeFileSync(
    join(home, 'library-templates.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'tpl-r29',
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
  const assetsDir = join(home, 'library-assets')
  mkdirSync(assetsDir, { recursive: true })
  writeFileSync(join(assetsDir, 'demo.txt'), 'asset-body\n')
  writeFileSync(join(home, 'ui.json'), JSON.stringify({ theme: 'dark' }))
  writeFileSync(join(home, 'git-drafts.json'), JSON.stringify({ drafts: [] }))
  const auditDir = join(home, 'audit')
  mkdirSync(auditDir, { recursive: true })
  writeFileSync(join(auditDir, 'audit-1.jsonl'), '{"event":"audit"}\n')
  const terminalDir = join(home, 'logs', 'terminal')
  mkdirSync(terminalDir, { recursive: true })
  writeFileSync(join(terminalDir, 'term-1.jsonl'), '{"type":"output"}\n')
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
      events: join(sessionDir, 'events.jsonl'),
      tasks: join(sessionDir, 'tasks.json'),
      attachment: join(sessionDir, 'uploads', attachment.id),
      skill: join(skillDir, 'SKILL.md'),
      template: join(home, 'library-templates.json'),
      ui: join(home, 'ui.json'),
    },
  }
}

function backupPath(): string {
  return join(tempDir('nioma-r29-backup-'), 'recovery.niomabak')
}

function baseOptions(fx: Fixture, backupFile = backupPath()) {
  return {
    configDir: fx.home,
    passphrase: PASSPHRASE,
    backupFile,
    testRootKeyHex: KEY_HEX,
    now: NOW,
  }
}

function targetRootOf(fx: Fixture): string {
  return join(fx.home, 'encrypted-experiment')
}

function manifestOf(fx: Fixture) {
  const read = readOwnershipManifest(fx.home)
  if (read.kind !== 'ok') throw new Error(`manifest not ok: ${read.kind}`)
  return read.manifest
}

function targetRels(fx: Fixture): string[] {
  return manifestOf(fx)
    .entries.filter((e) => e.root === 'target')
    .map((e) => e.rel)
    .sort()
}

function targetFileRels(fx: Fixture): string[] {
  return manifestOf(fx)
    .entries.filter((e) => e.root === 'target' && e.kind === 'file')
    .map((e) => e.rel)
    .sort()
}

function sourceFileRels(fx: Fixture): string[] {
  return manifestOf(fx)
    .entries.filter((e) => e.root === 'source' && e.kind === 'file')
    .map((e) => e.rel)
    .sort()
}

function readMarker(path: string): boolean {
  return existsSync(path) && readFileSync(path, 'utf8').includes('KEEP_R29')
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

function targetFileList(fx: Fixture): string[] {
  const root = targetRootOf(fx)
  return listAll(root).map((abs) => relative(root, abs).split(sep).join('/'))
}

function assertPreRollbackPreconditions(
  fx: Fixture,
  options: { unknown?: string[]; owned?: string[] } = {},
): void {
  const report = readMigrationReport(fx.home)
  expect(report).not.toBeNull()
  expect(report?.state).not.toBe('completed')
  const manifest = manifestOf(fx)
  expect(manifest.version).toBe(2)
  expect(manifest.provenance).toBe('write-registered')
  expect(manifest.transactionId).toBe(report!.migrationId)
  expect(resolve(manifest.targetRoot)).toBe(resolve(targetRootOf(fx)))
  expect(resolve(manifest.sourceRoot)).toBe(resolve(fx.home))
  for (const rel of options.unknown ?? []) {
    expect(manifest.entries.some((e) => e.root === 'target' && e.rel === rel)).toBe(false)
  }
  for (const rel of options.owned ?? []) {
    expect(manifest.entries.some((e) => e.root === 'target' && e.rel === rel)).toBe(true)
  }
  for (const entry of manifest.entries) {
    if (entry.kind === 'file') expect(entry.identity).toBeTruthy()
  }
}

function assertUnknownPreserved(fx: Fixture, rel: string, marker: string): void {
  const abs = join(targetRootOf(fx), rel)
  expect(existsSync(abs)).toBe(true)
  expect(readFileSync(abs, 'utf8')).toContain(marker)
  expect(targetRels(fx)).not.toContain(rel)
}

function assertRetained(
  rolled: { rollback?: OwnedCleanupResult | { retained: Array<{ rel: string; reason: string }> } },
  rel: string,
  reason: string,
): void {
  const rollback = rolled.rollback as { retained?: Array<{ rel: string; reason: string }> } | undefined
  expect(rollback?.retained?.some((e) => e.rel === rel && e.reason === reason)).toBe(true)
}

function assertRollbackCleanedOwn(fx: Fixture): void {
  const root = targetRootOf(fx)
  expect(existsSync(join(root, 'keys'))).toBe(false)
  expect(existsSync(join(root, 'state'))).toBe(false)
  expect(existsSync(join(root, 'migration-state.json'))).toBe(false)
}

function assertSourcePlaintextIntact(fx: Fixture): void {
  expect(existsSync(fx.files.projects)).toBe(true)
  expect(existsSync(fx.files.events)).toBe(true)
  expect(existsSync(fx.files.memory)).toBe(true)
}

function assertOwnershipCoverage(fx: Fixture, excluded: string[] = []): void {
  const ownedFiles = new Set(targetFileRels(fx))
  const actual = targetFileList(fx).filter((rel) => !excluded.includes(rel))
  for (const rel of actual) {
    expect(ownedFiles.has(rel), `missing ownership for target file: ${rel}`).toBe(true)
  }
  const entries = targetRels(fx)
  const requiredPrefixes = [
    'keys/',
    'state/',
    'meta/',
    'sessions/',
    'memory/',
    'todos/',
    'schedules/',
    'tasks/',
    'analysis/',
    'attachments/',
    'skills/',
    'library/',
    'references/',
    'ui/',
    'audit/',
    'logs-terminal/',
    'change-backups/',
    'shell/',
    'git-drafts/',
  ]
  for (const prefix of requiredPrefixes) {
    expect(
      entries.some((rel) => rel.startsWith(prefix)),
      `expected owned migration output under ${prefix}`,
    ).toBe(true)
  }
  expect(entries).toContain('state/storage-state.json')
  expect(entries).toContain('migration-state.json')
}

function readEncryptedSummary(fx: Fixture): string {
  const root = targetRootOf(fx)
  const provider = createMigrationProvider(KEY_HEX, root)
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now: NOW })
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

async function cancellationError(promise: Promise<unknown>): Promise<{ code?: string }> {
  return promise.then(
    () => ({}),
    (error: unknown) => error as { code?: string },
  )
}

describe('round29 async transaction ownership isolation (C41–C52)', () => {
  it('C41: keeps an unrelated file written by an independent promise during migration', async () => {
    const fx = buildFixture('nioma-r29-c41-')
    const backup = backupPath()
    const extra = join(targetRootOf(fx), 'unrelated.txt')
    let cancel = false
    const triggerPromise = deferred<void>()
    const independent = triggerPromise.promise.then(() => {
      writeFileAtomicDurable(extra, 'KEEP_R29_C41')
    })
    await expect(
      runExperimentMigration({
        ...baseOptions(fx, backup),
        cancel: { isCancelled: () => cancel },
        testHooks: {
          afterTargetInitialized: async () => {
            triggerPromise.resolve()
            await independent
            cancel = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(extra)).toBe(true)
    assertPreRollbackPreconditions(fx, {
      unknown: ['unrelated.txt'],
      owned: ['state/storage-state.json', 'migration-state.json'],
    })
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(readMarker(extra)).toBe(true)
    expect(rolled.state).toBe('rollback-partial')
    expect(rolled.rollback?.complete).toBe(false)
    assertRetained(rolled, 'unrelated.txt', 'unrecognized')
    assertUnknownPreserved(fx, 'unrelated.txt', 'KEEP_R29_C41')
    assertRollbackCleanedOwn(fx)
    assertSourcePlaintextIntact(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    assertUnknownPreserved(fx, 'unrelated.txt', 'KEEP_R29_C41')
  })

  it('C42: keeps an unrelated file written by an independent timer created before migration', async () => {
    const fx = buildFixture('nioma-r29-c42-')
    const extra = join(targetRootOf(fx), 'timer-unrelated.txt')
    let cancel = false
    const timerStarted = deferred<void>()
    const timerGate = deferred<void>()
    const timerDone = deferred<void>()
    const timer = setTimeout(() => {
      timerStarted.resolve()
      void timerGate.promise.then(() => {
        writeFileAtomicDurable(extra, 'KEEP_R29_C42')
        timerDone.resolve()
      })
    }, 0)
    await timerStarted.promise
    try {
      await expect(
        runExperimentMigration({
          ...baseOptions(fx),
          cancel: { isCancelled: () => cancel },
          testHooks: {
            afterTargetInitialized: async () => {
              timerGate.resolve()
              await timerDone.promise
              cancel = true
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    } finally {
      clearTimeout(timer)
    }
    expect(readMarker(extra)).toBe(true)
    assertPreRollbackPreconditions(fx, { unknown: ['timer-unrelated.txt'] })
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, 'timer-unrelated.txt', 'unrecognized')
    assertUnknownPreserved(fx, 'timer-unrelated.txt', 'KEEP_R29_C42')
    assertRollbackCleanedOwn(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    assertUnknownPreserved(fx, 'timer-unrelated.txt', 'KEEP_R29_C42')
  })

  it('C43: keeps a file written to target directory by an external service instance public storage', async () => {
    const fx = buildFixture('nioma-r29-c43-')
    const extraRel = 'external-service/note.txt'
    const externalStorage = createPlaintextFileStorage(targetRootOf(fx), 'external-service')
    let cancel = false
    await expect(
      runExperimentMigration({
        ...baseOptions(fx),
        cancel: { isCancelled: () => cancel },
        testHooks: {
          afterTargetInitialized: async () => {
            externalStorage.writeText(extraRel, 'KEEP_R29_C43')
            cancel = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C43')
    assertPreRollbackPreconditions(fx, { unknown: [extraRel] })
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, extraRel, 'unrecognized')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C43')
    assertRollbackCleanedOwn(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C43')
  })

  it('C44: keeps a file written by an async task derived from progress callback after it returns', async () => {
    const fx = buildFixture('nioma-r29-c44-')
    const extraRel = 'progress-derived.txt'
    const extra = join(targetRootOf(fx), extraRel)
    let cancel = false
    let scheduled = false
    const derivedTask = deferred<void>()
    await expect(
      runExperimentMigration({
        ...baseOptions(fx),
        cancel: { isCancelled: () => cancel },
        progress: (async (event: { phase: string }) => {
          if (event.phase === 'copying' && !scheduled) {
            scheduled = true
            cancel = true
            setTimeout(() => {
              writeFileAtomicDurable(extra, 'KEEP_R29_C44')
              derivedTask.resolve()
            }, 0)
          }
        }) as never,
        testHooks: {
          afterTargetInitialized: async () => {
            await derivedTask.promise
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(readMarker(extra)).toBe(true)
    assertPreRollbackPreconditions(fx, { unknown: [extraRel] })
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, extraRel, 'unrecognized')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C44')
    assertRollbackCleanedOwn(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C44')
  })

  it('C45: runs two different configDir migrations concurrently without global state pollution', async () => {
    const fxA = buildFixture('nioma-r29-c45a-')
    const fxB = buildFixture('nioma-r29-c45b-')
    const barrier = deferred<void>()
    let arrived = 0
    const reachBarrier = async (): Promise<void> => {
      arrived += 1
      if (arrived === 2) barrier.resolve()
      await barrier.promise
    }
    const sameTargetErrors: Array<{ code?: string }> = []
    const runA = runExperimentMigration({
      ...baseOptions(fxA),
      testHooks: {
        afterTargetInitialized: async () => {
          await reachBarrier()
          sameTargetErrors.push(
            await cancellationError(runExperimentMigration({ ...baseOptions(fxA, backupPath()) })),
          )
        },
      },
    })
    const runB = runExperimentMigration({
      ...baseOptions(fxB),
      testHooks: {
        afterTargetInitialized: async () => {
          await reachBarrier()
        },
      },
    })
    const [reportA, reportB] = await Promise.all([runA, runB])
    expect(reportA.state).toBe('completed')
    expect(reportB.state).toBe('completed')
    expect(sameTargetErrors).toHaveLength(1)
    expect(sameTargetErrors[0]?.code).toBe('ACTIVE_WRITES')
    const manifestA = manifestOf(fxA)
    const manifestB = manifestOf(fxB)
    expect(manifestA.transactionId).not.toBe(manifestB.transactionId)
    expect(manifestA.installationId).not.toBe(manifestB.installationId)
    expect(resolve(manifestA.targetRoot)).toBe(resolve(targetRootOf(fxA)))
    expect(resolve(manifestB.targetRoot)).toBe(resolve(targetRootOf(fxB)))
    for (const entry of manifestA.entries.filter((e) => e.root === 'target')) {
      expect(existsSync(join(targetRootOf(fxA), entry.rel))).toBe(true)
    }
    for (const entry of manifestB.entries.filter((e) => e.root === 'target')) {
      expect(existsSync(join(targetRootOf(fxB), entry.rel))).toBe(true)
    }
    assertOwnershipCoverage(fxA)
    assertOwnershipCoverage(fxB)
    expect(readEncryptedSummary(fxA)).toContain('"project":"r29-project"')
    expect(readEncryptedSummary(fxB)).toContain('"project":"r29-project"')

    const cleanA = cleanupLegacyPlaintext({
      configDir: fxA.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
    })
    expect(cleanA.status).toBe('cleaned')
    expect(readEncryptedSummary(fxB)).toContain('"project":"r29-project"')
    expect(existsSync(targetRootOf(fxB))).toBe(true)
    const cleanB = cleanupLegacyPlaintext({
      configDir: fxB.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
    })
    expect(cleanB.status).toBe('cleaned')
    expect(readEncryptedSummary(fxA)).toContain('"project":"r29-project"')
    expect(readEncryptedSummary(fxB)).toContain('"project":"r29-project"')
  })

  it('C46: A starts first and ends first, B starts later and ends later without cross-claiming', async () => {
    const fxA = buildFixture('nioma-r29-c46a-')
    const fxB = buildFixture('nioma-r29-c46b-')
    const reachedA = deferred<void>()
    const reachedB = deferred<void>()
    const aDone = deferred<void>()
    let cancelA = false
    let cancelB = false
    const runA = runExperimentMigration({
      ...baseOptions(fxA),
      cancel: { isCancelled: () => cancelA },
      testHooks: {
        afterTargetInitialized: async () => {
          writeFileAtomicDurable(join(targetRootOf(fxA), 'a-extra.txt'), 'KEEP_R29_C46_A')
          reachedA.resolve()
          await reachedB.promise
          cancelA = true
        },
      },
    })
    const outcomeA = cancellationError(runA)
    void outcomeA.then(() => aDone.resolve())
    await reachedA.promise
    const runB = runExperimentMigration({
      ...baseOptions(fxB),
      cancel: { isCancelled: () => cancelB },
      testHooks: {
        afterTargetInitialized: async () => {
          writeFileAtomicDurable(join(targetRootOf(fxB), 'b-extra.txt'), 'KEEP_R29_C46_B')
          reachedB.resolve()
          await aDone.promise
          cancelB = true
        },
      },
    })
    const outcomeB = cancellationError(runB)
    const [errorA, errorB] = await Promise.all([outcomeA, outcomeB])
    expect(errorA.code).toBe('USER_CANCELLED')
    expect(errorB.code).toBe('USER_CANCELLED')
    assertPreRollbackPreconditions(fxA, { unknown: ['a-extra.txt'] })
    assertPreRollbackPreconditions(fxB, { unknown: ['b-extra.txt'] })
    expect(targetRels(fxA)).not.toContain('b-extra.txt')
    expect(targetRels(fxB)).not.toContain('a-extra.txt')
    expect(readMarker(join(targetRootOf(fxA), 'a-extra.txt'))).toBe(true)
    expect(readMarker(join(targetRootOf(fxB), 'b-extra.txt'))).toBe(true)

    const rolledA = rollbackExperimentMigration({ configDir: fxA.home, now: NOW })
    expect(rolledA.state).toBe('rollback-partial')
    assertRetained(rolledA, 'a-extra.txt', 'unrecognized')
    assertUnknownPreserved(fxA, 'a-extra.txt', 'KEEP_R29_C46_A')
    assertRollbackCleanedOwn(fxA)
    // A 回滚不得影响 B 的目标目录与清单。
    expect(existsSync(join(targetRootOf(fxB), 'state', 'storage-state.json'))).toBe(true)
    expect(targetRels(fxB)).toContain('state/storage-state.json')
    expect(readMarker(join(targetRootOf(fxB), 'b-extra.txt'))).toBe(true)

    const rolledB = rollbackExperimentMigration({ configDir: fxB.home, now: NOW })
    expect(rolledB.state).toBe('rollback-partial')
    assertRetained(rolledB, 'b-extra.txt', 'unrecognized')
    assertUnknownPreserved(fxB, 'b-extra.txt', 'KEEP_R29_C46_B')
    assertRollbackCleanedOwn(fxB)
    expect(readMarker(join(targetRootOf(fxA), 'a-extra.txt'))).toBe(true)
    assertSourcePlaintextIntact(fxA)
    assertSourcePlaintextIntact(fxB)
  })

  it('C47: A starts first and ends later, B starts later and ends first', async () => {
    const fxA = buildFixture('nioma-r29-c47a-')
    const fxB = buildFixture('nioma-r29-c47b-')
    const reachedA = deferred<void>()
    const reachedB = deferred<void>()
    const bDone = deferred<void>()
    const order: string[] = []
    let cancelA = false
    let cancelB = false
    const runA = runExperimentMigration({
      ...baseOptions(fxA),
      cancel: { isCancelled: () => cancelA },
      testHooks: {
        afterTargetInitialized: async () => {
          writeFileAtomicDurable(join(targetRootOf(fxA), 'a-extra.txt'), 'KEEP_R29_C47_A')
          reachedA.resolve()
          await bDone.promise
          cancelA = true
        },
      },
    })
    const outcomeA = cancellationError(runA)
    outcomeA.then(() => order.push('A'))
    await reachedA.promise
    const runB = runExperimentMigration({
      ...baseOptions(fxB),
      cancel: { isCancelled: () => cancelB },
      testHooks: {
        afterTargetInitialized: async () => {
          writeFileAtomicDurable(join(targetRootOf(fxB), 'b-extra.txt'), 'KEEP_R29_C47_B')
          reachedB.resolve()
          cancelB = true
        },
      },
    })
    const outcomeB = cancellationError(runB)
    outcomeB.then(() => {
      order.push('B')
      bDone.resolve()
    })
    const [errorA, errorB] = await Promise.all([outcomeA, outcomeB])
    await reachedB.promise
    expect(errorA.code).toBe('USER_CANCELLED')
    expect(errorB.code).toBe('USER_CANCELLED')
    expect(order).toEqual(['B', 'A'])
    expect(targetRels(fxA)).not.toContain('b-extra.txt')
    expect(targetRels(fxB)).not.toContain('a-extra.txt')

    const rolledB = rollbackExperimentMigration({ configDir: fxB.home, now: NOW })
    expect(rolledB.state).toBe('rollback-partial')
    assertRetained(rolledB, 'b-extra.txt', 'unrecognized')
    assertUnknownPreserved(fxB, 'b-extra.txt', 'KEEP_R29_C47_B')
    assertRollbackCleanedOwn(fxB)
    // B 先结束后回滚，A（此时已结束）的目标目录不受影响。
    expect(existsSync(join(targetRootOf(fxA), 'state', 'storage-state.json'))).toBe(true)

    const rolledA = rollbackExperimentMigration({ configDir: fxA.home, now: NOW })
    expect(rolledA.state).toBe('rollback-partial')
    assertRetained(rolledA, 'a-extra.txt', 'unrecognized')
    assertUnknownPreserved(fxA, 'a-extra.txt', 'KEEP_R29_C47_A')
    assertRollbackCleanedOwn(fxA)
    assertSourcePlaintextIntact(fxA)
    assertSourcePlaintextIntact(fxB)
  })

  it('C48: one migration cancels while another migration in the same process continues to completion', async () => {
    const fxA = buildFixture('nioma-r29-c48a-')
    const fxB = buildFixture('nioma-r29-c48b-')
    const reachedA = deferred<void>()
    const aDone = deferred<void>()
    let cancelA = false
    const runA = runExperimentMigration({
      ...baseOptions(fxA),
      cancel: { isCancelled: () => cancelA },
      testHooks: {
        afterTargetInitialized: async () => {
          writeFileAtomicDurable(join(targetRootOf(fxA), 'a-extra.txt'), 'KEEP_R29_C48_A')
          reachedA.resolve()
          cancelA = true
        },
      },
    })
    const outcomeA = cancellationError(runA)
    void outcomeA.then(() => aDone.resolve())
    await reachedA.promise
    const runB = runExperimentMigration({
      ...baseOptions(fxB),
      testHooks: {
        afterTargetInitialized: async () => {
          await aDone.promise
        },
      },
    })
    const [errorA, reportB] = await Promise.all([outcomeA, runB])
    expect(errorA.code).toBe('USER_CANCELLED')
    expect(reportB.state).toBe('completed')
    assertPreRollbackPreconditions(fxA, { unknown: ['a-extra.txt'] })
    const rolledA = rollbackExperimentMigration({ configDir: fxA.home, now: NOW })
    expect(rolledA.state).toBe('rollback-partial')
    assertRetained(rolledA, 'a-extra.txt', 'unrecognized')
    assertUnknownPreserved(fxA, 'a-extra.txt', 'KEEP_R29_C48_A')
    assertRollbackCleanedOwn(fxA)
    assertOwnershipCoverage(fxB)
    expect(readEncryptedSummary(fxB)).toContain('"project":"r29-project"')
    const cleanB = cleanupLegacyPlaintext({
      configDir: fxB.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
    })
    expect(cleanB.status).toBe('cleaned')
    expect(readEncryptedSummary(fxB)).toContain('"project":"r29-project"')
    // A 源明文未被取消/回滚影响。
    assertSourcePlaintextIntact(fxA)
  })

  it('C49: delayed write after transaction end is never claimed and closed context ignores reports', async () => {
    // 1) 单元级：事务上下文关闭后不再接受任何归属报告，close 幂等。
    const reported: string[] = []
    const context: TransactionWriteContext = createTransactionWriteContext({
      transactionId: 'c49-unit',
      onCommittedWrite: (abs) => reported.push(abs),
    })
    expect(context.isActive()).toBe(true)
    context.reportCommittedWrite('/tmp/c49-before')
    notifyWriteCommitted('/tmp/c49-before-2', context)
    expect(reported.length).toBe(2)
    context.close()
    context.close()
    expect(context.isActive()).toBe(false)
    context.reportCommittedWrite('/tmp/c49-after')
    notifyWriteCommitted('/tmp/c49-after-2', context)
    notifyWriteCommitted('/tmp/c49-no-context')
    expect(reported.length).toBe(2)

    // 2) 集成级：迁移结束后才释放的独立定时器写入目标目录，不得被认领。
    const fx = buildFixture('nioma-r29-c49-')
    const extraRel = 'after-end-delayed.txt'
    const extra = join(targetRootOf(fx), extraRel)
    let cancel = false
    const timerStarted = deferred<void>()
    const delayedGate = deferred<void>()
    const delayedDone = deferred<void>()
    const timer = setTimeout(() => {
      timerStarted.resolve()
      void delayedGate.promise.then(() => {
        writeFileAtomicDurable(extra, 'KEEP_R29_C49')
        delayedDone.resolve()
      })
    }, 0)
    await timerStarted.promise
    try {
      await expect(
        runExperimentMigration({
          ...baseOptions(fx),
          cancel: { isCancelled: () => cancel },
          testHooks: {
            afterTargetInitialized: async () => {
              cancel = true
            },
          },
        }),
      ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
      delayedGate.resolve()
      await delayedDone.promise
    } finally {
      clearTimeout(timer)
    }
    expect(readMarker(extra)).toBe(true)
    assertPreRollbackPreconditions(fx, { unknown: [extraRel] })
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, extraRel, 'unrecognized')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C49')
    assertRollbackCleanedOwn(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    assertUnknownPreserved(fx, extraRel, 'KEEP_R29_C49')
  })

  it('C50: observer / ownership registration failure never blocks writes and leaves file safely unowned', async () => {
    const fx = buildFixture('nioma-r29-c50-')
    let cancel = false
    let injected = false
    await expect(
      runExperimentMigration({
        ...baseOptions(fx),
        cancel: { isCancelled: () => cancel },
        testHooks: {
          afterFileWriteBeforeOwnership: ({ rel }) => {
            if (!injected && rel === 'state/storage-state.json') {
              injected = true
              throw new Error('injected ownership registration failure')
            }
          },
          afterTargetInitialized: async () => {
            cancel = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(injected).toBe(true)
    const stateFile = join(targetRootOf(fx), 'state', 'storage-state.json')
    expect(existsSync(stateFile)).toBe(true)
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toHaveProperty('installationId')
    // 状态文件写入本身成功，但因归属登记失败未进入清单；其他真实写入正常登记。
    assertPreRollbackPreconditions(fx, {
      unknown: ['state/storage-state.json'],
      owned: ['migration-state.json'],
    })
    expect(targetRels(fx)).toContain('keys/experiment-instance.json')
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, 'state/storage-state.json', 'unrecognized')
    expect(existsSync(stateFile)).toBe(true)
    expect(existsSync(join(targetRootOf(fx), 'keys'))).toBe(false)
    expect(existsSync(join(targetRootOf(fx), 'migration-state.json'))).toBe(false)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    expect(existsSync(stateFile)).toBe(true)
    assertSourcePlaintextIntact(fx)
  })

  it('C51: preserves a registered transaction file modified by an independent business task', async () => {
    const fx = buildFixture('nioma-r29-c51-')
    const targetRoot = targetRootOf(fx)
    const metaRel = 'meta/projects.json.enc'
    const metaAbs = join(targetRoot, metaRel)
    let cancel = false
    const modifierTriggered = deferred<void>()
    const independent = modifierTriggered.promise.then(() => {
      writeFileAtomicDurable(metaAbs, 'KEEP_R29_C51')
    })
    await expect(
      runExperimentMigration({
        ...baseOptions(fx),
        cancel: {
          isCancelled: () => {
            if (!cancel && existsSync(metaAbs)) cancel = true
            return cancel
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(existsSync(metaAbs)).toBe(true)
    const before = manifestOf(fx)
    const beforeEntry = before.entries.find((e) => e.root === 'target' && e.rel === metaRel)
    expect(beforeEntry?.kind).toBe('file')
    expect(beforeEntry?.sha256).toBeTruthy()
    modifierTriggered.resolve()
    await independent
    expect(readMarker(metaAbs)).toBe(true)
    expect(targetRels(fx)).toContain(metaRel)
    expect(manifestOf(fx).entries.find((e) => e.root === 'target' && e.rel === metaRel)?.sha256).toBe(
      beforeEntry?.sha256,
    )
    const rolled = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(rolled.state).toBe('rollback-partial')
    assertRetained(rolled, metaRel, 'changed')
    expect(existsSync(metaAbs)).toBe(true)
    expect(readFileSync(metaAbs, 'utf8')).toContain('KEEP_R29_C51')
    assertRollbackCleanedOwn(fx)
    assertSourcePlaintextIntact(fx)
    const retried = rollbackExperimentMigration({ configDir: fx.home, now: NOW })
    expect(retried.state).toBe('rollback-partial')
    expect(existsSync(metaAbs)).toBe(true)
    expect(readFileSync(metaAbs, 'utf8')).toContain('KEEP_R29_C51')
  })

  it('C52: normal migration, cancel, rollback, resume, completion and legacy cleanup have no regression', { timeout: 60_000 }, async () => {
    // 场景 1：取消 → 新增未知文件 → 续跑完成 → 完整归属覆盖 → 旧明文清理。
    const fx = buildFixture('nioma-r29-c52a-')
    const backup1 = backupPath()
    let cancel1 = false
    await expect(
      runExperimentMigration({
        ...baseOptions(fx, backup1),
        cancel: { isCancelled: () => cancel1 },
        testHooks: {
          afterTargetInitialized: async () => {
            cancel1 = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    const unknownRel = 'resume-unknown.txt'
    const unknownAbs = join(targetRootOf(fx), unknownRel)
    writeFileSync(unknownAbs, 'KEEP_R29_C52_UNKNOWN')
    assertPreRollbackPreconditions(fx, { unknown: [unknownRel] })
    const resumed = await runExperimentMigration({ ...baseOptions(fx, backup1) })
    expect(resumed.state).toBe('completed')
    expect(resumed.verification?.classes['project-meta']?.ok).toBe(true)
    expect(readMarker(unknownAbs)).toBe(true)
    expect(targetRels(fx)).not.toContain(unknownRel)
    assertOwnershipCoverage(fx, [unknownRel])
    expect(readEncryptedSummary(fx)).toContain('"project":"r29-project"')
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(
      /ROLLBACK_UNAVAILABLE/,
    )
    const preflight1 = preflightLegacyCleanup({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight1.status).toBe('ready')
    const clean1 = cleanupLegacyPlaintext({
      configDir: fx.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
    })
    expect(clean1.status).toBe('cleaned')
    expect(existsSync(fx.files.projects)).toBe(false)
    expect(existsSync(fx.files.events)).toBe(false)
    expect(readMarker(unknownAbs)).toBe(true)
    expect(readEncryptedSummary(fx)).toContain('"project":"r29-project"')

    // 场景 2：取消 → 完整回滚（无未知文件）→ 重新迁移完成 → 旧明文清理。
    const fx2 = buildFixture('nioma-r29-c52b-')
    const backup2 = backupPath()
    let cancel2 = false
    await expect(
      runExperimentMigration({
        ...baseOptions(fx2, backup2),
        cancel: { isCancelled: () => cancel2 },
        testHooks: {
          afterTargetInitialized: async () => {
            cancel2 = true
          },
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    assertPreRollbackPreconditions(fx2, { owned: ['state/storage-state.json', 'migration-state.json'] })
    const rolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
    expect(rolled.rollback?.complete).toBe(true)
    expect(existsSync(targetRootOf(fx2))).toBe(false)
    const againRolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(againRolled.state).toBe('rolled-back')
    assertSourcePlaintextIntact(fx2)
    const migrated2 = await runExperimentMigration({ ...baseOptions(fx2, backup2) })
    expect(migrated2.state).toBe('completed')
    assertOwnershipCoverage(fx2)
    expect(readEncryptedSummary(fx2)).toContain('"project":"r29-project"')
    const clean2 = cleanupLegacyPlaintext({
      configDir: fx2.home,
      confirm: true,
      testRootKeyHex: KEY_HEX,
    })
    expect(clean2.status).toBe('cleaned')
    expect(existsSync(fx2.files.projects)).toBe(false)
    expect(readEncryptedSummary(fx2)).toContain('"project":"r29-project"')
    expect(sourceFileRels(fx2).length).toBeGreaterThan(0)
  })
})
