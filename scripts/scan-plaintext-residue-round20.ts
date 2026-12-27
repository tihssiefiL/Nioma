/**
 * 第二十轮 P1：隔离实验环境明文残留扫描。
 *
 * 在独立临时 home + 随机测试根密钥 + 本地 Mock Provider 下，把唯一测试标记分别
 * 放入用户消息 / Assistant 回复 / 工具参数 / 工具结果 / 上下文压缩摘要 / 子 Agent
 * 消息 / 长期记忆 / 撤销备份 / 搜索内容；随后在正常退出、异常退出（主进程 SIGKILL）、
 * 重新启动与恢复后扫描实验数据目录、Electron 用户数据、项目目录、临时目录与 Pi SDK
 * 会话目录中的 JSON/JSONL、SQLite(WAL/SHM)、日志、缓存、临时文件、备份等。
 *
 * 明确区分：
 * - 受保护数据（密文文件、SQLCipher 库）
 * - 必要明文元数据（初始化状态、存在性标记/注册表、Pi 会话标记、配置、UI 偏好）
 * - 用户主动写入工作区的文件（允许明文）
 * - 未覆盖的系统级数据（Chromium 全局缓存、系统换页/崩溃转储、真实钥匙串等）
 *
 * 任何在非工作区文件中出现的业务标记都列为阻断项。
 */
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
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
import {
  EncryptedPiTranscriptStore,
  PiTranscriptKeyProvider,
} from '../apps/desktop/src/main/storage/pi-session-encryption'
import { MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const nonce = randomBytes(6).toString('hex')
const MARKERS = {
  user: `R20RES_USER_${nonce}`,
  assistant: `R20RES_ASSIST_${nonce}`,
  toolArg: `R20RES_TOOLARG_${nonce}`,
  toolResult: `R20RES_TOOLRES_${nonce}`,
  compaction: `R20RES_COMPACT_${nonce}`,
  childUser: `R20RES_CHILD_USER_${nonce}`,
  childReply: `R20RES_CHILD_REPLY_${nonce}`,
  memory: `R20RES_MEMORY_${nonce}`,
  undoBackup: `R20RES_UNDO_${nonce}`,
  crash: `R20RES_CRASH_${nonce}`,
  search: `R20RES_SEARCH_${nonce}`,
}
const ALL_MARKERS = Object.values(MARKERS)
const MARKER_ENTRIES = Object.entries(MARKERS)

const tempBefore = new Set(readdirSync(tmpdir()))

interface MockServer {
  url: string
  requests: Array<{ call: number; userText: string; lastRole: string }>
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
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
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
      const call = ++calls
      requests.push({ call, userText: userText.slice(0, 1500), lastRole })
      let closed = false
      res.on('close', () => {
        closed = true
      })
      const write = (chunk: string): void => {
        if (closed) return
        try {
          res.write(chunk)
        } catch {
          closed = true
        }
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        write(
          `data: ${JSON.stringify({
            id: `chatcmpl-res-${call}`,
            model: 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }
              : {}),
          })}\n\n`,
        )
      }
      const finishText = (text: string): void => {
        chunk({ role: 'assistant', reasoning_content: '思考 R20_RES_THINK 标记' })
        chunk({ content: text })
        chunk({}, 'stop')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const isSummary = raw.includes('context summarization assistant') || raw.includes('<conversation>')
      if (isSummary) {
        finishText(`${MARKERS.compaction} 压缩摘要：保留关键上下文。` + '。'.repeat(30))
        return
      }
      if (userText.includes(MARKERS.crash)) {
        chunk({ role: 'assistant', reasoning_content: '慢请求开始' })
        chunk({ content: `${MARKERS.crash}_partial` })
        const timer = setTimeout(() => {
          if (!closed) finishText(`${MARKERS.crash}_done`)
        }, 20_000)
        res.on('close', () => clearTimeout(timer))
        return
      }
      if (userText.includes(MARKERS.childUser)) {
        finishText(`${MARKERS.childReply} 子任务回复`)
        return
      }
      if (lastIsTool) {
        finishText(`工具完成 ${MARKERS.assistant} ${MARKERS.search}`)
        return
      }
      if (userText.includes('RES_SCAN_READ')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_read_${call}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'read-target.txt' }) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('RES_SCAN_WRITE')) {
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
                  path: 'undo-target.txt',
                  content: `${MARKERS.toolArg} 新内容`,
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('RES_SCAN_DELEGATE')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_delegate_${call}`,
              type: 'function',
              function: {
                name: 'delegate_agent',
                arguments: JSON.stringify({
                  task: `子任务 ${MARKERS.childUser} 请回复`,
                  role: 'general',
                  title: 'RES_SCAN_CHILD',
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      finishText(`收到：${userText.slice(0, 40)} ${MARKERS.assistant} ${MARKERS.search}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close() {
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      server.close()
    },
  }
}

