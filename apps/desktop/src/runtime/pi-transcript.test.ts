/**
 * 第二十轮：runtime Pi 会话抽象与真实 Pi SDK（inMemory + 本地 Mock Provider）集成测试。
 *
 * 覆盖：加密会话运行/恢复/多轮上下文、rewind 分支、未完成工具调用恢复（不重放）、
 * 手动压缩落盘、加密分叉、fail-closed（密钥不匹配/门禁阻塞/记录缺失），并核对
 * 全程不产生明文 JSONL 或业务明文残留。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { buildChannelRunModel, buildProviderRegistration } from '../main/services/channel-model'
import {
  EncryptedPiTranscriptStore,
  PiTranscriptError,
  piTranscriptPaths,
  type PiSessionEncryptionConfig,
  type PiTranscriptEntry,
} from '../main/storage/pi-session-encryption'
import { FileKeyProvider, MockSystemKeyring } from '../main/storage/prototype/key-provider'
import {
  forkPiTranscript,
  openPiTranscriptForCompact,
  openPiTranscriptForContext,
  openPiTranscriptRun,
  recoverPendingToolCalls,
} from './pi-transcript'

const MODEL_ID = 'transcript-test-model'
const PROVIDER_ID = 'nioma-transcript-test'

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

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
})

interface MockPi {
  home: string
  project: string
  agentDir: string
  requests: Array<{ index: number; bodyText: string; messages: Array<{ role?: string; content?: unknown }> }>
  model: ReturnType<typeof buildChannelRunModel>
  modelRuntime: Awaited<ReturnType<typeof pi.ModelRuntime.create>>
  openSession(manager: pi.SessionManager): Promise<pi.AgentSession>
}

async function createMockPi(): Promise<MockPi> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-pi-transcript-test-'))
  const project = join(home, 'project')
  const agentDir = join(home, 'agent')
  mkdirSync(project, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const requests: MockPi['requests'] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let messages: Array<{ role?: string; content?: unknown }> = []
      try {
        const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string; content?: unknown }> }
        messages = parsed.messages ?? []
      } catch {
        messages = []
      }
      const index = requests.length
      requests.push({ index, bodyText: raw, messages })
      const last = messages[messages.length - 1]
      const lastText = JSON.stringify(last?.content ?? '')
      const summaryRequest = raw.includes('context summarization assistant') || raw.includes('<conversation>')
      const reply = summaryRequest
        ? 'SUMMARY_FROM_MOCK 压缩摘要内容'
        : `MOCK_REPLY_${index} 针对 ${lastText.slice(0, 40)}`
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: `chatcmpl-transcript-${index}`,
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
  cleanups.push(() => {
    try {
      server.close()
    } catch {
      /* ignore */
    }
    rmSync(home, { recursive: true, force: true })
  })
  process.env.PI_CODING_AGENT_DIR = agentDir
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
    channel: { provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, modelId: MODEL_ID },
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
  return {
    home,
    project,
    agentDir,
    requests,
    model,
    modelRuntime,
    async openSession(manager) {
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
    },
  }
}

function makeConfig(rootDir: string, rootKey = Buffer.alloc(32, 3)): PiSessionEncryptionConfig {
  return {
    mode: 'encrypted',
    rootDir,
    provider: new FileKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring: new MockSystemKeyring('nioma-encryption-experiment', rootKey),
      namespace: 'experiment',
    }),
  }
}

function listAllFiles(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  const walk = (current: string): void => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, item.name)
      if (item.isDirectory()) walk(full)
      else out.push(full)
    }
  }
  walk(dir)
  return out
}

function assertNoPlaintextTranscriptFiles(home: string): void {
  const files = listAllFiles(home)
  // 不应出现明文 JSONL（Pi 文件模式产物）或明文 Pi 指针
  const jsonl = files.filter((file) => file.endsWith('.jsonl'))
  expect(jsonl).toEqual([])
  const piPointers = files.filter((file) => /\/pi\/current\.json$/.test(file))
  expect(piPointers).toEqual([])
  // 加密记录应位于独立的 pi-transcripts 目录
  const transcriptFiles = files.filter((file) => file.includes(`${join('pi-transcripts')}`))
  expect(transcriptFiles.length).toBeGreaterThan(0)
}

