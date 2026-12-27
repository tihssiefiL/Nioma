/**
 * 第二十五轮：真实 Electron 双安装业务验收（A -> 加密后台导出 -> B 后台恢复）。
 *
 * 场景编号延续 round23（P56–P61）：P62–P69。
 * 覆盖：A 多轮 Agent 会话、文件新增/修改、fork、rewind/历史分支、上下文压缩、
 * 子 Agent、任务/待办/记忆/附件/定时任务、外部引用；B 通过真实主进程的
 * utilityProcess 后台恢复、历史数据可查看、默认不继承项目根与 linkedRoots 授权、
 * 真实 IPC 重新绑定与逐项授权、撤销预览/冲突检测/删除文件恢复、Pi 上下文继续、
 * 子 Agent 关系、搜索索引、定时任务暂停/确认恢复、重启后继续验证。
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment, createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { EncryptedPiTranscriptStore } from '../apps/desktop/src/main/storage/pi-session-encryption'

const ACCOUNT = 'nioma-encryption-experiment'
const PASSPHRASE = 'r25-cross-install-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const MARKERS = {
  project: `R25_PROJECT_${TOKEN}`,
  mainTitle: `R25_MAIN_${TOKEN}`,
  secondTitle: `R25_SECOND_${TOKEN}`,
  existingOriginal: `R25_EXISTING_ORIGINAL_${TOKEN}`,
  existingAgent: `R25_EXISTING_AGENT_${TOKEN}`,
  addedAgent: `R25_ADDED_AGENT_${TOKEN}`,
  deletedOriginal: `R25_DELETED_ORIGINAL_${TOKEN}`,
  deletedAgent: `R25_DELETED_AGENT_${TOKEN}`,
  turn1: `R25_TURN1_${TOKEN}`,
  turn2: `R25_TURN2_${TOKEN}`,
  turn3: `R25_TURN3_${TOKEN}`,
  turn4: `R25_DELEGATE_${TOKEN}`,
  childTask: `R25_CHILD_TASK_${TOKEN}`,
  childAnswer: `R25_CHILD_ANSWER_${TOKEN}`,
  delegateDone: `R25_DELEGATE_DONE_${TOKEN}`,
  forkContinue: `R25_FORK_CONTINUE_${TOKEN}`,
  forkAnswer: `R25_FORK_ANSWER_${TOKEN}`,
  rewindContinue: `R25_REWIND_CONTINUE_${TOKEN}`,
  secondTurnPrefix: `R25_COMPACT_TURN_${TOKEN}`,
  compactSummary: `R25_COMPACT_SUMMARY_${TOKEN}`,
  afterRebindTurn: `R25_AFTER_REBIND_${TOKEN}`,
  afterRebindAnswer: `R25_AFTER_REBIND_ANSWER_${TOKEN}`,
  afterRestartTurn: `R25_AFTER_RESTART_${TOKEN}`,
  afterRestartAnswer: `R25_AFTER_RESTART_ANSWER_${TOKEN}`,
  task: `R25_TASK_${TOKEN}`,
  todo: `R25_TODO_${TOKEN}`,
  memory: `R25_MEMORY_${TOKEN}`,
  attachment: `R25_ATTACH_${TOKEN}`,
  schedule: `R25_SCHEDULE_${TOKEN}`,
  linkedReadFile: `R25_LINK_READ_FILE_${TOKEN}`,
  linkedWriteFile: `R25_LINK_WRITE_FILE_${TOKEN}`,
  linkedDeniedFile: `R25_LINK_DENIED_FILE_${TOKEN}`,
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

interface MockRequestRecord {
  call: number
  model: string
  userText: string
  lastRole: string
  messagesText: string
  isSummary: boolean
}

interface MockServer {
  url: string
  requests: MockRequestRecord[]
  close(): void
}

async function startMock(): Promise<MockServer> {
  const requests: MockRequestRecord[] = []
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
      let body: { messages?: Array<{ role?: string; content?: unknown }> } = {}
      try {
        body = JSON.parse(raw) as typeof body
      } catch {
        /* ignore */
      }
      const messages = Array.isArray(body.messages) ? body.messages : []
      const textOf = (content: unknown): string => {
        if (typeof content === 'string') return content
        if (Array.isArray(content)) {
          return content
            .map((part) => {
              if (typeof part === 'string') return part
              if (part && typeof part === 'object' && 'text' in part) {
                const text = (part as { text?: unknown }).text
                return typeof text === 'string' ? text : ''
              }
              return ''
            })
            .join('\n')
        }
        return ''
      }
      const last = messages[messages.length - 1]
      const lastRole = String(last?.role ?? '')
      const lastIsTool = lastRole === 'tool'
      let userText = ''
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          userText = textOf(messages[i]!.content)
          break
        }
      }
      const toolResultText = messages
        .filter((m) => m.role === 'tool')
        .map((m) => textOf(m.content))
        .join('\n')
      const isSummary =
        raw.includes('context summarization assistant') || raw.includes('<conversation>')
      const call = ++calls
      const model = typeof (body as { model?: unknown }).model === 'string'
        ? String((body as { model?: string }).model)
        : 'placeholder-model'
      requests.push({
        call,
        model,
        userText: userText.slice(0, 2000),
        lastRole,
        messagesText: JSON.stringify(messages),
        isSummary,
      })
      const write = (line: string): void => {
        if (!res.writableEnded) res.write(line)
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        write(
          `data: ${JSON.stringify({
            id: `chatcmpl-r25-${call}`,
            model,
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
              : {}),
          })}\n\n`,
        )
      }
      const finishText = (text: string): void => {
        chunk({ role: 'assistant', reasoning_content: `思考 ${MARKERS.mainTitle}` })
        chunk({ content: text })
        chunk({}, 'stop')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      const toolCall = (id: string, name: string, args: Record<string, unknown>): void => {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (isSummary) {
        finishText(`${MARKERS.compactSummary} 压缩摘要：保留关键决策、文件改动与当前分支上下文。`)
        return
      }
      if (lastIsTool) {
        if (userText.includes(MARKERS.turn4)) {
          finishText(`${MARKERS.delegateDone}`)
          return
        }
        finishText(`R25_TURN_DONE ${userText.slice(0, 60)} ${toolResultText.slice(0, 60)}`)
        return
      }
      if (userText.includes(MARKERS.childTask)) {
        finishText(MARKERS.childAnswer)
        return
      }
      if (userText.includes('R25_WRITE_EXISTING')) {
        toolCall(`call_write_existing_${call}`, 'write', {
          path: 'existing.txt',
          content: `${MARKERS.existingAgent}\n`,
        })
        return
      }
      if (userText.includes('R25_WRITE_ADDED')) {
        toolCall(`call_write_added_${call}`, 'write', {
          path: 'added.txt',
          content: `${MARKERS.addedAgent}\n`,
        })
        return
      }
      if (userText.includes('R25_WRITE_DELETE_PREP')) {
        toolCall(`call_write_deleted_${call}`, 'write', {
          path: 'deleted-later.txt',
          content: `${MARKERS.deletedAgent}\n`,
        })
        return
      }
      if (userText.includes(MARKERS.turn4)) {
        toolCall(`call_delegate_${call}`, 'delegate_agent', {
          task: `${MARKERS.childTask} 请只回复子任务结论`,
          role: 'general',
          title: 'R25_CHILD',
        })
        return
      }
      if (userText.includes(MARKERS.forkContinue)) {
        finishText(MARKERS.forkAnswer)
        return
      }
      if (userText.includes(MARKERS.afterRebindTurn)) {
        finishText(MARKERS.afterRebindAnswer)
        return
      }
      if (userText.includes(MARKERS.afterRestartTurn)) {
        finishText(MARKERS.afterRestartAnswer)
        return
      }
      if (userText.includes(MARKERS.rewindContinue)) {
        finishText(`R25_REWIND_ANSWER ${MARKERS.rewindContinue}`)
        return
      }
      finishText(`R25_ANSWER ${userText.slice(0, 80)}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
}

function providerFor(root: string, keyHex: string): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
}

function configureExperiment(harness: Harness, keyHex: string): void {
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyHex
}

function seedMinimal(harness: Harness, keyHex: string): { projectId: string; sessionId: string } {
  const root = join(harness.home, 'encrypted-experiment')
  const provider = providerFor(root, keyHex)
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider })
  const store = bundle.projectStoreFactory(harness.home)
  const project = store.createProject({ name: 'R25_BOOTSTRAP', root: harness.project })
  const session = store.createSession({
    projectId: project.id,
    id: 'r25-bootstrap',
    title: 'R25_BOOTSTRAP',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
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
  return { projectId: project.id, sessionId: session.id }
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
        let buffer: Buffer
        try {
          buffer = readFileSync(full)
        } catch {
          continue
        }
        if (markers.some((m) => buffer.includes(Buffer.from(m)) || name.includes(m))) {
          hits.push(relative(root, full))
        }
      }
    }
  }
  walk(root)
  return hits.sort()
}

type Page = Awaited<ReturnType<Harness['launch']>>['page']
type Snapshot = {
  taskId: string
  status: string
  phase: string
  error?: { code: string; message: string }
  result?: Record<string, unknown>
}

async function waitTask(page: Page, taskId: string, timeoutMs = 60_000): Promise<Snapshot> {
  const deadline = Date.now() + timeoutMs
  let last: Snapshot | null = null
  while (Date.now() < deadline) {
    last = (await page.evaluate(
      async (id) => (window as any).nioma.backupTask.status(id),
      taskId,
    )) as Snapshot | null
    if (last && ['succeeded', 'failed', 'canceled'].includes(last.status)) return last
    await sleep(40)
  }
  throw new Error(`等待后台任务超时：${JSON.stringify(last)}`)
}

async function runTurn(page: Page, sessionId: string, prompt: string, timeoutMs = 60_000): Promise<Record<string, any>> {
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: sessionId, input: prompt },
  )
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const turns = (await page.evaluate(
      async (id) => (window as any).nioma.session.history(id),
      sessionId,
    )) as Array<Record<string, any>>
    const match = [...turns].reverse().find((t) => String(t.input ?? '') === prompt)
    if (match && ['done', 'failed', 'stopped', 'interrupted'].includes(String(match.status ?? ''))) {
      return match
    }
    await sleep(150)
  }
  throw new Error(`等待轮次结束超时：${prompt.slice(0, 80)}`)
}

const result: Record<string, unknown> = { ok: false, scenarios: {}, markers: MARKERS }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>

async function main(): Promise<void> {
  const mock = await startMock()
  const keyA = randomBytes(32).toString('hex')
  const keyB = randomBytes(32).toString('hex')
  const harnessA: Harness = prepareHarness({
    prefix: 'e2e-r25-a',
    noCredentials: true,
    ready: { selector: '.composer-send' },
    projectFiles: {
      'existing.txt': `${MARKERS.existingOriginal}\n`,
      'deleted-later.txt': `${MARKERS.deletedOriginal}\n`,
      'linked-read.txt': `${MARKERS.linkedReadFile}\n`,
    },
  })
  configureExperiment(harnessA, keyA)
  applyMockChannel(harnessA.home, mock.url)
  mkdirSync(join(harnessA.home, 'pi'), { recursive: true })
  writeFileSync(
    join(harnessA.home, 'pi', 'settings.json'),
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
      retry: { enabled: false },
    }),
  )
  rmSync(join(harnessA.home, 'projects.json'), { force: true })
  const seededA = resolveEncryptedStorageExperiment({
    env: harnessA.env,
    configDir: harnessA.home,
  })
  if (!seededA.enabled || !seededA.projectStoreFactory || !seededA.rootDir) {
    throw new Error(`安装 A 加密初始化失败：${seededA.reason ?? 'unknown'}`)
  }
  const rootA = seededA.rootDir
  const storeA = seededA.projectStoreFactory(harnessA.home)
  const projectA = storeA.createProject({ name: MARKERS.project, root: harnessA.project })
  const mainSession = storeA.createSession({
    projectId: projectA.id,
    id: 'r25-main',
    title: MARKERS.mainTitle,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const secondSession = storeA.createSession({
    projectId: projectA.id,
    id: 'r25-second',
    title: MARKERS.secondTitle,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  seededA.storage?.close?.()
  writeFileSync(
    join(harnessA.home, 'ui.json'),
    JSON.stringify({
      theme: 'dark',
      selection: { mode: 'agent', projectId: projectA.id, sessionId: mainSession.id },
    }),
  )
  // 外部引用目录（位于隔离 home 内，非项目根）
  const linkedReadDir = join(harnessA.home, 'linked-read')
  const linkedWriteDir = join(harnessA.home, 'linked-write')
  const linkedDeniedDir = join(harnessA.home, 'linked-denied')
  mkdirSync(linkedReadDir, { recursive: true })
  mkdirSync(linkedWriteDir, { recursive: true })
  mkdirSync(linkedDeniedDir, { recursive: true })
  writeFileSync(join(linkedReadDir, 'ref.txt'), `${MARKERS.linkedReadFile}\n`)
  writeFileSync(join(linkedWriteDir, 'ref.txt'), `${MARKERS.linkedWriteFile}\n`)
  writeFileSync(join(linkedDeniedDir, 'ref.txt'), `${MARKERS.linkedDeniedFile}\n`)

  const harnessB: Harness = prepareHarness({
    prefix: 'e2e-r25-b',
    noCredentials: true,
    ready: { selector: '.composer-send' },
  })
  configureExperiment(harnessB, keyB)
  const archiveA = join(harnessA.home, 'r25-cross.niomabak')
  const archiveB = join(harnessB.home, 'r25-cross.niomabak')

  let appA: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let appB: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  const state: Record<string, any> = {}
  try {
    // ============================================================ A 安装业务流程
    const launchA = await harnessA.launch()
    appA = launchA.app
    const pageA = launchA.page
    const channelInfo = await pageA.evaluate(
      async (ids: string[]) => {
        const win = window as any
        const channels = await win.nioma.channels.list()
        const first = channels[0]
        if (!first) throw new Error('mock 渠道未配置')
        for (const id of ids) {
          await win.nioma.session.setChannel(id, first.id, first.models?.[0])
          await win.nioma.agent.setAutoMode(id, true).catch(() => false)
        }
        return { id: first.id, model: first.models?.[0] ?? null }
      },
      [mainSession.id, secondSession.id],
    )

    // 添加外部引用（只读/写/稍后拒绝）
    const addedLinks = await pageA.evaluate(
      async (input: { projectId: string; dirs: string[] }) => {
        const win = window as any
        const one = await win.nioma.projects.addLinks(input.projectId, [input.dirs[0]], 'read')
        const two = await win.nioma.projects.addLinks(input.projectId, [input.dirs[1]], 'write')
        const three = await win.nioma.projects.addLinks(input.projectId, [input.dirs[2]], 'read')
        return three.linkedRoots as Array<Record<string, any>>
      },
      { projectId: projectA.id, dirs: [linkedReadDir, linkedWriteDir, linkedDeniedDir] },
    )
    const linkRead = addedLinks.find((l) => l.path === linkedReadDir) ?? addedLinks.find((l) => String(l.path).endsWith('linked-read'))!
    const linkWrite = addedLinks.find((l) => l.path === linkedWriteDir) ?? addedLinks.find((l) => String(l.path).endsWith('linked-write'))!
    const linkDenied = addedLinks.find((l) => l.path === linkedDeniedDir) ?? addedLinks.find((l) => String(l.path).endsWith('linked-denied'))!
    // 创建多轮 Agent 会话（主会话 + 第二会话）
    const turn1 = await runTurn(pageA, mainSession.id, `${MARKERS.turn1} R25_WRITE_EXISTING`)
    const turn2 = await runTurn(pageA, mainSession.id, `${MARKERS.turn2} R25_WRITE_ADDED`)
    const turn3 = await runTurn(pageA, mainSession.id, `${MARKERS.turn3} R25_WRITE_DELETE_PREP`)
    const turn4 = await runTurn(pageA, mainSession.id, `${MARKERS.turn4} R25_DELEGATE_ACTION`)
    const sessionsAfterDelegate = (await pageA.evaluate(
      async () => (window as any).nioma.session.list(),
    )) as Array<Record<string, any>>
    for (let i = 1; i <= 4; i += 1) {
      await runTurn(
        pageA,
        secondSession.id,
        `${MARKERS.secondTurnPrefix}_${i} ` + '压缩历史业务内容'.repeat(80) + ` TURN_${i}`,
      )
    }
    // fork 与历史分支：从 t1 分叉并继续
    const forkedSession = await pageA.evaluate(
      async (input: { sessionId: string; turnId: string }) => {
        return (await (window as any).nioma.session.fork(input)) as Record<string, any>
      },
      { sessionId: mainSession.id, turnId: turn1.id },
    )
    await pageA.evaluate(
      async (id: string) => {
        await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
      },
      String(forkedSession.id),
    )
    await runTurn(pageA, String(forkedSession.id), `${MARKERS.forkContinue} R25_FORK_CONTINUE`)
    // rewind 当前分支到 t2（t2/t3/t4 进入历史分支），并继续新分支
    const rewind = await pageA.evaluate(
      async (input: { sessionId: string; turnId: string }) => {
        return (await (window as any).nioma.session.rewind(input)) as Record<string, any>
      },
      { sessionId: mainSession.id, turnId: turn2.id },
    )
    await runTurn(pageA, mainSession.id, `${MARKERS.rewindContinue} R25_REWIND_CONTINUE`)
    // 上下文压缩（第二会话）：等待压缩摘要请求并确认加密 Pi transcript 写入 compaction
    const summaryBefore = mock.requests.filter((r) => r.isSummary).length
    const compactAccepted = await pageA.evaluate(
      async (id: string) => (await (window as any).nioma.agent.compact(id)) as Record<string, any>,
      secondSession.id,
    )
    const compactDeadline = Date.now() + 30_000
    let transcriptHasCompaction = false
    while (Date.now() < compactDeadline) {
      try {
        const provider = providerFor(rootA, keyA)
        const store = new EncryptedPiTranscriptStore({ rootDir: rootA, provider })
        const loaded = store.readTranscript(secondSession.id)
        if (loaded?.entries.some((entry) => (entry as { type?: string }).type === 'compaction')) {
          transcriptHasCompaction = true
          break
        }
      } catch {
        /* 正在写入时稍后重试 */
      }
      await sleep(250)
    }
    const summaryAfter = mock.requests.filter((r) => r.isSummary).length
    // 任务、待办、记忆、附件、定时任务
    const createdA = await pageA.evaluate(
      async (input: { projectId: string; sessionId: string; markers: typeof MARKERS }) => {
        const win = window as any
        const attachment = await win.nioma.attachments.createText(
          input.sessionId,
          `# ${input.markers.attachment}\n恢复后仍可预览`,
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
        const schedule = await win.nioma.schedule.create({
          title: input.markers.schedule,
          projectId: input.projectId,
          prompt: input.markers.schedule,
          kind: 'interval',
          intervalMinutes: 30,
          output: 'session',
        })
        const sessions = await win.nioma.session.list()
        return {
          attachmentId: attachment.id,
          todoId: todo.id,
          taskId: task[0]?.id ?? '',
          memoryId: memory.id,
          scheduleId: schedule.id,
          sessions,
        }
      },
      { projectId: projectA.id, sessionId: mainSession.id, markers: MARKERS },
    )
    const childSession = sessionsAfterDelegate.find(
      (s) => s.parentSessionId === mainSession.id && s.origin === 'child',
    )
    const sessionsAtEnd = createdA.sessions as Array<Record<string, any>>
    const changesBefore = await pageA.evaluate(
      async (id: string) => (window as any).nioma.session.changeHistory(id),
      mainSession.id,
    )
    const recordedPaths: Record<string, string> = {}
    for (const entry of changesBefore as Array<Record<string, any>>) {
      for (const change of entry.turn?.changes ?? []) {
        const base = String(change.path).split('/').pop() ?? ''
        recordedPaths[base] = String(change.path)
      }
    }
    scenarios.p62_aBusiness = {
      ok:
        Boolean(forkedSession.id) &&
        rewind.dropped === 3 &&
        transcriptHasCompaction &&
        summaryAfter > summaryBefore &&
        Boolean(childSession?.id) &&
        existsSync(join(harnessA.project, 'added.txt')) &&
        readFileSync(join(harnessA.project, 'existing.txt'), 'utf8').includes(MARKERS.existingAgent) &&
        readFileSync(join(harnessA.project, 'deleted-later.txt'), 'utf8').includes(MARKERS.deletedAgent) &&
        (changesBefore as Array<Record<string, any>>).some((entry) => entry.hidden === true),
      turn1Id: turn1.id,
      turn2Id: turn2.id,
      turn3Id: turn3.id,
      turn4Id: turn4.id,
      turnStatuses: [turn1.status, turn2.status, turn3.status, turn4.status],
      turn4Steps: (turn4.steps as Array<{ name?: string }>).map((s) => s.name),
      turn4Text: String(turn4.text ?? '').slice(0, 200),
      sessionCount: (createdA.sessions as unknown[]).length,
      sessionIds: sessionsAtEnd.map((s) => ({ id: s.id, parent: s.parentSessionId ?? null, origin: s.origin ?? null })),
      sessionsAfterDelegate: sessionsAfterDelegate.map((s) => ({ id: s.id, parent: s.parentSessionId ?? null, origin: s.origin ?? null })),
      recordedPaths,
      mockCalls: mock.requests.length,
      channelInfo,
      files: {
        added: existsSync(join(harnessA.project, 'added.txt')),
        existing: readFileSync(join(harnessA.project, 'existing.txt'), 'utf8'),
        deleted: readFileSync(join(harnessA.project, 'deleted-later.txt'), 'utf8'),
      },
      forkId: String(forkedSession.id),
      childSessionId: childSession?.id ?? null,
      childParentId: childSession?.parentSessionId ?? null,
      rewindDropped: rewind.dropped,
      compactAccepted: compactAccepted.accepted === true,
      transcriptHasCompaction,
      summaryRequests: summaryAfter - summaryBefore,
      scheduleId: createdA.scheduleId,
      attachmentId: createdA.attachmentId,
      linkReadId: linkRead.id,
      linkWriteId: linkWrite.id,
      linkDeniedId: linkDenied.id,
    }
    state.turn1Id = turn1.id
    state.turn2Id = turn2.id
    state.turn3Id = turn3.id
    state.forkId = String(forkedSession.id)
    state.childId = childSession?.id ?? ''
    state.scheduleId = createdA.scheduleId
    state.attachmentId = createdA.attachmentId
    state.linkReadId = linkRead.id
    state.linkWriteId = linkWrite.id
    state.linkDeniedId = linkDenied.id
    state.recordedPaths = recordedPaths

    // 导出：真实后台任务（A 安装主进程 + utilityProcess）
    const exportStarted = (await pageA.evaluate(
      async (input: Record<string, unknown>) => (window as any).nioma.backupTask.start(input),
      {
        kind: 'export',
        rootDir: rootA,
        archiveFile: archiveA,
        passphrase: PASSPHRASE,
      },
    )) as Snapshot
    const exportDone = await waitTask(pageA, exportStarted.taskId, 60_000)
    scenarios.p63_aEncryptedExport = {
      ok: exportDone.status === 'succeeded' && existsSync(archiveA),
      status: exportDone.status,
      result: exportDone.result,
    }
    await appA.close().catch(() => undefined)
    appA = null

    // ============================================================ B 安装：后台恢复
    copyFileSync(archiveA, archiveB)
    seedMinimal(harnessB, keyB)
    // 渠道配置属于环境/凭据数据，不随备份恢复；测试夹具显式为安装 B 配置同一个 mock 渠道。
    copyFileSync(join(harnessA.home, 'channels.json'), join(harnessB.home, 'channels.json'))
    applyMockChannel(harnessB.home, mock.url)
    mkdirSync(join(harnessB.home, 'pi'), { recursive: true })
    writeFileSync(
      join(harnessB.home, 'pi', 'settings.json'),
      JSON.stringify({
        compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
        retry: { enabled: false },
      }),
    )
    const launchB0 = await harnessB.launch()
    appB = launchB0.app
    let pageB = launchB0.page
    const targetRootB = join(harnessB.home, 'encrypted-restored')
    const restoreStarted = (await pageB.evaluate(
      async (input: Record<string, unknown>) => (window as any).nioma.backupTask.start(input),
      {
        kind: 'restore',
        rootDir: targetRootB,
        archiveFile: archiveB,
        passphrase: PASSPHRASE,
      },
    )) as Snapshot
    const restoreDone = await waitTask(pageB, restoreStarted.taskId, 60_000)
    await appB.close().catch(() => undefined)
    appB = null
    rmSync(join(harnessB.home, 'encrypted-experiment'), { recursive: true, force: true })
    renameSync(targetRootB, join(harnessB.home, 'encrypted-experiment'))

    const launchB = await harnessB.launch()
    appB = launchB.app
    pageB = launchB.page
    const rootB = join(harnessB.home, 'encrypted-experiment')
    const beforeRebind = await pageB.evaluate(
      async (input: { projectId: string; sessionId: string; linkRead: string }) => {
        const win = window as any
        const projects = await win.nioma.projects.list()
        const sessions = await win.nioma.session.list()
        const history = await win.nioma.session.history(input.sessionId)
        const changes = await win.nioma.session.changeHistory(input.sessionId)
        const tasks = await win.nioma.session.tasks.list(input.sessionId)
        const todos = await win.nioma.session.todos.list(input.sessionId)
        const memory = await win.nioma.memory.list(input.sessionId)
        const attachments = await win.nioma.attachments.list(input.sessionId)
        const preview = await win.nioma.attachments.preview(input.sessionId, input.attachmentId)
        const schedules = await win.nioma.schedule.list()
        let treeError = ''
        try {
          await win.nioma.files.tree(input.projectId)
        } catch (error) {
          treeError = String((error as Error).message ?? error)
        }
        let readLinkedError = ''
        try {
          await win.nioma.files.read(input.projectId, input.linkRead)
        } catch (error) {
          readLinkedError = String((error as Error).message ?? error)
        }
        let sendError = ''
        try {
          await win.nioma.agent.send('blocked before rebind', input.sessionId, [], [])
        } catch (error) {
          sendError = String((error as Error).message ?? error)
        }
        let scheduleEnableError = ''
        try {
          await win.nioma.schedule.update(input.scheduleId, { enabled: true })
        } catch (error) {
          scheduleEnableError = String((error as Error).message ?? error)
        }
        return {
          projects,
          sessions,
          history,
          changes,
          tasks,
          todos,
          memory,
          attachments: attachments.length,
          previewText: preview?.text ?? '',
          schedules,
          treeError,
          readLinkedError,
          sendError,
          scheduleEnableError,
        }
      },
      {
        projectId: projectA.id,
        sessionId: mainSession.id,
        linkRead: join(linkRead.path, 'ref.txt'),
        attachmentId: state.attachmentId,
        scheduleId: state.scheduleId,
      } as any,
    )
    const restoredProject = (beforeRebind.projects as Array<Record<string, any>>).find(
      (p) => p.id === projectA.id,
    )
    const restoredSessions = beforeRebind.sessions as Array<Record<string, any>>
    scenarios.p64_bRestoreAndDefaultNoGrant = {
      ok:
        restoreDone.status === 'succeeded' &&
        restoredProject?.workspaceBinding?.status === 'requires-rebind' &&
        restoredProject?.linkedRoots?.every((l: any) => l.authorizationPending === true) &&
        restoredSessions.some((s) => s.id === mainSession.id) &&
        restoredSessions.some((s) => s.id === secondSession.id) &&
        restoredSessions.some((s) => s.id === state.forkId && s.parentSessionId === mainSession.id) &&
        restoredSessions.some((s) => s.id === state.childId && s.origin === 'child' && s.parentSessionId === mainSession.id) &&
        JSON.stringify(beforeRebind.tasks).includes(MARKERS.task) &&
        JSON.stringify(beforeRebind.todos).includes(MARKERS.todo) &&
        JSON.stringify(beforeRebind.memory).includes(MARKERS.memory) &&
        beforeRebind.previewText.includes(MARKERS.attachment) &&
        (beforeRebind.changes as Array<Record<string, any>>).some((entry) => entry.hidden === true) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(beforeRebind.treeError) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(beforeRebind.readLinkedError) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(beforeRebind.sendError) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(beforeRebind.scheduleEnableError) &&
        !(beforeRebind.schedules as Array<Record<string, any>>).find((s) => s.id === state.scheduleId)?.enabled &&
        (beforeRebind.schedules as Array<Record<string, any>>).find((s) => s.id === state.scheduleId)?.authorizationRequired === 'workspace-reauth',
      restoreStatus: restoreDone.status,
      projectBinding: restoredProject?.workspaceBinding?.status,
      linkedPending: restoredProject?.linkedRoots?.map((l: any) => l.authorizationPending),
      sessions: restoredSessions.map((s) => ({ id: s.id, origin: s.origin ?? null, parent: s.parentSessionId ?? null })),
      treeError: beforeRebind.treeError,
      readLinkedError: beforeRebind.readLinkedError,
      sendError: beforeRebind.sendError,
      scheduleEnableError: beforeRebind.scheduleEnableError,
      schedules: beforeRebind.schedules,
    }

    // 重新绑定项目根 + 外部引用逐项重新授权/拒绝
    const afterRebind = await pageB.evaluate(
      async (input: {
        projectId: string
        linkReadId: string
        linkWriteId: string
        linkDeniedId: string
        scheduleId: string
        linkReadPath: string
        linkWritePath: string
        linkDeniedPath: string
      }) => {
        const win = window as any
        const rebound = await win.nioma.projects.rebindWorkspace(input.projectId, {
          useOriginal: true,
          mode: 'write',
        })
        let linkedBeforeAuth = ''
        try {
          await win.nioma.files.read(input.projectId, input.linkReadPath)
        } catch (error) {
          linkedBeforeAuth = String((error as Error).message ?? error)
        }
        const readAuthorized = await win.nioma.projects.authorizeLink(
          input.projectId,
          input.linkReadId,
          'read',
        )
        const writeAuthorized = await win.nioma.projects.authorizeLink(
          input.projectId,
          input.linkWriteId,
          'write',
        )
        const denied = await win.nioma.projects.denyLink(input.projectId, input.linkDeniedId)
        const tree = await win.nioma.files.tree(input.projectId)
        const readLinked = await win.nioma.files.read(input.projectId, input.linkReadPath)
        const readWriteLinked = await win.nioma.files.read(input.projectId, input.linkWritePath)
        let deniedError = ''
        try {
          await win.nioma.files.read(input.projectId, input.linkDeniedPath)
        } catch (error) {
          deniedError = String((error as Error).message ?? error)
        }
        const scheduleEnabled = await win.nioma.schedule.update(input.scheduleId, { enabled: true })
        return {
          rebound,
          readAuthorized,
          writeAuthorized,
          denied,
          linkedBeforeAuth,
          tree,
          readLinkedText: readLinked?.content ?? '',
          readWriteLinkedText: readWriteLinked?.content ?? '',
          deniedError,
          scheduleEnabled,
        }
      },
      {
        projectId: projectA.id,
        linkReadId: state.linkReadId,
        linkWriteId: state.linkWriteId,
        linkDeniedId: state.linkDeniedId,
        scheduleId: state.scheduleId,
        linkReadPath: join(linkRead.path, 'ref.txt'),
        linkWritePath: join(linkWrite.path, 'ref.txt'),
        linkDeniedPath: join(linkDenied.path, 'ref.txt'),
      },
    )
    const pendingLinkNode = JSON.stringify(afterRebind.tree).includes('"linkAuthorizationPending":true')
    scenarios.p65_bRebindAndLinkedRoots = {
      ok:
        afterRebind.rebound.workspaceBinding?.status === 'active' &&
        /WORKSPACE_REAUTH_REQUIRED/.test(afterRebind.linkedBeforeAuth) &&
        afterRebind.readLinkedText.includes(MARKERS.linkedReadFile) &&
        afterRebind.readWriteLinkedText.includes(MARKERS.linkedWriteFile) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(afterRebind.deniedError) &&
        pendingLinkNode &&
        afterRebind.scheduleEnabled.enabled === true &&
        afterRebind.scheduleEnabled.authorizationRequired === undefined,
      reboundStatus: afterRebind.rebound.workspaceBinding?.status,
      linkedBeforeAuth: afterRebind.linkedBeforeAuth,
      readLinkedOk: afterRebind.readLinkedText.includes(MARKERS.linkedReadFile),
      writeLinkedOk: afterRebind.readWriteLinkedText.includes(MARKERS.linkedWriteFile),
      deniedError: afterRebind.deniedError,
      pendingLinkNode,
      scheduleAfterEnable: {
        enabled: afterRebind.scheduleEnabled.enabled,
        authorizationRequired: afterRebind.scheduleEnabled.authorizationRequired ?? null,
        nextRunAt: afterRebind.scheduleEnabled.nextRunAt,
      },
    }

    // 撤销预览 / 冲突检测 / 删除文件恢复 / 新增文件撤销
    const newPreview = await pageB.evaluate(
      async (input: { sessionId: string; turnId: string; path: string }) => {
        const win = window as any
        const preview = await win.nioma.session.revertPreview(input.sessionId, input.turnId, input.path)
        const reverted = await win.nioma.session.revert(input.sessionId, input.turnId, input.path)
        return { preview, reverted }
      },
      {
        sessionId: mainSession.id,
        turnId: state.turn2Id,
        path: state.recordedPaths['added.txt'] ?? join(harnessA.project, 'added.txt'),
      },
    )
    // 冲突检测 + 显式覆盖恢复
    writeFileSync(join(harnessA.project, 'existing.txt'), `USER_EDITED_${TOKEN}\n`)
    const conflictRun = await pageB.evaluate(
      async (input: { sessionId: string; turnId: string; path: string }) => {
        const win = window as any
        const preview = await win.nioma.session.revertPreview(input.sessionId, input.turnId, input.path)
        const abort = await win.nioma.session.revert(input.sessionId, input.turnId, input.path, {
          strategy: 'abort',
        })
        const overwrite = await win.nioma.session.revert(input.sessionId, input.turnId, input.path, {
          strategy: 'overwrite',
        })
        return { preview, abort, overwrite }
      },
      {
        sessionId: mainSession.id,
        turnId: state.turn1Id,
        path: state.recordedPaths['existing.txt'] ?? join(harnessA.project, 'existing.txt'),
      },
    )
    // 删除文件撤销：用户删除磁盘文件后，预览明确缺失冲突，显式覆盖从备份恢复
    rmSync(join(harnessA.project, 'deleted-later.txt'), { force: true })
    const deletedRun = await pageB.evaluate(
      async (input: { sessionId: string; turnId: string; path: string }) => {
        const win = window as any
        const preview = await win.nioma.session.revertPreview(input.sessionId, input.turnId, input.path)
        const reverted = await win.nioma.session.revert(input.sessionId, input.turnId, input.path, {
          strategy: 'overwrite',
        })
        return { preview, reverted }
      },
      {
        sessionId: mainSession.id,
        turnId: state.turn3Id,
        path: state.recordedPaths['deleted-later.txt'] ?? join(harnessA.project, 'deleted-later.txt'),
      },
    )
    const existingAfterConflict = readFileSync(join(harnessA.project, 'existing.txt'), 'utf8')
    const deletedAfterRevert = readFileSync(join(harnessA.project, 'deleted-later.txt'), 'utf8')
    scenarios.p66_bRevertConflictDeleted = {
      ok:
        newPreview.preview.files[0]?.action === 'delete' &&
        newPreview.preview.files[0]?.status === 'clean' &&
        newPreview.reverted.status === 'reverted' &&
        !existsSync(join(harnessA.project, 'added.txt')) &&
        conflictRun.preview.files[0]?.status === 'conflict' &&
        conflictRun.preview.files[0]?.reason === 'modified' &&
        conflictRun.abort.status === 'conflict' &&
        conflictRun.overwrite.status === 'reverted' &&
        existingAfterConflict.includes(MARKERS.existingOriginal) &&
        deletedRun.preview.files[0]?.status === 'conflict' &&
        deletedRun.preview.files[0]?.reason === 'missing' &&
        deletedRun.reverted.status === 'reverted' &&
        deletedAfterRevert.includes(MARKERS.deletedOriginal),
      newPreviewStatus: newPreview.preview.files[0]?.status ?? null,
      newPreviewAction: newPreview.preview.files[0]?.action ?? null,
      newRevertStatus: newPreview.reverted.status,
      conflictPreviewStatus: conflictRun.preview.files[0]?.status ?? null,
      conflictPreviewReason: conflictRun.preview.files[0]?.reason ?? null,
      conflictAbortStatus: conflictRun.abort.status,
      conflictOverwriteStatus: conflictRun.overwrite.status,
      deletedPreviewStatus: deletedRun.preview.files[0]?.status ?? null,
      deletedPreviewReason: deletedRun.preview.files[0]?.reason ?? null,
      deletedRevertStatus: deletedRun.reverted.status,
      existingRestored: existingAfterConflict.includes(MARKERS.existingOriginal),
      deletedRestored: deletedAfterRevert.includes(MARKERS.deletedOriginal),
    }

    // Pi 上下文继续 + 重启后验证（简化放置：发送继续对话并检查模型请求携带历史）
    await pageB.evaluate(
      async (id: string) => {
        await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
      },
      mainSession.id,
    )
    const requestCountBefore = mock.requests.length
    await runTurn(pageB, mainSession.id, `${MARKERS.afterRebindTurn} R25_AFTER_REBIND`)
    const continueRequests = mock.requests.slice(requestCountBefore)
    const contextCarried = continueRequests.some((record) =>
      record.messagesText.includes(MARKERS.turn1) || record.messagesText.includes(MARKERS.rewindContinue),
    )
    let searchStatus: any = null
    for (let i = 0; i < 40; i += 1) {
      searchStatus = await pageB.evaluate(async () => (window as any).nioma.searchIndex.status())
      if ((searchStatus?.indexedSessions ?? 0) >= 1) break
      await sleep(250)
    }
    // Pi transcript 压缩记录跨安装保留
    const providerB = providerFor(rootB, keyB)
    const transcriptStoreB = new EncryptedPiTranscriptStore({ rootDir: rootB, provider: providerB })
    const compactTranscript = transcriptStoreB.readTranscript(secondSession.id)
    scenarios.p67_bContinueAndTranscript = {
      ok:
        contextCarried &&
        Boolean(compactTranscript?.entries.some((entry) => (entry as { type?: string }).type === 'compaction')) &&
        (searchStatus?.indexedSessions ?? 0) >= 1,
      contextCarried,
      searchStatus,
      compactEntries: compactTranscript?.entries.filter(
        (entry) => (entry as { type?: string }).type === 'compaction',
      ).length,
    }

    // 重启 B：绑定/逐项授权/历史/继续对话仍在
    await appB.close().catch(() => undefined)
    appB = null
    const relaunchB = await harnessB.launch()
    appB = relaunchB.app
    pageB = relaunchB.page
    await pageB.evaluate(
      async (id: string) => {
        await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
      },
      mainSession.id,
    )
    const restartRequestIndex = mock.requests.length
    await runTurn(pageB, mainSession.id, `${MARKERS.afterRestartTurn} R25_AFTER_RESTART`)
    const restartRequests = mock.requests.slice(restartRequestIndex)
    const restartContextCarried = restartRequests.some((record) =>
      record.messagesText.includes(MARKERS.afterRebindTurn) ||
      record.messagesText.includes(MARKERS.turn1),
    )
    const afterRestart = await pageB.evaluate(
      async (input: {
        projectId: string
        sessionId: string
        linkReadPath: string
        linkWritePath: string
        linkDeniedPath: string
        scheduleId: string
      }) => {
        const win = window as any
        const projects = await win.nioma.projects.list()
        const project = projects.find((p: any) => p.id === input.projectId)
        const readLinked = await win.nioma.files.read(input.projectId, input.linkReadPath)
        const readWriteLinked = await win.nioma.files.read(input.projectId, input.linkWritePath)
        let deniedError = ''
        try {
          await win.nioma.files.read(input.projectId, input.linkDeniedPath)
        } catch (error) {
          deniedError = String((error as Error).message ?? error)
        }
        const schedules = await win.nioma.schedule.list()
        const history = await win.nioma.session.history(input.sessionId)
        const changes = await win.nioma.session.changeHistory(input.sessionId)
        return {
          project,
          readLinkedText: readLinked?.content ?? '',
          readWriteLinkedText: readWriteLinked?.content ?? '',
          deniedError,
          schedules,
          history,
          changes,
        }
      },
      {
        projectId: projectA.id,
        sessionId: mainSession.id,
        linkReadPath: join(linkRead.path, 'ref.txt'),
        linkWritePath: join(linkWrite.path, 'ref.txt'),
        linkDeniedPath: join(linkDenied.path, 'ref.txt'),
        scheduleId: state.scheduleId,
      },
    )
    const restartedProject = (afterRestart.project as Record<string, any>) ?? {}
    scenarios.p68_bRestartContinue = {
      ok:
        restartedProject.workspaceBinding?.status === 'active' &&
        afterRestart.readLinkedText.includes(MARKERS.linkedReadFile) &&
        afterRestart.readWriteLinkedText.includes(MARKERS.linkedWriteFile) &&
        /WORKSPACE_REAUTH_REQUIRED/.test(afterRestart.deniedError) &&
        JSON.stringify(afterRestart.history).includes(MARKERS.afterRebindAnswer) &&
        JSON.stringify(afterRestart.history).includes(MARKERS.afterRestartAnswer) &&
        restartContextCarried &&
        JSON.stringify(afterRestart.changes).includes('"hidden":true') &&
        (afterRestart.schedules as Array<Record<string, any>>).find((s) => s.id === state.scheduleId)?.enabled === true,
      binding: restartedProject.workspaceBinding?.status ?? null,
      linkedOk:
        afterRestart.readLinkedText.includes(MARKERS.linkedReadFile) &&
        afterRestart.readWriteLinkedText.includes(MARKERS.linkedWriteFile),
      deniedError: afterRestart.deniedError,
      scheduleEnabled: (afterRestart.schedules as Array<Record<string, any>>).find(
        (s) => s.id === state.scheduleId,
      )?.enabled,
      restartContextCarried,
    }
    // 明文残留扫描（B 隔离 home，排除 mock 无关明文配置为空）
    scenarios.p69_bPlaintextScan = {
      ok: scanFiles(harnessB.home, Object.values(MARKERS)).length === 0,
      hits: scanFiles(harnessB.home, Object.values(MARKERS)),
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
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(result.ok ? 0 : 1)
}

await main()
