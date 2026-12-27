/**
 * 第二十二轮隔离加密 Electron 端到端（P49–P56）。
 *
 * - 真实 Electron + isolated-test 加密实验 + 本地 Mock Provider（不调用付费模型）；
 * - P49 附件/粘贴/图片/二进制加密与媒体/重启读取、Agent 附件输入与虚拟路径 read 工具；
 * - P50 项目待办/任务库、库模板与资源、引用、定时任务、UI 草稿、Git 草稿加密；
 * - P51 正常退出/重启恢复与全目录明文扫描；
 * - P52 真实主进程事件队列溢出（暂停 renderer，经真实 runtime/utilityProcess 事件
 *   通道产生大量 run.tool 事件，spool 存在时扫描，恢复消费核对数量/顺序/关键事件）；
 * - P53 异常退出（SIGKILL）后的 spool 残留清理与新 bootId 启动；
 * - P54 四状态残留扫描与负对照。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'

const nonce = randomBytes(5).toString('hex')
const MARKERS = {
  attachText: `R22_E2E_ATTACH_TEXT_${nonce}`,
  attachPaste: `R22_E2E_ATTACH_PASTE_${nonce}`,
  attachImage: `R22_E2E_ATTACH_IMAGE_${nonce}`,
  attachFile: `R22_E2E_ATTACH_FILE_${nonce}`,
  attachBinary: `R22_E2E_BINARY_DATA_${nonce}`,
  attachRemoved: `R22_E2E_REMOVED_${nonce}`,
  todo: `R22_E2E_TODO_${nonce}`,
  schedule: `R22_E2E_SCHEDULE_${nonce}`,
  library: `R22_E2E_LIBRARY_${nonce}`,
  reference: `R22_E2E_REF_${nonce}`,
  uiDraft: `R22_E2E_UI_DRAFT_${nonce}`,
  gitDraft: `R22_E2E_GIT_DRAFT_${nonce}`,
  task: `R22_E2E_TASK_${nonce}`,
  spool: `R22_E2E_SPOOL_${nonce}`,
  spoolDone: `R22_E2E_SPOOL_DONE_${nonce}`,
  attachAnswer: `R22_E2E_ATTACH_ANSWER_${nonce}`,
  binaryTrigger: `R22_E2E_BINARY_TRIGGER_${nonce}`,
  binaryAnswer: `R22_E2E_BINARY_ANSWER_${nonce}`,
  negative: `R22_E2E_NEGATIVE_${nonce}`,
}
const ALL_MARKERS = Object.values(MARKERS)

const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const pngWithMarker = Buffer.concat([
  Buffer.from(PNG_BASE64, 'base64'),
  Buffer.from(MARKERS.attachImage),
])
const pngBase64WithMarker = pngWithMarker.toString('base64')

const spoolFileName = `R22_SPOOL_TOOL_${nonce}.txt`

interface MockRecord {
  call: number
  userText: string
  raw: string
  hasToolMessage: boolean
  hasBinaryToolResult: boolean
}

interface MockServer {
  url: string
  requests: MockRecord[]
  close(): void
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function startMock(): Promise<MockServer> {
  const requests: MockRecord[] = []
  let calls = 0
  const textOf = (content: unknown): string => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          typeof part === 'string'
            ? part
            : typeof (part as { text?: unknown })?.text === 'string'
              ? String((part as { text: string }).text)
              : '',
        )
        .join('\n')
    }
    return ''
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        let body: Record<string, unknown> = {}
        try {
          body = JSON.parse(raw) as Record<string, unknown>
        } catch {
          body = {}
        }
        const messages = Array.isArray(body.messages)
          ? (body.messages as Array<{ role?: string; content?: unknown }>)
          : []
        let userText = ''
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          if (messages[i]?.role === 'user') {
            userText = textOf(messages[i]!.content)
            break
          }
        }
        const last = messages[messages.length - 1]
        const allText = messages.map((m) => textOf(m.content)).join('\n')
        const hasToolMessage = messages.some((m) => m.role === 'tool')
        const hasBinaryToolResult = messages.some(
          (m) => m.role === 'tool' && textOf(m.content).includes(MARKERS.attachBinary),
        )
        const call = ++calls
        requests.push({
          call,
          userText: userText.slice(0, 1000),
          raw: raw.slice(0, 200_000),
          hasToolMessage,
          hasBinaryToolResult,
        })
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-r22-${call}`,
              model: 'placeholder-model',
              object: 'chat.completion.chunk',
              created: 1,
              choices: [{ index: 0, delta, finish_reason: finish }],
              ...(finish ? { usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } } : {}),
            })}\n\n`,
          )
        }
        const finishText = (text: string): void => {
          chunk({ role: 'assistant', content: text })
          chunk({}, 'stop')
          res.end('data: [DONE]\n\n')
        }
        try {
          if (userText.includes(MARKERS.binaryTrigger)) {
            if (hasBinaryToolResult) {
              finishText(MARKERS.binaryAnswer)
              return
            }
            const match = userText.match(/\/__nioma_encrypted_attachments__\/[^\s`"'<>]+/)
            if (!match) {
              finishText(`未找到受控路径 ${MARKERS.binaryTrigger}`)
              return
            }
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_binary_${call}`,
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: match[0] }) },
                },
              ],
            })
            chunk({}, 'tool_calls')
            res.end('data: [DONE]\n\n')
            return
          }
          if (userText.includes(MARKERS.spool)) {
            if (hasToolMessage) {
              finishText(MARKERS.spoolDone)
              return
            }
            await sleep(1200)
            const toolCalls = Array.from({ length: 1250 }, (_, i) => ({
              index: i,
              id: `call_spool_${i}`,
              type: 'function',
              function: {
                name: 'read',
                arguments: JSON.stringify({ path: join(harness.project, spoolFileName) }),
              },
            }))
            chunk({ role: 'assistant', tool_calls: toolCalls }, null)
            chunk({}, 'tool_calls')
            res.end('data: [DONE]\n\n')
            return
          }
          if (hasToolMessage) {
            finishText(MARKERS.attachAnswer)
            return
          }
          finishText(`已收到 ${MARKERS.attachAnswer}`)
        } catch {
          res.end('data: [DONE]\n\n')
        }
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
}

const harness: Harness = prepareHarness({
  prefix: 'e2e-r22-enc',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: { 'sample.txt': '样例文件 R22_SAMPLE\n' },
})
writeFileSync(join(harness.project, spoolFileName), 'spool tool target\n')
writeFileSync(join(harness.project, `${MARKERS.reference}.txt`), 'reference content\n')

const mock = await startMock()
const result: Record<string, unknown> = { ok: false, scenarios: {}, markers: MARKERS }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>
const scanStates: Record<string, { hits: string[]; at: string }> = {}

function collectFilesContaining(root: string, needles: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        let data: Buffer
        try {
          data = readFileSync(full)
        } catch {
          continue
        }
        const text = data.toString('utf8')
        if (needles.some((n) => text.includes(n) || name.includes(n))) hits.push(relative(root, full))
      }
    }
  }
  walk(root)
  return hits.sort()
}

function scanHome(label: string): string[] {
  const hits = collectFilesContaining(harness.home, ALL_MARKERS)
  scanStates[label] = { hits, at: new Date().toISOString() }
  return hits
}

let app: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
let page: Awaited<ReturnType<Harness['launch']>>['page'] | null = null
let experimentRoot = ''

async function launch(): Promise<void> {
  const launched = await harness.launch()
  app = launched.app
  page = launched.page
}
async function close(): Promise<void> {
  if (app) {
    await app.close().catch(() => undefined)
    app = null
    page = null
  }
}
function requirePage(): NonNullable<typeof page> {
  if (!page) throw new Error('页面未启动')
  return page
}
function requireApp(): NonNullable<typeof app> {
  if (!app) throw new Error('应用未启动')
  return app
}

async function waitForHistoryText(
  target: NonNullable<typeof page>,
  sessionId: string,
  needle: string,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let last = ''
  while (Date.now() < deadline) {
    const text = await target.evaluate(
      async (id: string) =>
        JSON.stringify((await (window as any).nioma.session.history(id)) as Array<Record<string, unknown>>),
      sessionId,
    )
    last = text
    if (text.includes(needle)) return text
    await sleep(200)
  }
  throw new Error(`等待会话 ${sessionId} 历史包含 ${needle} 超时；最后历史片段：${last.slice(0, 500)}`)
}

async function main(): Promise<void> {
  const testKey = randomBytes(32).toString('hex')
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = testKey
  harness.env.NIOMA_E2E_ENCRYPTED_HOOK = '1'
  const seeded = resolveEncryptedStorageExperiment({
    env: {
      NIOMA_HOME: harness.home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: testKey,
    },
    configDir: harness.home,
  })
  if (!seeded.enabled || !seeded.projectStoreFactory) {
    throw new Error(`实验加密初始化失败：${seeded.reason ?? 'unknown'}`)
  }
  experimentRoot = seeded.rootDir!
  const seededStore = seeded.projectStoreFactory(harness.home)
  const project = seededStore.createProject({ name: 'R22_E2E_PROJECT', root: harness.project })
  const session = seededStore.createSession({
    projectId: project.id,
    id: 'r22-main',
    title: 'R22_E2E_SESSION',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  seeded.storage?.close()
  rmSync(join(harness.home, 'projects.json'), { force: true })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({
      theme: 'dark',
      selection: { mode: 'agent', projectId: project.id, sessionId: session.id },
    }),
  )
  applyMockChannel(harness.home, mock.url)
  await launch()
  let p = requirePage()
  await p.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, session.id)

  // ---------------------------------------------------------------- P49/P50 业务加密
  const bigPayload = Buffer.concat([
    Buffer.from(MARKERS.attachFile),
    Buffer.alloc(280 * 1024, 9),
    Buffer.from(MARKERS.attachFile),
  ])
  const business = await p.evaluate(
    async ({
      sessionId,
      projectId,
      references,
      markers,
      pngBase64,
      fileBase64,
      binaryBase64,
    }: {
      sessionId: string
      projectId: string
      references: string[]
      markers: typeof MARKERS
      pngBase64: string
      fileBase64: string
      binaryBase64: string
    }) => {
      const win = window as any
      const text = await win.nioma.attachments.createText(sessionId, `# 文本附件 ${markers.attachText}\n`)
      const paste = await win.nioma.attachments.createText(sessionId, `粘贴长文本 ${markers.attachPaste}`)
      const image = await win.nioma.attachments.createImage(sessionId, pngBase64, 'pic.png', 'image/png')
      const file = await win.nioma.attachments.createFile(
        sessionId,
        fileBase64,
        'doc.bin',
        'application/octet-stream',
      )
      const binary = await win.nioma.attachments.createFile(
        sessionId,
        binaryBase64,
        'doc.bin',
        'application/octet-stream',
      )
      const removed = await win.nioma.attachments.createText(sessionId, markers.attachRemoved)
      await win.nioma.attachments.remove(sessionId, removed.id)
      const preview = await win.nioma.attachments.preview(sessionId, text.id)
      const listAfterRemove = await win.nioma.attachments.list(sessionId)
      const todo = await win.nioma.session.todos.add(sessionId, markers.todo)
      await win.nioma.session.todos.toggle(sessionId, todo.id)
      const schedule = await win.nioma.schedule.create({
        title: `R22 定时 ${markers.schedule}`,
        projectId,
        prompt: `${markers.schedule} prompt`,
        kind: 'interval',
        intervalMinutes: 5,
      })
      const libraryEntry = await win.nioma.library.save({
        kind: 'template',
        scope: 'project',
        projectId,
        title: `R22 模板 ${markers.library}`,
        body: `模板正文 ${markers.library} @「${text.name}」`,
        attachments: [{ token: `@「${text.name}」`, sessionId, attachmentId: text.id }],
      })
      const refs = await win.nioma.references.addPaths(sessionId, references)
      await win.nioma.ui.setDraft('new:general', markers.uiDraft)
      win.nioma.gitDrafts.set(projectId, {
        message: markers.gitDraft,
        stageAll: false,
        amend: false,
      })
      const tasks = await win.nioma.session.tasks.plan(sessionId, [markers.task])
      return {
        ids: {
          text: text.id,
          paste: paste.id,
          image: image.id,
          file: file.id,
          binary: binary.id,
          schedule: schedule.id,
          library: libraryEntry.id,
          reference: refs[0]?.id ?? '',
          task: tasks[0]?.id ?? '',
        },
        previewText: preview.text,
        attachmentCount: listAfterRemove.length,
        removedGone: !listAfterRemove.some((i: any) => i.id === removed.id),
        libraryId: libraryEntry.id,
        referenceId: refs[0]?.id ?? '',
      }
    },
    {
      sessionId: session.id,
      projectId: project.id,
      references: [join(harness.project, `${MARKERS.reference}.txt`)],
      markers: MARKERS,
      pngBase64: pngBase64WithMarker,
      fileBase64: bigPayload.toString('base64'),
      binaryBase64: Buffer.from(MARKERS.attachBinary).toString('base64'),
    },
  )
  const duringWriteHits = scanHome('duringBusinessWrite')
  const encPaths = {
    attachmentMeta: existsSync(join(experimentRoot, 'attachments', 'meta', `${session.id}.json`)),
    attachmentBlobDir: existsSync(join(experimentRoot, 'attachments', 'files', session.id)),
    todos: existsSync(join(experimentRoot, 'todos', 'todos.json')),
    schedules: existsSync(join(experimentRoot, 'schedules', 'schedules.json')),
    library: existsSync(join(experimentRoot, 'library', 'templates.json')),
    reference: existsSync(join(experimentRoot, 'references', `${session.id}.json`)),
    ui: existsSync(join(experimentRoot, 'ui', 'ui.json')),
    gitDrafts: existsSync(join(experimentRoot, 'git-drafts', 'git-drafts.json')),
  }
  const plainForbidden = {
    uploads: existsSync(join(harness.home, 'sessions', session.id, 'uploads')),
    attachmentsJson: existsSync(join(harness.home, 'sessions', session.id, 'attachments.json')),
    todosJson: existsSync(join(harness.home, 'todos.json')),
    schedulesJson: existsSync(join(harness.home, 'schedules.json')),
    templatesJson: existsSync(join(harness.home, 'library-templates.json')),
    uiJson: existsSync(join(harness.home, 'ui.json')),
    refsJson: existsSync(join(harness.home, 'sessions', session.id, 'references.json')),
  }
  scenarios.p49 = {
    ok:
      duringWriteHits.length === 0 &&
      business.previewText?.includes(MARKERS.attachText) &&
      business.removedGone &&
      Object.values(encPaths).every(Boolean) &&
      Object.values(plainForbidden).every((v) => v === false),
    previewTextOk: business.previewText?.includes(MARKERS.attachText) === true,
    removedGone: business.removedGone,
    encPaths,
    plainForbidden,
    plaintextHits: duringWriteHits,
  }

  // Agent 附件：文本 + 图片进入模型请求；二进制附件经虚拟路径 read 工具受控读取
  await p.evaluate(
    async ({ id, textId, imageId, trigger }: { id: string; textId: string; imageId: string; trigger: string }) => {
      const win = window as any
      await win.nioma.agent.send(trigger, id, [], [textId, imageId])
    },
    { id: session.id, textId: business.ids.text, imageId: business.ids.image, trigger: `请阅读附件 ${MARKERS.attachAnswer}` },
  )
  const attachHistoryText = await waitForHistoryText(p, session.id, MARKERS.attachAnswer)
  const attachRequest = [...mock.requests]
    .reverse()
    .find((r) => r.userText.includes(MARKERS.attachAnswer) || r.raw.includes(MARKERS.attachAnswer))
  const textInRequest = Boolean(attachRequest?.raw.includes(MARKERS.attachText))
  const imageInRequest = Boolean(attachRequest?.raw.includes(pngBase64WithMarker))
  const answerInHistory = attachHistoryText.includes(MARKERS.attachAnswer)
  scenarios.p50 = {
    ok: textInRequest && imageInRequest && answerInHistory,
    textInRequest,
    imageInRequest,
    answerInHistory,
  }

  await p.evaluate(
    async ({ id, attachmentId, trigger }: { id: string; attachmentId: string; trigger: string }) => {
      const win = window as any
      await win.nioma.agent.send(trigger, id, [], [attachmentId])
    },
    { id: session.id, attachmentId: business.ids.binary, trigger: MARKERS.binaryTrigger },
  )
  let binaryHistoryText = ''
  let binaryWaitError: string | null = null
  try {
    binaryHistoryText = await waitForHistoryText(p, session.id, MARKERS.binaryAnswer, 20_000)
  } catch (error) {
    binaryWaitError = error instanceof Error ? error.message : String(error)
    binaryHistoryText = await p.evaluate(
      async (id: string) => JSON.stringify(await (window as any).nioma.session.history(id)),
      session.id,
    )
  }
  const binaryAnswerInHistory = binaryHistoryText.includes(MARKERS.binaryAnswer)
  const binaryToolUsed = mock.requests.some((r) => r.hasBinaryToolResult)
  scenarios.p51 = {
    ok: binaryAnswerInHistory && binaryToolUsed,
    binaryAnswerInHistory,
    binaryToolUsed,
    binaryWaitError,
    historyTail: binaryHistoryText.slice(-1200),
    requestsTail: mock.requests.slice(-4).map((r) => ({
      call: r.call,
      userText: r.userText.slice(0, 300),
      hasToolMessage: r.hasToolMessage,
      hasBinaryToolResult: r.hasBinaryToolResult,
      rawTail: r.raw.slice(-500),
    })),
    plaintextHits: scanHome('afterAgentAttachment'),
  }

  // ---------------------------------------------------------------- 正常退出 + 重启恢复
  await close()
  const afterNormal1 = scanHome('afterNormalExit1')
  await launch()
  p = requirePage()
  const afterRestartRead = await p.evaluate(
    async ({
      id,
      projectId,
      scheduleId,
      libraryId,
      referenceId,
      textId,
      binaryId,
      markers,
    }: {
      id: string
      projectId: string
      scheduleId: string
      libraryId: string
      referenceId: string
      textId: string
      binaryId: string
      markers: typeof MARKERS
    }) => {
      const win = window as any
      const list = await win.nioma.attachments.list(id)
      const preview = await win.nioma.attachments.preview(id, textId)
      const binaryPreview = await win.nioma.attachments.preview(id, binaryId)
      const todos = await win.nioma.session.todos.list(id)
      const schedules = await win.nioma.schedule.list()
      const templates = await win.nioma.library.list({ kind: 'template', scope: 'project', projectId })
      const refs = await win.nioma.references.list(id)
      const ui = await win.nioma.ui.get()
      const gitDrafts = win.nioma.gitDrafts.getAll()
      const tasks = await win.nioma.session.tasks.list(id)
      return {
        attachmentIds: list.map((i: any) => i.id),
        previewText: preview.text,
        binaryPreviewText: binaryPreview.text,
        todoTexts: todos.map((i: any) => i.text),
        schedulePrompts: schedules.map((s: any) => s.prompt),
        templateIds: templates.map((t: any) => t.id),
        referenceNames: refs.map((r: any) => r.name),
        uiDraft: ui.composerDrafts?.['new:general'] ?? '',
        gitDraft: gitDrafts[projectId]?.message ?? '',
        taskTexts: tasks.map((t: any) => t.text),
        markers,
      }
    },
    {
      id: session.id,
      projectId: project.id,
      scheduleId: business.ids.schedule,
      libraryId: business.ids.library,
      referenceId: business.ids.reference,
      textId: business.ids.text,
      binaryId: business.ids.binary,
      markers: MARKERS,
    },
  )
  const restartOk =
    afterNormal1.length === 0 &&
    afterRestartRead.attachmentIds.includes(business.ids.text) &&
    afterRestartRead.previewText?.includes(MARKERS.attachText) &&
    afterRestartRead.attachmentIds.includes(business.ids.binary) &&
    afterRestartRead.todoTexts.includes(MARKERS.todo) &&
    afterRestartRead.schedulePrompts.some((s: string) => s.includes(MARKERS.schedule)) &&
    afterRestartRead.templateIds.includes(business.ids.library) &&
    afterRestartRead.referenceNames.some((n: string) => n.includes(MARKERS.reference)) &&
    afterRestartRead.uiDraft === MARKERS.uiDraft &&
    afterRestartRead.gitDraft === MARKERS.gitDraft &&
    afterRestartRead.taskTexts.includes(MARKERS.task)
  scenarios.p54 = {
    ok: restartOk,
    afterNormalHits: afterNormal1,
    afterRestartHits: afterRestartRead ? scanHome('afterRestart') : [],
    restored: {
      attachments: afterRestartRead.attachmentIds.length,
      todoTexts: afterRestartRead.todoTexts.length,
      schedules: afterRestartRead.schedulePrompts.length,
      templates: afterRestartRead.templateIds.length,
      references: afterRestartRead.referenceNames.length,
      uiDraftOk: afterRestartRead.uiDraft === MARKERS.uiDraft,
      gitDraftOk: afterRestartRead.gitDraft === MARKERS.gitDraft,
      tasks: afterRestartRead.taskTexts.length,
    },
  }

  // ---------------------------------------------------------------- P52 真实主进程 spool 溢出
  const probeExists = await requireApp().evaluate(
    () => typeof (globalThis as Record<string, unknown>).__niomaE2EQueueProbe === 'object',
  )
  if (!probeExists) throw new Error('缺失 isolated-test 观察钩子（真实主进程队列）')
  await requireApp().evaluate(() => {
    ;(globalThis as any).__niomaE2EQueueProbe.reset()
  })
  const spoolSessionId = await p.evaluate(async (projectId: string) => {
    const win = window as any
    const created = await win.nioma.session.create({
      mode: 'agent',
      projectId,
      title: 'R22_SPOOL_SESSION',
    })
    await win.nioma.agent.setAutoMode(created.id, true).catch(() => false)
    return String(created.id)
  }, project.id)
  const originalUrl = p.url()
  await p.evaluate(
    async ({ id, trigger }: { id: string; trigger: string }) => {
      const win = window as any
      win.__r22send = win.nioma.agent.send(trigger, id, [], []).catch(() => null)
    },
    { id: spoolSessionId, trigger: `${MARKERS.spool} 触发长事件流` },
  )
  // 等 run.started 被旧 renderer 接收并确认后再暂停消费，避免跨 reload 的
  // 未确认批次重放干扰数量/顺序对账（真实事件洪泛在 1.2s 后才开始）。
  const prePauseDeadline = Date.now() + 900
  while (Date.now() < prePauseDeadline) {
    const pre = (await requireApp().evaluate(() => {
      const probe = (globalThis as any).__niomaE2EQueueProbe
      return probe ? { delivered: probe.delivered().length, stats: probe.stats() } : null
    })) as { delivered: number; stats: Record<string, unknown> } | null
    if (pre && pre.delivered > 0 && Number(pre.stats.inflightEvents ?? 0) === 0) break
    await sleep(20)
  }
  await p.goto('about:blank')
  const spoolPath = join(experimentRoot, 'spool', 'events.spool.enc')
  const spillDeadline = Date.now() + 45_000
  let spillSeen = false
  let spilledStats: Record<string, unknown> | null = null
  while (Date.now() < spillDeadline) {
    const stats = (await requireApp().evaluate(() => {
      const probe = (globalThis as any).__niomaE2EQueueProbe
      return probe ? probe.stats() : null
    })) as Record<string, unknown> | null
    if (stats && Number(stats.spilledEvents) > 0 && existsSync(spoolPath) && statSync(spoolPath).size > 0) {
      spilledStats = stats
      spillSeen = true
      break
    }
    await sleep(150)
  }
  if (!spillSeen) throw new Error('真实主进程事件队列未观察到溢出 spool')
  // spool 文件存在期间扫描并校验行均为密文 t=2
  const spoolBytes = statSync(spoolPath).size
  const spoolLines = readFileSync(spoolPath, 'utf8').split('\n').filter((l) => l.trim())
  const allT2 = spoolLines.every((line) => {
    try {
      const parsed = JSON.parse(line) as { t?: unknown; env?: unknown }
      return parsed.t === 2 && Boolean(parsed.env)
    } catch {
      return false
    }
  })
  const spoolScanHits = scanHome('spoolFileExistsPaused')
  // 恢复 renderer 消费
  await p.goto(originalUrl)
  await p.locator('.composer-send').first().waitFor({ timeout: 30_000 })
  const drainDeadline = Date.now() + 90_000
  let finalStats: Record<string, unknown> | null = null
  let enqueued: unknown[] = []
  let delivered: unknown[] = []
  let criticalEqual = false
  while (Date.now() < drainDeadline) {
    const probe = (await requireApp().evaluate(() => {
      const p = (globalThis as any).__niomaE2EQueueProbe
      if (!p) return null
      return {
        stats: p.stats(),
        enqueued: p.enqueued(),
        delivered: p.delivered(),
      }
    })) as { stats: Record<string, unknown>; enqueued: any[]; delivered: any[] } | null
    if (!probe) break
    finalStats = probe.stats
    const pending = Number(probe.stats.pendingEntries ?? 0)
    const spool = Number(probe.stats.spoolEvents ?? 0)
    const inflight = Number(probe.stats.inflightEvents ?? 0)
    const enqCritical = probe.enqueued.filter((e) => e.type !== 'run.delta' && e.type !== 'shell.output' && e.type !== 'run.usage')
    const delCritical = probe.delivered.filter((e) => e.type !== 'run.delta' && e.type !== 'shell.output' && e.type !== 'run.usage')
    const finishedSeen = enqCritical.some((e) => e.type === 'run.finished')
    if (finishedSeen && pending === 0 && spool === 0 && inflight === 0 && delCritical.length >= enqCritical.length) {
      enqueued = enqCritical
      delivered = delCritical
      criticalEqual = JSON.stringify(enqCritical) === JSON.stringify(delCritical)
      break
    }
    await sleep(250)
  }
  let spoolHistoryText = ''
  let spoolHistoryError: string | null = null
  try {
    spoolHistoryText = await waitForHistoryText(p, spoolSessionId, MARKERS.spoolDone, 20_000)
  } catch (error) {
    spoolHistoryError = error instanceof Error ? error.message : String(error)
    spoolHistoryText = await p.evaluate(
      async (id: string) => JSON.stringify(await (window as any).nioma.session.history(id)),
      spoolSessionId,
    )
  }
  const answerInSpoolHistory = spoolHistoryText.includes(MARKERS.spoolDone)
  const finalProbeDiag = (await requireApp().evaluate(() => {
    const probe = (globalThis as any).__niomaE2EQueueProbe
    if (!probe) return null
    return { stats: probe.stats(), enqueued: probe.enqueued().length, delivered: probe.delivered().length }
  })) as Record<string, unknown> | null
  const drainedScanHits = scanHome('afterSpoolDrain')
  scenarios.p52 = {
    ok:
      spilledStats !== null &&
      Number((spilledStats as any).spilledEvents) > 0 &&
      allT2 &&
      spoolScanHits.length === 0 &&
      criticalEqual &&
      Number((finalStats as any)?.droppedEvents ?? 0) === 0 &&
      answerInSpoolHistory &&
      drainedScanHits.length === 0,
    realMainProcessQueue: true,
    spilledEvents: (spilledStats as any)?.spilledEvents ?? 0,
    criticalSpilled: (spilledStats as any)?.criticalSpilled ?? 0,
    spoolBytes,
    spoolLineCount: spoolLines.length,
    allLinesEncryptedT2: allT2,
    spoolScanHits,
    enqueuedCritical: enqueued.length,
    deliveredCritical: delivered.length,
    orderAndIntegrityEqual: criticalEqual,
    finalStats,
    answerInSpoolHistory,
    spoolHistoryError,
    spoolHistoryTail: spoolHistoryText.slice(-800),
    finalProbeDiag,
    mockRequests: mock.requests.length,
    drainedScanHits,
  }

  // ---------------------------------------------------------------- P53 异常退出与下次启动
  await requireApp().evaluate(() => {
    ;(globalThis as any).__niomaE2EQueueProbe.reset()
  })
  const crashSessionId = await p.evaluate(async (projectId: string) => {
    const win = window as any
    const created = await win.nioma.session.create({
      mode: 'agent',
      projectId,
      title: 'R22_CRASH_SESSION',
    })
    await win.nioma.agent.setAutoMode(created.id, true).catch(() => false)
    return String(created.id)
  }, project.id)
  await p.evaluate(
    async ({ id, trigger }: { id: string; trigger: string }) => {
      const win = window as any
      win.__r22crash = win.nioma.agent.send(trigger, id, [], []).catch(() => null)
    },
    { id: crashSessionId, trigger: `${MARKERS.spool} 触发崩溃前事件流` },
  )
  await p.goto('about:blank')
  const crashDeadline = Date.now() + 30_000
  let crashSpoolSeen = false
  while (Date.now() < crashDeadline) {
    if (existsSync(spoolPath) && statSync(spoolPath).size > 0) {
      crashSpoolSeen = true
      break
    }
    await sleep(100)
  }
  if (!crashSpoolSeen) throw new Error('崩溃场景未观察到 spool 文件')
  const beforeCrashBytes = statSync(spoolPath).size
  requireApp().process().kill('SIGKILL')
  await sleep(500)
  app = null
  page = null
  const afterCrashHits = scanHome('afterAbnormalExitSpool')
  const spoolAfterCrash = existsSync(spoolPath) ? statSync(spoolPath).size : 0
  await launch()
  p = requirePage()
  await p.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, session.id)
  // 新 bootId 启动：旧 spool 事件被清理且不误投递
  const afterRestartProbe = (await requireApp().evaluate(() => {
    const probe = (globalThis as any).__niomaE2EQueueProbe
    return probe ? { stats: probe.stats(), enqueued: probe.enqueued(), delivered: probe.delivered() } : null
  })) as { stats: Record<string, unknown>; enqueued: any[]; delivered: any[] } | null
  const staleCleaned = Number(afterRestartProbe?.stats.staleSpoolEvents ?? 0) > 0
  const staleNotDelivered = !JSON.stringify(afterRestartProbe?.delivered ?? []).includes('call_spool_')
  const afterRestartHits = scanHome('afterAbnormalRestart')
  scenarios.p53 = {
    ok:
      crashSpoolSeen &&
      afterCrashHits.length === 0 &&
      staleCleaned &&
      staleNotDelivered &&
      afterRestartHits.length === 0 &&
      existsSync(spoolPath) === false,
    beforeCrashBytes,
    spoolAfterCrashBytes: spoolAfterCrash,
    afterCrashHits,
    staleSpoolEvents: afterRestartProbe?.stats.staleSpoolEvents ?? 0,
    staleCleaned,
    staleNotDelivered,
    afterRestartHits,
    spoolCleanedOnRestart: existsSync(spoolPath) === false,
  }

  // ---------------------------------------------------------------- P55 负对照 + 正常关闭扫描
  const negativeDir = mkdtempSync(join(tmpdir(), 'nioma-r22-negative-'))
  writeFileSync(join(negativeDir, `sample-${MARKERS.negative}.txt`), `人工明文样本 ${MARKERS.negative}`)
  const negativeDetected = collectFilesContaining(negativeDir, [MARKERS.negative]).length === 1
  rmSync(negativeDir, { recursive: true, force: true })
  await close()
  const afterNormalExit = scanHome('afterNormalExitFinal')
  scenarios.p55 = {
    ok:
      negativeDetected &&
      afterNormalExit.length === 0 &&
      Object.values(scanStates).every((state) => state.hits.length === 0),
    negativeDetected,
    afterNormalExit,
    scans: scanStates,
  }
  result.ok = Object.values(scenarios).every((scenario) => scenario.ok === true)
}

try {
  await main()
} catch (error) {
  result.error = error instanceof Error ? error.stack ?? error.message : String(error)
  result.ok = false
} finally {
  await close()
  mock.close()
  try {
    harness.cleanup()
  } catch {
    /* ignore */
  }
}

const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0
    ? process.argv[outIndex + 1]
    : join('..', 'Nioma-doc', 'research', 'data-security', 'round22', 'raw', 'electron-e2e-round22.json')
const text = JSON.stringify(result, null, 2)
if (outPath) {
  mkdirSync(join(outPath, '..'), { recursive: true })
  writeFileSync(outPath, `${text}\n`, 'utf8')
}
process.stdout.write(`${text}\n`)
process.exit(result.ok ? 0 : 1)
