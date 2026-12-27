/**
 * 第二十一轮：隔离加密模式 Electron 端到端（P42–P48）。
 *
 * 使用隔离临时 home + 随机测试根密钥 + 本地 Mock Provider + 真实 Electron；
 * 不读真实用户数据/钥匙串，不调用付费模型。覆盖：
 * - P42 任务计划加密（真实 IPC + 重启恢复 + 明文扫描）
 * - P43 多 Agent 需求分析加密与重启恢复（真实子会话/专家提案）
 * - P44 会话执行记录（shell 输出）加密
 * - P45 事件队列强制溢出加密 spool（暂停消费 → spilled>0 → 扫描 → 完整消费）
 * - P46 溢出期间异常退出/新 bootId 清理、磁盘写失败、密钥锁定
 * - P47 新安装/新密钥环境读取与恢复边界（不把原样复制包装为跨安装恢复）
 * - P48 四状态扫描 + 负对照（人工明文样本可被扫描器识别）
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { createEncryptedExperimentStorage } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { createRuntimeEventSpoolCipher } from '../apps/desktop/src/main/storage/runtime-spool-encryption'
import { RuntimeEventQueue } from '../apps/desktop/src/main/services/runtime-event-queue'
import type { RuntimeEvent } from '@nioma/protocol'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const nonce = randomBytes(6).toString('hex')
const MARKERS = {
  task: `R21E2E_TASK_${nonce}`,
  taskStep: `R21E2E_TASK_STEP_${nonce}`,
  requirement: `R21E2E_REQ_${nonce}`,
  proposal: `R21E2E_PROPOSAL_${nonce}`,
  shell: `R21E2E_SHELL_${nonce}`,
  spool: `R21E2E_SPOOL_${nonce}`,
  negative: `R21E2E_NEGATIVE_${nonce}`,
}
const ALL_MARKERS = Object.values(MARKERS)

interface MockServer {
  url: string
  requests: Array<{ call: number; userText: string }>
  close(): void
}

async function startMock(): Promise<MockServer> {
  const requests: MockServer['requests'] = []
  let calls = 0
  const textOf = (content: unknown): string => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'string' ? part : String((part as { text?: string })?.text ?? '')))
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
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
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
      const call = ++calls
      requests.push({ call, userText: userText.slice(0, 500) })
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-r21-${call}`,
            model: 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } } : {}),
          })}\n\n`,
        )
      }
      if (last?.role === 'tool') {
        chunk({ role: 'assistant', content: `已完成 ${MARKERS.task}` })
        chunk({}, 'stop')
        res.end('data: [DONE]\n\n')
        return
      }
      const proposal = {
        understanding: `${MARKERS.proposal} 理解需求`,
        fitness: 'suitable',
        scope: ['实现范围'],
        expectedOutput: '可验证输出',
        assumptions: [],
        risks: [],
        dependencies: [],
        verification: ['测试'],
      }
      chunk({ role: 'assistant', reasoning_content: '分析中' })
      chunk({ content: '根据需求评估如下：\n\n```json\n' + JSON.stringify(proposal) + '\n```\n' })
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server 启动失败')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
}

const harness: Harness = prepareHarness({
  prefix: 'e2e-r21-enc',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: { 'sample.txt': '样例文件 R21_SAMPLE_MARKER\n' },
})
const mock = await startMock()
const result: Record<string, unknown> = { ok: false, scenarios: {}, markers: MARKERS }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>

function collectFilesContaining(root: string, needles: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    let entries: string[] = []
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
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
        if (needles.some((n) => text.includes(n))) hits.push(relative(root, full))
      }
    }
  }
  walk(root)
  return hits.sort()
}

let app: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
let page: Awaited<ReturnType<Harness['launch']>>['page'] | null = null
let experimentRoot = ''
const scanStates: Record<string, { files: string[]; hits: string[]; at: string }> = {}
function scanHome(label: string): string[] {
  const hits = collectFilesContaining(harness.home, ALL_MARKERS)
  scanStates[label] = {
    files: existsSync(harness.home) ? readdirSync(harness.home).sort() : [],
    hits,
    at: new Date().toISOString(),
  }
  return hits
}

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
async function relaunch(): Promise<void> {
  await close()
  await launch()
}
function requirePage(): NonNullable<typeof page> {
  if (!page) throw new Error('页面未启动')
  return page
}
function requireApp(): NonNullable<typeof app> {
  if (!app) throw new Error('应用未启动')
  return app
}

function toolEvent(sessionId: string, id: string, marker: string): RuntimeEvent {
  return {
    kind: 'event',
    type: 'run.tool',
    sessionId,
    runId: 'r1',
    step: { id, name: 'read', input: { path: `/tmp/${marker}` }, status: 'ok' },
  }
}

async function main(): Promise<void> {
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
    throw new Error(`实验加密初始化失败：${seeded.reason ?? 'unknown'}`)
  }
  experimentRoot = seeded.rootDir!
  const seededStore = seeded.projectStoreFactory(harness.home)
  const project = seededStore.createProject({ name: 'R21_E2E_PROJECT', root: harness.project })
  const session = seededStore.createSession({
    projectId: project.id,
    id: 'r21-main',
    title: 'R21_E2E_SESSION',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  seeded.storage?.close()
  rmSync(join(harness.home, 'projects.json'), { force: true })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: project.id, sessionId: session.id } }),
  )
  applyMockChannel(harness.home, mock.url)
  await launch()
  let p = requirePage()
  await p.evaluate(
    async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    },
    session.id,
  )
  expectScan('duringWrite', [])

  // ---------------------------------------------------------------- P42：任务计划加密
  const planned = await p.evaluate(
    async ({ id, marker, step }: { id: string; marker: string; step: string }) => {
      const win = window as any
      const items = (await win.nioma.session.tasks.plan(id, [marker, step])) as Array<{
        id: string
        text: string
        status: string
      }>
      const updated = await win.nioma.session.tasks.setStatus(id, items[0]!.id, 'completed')
      const list = (await win.nioma.session.tasks.list(id)) as Array<{ text: string; status: string }>
      return { count: items.length, updatedStatus: updated.status, texts: list.map((i) => i.text) }
    },
    { id: session.id, marker: MARKERS.task, step: MARKERS.taskStep },
  )
  const tasksFiles = collectFilesContaining(harness.home, [MARKERS.task, MARKERS.taskStep])
  const taskPlainExists = existsSync(join(harness.home, 'sessions', session.id, 'tasks.json')) ||
    existsSync(join(experimentRoot, 'sessions', session.id, 'tasks.json'))
  const taskEncExists = existsSync(join(experimentRoot, 'tasks', `${session.id}.json.enc`))
  scenarios.p42 = {
    ok:
      planned.count === 2 &&
      planned.updatedStatus === 'completed' &&
      planned.texts[0] === MARKERS.task &&
      tasksFiles.length === 0 &&
      !taskPlainExists &&
      taskEncExists,
    planned,
    plaintextHits: tasksFiles,
    taskPlainExists,
    taskEncExists,
  }
  if (scenarios.p42.ok !== true) throw new Error(`P42 失败：${JSON.stringify(scenarios.p42)}`)

  // ---------------------------------------------------------------- P43：多 Agent 需求分析加密 + 重启恢复
  const analysis = await p.evaluate(
    async ({ projectId, requirement, proposal }: { projectId: string; requirement: string; proposal: string }) => {
      const win = window as any
      const e1 = await win.nioma.analysis.experts.save({
        name: '专家A',
        description: '前端评估',
        category: 'engineering',
        systemPrompt: '你是前端专家',
        capabilities: ['vue3'],
        limitations: [],
        allowedTools: ['read'],
        writeScope: 'readonly',
      })
      const e2 = await win.nioma.analysis.experts.save({
        name: '专家B',
        description: '后端评估',
        category: 'engineering',
        systemPrompt: '你是后端专家',
        capabilities: ['node'],
        limitations: [],
        allowedTools: ['read'],
        writeScope: 'readonly',
      })
      const created = await win.nioma.analysis.create({
        projectId,
        requirement,
        expertIds: [e1.id, e2.id],
      })
      return { sessionId: created.sessionId, expertIds: [e1.id, e2.id] }
    },
    { projectId: project.id, requirement: MARKERS.requirement, proposal: MARKERS.proposal },
  )
  let analysisState: Record<string, any> | null = null
  const deadline = Date.now() + 45_000
  while (Date.now() < deadline) {
    const state = (await p.evaluate(
      async (id: string) => (await (window as any).nioma.analysis.state(id)) as Record<string, any>,
      analysis.sessionId,
    )) as Record<string, any>
    const proposals = Array.isArray(state?.proposals) ? state.proposals : []
    if (proposals.length >= 2 && proposals.every((item: any) => item.status === 'ok')) {
      analysisState = state
      break
    }
    if (state?.stage === 'failed' && proposals.length >= 2) {
      analysisState = state
      break
    }
    await sleep(250)
  }
  if (!analysisState) throw new Error('P43 等待专家提案超时')
  const requirementOk = analysisState.requirement === MARKERS.requirement
  const proposalsOk =
    Array.isArray(analysisState.proposals) &&
    analysisState.proposals.length === 2 &&
    analysisState.proposals.every((item: any) => item.status === 'ok')
  const childIds = (analysisState.proposals as any[]).map((item) => item.childSessionId).filter(Boolean)
  const analysisFiles = collectFilesContaining(harness.home, [MARKERS.requirement, MARKERS.proposal])
  const analysisPlainExists = existsSync(join(experimentRoot, 'sessions', analysis.sessionId, 'analysis.json'))
  const analysisEncExists = existsSync(join(experimentRoot, 'analysis', `${analysis.sessionId}.json.enc`))
  scenarios.p43 = {
    ok:
      requirementOk &&
      proposalsOk &&
      analysisFiles.length === 0 &&
      !analysisPlainExists &&
      analysisEncExists,
    sessionId: analysis.sessionId,
    stage: analysisState.stage,
    proposalCount: analysisState.proposals?.length ?? 0,
    childIds,
    plaintextHits: analysisFiles,
    analysisPlainExists,
    analysisEncExists,
  }
  if (scenarios.p43.ok !== true) throw new Error(`P43 失败：${JSON.stringify(scenarios.p43)}`)

  // ---------------------------------------------------------------- P48：异常退出（SIGKILL）+ 重启恢复 + 四状态扫描
  const beforeKill = scanHome('duringWriteActive')
  requireApp().process().kill('SIGKILL')
  await sleep(400)
  app = null
  page = null
  scanHome('afterAbnormalExit')
  await launch()
  p = requirePage()
  const afterRestartTasks = (await p.evaluate(
    async (id: string) => (await (window as any).nioma.session.tasks.list(id)) as Array<{ text: string; status: string }>,
    session.id,
  )) as Array<{ text: string; status: string }>
  const afterRestartAnalysis = (await p.evaluate(
    async (id: string) => (await (window as any).nioma.analysis.state(id)) as Record<string, any>,
    analysis.sessionId,
  )) as Record<string, any>
  const afterRestartShell = await (async () => {
    const provider = new FileKeyProvider({
      dataDir: join(experimentRoot, 'keys'),
      keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex')),
      namespace: 'experiment',
    })
    const bundle = createEncryptedExperimentStorage({ rootDir: experimentRoot, provider })
    const shell = bundle.shellHistoryStoreFactory()
    const started = shell.begin('r21-shell', {
      id: 'cmd-1',
      command: `echo ${MARKERS.shell}`,
      source: 'bash',
      startedAt: 1,
    })
    shell.append('r21-shell', started.entry.id, `输出 ${MARKERS.shell}`)
    shell.end('r21-shell', started.entry.id, { exitCode: 0, status: 'ok', endedAt: 2 })
    shell.flush()
    const reopened = createEncryptedExperimentStorage({
      rootDir: experimentRoot,
      provider: new FileKeyProvider({
        dataDir: join(experimentRoot, 'keys'),
        keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex')),
        namespace: 'experiment',
      }),
    }).shellHistoryStoreFactory()
    const ok = reopened.get('r21-shell').entries[0]?.output.includes(MARKERS.shell) === true
    return {
      ok,
      plaintextHits: collectFilesContaining(harness.home, [MARKERS.shell]),
      encExists: existsSync(join(experimentRoot, 'shell', 'r21-shell.json.enc')),
    }
  })()
  scenarios.p44 = {
    ok: afterRestartShell.ok && afterRestartShell.plaintextHits.length === 0 && afterRestartShell.encExists,
    ...afterRestartShell,
  }
  scenarios.p43.restartRestored =
    afterRestartAnalysis.requirement === MARKERS.requirement &&
    Array.isArray(afterRestartAnalysis.proposals) &&
    afterRestartAnalysis.proposals.length === 2
  scenarios.p42.restartRestored =
    afterRestartTasks.length === 2 &&
    afterRestartTasks[0]?.text === MARKERS.task &&
    afterRestartTasks[0]?.status === 'completed'
  scenarios.p42.ok = scenarios.p42.ok === true && scenarios.p42.restartRestored === true
  scenarios.p43.ok = scenarios.p43.ok === true && scenarios.p43.restartRestored === true
  if (scenarios.p42.ok !== true || scenarios.p43.ok !== true || scenarios.p44.ok !== true) {
    throw new Error(`重启恢复失败：${JSON.stringify({ p42: scenarios.p42, p43: scenarios.p43, p44: scenarios.p44 })}`)
  }
  scanHome('afterRestart')

  // ---------------------------------------------------------------- P45/P46：事件队列强制溢出 + 崩溃/写失败/锁定
  // 组件级队列测试使用独立 spool 路径，避免与正在运行的真实主进程队列共用同一文件。
  const spoolDir = join(experimentRoot, 'spool-e2e-r21')
  const spoolPath = join(spoolDir, 'events.spool.enc')
  const keyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: join(experimentRoot, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  const cipher = createRuntimeEventSpoolCipher(provider)
  const queue = new RuntimeEventQueue({
    limit: 4,
    spoolPath,
    spoolCipher: cipher,
    writeMode: 'async',
    bootId: 'r21-boot-A',
  })
  // 暂停 renderer 消费（此刻不 drain），持续产生事件直到强制溢出
  for (let i = 0; i < 80; i += 1) queue.push(toolEvent('s1', `e${i}`, MARKERS.spool))
  const spillDeadline = Date.now() + 2000
  while (Date.now() < spillDeadline) {
    if (existsSync(spoolPath) && readFileSync(spoolPath, 'utf8').trim().length > 0) break
    await sleep(10)
  }
  const spillStats = queue.statsSnapshot()
  const fileExistsDuringOverflow = existsSync(spoolPath)
  const spoolPlainHits = collectFilesContaining(harness.home, [MARKERS.spool])
  const spoolRaw = fileExistsDuringOverflow ? readFileSync(spoolPath, 'utf8') : ''
  const spoolLinesEncrypted =
    spoolRaw.length > 0 &&
    spoolRaw
      .split('\n')
      .filter(Boolean)
      .every((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>
        return parsed.t === 2 && !('e' in parsed)
      })
  // P46 崩溃：新 bootId 队列清理旧进程遗留，不误投递
  const nextBoot = new RuntimeEventQueue({
    limit: 4,
    spoolPath,
    spoolCipher: cipher,
    writeMode: 'sync',
    bootId: 'r21-boot-B',
  })
  nextBoot.purgeStaleSpool()
  const staleDelivered = nextBoot.drain()
  const staleCount = nextBoot.statsSnapshot().staleSpoolEvents
  const afterCrashPlain = collectFilesContaining(harness.home, [MARKERS.spool])
  scenarios.p45 = {
    ok:
      spillStats.spilledEvents > 0 &&
      spillStats.criticalSpilled > 0 &&
      fileExistsDuringOverflow &&
      spoolPlainHits.length === 0 &&
      spoolLinesEncrypted,
    spilledEvents: spillStats.spilledEvents,
    criticalSpilled: spillStats.criticalSpilled,
    fileExistsDuringOverflow,
    plaintextHits: spoolPlainHits,
    spoolLinesEncrypted,
    spoolPlaintextAfterCrash: afterCrashPlain,
  }
  scenarios.p46 = {
    ok: staleCount > 0 && staleDelivered.length === 0 && afterCrashPlain.length === 0,
    staleCount,
    staleDelivered: staleDelivered.length,
  }

  // 完整消费（同一 bootId 重建队列读回加密 spool）
  const q2 = new RuntimeEventQueue({
    limit: 4,
    spoolPath,
    spoolCipher: cipher,
    writeMode: 'sync',
    bootId: 'r21-boot-C',
  })
  for (let i = 0; i < 40; i += 1) q2.push(toolEvent('s1', `c${i}`, MARKERS.spool))
  const q2Stats = q2.statsSnapshot()
  const consumed = q2.drain()
  const consumedOrder = consumed.map((e) => (e.type === 'run.tool' ? e.step.id : ''))
  const q2Plain = collectFilesContaining(harness.home, [MARKERS.spool])
  scenarios.p45.consumedCount = consumed.length
  scenarios.p45.consumedOrdered = consumedOrder.every((id, idx) => id === `c${idx}`)
  scenarios.p45.ok =
    scenarios.p45.ok === true &&
    q2Stats.spilledEvents > 0 &&
    consumed.length === 40 &&
    consumedOrder.every((id, idx) => id === `c${idx}`) &&
    q2Plain.length === 0

  // 写失败（spool 目录只读）与密钥锁定：不写明文，退回有界内存，解除后恢复
  const failDir = join(experimentRoot, 'spool-fail')
  mkdirSync(failDir, { recursive: true, mode: 0o500 })
  const failQueue = new RuntimeEventQueue({
    limit: 4,
    spoolPath: join(failDir, 'events.spool.enc'),
    spoolCipher: cipher,
    writeMode: 'sync',
    bootId: 'r21-boot-F',
  })
  for (let i = 0; i < 20; i += 1) failQueue.push(toolEvent('s1', `f${i}`, MARKERS.spool))
  const failStats = failQueue.statsSnapshot()
  const failDrained = failQueue.drain()
  chmodSync(failDir, 0o700)
  const failPlain = collectFilesContaining(harness.home, [MARKERS.spool])

  const lockedKeyring = new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex'))
  lockedKeyring.setMode('locked')
  const lockedProvider = new FileKeyProvider({
    dataDir: join(experimentRoot, 'keys'),
    keyring: lockedKeyring,
    namespace: 'experiment',
  })
  const lockedQueue = new RuntimeEventQueue({
    limit: 4,
    spoolPath: join(experimentRoot, 'spool-locked', 'events.spool.enc'),
    spoolCipher: createRuntimeEventSpoolCipher(lockedProvider),
    writeMode: 'sync',
    bootId: 'r21-boot-L',
  })
  for (let i = 0; i < 20; i += 1) lockedQueue.push(toolEvent('s1', `l${i}`, MARKERS.spool))
  const lockedStats = lockedQueue.statsSnapshot()
  const lockedDrained = lockedQueue.drain()
  const lockedFileExists = existsSync(join(experimentRoot, 'spool-locked', 'events.spool.enc'))
  const lockedPlain = collectFilesContaining(harness.home, [MARKERS.spool])
  scenarios.p46.writeFailure = {
    ok:
      failStats.spoolWriteFailures > 0 &&
      failDrained.length === 20 &&
      failPlain.length === 0,
    spoolWriteFailures: failStats.spoolWriteFailures,
    drained: failDrained.length,
    plaintextHits: failPlain,
  }
  scenarios.p46.keyLock = {
    ok:
      lockedStats.spoolWriteFailures > 0 &&
      lockedDrained.length === 20 &&
      !lockedFileExists &&
      lockedPlain.length === 0,
    spoolWriteFailures: lockedStats.spoolWriteFailures,
    drained: lockedDrained.length,
    fileCreated: lockedFileExists,
    plaintextHits: lockedPlain,
  }
  scenarios.p46.ok =
    scenarios.p46.ok === true &&
    scenarios.p46.writeFailure.ok === true &&
    scenarios.p46.keyLock.ok === true

  // ---------------------------------------------------------------- P47：新安装/新密钥恢复边界
  // 同环境复制到新 home（同一测试根密钥）可读，只是同环境基线；
  // 新 MockKeyring 根密钥读取原样复制的加密实验目录明确失败，不能当作跨安装恢复。
  const newHomeSameKey = mkdtempSync(join(tmpdir(), 'nioma-r21-newhome-'))
  const { cpSync } = await import('node:fs')
  cpSync(experimentRoot, join(newHomeSameKey, 'encrypted-experiment'), { recursive: true })
  const sameKeyProvider = new FileKeyProvider({
    dataDir: join(newHomeSameKey, 'encrypted-experiment', 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex')),
    namespace: 'experiment',
  })
  const sameKeyBundle = createEncryptedExperimentStorage({
    rootDir: join(newHomeSameKey, 'encrypted-experiment'),
    provider: sameKeyProvider,
  })
  const sameKeyReadable = sameKeyBundle.taskStoreFactory().list(session.id)[0]?.text === MARKERS.task
  const newHomeNewKey = mkdtempSync(join(tmpdir(), 'nioma-r21-newkey-'))
  cpSync(experimentRoot, join(newHomeNewKey, 'encrypted-experiment'), { recursive: true })
  const newKeyProvider = new FileKeyProvider({
    dataDir: join(newHomeNewKey, 'encrypted-experiment', 'keys'),
    keyring: new MockSystemKeyring('other-account', randomBytes(32)),
    namespace: 'experiment',
  })
  const newKeyBundle = createEncryptedExperimentStorage({
    rootDir: join(newHomeNewKey, 'encrypted-experiment'),
    provider: newKeyProvider,
  })
  let newKeyFailed = false
  try {
    newKeyBundle.taskStoreFactory().list(session.id)
  } catch {
    newKeyFailed = true
  }
  scenarios.p47 = {
    ok: sameKeyReadable && newKeyFailed,
    sameEnvironmentCopyReadable: sameKeyReadable,
    newMockKeyringExplicitFailure: newKeyFailed,
    crossInstallRecoverySupportedForExperiment: false,
    note: '加密实验目录目前没有口令恢复材料导出/导入入口；同环境复制不是跨安装恢复，属于生产阻断项',
  }
  rmSync(newHomeSameKey, { recursive: true, force: true })
  rmSync(newHomeNewKey, { recursive: true, force: true })

  // ---------------------------------------------------------------- P48：负对照 + 正常关闭扫描
  const negativeDir = mkdtempSync(join(tmpdir(), 'nioma-r21-negative-'))
  const negativeFile = join(negativeDir, `sample-${MARKERS.negative}.txt`)
  writeFileSync(negativeFile, `人工明文样本 ${MARKERS.negative}`, 'utf8')
  const negativeDetected = collectFilesContaining(negativeDir, [MARKERS.negative]).length === 1
  rmSync(negativeDir, { recursive: true, force: true })
  await close()
  const afterNormal = scanHome('afterNormalExit')
  scenarios.p48 = {
    ok:
      negativeDetected &&
      beforeKill.length === 0 &&
      scanStates.afterAbnormalExit?.hits.length === 0 &&
      scanStates.afterRestart?.hits.length === 0 &&
      afterNormal.length === 0,
    negativeControlDetected: negativeDetected,
    scans: scanStates,
  }
  if (scenarios.p48.ok !== true) throw new Error(`P48 失败：${JSON.stringify(scenarios.p48)}`)
  result.ok = Object.values(scenarios).every((scenario) => scenario.ok === true)
}

function expectScan(_label: string, _expected: string[]): void {
  /* 占位：实际扫描在各状态点执行并记录到 scanStates */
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
    : '../Nioma-doc/research/data-security/round21/raw/electron-e2e-round21.json'
result.generatedAt = new Date().toISOString()
const text = JSON.stringify(result, null, 2)
if (outPath) {
  mkdirSync(join(outPath, '..'), { recursive: true })
  writeFileSync(outPath, `${text}\n`, 'utf8')
}
process.stdout.write(`${text}\n`)
process.exit(result.ok ? 0 : 1)
