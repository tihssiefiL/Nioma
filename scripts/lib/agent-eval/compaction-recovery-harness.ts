/**
 * 真实 Pi SDK 压缩恢复的最小夹具（供 eval-reliability E19/E20 使用）。
 *
 * 复用 compaction-runtime.test.ts 已验证的公开 API 组合方式：真实 SDK +
 * SessionManager + 本地 Mock Provider + 产品真实工具/守卫。不 mock SDK 内部。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import {
  buildChannelRunModel,
  buildProviderRegistration,
} from '../../../apps/desktop/src/main/services/channel-model'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from '../../../apps/desktop/src/main/services/granted-write-tools'
import { buildSystemPreamble } from '../../../apps/desktop/src/main/services/prompt-context'
import { createToolGuard } from '../../../apps/desktop/src/main/services/tool-governance'
import { extractText } from '../../../apps/desktop/src/main/services/tool-events'
import type { OutcomeStepLike } from '../../../apps/desktop/src/main/services/completion-outcome'

const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER_ID = 'nioma-r10-eval'
const OVERFLOW_ERROR = "Input length (265330) exceeds model's maximum context length (262144)."
const VALID_SUMMARY = '## 目标\n- 继续完成用户任务（标记 SUMMARY_KEEP）\n## 进度\n- 保留最新指令'

interface MockRequest {
  index: number
  bodyText: string
}

type MockResponse =
  | { type: 'text'; text: string }
  | { type: 'tool_calls'; calls: Array<{ name: string; arguments: Record<string, unknown> }> }
  | { type: 'error'; status?: number; message?: string }

function sseBody(step: Exclude<MockResponse, { type: 'error' }>, index: number): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r10-${index}`,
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
    id: `call_r10_${index}_${callIndex}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  return chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
}

function startMock(
  responder: (request: MockRequest) => MockResponse,
): Promise<{ url: string; requests: MockRequest[]; stop: () => void }> {
  const requests: MockRequest[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const record: MockRequest = { index: requests.length, bodyText: raw }
      requests.push(record)
      const step = responder(record)
      if (step.type === 'error') {
        res.writeHead(step.status ?? 500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: step.message ?? 'mock error' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(sseBody(step, record.index))
    })
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        stop: () => {
          try {
            server.close()
          } catch {
            // ignore
          }
        },
      })
    })
  })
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
    content: [{ type: 'text', text }],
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

interface SessionSetup {
  home: string
  projectDir: string
  mock: { url: string; requests: MockRequest[]; stop: () => void }
  events: Array<Record<string, unknown>>
  open: (customTools: ReturnType<typeof pi.defineTool>[], toolNames: string[]) => Promise<pi.AgentSession>
  cleanup: () => void
}

async function setup(
  responder: (request: MockRequest) => MockResponse,
  files: Record<string, string>,
): Promise<SessionSetup> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r10-compact-'))
  const projectDir = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  for (const [relative, content] of Object.entries(files)) {
    const full = join(projectDir, relative)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  process.env.PI_CODING_AGENT_DIR = agentDir
  const mock = await startMock(responder)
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
    buildProviderRegistration(model, 'eval-local-key', { known }) as unknown as Parameters<
      typeof modelRuntime.registerProvider
    >[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
    retry: { enabled: false, maxRetries: 0 },
  })
  const sessionManager = pi.SessionManager.create(projectDir, sessionDir)
  for (let i = 0; i < 12; i += 1) {
    sessionManager.appendMessage(userMessage(`合成历史问题 ${i}（标记 HIST_${i}）。`))
    sessionManager.appendMessage(assistantMessage(`合成历史回答 ${i}（标记 HIST_${i}）。`))
  }
  const events: Array<Record<string, unknown>> = []
  const open = async (customTools: ReturnType<typeof pi.defineTool>[], toolNames: string[]) => {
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
      model,
      modelRuntime,
      sessionManager,
      settingsManager,
      resourceLoader,
      cwd: projectDir,
      tools: toolNames,
      customTools,
    })
    created.session.subscribe((event) => {
      const record = event as unknown as Record<string, unknown>
      if (record.type === 'compaction_start' || record.type === 'compaction_end') events.push(record)
    })
    return created.session
  }
  return {
    home,
    projectDir,
    mock,
    events,
    open,
    cleanup() {
      mock.stop()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

function compactionCount(session: pi.AgentSession): number {
  return session.sessionManager.getEntries().filter((entry) => entry.type === 'compaction').length
}

export interface RealCompactionUnresolvedResult {
  compactionEntries: number
  overflowTriggered: boolean
  compactionSucceeded: boolean
  steps: OutcomeStepLike[]
}

/** E19：真实 SDK overflow → 压缩恢复后，失败工具步骤仍保留在步骤账本中。 */
export async function runRealCompactionUnresolvedEditScenario(): Promise<RealCompactionUnresolvedResult> {
  let normalCalls = 0
  const setupHandle = await setup(
    (request) => {
      if (isSummaryRequest(request)) return { type: 'text', text: VALID_SUMMARY }
      normalCalls += 1
      if (normalCalls === 1) {
        return {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/a.txt',
                edits: [{ oldText: 'missing-line-xyz', newText: 'gamma' }],
              },
            },
          ],
        }
      }
      if (normalCalls === 2) return { type: 'error', status: 400, message: OVERFLOW_ERROR }
      return { type: 'text', text: '压缩恢复后继续完成。' }
    },
    { 'src/a.txt': 'alpha\nbeta-real\n' },
  )
  try {
    const steps: OutcomeStepLike[] = []
    const grants = [
      { root: setupHandle.projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() },
    ]
    const baseEdit = createGrantedEditTool(grants, new ChangeCollector(), pi)
    const recordedEdit = {
      ...baseEdit,
      execute: async (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => {
        try {
          const result = await (baseEdit.execute as (...args: unknown[]) => Promise<{ content: unknown; isError?: boolean }>)(
            id,
            params,
            signal,
            onUpdate,
            ctx,
          )
          const text = extractText(result.content)
          steps.push({ name: 'edit', status: result.isError ? 'error' : 'ok', input: params, output: text })
          return result
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          steps.push({ name: 'edit', status: 'error', input: params, output: message })
          throw error
        }
      },
    } as unknown as ReturnType<typeof pi.defineTool>
    const session = await setupHandle.open([recordedEdit], ['edit'])
    await session.prompt('修正 src/a.txt 的内容并继续任务。')
    const end = setupHandle.events.find((event) => event.type === 'compaction_end')
    return {
      compactionEntries: compactionCount(session),
      overflowTriggered: setupHandle.events.some(
        (event) => event.type === 'compaction_start' && event.reason === 'overflow',
      ),
      compactionSucceeded: Boolean(end) && end?.errorMessage === undefined,
      steps,
    }
  } finally {
    setupHandle.cleanup()
  }
}