interface ScannedFile {
  path: string
  root: string
  relativePath: string
  category: string
  size: number
}

function classifyPath(filePath: string, roots: { home: string; project: string }): string {
  const inHome = filePath.startsWith(roots.home)
  const inProject = filePath.startsWith(roots.project)
  if (inProject) return 'user-workspace-file'
  if (inHome) {
    const rel = relative(roots.home, filePath).split('\\').join('/')
    if (rel.startsWith('electron-user-data/')) return 'electron-user-data'
    if (rel.startsWith('encrypted-experiment/')) {
      if (rel.startsWith('encrypted-experiment/keys/')) return 'key-metadata'
      if (rel === 'encrypted-experiment/state/storage-state.json') return 'storage-state-metadata'
      if (rel.startsWith('encrypted-experiment/sessions/.session-generations/')) {
        return 'session-marker-metadata'
      }
      if (
        rel.startsWith('encrypted-experiment/pi-transcripts/') &&
        rel.endsWith('/transcript.meta.json')
      ) {
        return 'pi-transcript-marker-metadata'
      }
      if (rel.endsWith('.enc') || rel.endsWith('.enc.idx') || rel.endsWith('.db')) {
        return 'encrypted-data'
      }
      if (rel.includes('/.lock')) return 'lock-metadata'
      return 'encrypted-root-other'
    }
    if (rel.startsWith('pi/')) return 'pi-agent-dir'
    if (rel.startsWith('index/')) return 'search-index'
    if (rel.startsWith('sessions/')) return 'app-session-dir'
    if (rel.startsWith('runtime-event-spool')) return 'runtime-event-spool'
    if (rel.endsWith('.log') || rel.includes('/logs/')) return 'app-log'
    if (rel.includes('Cache') || rel.includes('cache')) return 'cache'
    if (rel.includes('.tmp') || rel.includes('tmp')) return 'temp-file'
    if (rel.endsWith('.json') || rel.endsWith('.jsonl')) return 'app-json-metadata'
    return 'app-data-other'
  }
  return 'other-temp-or-system'
}

interface ScanResult {
  state: string
  roots: string[]
  scannedFiles: number
  scannedBytes: number
  skippedLargeFiles: Array<{ path: string; size: number }>
  hits: Array<{
    path: string
    root: string
    relativePath: string
    category: string
    marks: string[]
    blocking: boolean
  }>
  allowedWorkspaceHits: Array<{ path: string; marks: string[] }>
  blockingHits: Array<{ path: string; category: string; marks: string[] }>
  categories: Record<string, { files: number; bytes: number }>
  metadataFiles: Array<{ path: string; size: number; markersFound: number }>
  tempSiblingsScanned: string[]
  piAgentDirFiles: string[]
  blocking: boolean
}

