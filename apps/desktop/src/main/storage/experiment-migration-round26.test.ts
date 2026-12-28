/**
 * 第二十六轮 P1：正式生产迁移服务（明文 → encrypted-experiment 唯一权威）隔离测试。
 *
 * 使用真实默认明文业务存储创建合成历史数据，验证预检 / 磁盘空间 / 密钥能力 /
 * 恢复材料创建与校验 / 迁移 / 回读验证 / 幂等 / 取消与续跑 / 失败回滚 /
 * 旧数据保留。源目录全部为隔离临时目录。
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
import { join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ExperimentMigrationError,
  cleanupLegacyPlaintext,
  migrationReportPath,
  preflightExperimentMigration,
  readMigrationReport,
  rollbackExperimentMigration,
  runExperimentMigration,
  type MigrationReport,
} from './experiment-migration'
import { createEncryptedExperimentStorage, resolveEncryptedStorageExperiment } from './encrypted-experiment'
import { createMigrationProvider } from './experiment-migration'
import { ProjectSessionStore, projectGrants } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { MemoryStore } from '../services/memory-store'
import { ProjectTodoStore } from '../services/project-todo-store'
import { ScheduleStore } from '../services/schedule-store'
import { SessionTaskStore } from '../services/session-task-store'
import { AnalysisStore } from '../services/analysis-store'
import { AttachmentService } from '../services/attachment-service'
import { addLinkedRoots, workspaceGrants } from '../services/project-workspace'
import { createPlaintextChangeBackupStore } from './change-backup'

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

const PASSPHRASE = 'r26-migration-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const MARKERS = {
  project: `R26_MIG_PROJECT_${TOKEN}`,
  session: `R26_MIG_SESSION_${TOKEN}`,
  user: `R26_MIG_USER_${TOKEN}`,
  answer: `R26_MIG_ANSWER_${TOKEN}`,
  pi: `R26_MIG_PI_${TOKEN}`,
  task: `R26_MIG_TASK_${TOKEN}`,
  analysis: `R26_MIG_ANALYSIS_${TOKEN}`,
  todo: `R26_MIG_TODO_${TOKEN}`,
  memory: `R26_MIG_MEMORY_${TOKEN}`,
  attachment: `R26_MIG_ATTACH_${TOKEN}`,
  schedule: `R26_MIG_SCHEDULE_${TOKEN}`,
  skill: `R26_MIG_SKILL_${TOKEN}`,
  template: `R26_MIG_TEMPLATE_${TOKEN}`,
  backup: `R26_MIG_BACKUP_${TOKEN}`,
}
const ALL_MARKERS = Object.values(MARKERS)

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

function buildPlaintextFixture(prefix: string) {
  const home = tempDir(prefix)
  const projectDir = tempDir('nioma-r26-mig-project-')
  const linkedDir = tempDir('nioma-r26-mig-linked-')
  writeFileSync(join(projectDir, 'readme.txt'), `project ${TOKEN}\n`)
  writeFileSync(join(linkedDir, 'linked.txt'), `linked ${TOKEN}\n`)

  const projectStore = new ProjectSessionStore(join(home, 'projects.json'))
  const project = projectStore.createProject({ name: MARKERS.project, root: projectDir })
  projectStore.setLinkedRoots(project.id, addLinkedRoots(project, [linkedDir], 'write'))
  const session = projectStore.createSession({
    projectId: project.id,
    id: 'r26-mig-session',
    title: MARKERS.session,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const sessionsDir = join(home, 'sessions')
  const log = new SessionLog(sessionsDir)

  // 明文变更备份与写入日志（事件里带源 backupPath，迁移后应重写到加密路径）。
  const plainBackupStore = createPlaintextChangeBackupStore()
  const oldRunDir = join(home, 'backups', 'run-1')
  const oldBackup = plainBackupStore.writeFile(oldRunDir, '0.bak', `before ${TOKEN}\n`)
  const oldAfter = plainBackupStore.writeFile(oldRunDir, '1.after.bak', `after ${TOKEN}\n`)
  plainBackupStore.writeJournal(oldRunDir, [
    { path: join(projectDir, 'readme.txt'), backupPath: oldBackup, afterBackupPath: oldAfter, at: 1 },
  ])
  log.appendTurnStart(session.id, 't1', MARKERS.user)
  log.appendTurnEnd(session.id, {
    id: 't1',
    text: MARKERS.answer,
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

  // Pi transcript
  const piDir = join(sessionsDir, session.id, 'pi')
  mkdirSync(piDir, { recursive: true })
  const piFile = join(piDir, 'legacy-pi.jsonl')
  writeFileSync(
    piFile,
    `${JSON.stringify({ type: 'session', version: 3, id: `pi-${TOKEN}`, cwd: projectDir })}\n` +
      `${JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: MARKERS.pi } })}\n` +
      `${JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: MARKERS.answer } })}\n`,
  )
  writeFileSync(join(piDir, 'current.json'), JSON.stringify({ path: piFile }))

  new SessionTaskStore(sessionsDir).plan(session.id, [MARKERS.task])
  new AnalysisStore(sessionsDir).save({
    sessionId: session.id,
    stage: 'analyzing',
    requirement: MARKERS.analysis,
    expertIds: [],
    expertsSnapshot: [],
    proposals: [],
    versions: [],
    rounds: 1,
    createdAt: 1,
    updatedAt: 2,
  } as never)
  new ProjectTodoStore(join(home, 'todos.json'), sessionsDir).add(project.id, MARKERS.todo)
  new MemoryStore(join(home, 'memory.json')).add({
    text: MARKERS.memory,
    source: 'user',
    scope: 'project',
    projectId: project.id,
  })
  const attachment = new AttachmentService(sessionsDir).createText(session.id, `# ${MARKERS.attachment}\nbody`)
  new ScheduleStore(join(home, 'schedules.json')).create(
    {
      title: MARKERS.schedule,
      projectId: project.id,
      prompt: MARKERS.schedule,
      kind: 'interval',
      intervalMinutes: 30,
    },
    1_700_000_000_000,
  )
  const skillDir = join(home, 'skills', 'r26-legacy-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: r26-legacy-skill\ndescription: ${MARKERS.skill}\n---\n\n# ${MARKERS.skill}\n`,
  )
  writeFileSync(join(skillDir, 'notes.txt'), `resource ${MARKERS.skill}\n`)
  writeFileSync(
    join(home, 'library-templates.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'tpl-r26',
          kind: 'prompt',
          title: MARKERS.template,
          body: `模板正文 ${MARKERS.template}`,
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
    oldBackup,
  }
}

const KEY_HEX = randomBytes(32).toString('hex')
const NOW = () => 1_700_000_000_000

function envFor(home: string, keyHex = KEY_HEX): NodeJS.ProcessEnv {
  return {
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: keyHex,
  }
}

describe('round26 production migration service (isolated synthetic data)', () => {
  it('preflights, creates verifiable recovery material, migrates all business data to the single encrypted authority and verifies readback', async () => {
    const fx = buildPlaintextFixture('nioma-r26-mig-main-')
    const backupFile = join(tempDir('nioma-r26-mig-backup-'), 'recovery.niomabak')
    const rawBefore = scanRaw(fx.home, ALL_MARKERS)

    // 预检：只读、不创建目标目录。
    const preflight = preflightExperimentMigration({ configDir: fx.home, testRootKeyHex: KEY_HEX })
    expect(preflight.canMigrate).toBe(true)
    expect(preflight.checks.sourceFiles).toBeGreaterThan(0)
    expect(preflight.checks.keyringAvailable).toBe(true)
    expect(preflight.checks.diskSufficient).toBe(true)
    expect(preflight.sixSteps).toHaveLength(6)
    expect(existsSync(join(fx.home, 'encrypted-experiment'))).toBe(false)

    const progressPhases: string[] = []
    const report = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: NOW,
      progress: (event) => progressPhases.push(event.phase),
    })
    expect(report.state).toBe('completed')
    expect(report.backup?.verified).toBe(true)
    expect(existsSync(backupFile)).toBe(true)
    expect(progressPhases).toEqual(expect.arrayContaining(['backup', 'copying', 'verifying', 'completed']))
    expect(report.verification?.classes['project-meta']?.ok).toBe(true)
    expect(Object.values(report.verification?.classes ?? {}).every((item) => item.ok)).toBe(true)

    // 源明文数据保持不变（未被迁移覆盖或删除）。
    expect(scanRaw(fx.home, ALL_MARKERS).filter((hit) => !hit.startsWith('encrypted-experiment/'))).toEqual(rawBefore)
    // 加密目标根原始字节不包含业务明文标记。
    expect(scanRaw(join(fx.home, 'encrypted-experiment'), ALL_MARKERS)).toEqual([])

    // 启动解析：加密模式 ready，唯一权威生效（默认明文不再被读取）。
    const resolved = resolveEncryptedStorageExperiment({
      env: envFor(fx.home),
      configDir: fx.home,
    })
    expect(resolved.storageMode).toBe('encrypted')
    expect(resolved.startup?.decision).toBe('encrypted-ready')

    // 通过真实加密存储组件回读全部业务数据。
    const provider = createMigrationProvider(KEY_HEX, join(fx.home, 'encrypted-experiment'))
    const bundle = createEncryptedExperimentStorage({
      rootDir: join(fx.home, 'encrypted-experiment'),
      provider,
      now: NOW,
    })
    const store = bundle.projectStoreFactory(fx.home)
    const project = store.getProject(fx.projectId)!
    expect(project.name).toBe(MARKERS.project)
    expect(project.workspaceBinding?.status).toBe('active')
    expect(project.workspaceBinding?.rootMode).toBe('write')
    expect(project.linkedRoots?.[0]?.mode).toBe('write')
    expect(workspaceGrants(project).map((g) => [g.mode, g.source])).toEqual([
      ['write', 'project'],
      ['write', 'project-link'],
    ])
    expect(projectGrants(project)).toHaveLength(2)
    expect(store.listSessions(fx.projectId).map((s) => s.id)).toContain(fx.sessionId)

    const events = bundle.sessionLog.readRawEvents(fx.sessionId)!
    expect(JSON.stringify(events)).toContain(MARKERS.user)
    expect(JSON.stringify(events)).toContain(MARKERS.answer)
    const change = (events.find((e) => e.type === 'turn/end') as { changes?: Array<{ backupPath?: string }> })
      .changes?.[0]
    expect(change?.backupPath).toMatch(/\.bak\.enc$/)
    expect(existsSync(change!.backupPath!)).toBe(true)

    expect(bundle.taskPersistence.read(fx.sessionId).kind).toBe('ok')
    expect(bundle.analysisPersistence.read(fx.sessionId).kind).toBe('ok')
    expect(bundle.memoryPersistence.readState().kind).toBe('ok')
    expect(bundle.todoPersistence.read().kind).toBe('ok')
    expect(bundle.schedulePersistence.read().kind).toBe('ok')
    expect(bundle.referenceStorage).toBeTruthy()
    expect(bundle.skillStorage.readText('users/r26-legacy-skill/SKILL.md')).toContain(MARKERS.skill)
    expect(bundle.skillStorage.readBlob('users/r26-legacy-skill/notes.txt').toString()).toContain(MARKERS.skill)
    expect(bundle.libraryStorage.readJson<{ entries: Array<{ title: string }> }>('templates.json').entries[0]?.title).toBe(
      MARKERS.template,
    )
    expect(bundle.uiPrefsStorage.readJson('ui.json')).toEqual({ theme: 'dark' })
    expect(bundle.attachmentsPersistence.readMetadata(fx.sessionId).kind).toBe('ok')
    expect(bundle.attachmentsPersistence.blobExists(fx.sessionId, fx.attachmentId)).toBe(true)
    expect(bundle.attachmentsPersistence.readBlob(fx.sessionId, fx.attachmentId).toString()).toContain(MARKERS.attachment)

    // 重复执行幂等：已完成迁移拒绝再次执行。
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile,
        testRootKeyHex: KEY_HEX,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'PRECHECK_FAILED' })
    expect(readMigrationReport(fx.home)?.state).toBe('completed')

    // 显式清理旧明文数据需要 confirm；清理后加密数据仍完整可读。
    expect(() => cleanupLegacyPlaintext({ configDir: fx.home, confirm: false, testRootKeyHex: KEY_HEX })).toThrow(/CONFIRM_REQUIRED/)
    const cleaned = cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })
    expect(cleaned.removed).toBeGreaterThan(0)
    expect(existsSync(join(fx.home, 'projects.json'))).toBe(false)
    expect(existsSync(join(fx.home, 'encrypted-experiment', 'meta', 'projects.json.enc'))).toBe(true)
  })

  it('blocks on insufficient disk space / missing key, supports safe cancel + resume, and explicit rollback without touching source', async () => {
    const fx = buildPlaintextFixture('nioma-r26-mig-fail-')
    const backupFile = join(tempDir('nioma-r26-mig-backup2-'), 'recovery.niomabak')
    const rawBefore = scanRaw(fx.home, ALL_MARKERS)

    // 磁盘空间不足：预检拒绝，迁移不开始、目标目录不创建。
    const lowDisk = preflightExperimentMigration({
      configDir: fx.home,
      testRootKeyHex: KEY_HEX,
      availableDiskBytes: 1024,
    })
    expect(lowDisk.canMigrate).toBe(false)
    expect(lowDisk.checks.diskSufficient).toBe(false)
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile,
        testRootKeyHex: KEY_HEX,
        availableDiskBytes: 1024,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'PRECHECK_FAILED' })
    expect(existsSync(join(fx.home, 'encrypted-experiment'))).toBe(false)

    // 密钥缺失：预检拒绝。
    const noKey = preflightExperimentMigration({ configDir: fx.home })
    expect(noKey.checks.keyringAvailable).toBe(false)
    expect(noKey.canMigrate).toBe(false)

    // 取消：进入 copying 阶段后安全中断，报告 interrupted，源数据不变。
    let cancelled = false
    let cancelledReport: MigrationReport | null | undefined
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancelled },
        progress: (event) => {
          if (event.phase === 'copying') {
            cancelled = true
            cancelledReport = readMigrationReport(fx.home)
          }
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    expect(cancelledReport?.state).toMatch(/copying|preparing/)
    const interrupted = readMigrationReport(fx.home)
    expect(interrupted?.state).toBe('interrupted')
    expect(interrupted?.backup?.verified).toBe(true)
    expect(scanRaw(fx.home, ALL_MARKERS).filter((hit) => !hit.startsWith('encrypted-experiment/'))).toEqual(rawBefore)
    // 未完成迁移时启动门禁阻断（不能静默回退到旧明文数据）。
    const blockedStartup = resolveEncryptedStorageExperiment({ env: envFor(fx.home), configDir: fx.home })
    expect(blockedStartup.storageMode).toBe('blocked')
    expect(blockedStartup.startup?.requiresRecovery).toBe(true)

    // 续跑：恢复未完成迁移（复用已验证恢复材料），最终完成。
    const resumed = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(resumed.state).toBe('completed')
    expect(resumed.resumedCount).toBe(1)
    expect(resumed.migrationId).toBe(interrupted?.migrationId)

    // 完成后显式回滚被拒绝（必须使用恢复材料或显式清理）。
    expect(() => rollbackExperimentMigration({ configDir: fx.home, now: NOW })).toThrow(/ROLLBACK_UNAVAILABLE/)

    // 另一份隔离数据：取消后显式回滚，删除目标根但源数据保持不变。
    const fx2 = buildPlaintextFixture('nioma-r26-mig-rollback-')
    const backup2 = join(tempDir('nioma-r26-mig-backup3-'), 'recovery.niomabak')
    const rawBefore2 = scanRaw(fx2.home, ALL_MARKERS)
    let cancel2 = false
    await expect(
      runExperimentMigration({
        configDir: fx2.home,
        passphrase: PASSPHRASE,
        backupFile: backup2,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel2 },
        progress: (event) => {
          if (event.phase === 'copying') cancel2 = true
        },
      }),
    ).rejects.toBeInstanceOf(ExperimentMigrationError)
    expect(existsSync(join(fx2.home, 'encrypted-experiment'))).toBe(true)
    const rolled = rollbackExperimentMigration({ configDir: fx2.home, now: NOW })
    expect(rolled.state).toBe('rolled-back')
    expect(existsSync(join(fx2.home, 'encrypted-experiment'))).toBe(false)
    expect(scanRaw(fx2.home, ALL_MARKERS)).toEqual(rawBefore2)
    expect(existsSync(migrationReportPath(fx2.home))).toBe(true)
    // 回滚后可重新完整迁移。
    const retried = await runExperimentMigration({
      configDir: fx2.home,
      passphrase: PASSPHRASE,
      backupFile: backup2,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(retried.state).toBe('completed')
  })

  // 第二十七轮 P0 永久回归：迁移完成后新增的无关文件与子目录不得被清理误删。
  it('keeps unrelated files added after migration when cleaning legacy plaintext', async () => {
    const fx = buildPlaintextFixture('nioma-r27-cleanup-foreign-')
    const backupFile = join(tempDir('nioma-r27-cleanup-foreign-bak-'), 'recovery.niomabak')
    await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    const extra = join(fx.home, 'sessions', 'after-migration.txt')
    writeFileSync(extra, 'keep')
    const extraDir = join(fx.home, 'sessions', fx.sessionId, 'new-module')
    mkdirSync(extraDir, { recursive: true })
    writeFileSync(join(extraDir, 'data.bin'), 'keep-dir')
    const extraRoot = join(fx.home, 'new-business')
    mkdirSync(extraRoot, { recursive: true })
    writeFileSync(join(extraRoot, 'x.json'), '{}')

    cleanupLegacyPlaintext({ configDir: fx.home, confirm: true, testRootKeyHex: KEY_HEX })

    expect(existsSync(extra)).toBe(true)
    expect(existsSync(join(extraDir, 'data.bin'))).toBe(true)
    expect(existsSync(join(extraRoot, 'x.json'))).toBe(true)
    // 迁移覆盖的旧业务文件仍被清理。
    expect(existsSync(join(fx.home, 'projects.json'))).toBe(false)
  })

  // 第二十七轮 P0 永久回归：回滚不得删除迁移目标目录中并发新增的无关文件。
  it('keeps unrelated files in the migration target added after cancelling when rolling back', async () => {
    const fx2 = buildPlaintextFixture('nioma-r27-rollback-foreign-')
    const backup2 = join(tempDir('nioma-r27-rollback-foreign-bak-'), 'recovery.niomabak')
    let cancel2 = false
    await expect(
      runExperimentMigration({
        configDir: fx2.home,
        passphrase: PASSPHRASE,
        backupFile: backup2,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancel2 },
        progress: (event) => {
          if (event.phase === 'copying') cancel2 = true
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    const extra = join(fx2.home, 'encrypted-experiment', 'unrelated.txt')
    writeFileSync(extra, 'keep')

    rollbackExperimentMigration({ configDir: fx2.home, now: NOW })

    expect(existsSync(extra)).toBe(true)
  })

  it('releases migration lock on cancel so immediate resume succeeds', async () => {
    const fx = buildPlaintextFixture('nioma-r26-mig-lock-')
    const backupFile = join(tempDir('nioma-r26-mig-lock-bak-'), 'recovery.niomabak')
    let cancelNow = false
    await expect(
      runExperimentMigration({
        configDir: fx.home,
        passphrase: PASSPHRASE,
        backupFile,
        testRootKeyHex: KEY_HEX,
        now: NOW,
        cancel: { isCancelled: () => cancelNow },
        progress: (event) => {
          if (event.phase === 'copying') cancelNow = true
        },
      }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' })
    const resumed = await runExperimentMigration({
      configDir: fx.home,
      passphrase: PASSPHRASE,
      backupFile,
      testRootKeyHex: KEY_HEX,
      now: NOW,
    })
    expect(resumed.state).toBe('completed')
  })
})
