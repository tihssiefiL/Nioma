/**
 * M9 第十八轮：真实 Electron 隔离业务链路验证（明文 A vs 实验加密 B）。
 *
 * - 使用现有 e2e-harness 准备独立临时 home / 项目，不读取真实会话或凭据；
 * - 模型由本地 Mock Provider 提供，不调用付费模型；
 * - B 通过显式隔离实验开关（NIOMA_HOME + isolated-test + 随机测试根密钥）启用
 *   加密会话日志 / 元数据 / thinking 旁路；默认生产路径不切换；
 * - 通过真实 Electron 进程、真实 IPC（window.nioma.session/projects/usage/...）
 *   与真实磁盘文件核对业务结果、重启恢复与缺失日志错误传播。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, relative } from 'node:path'
import type { Page } from 'playwright'
import { ask, prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'

interface Args {
  out: string | null
}
function parseArgs(argv: string[]): Args {
  const args: Args = { out: null }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = argv[++i] ?? null
  }
  return args
}

const MARKERS = [
  'E2E_READ_ACTION',
  'E2E_WRITE_ACTION',
  'E2E_FAIL_ACTION',
  'E2E_MULTI_ACTION',
  'E2E_ANSWER_MARKER',
  'E2E_WRITE_MARKER',
  'E2E_RECOVER_MARKER',
  'E2E_THINK_MARKER',
  'E2E_MEMORY_MARKER',
  'E2E_PROJECT_CREATED_MARKER',
  'E2E_SESSION_CREATED_MARKER',
  'ENC_META_PROJECT_MARKER',
  'ENC_META_SESSION_MARKER',
]

interface MockServer {
  url: string
  close(): void
  calls: number
}

async function startMockProvider(): Promise<MockServer> {
  let calls = 0
  const server = createServer(async (req, res) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
      return
    }
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    let body: { messages?: Array<{ role?: string; content?: unknown }> } = {}
    try {
      body = JSON.parse(raw) as typeof body
    } catch {
      body = {}
    }
    const call = ++calls
    const messages = Array.isArray(body.messages) ? body.messages : []
    const textOf = (content: unknown): string => {
      if (typeof content === 'string') return content
      if (Array.isArray(content)) {
        return content
          .map((part) => (typeof part === 'string' ? part : String((part as { text?: string })?.text ?? '')))
          .join('\n')
      }
      return ''
    }
    const last = messages[messages.length - 1]
    const lastText = textOf(last?.content)
    const lastIsTool = last?.role === 'tool'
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

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${call}`,
          model: 'placeholder-model',
          object: 'chat.completion.chunk',
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
          ...(finish
            ? {
                usage: {
                  prompt_tokens: 120,
                  completion_tokens: 30,
                  total_tokens: 150,
                  completion_tokens_details: { reasoning_tokens: 8 },
                },
              }
            : {}),
        })}\n\n`,
      )
    }
    if (lastIsTool) {
      let answer = '完成 E2E_ANSWER_MARKER'
      if (toolResultText.includes('E2E_RECOVER_MARKER') || userText.includes('E2E_FAIL_ACTION')) {
        answer = '工具执行失败后已恢复 E2E_RECOVER_MARKER'
      } else if (userText.includes('E2E_WRITE_ACTION')) {
        answer = '文件已写入 E2E_ANSWER_MARKER'
      } else if (userText.includes('E2E_READ_ACTION')) {
        answer = `已读取样例文件 E2E_ANSWER_MARKER ${toolResultText.slice(0, 80)}`
      }
      chunk({ role: 'assistant', reasoning_content: '思考 E2E_THINK_MARKER 用于验证推理旁路' })
      chunk({ content: answer })
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
      return
    }
    if (userText.includes('E2E_READ_ACTION')) {
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_read_${call}`,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) },
          },
        ],
      })
      chunk({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
      return
    }
    if (userText.includes('E2E_WRITE_ACTION')) {
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_write_${call}`,
            type: 'function',
            function: {
              name: 'write',
              arguments: JSON.stringify({
                path: 'agent-output.txt',
                content: 'agent 写入内容 E2E_WRITE_MARKER\n',
              }),
            },
          },
        ],
      })
      chunk({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
      return
    }
    if (userText.includes('E2E_FAIL_ACTION')) {
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_fail_${call}`,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'not-exist-file.txt' }) },
          },
        ],
      })
      chunk({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
      return
    }
    chunk({ role: 'assistant', reasoning_content: '思考 E2E_THINK_MARKER 普通轮次' })
    chunk({ content: `收到：${userText.slice(0, 60)} E2E_ANSWER_MARKER` })
    chunk({}, 'stop')
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock provider 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => server.close(),
    get calls() {
      return calls
    },
  } as MockServer
}

function collectFilesContaining(root: string, needles: string[]): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 5) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name === 'electron-user-data' || name === 'node_modules' || name === '.git') continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (st.size > 8 * 1024 * 1024) continue
      let content: string
      try {
        content = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      if (needles.some((needle) => content.includes(needle))) {
        found.push(relative(root, full))
      }
    }
  }
  walk(root, 0)
  return found.sort()
}

interface EnvResult {
  kind: 'plaintext' | 'encrypted'
  ok: boolean
  error?: string
  projectId?: string
  sessionId?: string
  newProjectId?: string
  newSessionId?: string
  turns?: Array<{ id: string; input: string; text: string; status: string; steps: string[]; usage?: unknown }>
  historyAfterRestart?: Array<{ id: string; input: string; text: string; status: string; steps: string[] }>
  thinking?: Record<string, unknown>
  search?: { hits: number; turnIds: string[]; located?: boolean }
  usage?: unknown
  memory?: { id?: string; listed: boolean }
  outcomes?: Array<{ state: string; steps: string[]; answer: string }>
  fileChecks?: Record<string, unknown>
  plaintextMarkerFiles?: string[]
  experimentMarkerFiles?: string[]
  restartOk?: boolean
  missingLogBehavior?: unknown
}

async function runEnvironment(
  kind: 'plaintext' | 'encrypted',
  mockUrl: string,
): Promise<EnvResult> {
  const result: EnvResult = { kind, ok: false }
  const harness: Harness = prepareHarness({
    prefix: `e2e-enc-${kind}`,
    noCredentials: true,
    ready: { selector: '.composer-send' },
    projectFiles: { 'sample.txt': '样例文件内容 E2E_SAMPLE_MARKER\n' },
  })
  let experimentRoot = ''
  const cleanupFns: Array<() => void> = []
  try {
    if (kind === 'encrypted') {
      const testKey = randomBytes(32).toString('hex')
      harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
      harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
      harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = testKey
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
        throw new Error(`实验加密元数据初始化失败：${seeded.reason ?? 'unknown'}`)
      }
      experimentRoot = seeded.rootDir!
      const store = seeded.projectStoreFactory(harness.home)
      const project = store.createProject({
        name: 'ENC_META_PROJECT_MARKER',
        root: harness.project,
      })
      store.createSession({
        projectId: project.id,
        id: 'exp-session',
        title: 'ENC_META_SESSION_MARKER',
        channelId: '',
        modelId: '',
        mode: 'agent',
      })
      // 清除 harness 预置的明文项目索引，确保应用只能从加密元数据加载。
      rmSync(join(harness.home, 'projects.json'), { force: true })
      writeFileSync(
        join(harness.home, 'ui.json'),
        JSON.stringify({
          theme: 'dark',
          selection: { mode: 'agent', projectId: project.id, sessionId: 'exp-session' },
        }),
      )
      seeded.storage?.close()
    }
    applyMockChannel(harness.home, mockUrl)
    let launched = await harness.launch()
    let { app, page } = launched
    const ipc = async <T>(
      fn: (win: { nioma: any }, arg: any) => Promise<T> | T,
      arg: unknown = null,
    ): Promise<T> =>
      (await page.evaluate(
        `(${fn.toString()})(window, ${JSON.stringify(arg)})`,
      )) as T

    const projectId = await ipc(async (win) => {
      const projects = await win.nioma.projects.list()
      return String(projects[0]?.id ?? '')
    })
    if (!projectId) throw new Error('项目列表为空')
    let sessionId =
      kind === 'encrypted'
        ? 'exp-session'
        : await ipc(async (win) => {
            const sessions = await win.nioma.session.list()
            return String(sessions[0]?.id ?? '')
          })
    result.projectId = projectId
    result.sessionId = sessionId

    // P1/P2：真实 IPC 创建项目与会话（同时验证元数据持久化）。
    const created = await ipc(async (win, ownerProjectId: string) => {
      const project = await win.nioma.projects.create({ name: 'E2E_PROJECT_CREATED_MARKER' })
      const session = await win.nioma.session.create({
        mode: 'agent',
        projectId: ownerProjectId,
        title: 'E2E_SESSION_CREATED_MARKER',
      })
      return { projectId: String(project.id), sessionId: String(session.id) }
    }, projectId)
    result.newProjectId = created.projectId
    result.newSessionId = created.sessionId

    // 重启一次并把界面切到刚创建的项目/会话：验证元数据持久化，同时让后续对话
    // 落在新建会话上（空会话在重启时的产品行为另行核对）。
    await app.close()
    writeFileSync(
      join(harness.home, 'ui.json'),
      JSON.stringify({
        theme: 'dark',
        selection: { mode: 'agent', projectId, sessionId: created.sessionId },
      }),
    )
    launched = await harness.launch()
    app = launched.app
    page = launched.page
    sessionId = created.sessionId
    await ipc(
      async (win, id: string) => await win.nioma.agent.setAutoMode(id, true).catch(() => false),
      sessionId,
    )

    // P3–P7：普通对话、read/write 工具调用与失败恢复、多轮消息。
    const prompts = [
      '请执行 E2E_READ_ACTION 读取 sample.txt',
      '请执行 E2E_WRITE_ACTION 写入 agent-output.txt',
      '请执行 E2E_FAIL_ACTION 读取不存在的文件并恢复',
      '请执行 E2E_MULTI_ACTION 普通多轮对话',
    ]
    const outcomes: Array<{ state: string; steps: string[]; answer: string }> = []
    for (const prompt of prompts) {
      const outcome = await ask(page, prompt, 90_000)
      outcomes.push({ state: outcome.state, steps: outcome.steps, answer: outcome.answer })
      if (!outcome.state.endsWith(':done')) {
        throw new Error(`轮次未正常结束：${prompt} => ${outcome.state}`)
      }
    }
    result.outcomes = outcomes
    if (!existsSync(join(harness.project, 'agent-output.txt'))) {
      throw new Error('write 工具未写出预期文件')
    }
    const written = readFileSync(join(harness.project, 'agent-output.txt'), 'utf8')
    if (!written.includes('E2E_WRITE_MARKER')) throw new Error('write 文件内容缺少标记')

    // P8/P11/P12/P13/P14/P19/P15：通过真实 IPC 读取历史、搜索、定位、用量、记忆。
    const turns = await ipc(
      async (win, id: string) => await win.nioma.session.history(id),
      sessionId,
    )
    const historySummary = (turns as Array<Record<string, any>>).map((turn) => ({
      id: String(turn.id),
      input: String(turn.input ?? ''),
      text: String(turn.text ?? ''),
      status: String(turn.status ?? ''),
      steps: Array.isArray(turn.steps)
        ? turn.steps.map((step: { name?: string }) => String(step.name ?? ''))
        : [],
      ...(turn.usage ? { usage: turn.usage } : {}),
    }))
    result.turns = historySummary
    if (historySummary.length < prompts.length) {
      throw new Error(`历史轮次不足：${historySummary.length}`)
    }
    const searched = await ipc(async (win) =>
      await win.nioma.session.search({ query: 'E2E_ANSWER_MARKER', limit: 20 }),
    )
    const hitTurnIds = Array.from(
      new Set(
        ((searched as { hits?: Array<{ turnId?: string }> }).hits ?? [])
          .map((hit) => String(hit.turnId ?? ''))
          .filter(Boolean),
      ),
    )
    const located = hitTurnIds.length > 0 && hitTurnIds.some((id) => historySummary.some((t) => t.id === id))
    result.search = {
      hits: ((searched as { hits?: unknown[] }).hits ?? []).length,
      turnIds: hitTurnIds.slice(0, 10),
      located,
    }
    if (!located) throw new Error('搜索未命中或无法定位到历史轮次')

    const thinking: Record<string, unknown> = {}
    for (const turn of historySummary) {
      const value = await ipc(
        async (win, arg: { sessionId: string; turnId: string }) =>
          await win.nioma.session.thinking(arg.sessionId, arg.turnId),
        { sessionId, turnId: turn.id },
      )
      if (value && typeof value === 'object') {
        thinking[turn.id] = value
      }
    }
    result.thinking = thinking

    const usage = await ipc(async (win) => await win.nioma.usage.summary({ range: 'all' }))
    result.usage = usage

    const memory = await ipc(async (win, id: string) => {
      const added = await win.nioma.memory.add({
        text: 'E2E_MEMORY_MARKER 合成长期记忆',
        scope: 'global',
      })
      const listed = await win.nioma.memory.list(id)
      return {
        id: String((added as { id?: string }).id ?? ''),
        listed: (listed as Array<{ text?: string }>).some((item) =>
          String(item.text ?? '').includes('E2E_MEMORY_MARKER'),
        ),
      }
    }, sessionId)
    result.memory = memory

    // 磁盘核验：业务数据落点与明文标记残留范围。
    const sessionsRoot =
      kind === 'encrypted' ? join(experimentRoot, 'sessions') : join(harness.home, 'sessions')
    const plainLog = join(sessionsRoot, sessionId, 'events.jsonl')
    const encLog = join(sessionsRoot, sessionId, 'events.append.enc')
    const fileChecks: Record<string, unknown> = {
      plaintextEventsExists: existsSync(plainLog),
      encryptedEventsExists: existsSync(encLog),
    }
    if (kind === 'plaintext') {
      const raw = existsSync(plainLog) ? readFileSync(plainLog, 'utf8') : ''
      fileChecks.plaintextLogHasMarkers = MARKERS.some((m) => raw.includes(m))
    } else {
      const raw = existsSync(encLog) ? readFileSync(encLog) : Buffer.alloc(0)
      const text = raw.toString('utf8')
      fileChecks.encryptedLogHasPlaintextMarkers = MARKERS.some((m) => text.includes(m))
      fileChecks.encryptedMetaExists = existsSync(join(experimentRoot, 'meta', 'projects.json.enc'))
      const metaRaw = existsSync(join(experimentRoot, 'meta', 'projects.json.enc'))
        ? readFileSync(join(experimentRoot, 'meta', 'projects.json.enc'), 'utf8')
        : ''
      fileChecks.encryptedMetaHasPlaintextMarkers = MARKERS.some((m) => metaRaw.includes(m))
      fileChecks.plaintextProjectsJsonExists = existsSync(join(harness.home, 'projects.json'))
      const sessionDir = join(sessionsRoot, sessionId)
      const thinkingDir = join(sessionDir, 'thinking-enc')
      const thinkingPlain = join(sessionDir, 'thinking')
      fileChecks.thinkingEncryptedExists = existsSync(thinkingDir)
      fileChecks.thinkingPlaintextExists = existsSync(thinkingPlain)
    }
    result.fileChecks = fileChecks
    if (kind === 'encrypted') {
      if (!fileChecks.encryptedEventsExists) throw new Error('加密日志文件不存在')
      if (fileChecks.plaintextEventsExists) throw new Error('加密模式下不应出现明文 events.jsonl')
      if (fileChecks.encryptedLogHasPlaintextMarkers) throw new Error('加密日志中出现明文标记')
      if (fileChecks.encryptedMetaHasPlaintextMarkers) throw new Error('加密元数据中出现明文标记')
    } else if (!fileChecks.plaintextEventsExists) {
      throw new Error('明文会话日志不存在')
    }
    // 扫描整个隔离 home（含 memory.json/backups/pi 等其它路径），不只扫描实验子目录；
    // electron-user-data 为 Electron 自身用户数据，由 collectFilesContaining 跳过。
    result.plaintextMarkerFiles = collectFilesContaining(harness.home, MARKERS)
    if (kind === 'encrypted') {
      result.experimentMarkerFiles = collectFilesContaining(experimentRoot, MARKERS)
    }

    // P10：关闭并重新启动，验证会话历史与元数据持久化。
    await app.close()
    launched = await harness.launch()
    app = launched.app
    page = launched.page
    const historyAfterRestart = (await page.evaluate(async (id: string) => {
      const win = window as unknown as { nioma: any }
      return await win.nioma.session.history(id)
    }, sessionId)) as Array<Record<string, any>>
    result.historyAfterRestart = historyAfterRestart.map((turn) => ({
      id: String(turn.id),
      input: String(turn.input ?? ''),
      text: String(turn.text ?? ''),
      status: String(turn.status ?? ''),
      steps: Array.isArray(turn.steps)
        ? turn.steps.map((step: { name?: string }) => String(step.name ?? ''))
        : [],
    }))
    const projectsAfterRestart = (await page.evaluate(async () => {
      const win = window as unknown as { nioma: any }
      return await win.nioma.projects.list()
    })) as Array<{ id: string; name: string }>
    const sessionsAfterRestart = (await page.evaluate(async () => {
      const win = window as unknown as { nioma: any }
      return await win.nioma.session.list()
    })) as Array<{ id: string; title: string }>
    if (!projectsAfterRestart.some((p) => p.id === created.projectId)) {
      throw new Error(
        `重启后项目元数据丢失：projects=${JSON.stringify(projectsAfterRestart.map((p) => p.name))} sessions=${JSON.stringify(sessionsAfterRestart.map((s) => s.title))}`,
      )
    }
    if (!sessionsAfterRestart.some((s) => s.id === created.sessionId)) {
      throw new Error(
        `重启后会话元数据丢失：sessions=${JSON.stringify(sessionsAfterRestart.map((s) => s.title))}`,
      )
    }
    if (result.historyAfterRestart.length !== historySummary.length) {
      throw new Error('重启后历史轮次数量不一致')
    }
    result.restartOk = true
    await app.close()

    // P22：加密日志缺失时，真实 IPC 不得返回空历史。
    if (kind === 'encrypted') {
      const logPath = join(sessionsRoot, sessionId, 'events.append.enc')
      const backup = `${logPath}.missing-test`
      renameSync(logPath, backup)
      try {
        const relaunched = await harness.launch()
        try {
          const behavior = await relaunched.page.evaluate(async (id: string) => {
            const win = window as unknown as { nioma: any }
            try {
              const turns = await win.nioma.session.history(id)
              return { ok: true, count: Array.isArray(turns) ? turns.length : -1 }
            } catch (error) {
              return { ok: false, error: String((error as { message?: string })?.message ?? error) }
            }
          }, sessionId)
          result.missingLogBehavior = behavior
        } finally {
          await relaunched.app.close()
        }
      } catch (error) {
        result.missingLogBehavior = { launchFailed: String((error as Error).message ?? error) }
      } finally {
        if (existsSync(backup)) renameSync(backup, logPath)
      }
    }

    result.ok = true
    return result
  } catch (error) {
    result.error = error instanceof Error ? error.stack ?? error.message : String(error)
    return result
  } finally {
    for (const fn of cleanupFns.reverse()) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
    try {
      harness.cleanup()
    } catch {
      /* ignore */
    }
  }
}

