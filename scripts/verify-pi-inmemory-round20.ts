/**
 * 第二十轮：Pi SDK 1.10 内存会话（SessionManager.inMemory）行为验证脚本。
 *
 * 只使用 SDK 公开 API（SessionManager.inMemory/branch/appendCompaction/
 * createBranchedSession、buildSessionContext、createAgentSession、AgentSession
 * .prompt/.compact/.subscribe），不修改 node_modules，不调用付费模型。
 *
 * 输出 round20/raw/pi-inmemory-verification.json：
 * - 内存模式是否写文件、header/entries 导出与重建是否一致；
 * - 分支、压缩、createBranchedSession 在内存模式下的语义；
 * - 真实 AgentSession（本地 Mock Provider）在内存模式下运行、重建、恢复后
 *   模型实际收到的上下文是否一致。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { buildChannelRunModel, buildProviderRegistration } from '../apps/desktop/src/main/services/channel-model'

const MODEL_ID = 'verify-model'
const PROVIDER_ID = 'nioma-verify'

interface Args {
  out: string
}
function parseArgs(argv: string[]): Args {
  let out = '../Nioma-doc/research/data-security/round20/raw/pi-inmemory-verification.json'
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') out = argv[++i] ?? out
  }
  return { out }
}

function userMessage(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }
}
function assistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: PROVIDER_ID,
    model: MODEL_ID,
    usage: {
      input: 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

/** 规范化树结构：保留 entry id/parentId/type/role 与压缩信息，便于跨模式比对。 */
function treeShape(manager: pi.SessionManager): unknown {
  const tree = manager.getTree() as Array<{ entry?: Record<string, unknown>; children?: unknown[]; label?: unknown }>
  const normalize = (node: {
    entry?: Record<string, unknown>
    children?: unknown[]
    label?: unknown
  }): Record<string, unknown> => {
    const entry = node.entry ?? {}
    const message = entry.message as { role?: string; content?: unknown } | undefined
    return {
      id: entry.id,
      parentId: entry.parentId,
      type: entry.type,
      ...(message?.role ? { role: message.role } : {}),
      ...(entry.type === 'compaction'
        ? {
            compaction: {
              firstKeptEntryId: entry.firstKeptEntryId,
              summaryChars: typeof entry.summary === 'string' ? entry.summary.length : 0,
              hasSystemMessage: Boolean(entry.systemMessage),
            },
          }
        : {}),
      children: (node.children ?? []).map((child) => normalize(child as never)),
    }
  }
  return tree.map((node) => normalize(node))
}

function contextMessages(manager: pi.SessionManager): Array<Record<string, unknown>> {
  const { messages } = manager.buildSessionContext()
  return messages.map((message) => {
    const record = message as { role?: string; content?: unknown; summary?: string; toolCallId?: string; toolName?: string; isError?: boolean }
    return {
      role: record.role,
      ...(record.summary !== undefined ? { summary: record.summary } : {}),
      ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
      ...(record.toolName ? { toolName: record.toolName } : {}),
      ...(record.isError !== undefined ? { isError: record.isError } : {}),
      content: record.content,
    }
  })
}

