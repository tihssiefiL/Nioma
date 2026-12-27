/**
 * 第二十五轮：真实 Electron utilityProcess 后台备份/恢复任务 E2E。
 *
 * 通过真实 Electron 主进程、隔离 home、真实 utilityProcess worker 与
 * preload IPC（仅 isolated-test 测试入口）验证：
 * 导出/恢复进度与成功、后台取消（导出/恢复 staging/提交前/提交后）、
 * 目标冲突/密钥不可用/口令错误传播、utilityProcess 异常退出、renderer 重载、
 * 主进程退出清理、任务完成后的进程与句柄释放，以及真实跨安装后台恢复结果。
 *
 * 不使用真实用户数据/真实钥匙串；运行需要合法 Electron 环境：
 *   NIOMA_E2E_NO_SANDBOX=1 bun run scripts/e2e-round25-backup-task.ts
 */
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'

const ACCOUNT = 'nioma-encryption-experiment'
const PASSPHRASE = 'r25-electron-bg-passphrase'
const MARKERS = {
  project: `R25_BG_PROJECT_${randomBytes(3).toString('hex')}`,
  session: `R25_BG_SESSION_${randomBytes(3).toString('hex')}`,
  user: `R25_BG_USER_${randomBytes(3).toString('hex')}`,
  answer: `R25_BG_ANSWER_${randomBytes(3).toString('hex')}`,
  attachment: `R25_BG_ATTACH_${randomBytes(3).toString('hex')}`,
  task: `R25_BG_TASK_${randomBytes(3).toString('hex')}`,
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitPidGone(pid: number | undefined, timeoutMs = 3_000): Promise<boolean> {
  if (!pid) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await sleep(40)
  }
  return !pidAlive(pid)
}

function pidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

function configureExperiment(harness: Harness, keyHex: string): void {
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyHex
}

function providerFor(root: string, keyHex: string): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
}

function seedHome(
  harness: Harness,
  keyHex: string,
  options: { largeBytes?: number; sessionId?: string } = {},
) {
  const root = join(harness.home, 'encrypted-experiment')
  const provider = providerFor(root, keyHex)
  createInitialStorageState({
    rootDir: root,
    installationId: provider.instanceId,
    now: () => 1_700_000_000_000,
  })
  const bundle = createEncryptedExperimentStorage({
    rootDir: root,
    provider,
    now: () => 1_700_000_000_000,
  })
  const store = bundle.projectStoreFactory(harness.home)
  const project = store.createProject({ name: MARKERS.project, root: harness.project })
  const sessionId = options.sessionId ?? 'r25-bg-session'
  const session = store.createSession({
    projectId: project.id,
    id: sessionId,
    title: MARKERS.session,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const attachments = new AttachmentService(join(harness.home, 'sessions'), undefined, bundle.attachmentsPersistence)
  const small = attachments.createText(session.id, `# ${MARKERS.attachment}\nsmall attachment body`)
  let largeId = ''
  if (options.largeBytes && options.largeBytes > 0) {
    const meta = bundle.attachmentsPersistence.readMetadata(session.id)
    if (meta.kind !== 'ok') throw new Error('seed attachment meta unreadable')
    const raw = meta.value as { version: number; items: Array<Record<string, unknown>> }
    largeId = 'r25-bg-large'
    const size = options.largeBytes
    const chunk = Buffer.alloc(1024 * 1024, 0x41)
    const iter: Buffer[] = []
    let remaining = size
    while (remaining > 0) {
      const take = Math.min(remaining, chunk.length)
      iter.push(chunk.subarray(0, take))
      remaining -= take
    }
    // 用分块加密写入，避免 seed 本身占用大量内存。
    bundle.attachmentsPersistence.writeBlob(session.id, largeId, Buffer.alloc(0))
    // 直接替换为空 blob 后使用 ProtectedFileStorage 的分块写入更简单：重新创建大附件元数据。
    raw.items.push({
      id: largeId,
      name: 'r25-large.bin',
      mimeType: 'application/octet-stream',
      size,
      kind: 'file',
      source: 'upload',
      createdAt: 1,
    })
    bundle.attachmentsPersistence.writeMetadata(session.id, raw as never)
    // 通过写入一个新的分块 blob 文件：writeBlob 支持 Iterable<Buffer> 仅内部接口不暴露；
    // 这里用大块 Buffer 写入在 seed 阶段可接受（该进程不是备份被测进程）。
    bundle.attachmentsPersistence.writeBlob(session.id, largeId, Buffer.concat(iter))
  }
  bundle.sessionLog.appendTurnStart(session.id, 'turn-1', MARKERS.user, [], [])
  bundle.taskStoreFactory().plan(session.id, [MARKERS.task])
  bundle.sessionLog.appendTurnEnd(session.id, {
    id: 'turn-1',
    text: MARKERS.answer,
    status: 'done',
    changes: [],
  } as never)
  try {
    bundle.storage.close?.()
  } catch {
    /* ignore */
  }
  rmSync(join(harness.home, 'projects.json'), { force: true })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: project.id, sessionId: session.id } }),
  )
  return { root, project, session, smallId: small.id, largeId }
}