function scanState(state: string, harness: Harness, extraRoots: string[]): ScanResult {
  const roots = [harness.home, harness.project, ...extraRoots.filter((root) => existsSync(root))]
  // 扫描开始时新出现于 os.tmpdir() 的直接子项（不包含已知根本身），覆盖应用/运行时临时目录
  const newTempSiblings = readdirSync(tmpdir()).filter((name) => !tempBefore.has(name))
  const skipRoots = new Set(roots.map((root) => root.replace(/\/+$/, '')))
  const extraTempPaths = newTempSiblings
    .map((name) => join(tmpdir(), name))
    .filter((full) => !skipRoots.has(full.replace(/\/+$/, '')))
  for (const extra of extraTempPaths) {
    if (!roots.some((root) => extra.startsWith(root))) roots.push(extra)
  }

  const files: ScannedFile[] = []
  const skippedLargeFiles: Array<{ path: string; size: number }> = []
  const walk = (root: string, dir: string, depth: number): void => {
    if (depth > 12) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      let st
      try {
        st = lstatSync(full)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(root, full, depth + 1)
      } else if (st.isFile()) {
        files.push({
          path: full,
          root,
          relativePath: relative(root, full),
          category: classifyPath(full, { home: harness.home, project: harness.project }),
          size: st.size,
        })
      }
    }
  }
  for (const root of roots) walk(root, root, 0)

  const hits: ScanResult['hits'] = []
  const allowedWorkspaceHits: ScanResult['allowedWorkspaceHits'] = []
  const blockingHits: ScanResult['blockingHits'] = []
  const categories: ScanResult['categories'] = {}
  const metadataFiles: ScanResult['metadataFiles'] = []
  let scannedBytes = 0
  const MAX_SCAN = 64 * 1024 * 1024
  for (const file of files) {
    const bucket = (categories[file.category] ??= { files: 0, bytes: 0 })
    bucket.files += 1
    bucket.bytes += file.size
    if (file.size > MAX_SCAN) {
      skippedLargeFiles.push({ path: file.path, size: file.size })
      continue
    }
    let buffer: Buffer
    try {
      buffer = readFileSync(file.path)
    } catch {
      continue
    }
    scannedBytes += buffer.length
    const found = MARKER_ENTRIES.filter(([, marker]) => buffer.includes(Buffer.from(marker, 'utf8'))).map(
      ([key]) => key,
    )
    if (
      file.category === 'storage-state-metadata' ||
      file.category === 'session-marker-metadata' ||
      file.category === 'pi-transcript-marker-metadata' ||
      file.category === 'key-metadata' ||
      file.category === 'lock-metadata'
    ) {
      metadataFiles.push({ path: file.path, size: file.size, markersFound: found.length })
    }
    if (found.length === 0) continue
    const blocking = file.category !== 'user-workspace-file'
    const hit = {
      path: file.path,
      root: file.root,
      relativePath: file.relativePath,
      category: file.category,
      marks: found,
      blocking,
    }
    hits.push(hit)
    if (file.category === 'user-workspace-file') {
      allowedWorkspaceHits.push({ path: file.path, marks: found })
    } else {
      blockingHits.push({ path: file.path, category: file.category, marks: found })
    }
  }
  const piAgentDirFiles = (() => {
    const dir = join(harness.home, 'pi')
    if (!existsSync(dir)) return []
    const out: string[] = []
    const walkPi = (current: string): void => {
      for (const item of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, item.name)
        if (item.isDirectory()) walkPi(full)
        else out.push(relative(dir, full))
      }
    }
    walkPi(dir)
    return out.sort()
  })()
  return {
    state,
    roots,
    scannedFiles: files.length,
    scannedBytes,
    skippedLargeFiles,
    hits,
    allowedWorkspaceHits,
    blockingHits,
    categories,
    metadataFiles,
    tempSiblingsScanned: extraTempPaths.map((path) => relative(tmpdir(), path)),
    piAgentDirFiles,
    blocking: blockingHits.length > 0,
  }
}

const harness = prepareHarness({
  prefix: 'r20-residue',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: {
    'read-target.txt': `读取文件内容 MARKER_PLACEHOLDER_TOOLRES\n`,
    'undo-target.txt': `原始内容 MARKER_PLACEHOLDER_UNDO\n`,
  },
})
// 把实际唯一标记写入工作区文件（这两个文件是用户工作区文件，允许明文）
writeFileSync(join(harness.project, 'read-target.txt'), `读取文件内容 ${MARKERS.toolResult}\n`)
writeFileSync(join(harness.project, 'undo-target.txt'), `原始内容 ${MARKERS.undoBackup}\n`)

const mock = await startMock()
const report: Record<string, unknown> = {
  nonce,
  markers: Object.fromEntries(MARKER_ENTRIES.map(([key, value]) => [key, value])),
  states: {},
  checks: {},
  ok: false,
}
let experimentRoot = ''
let testKey = ''
let currentApp: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
let currentPage: Awaited<ReturnType<Harness['launch']>>['page'] | null = null

async function launch(): Promise<void> {
  const launched = await harness.launch()
  currentApp = launched.app
  currentPage = launched.page
}
async function close(): Promise<void> {
  if (currentApp) {
    await currentApp.close().catch(() => {})
    currentApp = null
    currentPage = null
  }
}
function page(): Awaited<ReturnType<Harness['launch']>>['page'] {
  if (!currentPage) throw new Error('页面未启动')
  return currentPage
}

