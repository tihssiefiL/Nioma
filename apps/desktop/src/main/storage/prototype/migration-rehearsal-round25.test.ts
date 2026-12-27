/**
 * 第二十五轮：历史迁移正式接入前隔离演练（合成数据）。
 *
 * 复用既有 StorageMigrator 迁移原型，不重新设计迁移系统：
 * 1) 用真实默认明文存储结构创建历史项目/会话/Pi transcript/任务/分析/待办/
 *    记忆/附件/技能/模板/工作区授权记录；
 * 2) 执行迁移预检（evaluateLifecycle）与可验证恢复材料创建；
 * 3) 在隔离临时目录迁移并校验业务数据、授权语义、明文残留；
 * 4) 重启并继续对话（追加新轮次）与幂等重开；
 * 5) 验证失败（磁盘不足）与安全回滚路径。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'
import {
  StorageMigrator,
  type MigrationOptions,
} from './migration'
import { summarizeDirectory } from './synthetic'
import { createEncryptedBackup, readEncryptedBackup, restoreEncryptedBackup } from './backup'
import { ProjectSessionStore, projectGrants } from '../../services/project-session-store'
import { SessionLog } from '../../services/session-log'
import { MemoryStore } from '../../services/memory-store'
import { ProjectTodoStore } from '../../services/project-todo-store'
import { ScheduleStore } from '../../services/schedule-store'
import { SessionTaskStore } from '../../services/session-task-store'
import { AnalysisStore } from '../../services/analysis-store'
import { AttachmentService } from '../../services/attachment-service'
import { addLinkedRoots, workspaceGrants } from '../../services/project-workspace'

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
const PASSPHRASE = 'r25-migration-rehearsal-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const MARKERS = {
  project: `R25_MIG_PROJECT_${TOKEN}`,
  session: `R25_MIG_SESSION_${TOKEN}`,
  user: `R25_MIG_USER_${TOKEN}`,
  answer: `R25_MIG_ANSWER_${TOKEN}`,
  pi: `R25_MIG_PI_${TOKEN}`,
  task: `R25_MIG_TASK_${TOKEN}`,
  analysis: `R25_MIG_ANALYSIS_${TOKEN}`,
  todo: `R25_MIG_TODO_${TOKEN}`,
  memory: `R25_MIG_MEMORY_${TOKEN}`,
  attachment: `R25_MIG_ATTACH_${TOKEN}`,
  schedule: `R25_MIG_SCHEDULE_${TOKEN}`,
  skill: `R25_MIG_SKILL_${TOKEN}`,
  template: `R25_MIG_TEMPLATE_${TOKEN}`,
  continueTurn: `R25_MIG_CONTINUE_${TOKEN}`,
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

interface LegacyFixture {
  baseDir: string
  legacyDir: string
  encryptedRoot: string
  provider: FileKeyProvider
  keyring: MockSystemKeyring
  projectId: string
  sessionId: string
  linkedRoot: string
  attachmentId: string
}

function buildLegacyFixture(prefix: string): LegacyFixture {
  const baseDir = tempDir(prefix)
  const legacyDir = join(baseDir, 'legacy')
  mkdirSync(legacyDir, { recursive: true })
  const projectDir = tempDir('nioma-r25-mig-project-')
  writeFileSync(join(projectDir, 'readme.txt'), `legacy project ${TOKEN}\n`)
  const linkedRoot = tempDir('nioma-r25-mig-linked-')
  writeFileSync(join(linkedRoot, 'linked.txt'), `legacy linked ${TOKEN}\n`)

  // 1) 历史项目 + 工作区授权记录（旧明文结构：projects.json）
  const projectStore = new ProjectSessionStore(join(legacyDir, 'projects.json'))
  const project = projectStore.createProject({ name: MARKERS.project, root: projectDir })
  const linked = addLinkedRoots(project, [linkedRoot], 'write')
  projectStore.setLinkedRoots(project.id, linked)
  const session = projectStore.createSession({
    projectId: project.id,
    id: 'r25-legacy-session',
    title: MARKERS.session,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })

  // 2) 历史会话事件日志与 Pi transcript
  const sessionsDir = join(legacyDir, 'sessions')
  const sessionLog = new SessionLog(sessionsDir)
  sessionLog.appendTurnStart(session.id, 'turn-1', MARKERS.user)
  sessionLog.appendTurnEnd(session.id, {
    id: 'turn-1',
    text: MARKERS.answer,
    status: 'done',
    changes: [],
  } as never)
  const piDir = join(sessionsDir, session.id, 'pi')
  mkdirSync(piDir, { recursive: true })
  const piFile = join(piDir, 'legacy-pi.jsonl')
  writeFileSync(
    piFile,
    `${JSON.stringify({ type: 'session', version: 3, id: `pi-${TOKEN}` })}\n` +
      `${JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: MARKERS.pi } })}\n` +
      `${JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: MARKERS.answer } })}\n`,
  )
  writeFileSync(join(piDir, 'current.json'), JSON.stringify({ path: piFile }))

  // 3) 任务、分析、待办、记忆、附件、技能、模板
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
  new ProjectTodoStore(join(legacyDir, 'todos.json'), sessionsDir).add(project.id, MARKERS.todo)
  new MemoryStore(join(legacyDir, 'memory.json')).add({
    text: MARKERS.memory,
    source: 'user',
    scope: 'project',
    projectId: project.id,
  })
  const attachment = new AttachmentService(sessionsDir).createText(session.id, `# ${MARKERS.attachment}\nbody`)
  new ScheduleStore(join(legacyDir, 'schedules.json')).create(
    {
      title: MARKERS.schedule,
      projectId: project.id,
      prompt: MARKERS.schedule,
      kind: 'interval',
      intervalMinutes: 30,
    },
    1_700_000_000_000,
  )
  const skillDir = join(legacyDir, 'skills', 'r25-legacy-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: r25-legacy-skill\ndescription: ${MARKERS.skill}\n---\n\n# ${MARKERS.skill}\n`,
  )
  writeFileSync(
    join(legacyDir, 'library-templates.json'),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'tpl-r25',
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

  const keyring = new MockSystemKeyring('r25-migration-account')
  const provider = new FileKeyProvider({ dataDir: join(baseDir, 'keys'), keyring })
  return {
    baseDir,
    legacyDir,
    encryptedRoot: join(baseDir, 'encrypted'),
    provider,
    keyring,
    projectId: project.id,
    sessionId: session.id,
    linkedRoot,
    attachmentId: attachment.id,
  }
}

function migratorFor(fx: LegacyFixture, options: Partial<MigrationOptions> = {}): StorageMigrator {
  return new StorageMigrator({
    sourceDir: fx.legacyDir,
    encryptedRoot: fx.encryptedRoot,
    provider: fx.provider,
    now: () => 1_700_000_000_000,
    ...options,
  })
}

describe('round25 migration rehearsal with synthetic legacy business data', () => {
  it('prechecks, migrates all business paths, preserves authorization semantics, continues after restart, and keeps rollback safe', async () => {
    const fx = buildLegacyFixture('nioma-r25-mig-main-')
    const legacySummaryBefore = summarizeDirectory(fx.legacyDir)
    expect(legacySummaryBefore.projects).toBe(1)
    expect(legacySummaryBefore.sessions).toBe(1)

    // 5) 迁移预检（只读）
    const precheck = migratorFor(fx).evaluateLifecycle()
    expect(precheck).toMatchObject({
      lifecycle: 'legacy-active',
      authoritative: 'legacy',
      canMigrate: true,
      canRollback: false,
    })
    expect(migratorFor(fx).inspect()).toBeNull()

    // 6) 创建可验证的恢复材料（旧明文 -> 口令加密可迁移备份），并恢复校验
    const recoveryFile = join(fx.baseDir, 'legacy-recovery.niomabak')
    const backup = createEncryptedBackup({
      sourceDir: fx.legacyDir,
      outputFile: recoveryFile,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'r25-legacy-install',
      now: () => 1_700_000_000_000,
    })
    expect(backup.manifest.files.length).toBeGreaterThan(0)
    const inspectedRecovery = readEncryptedBackup(recoveryFile, PASSPHRASE)
    expect(Object.keys(inspectedRecovery.files).some((p) => p === 'projects.json')).toBe(true)
    expect(Object.keys(inspectedRecovery.files).some((p) => p.startsWith('sessions/'))).toBe(true)
    const restoreTarget = tempDir('nioma-r25-mig-recovery-restore-')
    const restoredBackup = restoreEncryptedBackup({
      backupFile: recoveryFile,
      targetDir: restoreTarget,
      passphrase: PASSPHRASE,
      now: () => 1_700_000_000_000,
    })
    expect(restoredBackup.restoredFiles.length).toBeGreaterThan(0)
    const restoredProjects = readFileSync(join(restoreTarget, 'projects.json'), 'utf8')
    expect(restoredProjects).toContain(MARKERS.project)
    expect(existsSync(join(restoreTarget, 'sessions', fx.sessionId, 'events.jsonl'))).toBe(true)

    // 7) 隔离环境迁移
    const migrated = await migratorFor(fx).run()
    expect(migrated.state).toBe('completed')
    expect(migrated.active).toBe('encrypted')
    expect(migrated.summary).toEqual(legacySummaryBefore)
    const lifecycleAfter = migratorFor(fx).evaluateLifecycle()
    expect(lifecycleAfter).toMatchObject({
      lifecycle: 'encrypted-active',
      authoritative: 'encrypted',
      canRollback: true,
    })
    // 源明文目录保持不变（可回滚）。
    expect(summarizeDirectory(fx.legacyDir)).toEqual(legacySummaryBefore)
    // 加密代目录不含业务明文。
    const state = migratorFor(fx).inspect()!
    expect(state.active).toBe('encrypted')
    expect(scanRaw(join(fx.encryptedRoot, state.generation), ALL_MARKERS)).toEqual([])
    expect(scanRaw(fx.baseDir, ALL_MARKERS).filter((hit) => !hit.startsWith('legacy/'))).toEqual([])
    // 迁移后也可从加密权威导出可验证备份（不产生明文文件）。
    const encryptedRecovery = join(fx.baseDir, 'encrypted-recovery.niomabak')
    const encryptedBackup = (
      await import('./backup')
    ).createEncryptedBackupFromInstallation({
      encryptedRoot: fx.encryptedRoot,
      provider: fx.provider,
      outputFile: encryptedRecovery,
      passphrase: PASSPHRASE,
      sourceDir: fx.legacyDir,
      now: () => 1_700_000_000_000,
    })
    expect(encryptedBackup.bytes).toBeGreaterThan(0)
    expect(Object.keys(readEncryptedBackup(encryptedRecovery, PASSPHRASE).files)).toContain('projects.json')

    // 8) 验证业务数据与授权语义（从加密权威读取）
    const store = migratorFor(fx).activeStore()
    const filePaths = store.listFiles().map((entry) => entry.path)
    expect(filePaths.some((p) => p.endsWith('projects.json.enc'))).toBe(true)
    const projects = JSON.parse(
      (store.readFileOrNull('projects.json.enc') ?? Buffer.alloc(0)).toString('utf8'),
    ) as {
      projects: Array<Record<string, any>>
      sessions: Array<Record<string, any>>
    }
    const migratedProject = projects.projects[0]!
    expect(migratedProject.name).toBe(MARKERS.project)
    expect(migratedProject.workspaceBinding?.status).toBe('active')
    expect(migratedProject.linkedRoots?.[0]?.mode).toBe('write')
    // 授权语义：项目根与显式授权写的外部引用继续有效。
    expect(workspaceGrants(migratedProject as never).map((g) => [g.mode, g.source])).toEqual([
      ['write', 'project'],
      ['write', 'project-link'],
    ])
    expect(projectGrants(migratedProject as never)).toHaveLength(2)
    expect(projects.sessions[0]?.id).toBe(fx.sessionId)

    const eventsText = (store.readFileOrNull(`sessions/${fx.sessionId}/events.jsonl.enc`) ?? Buffer.alloc(0)).toString('utf8')
    expect(eventsText).toContain(MARKERS.user)
    expect(eventsText).toContain(MARKERS.answer)
    for (const line of eventsText.split('\n').filter((l) => l.trim())) JSON.parse(line)
    const piPath = `sessions/${fx.sessionId}/pi/legacy-pi.jsonl.enc`
    expect((store.readFileOrNull(piPath) ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.pi)
    expect((store.readFileOrNull(`sessions/${fx.sessionId}/tasks.json.enc`) ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.task)
    expect((store.readFileOrNull(`sessions/${fx.sessionId}/analysis.json.enc`) ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.analysis)
    expect((store.readFileOrNull('todos.json.enc') ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.todo)
    expect((store.readFileOrNull('memory.json.enc') ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.memory)
    expect((store.readFileOrNull('schedules.json.enc') ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.schedule)
    expect((store.readFileOrNull('skills/r25-legacy-skill/SKILL.md.enc') ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.skill)
    expect((store.readFileOrNull('library-templates.json.enc') ?? Buffer.alloc(0)).toString('utf8')).toContain(MARKERS.template)
    const attachmentFiles = filePaths.filter((p) =>
      p.startsWith(`sessions/${fx.sessionId}/uploads/`),
    )
    expect(attachmentFiles.length).toBeGreaterThan(0)
    expect(
      attachmentFiles.some((p) =>
        (store.readFileOrNull(p) ?? Buffer.alloc(0)).toString('utf8').includes(MARKERS.attachment),
      ),
    ).toBe(true)
    expect(
      (store.readFileOrNull(`sessions/${fx.sessionId}/attachments.json.enc`) ?? Buffer.alloc(0))
        .toString('utf8')
        .includes(fx.attachmentId),
    ).toBe(true)
    expect(fx.attachmentId.length).toBeGreaterThan(0)

    // 9) 重启并继续对话：重新打开迁移状态，追加新一轮事件并校验幂等。
    const reopened = migratorFor(fx)
    expect(reopened.inspect()?.state).toBe('completed')
    const store2 = reopened.activeStore()
    const currentEventsPath = `sessions/${fx.sessionId}/events.jsonl`
    const currentEvents = (store2.readFileOrNull(`${currentEventsPath}.enc`) ?? Buffer.alloc(0)).toString('utf8')
    const nextEvents =
      currentEvents +
      [
        JSON.stringify({
          type: 'turn/start',
          turnId: 'turn-2',
          input: MARKERS.continueTurn,
          at: 2_000_000_000_000,
        }),
        JSON.stringify({
          type: 'turn/end',
          turnId: 'turn-2',
          text: `继续后的回答 ${MARKERS.continueTurn}`,
          status: 'done',
          changes: [],
          steps: [],
          at: 2_000_000_000_100,
        }),
      ].join('\n') +
      '\n'
    await migratorFor(fx).writeActiveFile(currentEventsPath, Buffer.from(nextEvents, 'utf8'))
    const afterRestartStore = migratorFor(fx).activeStore()
    const continued = (
      afterRestartStore.readFileOrNull(`${currentEventsPath}.enc`) ?? Buffer.alloc(0)
    ).toString('utf8')
    expect(continued).toContain(MARKERS.user)
    expect(continued).toContain(MARKERS.continueTurn)
    expect(continued.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line).type)).toEqual(
      expect.arrayContaining(['turn/start', 'turn/end']),
    )
    const idempotent = await migratorFor(fx).run()
    expect(idempotent.state).toBe('completed')
    expect(idempotent.generation).toBe(migrated.generation)
    expect(idempotent.summary).toBeUndefined()
  })

  it('handles migration failure (disk full) without touching legacy data and keeps rollback safe', async () => {
    const fx = buildLegacyFixture('nioma-r25-mig-fail-')
    const before = summarizeDirectory(fx.legacyDir)
    const bytesBefore = readFileSync(join(fx.legacyDir, 'projects.json'))

    // 10) 迁移失败：磁盘空间不足，原明文数据保持不变，仍为权威来源。
    const failed = await migratorFor(fx, { availableDiskBytes: 64 }).run()
    expect(failed.state).toBe('failed')
    expect(failed.error?.code).toBe('DISK_FULL')
    expect(failed.active).toBe('legacy')
    expect(summarizeDirectory(fx.legacyDir)).toEqual(before)
    expect(readFileSync(join(fx.legacyDir, 'projects.json')).equals(bytesBefore)).toBe(true)
    expect(migratorFor(fx).evaluateLifecycle()).toMatchObject({
      authoritative: 'legacy',
      canMigrate: true,
    })

    // 空间恢复后重试成功。
    const retried = await migratorFor(fx).run()
    expect(retried.state).toBe('completed')
    expect(retried.active).toBe('encrypted')
    expect(retried.summary).toEqual(before)

    // 显式回退到明文：加密侧数据保留，明文权威恢复且内容未变。
    const generation = retried.generation
    await migratorFor(fx).rollback()
    expect(migratorFor(fx).inspect()?.active).toBe('legacy')
    expect(summarizeDirectory(fx.legacyDir)).toEqual(before)
    expect(existsSync(join(fx.encryptedRoot, generation, 'projects.json.enc'))).toBe(true)
    // 回退后可重新迁移且不产生重复记录。
    const migratedAgain = await migratorFor(fx).run()
    expect(migratedAgain.state).toBe('completed')
    expect(migratedAgain.active).toBe('encrypted')

    // 显式确认清理明文副本；之后回退拒绝，但加密权威仍完整可读。
    await migratorFor(fx).cleanupPlaintextBackup({ confirm: true })
    expect(existsSync(join(fx.legacyDir, 'projects.json'))).toBe(false)
    await expect(migratorFor(fx).rollback()).rejects.toMatchObject({ code: 'ROLLBACK_UNAVAILABLE' })
    const afterCleanup = migratorFor(fx).activeStore().readJson<{ projects: Array<{ name: string }> }>(
      'projects.json.enc',
    )
    expect(afterCleanup.projects[0]?.name).toBe(MARKERS.project)
  })
})
