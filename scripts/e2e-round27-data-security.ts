/**
 * 第二十七轮：真实 Electron 数据安全 UI 验收（迁移 → 清理预检 → 安全清理 → 重启可读；
 * 取消迁移 → 回滚预检 → 归属冲突保留）。只使用隔离临时 home、MockKeyring 与合成数据。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { ProjectTodoStore } from '../apps/desktop/src/main/services/project-todo-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import { AnalysisStore } from '../apps/desktop/src/main/services/analysis-store'

const PASSPHRASE = 'r27-e2e-migration-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const SHOTS_DIR =
  process.env.R27_SHOTS_DIR ??
  join(process.cwd(), '..', 'Nioma-doc', 'research', 'data-security', 'round27', 'screenshots')
mkdirSync(SHOTS_DIR, { recursive: true })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const M = {
  project: `R27_PROJECT_${TOKEN}`,
  session: `R27_SESSION_${TOKEN}`,
  user: `R27_TURN_${TOKEN}`,
  answer: `R27_ANSWER_${TOKEN}`,
  memory: `R27_MEMORY_${TOKEN}`,
  todo: `R27_TODO_${TOKEN}`,
  task: `R27_TASK_${TOKEN}`,
  attachment: `R27_ATTACH_${TOKEN}`,
  extra: `R27_EXTRA_${TOKEN}`,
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

function scanFiles(root: string, markers: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        try {
          const buffer = readFileSync(full)
          if (markers.some((m) => buffer.includes(Buffer.from(m)))) hits.push(relative(root, full))
        } catch {
          /* ignore */
        }
      }
    }
  }
  walk(root)
  return hits.sort()
}