interface MockRequest {
  index: number
  messages: Array<{ role?: string; content?: unknown }>
}
interface MockServer {
  url: string
  requests: MockRequest[]
  stop(): void
}
async function startMockServer(): Promise<MockServer> {
  const requests: MockRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let messages: Array<{ role?: string; content?: unknown }> = []
      try {
        const body = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> }
        messages = Array.isArray(body.messages) ? body.messages : []
      } catch {
        messages = []
      }
      const index = requests.length
      requests.push({ index, messages })
      const last = messages[messages.length - 1]
      const lastText =
        typeof last?.content === 'string'
          ? last.content
          : Array.isArray(last?.content)
            ? last.content.map((part) => String((part as { text?: string })?.text ?? '')).join('')
            : ''
      const reply = `MOCK_REPLY_${index}: ${lastText.slice(0, 40)}`
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: `chatcmpl-verify-${index}`,
          object: 'chat.completion.chunk',
          model: MODEL_ID,
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) +
        '\n\n'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(chunk({ role: 'assistant', content: reply }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
    })
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    stop() {
      try {
        server.close()
      } catch {
        /* ignore */
      }
    },
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const home = mkdtempSync(join(tmpdir(), 'nioma-pi-inmemory-verify-'))
  const project = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(project, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  process.env.PI_CODING_AGENT_DIR = agentDir

  const report: Record<string, unknown> = {
    piVersion: (
      JSON.parse(
        readFileSync(join(process.cwd(), 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8'),
      ) as { version: string }
    ).version,
    node: process.version,
  }

  // 1) 基础 API 语义：内存模式不落盘、header/entries 可导出重建
  const cwd = project
  const memory = pi.SessionManager.inMemory(cwd)
  const header = memory.getHeader()
  memory.appendModelChange(PROVIDER_ID, MODEL_ID)
  const u1 = memory.appendMessage(userMessage('第一轮问题 U1'))
  const a1 = memory.appendMessage(assistantMessage('第一轮回答 A1'))
  const u2 = memory.appendMessage(userMessage('第二轮问题 U2'))
  const a2 = memory.appendMessage(assistantMessage('第二轮回答 A2'))
  const exportedHeader = memory.getHeader()
  const exportedEntries = memory.getEntries()
  const originalContext = contextMessages(memory)
  const originalTree = treeShape(memory)

  const restored = pi.SessionManager.inMemory(cwd, undefined, [
    JSON.parse(JSON.stringify(exportedHeader)),
    ...JSON.parse(JSON.stringify(exportedEntries)),
  ])
  report.basic = {
    isPersisted: memory.isPersisted(),
    sessionFile: memory.getSessionFile() ?? null,
    sessionDir: memory.getSessionDir(),
    headerType: header?.type,
    headerVersion: header?.version,
    headerHasCwd: typeof header?.cwd === 'string',
    entryIds: [u1, a1, u2, a2],
    entriesHaveParentChain:
      exportedEntries[0]?.parentId === null &&
      exportedEntries.slice(1).every((entry) => typeof entry.parentId === 'string'),
    exportedEntryCount: exportedEntries.length,
    restoreEntryCount: restored.getEntryCount(),
    restoreLeafMatches: restored.getLeafId() === memory.getLeafId(),
    restoreTreeMatches: JSON.stringify(treeShape(restored)) === JSON.stringify(originalTree),
    restoreContextMatches: JSON.stringify(contextMessages(restored)) === JSON.stringify(originalContext),
    restoreHeaderIdMatches: restored.getHeader()?.id === exportedHeader?.id,
    filesInProject: readdirSync(project),
    filesInSessionDir: readdirSync(sessionDir),
    agentDirFiles: readdirSync(agentDir),
  }

  // 2) 分支 + 压缩（内存模式）
  restored.branch(a1)
  const branchFromA1 = restored.getBranch().map((entry) => entry.id)
  const c1 = restored.appendMessage(userMessage('分支问题 C1'))
  const c1Reply = restored.appendMessage(assistantMessage('分支回答 C1R'))
  const compactId = restored.appendCompaction('压缩摘要 SUMMARY_MARKER', a1, 120)
  const u3 = restored.appendMessage(userMessage('压缩后问题 U3'))
  const restored2 = pi.SessionManager.inMemory(cwd, undefined, [
    JSON.parse(JSON.stringify(restored.getHeader())),
    ...JSON.parse(JSON.stringify(restored.getEntries())),
  ])
  report.branchAndCompaction = {
    branchPathLength: branchFromA1.length,
    branchAppendedIds: [c1, c1Reply],
    compactionId: compactId,
    compactionEntryParent: restored.getEntry(compactId)?.parentId,
    entriesAfterBranch: restored.getEntryCount(),
    restoreAfterCompactionTreeMatches:
      JSON.stringify(treeShape(restored2)) === JSON.stringify(treeShape(restored)),
    restoreAfterCompactionContextMatches:
      JSON.stringify(contextMessages(restored2)) === JSON.stringify(contextMessages(restored)),
    contextRoles: contextMessages(restored).map((item) => item.role),
    contextIncludesSummary: JSON.stringify(contextMessages(restored)).includes('SUMMARY_MARKER'),
    contextExcludesBranchedOutA2: !JSON.stringify(contextMessages(restored)).includes('A2'),
    u3Persisted: restored.getEntry(u3) !== undefined,
    filesInProjectAfter: readdirSync(project),
    filesInSessionDirAfter: readdirSync(sessionDir),
  }

  // 3) createBranchedSession：比对文件模式与内存模式的分支结果
  const fileDir = join(home, 'file-sessions')
  mkdirSync(fileDir, { recursive: true })
  const fileManager = pi.SessionManager.create(cwd, fileDir)
  fileManager.appendMessage(userMessage('文件模式 U1'))
  const fA1 = fileManager.appendMessage(assistantMessage('文件模式 A1'))
  fileManager.appendMessage(userMessage('文件模式 U2'))
  fileManager.appendMessage(assistantMessage('文件模式 A2'))
  const fileLeaf = fA1
  const sourceHeaderId = fileManager.getHeader()?.id
  const inMemoryForBranch = pi.SessionManager.inMemory(cwd, undefined, [
    JSON.parse(JSON.stringify(fileManager.getHeader())),
    ...JSON.parse(JSON.stringify(fileManager.getEntries())),
  ])
  const fileBranchedPath = fileManager.createBranchedSession(fileLeaf)
  const memoryBranchedReturn = inMemoryForBranch.createBranchedSession(fileLeaf)
  const fileBranchedEntries = fileManager.getEntries()
  const memoryBranchedEntries = inMemoryForBranch.getEntries()
  report.createBranchedSession = {
    fileModeReturnedPath: typeof fileBranchedPath === 'string' && fileBranchedPath.length > 0,
    memoryModeReturnedPath: memoryBranchedReturn ?? null,
    memoryBranchEntryCount: memoryBranchedEntries.length,
    fileBranchEntryCount: fileBranchedEntries.length,
    sourceHeaderIdPreservedBeforeBranch: typeof sourceHeaderId === 'string',
    entryIdAndParentSequenceMatches:
      JSON.stringify(fileBranchedEntries.map((e) => ({ id: e.id, parentId: e.parentId, type: e.type }))) ===
      JSON.stringify(memoryBranchedEntries.map((e) => ({ id: e.id, parentId: e.parentId, type: e.type }))),
    memoryHeaderSessionIdChanged: inMemoryForBranch.getHeader()?.id !== sourceHeaderId,
    memoryHeaderParentSession: inMemoryForBranch.getHeader()?.parentSession ?? null,
    fileHeaderParentSessionIsPath: typeof fileManager.getHeader()?.parentSession === 'string',
    memoryContextMatchesFileContext:
      JSON.stringify(contextMessages(inMemoryForBranch)) === JSON.stringify(contextMessages(fileManager)),
    filesWrittenInProject: readdirSync(project),
  }

  // 4) 真实 AgentSession + 本地 Mock Provider：内存模式运行、重建、恢复、压缩
  const mock = await startMockServer()
  const known = {
    id: MODEL_ID,
    name: MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 8192,
  }
  const model = buildChannelRunModel({
    channel: { provider: 'openai-compatible', baseUrl: `${mock.url}/v1`, modelId: MODEL_ID },
    providerId: PROVIDER_ID,
    hasImages: false,
    known,
  })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  modelRuntime.registerProvider(
    PROVIDER_ID,
    buildProviderRegistration(model, 'local-key', { known }) as unknown as Parameters<
      typeof modelRuntime.registerProvider
    >[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
    retry: { enabled: false, maxRetries: 0 },
  })
  const openSession = async (manager: pi.SessionManager): Promise<pi.AgentSession> => {
    const resourceLoader = new pi.DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager,
      noContextFiles: true,
      noSkills: true,
      noExtensions: true,
    })
    await resourceLoader.reload()
    const created = await pi.createAgentSession({
      model,
      modelRuntime,
      sessionManager: manager,
      settingsManager,
      resourceLoader,
      cwd: project,
      tools: [],
      customTools: [],
    })
    return created.session
  }

  const sessionManager1 = pi.SessionManager.inMemory(cwd)
  const session1 = await openSession(sessionManager1)
  const observedEvents: string[] = []
  session1.subscribe((event) => observedEvents.push(event.type))
  await session1.prompt('真实提示 TURN1_MARKER')
  await session1.prompt('真实提示 TURN2_MARKER')
  const entriesAfterTwo = sessionManager1.getEntries()
  const exportedAfterTwo = {
    header: JSON.parse(JSON.stringify(sessionManager1.getHeader())),
    entries: JSON.parse(JSON.stringify(entriesAfterTwo)),
  }
  session1.dispose()

  // 重建：用导出数据重新构造内存会话并继续第三轮，核对模型收到的完整上下文。
  const restoredManager = pi.SessionManager.inMemory(cwd, undefined, [
    exportedAfterTwo.header,
    ...exportedAfterTwo.entries,
  ])
  const session2 = await openSession(restoredManager)
  await session2.prompt('真实提示 TURN3_MARKER')
  const thirdRequest = mock.requests[mock.requests.length - 1]
  const thirdRequestText = JSON.stringify(thirdRequest?.messages ?? [])
  const entriesAfterThree = restoredManager.getEntries()
  const headerAfterThree = JSON.parse(JSON.stringify(restoredManager.getHeader()))
  session2.dispose()

  // 手动压缩：在恢复出的历史后追加足够规模的合成历史，确保超过保留窗口。
  const compactBase = pi.SessionManager.inMemory(cwd, undefined, [
    headerAfterThree,
    ...JSON.parse(JSON.stringify(entriesAfterThree)),
  ])
  for (let i = 0; i < 6; i += 1) {
    compactBase.appendMessage(userMessage(`长历史问题 ${i} ` + 'Q'.repeat(2000)))
    compactBase.appendMessage(assistantMessage(`长历史回答 ${i} ` + 'A'.repeat(2000)))
  }
  const beforeCompactCount = compactBase.getEntries().length
  const session3 = await openSession(compactBase)
  let compactOk = false
  let compactError: string | null = null
  try {
    await session3.compact()
    compactOk = true
  } catch (error) {
    compactError = error instanceof Error ? error.message : String(error)
  }
  session3.dispose()
  const entriesAfterCompact = compactBase.getEntries()
  const compactEntry = entriesAfterCompact.find((entry) => entry.type === 'compaction')
  const compactProjection = contextMessages(compactBase)

  const finalManager = pi.SessionManager.inMemory(cwd, undefined, [
    JSON.parse(JSON.stringify(compactBase.getHeader())),
    ...JSON.parse(JSON.stringify(entriesAfterCompact)),
  ])
  report.agentSession = {
    promptRequests: mock.requests.length,
    firstTurnRequestHadUser: JSON.stringify(mock.requests[0]?.messages ?? []).includes('TURN1_MARKER'),
    secondTurnSawFirstReply: JSON.stringify(mock.requests[1]?.messages ?? []).includes('MOCK_REPLY_0'),
    thirdTurnAfterRestoreSawHistory:
      thirdRequestText.includes('TURN1_MARKER') &&
      thirdRequestText.includes('MOCK_REPLY_0') &&
      thirdRequestText.includes('TURN2_MARKER') &&
      thirdRequestText.includes('TURN3_MARKER'),
    entriesAfterTwo: entriesAfterTwo.length,
    messageEntryRoles: entriesAfterTwo
      .filter((entry) => entry.type === 'message')
      .map((entry) => (entry as { message?: { role?: string } }).message?.role),
    entriesAfterThree: entriesAfterThree.length,
    compactOk,
    compactError,
    manualCompactionAddedEntry: entriesAfterCompact.length > beforeCompactCount,
    compactEntryHasSummary: Boolean(compactEntry && (compactEntry as { summary?: string }).summary),
    compactProjectionRoles: compactProjection.map((item) => item.role),
    finalRestoreTreeMatches:
      JSON.stringify(treeShape(finalManager)) === JSON.stringify(treeShape(compactBase)),
    finalRestoreContextMatches:
      JSON.stringify(contextMessages(finalManager)) === JSON.stringify(contextMessages(compactBase)),
    observedEventTypes: [...new Set(observedEvents)],
    filesInProject: readdirSync(project),
    filesInDefaultPiSessionDir: existsSync(join(agentDir, 'sessions'))
      ? (readdirSync(join(agentDir, 'sessions'), { recursive: true }) as string[])
      : [],
    filesInExplicitSessionDir: readdirSync(sessionDir),
  }

  try {
    writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    console.log(JSON.stringify({ ok: true, out: args.out, report }, null, 2))
  } finally {
    mock.stop()
    rmSync(home, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
