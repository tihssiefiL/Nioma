/**
 * 第二十三轮真实 Electron 跨安装恢复 E2E（P56–P61）。
 *
 * - 安装 A：全新隔离 home + 独立测试根密钥 A + 真实 Electron / Pi SDK / utilityProcess，
 *   通过真实主进程 IPC 创建附件、待办、任务、长期记忆、分析状态，并完成一轮对话；
 * - 导出：通过口令加密归档导出逻辑数据（不打包 keys/state/临时数据）；
 * - 安装 B：全新隔离 home + 全新测试根密钥 B + 全新安装身份，先用恢复 API 恢复，
 *   再真实启动 Electron，打开历史会话、继续对话（校验模型请求携带历史上下文）、
 *   读取附件/任务/待办/分析/记忆、校验搜索索引重建；
 * - 恢复后删除安装 A 的 home，验证 B 不依赖 A 存储；B 新增会话并重启后仍可读；
 * - 负向场景（错误口令/损坏归档/缺失附件/缺失必需事件/不支持版本/目标冲突/中断重试）
 *   在脚本侧通过同一恢复 API 验证，并明确区分于完整 UI E2E。
 */
import { randomBytes } from 'node:crypto'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from '../apps/desktop/src/main/storage/experiment-recovery'
import { readEncryptedArchive, createEncryptedArchive, BackupError } from '../apps/desktop/src/main/storage/prototype/backup'

const nonce = randomBytes(4).toString('hex')
const MARKERS = {
  user1: `R23_E2E_USER1_${nonce}`,
  answer1: `R23_E2E_ANSWER1_${nonce}`,
  attachment: `R23_E2E_ATTACH_${nonce}`,
  todo: `R23_E2E_TODO_${nonce}`,
  task: `R23_E2E_TASK_${nonce}`,
  memory: `R23_E2E_MEMORY_${nonce}`,
  analysis: `R23_E2E_ANALYSIS_${nonce}`,
  continueUser: `R23_E2E_CONTINUE_${nonce}`,
  continueAnswer: `R23_E2E_CONTINUE_ANSWER_${nonce}`,
  newSession: `R23_E2E_NEW_SESSION_${nonce}`,
}
const ALL_MARKERS = Object.values(MARKERS)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface MockServer {
  url: string
  requests: string[]
  close(): void
}

async function startMock(): Promise<MockServer> {
  const requests: string[] = []
  let calls = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'placeholder-model' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      requests.push(raw)
      let answer = MARKERS.answer1
      if (raw.includes(MARKERS.continueUser)) answer = MARKERS.continueAnswer
      const call = ++calls
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-r23-${call}`,
            model: 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } } : {}),
          })}\n\n`,
        )
      }
      chunk({ role: 'assistant', content: answer })
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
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
        let text = ''
        try {
          text = readFileSync(full).toString('utf8')
        } catch {
          continue
        }
        if (markers.some((m) => text.includes(m) || name.includes(m))) hits.push(relative(root, full))
      }
    }
  }
  walk(root)
  return hits.sort()
}

function providerFor(root: string, keyHex: string): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function rewriteArchive(
  source: string,
  passphrase: string,
  mutate: (files: Record<string, Buffer>, manifest: any, format: any) => void,
  keepManifestFiles = false,
): string {
  const { files } = readEncryptedArchive(source, passphrase)
  const manifest = JSON.parse(files['manifest.json']!.toString('utf8'))
  const format = JSON.parse(files['format.json']!.toString('utf8'))
  mutate(files, manifest, format)
  if (!keepManifestFiles) {
    const required = Object.keys(files)
      .filter((p) => p !== 'manifest.json' && p !== 'format.json')
      .sort()
      .map((p) => ({ path: p, bytes: files[p]!.length, sha256: sha256(files[p]!) }))
    manifest.requiredFiles = required
    manifest.fileCount = required.length
    manifest.totalBytes = required.reduce((s: number, e: { bytes: number }) => s + e.bytes, 0)
  }
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest), 'utf8')
  if (format.v === 2) format.manifestSha256 = sha256(files['manifest.json']!)
  files['format.json'] = Buffer.from(JSON.stringify(format), 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r23-e2e-tamper-'))
  const out = join(dir, 'tampered.niomabak')
  createEncryptedArchive({ files, outputFile: out, passphrase, sourceInstanceId: 'tamper', now: () => 1 })
  return out
}

