/**
 * Round 22.2 第二阶段永久离线回归：R1–R14 运行时零自动重试与请求分类/预算接线。
 *
 * 说明：
 * - 使用真实 Pi SDK（SettingsManager 从隔离 home 文件加载 + ModelRuntime + createAgentSession）
 *   与真实 HTTP 本地 Mock Provider；不调用任何真实付费模型、不读取真实用户配置；
 * - 运行时不通过手工模拟预算对象或静态扫描配置文件判定，所有断言均经过真实请求链路；
 * - 真实 Electron + Mock Provider 整链路另见 scripts/e2e-round22-retry.ts（需要构建产物）。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from '../../../../apps/desktop/node_modules/typebox/build/index.mjs'
import { buildChannelRunModel, buildProviderRegistration } from '../../../../apps/desktop/src/main/services/channel-model'
import {
  createEvalTracedStreamFunction,
  parseEvalTraceJsonl,
  type EvalTraceRecord,
} from '../../../../apps/desktop/src/main/services/eval-request-trace'
import { createMockModel } from '../mock-model'
import { createRecordingProxy } from '../recording-proxy'
import { BudgetController } from './budget'
import { createBudgetGate } from './budget-gate'
import {
  configureAndVerifyEvalRetryPolicy,
  configureEvalRuntimeRetrySettings,
  evaluateStrictRetryPolicy,
  isIsolatedEvalHome,
  loadRetryPolicyFromPi,
  EVAL_REQUEST_TRACE_FILE,
} from './runtime-retry'
import { executeTask } from './runner'
import { getTask } from './catalog'

const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER_ID = 'nioma-r22-retry-test'
const CHEAP_PRICING = {
  inputPerMillionCny: 4,
  outputPerMillionCny: 16,
  cacheReadPerMillionCny: 1,
  cacheWritePerMillionCny: 4,
  reasoningPerMillionCny: 16,
}

const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function setupEvalDirs(): { home: string; project: string } {
  const root = tempDir('nioma-r22-retry-')
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(project, { recursive: true })
  return { home, project }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function knownModel() {
  return {
    id: MODEL_ID,
    name: MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 8192,
  }
}

interface RealSession {
  session: pi.AgentSession
  settingsManager: ReturnType<typeof pi.SettingsManager.create>
  events: Array<Record<string, unknown>>
}

async function createRealSession(args: {
  home: string
  projectDir: string
  agentDir?: string
  mockBaseUrl: string
  settingsManager?: ReturnType<typeof pi.SettingsManager.create>
  customTools?: Array<ReturnType<typeof pi.defineTool>>
  toolNames?: string[]
}): Promise<RealSession> {
  const agentDir = args.agentDir ?? join(args.home, 'pi')
  const settingsManager = args.settingsManager ?? pi.SettingsManager.create(args.projectDir, agentDir)
  const known = knownModel()
  const model = buildChannelRunModel({
    channel: {
      provider: 'openai-compatible',
      baseUrl: `${args.mockBaseUrl.replace(/\/+$/, '')}/v1`,
      modelId: MODEL_ID,
    },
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
  const sessionManager = pi.SessionManager.create(args.projectDir, join(args.home, 'sessions'))
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: args.projectDir,
    agentDir,
    settingsManager,
    appendSystemPrompt: ['离线评测测试'],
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
    cwd: args.projectDir,
    tools: args.toolNames ?? [],
    customTools: args.customTools ?? [],
  })
  const events: Array<Record<string, unknown>> = []
  created.session.subscribe((event) => {
    events.push(event as unknown as Record<string, unknown>)
  })
  return { session: created.session, settingsManager, events }
}

async function promptQuietly(session: pi.AgentSession, text: string): Promise<void> {
  try {
    await session.prompt(text)
  } catch {
    // 期望的失败响应（429/500/503/断流/预算拒绝）可能让 prompt 抛错。
  }
}

function attachEvalTrace(
  session: pi.AgentSession,
  args: {
    home: string
    sessionId: string
    agentId: string
    ownership: 'main' | 'child'
  },
): void {
  const control = {
    sessionId: args.sessionId,
    agentId: args.agentId,
    ownership: args.ownership,
    strictZeroRetry: true,
    traceFile: join(args.home, EVAL_REQUEST_TRACE_FILE),
  }
  session.agent.streamFunction = createEvalTracedStreamFunction(
    session.agent.streamFunction as unknown as Parameters<typeof createEvalTracedStreamFunction>[0],
    control,
  ) as unknown as typeof session.agent.streamFunction
}

function autoRetryStarts(events: Array<Record<string, unknown>>): number {
  return events.filter((event) => event.type === 'auto_retry_start').length
}

function traceAttempts(home: string): EvalTraceRecord[] {
  const file = join(home, EVAL_REQUEST_TRACE_FILE)
  if (!existsSync(file)) return []
  return parseEvalTraceJsonl(readFileSync(file, 'utf8')).filter((record) => record.type === 'request-attempt')
}

async function createRawProvider(
  handler: (req: Parameters<Parameters<typeof createServer>[0]>[0], res: Parameters<Parameters<typeof createServer>[0]>[1], hits: number) => void,
): Promise<{ url: string; hits: () => number; stop: () => void }> {
  let hits = 0
  const server = createServer((req, res) => {
    hits += 1
    req.on('data', () => undefined)
    req.on('end', () => {
      try {
        handler(req, res, hits)
      } catch {
        try {
          res.destroy()
        } catch {
          // ignore
        }
      }
    })
  })
  server.on('clientError', (_error, socket) => {
    try {
      socket.destroy()
    } catch {
      // ignore
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本机 Mock Provider 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    hits: () => hits,
    stop: () => {
      try {
        server.close()
      } catch {
        // ignore
      }
    },
  }
}

describe('Round 22.2 R1–R2：隔离环境真实加载 retry.enabled=false 与 maxRetries=0', () => {
  it('R1 隔离 home 配置后由真实 Pi SettingsManager 加载到 retry.enabled=false（SDK 默认为 true）', () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const manager = pi.SettingsManager.create(project, join(home, 'pi'))
    expect(manager.getRetrySettings().enabled).toBe(false)
    // 证明不是改写了 SDK 全局默认：内存默认设置仍是开启重试。
    expect(pi.SettingsManager.inMemory().getRetrySettings().enabled).toBe(true)
  })

  it('R2 隔离 home 配置后真实加载 maxRetries=0 且 provider.maxRetries=0（SDK 默认 maxRetries=3）', () => {
    const { home, project } = setupEvalDirs()
    const { agentDir, policy, verification } = configureAndVerifyEvalRetryPolicy(home, project)
    expect(verification.ok).toBe(true)
    const manager = pi.SettingsManager.create(project, agentDir)
    expect(manager.getRetrySettings().maxRetries).toBe(0)
    expect(manager.getProviderRetrySettings().maxRetries).toBe(0)
    expect(policy.maxRetries).toBe(0)
    expect(manager.getCacheWarmingMode()).toBe('off')
    expect(pi.SettingsManager.inMemory().getRetrySettings().maxRetries).toBe(3)
  })
})

describe('Round 22.2 R3–R5：Provider 返回 429/500/503 时上游只收到一次请求', () => {
  async function expectSingleRequestOnStatus(status: 429 | 500 | 503, message: string): Promise<void> {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const mock = createMockModel(() => ({ type: 'error', status, message }))
    try {
      const { session, events } = await createRealSession({ home, projectDir: project, mockBaseUrl: mock.url })
      await promptQuietly(session, `触发 ${status} 错误`)
      await delay(650)
      expect(mock.requests.length).toBe(1)
      expect(autoRetryStarts(events)).toBe(0)
    } finally {
      mock.stop()
    }
  }

  it('R3 Provider 返回 429：上游只收到一次请求且无自动重试', async () => {
    await expectSingleRequestOnStatus(429, 'rate limit exceeded 429 too many requests')
  })

  it('R4 Provider 返回 500：上游只收到一次请求且无自动重试', async () => {
    await expectSingleRequestOnStatus(500, 'internal server error 500')
  })

  it('R5 Provider 返回 503：上游只收到一次请求且无自动重试', async () => {
    await expectSingleRequestOnStatus(503, 'service temporarily unavailable 503')
  })
})

describe('Round 22.2 R6–R7：流式中断与网络异常不自动重发', () => {
  it('R6 流式响应中途断开：不自动重发（上游仅收到一次）', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const provider = await createRawProvider((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-r6',
          object: 'chat.completion.chunk',
          created: 1,
          model: MODEL_ID,
          choices: [{ index: 0, delta: { role: 'assistant', content: '半截响应' }, finish_reason: null }],
        })}\n\n`,
      )
      setTimeout(() => {
        try {
          res.destroy(new Error('midstream drop'))
        } catch {
          // ignore
        }
      }, 15)
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: project,
        mockBaseUrl: provider.url,
      })
      await promptQuietly(session, '触发流中断')
      await delay(650)
      expect(provider.hits()).toBe(1)
      expect(autoRetryStarts(events)).toBe(0)
    } finally {
      provider.stop()
    }
  })

  it('R7 网络连接异常：不自动重发（上游连接尝试仅一次）', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const provider = await createRawProvider((req) => {
      try {
        req.socket.destroy()
      } catch {
        // ignore
      }
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: project,
        mockBaseUrl: provider.url,
      })
      await promptQuietly(session, '触发网络连接异常')
      await delay(650)
      expect(provider.hits()).toBe(1)
      expect(autoRetryStarts(events)).toBe(0)
    } finally {
      provider.stop()
    }
  })
})

describe('Round 22.2 R8/R13：预算拒绝不触发重试循环，最大请求数生效', () => {
  it('R8 预算耗尽拒绝后不产生重试循环（上游 0 请求，代理仅收到一次）', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const budget = new BudgetController(
      {
        maxTotalInputTokens: 1,
        maxRequests: 5,
        maxRetries: 0,
        strictCostCap: false,
        pricing: CHEAP_PRICING,
      },
      () => 1000,
    )
    const gate = createBudgetGate(budget, {
      taskId: 'A1',
      requireRequestTrace: true,
      maxOutputTokensPerRequest: 64,
    })
    const mock = createMockModel(() => ({ type: 'text', text: '不应到达上游' }), {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: project,
        mockBaseUrl: mock.url,
      })
      attachEvalTrace(session, { home, sessionId: 'default', agentId: 'main', ownership: 'main' })
      await promptQuietly(session, '预算耗尽场景')
      await delay(500)
      expect(mock.requests.length).toBe(0)
      expect(gate.stats().receivedCount).toBe(1)
      expect(gate.stats().blockedCount).toBe(1)
      expect(gate.stats().requestCount).toBe(0)
      expect(gate.stats().upstreamRequestCount).toBe(0)
      expect(budget.snapshot().requestsStarted).toBe(0)
      expect(autoRetryStarts(events)).toBe(0)
    } finally {
      mock.stop()
    }
  })

  it('R8 重试请求真正接入 BudgetController.consumeRetry：maxRetries=0 时转发前拒绝', async () => {
    const budget = new BudgetController(
      { maxRequests: 4, maxRetries: 0, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const gate = createBudgetGate(budget, { taskId: 'A1', requireRequestTrace: true })
    const decision = gate.beforeRequest({
      bodyText: JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] }),
      body: { model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] },
      traceHeaders: {
        'x-nioma-eval-kind': 'provider-retry',
        'x-nioma-eval-attempt': '2',
        'x-nioma-eval-ownership': 'main',
        'x-nioma-eval-intent': 'run-default-1',
      },
    })
    expect(decision.allowed).toBe(false)
    expect(decision.reason).toContain('重试请求被拒绝')
    expect(gate.stats().blockedCount).toBe(1)
    expect(gate.stats().retryBlockedCount).toBe(1)
    expect(gate.stats().requestCount).toBe(0)
    expect(budget.snapshot().requestsStarted).toBe(0)

    const permissive = new BudgetController(
      { maxRequests: 4, maxRetries: 1, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const permissiveGate = createBudgetGate(permissive, { taskId: 'A1', requireRequestTrace: true })
    const firstRetry = permissiveGate.beforeRequest({
      bodyText: JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] }),
      body: { model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] },
      traceHeaders: {
        'x-nioma-eval-kind': 'provider-retry',
        'x-nioma-eval-attempt': '2',
        'x-nioma-eval-ownership': 'main',
        'x-nioma-eval-intent': 'run-default-2',
      },
    })
    expect(firstRetry.allowed).toBe(true)
    permissiveGate.onRequestComplete({
      reservationId: firstRetry.reservationId!,
      usage: { inputTokens: 20, outputTokens: 4 },
      outcome: 'completed',
    })
    const secondRetry = permissiveGate.beforeRequest({
      bodyText: JSON.stringify({ model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] }),
      body: { model: MODEL_ID, messages: [{ role: 'user', content: 'x' }] },
      traceHeaders: {
        'x-nioma-eval-kind': 'provider-retry',
        'x-nioma-eval-attempt': '3',
        'x-nioma-eval-ownership': 'main',
        'x-nioma-eval-intent': 'run-default-2',
      },
    })
    expect(secondRetry.allowed).toBe(false)
    expect(permissive.snapshot().retries.A1).toBe(1)
    // 重试记录归属 retry，不会默认计入 main。
    const retryRecords = permissive.recordsForTask('A1')
    expect(retryRecords).toHaveLength(1)
    expect(retryRecords[0]?.ownership).toBe('retry')
    expect(retryRecords[0]?.retryKind).toBe('provider-retry')
  })

  it('R13 最大请求次数达到限制后，上游不再收到请求且不出现重试循环', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const budget = new BudgetController(
      { maxRequests: 1, maxRetries: 0, strictCostCap: false, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const gate = createBudgetGate(budget, {
      taskId: 'A1',
      requireRequestTrace: true,
      maxOutputTokensPerRequest: 64,
    })
    const mock = createMockModel(
      (ctx) =>
        ctx.index === 0
          ? {
              type: 'tool_calls',
              calls: [{ name: 'echo_probe', arguments: { text: 'hi' } }],
              usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            }
          : {
              type: 'text',
              text: '不应到达',
              usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
            },
      {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
      },
    )
    const echoTool = pi.defineTool({
      name: 'echo_probe',
      label: 'echo',
      description: '返回输入文本',
      parameters: typebox.Type.Object({ text: typebox.Type.String() }),
      execute: async (_id: string, params: { text: string }) => ({
        content: [{ type: 'text' as const, text: `echo:${params.text}` }],
        details: {},
      }),
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: project,
        mockBaseUrl: mock.url,
        customTools: [echoTool],
        toolNames: ['echo_probe'],
      })
      attachEvalTrace(session, { home, sessionId: 'default', agentId: 'main', ownership: 'main' })
      await promptQuietly(session, '先调用工具，再尝试第二次模型请求')
      await delay(500)
      expect(mock.requests.length).toBe(1)
      expect(gate.stats().requestCount).toBe(1)
      expect(gate.stats().receivedCount).toBe(2)
      expect(gate.stats().blockedCount).toBe(1)
      expect(gate.stats().upstreamRequestCount).toBe(1)
      expect(gate.stats().lastBlockReason).toContain('最大模型请求数量')
      expect(budget.snapshot().requestsStarted).toBe(1)
      expect(autoRetryStarts(events)).toBe(0)
    } finally {
      mock.stop()
    }
  })
})

describe('Round 22.2 真实模式录制代理链路：追踪头驱动预算归属且不泄漏上游', () => {
  it('R-PROXY 录制代理透传请求前按追踪头归类，重试头被预算拒绝且上游不收到追踪头', async () => {
    const upstreamHeaders: Array<Record<string, unknown>> = []
    const provider = await createRawProvider((req, res) => {
      upstreamHeaders.push({ ...req.headers })
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({
          id: 'chatcmpl-proxy',
          object: 'chat.completion.chunk',
          created: 1,
          model: MODEL_ID,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 },
        })}\n\ndata: [DONE]\n\n`,
      )
    })
    const budget = new BudgetController(
      { maxRequests: 5, maxRetries: 0, strictCostCap: false, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const gate = createBudgetGate(budget, {
      taskId: 'A1',
      expectedModelId: MODEL_ID,
      requireRequestTrace: true,
      maxOutputTokensPerRequest: 64,
    })
    const proxy = createRecordingProxy(`${provider.url}/v1`, {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
      outputTokenCap: gate.outputTokenCap,
    })
    const requestBody = JSON.stringify({
      model: MODEL_ID,
      max_tokens: 32,
      stream: true,
      messages: [{ role: 'user', content: '工具调用后继续' }],
    })
    try {
      const ok = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nioma-eval-version': '1',
          'x-nioma-eval-kind': 'tool-followup',
          'x-nioma-eval-attempt': '1',
          'x-nioma-eval-ownership': 'main',
          'x-nioma-eval-agent': 'main',
          'x-nioma-eval-session': 'default',
          'x-nioma-eval-intent': 'run-default-2',
        },
        body: requestBody,
      })
      expect(ok.status).toBe(200)
      expect(await ok.text()).toContain('chatcmpl-proxy')
      expect(await proxy.waitForIdle(2000)).toBe(true)
      expect(provider.hits()).toBe(1)
      expect(gate.stats().requestCount).toBe(1)
      expect(gate.stats().byRequestKind).toEqual({ 'tool-followup': 1 })
      expect(Object.keys(upstreamHeaders[0] ?? {}).some((key) => key.startsWith('x-nioma-eval-'))).toBe(false)
      const records = budget.recordsForTask('A1')
      expect(records).toHaveLength(1)
      expect(records[0]?.ownership).toBe('main')
      expect(records[0]?.requestKind).toBe('tool-followup')

      const retried = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-nioma-eval-version': '1',
          'x-nioma-eval-kind': 'provider-retry',
          'x-nioma-eval-attempt': '2',
          'x-nioma-eval-ownership': 'main',
          'x-nioma-eval-agent': 'main',
          'x-nioma-eval-session': 'default',
          'x-nioma-eval-intent': 'run-default-2',
        },
        body: requestBody,
      })
      expect(retried.status).toBe(429)
      expect(await retried.text()).toContain('BUDGET_STOP')
      expect(provider.hits()).toBe(1)
      expect(gate.stats().requestCount).toBe(1)
      expect(gate.stats().receivedCount).toBe(2)
      expect(gate.stats().retryBlockedCount).toBe(1)
      expect(gate.stats().retryRequestCount).toBe(1)
    } finally {
      proxy.stop()
      provider.stop()
    }
  })
})

describe('Round 22.2 R9–R10：正常工具续请求与子 Agent 请求分类/零重试', () => {
  it('R9 正常工具调用后的下一次模型请求记为 tool-followup，不误判为重试', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const budget = new BudgetController(
      { maxRequests: 5, maxRetries: 0, strictCostCap: false, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const gate = createBudgetGate(budget, {
      taskId: 'A1',
      requireRequestTrace: true,
      maxOutputTokensPerRequest: 256,
    })
    const mock = createMockModel(
      (ctx) =>
        ctx.index === 0
          ? {
              type: 'tool_calls',
              calls: [{ name: 'echo_probe', arguments: { text: '工具参数' } }],
              usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
            }
          : {
              type: 'text',
              text: '工具执行完成。',
              usage: { prompt_tokens: 160, completion_tokens: 12, total_tokens: 172 },
            },
      {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
      },
    )
    const echoTool = pi.defineTool({
      name: 'echo_probe',
      label: 'echo',
      description: '返回输入文本',
      parameters: typebox.Type.Object({ text: typebox.Type.String() }),
      execute: async (_id: string, params: { text: string }) => ({
        content: [{ type: 'text' as const, text: `echo:${params.text}` }],
        details: {},
      }),
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: project,
        mockBaseUrl: mock.url,
        customTools: [echoTool],
        toolNames: ['echo_probe'],
      })
      attachEvalTrace(session, { home, sessionId: 'default', agentId: 'main', ownership: 'main' })
      await promptQuietly(session, '调用 echo_probe 工具并总结结果')
      await delay(300)
      expect(mock.requests.length).toBe(2)
      const stats = gate.stats()
      expect(stats.requestCount).toBe(2)
      expect(stats.receivedCount).toBe(2)
      expect(stats.retryRequestCount).toBe(0)
      expect(stats.unknownRequestCount).toBe(0)
      expect(stats.byRequestKind).toEqual({ initial: 1, 'tool-followup': 1 })
      expect(stats.byRetryKind).toEqual({})
      expect(autoRetryStarts(events)).toBe(0)
      const records = budget.recordsForTask('A1')
      expect(records).toHaveLength(2)
      expect(records.every((record) => record.ownership === 'main')).toBe(true)
      expect(records.map((record) => record.requestKind)).toEqual(['initial', 'tool-followup'])
      const attempts = traceAttempts(home)
      expect(attempts).toHaveLength(2)
      expect(attempts.every((record) => record.attempt === 1)).toBe(true)
      expect(attempts.some((record) => record.kind === 'provider-retry' || record.kind === 'network-retry')).toBe(false)
    } finally {
      mock.stop()
    }
  })

  it('R10 子 Agent 使用同一隔离策略：429 不重试，请求归属 child 而非 main', async () => {
    const { home, project } = setupEvalDirs()
    configureEvalRuntimeRetrySettings(home)
    const childProject = `${project}-child`
    mkdirSync(childProject, { recursive: true })
    const budget = new BudgetController(
      { maxRequests: 5, maxRetries: 0, strictCostCap: false, pricing: CHEAP_PRICING },
      () => 1000,
    )
    const gate = createBudgetGate(budget, {
      taskId: 'F1',
      requireRequestTrace: true,
      maxOutputTokensPerRequest: 64,
    })
    const mock = createMockModel(() => ({ type: 'error', status: 429, message: 'rate limit exceeded 429' }), {
      beforeRequest: (info) => gate.beforeRequest(info),
      onRequestComplete: (info) => gate.onRequestComplete(info),
    })
    try {
      const { session, events } = await createRealSession({
        home,
        projectDir: childProject,
        mockBaseUrl: mock.url,
      })
      attachEvalTrace(session, { home, sessionId: 'child-1', agentId: 'child-1', ownership: 'child' })
      await promptQuietly(session, '子 Agent 请求遇到 429')
      await delay(650)
      expect(mock.requests.length).toBe(1)
      expect(autoRetryStarts(events)).toBe(0)
      const stats = gate.stats()
      expect(stats.requestCount).toBe(1)
      expect(stats.receivedCount).toBe(1)
      expect(stats.retryRequestCount).toBe(0)
      expect(stats.byRequestKind).toEqual({ initial: 1 })
      const records = budget.recordsForTask('F1')
      expect(records).toHaveLength(1)
      expect(records[0]?.ownership).toBe('child')
      expect(records[0]?.agentId).toBe('child-1')
    } finally {
      mock.stop()
    }
  })
})

describe('Round 22.2 R11–R12：用户配置隔离与普通会话重试保留', () => {
  it('R11 原始用户配置保持不变且拒绝写入真实用户目录', () => {
    const source = tempDir('nioma-r22-user-home-')
    mkdirSync(join(source, 'pi'), { recursive: true })
    const channelsPath = join(source, 'channels.json')
    const userSettingsPath = join(source, 'pi', 'settings.json')
    writeFileSync(
      channelsPath,
      JSON.stringify([{ id: 'ch-user', provider: 'opencode-go', baseUrl: 'https://example.invalid', models: [MODEL_ID] }]),
    )
    writeFileSync(
      userSettingsPath,
      JSON.stringify({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 }, theme: 'dark' }),
    )
    const channelsBefore = readFileSync(channelsPath, 'utf8')
    const settingsBefore = readFileSync(userSettingsPath, 'utf8')

    const { home, project } = setupEvalDirs()
    const { policy, verification } = configureAndVerifyEvalRetryPolicy(home, project)
    expect(verification.ok).toBe(true)
    expect(policy.enabled).toBe(false)

    expect(readFileSync(channelsPath, 'utf8')).toBe(channelsBefore)
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(settingsBefore)
    const userPolicy = loadRetryPolicyFromPi(join(source, 'pi'), source)
    expect(userPolicy.enabled).toBe(true)
    expect(userPolicy.maxRetries).toBe(3)

    expect(isIsolatedEvalHome(join(homedir(), '.nioma'))).toBe(false)
    expect(isIsolatedEvalHome(join(homedir(), '.nioma-dev'))).toBe(false)
    expect(() => configureEvalRuntimeRetrySettings(join(homedir(), '.nioma'))).toThrow(/拒绝在非隔离目录/)
    expect(() => configureEvalRuntimeRetrySettings(join(homedir(), '.nioma-dev'))).toThrow(/拒绝在非隔离目录/)
  })

  it('R12 普通非评测会话重试行为不受影响（默认 SDK 开启且真实会话可重试成功）', async () => {
    const defaults = pi.SettingsManager.inMemory().getRetrySettings()
    expect(defaults.enabled).toBe(true)
    expect(defaults.maxRetries).toBe(3)

    const normalHome = tempDir('nioma-r22-normal-home-')
    const project = join(normalHome, 'project')
    mkdirSync(project, { recursive: true })
    mkdirSync(join(normalHome, 'pi'), { recursive: true })
    writeFileSync(
      join(normalHome, 'pi', 'settings.json'),
      JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 5, maxAgentDelayMs: 100 } }),
    )
    const settingsManager = pi.SettingsManager.create(project, join(normalHome, 'pi'))
    expect(settingsManager.getRetrySettings().enabled).toBe(true)
    expect(settingsManager.getRetrySettings().maxRetries).toBe(1)

    const mock = createMockModel((ctx) =>
      ctx.index === 0
        ? { type: 'error', status: 429, message: 'rate limit exceeded 429' }
        : { type: 'text', text: '重试后恢复成功' },
    )
    try {
      const { session, events } = await createRealSession({
        home: normalHome,
        projectDir: project,
        mockBaseUrl: mock.url,
        settingsManager,
      })
      await promptQuietly(session, '普通会话重试验证')
      await delay(150)
      expect(mock.requests.length).toBe(2)
      expect(autoRetryStarts(events)).toBe(1)
    } finally {
      mock.stop()
    }
  })
})

describe('Round 22.2 R14：预检/策略与实际运行时配置不一致时拒绝执行', () => {
  it('R14 项目级 .pi/settings.json 重新开启重试时，执行器在启动/请求前拒绝', async () => {
    const baseTask = getTask('A1')
    const conflictingTask = {
      ...baseTask,
      initialFiles: {
        ...baseTask.initialFiles,
        '.pi/settings.json': JSON.stringify({ retry: { enabled: true, maxRetries: 3 } }),
      },
    }
    const pricing = CHEAP_PRICING
    const budget = new BudgetController({ maxTasks: 1, maxRequests: 5, maxRetries: 0, pricing }, () => Date.now())
    const slot = budget.acquireTaskSlot('A1')
    expect(slot.allowed).toBe(true)
    let result
    try {
      result = await executeTask(conflictingTask, {
        mode: 'offline',
        pricing,
        budget,
        skipCommands: true,
        skipPrompts: true,
        skipEvaluation: true,
      })
    } finally {
      budget.releaseTaskSlot('A1')
    }
    expect(result.metadata.requestCount).toBe(0)
    expect(result.evidence.runtimeStatus).toBe('blocked')
    expect(result.evidence.requestBodies).toHaveLength(0)
    expect(result.evidence.environmentError).toContain('隔离评测零重试策略校验失败')
    expect(result.evidence.environmentError).toContain('retry.enabled')
    expect(result.metadata.requestStats?.receivedRequests).toBe(0)
    expect(result.metadata.requestStats?.upstreamRequests).toBe(0)
    expect(result.metadata.requestStats?.runtimeVerified).toBe(false)

    // 同时校验策略函数本身对真实合并结果给出失败原因。
    const { home, project } = setupEvalDirs()
    mkdirSync(join(project, '.pi'), { recursive: true })
    writeFileSync(
      join(project, '.pi', 'settings.json'),
      JSON.stringify({ retry: { enabled: true, maxRetries: 2 } }),
    )
    configureEvalRuntimeRetrySettings(home)
    const policy = loadRetryPolicyFromPi(join(home, 'pi'), project)
    const verification = evaluateStrictRetryPolicy(policy)
    expect(verification.ok).toBe(false)
    expect(verification.issues.join('；')).toContain('retry.enabled=true')
  })
})
