/**
 * 第二十四轮：Pi SDK 高级恢复语义跨安装验证（真实 Pi SDK + 确定性 Mock Provider）。
 *
 * 在安装 A 构造多轮、rewind/切换分支、fork、压缩后继续、模型切换、工具调用配对、
 * 未完成工具调用、多 Agent 并发等会话；导出恢复归档并在全新安装 B 恢复后，逐项对比
 * SessionManager 公开 API（getEntries/getBranch/getTree/buildSessionContext/leaf/
 * parentId/压缩摘要/toolCallId），并验证恢复后不自动重放副作用工具。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { buildChannelRunModel } from '../main/services/channel-model'
import { EncryptedPiTranscriptStore, type PiSessionEncryptionConfig } from '../main/storage/pi-session-encryption'
import { FileKeyProvider, MockSystemKeyring } from '../main/storage/prototype/key-provider'
import { createInitialStorageState } from '../main/storage/prototype/storage-state'
import { createEncryptedExperimentStorage } from '../main/storage/encrypted-experiment'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from '../main/storage/experiment-recovery'
import {
  forkPiTranscript,
  openPiTranscriptForCompact,
  openPiTranscriptForContext,
  openPiTranscriptRun,
} from './pi-transcript'

const MODEL_ID = 'pi-r24-model'
const PROVIDER_ID = 'nioma-pi-r24'
const now = () => 1_700_000_000_000
const PASSPHRASE = 'r24-pi-advanced-passphrase'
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
      input: 5,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 10,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

interface MockPi {
  project: string
  requests: Array<{ bodyText: string; messages: Array<{ role?: string; content?: unknown }> }>
  openSession(manager: pi.SessionManager): Promise<pi.AgentSession>
}

async function createMockPi(): Promise<MockPi> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-pi-r24-mock-'))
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
      requests.push({ bodyText: raw, messages })
      const summaryRequest = raw.includes('context summarization assistant') || raw.includes('<conversation>')
      const reply = summaryRequest ? 'R24_SUMMARY 压缩摘要内容' : `R24_MOCK_REPLY_${index}`
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: `chatcmpl-r24-${index}`,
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
    (await import('../main/services/channel-model')).buildProviderRegistration(model, 'local-key', {
      known,
    }) as never,
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
    retry: { enabled: false, maxRetries: 0 },
  })
  return {
    project,
    requests,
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

function makeRoot(prefix: string, rootKey: Buffer) {
  const home = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const root = join(home, 'encrypted-experiment')
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring('nioma-encryption-experiment', rootKey),
    namespace: 'experiment',
  })
  return { home, root, provider }
}

function makeEncryptedInstall(prefix: string, rootKey: Buffer) {
  const rootInfo = makeRoot(prefix, rootKey)
  createInitialStorageState({ rootDir: rootInfo.root, installationId: rootInfo.provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({
    rootDir: rootInfo.root,
    provider: rootInfo.provider,
    now,
  })
  return { ...rootInfo, bundle }
}

function listFiles(dir: string): string[] {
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

interface SessionSnapshot {
  header: unknown
  entries: Array<{ id: string; parentId: string | null; type: string }>
  branchIds: string[]
  tree: unknown
  leafId: string | null
  contextMessages: unknown
  chain: string
  committedEntries: number
}

function snapshotSession(
  piModule: typeof pi,
  config: PiSessionEncryptionConfig,
  sessionId: string,
  cwd: string,
): SessionSnapshot {
  const store = new EncryptedPiTranscriptStore({
    rootDir: config.rootDir!,
    provider: config.provider as FileKeyProvider,
    now,
  })
  const loaded = store.readTranscript(sessionId)!
  const handle = openPiTranscriptForContext({ pi: piModule, sessionId, cwd, config })!
  try {
    const manager = handle.manager
    return {
      header: manager.getHeader(),
      entries: manager.getEntries().map((entry) => ({
        id: entry.id,
        parentId: entry.parentId,
        type: entry.type,
      })),
      branchIds: manager.getBranch().map((entry) => entry.id),
      tree: manager.getTree(),
      leafId: manager.getLeafId(),
      contextMessages: manager.buildSessionContext().messages,
      chain: loaded.chain,
      committedEntries: loaded.marker.committedEntries ?? loaded.entries.length,
    }
  } finally {
    handle.close()
  }
}

describe('round24 Pi SDK advanced recovery across installations', () => {
  it('preserves multi-turn/fork/rewind/branch/compaction/model switch/tool pairing/unfinished tool semantics', async () => {
    const mock = await createMockPi()
    const rootKeyA = Buffer.alloc(32, 7)
    const installA = makeEncryptedInstall('nioma-r24-pi-a-', rootKeyA)
    const configA: PiSessionEncryptionConfig = {
      mode: 'encrypted',
      rootDir: installA.root,
      provider: installA.provider,
    }
    const store = installA.bundle.projectStoreFactory(installA.home)
    const project = store.createProject({ name: 'PI_R24_PROJECT', root: mock.project })
    for (const id of [
      'pi-main',
      'pi-fork',
      'pi-compact',
      'pi-tools',
      'pi-agent-1',
      'pi-agent-2',
    ]) {
      store.createSession({
        projectId: project.id,
        id,
        title: id,
        channelId: '',
        modelId: '',
        mode: 'agent',
      })
    }

    // 1) 多轮 + 模型切换 + rewind/切换分支
    const run1 = openPiTranscriptRun({ pi, sessionId: 'pi-main', cwd: mock.project, config: configA })
    const session1 = await mock.openSession(run1.manager)
    run1.attachSession(session1)
    await session1.prompt('MAIN_TURN_1 多轮开始')
    await session1.prompt('MAIN_TURN_2 原分支第二轮')
    run1.manager.appendModelChange('provider-switched', 'model-switched')
    run1.flushTurn()
    const entriesBeforeBranch = run1.manager.getEntries()
    const firstUser = entriesBeforeBranch.find(
      (entry) =>
        entry.type === 'message' &&
        (entry as { message?: { role?: string } }).message?.role === 'user',
    )
    expect(firstUser).toBeDefined()
    // rewind 到第一轮用户消息，切换分支继续
    run1.manager.branch(firstUser!.id)
    await session1.prompt('MAIN_TURN_3 新分支')
    run1.manager.appendModelChange('provider-switched', 'model-switched-2')
    run1.flushTurn()
    const mainLeaf = run1.manager.getLeafId()
    session1.dispose()
    run1.closeQuietly()

    // 2) fork：从主会话分叉子会话
    const forkResult = forkPiTranscript({
      pi,
      sessionId: 'pi-main',
      targetSessionId: 'pi-fork',
      ...(mainLeaf ? { leafId: mainLeaf } : {}),
      cwd: mock.project,
      config: configA,
    })
    expect(forkResult.transcript).toBe('encrypted')

    // 3) 上下文压缩 + 压缩后继续对话
    const seedCompact = pi.SessionManager.inMemory(mock.project)
    for (let i = 0; i < 4; i += 1) {
      seedCompact.appendMessage(userMessage(`COMPACT_Q_${i} ` + 'Q'.repeat(800)))
      seedCompact.appendMessage(assistantMessage(`COMPACT_A_${i} ` + 'A'.repeat(800)))
    }
    new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    }).writeNewTranscript(
      'pi-compact',
      seedCompact.getHeader() as never,
      seedCompact.getEntries() as never,
    )
    const compactHandle = openPiTranscriptForCompact({
      pi,
      sessionId: 'pi-compact',
      cwd: mock.project,
      config: configA,
    })!
    const compactSession = await mock.openSession(compactHandle.manager)
    const compactResult = await compactSession.compact()
    expect(compactResult.summary).toContain('R24_SUMMARY')
    compactHandle.commitAfterCompact()
    compactHandle.close()
    compactSession.dispose()
    const afterCompact = openPiTranscriptRun({
      pi,
      sessionId: 'pi-compact',
      cwd: mock.project,
      config: configA,
    })
    const compactSession2 = await mock.openSession(afterCompact.manager)
    afterCompact.attachSession(compactSession2)
    await compactSession2.prompt('COMPACT_AFTER 压缩后继续')
    afterCompact.flushTurn()
    compactSession2.dispose()
    afterCompact.closeQuietly()

    // 4) 工具调用配对 + 未完成工具调用（不应在恢复时自动重放）
    const seedTools = pi.SessionManager.inMemory(mock.project)
    seedTools.appendMessage(userMessage('执行工具 TOOL_SESSION_MARKER'))
    seedTools.appendMessage({
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'call_done_1', name: 'write', arguments: { path: 'done.txt' } },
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
    seedTools.appendMessage({
      role: 'toolResult',
      toolCallId: 'call_done_1',
      toolName: 'write',
      content: [{ type: 'text', text: 'TOOL_DONE_RESULT' }],
      isError: false,
      timestamp: Date.now(),
    } as never)
    seedTools.appendMessage({
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'call_pending_1', name: 'write', arguments: { path: 'side-effect.txt' } },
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
    new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    }).writeNewTranscript(
      'pi-tools',
      seedTools.getHeader() as never,
      seedTools.getEntries() as never,
    )

    // 5) 多 Agent 并发
    const agentRuns = await Promise.all(
      ['pi-agent-1', 'pi-agent-2'].map(async (sessionId, index) => {
        const run = openPiTranscriptRun({ pi, sessionId, cwd: mock.project, config: configA })
        const session = await mock.openSession(run.manager)
        run.attachSession(session)
        await session.prompt(`AGENT_CONCURRENT_${index + 1}`)
        run.flushTurn()
        session.dispose()
        run.closeQuietly()
        return sessionId
      }),
    )
    expect(agentRuns.sort()).toEqual(['pi-agent-1', 'pi-agent-2'])

    // 记录安装 A 所有会话的公开 API 快照
    const snapshotsA = new Map<string, SessionSnapshot>()
    for (const id of ['pi-main', 'pi-fork', 'pi-compact', 'pi-agent-1', 'pi-agent-2']) {
      snapshotsA.set(id, snapshotSession(pi, configA, id, mock.project))
    }
    const toolStoreA = new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    })
    const toolsLoadedA = toolStoreA.readTranscript('pi-tools')!

    // 导出 → 全新安装 B 恢复
    const archiveDir = mkdtempSync(join(tmpdir(), 'nioma-r24-pi-archive-'))
    cleanups.push(() => rmSync(archiveDir, { recursive: true, force: true }))
    const archive = join(archiveDir, 'pi-recovery.niomabak')
    exportExperimentRecoveryArchive({
      rootDir: installA.root,
      provider: installA.provider,
      outputFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }
    rmSync(installA.home, { recursive: true, force: true })

    const rootKeyB = Buffer.alloc(32, 9)
    const installB = makeRoot('nioma-r24-pi-b-', rootKeyB)
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: installB.root,
      provider: installB.provider,
      now,
    })
    const configB: PiSessionEncryptionConfig = {
      mode: 'encrypted',
      rootDir: installB.root,
      provider: installB.provider,
    }

    // 对比恢复后的公开 API 语义
    for (const [id, before] of snapshotsA) {
      const after = snapshotSession(pi, configB, id, mock.project)
      expect(after.header).toEqual(before.header)
      expect(after.entries).toEqual(before.entries)
      expect(after.branchIds).toEqual(before.branchIds)
      expect(after.tree).toEqual(before.tree)
      expect(after.leafId).toBe(before.leafId)
      expect(after.contextMessages).toEqual(before.contextMessages)
      expect(after.chain).toBe(before.chain)
      expect(after.committedEntries).toBe(before.committedEntries)
    }
    // fork 分支内容：与父会话当前分支路径一致，且 header 在恢复前后保持一致
    const forkSnap = snapshotsA.get('pi-fork')!
    const forkText = JSON.stringify(forkSnap.contextMessages)
    expect(forkText).toContain('MAIN_TURN_1')
    expect(forkText).toContain('MAIN_TURN_3')
    expect(forkText).not.toContain('MAIN_TURN_2')
    // 主会话保留两条历史分支；当前上下文只包含新分支，不包含被 rewind 掉的第二轮
    const mainSnap = snapshotsA.get('pi-main')!
    const treeText = JSON.stringify(mainSnap.tree)
    expect(treeText).toContain('MAIN_TURN_2')
    expect(treeText).toContain('MAIN_TURN_3')
    const mainContextText = JSON.stringify(mainSnap.contextMessages)
    expect(mainContextText).toContain('MAIN_TURN_1')
    expect(mainContextText).toContain('MAIN_TURN_3')
    expect(mainContextText).not.toContain('MAIN_TURN_2')
    // 压缩摘要与新对话
    const compactSnap = snapshotsA.get('pi-compact')!
    const compactMsgs = compactSnap.contextMessages as Array<{ role?: string; content?: unknown }>
    expect(compactMsgs[0]?.role).toBe('compactionSummary')
    expect(JSON.stringify(compactMsgs[0])).toContain('R24_SUMMARY')
    expect(JSON.stringify(compactSnap.contextMessages)).toContain('COMPACT_AFTER')
    // 模型切换记录保留
    expect(JSON.stringify(mainSnap.entries.map((e) => e.type))).toContain('model_change')

    // 工具调用与结果配对 + 未完成工具恢复不重放
    const toolStoreB = new EncryptedPiTranscriptStore({
      rootDir: installB.root,
      provider: installB.provider,
      now,
    })
    const toolsLoadedB = toolStoreB.readTranscript('pi-tools')!
    expect(
      toolsLoadedB.entries.map((e) => ({ id: e.id, parentId: e.parentId, type: e.type })),
    ).toEqual(toolsLoadedA.entries.map((e) => ({ id: e.id, parentId: e.parentId, type: e.type })))
    const toolTextB = JSON.stringify(toolsLoadedB.entries)
    expect(toolTextB).toContain('call_done_1')
    expect(toolTextB).toContain('TOOL_DONE_RESULT')
    expect(toolTextB).toContain('call_pending_1')
    const runTools = openPiTranscriptRun({
      pi,
      sessionId: 'pi-tools',
      cwd: mock.project,
      config: configB,
    })
    const recovery = runTools.recoverUnfinishedTools()
    expect(recovery.syntheticResults).toBe(1)
    expect(recovery.calls).toEqual([{ id: 'call_pending_1', name: 'write' }])
    const entriesAfterRecovery = runTools.manager.getEntries()
    expect(entriesAfterRecovery.length).toBe(toolsLoadedB.entries.length + 1)
    const synthetic = entriesAfterRecovery[entriesAfterRecovery.length - 1] as {
      message?: { role?: string; toolCallId?: string; isError?: boolean; content?: unknown }
    }
    expect(synthetic.message?.role).toBe('toolResult')
    expect(synthetic.message?.toolCallId).toBe('call_pending_1')
    expect(synthetic.message?.isError).toBe(true)
    // 幂等，且不会执行写文件副作用
    expect(runTools.recoverUnfinishedTools().syntheticResults).toBe(0)
    expect(existsSync(join(mock.project, 'side-effect.txt'))).toBe(false)
    runTools.closeQuietly()

    // 恢复后继续真实对话：模型请求上下文携带恢复后的分支历史
    const runAfter = openPiTranscriptRun({
      pi,
      sessionId: 'pi-main',
      cwd: mock.project,
      config: configB,
    })
    const sessionAfter = await mock.openSession(runAfter.manager)
    runAfter.attachSession(sessionAfter)
    await sessionAfter.prompt('MAIN_AFTER_RESTORE 恢复后继续')
    runAfter.flushTurn()
    const lastRequest = JSON.stringify(mock.requests[mock.requests.length - 1]?.messages ?? [])
    expect(lastRequest).toContain('MAIN_TURN_1')
    expect(lastRequest).toContain('MAIN_TURN_3')
    expect(lastRequest).not.toContain('MAIN_TURN_2')
    expect(lastRequest).toContain('MAIN_AFTER_RESTORE')
    sessionAfter.dispose()
    runAfter.closeQuietly()

    // 明文残留扫描
    const filesB = listFiles(installB.root)
    expect(filesB.filter((file) => file.endsWith('.jsonl'))).toEqual([])
    for (const file of filesB) {
      const content = readFileSync(file)
      for (const marker of [
        'MAIN_TURN_1',
        'MAIN_TURN_3',
        'R24_SUMMARY',
        'TOOL_DONE_RESULT',
        'AGENT_CONCURRENT_1',
      ]) {
        expect(content.includes(Buffer.from(marker))).toBe(false)
      }
    }
  }, 120_000)
})