type Page = Awaited<ReturnType<Harness['launch']>>['page']
type Snapshot = {
  taskId: string
  kind: 'export' | 'restore'
  status: string
  phase: string
  progress: Record<string, unknown>
  error?: { code: string; message: string }
  result?: Record<string, unknown>
  cancelOutcome?: string
  cancelRequestedAfterCommit?: boolean
}

async function startTask(page: Page, input: Record<string, unknown>): Promise<Snapshot> {
  return (await page.evaluate(
    async (spec) => (window as any).nioma.backupTask.start(spec),
    input,
  )) as Snapshot
}

async function waitStatus(
  page: Page,
  taskId: string,
  predicate: (snapshot: Snapshot) => boolean,
  timeoutMs = 30_000,
): Promise<Snapshot> {
  const deadline = Date.now() + timeoutMs
  let last: Snapshot | null = null
  while (Date.now() < deadline) {
    last = (await page.evaluate(
      async (id) => (window as any).nioma.backupTask.status(id),
      taskId,
    )) as Snapshot | null
    if (last && predicate(last)) return last
    await sleep(30)
  }
  throw new Error(`等待任务状态超时（${taskId}）：${JSON.stringify(last)}`)
}

async function waitTerminal(page: Page, taskId: string, timeoutMs = 30_000): Promise<Snapshot> {
  return waitStatus(
    page,
    taskId,
    (s) => s.status === 'succeeded' || s.status === 'failed' || s.status === 'canceled',
    timeoutMs,
  )
}

function partialFilesFor(archiveFile: string): string[] {
  const dir = join(archiveFile, '..')
  const base = archiveFile.split('/').pop() ?? ''
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => name.startsWith(`${base}.partial-`))
}

const result: Record<string, unknown> = { ok: false, scenarios: {}, markers: MARKERS }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>

