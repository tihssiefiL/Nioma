/**
 * 第二十八轮：真实 Electron 数据安全最终验收（隔离 home + MockKeyring + 合成数据）。
 *
 * 流程：
 * 1) 真实 Electron 隔离环境启动，创建合成历史业务数据；
 * 2) 发起迁移，通过 isolated-test 闸门确定性停在复制阶段，创建无关标记文件后
 *    通过真实 UI 取消迁移；
 * 3) 打开回滚预检，确认未知文件不被认领与计入归属冲突；执行安全回滚；
 * 4) 无关文件存在且内容一致；重启应用验证状态；
 * 5) 旧数据目录新增/修改文件后完整重新迁移；
 * 6) 设置页执行旧数据清理，验证新增/变化文件保留、迁移后的业务数据仍可读取。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { ProjectTodoStore } from '../apps/desktop/src/main/services/project-todo-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import { AnalysisStore } from '../apps/desktop/src/main/services/analysis-store'
import { ScheduleStore } from '../apps/desktop/src/main/services/schedule-store'

const PASSPHRASE = 'r28-e2e-migration-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const SHOTS_DIR =
  process.env.R28_SHOTS_DIR ??
  join(process.cwd(), '..', 'Nioma-doc', 'research', 'data-security', 'round28', 'screenshots')
mkdirSync(SHOTS_DIR, { recursive: true })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const M = {
  project: `R28_PROJECT_${TOKEN}`,
  session: `R28_SESSION_${TOKEN}`,
  user: `R28_TURN_${TOKEN}`,
  answer: `R28_ANSWER_${TOKEN}`,
  memory: `R28_MEMORY_${TOKEN}`,
  todo: `R28_TODO_${TOKEN}`,
  task: `R28_TASK_${TOKEN}`,
  attachment: `R28_ATTACH_${TOKEN}`,
  unrelated: `R28_UNRELATED_${TOKEN}`,
  extra: `R28_EXTRA_${TOKEN}`,
  changed: `R28_CHANGED_${TOKEN}`,
}

function configureExperiment(harness: Harness, keyHex: string): void {
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyHex
}

type Page = Awaited<ReturnType<Harness['launch']>>['page']
type App = Awaited<ReturnType<Harness['launch']>>['app']

async function screenshot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SHOTS_DIR, name), fullPage: false })
}

async function stubSaveDialog(app: App, filePath: string): Promise<void> {
  await app.evaluate(
    ({ dialog }, target) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: target })
    },
    filePath,
  )
}

async function openDataSecurity(page: Page): Promise<void> {
  const panel = page.locator('[data-testid="data-security-panel"]')
  if ((await panel.count()) === 0) {
    await page.getByRole('button', { name: '设置' }).click()
  }
  await page.getByRole('button', { name: '数据与安全' }).click()
  await page.locator('[data-testid="ds-status"]').waitFor({ timeout: 30_000 })
}

async function waitMigrationState(page: Page, states: string[], timeoutMs = 90_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | null = null
  while (Date.now() < deadline) {
    last = await page.evaluate(() => (window as any).nioma.dataSecurity.migrationStatus())
    if (last && states.includes(String(last.state))) return last
    await sleep(80)
  }
  throw new Error(`等待迁移状态 ${states.join('/')} 超时：${JSON.stringify(last)}`)
}

function waitForPath(path: string, timeoutMs = 30_000): boolean {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) return true
    const sab = new SharedArrayBuffer(4)
    Atomics.wait(new Int32Array(sab), 0, 0, 50)
  }
  return false
}

function seedOldLayout(home: string, projectDir: string): { sessionId: string; attachmentId: string } {
  writeFileSync(join(projectDir, 'readme.txt'), `project ${TOKEN}\n`)
  const store = new ProjectSessionStore(join(home, 'projects.json'))
  const project = store.listProjects()[0] ?? store.createProject({ name: M.project, root: projectDir })
  store.renameProject(project.id, M.project)
  const session = store.createSession({
    projectId: project.id,
    id: 'r28-main-session',
    title: M.session,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const sessionsDir = join(home, 'sessions')
  const log = new SessionLog(sessionsDir)
  log.appendTurnStart(session.id, 't1', M.user)
  log.appendTurnEnd(session.id, { id: 't1', text: M.answer, status: 'done', changes: [] } as never)
  new SessionTaskStore(sessionsDir).plan(session.id, [M.task])
  new AnalysisStore(sessionsDir).save({
    sessionId: session.id,
    stage: 'analyzing',
    requirement: `requirement ${TOKEN}`,
    expertIds: [],
    expertsSnapshot: [],
    proposals: [],
    versions: [],
    rounds: 1,
    createdAt: 1,
    updatedAt: 2,
  } as never)
  new MemoryStore(join(home, 'memory.json')).add({
    text: M.memory,
    source: 'user',
    scope: 'project',
    projectId: project.id,
  })
  new ProjectTodoStore(join(home, 'todos.json'), sessionsDir).add(project.id, M.todo)
  new ScheduleStore(join(home, 'schedules.json')).create(
    {
      title: `R28_SCHEDULE_${TOKEN}`,
      projectId: project.id,
      prompt: `R28_SCHEDULE_${TOKEN}`,
      kind: 'interval',
      intervalMinutes: 30,
    },
    1_700_000_000_000,
  )
  const attachment = new AttachmentService(sessionsDir).createText(session.id, `# ${M.attachment}\nbody\n`)
  writeFileSync(join(home, 'ui.json'), JSON.stringify({ theme: 'dark', marker: TOKEN }))
  const skillDir = join(home, 'skills', 'r28-e2e-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: r28-e2e-skill\ndescription: ${TOKEN}\n---\n\n# ${TOKEN}\n`)
  writeFileSync(join(skillDir, 'notes.txt'), `notes ${TOKEN}\n`)
  writeFileSync(join(home, 'skill-usage.jsonl'), `${JSON.stringify({ skill: 'r28-e2e-skill', at: 1 })}\n`)
  return { sessionId: session.id, attachmentId: attachment.id }
}

async function fillMigrationForm(
  page: Page,
  app: App,
  backupFile: string,
  options: { preflight?: boolean } = {},
): Promise<void> {
  if (options.preflight !== false) {
    await page.getByRole('button', { name: '迁移前检查' }).click()
    await page.locator('[data-testid="ds-migration-preflight"]').waitFor({ timeout: 20_000 })
  }
  await stubSaveDialog(app, backupFile)
  await page.getByRole('button', { name: '选择恢复材料保存位置' }).click()
  await page.waitForFunction(
    (expected) => (document.querySelector('#ds-migration-backup') as HTMLInputElement | null)?.value === expected,
    backupFile,
    { timeout: 10_000 },
  )
  await page.getByLabel('迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
  await page.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
  const ack = page.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
  if (!(await ack.locator('input').isChecked().catch(() => false))) await ack.click()
}

const result: Record<string, any> = { ok: false, scenarios: {}, markers: M, screenshots: [] }
const scenarios = result.scenarios as Record<string, Record<string, any>>

async function main(): Promise<void> {
  const keyMain = randomBytes(32).toString('hex')
  const harness = prepareHarness({ prefix: 'e2e-r28-main', noCredentials: true, ready: { selector: '.app' } })
  const gateDir = mkdtempSync(join(tmpdir(), 'nioma-e2e-r28-gate-'))
  harness.env.NIOMA_E2E_MIGRATION_GATE_DIR = gateDir
  harness.env.R28_TEST_TOKEN = TOKEN
  let app: App | null = null
  try {
    configureExperiment(harness, keyMain)
    const seeded = seedOldLayout(harness.home, harness.project)
    const pure = await harness.launch()
    app = pure.app
    const page = pure.page
    await page.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(page)
    const status0 = await page.evaluate(() => (window as any).nioma.dataSecurity.status())

    // 1) 发起迁移，通过 isolated-test 闸门确定性停在复制阶段。
    const backupA = join(harness.home, '..', `r28-recovery-a-${TOKEN}.niomabak`)
    await fillMigrationForm(page, app, backupA)
    await page.getByRole('button', { name: '开始迁移' }).click()
    const gateFile = join(gateDir, 'copying-reached.json')
    const reached = waitForPath(gateFile, 30_000)
    const stopTarget = join(harness.home, 'encrypted-experiment')
    const unrelated = join(stopTarget, 'unrelated-e2e.txt')
    scenarios.S1_copiedStageGate = { ok: reached && existsSync(stopTarget), gateReached: reached }

    // 2) 复制阶段（取消前）创建无关标记文件。
    writeFileSync(unrelated, `${M.unrelated}\n`)
    scenarios.S2_unrelatedCreatedInCopying = {
      ok: existsSync(unrelated) && readFileSync(unrelated, 'utf8').includes(M.unrelated),
      path: unrelated,
    }

    // 3) 通过真实 UI 取消并释放闸门。
    const cancelButton = page.getByRole('button', { name: '取消迁移' })
    await cancelButton.waitFor({ timeout: 15_000 })
    await cancelButton.click()
    writeFileSync(join(gateDir, 'release-copying'), 'go')
    const interrupted = await waitMigrationState(page, ['interrupted', 'completed', 'failed'], 60_000)
    const manifestPath = join(harness.home, 'data-security', 'migration-ownership.json')
    const manifest = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          version?: number
          provenance?: string
          entries?: Array<{ root?: string; rel?: string }>
        })
      : null
    const targetOwnedRels = (manifest?.entries ?? [])
      .filter((entry) => entry.root === 'target')
      .map((entry) => entry.rel)
    scenarios.S3_cancelAndOwnership = {
      ok:
        interrupted.state === 'interrupted' &&
        manifest?.version === 2 &&
        manifest?.provenance === 'write-registered' &&
        !targetOwnedRels.includes('unrelated-e2e.txt') &&
        existsSync(unrelated),
      state: interrupted.state,
      manifestVersion: manifest?.version ?? null,
      provenance: manifest?.provenance ?? null,
      unrelatedClaimed: targetOwnedRels.includes('unrelated-e2e.txt'),
      ownedTargetCount: targetOwnedRels.length,
    }
    await screenshot(page, '01-migration-interrupted.png')

    // 4) 回滚预检：未知文件不被认领，计入归属冲突/保留。
    await page.getByRole('button', { name: '回滚未完成迁移' }).click()
    const preview = page.locator('[data-testid="ds-rollback-preview"]')
    await preview.waitFor({ timeout: 20_000 })
    const previewText = (await preview.textContent()) ?? ''
    await screenshot(page, '02-rollback-preview.png')
    scenarios.S4_rollbackPreview = {
      ok:
        previewText.includes('归属冲突') &&
        previewText.includes('1 项') &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated),
      previewText: previewText.slice(0, 700),
    }

    // 5) 执行安全回滚（部分完成，未知文件保留）。
    await page.getByRole('button', { name: '确认安全回滚' }).click()
    const rollbackResult = page.locator('[data-testid="ds-rollback-result"]')
    await rollbackResult.waitFor({ timeout: 30_000 })
    const rollbackText = (await rollbackResult.textContent()) ?? ''
    await screenshot(page, '03-rollback-partial.png')
    const stateAfterRollback = await page.evaluate(() => (window as any).nioma.dataSecurity.migrationStatus())
    const reportAfterRollback = JSON.parse(
      readFileSync(join(harness.home, 'data-security', 'migration-report.json'), 'utf8'),
    ) as { rollback?: { complete?: boolean; retained?: Array<{ rel?: string }> } }
    scenarios.S5_partialRollbackPreserves = {
      ok:
        stateAfterRollback?.state === 'rollback-partial' &&
        reportAfterRollback.rollback?.complete === false &&
        reportAfterRollback.rollback?.retained?.some((item) => item.rel === 'unrelated-e2e.txt') === true &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated) &&
        !existsSync(join(stopTarget, 'keys')) &&
        existsSync(join(harness.home, 'projects.json')),
      state: stateAfterRollback?.state ?? null,
      rollbackText: rollbackText.slice(0, 700),
    }

    // 6) 重启应用验证状态。
    await app.close().catch(() => undefined)
    app = null
    const relaunched = await harness.launch()
    app = relaunched.app
    const page2 = relaunched.page
    await page2.locator('.app').waitFor({ timeout: 30_000 })
    const restartState = await page2.evaluate(() => (window as any).nioma.dataSecurity.migrationStatus())
    scenarios.S6_restartState = {
      ok:
        restartState?.state === 'rollback-partial' &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated),
      state: restartState?.state ?? null,
    }

    // 7) 完整重新迁移（保留无关残留文件，不删除）。
    await openDataSecurity(page2)
    const backupB = join(harness.home, '..', `r28-recovery-b-${TOKEN}.niomabak`)
    await fillMigrationForm(page2, app, backupB)
    await page2.getByRole('button', { name: '开始迁移' }).click()
    const remigrated = await waitMigrationState(page2, ['completed', 'failed'], 90_000)
    await page2.locator('[data-testid="ds-migration-result"]').waitFor({ timeout: 20_000 })
    await screenshot(page2, '04-remigration-completed.png')
    const manifest2 = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      version?: number
      entries?: Array<{ root?: string; rel?: string }>
    }
    const owned2 = (manifest2.entries ?? [])
      .filter((entry) => entry.root === 'target')
      .map((entry) => entry.rel)
    scenarios.S7_remigration = {
      ok:
        remigrated.state === 'completed' &&
        remigrated.verificationOk === true &&
        manifest2.version === 2 &&
        !owned2.includes('unrelated-e2e.txt') &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated),
      state: remigrated.state,
      verificationOk: remigrated.verificationOk ?? null,
      unrelatedStillPresent: existsSync(unrelated),
    }

    // 8) 旧数据目录新增及修改文件。
    const extraFile = join(harness.home, 'sessions', 'after-migration-e2e.txt')
    const extraDir = join(harness.home, 'sessions', seeded.sessionId, 'new-module')
    mkdirSync(extraDir, { recursive: true })
    const extraDirFile = join(extraDir, 'added.bin')
    writeFileSync(extraFile, `${M.extra}\n`)
    writeFileSync(extraDirFile, `${M.extra}-dir\n`)
    // 修改一个已迁移的旧业务文件（避免 ui.json 被应用自身的窗口状态写回干扰断言）。
    const changedFile = join(harness.home, 'todos.json')
    const changedParsed = JSON.parse(readFileSync(changedFile, 'utf8')) as Record<string, unknown>
    changedParsed.changedAfterMigration = M.changed
    writeFileSync(changedFile, JSON.stringify(changedParsed))

    // 9) 设置页执行旧数据清理（预检 → 确认 → 结果）。
    await page2.getByRole('button', { name: '清理旧明文数据' }).click()
    const preflightDialog = page2.locator('[data-testid="ds-cleanup-preflight"]')
    await preflightDialog.waitFor({ timeout: 20_000 })
    const preflightText = (await preflightDialog.textContent()) ?? ''
    await screenshot(page2, '05-cleanup-preflight.png')
    scenarios.S8_cleanupPreflight = {
      ok:
        preflightText.includes('可安全清理文件') &&
        preflightText.includes('需要保留的文件') &&
        /未识别 [1-9]/.test(preflightText) &&
        /变化 [1-9]/.test(preflightText),
      preflightText: preflightText.slice(0, 700),
    }
    await page2.getByRole('button', { name: '确认清理可安全清理的文件' }).click()
    const cleanupResult = page2.locator('[data-testid="ds-cleanup-result"]')
    await cleanupResult.waitFor({ timeout: 30_000 })
    const cleanupStatus = await cleanupResult.getAttribute('data-cleanup-status')
    const cleanupText = (await cleanupResult.textContent()) ?? ''
    await screenshot(page2, '06-cleanup-result.png')
    scenarios.S9_cleanupResult = {
      ok:
        cleanupStatus === 'partial' &&
        existsSync(extraFile) &&
        readFileSync(extraFile, 'utf8').includes(M.extra) &&
        existsSync(extraDirFile) &&
        readFileSync(extraDirFile, 'utf8').includes(M.extra) &&
        existsSync(changedFile) &&
        readFileSync(changedFile, 'utf8').includes(M.changed) &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated) &&
        !existsSync(join(harness.home, 'projects.json')) &&
        !existsSync(join(harness.home, 'skills', 'r28-e2e-skill', 'SKILL.md')),
      cleanupStatus,
      cleanupText: cleanupText.slice(0, 700),
      retainedExtra: existsSync(extraFile),
      retainedChanged: existsSync(changedFile),
      projectsRemoved: !existsSync(join(harness.home, 'projects.json')),
    }

    // 10) 重启后验证加密业务数据仍可读取，新增/变化文件仍保留。
    await app.close().catch(() => undefined)
    app = null
    const finalLaunch = await harness.launch()
    app = finalLaunch.app
    const page3 = finalLaunch.page
    await page3.locator('.app').waitFor({ timeout: 30_000 })
    const readable = await page3.evaluate(async (input: { sessionId: string; attachmentId: string }) => {
      const win = window as any
      const history = await win.nioma.session.history(input.sessionId)
      return {
        mode: (await win.nioma.dataSecurity.status()).storageMode,
        history: JSON.stringify(history),
        memory: JSON.stringify(await win.nioma.memory.list(input.sessionId)),
        tasks: JSON.stringify(await win.nioma.session.tasks.list(input.sessionId)),
        todos: JSON.stringify(await win.nioma.session.todos.list(input.sessionId)),
        attachments: JSON.stringify(await win.nioma.attachments.list(input.sessionId)),
        preview: JSON.stringify(await win.nioma.attachments.preview(input.sessionId, input.attachmentId)),
      }
    }, seeded)
    scenarios.S10_finalReadable = {
      ok:
        readable.mode === 'encrypted' &&
        readable.history.includes(M.answer) &&
        readable.memory.includes(M.memory) &&
        readable.tasks.includes(M.task) &&
        readable.todos.includes(M.todo) &&
        readable.attachments.includes(seeded.attachmentId) &&
        readable.preview.includes(M.attachment) &&
        existsSync(extraFile) &&
        readFileSync(extraFile, 'utf8').includes(M.extra) &&
        existsSync(changedFile) &&
        readFileSync(changedFile, 'utf8').includes(M.changed) &&
        existsSync(unrelated) &&
        readFileSync(unrelated, 'utf8').includes(M.unrelated),
      mode: readable.mode,
      checks: {
        history: readable.history.includes(M.answer),
        memory: readable.memory.includes(M.memory),
        tasks: readable.tasks.includes(M.task),
        todos: readable.todos.includes(M.todo),
        attachments: readable.attachments.includes(seeded.attachmentId),
        preview: readable.preview.includes(M.attachment),
        extraKept: existsSync(extraFile),
        extraContent: existsSync(extraFile) ? readFileSync(extraFile, 'utf8').includes(M.extra) : false,
        changedKept: existsSync(changedFile),
        changedContent: existsSync(changedFile) ? readFileSync(changedFile, 'utf8').includes(M.changed) : false,
        unrelatedKept: existsSync(unrelated),
        unrelatedContent: existsSync(unrelated) ? readFileSync(unrelated, 'utf8').includes(M.unrelated) : false,
        changedSample: existsSync(changedFile) ? readFileSync(changedFile, 'utf8').slice(0, 300) : null,
      },
    }
    await screenshot(page3, '07-final-readable.png')

    result.screenshots = readdirSync(SHOTS_DIR).filter((name) => name.endsWith('.png')).sort()
    result.ok = Object.values(scenarios).every((s) => s.ok === true)
    result.initialMode = status0?.storageMode ?? null
  } catch (error) {
    result.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    result.ok = false
  } finally {
    await app?.close().catch(() => undefined)
    harness.cleanup()
  }
  // 仅输出 JSON 结果，便于外部留档。
  void statSync
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(result.ok ? 0 : 1)
}

void main()
