/**
 * 第十六轮 P1：网络异常与重试语义（真实 Pi SDK + 本地确定性 HTTP Mock）。
 *
 * 验证重试由 Pi SDK 的 `settings.retry` 负责（Nioma 外层不叠加第二套重试）：
 * - 可重试的 HTTP 500/429：自动重试后成功；
 * - 重试耗尽：保持失败终态，请求次数 = 1 + maxRetries；
 * - 用户取消（session.abort）：立即停止后续重试；
 * - 事件可诊断（auto_retry_start / auto_retry_end）。
 *
 * 不调用真实模型/不访问真实网络。
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { buildChannelRunModel, buildProviderRegistration } from '../main/services/channel-model'

const MODEL_ID = 'r16-retry-model'
const PROVIDER_ID = 'nioma-r16-retry'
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

interface MockOptions {
  /** 按请求序号返回失败状态码；返回 undefined 表示成功。 */
  failStatus?: (index: number) => number | undefined
  delayMs?: number
}

async function createRetrySession(options: MockOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r16-retry-'))
  const project = join(home, 'project')
  const agentDir = join(home, 'agent')
  mkdirSync(project, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const requests: number[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const index = requests.length
      requests.push(Date.now())
      const failure = options.failStatus?.(index)
      const send = () => {
        if (failure !== undefined) {
          res.writeHead(failure, { 'Content-Type': 'application/json', ...(failure === 429 ? { 'Retry-After': '0' } : {}) })
          res.end(JSON.stringify({ error: { message: `mock http ${failure}` } }))
          return
        }
        const chunk = (delta: Record<string, unknown>, finish: string | null) =>
          'data: ' +
          JSON.stringify({
            id: `chatcmpl-r16-${index}`,
            object: 'chat.completion.chunk',
            model: MODEL_ID,
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          '\n\n'
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(chunk({ role: 'assistant', content: 'retry-ok' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
      }
      if (options.delayMs) setTimeout(send, options.delayMs)
      else send()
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
    server.closeAllConnections?.()
    server.close()
    rmSync(home, { recursive: true, force: true })
  })
  const known = {
    id: MODEL_ID,
    name: MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 4096,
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
    buildProviderRegistration(model, 'local-key', { known }) as never,
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 20, maxAgentDelayMs: 500 },
  })
  const sessionManager = pi.SessionManager.inMemory()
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
    sessionManager,
    settingsManager,
    resourceLoader,
    cwd: project,
    tools: [],
    customTools: [],
  })
  const events: Array<Record<string, unknown>> = []
  created.session.subscribe((event) => {
    const record = event as unknown as Record<string, unknown>
    if (typeof record.type === 'string' && record.type.startsWith('auto_retry')) events.push(record)
  })
  return { session: created.session, requests, events, server }
}

function assistantText(session: pi.AgentSession): string {
  const messages = session.sessionManager.buildSessionContext().messages
  const last = [...messages].reverse().find((message) => message.role === 'assistant')
  if (!last) return ''
  if (typeof last.content === 'string') return last.content
  return (last.content as Array<{ type?: string; text?: string }>)
    .map((part) => (part.type === 'text' ? part.text ?? '' : ''))
    .join('')
}

describe('网络异常与重试语义（Pi SDK 唯一重试层）', () => {
  it('HTTP 500 自动重试后成功，重试历史可诊断', async () => {
    const { session, requests, events } = await createRetrySession({
      failStatus: (index) => (index < 2 ? 500 : undefined),
    })
    await session.prompt('hello')
    expect(requests).toHaveLength(3)
    expect(assistantText(session)).toContain('retry-ok')
    const starts = events.filter((event) => event.type === 'auto_retry_start')
    const ends = events.filter((event) => event.type === 'auto_retry_end')
    expect(starts).toHaveLength(2)
    expect(ends.at(-1)).toMatchObject({ success: true })
  })

  it('HTTP 429 自动重试后成功', async () => {
    const { session, requests, events } = await createRetrySession({
      failStatus: (index) => (index === 0 ? 429 : undefined),
    })
    await session.prompt('hello')
    expect(requests).toHaveLength(2)
    expect(assistantText(session)).toContain('retry-ok')
    expect(events.some((event) => event.type === 'auto_retry_start')).toBe(true)
  })

  it('重试耗尽（maxRetries=2 → 最多 3 次请求），最终保持失败', async () => {
    const { session, requests, events } = await createRetrySession({
      failStatus: () => 503,
    })
    await session.prompt('hello')
    expect(requests).toHaveLength(3)
    expect(assistantText(session)).toBe('')
    const ends = events.filter((event) => event.type === 'auto_retry_end')
    expect(ends.at(-1)).toMatchObject({ success: false })
  }, 20_000)

  it('自动重试过程中用户取消：立即停止后续重试', async () => {
    const { session, requests, events } = await createRetrySession({
      failStatus: () => 500,
    })
    let aborted = false
    const unsubscribe = session.subscribe((event) => {
      const record = event as unknown as Record<string, unknown>
      if (record.type === 'auto_retry_start' && !aborted) {
        aborted = true
        void session.abort()
      }
    })
    await session.prompt('hello')
    await new Promise((resolve) => setTimeout(resolve, 150))
    unsubscribe()
    // 第一次请求失败后进入重试等待；取消后不再发起第 2/3 次请求。
    expect(events.some((event) => event.type === 'auto_retry_start')).toBe(true)
    expect(requests.length).toBeLessThan(3)
  }, 20_000)
})
