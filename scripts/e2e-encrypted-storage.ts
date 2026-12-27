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
  securityScenarios?: Record<string, unknown>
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
      fileChecks.indexDbExists = existsSync(join(harness.home, 'index', 'index.db'))
      fileChecks.memoryPlaintextExists = existsSync(join(harness.home, 'memory.json'))
      fileChecks.backupsPlaintextDirExists = existsSync(join(harness.home, 'backups'))
      fileChecks.encryptedMemoryExists = existsSync(
        join(experimentRoot, 'memory', 'memory.json.enc'),
      )
      fileChecks.encryptedBackupsExist = existsSync(join(experimentRoot, 'change-backups'))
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

    // 第十九轮新增：真实 Electron 下的安全场景（隔离临时 home + 合成数据）。
    if (kind === 'encrypted') {
      const scenarios: Record<string, unknown> = {}
      const env = harness.env
      const origFlag = env.NIOMA_ENCRYPTION_EXPERIMENT
      const origMode = env.NIOMA_ENCRYPTION_EXPERIMENT_MODE
      const origKey = env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY
      const restoreEnv = (): void => {
        if (origFlag === undefined) delete env.NIOMA_ENCRYPTION_EXPERIMENT
        else env.NIOMA_ENCRYPTION_EXPERIMENT = origFlag
        if (origMode === undefined) delete env.NIOMA_ENCRYPTION_EXPERIMENT_MODE
        else env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = origMode
        if (origKey === undefined) delete env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY
        else env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = origKey
      }
      let blockedCounter = 0
      const probeBlocked = async (): Promise<Record<string, unknown>> => {
        blockedCounter += 1
        const uniqueName = `SHOULD_NOT_CREATE_${blockedCounter}`
        const launched = await harness.launch()
        try {
          const outcome = await launched.page.evaluate(async (name: string) => {
            const win = window as unknown as { nioma: any }
            const projects = await win.nioma.projects.list()
            let createError = ''
            try {
              await win.nioma.projects.create({ name })
            } catch (error) {
              createError = String((error as { message?: string })?.message ?? error)
            }
            return { projects: projects.length, createError }
          }, uniqueName)
          return outcome
        } finally {
          await launched.app.close()
        }
      }
      try {
        // P26：加密项目元数据整体移走后重启 => 不得健康显示空项目/不得回退明文。
        const metaPath = join(experimentRoot, 'meta', 'projects.json.enc')
        const moved = `${metaPath}.scenario-moved`
        renameSync(metaPath, moved)
        try {
          scenarios.p26 = await probeBlocked()
          scenarios.p26.noNewMeta = !existsSync(metaPath)
          scenarios.p26.noPlaintextFallback = !existsSync(join(harness.home, 'projects.json'))
          if (scenarios.p26.projects !== 0 || !scenarios.p26.noNewMeta) {
            throw new Error(`P26 元数据缺失场景异常：${JSON.stringify(scenarios.p26)}`)
          }
        } finally {
          renameSync(moved, metaPath)
        }

        // P23：测试密钥不匹配（等价钥匙串不可解开数据密钥）=> 阻塞且不覆盖。
        env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = randomBytes(32).toString('hex')
        scenarios.p23 = await probeBlocked()
        scenarios.p23.noPlaintextFallback = !existsSync(join(harness.home, 'projects.json'))
        if (!String(scenarios.p23.createError).includes('只读')) {
          throw new Error(`P23 未进入只读阻塞：${JSON.stringify(scenarios.p23)}`)
        }
        restoreEnv()

        // P30/P31：加密数据存在但实验配置缺失/模式开关关闭 => 阻塞，不静默切回明文。
        delete env.NIOMA_ENCRYPTION_EXPERIMENT
        scenarios.p30 = await probeBlocked()
        scenarios.p30.noPlaintextFallback = !existsSync(join(harness.home, 'projects.json'))
        if (!String(scenarios.p30.createError).includes('只读')) {
          throw new Error(`P30 未进入只读阻塞：${JSON.stringify(scenarios.p30)}`)
        }
        restoreEnv()
        env.NIOMA_ENCRYPTION_EXPERIMENT = '0'
        scenarios.p31 = await probeBlocked()
        scenarios.p31.noPlaintextFallback = !existsSync(join(harness.home, 'projects.json'))
        if (!String(scenarios.p31.createError).includes('只读')) {
          throw new Error(`P31 未进入只读阻塞：${JSON.stringify(scenarios.p31)}`)
        }
        restoreEnv()

        // P24：迁移状态异常（未完成状态文件存在）=> 阻塞写入。
        const migrationState = join(experimentRoot, 'migration-state.json')
        writeFileSync(migrationState, JSON.stringify({ state: 'copying' }), 'utf8')
        try {
          scenarios.p24 = await probeBlocked()
          if (!String(scenarios.p24.createError).includes('只读')) {
            throw new Error(`P24 未进入只读阻塞：${JSON.stringify(scenarios.p24)}`)
          }
        } finally {
          rmSync(migrationState, { force: true })
        }

        // P27：会话存在性标记损坏 => 历史读取明确报错，不返回空会话。
        const markerPath = join(
          sessionsRoot,
          '.session-generations',
          `${encodeURIComponent(sessionId)}.json`,
        )
        const markerOriginal = existsSync(markerPath) ? readFileSync(markerPath, 'utf8') : null
        writeFileSync(markerPath, '{corrupt-marker', 'utf8')
        try {
          const launched = await harness.launch()
          try {
            scenarios.p27 = await launched.page.evaluate(async (id: string) => {
              const win = window as unknown as { nioma: any }
              try {
                const turns = await win.nioma.session.history(id)
                return { ok: true, count: Array.isArray(turns) ? turns.length : -1 }
              } catch (error) {
                return {
                  ok: false,
                  error: String((error as { message?: string })?.message ?? error),
                }
              }
            }, sessionId)
          } finally {
            await launched.app.close()
          }
        } finally {
          if (markerOriginal === null) rmSync(markerPath, { force: true })
          else writeFileSync(markerPath, markerOriginal, 'utf8')
        }
        if (scenarios.p27 && (scenarios.p27 as { ok?: boolean }).ok === true) {
          throw new Error('P27 标记损坏时仍返回了会话历史')
        }

        // P29（第二十轮加强）：删除搜索索引数据库后重启，索引库重新生成、Worker 完成
        // 重建、查询实际命中索引路径（排除 fallback 扫描造成的假通过），且会话/turnId 正确。
        const indexDir = join(harness.home, 'index')
        const indexDb = join(indexDir, 'index.db')
        const indexBefore = existsSync(indexDb)
          ? { exists: true, size: statSync(indexDb).size }
          : { exists: false, size: 0 }
        const searchBefore = await (async () => {
          const l = await harness.launch()
          try {
            return await l.page.evaluate(async () => {
              const result = (await window.nioma.session.search({
                query: 'E2E_ANSWER_MARKER',
                limit: 20,
              })) as { hits?: Array<{ sessionId?: string; turnId?: string }> }
              return {
                hits: (result.hits ?? []).length,
                turnIds: (result.hits ?? []).map((hit) => String(hit.turnId ?? '')).filter(Boolean),
              }
            })
          } finally {
            await l.app.close()
          }
        })()
        scenarios.p29 = {
          indexDbBeforeDelete: indexBefore,
          indexExistedBeforeDelete: existsSync(indexDir),
          searchBeforeDelete: searchBefore,
          indexDbDeleted: false,
        }
        if (!indexBefore.exists || indexBefore.size <= 0) {
          throw new Error(`P29 删除前索引库不存在或为空：${JSON.stringify(indexBefore)}`)
        }
        if (searchBefore.hits <= 0) throw new Error('P29 删除前搜索无命中，基线无效')
        rmSync(indexDir, { recursive: true, force: true })
        scenarios.p29.indexDbDeleted = !existsSync(indexDir)
        if (!(scenarios.p29 as { indexDbDeleted?: boolean }).indexDbDeleted) {
          throw new Error('P29 删除索引目录未生效')
        }
        const launched = await harness.launch()
        try {
          // 索引 worker 在后台启动并重建；等待 worker 状态 ready + 已索引会话数覆盖当前
          // 会话 + pendingJobs=0，再执行查询，避免把 fallback 扫描命中误判为索引重建成功。
          let rebuilt: Record<string, unknown> = { hits: 0, attempts: 0 }
          let dbInfo = { exists: false, size: 0 }
          let statusBeforeQuery: Record<string, unknown> | null = null
          let liveSessions = 0
          for (let attempt = 0; attempt < 80; attempt += 1) {
            const snapshot = await launched.page.evaluate(async () => {
              const win = window as unknown as { nioma: any }
              const sessions = (await win.nioma.session.list()) as Array<{ id: string }>
              const status = await win.nioma.searchIndex.status()
              return { sessionCount: sessions.length, status }
            })
            liveSessions = snapshot.sessionCount
            statusBeforeQuery = snapshot.status
            dbInfo = existsSync(indexDb) ? { exists: true, size: statSync(indexDb).size } : dbInfo
            const ready =
              snapshot.status?.state === 'ready' &&
              typeof snapshot.status?.indexedSessions === 'number' &&
              snapshot.status.indexedSessions >= 1 &&
              snapshot.status?.pendingJobs === 0 &&
              (snapshot.status?.staleSessions ?? 0) === 0
            if (ready && dbInfo.exists && dbInfo.size > 0) {
              const searched = await launched.page.evaluate(async () => {
                const result = (await window.nioma.session.search({
                  query: 'E2E_ANSWER_MARKER',
                  limit: 20,
                })) as { hits?: Array<{ sessionId?: string; turnId?: string }> }
                return { hits: result.hits ?? [] }
              })
              rebuilt = {
                hits: searched.hits.length,
                attempts: attempt + 1,
                hitSessionIds: [
                  ...new Set(searched.hits.map((hit) => String(hit.sessionId ?? ''))),
                ],
                hitTurnIds: searched.hits.map((hit) => String(hit.turnId ?? '')).filter(Boolean),
                indexDbRebuilt: dbInfo.exists && dbInfo.size > 0,
              }
              if (searched.hits.length > 0) break
            }
            await launched.page.waitForTimeout(200)
          }
          const statusAfterQuery = await launched.page.evaluate(async () => {
            const win = window as unknown as { nioma: any }
            return await win.nioma.searchIndex.status()
          })
          const hitTurnIds = (rebuilt.hitTurnIds as string[] | undefined) ?? []
          const expectedTurnIds = new Set(historySummary.map((turn) => turn.id))
          const hitsUseRealTurns =
            hitTurnIds.length > 0 && hitTurnIds.every((id) => expectedTurnIds.has(id))
          const hitSessionMatches = (rebuilt.hitSessionIds as string[] | undefined)?.includes(sessionId) ?? false
          // 排除 fallback 假通过：查询前 worker 状态 ready、已索引会话数覆盖全部会话、
          // pendingJobs=0、staleSessions=0；查询后状态仍 ready 且没有错误码/待处理任务。
          // （索引引擎只对 fresh + indexed 的会话走 FTS；状态不满足时会 markStale 并回退。）
          const indexOnlyQuery = {
            ok: statusAfterQuery?.state === 'ready',
            hits: rebuilt.hits,
            statusAfterQuery,
          }
          scenarios.p29 = {
            ...(scenarios.p29 as object),
            ...rebuilt,
            liveSessions,
            indexStatusBeforeQuery: statusBeforeQuery,
            indexStatusAfterQuery: statusAfterQuery,
            indexDbAfter: dbInfo,
            indexRebuiltWithWorker:
              Boolean(rebuilt.indexDbRebuilt) &&
              (rebuilt.hits as number) > 0 &&
              statusBeforeQuery?.state === 'ready' &&
              typeof statusBeforeQuery?.indexedSessions === 'number' &&
              statusBeforeQuery.indexedSessions >= 1 &&
              statusBeforeQuery?.pendingJobs === 0,
            hitsUseRealTurns,
            hitSessionMatches,
            indexPathProven:
              statusBeforeQuery?.state === 'ready' &&
              statusBeforeQuery?.pendingJobs === 0 &&
              (statusBeforeQuery?.staleSessions ?? 0) === 0 &&
              typeof statusBeforeQuery?.indexedSessions === 'number' &&
              statusBeforeQuery.indexedSessions >= 1 &&
              statusAfterQuery?.state === 'ready' &&
              !statusAfterQuery?.lastErrorCode &&
              (rebuilt.hits as number) > 0,
          }
          if ((rebuilt.hits as number) <= 0) {
            throw new Error(
              `P29 索引重建后搜索无结果：${JSON.stringify({ rebuilt, statusBeforeQuery, statusAfterQuery, liveSessions })}`,
            )
          }
          if (!(rebuilt.indexDbRebuilt as boolean)) throw new Error('P29 索引库未重新生成')
          if (!hitsUseRealTurns) throw new Error(`P29 命中 turnId 与真实历史不一致：${JSON.stringify(rebuilt.hitTurnIds)}`)
          if (!hitSessionMatches) throw new Error('P29 命中会话与目标会话不一致')
          if (!(scenarios.p29 as { indexPathProven?: boolean }).indexPathProven) {
            throw new Error(
              `P29 无法证明查询走索引路径（可能来自 fallback）：${JSON.stringify(indexOnlyQuery)}`,
            )
          }
        } finally {
          await launched.app.close()
        }

        // P32：会话元数据与加密历史在多次启动后保持可读（多会话创建 + 重启）。
        const createdExtra = await (async () => {
          const l = await harness.launch()
          try {
            return await l.page.evaluate(async (ownerProjectId: string) => {
              const win = window as unknown as { nioma: any }
              const extra = await win.nioma.session.create({
                mode: 'agent',
                projectId: ownerProjectId,
                title: 'E2E_MULTI_SESSION_MARKER',
              })
              return { sessionId: String(extra.id) }
            }, created.projectId)
          } finally {
            await l.app.close()
          }
        })()
        const restarted = await harness.launch()
        try {
          scenarios.p32 = await restarted.page.evaluate(async (extraId: string) => {
            const win = window as unknown as { nioma: any }
            const sessions = (await win.nioma.session.list()) as Array<{ id: string }>
            return {
              sessionCount: sessions.length,
              extraRestored: sessions.some((session) => session.id === extraId),
            }
          }, createdExtra.sessionId)
          if (!(scenarios.p32 as { extraRestored?: boolean }).extraRestored) {
            throw new Error('P32 新会话在重启后丢失')
          }
        } finally {
          await restarted.app.close()
        }
      } finally {
        restoreEnv()
      }
      result.securityScenarios = scenarios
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