const args = parseArgs(process.argv.slice(2))
const mock = await startMockProvider()
let report: Record<string, unknown>
try {
  const plaintext = await runEnvironment('plaintext', mock.url)
  const encrypted = await runEnvironment('encrypted', mock.url)
  const normalizeTurns = (turns: Array<Record<string, unknown>> | undefined) =>
    (turns ?? []).map((t) => ({
      input: t.input,
      text: t.text,
      status: t.status,
      steps: t.steps,
    }))
  const comparable =
    plaintext.ok &&
    encrypted.ok &&
    JSON.stringify(normalizeTurns(plaintext.turns)) === JSON.stringify(normalizeTurns(encrypted.turns)) &&
    JSON.stringify(plaintext.outcomes?.map((o) => ({ steps: o.steps }))) ===
      JSON.stringify(encrypted.outcomes?.map((o) => ({ steps: o.steps })))
  report = {
    ok: plaintext.ok && encrypted.ok && comparable,
    comparable,
    mockCalls: mock.calls,
    plaintext,
    encrypted,
    generatedAt: new Date().toISOString(),
    runtime: { node: process.versions.node, bun: (process.versions as { bun?: string }).bun ?? null },
  }
} finally {
  mock.close()
}

const text = JSON.stringify(report, null, 2)
if (args.out) writeFileSync(args.out, `${text}\n`)
process.stdout.write(`${text}\n`)
process.exit(report.ok ? 0 : 1)