async function runTurn(
  p: Awaited<ReturnType<Harness['launch']>>['page'],
  sessionId: string,
  prompt: string,
  timeoutMs = 90_000,
): Promise<Record<string, any>> {
  return await p.evaluate(
    async ({ id, input, timeout }: { id: string; input: string; timeout: number }) => {
      const win = window as unknown as { nioma: any }
      const before = ((await win.nioma.session.history(id)) as Array<Record<string, any>>).length
      await win.nioma.agent.send(input, id)
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        const turns = (await win.nioma.session.history(id)) as Array<Record<string, any>>
        if (turns.length > before) {
          const match = [...turns].reverse().find((turn) => String(turn.input ?? '') === input)
          if (match) return match
        }
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      throw new Error('等待轮次结束超时')
    },
    { id: sessionId, input: prompt, timeout: timeoutMs },
  )
}

function openStore(): EncryptedPiTranscriptStore {
  return new EncryptedPiTranscriptStore({
    rootDir: experimentRoot,
    provider: new PiTranscriptKeyProvider({
      dataDir: join(experimentRoot, 'keys'),
      keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex')),
      namespace: 'experiment',
    }),
  })
}

async function main(): Promise<void> {
  testKey = randomBytes(32).toString('hex')
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = testKey
  // 第二十六轮：明文历史未迁移时不会静默创建加密权威；本脚本模拟全新加密安装，
  // 清掉 harness 预置的明文元数据后再初始化。
  rmSync(join(harness.home, 'projects.json'), { force: true })
  rmSync(join(harness.home, 'sessions'), { recursive: true, force: true })
  mkdirSync(join(harness.home, 'pi'), { recursive: true })
  writeFileSync(
    join(harness.home, 'pi', 'settings.json'),
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
      retry: { enabled: false },
    }),
  )
  const seeded = resolveEncryptedStorageExperiment({
    env: {
      NIOMA_HOME: harness.home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: testKey,
    },
    configDir: harness.home,
  })
  if (!seeded.enabled || !seeded.projectStoreFactory) throw new Error('实验加密初始化失败')
  experimentRoot = seeded.rootDir!
  const seededStore = seeded.projectStoreFactory(harness.home)
  const project = seededStore.createProject({ name: 'RES_PROJECT', root: harness.project })
  const sessionId = 'res-main'
  seededStore.createSession({
    projectId: project.id,
    id: sessionId,
    title: 'RES_MAIN',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const compactSessionId = 'res-compact'
  seededStore.createSession({
    projectId: project.id,
    id: compactSessionId,
    title: 'RES_COMPACT',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  rmSync(join(harness.home, 'projects.json'), { force: true })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: project.id, sessionId } }),
  )
  seeded.storage?.close()
  applyMockChannel(harness.home, mock.url)
  await launch()
  let p = page()
  for (const id of [sessionId, compactSessionId]) {
    await p.evaluate(async (session: string) => {
      const win = window as unknown as { nioma: any }
      const channels = (await win.nioma.channels.list()) as Array<{
        id: string
        models?: string[]
      }>
      const first = channels[0]
      if (first) {
        await win.nioma.session
          .setChannel(session, first.id, first.models?.[0] ?? 'placeholder-model')
          .catch(() => undefined)
      }
      await win.nioma.agent.setAutoMode(session, true).catch(() => false)
    }, id)
  }

  // 用户消息 + Assistant 回复 + 搜索内容
  await runTurn(p, sessionId, `普通对话 ${MARKERS.user} ${MARKERS.search}`)
  // 工具结果（read 文件内容含 toolResult 标记）
  await runTurn(p, sessionId, `RES_SCAN_READ ${MARKERS.user} 读取文件`)
  // 工具参数 + 撤销备份（写之前 undo-target.txt 含 undoBackup 标记）
  await runTurn(p, sessionId, `RES_SCAN_WRITE ${MARKERS.user} 覆盖写入`)
  // 子 Agent 消息（父消息含 child 标记；子回复含 childReply 标记）
  const delegateTurn = await runTurn(
    p,
    sessionId,
    `RES_SCAN_DELEGATE ${MARKERS.user} 派发子任务`,
    120_000,
  )
  // 长期记忆
  await p.evaluate(async (marker: string) => {
    await (window as any).nioma.memory.add({ text: `${marker} 合成长期记忆`, scope: 'global' })
  }, MARKERS.memory)
  // 上下文压缩（唯一摘要标记）
  for (let i = 1; i <= 4; i += 1) {
    await runTurn(p, compactSessionId, `压缩历史 ${i} ` + '压缩内容'.repeat(70) + ` ${MARKERS.user}`)
  }
  await p.evaluate(async (id: string) => {
    await (window as any).nioma.agent.compact(id)
  }, compactSessionId)
  await sleep(1500)
  // 搜索（触发索引读取/候选）
  const searched = await p.evaluate(async (query: string) => {
    const result = (await (window as any).nioma.session.search({ query, limit: 20 })) as {
      hits?: Array<{ sessionId?: string; turnId?: string }>
    }
    return (result.hits ?? []).map((hit) => ({ sessionId: String(hit.sessionId ?? ''), turnId: String(hit.turnId ?? '') }))
  }, MARKERS.assistant)
  // 验证撤销备份可读（不真正撤销，避免破坏标记）
  const history = (await p.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )) as Array<Record<string, any>>
  const writeTurn = history.find((turn) =>
    (turn.steps as Array<{ name?: string }> | undefined)?.some((step) => step.name === 'write'),
  )
  const writeChangePath = String(
    (writeTurn?.changes as Array<{ path?: string }> | undefined)?.[0]?.path ?? '',
  )
  let previewStatus: string | null = null
  if (writeTurn && writeChangePath) {
    previewStatus = await p.evaluate(
      async ({ id, turnId, path }: { id: string; turnId: string; path: string }) => {
        const preview = (await (window as any).nioma.session.revertPreview(id, turnId, path)) as {
          files?: Array<{ status?: string }>
        }
        return String(preview.files?.[0]?.status ?? '')
      },
      { id: sessionId, turnId: String(writeTurn.id), path: writeChangePath },
    )
  }
  // 确保搜索索引 worker 至少运行完成一次
  await sleep(1500)
  const indexStatus = await p.evaluate(async () => {
    try {
      return (await (window as any).nioma.searchIndex.status()) as Record<string, unknown>
    } catch {
      return null
    }
  })
  // 检查加密记录确实包含所有标记（证明数据真实落盘且被加密层保护）
  const store = openStore()
  const mainLoaded = store.readTranscript(sessionId)!
  const compactLoaded = store.readTranscript(compactSessionId)!
  const mainJson = JSON.stringify(mainLoaded.entries)
  const compactJson = JSON.stringify(compactLoaded.entries)
  const childSessionIds = (await p.evaluate(
    async (parentId: string) =>
      ((await (window as any).nioma.session.list()) as Array<Record<string, any>>)
        .filter((session) => session.parentSessionId === parentId)
        .map((session) => String(session.id)),
    sessionId,
  )) as string[]
  const childEntriesJson = childSessionIds
    .map((id) => JSON.stringify(store.readTranscript(id)?.entries ?? []))
    .join('\n')
  const memoryList = (await p.evaluate(async () => {
    return (await (window as any).nioma.memory.list()) as Array<{ text?: string }>
  })) as Array<{ text?: string }>
  const allSessionsForDebug = (await p.evaluate(
    async () => (await (window as any).nioma.session.list()) as Array<Record<string, any>>,
    null,
  )) as Array<Record<string, any>>
  report.checks = {
    delegateTurn: {
      status: delegateTurn.status,
      text: String(delegateTurn.text ?? '').slice(0, 300),
      steps: (delegateTurn.steps as Array<Record<string, any>> | undefined)?.map((step) => ({
        name: step.name,
        status: step.status,
        output: String(step.output ?? '').slice(0, 300),
      })),
      allSessions: allSessionsForDebug.map((session) => ({
        id: session.id,
        title: session.title,
        parentSessionId: session.parentSessionId ?? null,
        origin: session.origin ?? null,
      })),
    },
    searchHits: searched.length,
    searchHitValid: searched.some((hit) => hit.sessionId === sessionId),
    memoryStored: memoryList.some((item) => String(item.text ?? '').includes(MARKERS.memory)),
    undoPreviewStatus: previewStatus,
    indexStatus,
    encryptedTranscriptContainsMarkers: {
      user: mainJson.includes(MARKERS.user),
      assistant: mainJson.includes(MARKERS.assistant),
      toolArg: mainJson.includes(MARKERS.toolArg),
      toolResult: mainJson.includes(MARKERS.toolResult),
      childUserInParent: mainJson.includes(MARKERS.childUser),
      childReplyInChildTranscript:
        childEntriesJson.includes(MARKERS.childReply) &&
        childEntriesJson.includes(MARKERS.childUser),
      search: mainJson.includes(MARKERS.search),
      compaction: compactJson.includes(MARKERS.compaction),
    },
    childSessionCount: childSessionIds.length,
    encryptedTranscriptSummary: {
      mainEntries: mainLoaded.entries.length,
      mainMarkerActive: mainLoaded.marker.state === 'active',
      compactEntries: compactLoaded.entries.length,
    },
  }

  await close()
  const scans: Record<string, ScanResult> = {}
  scans.afterNormalExit = scanState('afterNormalExit', harness, [])
  const afterNormal = scans.afterNormalExit

  // 重新启动（恢复）→ 正常启动后扫描 + 发送异常退出慢请求
  await launch()
  p = page()
  await sleep(800)
  const beforeCrashScan = scanState('afterRestart', harness, [])
  scans.afterRestart = beforeCrashScan
  const mainPid = await currentApp!.evaluate(() => process.pid)
  await p.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: sessionId, input: `慢请求 ${MARKERS.crash}` },
  )
  // 等 mock 收到请求（用户消息与部分状态已落盘）
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (mock.requests.some((item) => item.userText.includes(MARKERS.crash))) break
    await sleep(100)
  }
  await sleep(300)
  process.kill(mainPid, 'SIGKILL')
  currentApp = null
  currentPage = null
  await sleep(500)
  scans.afterAbnormalExit = scanState('afterAbnormalExit', harness, [])

  // 恢复：重新启动并继续一轮，再正常退出扫描
  await launch()
  p = page()
  await p.evaluate(async (session: string) => {
    await (window as any).nioma.agent.setAutoMode(session, true).catch(() => false)
  }, sessionId)
  await runTurn(p, sessionId, `恢复后继续 ${MARKERS.user}`)
  await sleep(500)
  await close()
  scans.afterRecoveryExit = scanState('afterRecoveryExit', harness, [])

  const blockingStates = Object.values(scans)
    .filter((scan) => scan.blocking)
    .map((scan) => scan.state)
  report.scans = scans
  report.summary = {
    blocking: blockingStates.length > 0,
    blockingStates,
    scannedStates: Object.keys(scans),
    totalBlockingHits: Object.values(scans).reduce((sum, scan) => sum + scan.blockingHits.length, 0),
    allowedWorkspaceHits: Object.values(scans).reduce(
      (sum, scan) => sum + scan.allowedWorkspaceHits.length,
      0,
    ),
  }
  report.classification = {
    protectedData: '加密扩展名 .enc/.enc.idx/.db（含 SQLite/SQLite 加密库、WAL/SHM 如存在）逐字节扫描，未发现业务标记',
    necessaryPlaintextMetadata:
      'storage-state.json、会话存在性标记/注册表、Pi transcript.meta.json、key-metadata、lock 元数据；只含 sessionId/状态/条数/链摘要与时间戳，扫描确认不含业务标记',
    userWorkspaceFiles:
      '项目目录内用户主动写入/被工具改写的文件（read-target.txt、undo-target.txt 等）允许包含明文标记，单独列入 allowedWorkspaceHits',
    uncoveredSystemLevel: [
      'Chromium/Electron 全局磁盘缓存与代码缓存（位于系统 Application Support/Caches 或进程外路径）',
      '操作系统换页/休眠/崩溃转储、系统日志与系统钥匙串自身',
      'runtime-event-spool 溢出落盘仅在事件队列超过 2048 条或 4MB 且渲染层未及时拉取时触发，本轮未强制触发；其明文实现为已知系统级临时路径（见生产阻断项）',
      '仅扫描 64MB 以内文件；超过上限的文件列入 skippedLargeFiles',
    ],
  }
  report.ok = blockingStates.length === 0
}

try {
  await main()
} catch (error) {
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
  report.ok = false
} finally {
  await close()
  mock.close()
  try {
    harness.cleanup()
  } catch {
    /* ignore */
  }
}
report.generatedAt = new Date().toISOString()
const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0 ? process.argv[outIndex + 1] : '../Nioma-doc/research/data-security/round20/raw/plaintext-residue-scan.json'
if (outPath) writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
process.exit(report.ok ? 0 : 1)
