/**
 * 第十九轮 E111/E112/E114/E115/E116/E117 真实 Pi SDK 压缩连续性夹具。
 * 本地 Mock Provider；不调用真实模型、不读真实用户数据。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from '../../../apps/desktop/node_modules/typebox/build/index.mjs'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import type { AgentContext, SessionTaskItem } from '@nioma/protocol'
import { buildChannelRunModel, buildProviderRegistration } from '../../../apps/desktop/src/main/services/channel-model'
import { buildSystemPreamble, formatTaskContinuityReminder, formatFailureContinuityReminder } from '../../../apps/desktop/src/main/services/prompt-context'
import { CompactionGovernor } from '../../../apps/desktop/src/main/services/compaction-governor'

const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER_ID = 'nioma-r19-eval'
const OVERFLOW_ERROR = "Input length (265330) exceeds model's maximum context length (262144)."

type MockResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: Array<{ name: string; arguments: Record<string, unknown> }> }
  | { type: 'error'; status?: number; message?: string }

function sseBody(step: Exclude<MockResponse, { type: 'error' }>, index: number): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    'data: ' + JSON.stringify({ id: `chatcmpl-r19e-${index}`, object: 'chat.completion.chunk', model: MODEL_ID, created: 1, choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n'
  if (step.type === 'text') {
    return chunk({ role: 'assistant', content: step.text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
  }
  const toolCalls = step.calls.map((call, i) => ({
    index: i,
    id: `call_r19e_${index}_${i}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  return chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
}

function isSummaryRequest(bodyText: string): boolean {
  return bodyText.includes('context summarization assistant') || bodyText.includes('<conversation>')
}

function userMsg(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }
}
function assistantMsg(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: PROVIDER_ID,
    model: MODEL_ID,
    usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  }
}

export interface CompactionOptions {
  goal: string
  openStep: string
  compactions: number
  withFailure?: boolean
  reopenAfterCompaction?: boolean
  historyTurns?: number
}

export interface CompactionResult {
  finalRequestBody: string
  summaryCalls: number
  compactionEntries: number
  requests: number
}

function task(text: string, status: SessionTaskItem['status'], order: number, goal?: string): SessionTaskItem {
  return { id: `task-${order}`, sessionId: 'sess', text, status, order, createdAt: 1, updatedAt: 1, ...(goal ? { goal } : {}) }
}

export async function runCompactionContinuityScenario(options: CompactionOptions): Promise<CompactionResult> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r19-eval-compact-'))
  const projectDir = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const tasks = [
    task(`${options.openStep}`, 'in_progress', 0, options.goal),
    task('后续步骤', 'pending', 1),
  ]
  const failures = new Map<string, string>()
  let normalCalls = 0
  let summaryCalls = 0
  const overflowTargets = new Set<number>()
  let failToolCalled = false
  const requests: string[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let bodyText = raw
      try {
        bodyText = JSON.stringify(JSON.parse(raw))
      } catch {
        // keep raw
      }
      requests.push(bodyText)
      const send = (step: MockResponse): void => {
        if (step.type === 'error') {
          res.writeHead(step.status ?? 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: step.message ?? 'mock error' } }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sseBody(step, requests.length))
      }
      if (isSummaryRequest(bodyText)) {
        summaryCalls += 1
        send({ type: 'text', text: '## 目标\n- 保留任务目标（SUMMARY_R19）\n## 进度\n- 保留未完成步骤' })
        return
      }
      normalCalls += 1
      if (overflowTargets.has(normalCalls)) {
        send({ type: 'error', status: 400, message: OVERFLOW_ERROR })
        return
      }
      if (options.withFailure && !failToolCalled) {
        failToolCalled = true
        send({ type: 'tool_calls', calls: [{ name: 'fail_probe', arguments: {} }] })
        return
      }
      if (normalCalls % 4 === 0 || normalCalls > 1) {
        send({ type: 'text', text: `正常回复 ${normalCalls}：${'历史增长内容'.repeat(20)}` })
        return
      }
      send({ type: 'text', text: '正常回复' })
    })
  })
  const port = await new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    resolve(typeof address === 'object' && address ? address.port : 0)
  }))
  try {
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
      buildProviderRegistration(model, 'eval-local-key', { known }) as unknown as Parameters<typeof modelRuntime.registerProvider>[1],
    )
    const settingsManager = pi.SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
      retry: { enabled: false, maxRetries: 0 },
    })
    const sessionManager = pi.SessionManager.create(projectDir, sessionDir)
    const sessionFile = sessionManager.getSessionFile() ?? join(sessionDir, 'session.jsonl')
    for (let i = 0; i < (options.historyTurns ?? 8); i += 1) {
      sessionManager.appendMessage(userMsg(`历史问题 ${i}（HIST_${i}）`))
      sessionManager.appendMessage(assistantMsg(`历史回答 ${i}`))
    }
    const failProbe = pi.defineTool({
      name: 'fail_probe',
      label: 'fail',
      description: '测试失败工具',
      parameters: typebox.Type.Object({}),
      execute: async () => ({
        content: [{ type: 'text' as const, text: 'FAIL_EVIDENCE_R19' }],
        details: {},
        isError: true as const,
      }),
    })
    const open = async (): Promise<pi.AgentSession> => {
      const manager = pi.SessionManager.open(sessionFile, sessionDir, projectDir)
      const context: AgentContext = {
        projectInstructions: '项目约束 CONSTRAINTS_R19',
        memory: [],
        tasks,
      }
      const resourceLoader = new pi.DefaultResourceLoader({
        cwd: projectDir,
        agentDir,
        settingsManager,
        appendSystemPrompt: [buildSystemPreamble(context, 'agent', false)],
        noContextFiles: true,
        noSkills: true,
        extensionFactories: [
          (extension: pi.ExtensionAPI) => {
            extension.on('context', (event: { messages: unknown[] }) => {
              const extras: string[] = []
              const reminder = formatTaskContinuityReminder(tasks)
              if (reminder) extras.push(reminder)
              const failure = formatFailureContinuityReminder(
                [...failures.entries()].map(([toolName, message]) => ({ toolName, message })),
              )
              if (failure) extras.push(failure)
              if (extras.length === 0) return { messages: event.messages as never }
              const messages = event.messages as Array<Record<string, unknown>>
              let idx = -1
              for (let i = messages.length - 1; i >= 0; i -= 1) if (messages[i]?.role === 'user') { idx = i; break }
              if (idx < 0) return { messages: messages as never }
              const extra = extras.join('\n\n')
              return {
                messages: messages.map((m, i) => {
                  if (i !== idx) return m
                  if (typeof m.content === 'string') return { ...m, content: `${m.content}\n\n${extra}` }
                  if (Array.isArray(m.content)) return { ...m, content: [...m.content, { type: 'text', text: extra }] }
                  return m
                }) as never,
              }
            })
            extension.on('tool_result', (event: { toolName?: string; isError?: boolean; content?: unknown }) => {
              const text = Array.isArray(event.content)
                ? event.content.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('\n')
                : ''
              if (event.isError) failures.set(event.toolName ?? 'unknown', text)
              else failures.delete(event.toolName ?? 'unknown')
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
        tools: options.withFailure ? ['fail_probe'] : [],
        customTools: [failProbe],
      })
      created.session.agent.streamFunction = new CompactionGovernor().wrap('r19-eval', created.session.agent.streamFunction, 'auto')
      return created.session
    }
    let session = await open()
    if (options.withFailure) await session.prompt('先调用失败工具')
    for (let i = 0; i < options.compactions; i += 1) {
      if (i > 0) {
        await session.prompt(`第 ${i} 次压缩前增长历史：${'细节内容'.repeat(80)}`)
      }
      overflowTargets.add(normalCalls + 1)
      await session.prompt(`第 ${i + 1} 次触发压缩：${'继续说明'.repeat(30)}`)
    }
    if (options.reopenAfterCompaction) {
      session = await open()
      await session.prompt('重启后继续任务')
    }
    const entries = session.sessionManager.getEntries().filter((e) => e.type === 'compaction').length
    return {
      finalRequestBody: requests.at(-1) ?? '',
      summaryCalls,
      compactionEntries: entries,
      requests: requests.length,
    }
  } finally {
    try { server.close() } catch { /* ignore */ }
    rmSync(home, { recursive: true, force: true })
  }
}
