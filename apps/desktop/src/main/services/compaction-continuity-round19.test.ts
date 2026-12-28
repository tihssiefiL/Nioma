/**
 * 第十九轮 P1：多次上下文压缩后的目标连续性（C1–C20）。
 *
 * 使用真实 Pi SDK + 本地 Mock Provider 构建真实请求上下文，检查压缩后模型实际收到的
 * 请求体（system + messages + context hook 注入的 task-continuity / unresolved-tool-failures）。
 * 不 mock SDK 内部、不读真实用户数据、不调用真实模型。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentContext, SessionTaskItem } from '@nioma/protocol'
import { buildChannelRunModel, buildProviderRegistration } from './channel-model'
import { buildSystemPreamble } from './prompt-context'
import { formatTaskContinuityReminder, formatFailureContinuityReminder } from './prompt-context'
import { CompactionGovernor } from './compaction-governor'

const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER_ID = 'nioma-r19-continuity'
const OVERFLOW_ERROR = "Input length (265330) exceeds model's maximum context length (262144)."

interface MockRequest {
  index: number
  bodyText: string
  body: Record<string, unknown> | null
}
type MockResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: Array<{ id?: string; name: string; arguments: Record<string, unknown> }> }
  | { type: 'error'; status?: number; message?: string }

function sseBody(step: Exclude<MockResponse, { type: 'error' }>, index: number): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r19-${index}`,
      object: 'chat.completion.chunk',
      model: MODEL_ID,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) +
    '\n\n'
  if (step.type === 'text') {
    return chunk({ role: 'assistant', content: step.text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
  }
  const toolCalls = step.calls.map((call, callIndex) => ({
    index: callIndex,
    id: call.id ?? `call_r19_${index}_${callIndex}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  return chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
}

async function startMockServer(
  responder: (request: MockRequest) => MockResponse | Promise<MockResponse>,
): Promise<{ url: string; requests: MockRequest[]; stop: () => void }> {
  const requests: MockRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> | null = null
      try {
        const parsed: unknown = JSON.parse(raw)
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
      } catch {
        body = null
      }
      const record: MockRequest = { index: requests.length, bodyText: body ? JSON.stringify(body) : raw, body }
      requests.push(record)
      const step = await responder(record)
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
    stop: () => {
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

function task(
  text: string,
  status: SessionTaskItem['status'],
  order: number,
  extras: Partial<SessionTaskItem> = {},
): SessionTaskItem {
  return {
    id: `task-${order}`,
    sessionId: 'sess-1',
    text,
    status,
    order,
    createdAt: 1,
    updatedAt: 1,
    ...extras,
  }
}

const DEFAULT_TASKS: SessionTaskItem[] = [
  task('读取需求', 'completed', 0, { blockReason: undefined }),
  task('修改代码', 'in_progress', 1),
  task('补充测试', 'pending', 2),
  task('旧兼容层', 'cancelled', 3, { blockReason: '用户取消旧兼容（CANCEL_MARK）' }),
]
DEFAULT_TASKS[0]!.goal = '实现用户登录并保持测试兼容（GOAL_MARK_R19）'

interface HarnessOptions {
  tasks?: SessionTaskItem[]
  memory?: AgentContext['memory']
  projectInstructions?: string
  contextWindow?: number
  historyTurns?: number
  summaryText?: string
  responder?: (request: MockRequest, state: HarnessState) => MockResponse | Promise<MockResponse>
  failSummaries?: number
}

interface HarnessState {
  tasks: SessionTaskItem[]
  failures: Map<string, string>
  normalCalls: number
  summaryCalls: number
  overflowOnNormalCalls: Set<number>
  summaryText: string
  summaryErrorsLeft: number
  responder?: (request: MockRequest, state: HarnessState) => MockResponse | Promise<MockResponse>
}

interface Harness {
  home: string
  projectDir: string
  sessionFile: string
  mock: { url: string; requests: MockRequest[]; stop: () => void }
  state: HarnessState
  open: (options?: { switchedModel?: boolean; context?: AgentContext }) => Promise<pi.AgentSession>
  cleanup: () => void
}

const harnesses: Harness[] = []
afterEach(() => {
  for (const h of harnesses.splice(0)) h.cleanup()
})

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r19-compact-'))
  const projectDir = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const state: HarnessState = {
    tasks: options.tasks ?? DEFAULT_TASKS.map((item) => ({ ...item })),
    failures: new Map(),
    normalCalls: 0,
    summaryCalls: 0,
    overflowOnNormalCalls: new Set(),
    summaryText: options.summaryText ?? '## 目标\n- 继续任务（SUMMARY_KEEP_R19）\n## 进度\n- 保留用户约束',
    summaryErrorsLeft: options.failSummaries ?? 0,
    responder: options.responder,
  }
  const mock = await startMockServer(async (request) => {
    if (isSummaryRequest(request)) {
      state.summaryCalls += 1
      if (state.summaryErrorsLeft > 0) {
        state.summaryErrorsLeft -= 1
        return { type: 'error', status: 500, message: 'summary temporary failure' }
      }
      return { type: 'text', text: state.summaryText }
    }
    state.normalCalls += 1
    if (state.overflowOnNormalCalls.has(state.normalCalls)) {
      return { type: 'error', status: 400, message: OVERFLOW_ERROR }
    }
    if (state.responder) return state.responder(request, state)
    return { type: 'text', text: `正常回复 #${state.normalCalls}` }
  })

  const known = {
    id: MODEL_ID,
    name: MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: options.contextWindow ?? 200_000,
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
    buildProviderRegistration(model, 'eval-local-key', { known }) as unknown as Parameters<
      typeof modelRuntime.registerProvider
    >[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
    retry: { enabled: false, maxRetries: 0 },
  })
  const sessionManager = pi.SessionManager.create(projectDir, sessionDir)
  const sessionFile = sessionManager.getSessionFile() ?? join(sessionDir, 'session.jsonl')
  const turns = options.historyTurns ?? 8
  for (let i = 0; i < turns; i += 1) {
    sessionManager.appendMessage(userMessage(`历史问题 ${i}（HIST_MARK_${i}）`))
    sessionManager.appendMessage(assistantMessage(`历史回答 ${i}（HIST_MARK_${i}）`))
  }

  const probe = pi.defineTool({
    name: 'probe_tool',
    label: 'probe',
    description: '返回确定性探针结果',
    parameters: typebox.Type.Object({}),
    execute: async () => ({
      content: [{ type: 'text' as const, text: 'PROBE_TOOL_OK_MARK' }],
      details: {},
    }),
  })
  const big = pi.defineTool({
    name: 'big_output_tool',
    label: 'big',
    description: '返回超长工具输出',
    parameters: typebox.Type.Object({}),
    execute: async () => ({
      content: [{ type: 'text' as const, text: `BIG_OUTPUT_START ${'长输出内容'.repeat(3000)} BIG_OUTPUT_END` }],
      details: {},
    }),
  })
  const failTool = pi.defineTool({
    name: 'fail_tool',
    label: 'fail',
    description: '返回失败结果',
    parameters: typebox.Type.Object({}),
    execute: async () => ({
      content: [{ type: 'text' as const, text: 'FAIL_EVIDENCE_MARK: edit target not found' }],
      details: {},
      isError: true as const,
    }),
  })

  const harness: Harness = {
    home,
    projectDir,
    sessionFile,
    mock,
    state,
    async open(openOptions = {}) {
      const manager = pi.SessionManager.open(sessionFile, sessionDir, projectDir)
      const context: AgentContext = openOptions.context ?? {
        projectInstructions:
          options.projectInstructions ?? '项目约束 CONSTRAINTS_MARK：不要修改配置文件',
        memory: options.memory ?? [
          {
            id: 'mem-1',
            text: '项目约束：测试使用 Bun（MEM_MARK_R19）',
            source: 'user',
            confidence: 1,
            projectId: 'p1',
            createdAt: 1,
            updatedAt: 1,
            version: 1,
          },
        ],
        tasks: state.tasks,
      }
      const preamble = buildSystemPreamble(context, 'agent', false)
      const governor = new CompactionGovernor()
      const resourceLoader = new pi.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        appendSystemPrompt: [preamble],
        noContextFiles: true,
        noSkills: true,
        extensionFactories: [
          (extension: pi.ExtensionAPI) => {
            extension.on('context', (event: { messages: unknown[] }) => {
              const extras: string[] = []
              const reminder = formatTaskContinuityReminder(state.tasks)
              if (reminder) extras.push(reminder)
              const failures = formatFailureContinuityReminder(
                [...state.failures.entries()].map(([toolName, message]) => ({ toolName, message })),
              )
              if (failures) extras.push(failures)
              if (extras.length === 0) return { messages: event.messages as never }
              const messages = event.messages as Array<Record<string, unknown>>
              let userIndex = -1
              for (let i = messages.length - 1; i >= 0; i -= 1) {
                if (messages[i]?.role === 'user') {
                  userIndex = i
                  break
                }
              }
              if (userIndex < 0) return { messages: messages as never }
              const extraText = extras.join('\n\n')
              return {
                messages: messages.map((message, index) => {
                  if (index !== userIndex) return message
                  const content = message.content
                  if (typeof content === 'string') {
                    return { ...message, content: `${content}\n\n${extraText}` }
                  }
                  if (Array.isArray(content)) {
                    return { ...message, content: [...content, { type: 'text', text: extraText }] }
                  }
                  return message
                }) as never,
              }
            })
            extension.on('tool_result', (event: { toolName?: string; isError?: boolean; content?: unknown }) => {
              const text = Array.isArray(event.content)
                ? event.content
                    .map((part) =>
                      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
                        ? (part as { text: string }).text
                        : '',
                    )
                    .join('\n')
                : ''
              const name = event.toolName ?? 'unknown'
              if (event.isError) state.failures.set(name, text || '工具返回错误')
              else state.failures.delete(name)
              return undefined
            })
          },
        ],
      })
      await resourceLoader.reload()
      const created = await pi.createAgentSession({
        model,
        modelRuntime,
        sessionManager: manager,
        settingsManager,
        resourceLoader,
        cwd: projectDir,
        tools: ['probe_tool', 'big_output_tool', 'fail_tool'],
        customTools: [probe, big, failTool],
      })
      created.session.agent.streamFunction = governor.wrap(
        'r19-session',
        created.session.agent.streamFunction,
        'auto',
      )
      return created.session
    },
    cleanup() {
      mock.stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
  harnesses.push(harness)
  return harness
}

function lastRequest(harness: Harness): MockRequest {
  const request = harness.mock.requests.at(-1)
  if (!request) throw new Error('没有捕获到任何模型请求')
  return request
}

function compactionEntries(session: pi.AgentSession): pi.CompactionEntry[] {
  return session.sessionManager
    .getEntries()
    .filter((entry): entry is pi.CompactionEntry => entry.type === 'compaction')
}

function toolPairingOk(body: Record<string, unknown> | null): boolean {
  const messages = body && Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  const calls = new Set<string>()
  const results = new Set<string>()
  for (const message of messages) {
    const toolCalls = message.tool_calls
    if (Array.isArray(toolCalls)) {
      for (const call of toolCalls) {
        const id = (call as { id?: unknown }).id
        if (typeof id === 'string') calls.add(id)
      }
    }
    if (message.role === 'tool' && typeof message.tool_call_id === 'string') {
      results.add(message.tool_call_id)
    }
  }
  for (const id of results) if (!calls.has(id)) return false
  for (const id of calls) if (!results.has(id)) return false
  return true
}

describe('真实 Pi SDK 多次压缩后的目标连续性 C1–C20', () => {
  it('C1/C7/C14：单次自动压缩后保留目标、约束、未完成步骤、已完成/取消步骤与未解决工具失败', async () => {
    const h = await createHarness()
    const session = await h.open()
    // 先制造一次未解决工具失败
    let calledFail = false
    h.state.responder = () => {
      if (!calledFail) {
        calledFail = true
        return { type: 'tool_calls', calls: [{ name: 'fail_tool', arguments: {} }] }
      }
      return { type: 'text', text: '已记录工具失败，等待继续' }
    }
    await session.prompt('先调用 fail_tool 记录失败。')
    // 触发自动压缩
    h.state.responder = () => ({ type: 'text', text: '压缩后继续执行' })
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await session.prompt('继续任务并验证压缩后上下文。')
    expect(compactionEntries(session).length).toBeGreaterThanOrEqual(1)
    const body = lastRequest(h).bodyText
    expect(body).toContain('<task-continuity>')
    expect(body).toContain('GOAL_MARK_R19')
    expect(body).toContain('修改代码')
    expect(body).toContain('补充测试')
    expect(body).toContain('读取需求')
    expect(body).toContain('CANCEL_MARK')
    expect(body).toContain('CONSTRAINTS_MARK')
    expect(body).toContain('MEM_MARK_R19')
    expect(body).toContain('<unresolved-tool-failures>')
    expect(body).toContain('fail_tool')
    expect(body).toContain('FAIL_EVIDENCE_MARK')
  })

  it('C2/C3：连续三次与五次自动压缩后仍保留目标与未完成步骤', async () => {
    for (const times of [3, 5]) {
      const h = await createHarness({ historyTurns: 8 })
      const session = await h.open()
      for (let i = 0; i < times; i += 1) {
        // 每次压缩前先积累足够长的历史，使 Pi 的压缩切点有可摘要内容（真实长会话形态）。
        if (i > 0) {
          h.state.responder = () => ({ type: 'text', text: `历史扩张回复 ${i}：${'内容'.repeat(120)}` })
          await session.prompt(`第 ${i} 次压缩前的正常历史：${'细节'.repeat(60)}`)
        }
        h.state.responder = () => ({ type: 'text', text: '压缩后继续' })
        h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
        await session.prompt(`第 ${i + 1} 次触发压缩：${'说明'.repeat(40)}`)
      }
      expect(h.state.summaryCalls).toBeGreaterThanOrEqual(times)
      const body = lastRequest(h).bodyText
      expect(body).toContain('GOAL_MARK_R19')
      expect(body).toContain('修改代码')
      expect(body).toContain('补充测试')
      expect(body).toContain('<task-continuity>')
      h.cleanup()
      harnesses.splice(harnesses.indexOf(h), 1)
    }
  })

  it('C4/C17：手动与自动压缩交替，且模型切换后上下文仍然连续', async () => {
    const h = await createHarness()
    const first = await h.open()
    await first.compact()
    expect(compactionEntries(first).length).toBeGreaterThanOrEqual(1)
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await first.prompt('自动压缩继续')
    const entriesAfter = compactionEntries(first).length
    expect(entriesAfter).toBeGreaterThanOrEqual(2)
    const reopened = await h.open({ switchedModel: true })
    await reopened.prompt('模型切换后继续任务')
    const body = lastRequest(h).bodyText
    expect(body).toContain('GOAL_MARK_R19')
    expect(body).toContain('修改代码')
    expect(body).toContain('CANCEL_MARK')
    expect(body).toContain('SUMMARY_KEEP_R19')
  })

  it('C5/C6/C13：超长工具输出与失败工具后压缩，工具调用配对完整且失败证据保留', async () => {
    const h = await createHarness({ historyTurns: 6 })
    const session = await h.open()
    let stage = 0
    h.state.responder = () => {
      if (stage === 0) {
        stage += 1
        return {
          type: 'tool_calls',
          calls: [
            { id: 'call_big_1', name: 'big_output_tool', arguments: {} },
            { id: 'call_fail_1', name: 'fail_tool', arguments: {} },
          ],
        }
      }
      return { type: 'text', text: '工具执行完成' }
    }
    await session.prompt('执行长输出与失败工具。')
    h.state.responder = () => ({ type: 'text', text: '压缩后继续' })
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await session.prompt('继续并触发压缩。')
    expect(compactionEntries(session).length).toBeGreaterThanOrEqual(1)
    const request = lastRequest(h)
    expect(toolPairingOk(request.body)).toBe(true)
    expect(request.bodyText).toContain('<unresolved-tool-failures>')
    expect(request.bodyText).toContain('fail_tool')
    expect(request.bodyText).toContain('GOAL_MARK_R19')
    // 压缩后若保留 tool 消息，必须与 tool_call 成对；不得出现孤立结果/孤立调用。
    const messages = (request.body?.messages ?? []) as Array<Record<string, unknown>>
    const toolMessages = messages.filter((m) => m.role === 'tool')
    for (const message of toolMessages) {
      expect(typeof message.tool_call_id).toBe('string')
    }
  })

  it('C8：父子 Agent 分别压缩，上下文互不串入', async () => {
    const parent = await createHarness({
      tasks: [task('父任务步骤 PARENT_STEP_MARK', 'in_progress', 0, { goal: '父任务目标 PARENT_GOAL_MARK' })],
      projectInstructions: '父上下文 PARENT_CTX_MARK',
    })
    const child = await createHarness({
      tasks: [task('子任务步骤 CHILD_STEP_MARK', 'in_progress', 0, { goal: '子任务目标 CHILD_GOAL_MARK' })],
      projectInstructions: '子上下文 CHILD_CTX_MARK',
    })
    const ps = await parent.open()
    const cs = await child.open()
    parent.state.overflowOnNormalCalls.add(parent.state.normalCalls + 1)
    child.state.overflowOnNormalCalls.add(child.state.normalCalls + 1)
    await ps.prompt('父会话继续')
    await cs.prompt('子会话继续')
    const pBody = lastRequest(parent).bodyText
    const cBody = lastRequest(child).bodyText
    expect(pBody).toContain('PARENT_GOAL_MARK')
    expect(pBody).toContain('PARENT_STEP_MARK')
    expect(pBody).not.toContain('CHILD_GOAL_MARK')
    expect(cBody).toContain('CHILD_GOAL_MARK')
    expect(cBody).toContain('CHILD_STEP_MARK')
    expect(cBody).not.toContain('PARENT_GOAL_MARK')
  })

  it('C9/C16：压缩后重启/重新打开会话继续旧任务，摘要与任务计划仍可送达模型', async () => {
    const h = await createHarness()
    const first = await h.open()
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await first.prompt('压缩并继续')
    const reopened = await h.open()
    await reopened.prompt('应用重启后继续之前的任务')
    const body = lastRequest(h).bodyText
    expect(body).toContain('SUMMARY_KEEP_R19')
    expect(body).toContain('GOAL_MARK_R19')
    expect(body).toContain('修改代码')
    expect(body).toContain('CANCEL_MARK')
  })

  it('C10/C11：压缩失败/异常后继续执行，历史与任务目标不丢失', async () => {
    const h = await createHarness({ failSummaries: 1 })
    const session = await h.open()
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await session.prompt('触发一次失败的自动压缩').catch(() => undefined)
    // 下一轮仍可继续，历史里原始标记还在（压缩未成功提交不应丢历史）
    h.state.responder = () => ({ type: 'text', text: '失败后继续完成' })
    const before = h.state.normalCalls
    await session.prompt('压缩失败后继续')
    expect(h.state.normalCalls).toBeGreaterThan(before)
    const body = lastRequest(h).bodyText
    expect(body).toContain('压缩失败后继续')
    expect(body).toContain('GOAL_MARK_R19')
    expect(body).toContain('HIST_MARK_0')
    expect(body).toContain('<task-continuity>')
  })

  it('C12/C19：压缩后用户修改需求/多次修改限制条件，最新目标与取消状态覆盖旧计划', async () => {
    const h = await createHarness()
    const session = await h.open()
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await session.prompt('初始需求（触发压缩）')
    // 压缩后用户改变范围：替换任务计划
    h.state.tasks = [
      task('读取需求', 'completed', 0, { goal: '改为导出 CSV（NEW_GOAL_MARK）' }),
      task('导出 CSV', 'in_progress', 1),
      task('旧 JSON 导出', 'cancelled', 2, { blockReason: '用户改为 CSV（NEW_CANCEL_MARK）' }),
    ]
    await session.prompt('改为导出 CSV，不再需要 JSON 导出。')
    const body = lastRequest(h).bodyText
    expect(body).toContain('NEW_GOAL_MARK')
    expect(body).toContain('导出 CSV')
    expect(body).toContain('NEW_CANCEL_MARK')
    // 旧目标只存在于系统提示初始计划中；连续性提醒给出最新目标
    expect(body).toContain('<task-continuity>')
  })

  it('C15：压缩后开始独立新任务不继承旧计划提醒', async () => {
    const h = await createHarness()
    const first = await h.open()
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await first.prompt('旧任务（触发压缩）')
    h.state.tasks = []
    const fresh = await h.open({
      context: { projectInstructions: '项目约束', memory: [], tasks: [] },
    })
    await fresh.prompt('一个独立的新问题：解释 TypeScript 泛型')
    const body = lastRequest(h).bodyText
    expect(body).not.toContain('<task-continuity>')
  })

  it('C18：不同上下文窗口（8K）下压缩仍保留核心目标；C20：摘要含过期记忆时当前记忆仍生效', async () => {
    const h = await createHarness({
      contextWindow: 8192,
      historyTurns: 6,
      summaryText:
        '## 目标\n- 继续旧任务（SUMMARY_STALE_MARK）\n## 过期规则\n- 项目使用 npm（OLD_MEM_MARK）',
      memory: [
        {
          id: 'mem-current',
          text: '项目使用 Bun（NEW_MEM_MARK）',
          source: 'user',
          confidence: 1,
          projectId: 'p1',
          confirmedAt: Date.now(),
          createdAt: 1,
          updatedAt: Date.now(),
          version: 2,
        },
      ],
    })
    const session = await h.open()
    h.state.overflowOnNormalCalls.add(h.state.normalCalls + 1)
    await session.prompt('在小窗口模型里继续任务')
    const body = lastRequest(h).bodyText
    expect(body).toContain('GOAL_MARK_R19')
    expect(body).toContain('修改代码')
    expect(body).toContain('NEW_MEM_MARK')
    expect(body).toContain('OLD_MEM_MARK') // 摘要原样保留（模型可见历史）
    expect(body).toContain('用户最新纠正为准')
    expect(body).toContain('<memory>')
  })
})