async function main(): Promise<void> {
  const keyA = randomBytes(32).toString('hex')
  const keyB = randomBytes(32).toString('hex')
  const harnessA: Harness = prepareHarness({
    prefix: 'e2e-r25-bg-a',
    noCredentials: true,
    ready: { selector: '.composer-send' },
  })
  configureExperiment(harnessA, keyA)
  const seededA = seedHome(harnessA, keyA, { largeBytes: 8 * 1024 * 1024 })
  const harnessB: Harness = prepareHarness({
    prefix: 'e2e-r25-bg-b',
    noCredentials: true,
    ready: { selector: '.composer-send' },
  })
  configureExperiment(harnessB, keyB)

  let appA: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let appB: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  const archiveInA = join(harnessA.home, 'r25-bg.niomabak')
  const archiveInB = join(harnessB.home, 'r25-bg.niomabak')
  try {
    // =============================================================== A 安装
    const launchA = await harnessA.launch()
    appA = launchA.app
    const pageA = launchA.page
    await pageA.evaluate(() => {
      const win = window as any
      win.__btEvents = []
      win.__btOff = win.nioma.backupTask.onEvent((snapshot: unknown) => win.__btEvents.push(snapshot))
    })

    // 1) 真实导出任务 + 进度 + 主进程响应性
    let pinging = true
    const pingLatencies: number[] = []
    const pinger = (async () => {
      while (pinging) {
        const t = Date.now()
        try {
          await pageA.evaluate(() => (window as any).nioma.ping())
          pingLatencies.push(Date.now() - t)
        } catch {
          break
        }
        await sleep(15)
      }
    })()
    const exportStarted = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: archiveInA,
      passphrase: PASSPHRASE,
    })
    const exportDone = await waitTerminal(pageA, exportStarted.taskId, 60_000)
    pinging = false
    await pinger
    const exportEvents = (await pageA.evaluate(() => (window as any).__btEvents as Snapshot[])).filter(
      (e) => e.taskId === exportStarted.taskId,
    )
    const exportInfo = (await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.testInfo(id),
      exportStarted.taskId,
    )) as { workerPid?: number; workDirExists: boolean; activeCount: number } | null
    const workerGone = await waitPidGone(exportInfo?.workerPid ?? undefined)
    const sorted = [...pingLatencies].sort((a, b) => a - b)
    const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? 0
    scenarios.exportSuccess = {
      ok:
        exportDone.status === 'succeeded' &&
        exportDone.phase === 'completed' &&
        typeof exportDone.result?.bytes === 'number' &&
        (exportDone.result?.bytes as number) > 0 &&
        exportEvents.length > 0 &&
        existsSync(archiveInA) &&
        exportInfo?.workDirExists === false &&
        exportInfo?.activeCount === 0 &&
        workerGone,
      status: exportDone.status,
      result: exportDone.result,
      eventCount: exportEvents.length,
      phases: [...new Set(exportEvents.map((e) => e.phase))],
      pingSamples: pingLatencies.length,
      pingP99Ms: p99,
      pingMaxMs: sorted[sorted.length - 1] ?? 0,
      workerPid: exportInfo?.workerPid ?? null,
      workerReleased: workerGone,
      workDirCleaned: exportInfo?.workDirExists === false,
      archiveExists: existsSync(archiveInA),
    }

    // 2) 导出期间取消
    const cancelArchive = join(harnessA.home, 'cancel-export.niomabak')
    const exportCancel = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: cancelArchive,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'collecting',
      testPauseMs: 2500,
    })
    await waitStatus(pageA, exportCancel.taskId, (s) => s.phase === 'collecting', 15_000)
    const exportCancelOutcome = await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.cancel(id),
      exportCancel.taskId,
    )
    const exportCancelDone = await waitTerminal(pageA, exportCancel.taskId, 20_000)
    scenarios.exportCancel = {
      ok:
        exportCancelOutcome === 'canceled-during-export' &&
        exportCancelDone.status === 'canceled' &&
        exportCancelDone.cancelOutcome === 'canceled-during-export' &&
        !existsSync(cancelArchive) &&
        partialFilesFor(cancelArchive).length === 0,
      cancelOutcome: exportCancelOutcome,
      status: exportCancelDone.status,
      archiveExists: existsSync(cancelArchive),
      partials: partialFilesFor(cancelArchive),
    }

    // 3) utilityProcess 异常退出 + 清理（无残留 partial / 工作目录）
    const killArchive = join(harnessA.home, 'kill-export.niomabak')
    const killTask = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: killArchive,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'collecting',
      testPauseMs: 10_000,
    })
    await waitStatus(pageA, killTask.taskId, (s) => s.phase === 'collecting', 15_000)
    const killInfoBefore = (await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.testInfo(id),
      killTask.taskId,
    )) as { workerPid?: number; workDir?: string; workDirExists: boolean }
    const killed = await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.testKill(id),
      killTask.taskId,
    )
    const killDone = await waitTerminal(pageA, killTask.taskId, 15_000)
    await sleep(100)
    const killInfoAfter = (await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.testInfo(id),
      killTask.taskId,
    )) as { workerPid?: number; workDir?: string; workDirExists: boolean }
    scenarios.workerCrash = {
      ok:
        killed === true &&
        killDone.status === 'failed' &&
        killDone.error?.code === 'BACKUP_TASK_WORKER_EXITED' &&
        !pidAlive(killInfoBefore.workerPid) &&
        killInfoAfter.workDirExists === false &&
        !existsSync(killInfoBefore.workDir ?? '') &&
        partialFilesFor(killArchive).length === 0 &&
        !existsSync(killArchive),
      status: killDone.status,
      error: killDone.error,
      workerPid: killInfoBefore.workerPid ?? null,
      workerAliveAfter: pidAlive(killInfoBefore.workerPid),
      workDirCleaned: killInfoAfter.workDirExists === false,
      partials: partialFilesFor(killArchive),
    }

    // 4) 密钥不可用错误传播（测试根密钥与源安装不匹配）
    const keyFailTask = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: join(harnessA.home, 'keyfail.niomabak'),
      passphrase: PASSPHRASE,
      testRootKeyHex: 'ff'.repeat(32),
    })
    const keyFailDone = await waitTerminal(pageA, keyFailTask.taskId, 20_000)
    scenarios.keyUnavailable = {
      ok:
        keyFailDone.status === 'failed' &&
        keyFailDone.error?.code === 'KEY_UNAVAILABLE' &&
        !JSON.stringify(keyFailDone).includes(PASSPHRASE),
      status: keyFailDone.status,
      error: keyFailDone.error,
      redacted: !JSON.stringify(keyFailDone).includes(PASSPHRASE),
    }

    // 5) renderer 重载后任务继续并可查询
    const reloadArchive = join(harnessA.home, 'reload.niomabak')
    const reloadTask = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: reloadArchive,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'collecting',
      testPauseMs: 1500,
    })
    await waitStatus(pageA, reloadTask.taskId, (s) => s.phase === 'collecting', 15_000)
    await pageA.reload({ waitUntil: 'domcontentloaded' })
    await pageA.locator('.composer-send').first().waitFor({ timeout: 20_000 }).catch(() => undefined)
    const reloadDone = await waitTerminal(pageA, reloadTask.taskId, 30_000)
    const reloadList = (await pageA.evaluate(() => (window as any).nioma.backupTask.list())) as Snapshot[]
    scenarios.rendererReload = {
      ok:
        reloadDone.status === 'succeeded' &&
        existsSync(reloadArchive) &&
        reloadList.some((item) => item.taskId === reloadTask.taskId && item.status === 'succeeded'),
      status: reloadDone.status,
      listCount: reloadList.length,
      archiveExists: existsSync(reloadArchive),
    }

    // 6) 应用退出清理：运行中的 utilityProcess 被杀掉、工作目录清理
    const exitArchive = join(harnessA.home, 'exit-cleanup.niomabak')
    const exitTask = await startTask(pageA, {
      kind: 'export',
      rootDir: seededA.root,
      archiveFile: exitArchive,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'collecting',
      testPauseMs: 15_000,
    })
    await waitStatus(pageA, exitTask.taskId, (s) => s.phase === 'collecting', 15_000)
    const exitInfo = (await pageA.evaluate(
      async (id) => (window as any).nioma.backupTask.testInfo(id),
      exitTask.taskId,
    )) as { workerPid?: number; workDir?: string }
    await appA.close().catch(() => undefined)
    appA = null
    await sleep(500)
    scenarios.appExitCleanup = {
      ok:
        !pidAlive(exitInfo.workerPid) &&
        !existsSync(exitInfo.workDir ?? '') &&
        partialFilesFor(exitArchive).length === 0 &&
        !existsSync(exitArchive),
      workerPid: exitInfo.workerPid ?? null,
      workerAliveAfter: pidAlive(exitInfo.workerPid),
      workDirCleaned: !existsSync(exitInfo.workDir ?? ''),
      partials: partialFilesFor(exitArchive),
    }

    // =============================================================== B 安装：后台恢复
    copyFileSync(archiveInA, archiveInB)
    seedHome(harnessB, keyB, { sessionId: 'r25-bootstrap-session' })
    const launchB = await harnessB.launch()
    appB = launchB.app
    let pageB = launchB.page
    await pageB.evaluate(() => {
      const win = window as any
      win.__btEvents = []
      win.__btOff = win.nioma.backupTask.onEvent((snapshot: unknown) => win.__btEvents.push(snapshot))
    })
    const restoredRoot = join(harnessB.home, 'encrypted-restored')
    const restoreStarted = await startTask(pageB, {
      kind: 'restore',
      rootDir: restoredRoot,
      archiveFile: archiveInB,
      passphrase: PASSPHRASE,
    })
    const restoreDone = await waitTerminal(pageB, restoreStarted.taskId, 60_000)
    const restoreEvents = (await pageB.evaluate(() => (window as any).__btEvents as Snapshot[])).filter(
      (e) => e.taskId === restoreStarted.taskId,
    )
    scenarios.restoreSuccess = {
      ok:
        restoreDone.status === 'succeeded' &&
        (restoreDone.result?.restoredFiles as number) > 0 &&
        restoreDone.result?.sessions === 1 &&
        restoreEvents.some((e) => e.phase === 'staging') &&
        existsSync(join(restoredRoot, 'meta', 'projects.json.enc')),
      status: restoreDone.status,
      result: restoreDone.result,
      eventCount: restoreEvents.length,
      phases: [...new Set(restoreEvents.map((e) => e.phase))],
      restoredMetaExists: existsSync(join(restoredRoot, 'meta', 'projects.json.enc')),
    }

    // 恢复中取消（staging）
    const targetCancelStaging = join(harnessB.home, 'target-cancel-staging')
    const restoreCancelStaging = await startTask(pageB, {
      kind: 'restore',
      rootDir: targetCancelStaging,
      archiveFile: archiveInB,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'staging',
      testPauseMs: 2500,
    })
    await waitStatus(pageB, restoreCancelStaging.taskId, (s) => s.phase === 'staging', 15_000)
    const cancelStagingOutcome = await pageB.evaluate(
      async (id) => (window as any).nioma.backupTask.cancel(id),
      restoreCancelStaging.taskId,
    )
    const cancelStagingDone = await waitTerminal(pageB, restoreCancelStaging.taskId, 20_000)
    scenarios.restoreCancelStaging = {
      ok:
        cancelStagingOutcome === 'canceled-during-staging' &&
        cancelStagingDone.status === 'canceled' &&
        cancelStagingDone.cancelOutcome === 'canceled-during-staging' &&
        !existsSync(targetCancelStaging) &&
        !existsSync(`${targetCancelStaging}.nioma-restore-lock`),
      cancelOutcome: cancelStagingOutcome,
      status: cancelStagingDone.status,
      targetExists: existsSync(targetCancelStaging),
    }

    // 原子提交前取消
    const targetCancelBeforeCommit = join(harnessB.home, 'target-cancel-before-commit')
    const restoreCancelBefore = await startTask(pageB, {
      kind: 'restore',
      rootDir: targetCancelBeforeCommit,
      archiveFile: archiveInB,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'before-commit',
      testPauseMs: 2500,
    })
    await waitStatus(pageB, restoreCancelBefore.taskId, (s) => s.phase === 'before-commit', 20_000)
    const cancelBeforeOutcome = await pageB.evaluate(
      async (id) => (window as any).nioma.backupTask.cancel(id),
      restoreCancelBefore.taskId,
    )
    const cancelBeforeDone = await waitTerminal(pageB, restoreCancelBefore.taskId, 20_000)
    scenarios.restoreCancelBeforeCommit = {
      ok:
        cancelBeforeOutcome === 'canceled-before-commit' &&
        cancelBeforeDone.status === 'canceled' &&
        cancelBeforeDone.cancelOutcome === 'canceled-before-commit' &&
        !existsSync(targetCancelBeforeCommit),
      cancelOutcome: cancelBeforeOutcome,
      status: cancelBeforeDone.status,
      targetExists: existsSync(targetCancelBeforeCommit),
    }

    // 原子提交后取消：不能中止已发布数据，最终成功
    const targetCancelAfterCommit = join(harnessB.home, 'target-cancel-after-commit')
    const restoreCancelAfter = await startTask(pageB, {
      kind: 'restore',
      rootDir: targetCancelAfterCommit,
      archiveFile: archiveInB,
      passphrase: PASSPHRASE,
      testPauseAtPhase: 'final-verifying',
      testPauseMs: 2500,
    })
    await waitStatus(pageB, restoreCancelAfter.taskId, (s) => s.phase === 'final-verifying', 30_000)
    const cancelAfterOutcome = await pageB.evaluate(
      async (id) => (window as any).nioma.backupTask.cancel(id),
      restoreCancelAfter.taskId,
    )
    const cancelAfterDone = await waitTerminal(pageB, restoreCancelAfter.taskId, 30_000)
    scenarios.restoreCancelAfterCommit = {
      ok:
        cancelAfterOutcome === 'post-commit-cannot-cancel' &&
        cancelAfterDone.status === 'succeeded' &&
        cancelAfterDone.cancelRequestedAfterCommit === true &&
        existsSync(join(targetCancelAfterCommit, 'meta', 'projects.json.enc')) &&
        existsSync(join(targetCancelAfterCommit, 'state', 'last-restore.json')),
      cancelOutcome: cancelAfterOutcome,
      status: cancelAfterDone.status,
      cancelRequestedAfterCommit: cancelAfterDone.cancelRequestedAfterCommit === true,
      restoredExists: existsSync(join(targetCancelAfterCommit, 'meta', 'projects.json.enc')),
    }

    // 目标目录冲突
    const conflictTarget = join(harnessB.home, 'target-conflict')
    mkdirSync(conflictTarget, { recursive: true })
    writeFileSync(join(conflictTarget, 'user-file.txt'), 'do not overwrite\n')
    const conflictTask = await startTask(pageB, {
      kind: 'restore',
      rootDir: conflictTarget,
      archiveFile: archiveInB,
      passphrase: PASSPHRASE,
    })
    const conflictDone = await waitTerminal(pageB, conflictTask.taskId, 20_000)
    scenarios.restoreConflict = {
      ok:
        conflictDone.status === 'failed' &&
        conflictDone.error?.code === 'RESTORE_CONFLICT' &&
        existsSync(join(conflictTarget, 'user-file.txt')),
      status: conflictDone.status,
      error: conflictDone.error,
      userFilePreserved: existsSync(join(conflictTarget, 'user-file.txt')),
    }

    // 恢复口令错误
    const badPassTask = await startTask(pageB, {
      kind: 'restore',
      rootDir: join(harnessB.home, 'target-bad-pass'),
      archiveFile: archiveInB,
      passphrase: 'wrong-passphrase-12345',
    })
    const badPassDone = await waitTerminal(pageB, badPassTask.taskId, 20_000)
    scenarios.restoreBadPassphrase = {
      ok:
        badPassDone.status === 'failed' &&
        badPassDone.error?.code === 'CREDENTIAL_INVALID' &&
        !existsSync(join(harnessB.home, 'target-bad-pass')),
      status: badPassDone.status,
      error: badPassDone.error,
    }

    // 把后台恢复结果切换为安装 B 当前存储并真实重启验证
    await appB.close().catch(() => undefined)
    appB = null
    rmSync(join(harnessB.home, 'encrypted-experiment'), { recursive: true, force: true })
    renameSync(restoredRoot, join(harnessB.home, 'encrypted-experiment'))
    const relaunchB = await harnessB.launch()
    appB = relaunchB.app
    pageB = relaunchB.page
    const restoredCheck = await pageB.evaluate(
      async (input: { sessionId: string; attachmentId: string }) => {
        const win = window as any
        const projects = await win.nioma.projects.list()
        const history = JSON.stringify(await win.nioma.session.history(input.sessionId))
        const attachments = await win.nioma.attachments.list(input.sessionId)
        const preview = await win.nioma.attachments.preview(input.sessionId, input.attachmentId)
        const tasks = JSON.stringify(await win.nioma.session.tasks.list(input.sessionId))
        let treeError = ''
        try {
          await win.nioma.files.tree(projects[0].id)
        } catch (error) {
          treeError = String((error as Error).message ?? error)
        }
        let sendError = ''
        try {
          await win.nioma.agent.send('should-be-blocked', input.sessionId, [], [])
        } catch (error) {
          sendError = String((error as Error).message ?? error)
        }
        return {
          projects,
          history,
          attachmentCount: attachments.length,
          previewText: preview?.text ?? '',
          tasks,
          treeError,
          sendError,
        }
      },
      { sessionId: seededA.session.id, attachmentId: seededA.smallId },
    )
    const restoredProject = (restoredCheck.projects as Array<Record<string, any>>).find(
      (p) => p.name === MARKERS.project,
    )
    scenarios.restoredBusinessAfterBackgroundRestore = {
      ok:
        restoredProject?.workspaceBinding?.status === 'requires-rebind' &&
        restoredCheck.history.includes(MARKERS.answer) &&
        restoredCheck.previewText.includes(MARKERS.attachment) &&
        restoredCheck.tasks.includes(MARKERS.task) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(restoredCheck.treeError) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(restoredCheck.sendError),
      projectBindingStatus: restoredProject?.workspaceBinding?.status,
      historyHasAnswer: restoredCheck.history.includes(MARKERS.answer),
      attachmentPreviewOk: restoredCheck.previewText.includes(MARKERS.attachment),
      taskOk: restoredCheck.tasks.includes(MARKERS.task),
      treeError: restoredCheck.treeError,
      sendError: restoredCheck.sendError,
    }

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

await main()