const result: Record<string, unknown> = { ok: false, scenarios: {}, markers: MARKERS, environment: {} }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>
const mock = await startMock()
let passphrase = `r23-e2e-pass-${nonce}`

async function main(): Promise<void> {
  const keyA = randomBytes(32).toString('hex')
  const keyB = randomBytes(32).toString('hex')
  const harnessA: Harness = prepareHarness({
    prefix: 'e2e-r23-a',
    noCredentials: true,
    ready: { selector: '.composer-send' },
  })
  const harnessB: Harness = prepareHarness({
    prefix: 'e2e-r23-b',
    noCredentials: true,
    ready: { selector: '.composer-send' },
  })
  const archiveDir = mkdtempSync(join(tmpdir(), 'nioma-r23-e2e-archive-'))
  const archive = join(archiveDir, 'recovery.niomabak')
  let appA: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let appB: Awaited<ReturnType<Harness['launch']>>['app'] | null = null

  try {
    // ------------------------------------------------------------ 安装 A 准备
    harnessA.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
    harnessA.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
    harnessA.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyA
    applyMockChannel(harnessA.home, mock.url)
    rmSync(join(harnessA.home, 'projects.json'), { force: true })
    const seeded = resolveEncryptedStorageExperiment({
      env: {
        NIOMA_HOME: harnessA.home,
        NIOMA_ENCRYPTION_EXPERIMENT: '1',
        NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
        NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: keyA,
      },
      configDir: harnessA.home,
    })
    if (!seeded.enabled || !seeded.projectStoreFactory || !seeded.provider || !seeded.rootDir) {
      throw new Error(`安装 A 加密初始化失败：${seeded.reason ?? 'unknown'}`)
    }
    const storeA = seeded.projectStoreFactory(harnessA.home)
    const projectA = storeA.createProject({ name: 'R23_E2E_PROJECT', root: harnessA.project })
    const sessionA = storeA.createSession({
      projectId: projectA.id,
      id: 'r23-main',
      title: 'R23_E2E_SESSION_A',
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    // 分析状态可在渲染层调用前先由主进程存储预置（真实分析链路依赖模型，避免波动）
    seeded.analysisPersistence?.write({
      sessionId: sessionA.id,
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
    seeded.storage?.close()
    writeFileSync(
      join(harnessA.home, 'ui.json'),
      JSON.stringify({
        theme: 'dark',
        selection: { mode: 'agent', projectId: projectA.id, sessionId: sessionA.id },
      }),
    )

    const launchA = await harnessA.launch()
    appA = launchA.app
    const pageA = launchA.page
    await pageA.evaluate(async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    }, sessionA.id)

    const createdA = await pageA.evaluate(
      async (input: { sessionId: string; projectId: string; markers: typeof MARKERS }) => {
        const win = window as any
        const attachment = await win.nioma.attachments.createText(
          input.sessionId,
          `# R23 附件 ${input.markers.attachment}`,
        )
        const todo = await win.nioma.session.todos.add(input.sessionId, input.markers.todo)
        const task = await win.nioma.session.tasks.plan(input.sessionId, [input.markers.task])
        const memory = await win.nioma.memory.add({
          text: input.markers.memory,
          source: 'user',
          scope: 'project',
          sessionId: input.sessionId,
          projectId: input.projectId,
        })
        await win.nioma.agent.send(input.markers.user1, input.sessionId, [], [attachment.id])
        return {
          attachmentId: attachment.id,
          todoId: todo.id,
          taskId: task[0]?.id ?? '',
          memoryId: memory.id,
        }
      },
      { sessionId: sessionA.id, projectId: projectA.id, markers: MARKERS },
    )

    // 等待首轮对话完成
    let historyA = ''
    const deadlineA = Date.now() + 60_000
    while (Date.now() < deadlineA) {
      historyA = await pageA.evaluate(
        async (id: string) => JSON.stringify(await (window as any).nioma.session.history(id)),
        sessionA.id,
      )
      if (historyA.includes(MARKERS.answer1)) break
      await sleep(250)
    }
    const aHitsDuringRun = scanFiles(harnessA.home, ALL_MARKERS)
    scenarios.p56 = {
      ok:
        historyA.includes(MARKERS.user1) &&
        historyA.includes(MARKERS.answer1) &&
        aHitsDuringRun.length === 0 &&
        Boolean(createdA.attachmentId) &&
        Boolean(createdA.todoId),
      historyOk: historyA.includes(MARKERS.answer1),
      plaintextHitsDuringA: aHitsDuringRun,
      ids: createdA,
    }
    await appA.close().catch(() => undefined)
    appA = null

    // ------------------------------------------------------------ 导出
    const providerA = providerFor(seeded.rootDir, keyA)
    const exported = exportExperimentRecoveryArchive({
      rootDir: seeded.rootDir,
      provider: providerA,
      outputFile: archive,
      passphrase,
      now: () => 1_700_000_000_000,
    })
    const archiveFiles = Object.keys(readEncryptedArchive(archive, passphrase).files)
    const aHitsAfterExport = scanFiles(harnessA.home, ALL_MARKERS)
    scenarios.p57 = {
      ok:
        exported.sessions.includes(sessionA.id) &&
        archiveFiles.includes('manifest.json') &&
        !archiveFiles.some((p) => p.startsWith('keys/') || p.startsWith('state/')) &&
        !archiveFiles.some((p) => p.includes('runtime-event-spool')) &&
        aHitsAfterExport.length === 0,
      sessions: exported.sessions,
      fileCount: exported.fileCount,
      archiveBytes: exported.bytes,
      archiveHasKeysOrState: archiveFiles.some((p) => p.startsWith('keys/') || p.startsWith('state/')),
      plaintextHitsAfterExport: aHitsAfterExport,
    }

    // ------------------------------------------------------------ 恢复到全新安装 B
    const rootB = join(harnessB.home, 'encrypted-experiment')
    const providerB = providerFor(rootB, keyB)
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase,
      rootDir: rootB,
      provider: providerB,
      now: () => 1_700_000_000_000,
    })
    harnessB.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
    harnessB.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
    harnessB.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyB
    applyMockChannel(harnessB.home, mock.url)
    rmSync(join(harnessB.home, 'projects.json'), { force: true })
    writeFileSync(
      join(harnessB.home, 'ui.json'),
      JSON.stringify({
        theme: 'dark',
        selection: { mode: 'agent', projectId: projectA.id, sessionId: sessionA.id },
      }),
    )
    const instanceMismatch = providerB.instanceId === providerA.instanceId
    // 恢复后删除安装 A 的 home，证明 B 不依赖 A 的存储/密钥目录
    rmSync(harnessA.home, { recursive: true, force: true })

    const launchB = await harnessB.launch()
    appB = launchB.app
    const pageB = launchB.page
    // 第二十五轮：跨安装恢复后项目根与外部引用默认待重新绑定/授权；继续对话前
    // 必须由用户在当前安装显式重新绑定工作区。
    const workspaceBeforeRebind = await pageB.evaluate(async (id: string) => {
      const win = window as any
      const projects = await win.nioma.projects.list()
      const project = projects.find((item: any) => item.id === id)
      let treeError = ''
      try {
        await win.nioma.files.tree(id)
      } catch (error) {
        treeError = String((error as Error).message ?? error)
      }
      return { project, treeError }
    }, projectA.id)
    await pageB.evaluate(async (id: string) => {
      const win = window as any
      await win.nioma.projects.rebindWorkspace(id, { useOriginal: true, mode: 'write' })
    }, projectA.id)
    result.environment = {
      workspaceReauthorizedBeforeContinue: true,
      workspaceBindingBeforeRebind: workspaceBeforeRebind.project?.workspaceBinding?.status ?? null,
      workspaceTreeBlockedBeforeRebind: /WORKSPACE_REAUTH_REQUIRED/.test(workspaceBeforeRebind.treeError),
    }
    await pageB.evaluate(async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    }, sessionA.id)

    const restoredCheck = await pageB.evaluate(
      async (input: { sessionId: string; attachmentId: string }) => {
        const win = window as any
        const history = JSON.stringify(await win.nioma.session.history(input.sessionId))
        const list = await win.nioma.attachments.list(input.sessionId)
        const preview = await win.nioma.attachments.preview(input.sessionId, input.attachmentId)
        const todos = await win.nioma.session.todos.list(input.sessionId)
        const tasks = await win.nioma.session.tasks.list(input.sessionId)
        const analysis = await win.nioma.analysis.state(input.sessionId)
        const memory = await win.nioma.memory.list(input.sessionId)
        return {
          history,
          attachmentCount: list.length,
          previewText: preview?.text ?? '',
          todos: JSON.stringify(todos),
          tasks: JSON.stringify(tasks),
          analysis: JSON.stringify(analysis),
          memory: JSON.stringify(memory),
        }
      },
      { sessionId: sessionA.id, attachmentId: createdA.attachmentId },
    )
    // 等搜索索引重建
    let searchStatus: any = null
    for (let i = 0; i < 40; i += 1) {
      searchStatus = await pageB.evaluate(async () => (window as any).nioma.searchIndex.status())
      if (searchStatus?.indexedSessions >= 1) break
      await sleep(250)
    }
    scenarios.p58 = {
      ok:
        restored.sessions.includes(sessionA.id) &&
        !instanceMismatch &&
        restoredCheck.history.includes(MARKERS.answer1) &&
        restoredCheck.previewText.includes(MARKERS.attachment) &&
        restoredCheck.todos.includes(MARKERS.todo) &&
        restoredCheck.tasks.includes(MARKERS.task) &&
        restoredCheck.analysis.includes(MARKERS.analysis) &&
        restoredCheck.memory.includes(MARKERS.memory) &&
        (searchStatus?.indexedSessions ?? 0) >= 1,
      instanceIdDiffers: !instanceMismatch,
      restoredFiles: restored.restoredFiles,
      historyHasAnswer: restoredCheck.history.includes(MARKERS.answer1),
      attachmentPreviewOk: restoredCheck.previewText.includes(MARKERS.attachment),
      todoOk: restoredCheck.todos.includes(MARKERS.todo),
      taskOk: restoredCheck.tasks.includes(MARKERS.task),
      analysisOk: restoredCheck.analysis.includes(MARKERS.analysis),
      memoryOk: restoredCheck.memory.includes(MARKERS.memory),
      searchStatus,
      plaintextHitsInB: scanFiles(harnessB.home, ALL_MARKERS),
    }

    // ------------------------------------------------------------ 继续对话（校验历史上下文进入模型请求）
    const requestCountBefore = mock.requests.length
    await pageB.evaluate(
      async (input: { sessionId: string; trigger: string }) => {
        await (window as any).nioma.agent.send(input.trigger, input.sessionId, [], [])
      },
      { sessionId: sessionA.id, trigger: MARKERS.continueUser },
    )
    let historyB = ''
    const deadlineB = Date.now() + 60_000
    while (Date.now() < deadlineB) {
      historyB = await pageB.evaluate(
        async (id: string) => JSON.stringify(await (window as any).nioma.session.history(id)),
        sessionA.id,
      )
      if (historyB.includes(MARKERS.continueAnswer)) break
      await sleep(250)
    }
    const newRequests = mock.requests.slice(requestCountBefore)
    const contextCarried = newRequests.some(
      (raw) => raw.includes(MARKERS.user1) && raw.includes(MARKERS.answer1) && raw.includes(MARKERS.continueUser),
    )
    scenarios.p59 = {
      ok: historyB.includes(MARKERS.continueAnswer) && contextCarried,
      answerOk: historyB.includes(MARKERS.continueAnswer),
      historyContextInRequest: contextCarried,
      requestCount: newRequests.length,
    }

    // ------------------------------------------------------------ B 新增会话并重启
    const newSession = await pageB.evaluate(async (marker: string) => {
      const win = window as any
      const created = await win.nioma.session.create({ title: marker, projectId: undefined })
      return { id: created.id, title: created.title }
    }, MARKERS.newSession)
    await appB.close().catch(() => undefined)
    appB = null

    const relaunchB = await harnessB.launch()
    appB = relaunchB.app
    const pageB2 = relaunchB.page
    const afterRestart = await pageB2.evaluate(
      async (input: { oldSession: string; newSession: string; attachmentId: string }) => {
        const win = window as any
        const sessions = await win.nioma.session.list()
        const history = JSON.stringify(await win.nioma.session.history(input.oldSession))
        const preview = await win.nioma.attachments.preview(input.oldSession, input.attachmentId)
        return {
          sessionIds: sessions.map((s: any) => s.id),
          historyRaw: history,
          previewText: preview?.text ?? '',
          hasNew: sessions.some((s: any) => s.id === input.newSession),
        }
      },
      { oldSession: sessionA.id, newSession: newSession.id, attachmentId: createdA.attachmentId },
    )
    scenarios.p60 = {
      ok:
        afterRestart.hasNew &&
        afterRestart.historyRaw.includes(MARKERS.answer1) &&
        afterRestart.previewText.includes(MARKERS.attachment),
      hasNewSession: afterRestart.hasNew,
      oldHistoryOk: afterRestart.historyRaw.includes(MARKERS.answer1),
      attachmentOk: afterRestart.previewText.includes(MARKERS.attachment),
      sessionCount: afterRestart.sessionIds.length,
    }
    await appB.close().catch(() => undefined)
    appB = null

    // ------------------------------------------------------------ P61 负向场景（模块级恢复 API）
    const negatives: Record<string, unknown> = {}
    const expectFail = async (label: string, fn: () => unknown, expectedCode?: string): Promise<void> => {
      try {
        fn()
        negatives[label] = { ok: false, error: '未抛出错误' }
      } catch (error) {
        const code = error instanceof BackupError ? error.code : undefined
        negatives[label] = {
          ok: expectedCode ? code === expectedCode : error instanceof BackupError,
          code,
          name: error instanceof Error ? error.name : 'unknown',
        }
      }
    }
    const makeTarget = (label: string): { root: string; provider: FileKeyProvider } => {
      const home = mkdtempSync(join(tmpdir(), `nioma-r23-e2e-neg-${label}-`))
      const root = join(home, 'encrypted-experiment')
      return { root, provider: providerFor(root, randomBytes(32).toString('hex')) }
    }
    const tWrong = makeTarget('wrong')
    await expectFail(
      'wrongPassphrase',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: 'wrong-passphrase-123',
          rootDir: tWrong.root,
          provider: tWrong.provider,
          now: () => 1,
        }),
      'CREDENTIAL_INVALID',
    )
    const corruptFile = join(archiveDir, 'corrupt.niomabak')
    const raw = JSON.parse(readFileSync(archive, 'utf8')) as { ciphertext: string }
    raw.ciphertext = Buffer.from('A'.repeat(64)).toString('base64')
    writeFileSync(corruptFile, JSON.stringify(raw))
    const tCorrupt = makeTarget('corrupt')
    await expectFail(
      'corruptArchive',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: corruptFile,
          passphrase,
          rootDir: tCorrupt.root,
          provider: tCorrupt.provider,
          now: () => 1,
        }),
      'CREDENTIAL_INVALID',
    )
    const missingAttach = rewriteArchive(archive, passphrase, (files, manifest) => {
      const path = Object.keys(files).find((p) => p.startsWith('attachments/blob/'))!
      delete files[path]
      manifest.attachments = manifest.attachments.filter(
        (a: any) => `attachments/blob/${a.sessionId}/${a.attachmentId}.bin` !== path,
      )
    })
    const tMissingAttach = makeTarget('missing-attach')
    await expectFail(
      'missingAttachment',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: missingAttach,
          passphrase,
          rootDir: tMissingAttach.root,
          provider: tMissingAttach.provider,
          now: () => 1,
        }),
      'ATTACHMENT_BLOB_MISSING',
    )
    const missingEvent = rewriteArchive(
      archive,
      passphrase,
      (files) => {
        const path = Object.keys(files).find((p) => p.startsWith('events/'))!
        delete files[path]
      },
      true,
    )
    const tMissingEvent = makeTarget('missing-event')
    await expectFail(
      'missingRequiredEvent',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: missingEvent,
          passphrase,
          rootDir: tMissingEvent.root,
          provider: tMissingEvent.provider,
          now: () => 1,
        }),
      'INTEGRITY_FAILED',
    )
    const badVersion = rewriteArchive(archive, passphrase, (_files, _manifest, format) => {
      format.v = 99
    })
    const tBadVersion = makeTarget('bad-version')
    await expectFail(
      'unsupportedVersion',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: badVersion,
          passphrase,
          rootDir: tBadVersion.root,
          provider: tBadVersion.provider,
          now: () => 1,
        }),
      'VERSION_UNSUPPORTED',
    )
    const tExisting = makeTarget('existing')
    const existingRoot = tExisting.root
    const existingDir = join(existingRoot)
    writeFileSync(join(mkdtempSync(join(tmpdir(), 'nioma-r23-e2e-occupied-')), 'placeholder'), 'x')
    // 已存在数据目标：直接复用 B 的 rootB
    await expectFail(
      'existingTarget',
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase,
          rootDir: rootB,
          provider: providerB,
          now: () => 1,
        }),
      'RESTORE_CONFLICT',
    )
    void existingDir
    const tRetry = makeTarget('retry')
    let injected = false
    try {
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase,
        rootDir: tRetry.root,
        provider: tRetry.provider,
        now: () => 1,
        hooks: {
          onStep(step) {
            if (step === 'before-commit' && !injected) {
              injected = true
              throw new Error('injected interrupt')
            }
          },
        },
      })
      negatives.interruptRetry = { ok: false, error: '注入未生效' }
    } catch {
      try {
        const retried = restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase,
          rootDir: tRetry.root,
          provider: tRetry.provider,
          now: () => 1,
        })
        negatives.interruptRetry = { ok: retried.sessions.includes(sessionA.id) }
      } catch (error) {
        negatives.interruptRetry = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    scenarios.p61 = {
      ok: Object.values(negatives).every((n: any) => n?.ok === true),
      negatives,
    }
    result.environment = {
      ...(result.environment as Record<string, unknown>),
      electron: appB ? 'launched' : 'launched-and-closed',
      homeAReachableByB: false,
      note: 'P56-P60 为真实 Electron 跨安装流程；P61 为同一恢复 API 的脚本级负向验证',
    }
    result.ok = Object.values(scenarios).every((s) => s.ok === true)
  } catch (error) {
    result.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    result.ok = false
  } finally {
    await appA?.close().catch(() => undefined)
    await appB?.close().catch(() => undefined)
    mock.close()
    harnessA.cleanup()
    harnessB.cleanup()
    rmSync(archiveDir, { recursive: true, force: true })
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(result.ok ? 0 : 1)
}

await main()
