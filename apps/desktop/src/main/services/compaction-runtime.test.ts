/**
 * 第九轮：真实 Pi SDK + 本地 Mock Provider 的压缩恢复与跨 AgentSession 熔断生命周期测试。
 *
 * 不修改 node_modules，不依赖 SDK 私有字段：只使用公开 API（createAgentSession、
 * SessionManager、AgentSession.compact/prompt/subscribe）与 Product 的
 * CompactionGovernor / compaction-guard。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { buildChannelRunModel, buildProviderRegistration } from './channel-model'
import { createGrantedWriteTool, ChangeCollector } from './granted-write-tools'
import { buildSystemPreamble } from './prompt-context'
import { CompactionGovernor } from './compaction-governor'

const EVAL_MODEL_ID = 'deepseek-v4.1-flash'
const EVAL_PROVIDER_ID = 'nioma-eval'
const OVERFLOW_ERROR =
  "Input length (265330) exceeds model's maximum context length (262144)."

interface MockRequest {
  index: number
  bodyText: string
  body: Record<string, unknown> | null
}

type MockResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> }
  | { type: 'error'; status?: number; message?: string }

interface MockServerHandle {
  url: string
  requests: MockRequest[]
  stop(): void
}

function sseBody(step: Exclude<MockResponse, { type: 'error' }>, index: number): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r9-${index}`,
      object: 'chat.completion.chunk',
      model: EVAL_MODEL_ID,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) +
    '\n\n'
  if (step.type === 'text') {
    return chunk({ role: 'assistant', content: step.text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
  }
  const toolCalls = step.calls.map((call, callIndex) => ({
    index: callIndex,
    id: call.id ?? `call_r9_${index}_${callIndex}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  return chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
}

async function startMockServer(
  responder: (request: MockRequest) => MockResponse | Promise<MockResponse>,
): Promise<MockServerHandle> {
  const requests: MockRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> | null = null
      try {
        const parsed: unknown = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>
        }
      } catch {
        body = null
      }
      const record: MockRequest = {
        index: requests.length,
        bodyText: body ? JSON.stringify(body) : raw,
        body,
      }
      requests.push(record)
      let step: MockResponse
      try {
        step = await responder(record)
      } catch (error) {
        step = { type: 'error', status: 500, message: error instanceof Error ? error.message : String(error) }
      }
      if (step.type === 'error') {
        res.writeHead(step.status ?? 500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: step.message ?? 'mock error' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sseBody(step, record.index))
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
        // ignore
      }
    },
  }
}

function isSummaryRequest(request: MockRequest): boolean {
  return (
    request.bodyText.includes('context summarization assistant') ||
    request.bodyText.includes('<conversation>')
  )
}

function userMessage(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }
}

function assistantMessage(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: EVAL_PROVIDER_ID,
    model: EVAL_MODEL_ID,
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

interface HarnessOptions {
  responder: (request: MockRequest) => MockResponse | Promise<MockResponse>
  historyTurns?: number
  contextWindow?: number
  keepRecentTokens?: number
  projectFiles?: Record<string, string>
  governor?: CompactionGovernor
  sessionKey?: string
  mode?: 'auto' | 'manual'
  guard?: boolean
}

interface Harness {
  home: string
  projectDir: string
  sessionDir: string
  sessionFile: string
  mock: MockServerHandle
  model: ReturnType<typeof buildChannelRunModel>
  switchedModel: ReturnType<typeof buildChannelRunModel>
  modelRuntime: Awaited<ReturnType<typeof pi.ModelRuntime.create>>
  settingsManager: ReturnType<typeof pi.SettingsManager.inMemory>
  sessionManager: pi.SessionManager
  writeExecutions: () => number
  defaultGovernor?: CompactionGovernor
  openSession(options?: {
    governor?: CompactionGovernor
    sessionKey?: string
    mode?: 'auto' | 'manual'
    guard?: boolean
    useSwitchedModel?: boolean
    existingSessionManager?: pi.SessionManager
  }): Promise<{ session: pi.AgentSession; events: Array<Record<string, unknown>> }>
  cleanup(): void
}

const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.cleanup()
})

async function createHarness(options: HarnessOptions): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r9-'))
  const projectDir = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  for (const [relative, content] of Object.entries(options.projectFiles ?? {})) {
    const full = join(projectDir, relative)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  process.env.PI_CODING_AGENT_DIR = agentDir
  const mock = await startMockServer(options.responder)
  const known = {
    id: EVAL_MODEL_ID,
    name: EVAL_MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: options.contextWindow ?? 200_000,
    maxTokens: 8192,
  }
  const model = buildChannelRunModel({
    channel: {
      provider: 'openai-compatible',
      baseUrl: `${mock.url}/v1`,
      modelId: EVAL_MODEL_ID,
    },
    providerId: EVAL_PROVIDER_ID,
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
    EVAL_PROVIDER_ID,
    buildProviderRegistration(model, 'eval-local-key', { known }) as unknown as Parameters<
      typeof modelRuntime.registerProvider
    >[1],
  )
  const switchedModel = buildChannelRunModel({
    channel: {
      provider: 'openai-compatible',
      baseUrl: `${mock.url}/v1`,
      modelId: `${EVAL_MODEL_ID}-switched`,
    },
    providerId: `${EVAL_PROVIDER_ID}-switched`,
    hasImages: false,
    known: { ...known, name: `${EVAL_MODEL_ID}-switched` },
  })
  modelRuntime.registerProvider(
    `${EVAL_PROVIDER_ID}-switched`,
    buildProviderRegistration(switchedModel, 'eval-local-key', {
      known: { ...known, name: `${EVAL_MODEL_ID}-switched` },
    }) as unknown as Parameters<typeof modelRuntime.registerProvider>[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: {
      enabled: true,
      reserveTokens: 512,
      keepRecentTokens: options.keepRecentTokens ?? 60,
    },
    retry: { enabled: false, maxRetries: 0 },
  })
  const sessionManager = pi.SessionManager.create(projectDir, sessionDir)
  const sessionFile = sessionManager.getSessionFile() ?? join(sessionDir, 'session.jsonl')

  // 合成历史：足够产生可压缩的切点，但 token 规模远低于 contextWindow，
  // 确保自动压缩由 Provider Overflow 触发而不是 threshold。
  const turns = options.historyTurns ?? 12
  for (let i = 0; i < turns; i += 1) {
    sessionManager.appendMessage(userMessage(`合成历史问题 ${i}（标记 HIST_${i}）。`))
    sessionManager.appendMessage(assistantMessage(`合成历史回答 ${i}（标记 HIST_${i}）。`))
  }

  const grants = [{ root: projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }]
  const collector = new ChangeCollector(null, {})
  const baseWrite = createGrantedWriteTool(grants, collector, pi)
  let writeCount = 0
  const countingWrite = {
    ...baseWrite,
    execute: async (...args: Parameters<typeof baseWrite.execute>) => {
      writeCount += 1
      return baseWrite.execute(...args)
    },
  }

  const harness: Harness = {
    home,
    projectDir,
    sessionDir,
    sessionFile,
    mock,
    model,
    switchedModel,
    modelRuntime,
    settingsManager,
    sessionManager,
    writeExecutions: () => writeCount,
    async openSession(openOptions = {}) {
      const manager = openOptions.existingSessionManager ?? pi.SessionManager.open(sessionFile, sessionDir, projectDir)
      const resourceLoader = new pi.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        appendSystemPrompt: [buildSystemPreamble(undefined, 'agent', false)],
        noContextFiles: true,
        noSkills: true,
      })
      await resourceLoader.reload()
      const created = await pi.createAgentSession({
        model: openOptions.useSwitchedModel ? switchedModel : model,
        modelRuntime,
        sessionManager: manager,
        settingsManager,
        resourceLoader,
        cwd: projectDir,
        tools: ['write'],
        customTools: [countingWrite],
      })
      const events: Array<Record<string, unknown>> = []
      created.session.subscribe((event) => {
        const record = event as unknown as Record<string, unknown>
        if (record.type === 'compaction_start' || record.type === 'compaction_end') events.push(record)
      })
      const governor =
        openOptions.governor ?? options.governor ?? (harness.defaultGovernor ??= new CompactionGovernor())
      if (openOptions.guard !== false && options.guard !== false) {
        created.session.agent.streamFunction = governor.wrap(
          openOptions.sessionKey ?? options.sessionKey ?? 'logical-session-1',
          created.session.agent.streamFunction,
          openOptions.mode ?? options.mode ?? 'auto',
        )
      }
      return { session: created.session, events }
    },
    cleanup() {
      mock.stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
  harnesses.push(harness)
  return harness
}

function compactionEntriesOf(manager: pi.SessionManager): pi.CompactionEntry[] {
  return manager
    .getEntries()
    .filter((entry): entry is pi.CompactionEntry => entry.type === 'compaction')
}

function projectionText(manager: pi.SessionManager): string {
  return JSON.stringify(manager.buildSessionProjection().messages)
}

const VALID_SUMMARY = '## 目标\n- 继续完成用户任务（标记 SUMMARY_KEEP）\n## 进度\n- 已完成历史步骤，保留最新用户纠正：不要修改配置'

describe('真实 SDK overflow 恢复（C2j–C2q）', () => {
  it('C2j: Provider 返回 context overflow，压缩成功，任务正确继续', async () => {
    let normalCalls = 0
    let summaryCalls = 0
    let mainSummaryCalls = 0
    const harness = await createHarness({
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          if (!request.bodyText.includes('Create a concise checkpoint of the user')) mainSummaryCalls += 1
          return { type: 'text', text: VALID_SUMMARY }
        }
        normalCalls += 1
        if (normalCalls === 1) return { type: 'error', status: 400, message: OVERFLOW_ERROR }
        return { type: 'text', text: '恢复后继续完成任务：已完成。' }
      },
    })
    const { session, events } = await harness.openSession()
    await session.prompt('请继续完成任务（最新用户指令：保留配置不变）。')
    const entries = compactionEntriesOf(session.sessionManager)
    expect(mainSummaryCalls).toBe(1)
    expect(summaryCalls).toBeGreaterThanOrEqual(1)
    expect(normalCalls).toBe(2)
    expect(entries.length).toBe(1)
    expect(entries[0]!.summary).toContain('SUMMARY_KEEP')
    expect(events.some((event) => event.type === 'compaction_start' && event.reason === 'overflow')).toBe(true)
    const end = events.find((event) => event.type === 'compaction_end')
    expect(end?.errorMessage).toBeUndefined()
    // 原始历史仍可从 JSONL 读取（append-only）
    const raw = readFileSync(harness.sessionFile, 'utf8')
    expect(raw).toContain('HIST_0')
    // 最新用户纠正进入压缩后的请求上下文
    const postRequests = harness.mock.requests.slice(-1)
    expect(postRequests[0]?.bodyText).not.toContain('HIST_0')
    expect(postRequests[0]?.bodyText).toContain('SUMMARY_KEEP')
  })

  it('C2k: Provider 返回 context overflow，摘要为空，拒绝压缩并保护原历史', async () => {
    const harness = await createHarness({
      responder: (request) => {
        if (isSummaryRequest(request)) return { type: 'text', text: '' }
        return { type: 'error', status: 400, message: OVERFLOW_ERROR }
      },
    })
    const { session, events } = await harness.openSession()
    try {
      await session.prompt('继续任务（OVERFLOW_EMPTY_CASE）。')
    } catch {
      // 失败以消息/事件形式记录；不要求抛错
    }
    expect(compactionEntriesOf(session.sessionManager).length).toBe(0)
    const projection = projectionText(session.sessionManager)
    expect(projection).toContain('HIST_0')
    expect(projection).toContain('OVERFLOW_EMPTY_CASE')
    const end = events.find((event) => event.type === 'compaction_end')
    expect(end?.errorMessage).toContain('Compaction summary rejected')
    // JSONL 依然完整可解析
    const raw = readFileSync(harness.sessionFile, 'utf8')
    expect(raw).toContain('HIST_0')
  })

  it('C2l: 连续 overflow 和无效摘要不会无限重试或无限消耗 Token', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let summaryCalls = 0
    let normalCalls = 0
    const harness = await createHarness({
      governor,
      sessionKey: 'c2l',
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          return { type: 'text', text: '## 目标\n## 进度' }
        }
        normalCalls += 1
        return { type: 'error', status: 400, message: OVERFLOW_ERROR }
      },
    })
    const first = await harness.openSession()
    try {
      await first.session.prompt('第一轮 overflow 任务。')
    } catch {
      // ignore
    }
    first.session.dispose()
    const second = await harness.openSession()
    try {
      await second.session.prompt('第二轮 overflow 任务。')
    } catch {
      // ignore
    }
    second.session.dispose()
    const third = await harness.openSession()
    try {
      await third.session.prompt('第三轮 overflow 任务。')
    } catch {
      // ignore
    }
    expect(compactionEntriesOf(third.session.sessionManager).length).toBe(0)
    // 只有前两次真正发出摘要请求；第三次已熔断短路
    expect(summaryCalls).toBe(2)
    expect(normalCalls).toBeLessThanOrEqual(4)
    expect(governor.snapshot('c2l')?.circuitOpen).toBe(true)
    // 原历史仍可读，未被无效压缩破坏
    expect(projectionText(third.session.sessionManager)).toContain('HIST_0')
  })

  it('C2m: 压缩前已完成文件写入，恢复后不得重复执行相同副作用', async () => {
    let normalCalls = 0
    const harness = await createHarness({
      projectFiles: { 'out/result.txt': 'BASE\n' },
      responder: (request) => {
        if (isSummaryRequest(request)) return { type: 'text', text: VALID_SUMMARY }
        normalCalls += 1
        if (normalCalls === 1) {
          return {
            type: 'tool_calls',
            calls: [
              {
                name: 'write',
                arguments: { path: 'out/result.txt', content: 'WRITTEN_ONCE\n' },
              },
            ],
          }
        }
        if (normalCalls === 2) return { type: 'error', status: 400, message: OVERFLOW_ERROR }
        return { type: 'text', text: '已写入文件并完成。' }
      },
    })
    const { session } = await harness.openSession()
    await session.prompt('把 out/result.txt 改成 WRITTEN_ONCE 并确认。')
    expect(harness.writeExecutions()).toBe(1)
    expect(readFileSync(join(harness.projectDir, 'out/result.txt'), 'utf8')).toBe('WRITTEN_ONCE\n')
    const finalProjection = projectionText(session.sessionManager)
    const toolMessages = session.messages.filter((message) => message.role === 'toolResult')
    expect(toolMessages.length).toBe(1)
    // 恢复后模型请求包含已执行工具结果，不再重复写入
    const lastRequest = harness.mock.requests[harness.mock.requests.length - 1]
    expect(lastRequest?.bodyText).toContain('WRITTEN_ONCE')
  })

  it('C2n: 压缩失败后用户手动重试，成功恢复原任务', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let summaryCalls = 0
    let summaryText = ''
    const harness = await createHarness({
      governor,
      sessionKey: 'c2n',
      historyTurns: 10,
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          return { type: 'text', text: summaryText }
        }
        return { type: 'text', text: '手动恢复后继续任务。' }
      },
    })
    const first = await harness.openSession()
    summaryText = '## 目标\n- None'
    try {
      await first.session.compact()
    } catch {
      // 摘要无效导致失败
    }
    expect(compactionEntriesOf(first.session.sessionManager).length).toBe(0)
    expect(governor.snapshot('c2n')?.consecutiveInvalid).toBe(1)
    first.session.dispose()

    // 第二次自动压缩再次失败 → 计数达到上限并熔断
    const second = await harness.openSession()
    try {
      await second.session.compact()
    } catch {
      // ignore
    }
    expect(governor.snapshot('c2n')?.circuitOpen).toBe(true)
    second.session.dispose()

    // 用户手动重试（新 AgentSession + manual wrap）：清零熔断并成功
    summaryText = VALID_SUMMARY
    const manual = await harness.openSession({ mode: 'manual' })
    const result = await manual.session.compact()
    expect(result.summary).toContain('SUMMARY_KEEP')
    expect(compactionEntriesOf(manual.session.sessionManager).length).toBe(1)
    expect(governor.snapshot('c2n')?.circuitOpen).toBe(false)
    expect(summaryCalls).toBe(3)
    // 压缩后继续对话：请求带摘要且原任务历史仍在 JSONL
    await manual.session.prompt('继续原任务。')
    const reopened = projectionText(manual.session.sessionManager)
    expect(reopened).toContain('SUMMARY_KEEP')
    expect(readFileSync(harness.sessionFile, 'utf8')).toContain('HIST_0')
  })

  it('C2o: 压缩失败后关闭并重新打开会话，原任务与历史仍可恢复', async () => {
    const harness = await createHarness({
      responder: (request) => {
        if (isSummaryRequest(request)) return { type: 'text', text: '\u200b' }
        return { type: 'text', text: '重新打开后的正常回复。' }
      },
    })
    const first = await harness.openSession()
    try {
      await first.session.compact()
    } catch {
      // ignore
    }
    expect(compactionEntriesOf(first.session.sessionManager).length).toBe(0)
    first.session.dispose()

    let normalCalls = 0
    const reopened = await harness.openSession()
    // 重新打开后，投递一个普通消息，确认未损坏的原始历史进入请求上下文
    const before = harness.mock.requests.length
    const firstPrompt = reopened.session.prompt('重新打开会话继续任务（REOPEN_MARK）。')
    // 等待请求发出
    void firstPrompt
    await firstPrompt
    const newRequests = harness.mock.requests.slice(before).filter((request) => !isSummaryRequest(request))
    normalCalls = newRequests.length
    expect(normalCalls).toBeGreaterThanOrEqual(1)
    expect(projectionText(reopened.session.sessionManager)).toContain('HIST_0')
    expect(newRequests[0]?.bodyText).toContain('HIST_0')
    expect(newRequests[0]?.bodyText).toContain('REOPEN_MARK')
  })

  it('C2p: 只有模板标题、不可见字符或占位符的摘要被拒绝（真实 SDK 链路）', async () => {
    const variants = ['## 目标\n## 进度\n## 下一步', '\u200b', '**Goal**\n**Progress**', '## Goal\n- None']
    for (const summaryText of variants) {
      const harness = await createHarness({
        responder: (request) => {
          if (isSummaryRequest(request)) return { type: 'text', text: summaryText }
          return { type: 'text', text: 'ok' }
        },
      })
      const { session, events } = await harness.openSession()
      let failed = false
      try {
        await session.compact()
      } catch {
        failed = true
      }
      expect(failed).toBe(true)
      expect(compactionEntriesOf(session.sessionManager).length).toBe(0)
      expect(projectionText(session.sessionManager)).toContain('HIST_0')
      const end = events.find((event) => event.type === 'compaction_end')
      expect(end?.errorMessage).toContain('Compaction summary rejected')
    }
  })

  it('C2q: 已有有效摘要的会话再次压缩失败，保留最近有效摘要及后续新增历史', async () => {
    let summaryCalls = 0
    let summaryText = VALID_SUMMARY
    const harness = await createHarness({
      historyTurns: 12,
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          return { type: 'text', text: summaryText }
        }
        return { type: 'text', text: '普通回复。' }
      },
    })
    const first = await harness.openSession()
    summaryText = VALID_SUMMARY
    const firstResult = await first.session.compact()
    expect(firstResult.summary).toContain('SUMMARY_KEEP')
    expect(compactionEntriesOf(first.session.sessionManager).length).toBe(1)
    // 后续新增历史（包含用户纠正）
    await first.session.prompt('最新纠正：不要修改 src/a.ts（LATER_CORRECTION）。')
    first.session.dispose()

    const second = await harness.openSession()
    summaryText = '## Goal\n- None'
    try {
      await second.session.compact()
    } catch {
      // 第二次压缩失败
    }
    const entries = compactionEntriesOf(second.session.sessionManager)
    expect(entries.length).toBe(1)
    expect(entries[0]!.summary).toContain('SUMMARY_KEEP')
    const projection = projectionText(second.session.sessionManager)
    expect(projection).toContain('SUMMARY_KEEP')
    expect(projection).toContain('LATER_CORRECTION')
    expect(summaryCalls).toBe(2)
  })
})

describe('跨 AgentSession 压缩熔断真实产品生命周期', () => {
  it('同一逻辑会话连续创建多个 AgentSession：两次无效后第三次自动压缩短路（验证实际 Provider 摘要请求次数）', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let summaryCalls = 0
    const harness = await createHarness({
      governor,
      sessionKey: 'lifecycle-session',
      historyTurns: 12,
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          return { type: 'text', text: '' }
        }
        return { type: 'text', text: '普通回复。' }
      },
    })
    for (let round = 0; round < 2; round += 1) {
      const { session } = await harness.openSession()
      try {
        await session.compact()
      } catch {
        // 预期失败
      }
      // 真实产品行为：每轮 runAgent 结束都会 dispose AgentSession
      session.dispose()
    }
    expect(summaryCalls).toBe(2)
    expect(governor.snapshot('lifecycle-session')?.circuitOpen).toBe(true)

    // 第三次自动压缩：新的 AgentSession 复用同一逻辑会话，但摘要请求被短路
    const third = await harness.openSession()
    try {
      await third.session.compact()
    } catch {
      // 预期失败
    }
    expect(summaryCalls).toBe(2)
    expect(governor.snapshot('lifecycle-session')?.skippedCalls).toBe(1)
    third.session.dispose()
  })

  it('会话 A 失败不影响会话 B；会话销毁与重新进入行为明确', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let aSummaries = 0
    let bSummaries = 0
    const harness = await createHarness({
      governor,
      sessionKey: 'session-a',
      historyTurns: 12,
      responder: (request) => {
        if (isSummaryRequest(request)) {
          if (request.bodyText.includes('SESSION_B_TASK')) {
            bSummaries += 1
            return { type: 'text', text: VALID_SUMMARY }
          }
          aSummaries += 1
          return { type: 'text', text: '## 目标\n- 无' }
        }
        return { type: 'text', text: '普通回复。' }
      },
    })
    const a1 = await harness.openSession({ sessionKey: 'session-a' })
    for (let i = 0; i < 2; i += 1) {
      try {
        await a1.session.compact()
      } catch (error) {
        console.log('COMPACT_ERR', i, error instanceof Error ? error.message : String(error))
      }
    }
    a1.session.dispose()
    expect(governor.snapshot('session-a')?.circuitOpen).toBe(true)
    // 会话 B 使用不同逻辑会话 key，仍可正常压缩
    const otherSessionHome = await createHarness({
      responder: (request) => {
        if (isSummaryRequest(request)) {
          bSummaries += 1
          return { type: 'text', text: VALID_SUMMARY }
        }
        return { type: 'text', text: '普通回复。' }
      },
      governor,
      sessionKey: 'session-b',
      historyTurns: 12,
    })
    const b = await otherSessionHome.openSession({ sessionKey: 'session-b' })
    const result = await b.session.compact()
    expect(result.summary).toContain('SUMMARY_KEEP')
    expect(bSummaries).toBe(1)
    expect(governor.snapshot('session-b')?.circuitOpen).toBe(false)
    expect(aSummaries).toBeGreaterThanOrEqual(1)
  })

  it('模型切换后熔断自动恢复；重启（新 governor）不保留熔断', async () => {
    const governor = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    let summaryCalls = 0
    let valid = false
    const harness = await createHarness({
      governor,
      sessionKey: 'switch-session',
      historyTurns: 12,
      responder: (request) => {
        if (isSummaryRequest(request)) {
          summaryCalls += 1
          return { type: 'text', text: valid ? VALID_SUMMARY : '' }
        }
        return { type: 'text', text: '普通回复。' }
      },
    })
    const first = await harness.openSession()
    for (let i = 0; i < 2; i += 1) {
      try {
        await first.session.compact()
      } catch {
        // 预期失败
      }
    }
    first.session.dispose()
    expect(governor.snapshot('switch-session')?.circuitOpen).toBe(true)
    const callsBefore = summaryCalls

    // 真实模型/渠道切换：同一逻辑会话用新模型创建 AgentSession，auto 模式即可恢复
    valid = true
    const switched = await harness.openSession({ useSwitchedModel: true })
    const result = await switched.session.compact()
    expect(result.summary).toContain('SUMMARY_KEEP')
    expect(summaryCalls).toBeGreaterThan(callsBefore)
    expect(governor.snapshot('switch-session')?.circuitOpen).toBe(false)
    switched.session.dispose()

    // 进程重启：新的 governor 实例没有任何历史状态
    const restarted = new CompactionGovernor({ maxConsecutiveInvalid: 2 })
    expect(restarted.snapshot('switch-session')).toBeNull()
  })
})