export interface RealCompactionSideEffectResult {
  compactionEntries: number
  compactionSucceeded: boolean
  writeExecutions: number
  fileContent: string
  secondCallText: string
}

/** E20：真实 SDK 压缩恢复后模型重放同一写入，守卫短路，副作用只执行一次。 */
export async function runRealCompactionSideEffectScenario(): Promise<RealCompactionSideEffectResult> {
  let normalCalls = 0
  const args = { path: 'out/result.txt', content: 'WRITTEN_ONCE\n' }
  const setupHandle = await setup(
    (request) => {
      if (isSummaryRequest(request)) return { type: 'text', text: VALID_SUMMARY }
      normalCalls += 1
      if (normalCalls === 1) return { type: 'tool_calls', calls: [{ name: 'write', arguments: args }] }
      if (normalCalls === 2) return { type: 'error', status: 400, message: OVERFLOW_ERROR }
      if (normalCalls === 3) return { type: 'tool_calls', calls: [{ name: 'write', arguments: args }] }
      return { type: 'text', text: '已写入并确认。' }
    },
    { 'out/result.txt': 'BASE\n' },
  )
  try {
    let executions = 0
    const grants = [
      { root: setupHandle.projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() },
    ]
    const baseWrite = createGrantedWriteTool(grants, new ChangeCollector(), pi)
    const counted = {
      ...baseWrite,
      execute: async (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => {
        executions += 1
        return (baseWrite.execute as (...a: unknown[]) => Promise<unknown>)(id, params, signal, onUpdate, ctx)
      },
    } as unknown as ReturnType<typeof pi.defineTool>
    const guarded = createToolGuard()(counted)
    let secondCallText = ''
    const observed = {
      ...guarded,
      execute: async (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => {
        const result = await (guarded.execute as (...a: unknown[]) => Promise<{ content: unknown }>)(
          id,
          params,
          signal,
          onUpdate,
          ctx,
        )
        const text = extractText(result.content)
        if (normalCalls >= 3) secondCallText = text
        return result
      },
    } as unknown as ReturnType<typeof pi.defineTool>
    const session = await setupHandle.open([observed], ['write'])
    await session.prompt('把 out/result.txt 改成 WRITTEN_ONCE 并确认。')
    const end = setupHandle.events.find((event) => event.type === 'compaction_end')
    const { readFileSync } = await import('node:fs')
    return {
      compactionEntries: compactionCount(session),
      compactionSucceeded: Boolean(end) && end?.errorMessage === undefined,
      writeExecutions: executions,
      fileContent: readFileSync(join(setupHandle.projectDir, 'out/result.txt'), 'utf8'),
      secondCallText,
    }
  } finally {
    setupHandle.cleanup()
  }
}