describe('runtime Pi 加密会话（真实 Pi SDK + Mock Provider）', () => {
  it('T1 真实 AgentSession 多轮运行、重启恢复后上下文一致，且无明文转录文件', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)

    // 第一轮
    const run1 = openPiTranscriptRun({ pi, sessionId: 'sess-1', cwd: mock.project, config })
    expect(run1.mode).toBe('encrypted')
    expect(run1.sessionFile).toBeUndefined()
    const session1 = await mock.openSession(run1.manager)
    run1.attachSession(session1)
    await session1.prompt('加密第一轮 TURN_ONE_MARKER')
    run1.flushTurn()
    const entriesAfterOne = run1.manager.getEntries()
    session1.dispose()
    run1.closeQuietly()

    const filePath = piTranscriptPaths.file(root, 'sess-1')
    expect(existsSync(filePath)).toBe(true)

    // 第二轮：重新打开（模拟重启）
    const run2 = openPiTranscriptRun({ pi, sessionId: 'sess-1', cwd: mock.project, config })
    expect(run2.manager.getEntries().length).toBe(entriesAfterOne.length)
    const session2 = await mock.openSession(run2.manager)
    run2.attachSession(session2)
    await session2.prompt('加密第二轮 TURN_TWO_MARKER')
    const entriesAfterTwo = run2.manager.getEntries()
    run2.flushTurn()
    session2.dispose()
    run2.closeQuietly()

    const loaded = new EncryptedPiTranscriptStore({
      rootDir: root,
      provider: (config as { provider: FileKeyProvider }).provider,
    }).readTranscript('sess-1')!
    expect(loaded.entries.length).toBe(entriesAfterTwo.length)
    // entry ID / parentId / 顺序必须完整一致
    expect(
      loaded.entries.map((entry) => ({ id: entry.id, parentId: entry.parentId, type: entry.type })),
    ).toEqual(
      entriesAfterTwo.map((entry) => ({ id: entry.id, parentId: entry.parentId, type: entry.type })),
    )
    // 第二轮请求上下文包含第一轮用户消息与回复
    const secondRequestText = JSON.stringify(mock.requests[1]?.messages ?? [])
    expect(secondRequestText).toContain('TURN_ONE_MARKER')
    expect(secondRequestText).toContain('MOCK_REPLY_0')
    // 恢复后第三轮（再开一个内存会话）上下文包含前两轮
    const run3 = openPiTranscriptRun({ pi, sessionId: 'sess-1', cwd: mock.project, config })
    const session3 = await mock.openSession(run3.manager)
    await session3.prompt('加密第三轮 TURN_THREE_MARKER')
    const thirdRequestText = JSON.stringify(mock.requests[mock.requests.length - 1]?.messages ?? [])
    expect(thirdRequestText).toContain('TURN_ONE_MARKER')
    expect(thirdRequestText).toContain('TURN_TWO_MARKER')
    expect(thirdRequestText).toContain('TURN_THREE_MARKER')
    session3.dispose()
    run3.closeQuietly()

    assertNoPlaintextTranscriptFiles(root)
    // 整个 root 目录不出现任何业务明文标记
    for (const file of listAllFiles(root)) {
      const content = readFileSync(file)
      for (const marker of ['TURN_ONE_MARKER', 'TURN_TWO_MARKER', 'MOCK_REPLY_0']) {
        expect(content.includes(Buffer.from(marker))).toBe(false)
      }
    }
  }, 60_000)

  it('T2 rewind/分支：从已有分支点继续，原分支保留且恢复树一致', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)

    const run1 = openPiTranscriptRun({ pi, sessionId: 'sess-branch', cwd: mock.project, config })
    const session1 = await mock.openSession(run1.manager)
    run1.attachSession(session1)
    await session1.prompt('BRANCH_TURN_1')
    await session1.prompt('BRANCH_TURN_2')
    run1.flushTurn()
    const allEntries = run1.manager.getEntries()
    const firstUser = allEntries.find(
      (entry) => entry.type === 'message' && (entry as { message?: { role?: string } }).message?.role === 'user',
    )
    expect(firstUser).toBeDefined()
    session1.dispose()
    run1.closeQuietly()

    // 模拟 rewind：分支到第一条 user entry，再继续新的一轮（父节点是分支点）
    const run2 = openPiTranscriptRun({ pi, sessionId: 'sess-branch', cwd: mock.project, config })
    run2.manager.branch(firstUser!.id)
    const session2 = await mock.openSession(run2.manager)
    run2.attachSession(session2)
    await session2.prompt('BRANCH_TURN_3_NEW')
    run2.flushTurn()
    const branchEntry = run2.manager
      .getEntries()
      .find((entry) => JSON.stringify(entry).includes('BRANCH_TURN_3_NEW'))
    expect(branchEntry).toBeDefined()
    const entriesAfter = run2.manager.getEntries()
    session2.dispose()
    run2.closeQuietly()

    const store = new EncryptedPiTranscriptStore({
      rootDir: root,
      provider: (config as unknown as { provider: FileKeyProvider }).provider,
    })
    const loaded = store.readTranscript('sess-branch')!
    expect(loaded.entries.length).toBe(entriesAfter.length)
    expect(
      loaded.entries.map((entry) => ({ id: entry.id, parentId: entry.parentId })),
    ).toEqual(entriesAfter.map((entry) => ({ id: entry.id, parentId: entry.parentId })))
    // 新分支的父节点是分支点，而不是原分支末尾
    expect(branchEntry!.parentId).toBe(firstUser!.id)
    expect(loaded.entries.some((entry) => JSON.stringify(entry).includes('BRANCH_TURN_2'))).toBe(true)

    // 恢复后的上下文只包含新分支（不包含被回退出当前分支的第二轮）
    const restored = openPiTranscriptForContext({ pi, sessionId: 'sess-branch', cwd: mock.project, config })!
    const contextText = JSON.stringify(restored.manager.buildSessionContext().messages)
    expect(contextText).toContain('BRANCH_TURN_3_NEW')
    expect(contextText).not.toContain('BRANCH_TURN_2')
    restored.close()
  }, 60_000)

  it('T3 未完成工具调用恢复：只补合成 isError 结果，不重放且幂等', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)
    // 手工构造带未完成工具调用的加密会话记录（模拟工具执行中断进程退出）
    const seed = pi.SessionManager.inMemory(mock.project)
    seed.appendMessage(userMessage('执行有副作用工具'))
    seed.appendMessage({
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'call_crash_1', name: 'write', arguments: { path: 'a.txt', content: 'X' } },
      ],
      api: 'openai-completions',
      provider: PROVIDER_ID,
      model: MODEL_ID,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: Date.now(),
    } as never)
    const header = seed.getHeader()!
    const entries = seed.getEntries() as unknown as PiTranscriptEntry[]
    const store = new EncryptedPiTranscriptStore({
      rootDir: root,
      provider: (config as unknown as { provider: FileKeyProvider }).provider,
    })
    store.writeNewTranscript('sess-crash', header as never, entries)

    const run = openPiTranscriptRun({ pi, sessionId: 'sess-crash', cwd: mock.project, config })
    const recovery = run.recoverUnfinishedTools()
    expect(recovery.syntheticResults).toBe(1)
    expect(recovery.calls).toEqual([{ id: 'call_crash_1', name: 'write' }])
    const entriesAfter = run.manager.getEntries()
    expect(entriesAfter.length).toBe(entries.length + 1)
    const synthetic = entriesAfter[entriesAfter.length - 1] as {
      type: string
      parentId: string
      message?: { role?: string; toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> }
    }
    expect(synthetic.type).toBe('message')
    expect(synthetic.parentId).toBe(entries[entries.length - 1]!.id)
    expect(synthetic.message?.role).toBe('toolResult')
    expect(synthetic.message?.toolCallId).toBe('call_crash_1')
    expect(synthetic.message?.isError).toBe(true)
    expect(JSON.stringify(synthetic.message?.content)).toContain('不会自动重新执行')
    // 幂等：同一个管理器再次检查不应重复补写
    expect(recoverPendingToolCalls(run.manager).syntheticResults).toBe(0)
    run.closeQuietly()

    // 重新打开：合成结果已持久化，再次恢复不再重复补写
    const run2 = openPiTranscriptRun({ pi, sessionId: 'sess-crash', cwd: mock.project, config })
    expect(run2.recoverUnfinishedTools().syntheticResults).toBe(0)
    expect(run2.manager.getEntries().length).toBe(entriesAfter.length)
    run2.closeQuietly()
    assertNoPlaintextTranscriptFiles(root)
  }, 60_000)

  it('T4 手动压缩：新增 compaction 记录并加密落盘，历史不被重写', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)
    const seed = pi.SessionManager.inMemory(mock.project)
    for (let i = 0; i < 6; i += 1) {
      seed.appendMessage(userMessage(`COMPACT_HISTORY_Q_${i} ` + 'Q'.repeat(1200)))
      seed.appendMessage(assistantMessage(`COMPACT_HISTORY_A_${i} ` + 'A'.repeat(1200)))
    }
    const store = new EncryptedPiTranscriptStore({
      rootDir: root,
      provider: (config as unknown as { provider: FileKeyProvider }).provider,
    })
    store.writeNewTranscript(
      'sess-compact',
      seed.getHeader() as never,
      seed.getEntries() as unknown as PiTranscriptEntry[],
    )
    const beforeBytes = readFileSync(piTranscriptPaths.file(root, 'sess-compact'))

    const handle = openPiTranscriptForCompact({ pi, sessionId: 'sess-compact', cwd: mock.project, config })!
    expect(handle.mode).toBe('encrypted')
    const session = await mock.openSession(handle.manager)
    const result = await session.compact()
    expect(result.summary).toContain('SUMMARY_FROM_MOCK')
    handle.commitAfterCompact()
    handle.close()
    session.dispose()

    const loaded = store.readTranscript('sess-compact')!
    const compaction = loaded.entries.find((entry) => entry.type === 'compaction')
    expect(compaction).toBeDefined()
    expect(JSON.stringify(compaction)).toContain('SUMMARY_FROM_MOCK')
    // 原历史全部保留（追加式，不重写历史前缀）；createAgentSession 可能补写
    // setup 记录（system/model_change 等），因此新增条目数 >= 1。
    const seedEntries = seed.getEntries()
    expect(loaded.entries.length).toBeGreaterThan(seedEntries.length)
    expect(loaded.entries.slice(0, seedEntries.length).map((entry) => entry.id)).toEqual(
      seedEntries.map((entry) => entry.id),
    )
    const afterBytes = readFileSync(piTranscriptPaths.file(root, 'sess-compact'))
    expect(afterBytes.subarray(0, beforeBytes.length).equals(beforeBytes)).toBe(true)
    expect(loaded.marker.committedEntries).toBe(loaded.entries.length)
    // 恢复后的上下文第一条为压缩摘要，且明文不落盘
    const restored = openPiTranscriptForContext({ pi, sessionId: 'sess-compact', cwd: mock.project, config })!
    const messages = restored.manager.buildSessionContext().messages
    expect(messages[0]?.role).toBe('compactionSummary')
    restored.close()
    for (const file of listAllFiles(root)) {
      expect(readFileSync(file).includes(Buffer.from('SUMMARY_FROM_MOCK'))).toBe(false)
      expect(readFileSync(file).includes(Buffer.from('COMPACT_HISTORY_Q_0'))).toBe(false)
    }
  }, 60_000)

  it('T5 加密分叉：目标会话写入分支路径（新 header id、父子一致、无明文文件）', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)
    const seed = pi.SessionManager.inMemory(mock.project)
    const u1 = seed.appendMessage(userMessage('FORK_Q1'))
    const a1 = seed.appendMessage(assistantMessage('FORK_A1'))
    seed.appendMessage(userMessage('FORK_Q2'))
    seed.appendMessage(assistantMessage('FORK_A2'))
    const store = new EncryptedPiTranscriptStore({
      rootDir: root,
      provider: (config as unknown as { provider: FileKeyProvider }).provider,
    })
    store.writeNewTranscript(
      'sess-source',
      seed.getHeader() as never,
      seed.getEntries() as unknown as PiTranscriptEntry[],
    )
    const sourceLoaded = store.readTranscript('sess-source')!

    const forked = forkPiTranscript({
      pi,
      sessionId: 'sess-source',
      targetSessionId: 'sess-target',
      leafId: a1,
      cwd: mock.project,
      config,
    })
    expect(forked).toEqual({ transcript: 'encrypted' })
    expect(forked.file).toBeUndefined()
    const targetLoaded = store.readTranscript('sess-target')!
    expect(targetLoaded.header.id).not.toBe(sourceLoaded.header.id)
    // 分支路径仅包含 root→a1（7 条：message/assistant 链）
    const expectedIds = sourceLoaded.entries
      .filter((entry) => {
        const allowed = new Set<string>()
        let current: string | null = a1
        while (current) {
          allowed.add(current)
          const found = sourceLoaded.entries.find((item) => item.id === current)
          current = found?.parentId ?? null
        }
        return allowed.has(entry.id)
      })
      .map((entry) => entry.id)
    expect(targetLoaded.entries.map((entry) => entry.id)).toEqual(expectedIds)
    expect(JSON.stringify(targetLoaded.entries)).toContain('FORK_A1')
    expect(JSON.stringify(targetLoaded.entries)).not.toContain('FORK_Q2')
    expect(u1).toBeTruthy()
    // 目标恢复上下文与分支路径一致
    const restored = openPiTranscriptForContext({
      pi,
      sessionId: 'sess-target',
      cwd: mock.project,
      config,
    })!
    const contextText = JSON.stringify(restored.manager.buildSessionContext().messages)
    expect(contextText).toContain('FORK_Q1')
    expect(contextText).toContain('FORK_A1')
    expect(contextText).not.toContain('FORK_Q2')
    restored.close()
    assertNoPlaintextTranscriptFiles(root)
  }, 60_000)

  it('T6 fail-closed：密钥不匹配/门禁阻塞/记录缺失/损坏都存在明确错误且不产生明文', async () => {
    const mock = await createMockPi()
    const root = mkdtempSync(join(tmpdir(), 'nioma-pi-root-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const config = makeConfig(root)
    const run = openPiTranscriptRun({ pi, sessionId: 'sess-fail', cwd: mock.project, config })
    const session = await mock.openSession(run.manager)
    run.attachSession(session)
    await session.prompt('FAIL_CLOSED_MARKER')
    run.flushTurn()
    session.dispose()
    run.closeQuietly()
    const transcriptFile = piTranscriptPaths.file(root, 'sess-fail')
    const original = readFileSync(transcriptFile)

    // 1) 密钥不匹配
    const wrongKeyConfig = makeConfig(root, Buffer.alloc(32, 9))
    expect(() =>
      openPiTranscriptRun({ pi, sessionId: 'sess-fail', cwd: mock.project, config: wrongKeyConfig }),
    ).toThrowError(PiTranscriptError)
    try {
      openPiTranscriptRun({ pi, sessionId: 'sess-fail', cwd: mock.project, config: wrongKeyConfig })
    } catch (error) {
      expect((error as PiTranscriptError).code).toBe('PI_TRANSCRIPT_KEY_UNAVAILABLE')
      expect((error as PiTranscriptError).causeCode).toBe('KEY_MISMATCH')
    }
    expect(readFileSync(transcriptFile).equals(original)).toBe(true)

    // 2) 门禁阻塞
    expect(() =>
      openPiTranscriptRun({
        pi,
        sessionId: 'sess-fail',
        cwd: mock.project,
        config: { mode: 'blocked', rootDir: root, reason: '测试阻塞', code: 'ENCRYPTION_CONFIG_INCOMPLETE' },
      }),
    ).toThrowError(/PI_TRANSCRIPT_MODE_BLOCKED/)
    expect(() =>
      openPiTranscriptForContext({
        pi,
        sessionId: 'sess-fail',
        cwd: mock.project,
        config: { mode: 'blocked', rootDir: root, reason: '测试阻塞' },
      }),
    ).toThrowError(/PI_TRANSCRIPT_MODE_BLOCKED/)

    // 3) marker 缺失但记录存在：不能当新会话（否则会被空上下文覆盖）
    const markerPath = piTranscriptPaths.marker(root, 'sess-fail')
    const markerRaw = readFileSync(markerPath)
    rmSync(markerPath)
    try {
      openPiTranscriptRun({ pi, sessionId: 'sess-fail', cwd: mock.project, config })
      throw new Error('预期失败')
    } catch (error) {
      expect(error).toBeInstanceOf(PiTranscriptError)
      expect((error as PiTranscriptError).code).toBe('PI_TRANSCRIPT_CORRUPT')
    }
    writeFileSync(markerPath, markerRaw)

    // 4) 记录文件被删除：显式 MISSING，不回退为新建空会话
    const backup = readFileSync(transcriptFile)
    rmSync(transcriptFile)
    try {
      openPiTranscriptRun({ pi, sessionId: 'sess-fail', cwd: mock.project, config })
      throw new Error('预期失败')
    } catch (error) {
      expect(error).toBeInstanceOf(PiTranscriptError)
      expect((error as PiTranscriptError).code).toBe('PI_TRANSCRIPT_MISSING')
    }
    // 不会因此创建任何明文转录文件或新记录
    expect(existsSync(transcriptFile)).toBe(false)
    writeFileSync(transcriptFile, backup)
    expect(openPiTranscriptForContext({ pi, sessionId: 'sess-fail', cwd: mock.project, config })).not.toBeNull()

    // 5) 所有业务明文均未出现在 root 内
    for (const file of listAllFiles(root)) {
      expect(readFileSync(file).includes(Buffer.from('FAIL_CLOSED_MARKER'))).toBe(false)
    }
  }, 60_000)
})