function seedOldLayout(home: string, projectDir: string): { sessionId: string; attachmentId: string } {
  writeFileSync(join(projectDir, 'readme.txt'), `project ${TOKEN}\n`)
  const store = new ProjectSessionStore(join(home, 'projects.json'))
  const project = store.listProjects()[0] ?? store.createProject({ name: M.project, root: projectDir })
  store.renameProject(project.id, M.project)
  const session = store.createSession({
    projectId: project.id,
    id: 'r27-main-session',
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
  const attachment = new AttachmentService(sessionsDir).createText(session.id, `# ${M.attachment}\nbody\n`)
  writeFileSync(join(home, 'ui.json'), JSON.stringify({ theme: 'dark', marker: TOKEN }))
  const skillDir = join(home, 'skills', 'r27-e2e-skill')
  mkdirSync(skillDir, { recursive: true })
  writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: r27-e2e-skill\ndescription: ${TOKEN}\n---\n\n# ${TOKEN}\n`)
  writeFileSync(join(home, 'skill-usage.jsonl'), `${JSON.stringify({ skill: 'r27-e2e-skill', at: 1 })}\n`)
  // 追加若干会话以便迁移有可观察的复制阶段。
  for (let i = 0; i < 40; i += 1) {
    const extra = store.createSession({
      projectId: project.id,
      id: `r27-extra-${i}`,
      title: `R27_EXTRA_${TOKEN}_${i}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    log.appendTurnStart(extra.id, `t-${i}`, `${M.user} ${i}`)
    log.appendTurnEnd(extra.id, { id: `t-${i}`, text: `${M.answer} ${i}`, status: 'done', changes: [] } as never)
  }
  return { sessionId: session.id, attachmentId: attachment.id }
}

const result: Record<string, any> = { ok: false, scenarios: {}, markers: M, screenshots: [] }
const scenarios = result.scenarios as Record<string, Record<string, any>>

async function main(): Promise<void> {
  const keyMain = randomBytes(32).toString('hex')
  const keyRollback = randomBytes(32).toString('hex')
  const harnessA = prepareHarness({ prefix: 'e2e-r27-main', noCredentials: true, ready: { selector: '.app' } })
  const harnessB = prepareHarness({ prefix: 'e2e-r27-rollback', noCredentials: true, ready: { selector: '.app' } })
  let appA: App | null = null
  let appB: App | null = null
  try {
    // ================= 安装 A：迁移 → 预检 → 安全清理 → 重启可读 =================
    configureExperiment(harnessA, keyMain)
    const seeded = seedOldLayout(harnessA.home, harnessA.project)
    const launchA = await harnessA.launch()
    appA = launchA.app
    const pageA = launchA.page
    await pageA.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(pageA)

    const status0 = await pageA.evaluate(() => (window as any).nioma.dataSecurity.status())
    await pageA.getByRole('button', { name: '迁移前检查' }).click()
    await pageA.locator('[data-testid="ds-migration-preflight"]').waitFor({ timeout: 20_000 })
    await screenshot(pageA, '01-migration-preflight.png')
    const backupFile = join(harnessA.home, '..', `r27-recovery-${TOKEN}.niomabak`)
    await stubSaveDialog(appA, backupFile)
    await pageA.getByRole('button', { name: '选择恢复材料保存位置' }).click()
    await pageA.waitForFunction(
      (expected) => (document.querySelector('#ds-migration-backup') as HTMLInputElement | null)?.value === expected,
      backupFile,
      { timeout: 10_000 },
    )
    await pageA.getByLabel('迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
    await pageA.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
    const ack = pageA.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
    if (!(await ack.locator('input').isChecked().catch(() => false))) await ack.click()
    await pageA.getByRole('button', { name: '开始迁移' }).click()
    const migrated = await waitMigrationState(pageA, ['completed', 'failed'], 90_000)
    await pageA.locator('[data-testid="ds-migration-result"]').waitFor({ timeout: 20_000 })
    await screenshot(pageA, '02-migration-completed.png')
    scenarios.S1_migration = {
      ok:
        status0.storageMode === 'plaintext' &&
        migrated.state === 'completed' &&
        migrated.verificationOk === true &&
        existsSync(backupFile),
      initialMode: status0.storageMode,
      finalState: migrated.state,
      verificationOk: migrated.verificationOk ?? null,
    }

    // 步骤 7/8：迁移完成后在旧数据目录新增未参与迁移的文件，并修改一个已迁移旧文件。
    const extraFile = join(harnessA.home, 'sessions', 'after-migration.txt')
    const extraDir = join(harnessA.home, 'sessions', seeded.sessionId, 'new-module')
    writeFileSync(extraFile, M.extra)
    mkdirSync(extraDir, { recursive: true })
    writeFileSync(join(extraDir, 'added.bin'), `${M.extra}-dir`)
    const changedFile = join(harnessA.home, 'ui.json')
    writeFileSync(changedFile, JSON.stringify({ theme: 'light', changedAfterMigration: M.extra }))

    // 步骤 9–11：通过界面请求清理 → 预检弹窗 → 确认。
    await pageA.getByRole('button', { name: '清理旧明文数据' }).click()
    const preflightDialog = pageA.locator('[data-testid="ds-cleanup-preflight"]')
    await preflightDialog.waitFor({ timeout: 20_000 })
    const preflightText = (await preflightDialog.textContent()) ?? ''
    await screenshot(pageA, '03-cleanup-preflight.png')
    scenarios.S2_cleanupPreflight = {
      ok:
        preflightText.includes('可安全清理文件') &&
        preflightText.includes('需要保留的文件') &&
        /未识别 [1-9]/.test(preflightText) &&
        /变化 [1-9]/.test(preflightText) &&
        preflightText.includes('恢复材料'),
      preflightText: preflightText.slice(0, 800),
    }
    await pageA.getByRole('button', { name: '确认清理可安全清理的文件' }).click()
    const cleanupResult = pageA.locator('[data-testid="ds-cleanup-result"]')
    await cleanupResult.waitFor({ timeout: 30_000 })
    const cleanupStatus = await cleanupResult.getAttribute('data-cleanup-status')
    const cleanupText = (await cleanupResult.textContent()) ?? ''
    await screenshot(pageA, '04-cleanup-result.png')
    scenarios.S3_cleanupResult = {
      ok:
        cleanupStatus === 'partial' &&
        existsSync(extraFile) &&
        existsSync(join(extraDir, 'added.bin')) &&
        existsSync(changedFile) &&
        readFileSync(changedFile, 'utf8').includes(M.extra) &&
        !existsSync(join(harnessA.home, 'projects.json')),
      cleanupStatus,
      cleanupText: cleanupText.slice(0, 800),
      retainedExtra: existsSync(extraFile),
      retainedChanged: existsSync(changedFile),
      projectsJsonRemoved: !existsSync(join(harnessA.home, 'projects.json')),
    }

    // 恢复材料损坏（改名）→ 清理被阻断（不删除任何旧明文）。
    await appA.close().catch(() => undefined)
    appA = null
    const launchA2 = await harnessA.launch()
    appA = launchA2.app
    const pageA2 = launchA2.page
    await pageA2.locator('.app').waitFor({ timeout: 30_000 })
    const readable = await pageA2.evaluate(async (input: { sessionId: string; attachmentId: string }) => {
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
    scenarios.S4_afterRestart = {
      ok:
        readable.mode === 'encrypted' &&
        readable.history.includes(M.answer) &&
        readable.memory.includes(M.memory) &&
        readable.tasks.includes(M.task) &&
        readable.todos.includes(M.todo) &&
        readable.attachments.includes(seeded.attachmentId) &&
        readable.preview.includes(M.attachment),
      mode: readable.mode,
      checks: {
        history: readable.history.includes(M.answer),
        memory: readable.memory.includes(M.memory),
        tasks: readable.tasks.includes(M.task),
        todos: readable.todos.includes(M.todo),
        attachments: readable.attachments.includes(seeded.attachmentId),
        preview: readable.preview.includes(M.attachment),
      },
    }

    // 损坏恢复材料后请求清理：预检阻断，不删除任何旧明文。
    const renamedBackup = `${backupFile}.moved`
    renameSync(backupFile, renamedBackup)
    await openDataSecurity(pageA2)
    await pageA2.getByRole('button', { name: '清理旧明文数据' }).click()
    await pageA2.getByText('清理已被阻断').waitFor({ timeout: 20_000 })
    await screenshot(pageA2, '05-cleanup-blocked.png')
    await pageA2
      .waitForFunction(() => document.body.textContent?.includes('恢复材料文件缺失') === true, undefined, {
        timeout: 15_000,
      })
      .catch(() => undefined)
    const blockedReason = await pageA2.evaluate(() => document.body.textContent ?? '')
    scenarios.S5_recoveryMaterialMissing = {
      // 恢复材料被移走 → 清理预检阻断（不弹出确认、不删除保留的变化/未识别文件）。
      ok:
        blockedReason.includes('迁移前恢复材料文件缺失') &&
        existsSync(changedFile) &&
        existsSync(extraFile) &&
        existsSync(join(extraDir, 'added.bin')),
      blockedReason: blockedReason.includes('迁移前恢复材料文件缺失'),
      retainedFilesIntact:
        existsSync(changedFile) && existsSync(extraFile) && existsSync(join(extraDir, 'added.bin')),
    }
    await appA.close().catch(() => undefined)
    appA = null

    // ================= 安装 B：取消迁移 → 回滚预检 → 归属冲突保留 =================
    configureExperiment(harnessB, keyRollback)
    seedOldLayout(harnessB.home, harnessB.project)
    const launchB = await harnessB.launch()
    appB = launchB.app
    const pageB = launchB.page
    await pageB.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(pageB)
    const backupB = join(harnessB.home, '..', `r27-recovery-b-${TOKEN}.niomabak`)
    await stubSaveDialog(appB, backupB)
    await pageB.getByRole('button', { name: '迁移前检查' }).click()
    await pageB.locator('[data-testid="ds-migration-preflight"]').waitFor({ timeout: 20_000 })
    await pageB.getByRole('button', { name: '选择恢复材料保存位置' }).click()
    await pageB.waitForFunction(
      (expected) => (document.querySelector('#ds-migration-backup') as HTMLInputElement | null)?.value === expected,
      backupB,
      { timeout: 10_000 },
    )
    await pageB.getByLabel('迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
    await pageB.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(PASSPHRASE)
    const ackB = pageB.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
    if (!(await ackB.locator('input').isChecked().catch(() => false))) await ackB.click()
    await pageB.getByRole('button', { name: '开始迁移' }).click()
    await pageB.waitForFunction(
      () => (document.querySelector('[data-testid="ds-migration-task"]')?.textContent ?? '').includes('正在写入加密存储'),
      undefined,
      { timeout: 20_000 },
    )
    const cancelButton = pageB.getByRole('button', { name: '取消迁移' })
    let cancelAttempted = false
    if (await cancelButton.isVisible().catch(() => false)) {
      cancelAttempted = true
      await cancelButton.click()
    }
    const interrupted = await waitMigrationState(pageB, ['interrupted', 'completed'], 60_000)
    scenarios.S6_cancel = { ok: interrupted.state === 'interrupted', cancelAttempted, state: interrupted.state }
    if (interrupted.state === 'interrupted') {
      // 回滚前新增无关文件 → 预检显示归属冲突。
      const unrelated = join(harnessB.home, 'encrypted-experiment', 'unrelated.txt')
      writeFileSync(unrelated, M.extra)
      await pageB.getByRole('button', { name: '回滚未完成迁移' }).click()
      const preview = pageB.locator('[data-testid="ds-rollback-preview"]')
      await preview.waitFor({ timeout: 20_000 })
      const previewText = (await preview.textContent()) ?? ''
      await screenshot(pageB, '06-rollback-preview.png')
      await pageB.getByRole('button', { name: '确认安全回滚' }).click()
      const rollbackResult = pageB.locator('[data-testid="ds-rollback-result"]')
      await rollbackResult.waitFor({ timeout: 30_000 })
      const rollbackText = (await rollbackResult.textContent()) ?? ''
      await screenshot(pageB, '07-rollback-partial.png')
      const stateAfter = await pageB.evaluate(() => (window as any).nioma.dataSecurity.migrationStatus())
      scenarios.S7_rollbackPartial = {
        ok:
          previewText.includes('归属冲突（变化/未识别/符号链接等）：1 项') &&
          existsSync(unrelated) &&
          stateAfter?.state === 'rollback-partial' &&
          rollbackText.includes('回滚部分完成') &&
          existsSync(join(harnessB.home, 'projects.json')),
        previewText: previewText.slice(0, 600),
        rollbackText: rollbackText.slice(0, 600),
        stateAfter: stateAfter?.state ?? null,
        unrelatedKept: existsSync(unrelated),
      }
    } else {
      scenarios.S7_rollbackPartial = { ok: false, reason: '迁移未进入可取消状态（环境过快）' }
    }
    await appB.close().catch(() => undefined)
    appB = null

    result.screenshots = readdirSync(SHOTS_DIR).filter((name) => name.endsWith('.png')).sort()
    result.ok = Object.values(scenarios).every((s) => s.ok === true)
  } catch (error) {
    result.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    result.ok = false
  } finally {
    await appA?.close().catch(() => undefined)
    await appB?.close().catch(() => undefined)
    harnessA.cleanup()
    harnessB.cleanup()
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(result.ok ? 0 : 1)
}

void main()
