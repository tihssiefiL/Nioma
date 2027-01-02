/**
 * Round 24.4.1：本地 OpenAI-compatible Mock Provider（仅 127.0.0.1，不访问任何真实模型）。
 *
 * 捕获真实 Pi SDK 发出的每个请求体（原始字节、工具声明、系统提示、完整请求体），
 * 并按脚本返回文本/工具调用/错误响应。所有 usage 都是「模拟 usage」，不宣称真实计费。
 */
import { createServer, type Server } from 'node:http'
import * as pi from '@earendil-works/pi-coding-agent'
import { buildChannelRunModel, buildProviderRegistration } from '../../../../apps/desktop/src/main/services/channel-model'

export interface DeclaredToolRecord {
  name: string
  rawJson: string
  bytes: number
}

export interface CapturedProviderRequest {
  index: number
  url: string
  raw: string
  bodyText: string
  body: Record<string, unknown> | null
  tools: DeclaredToolRecord[]
  toolCount: number
  toolSchemaUtf8Bytes: number
  systemPrompt: string
  systemPromptUtf8Bytes: number
  requestBodyUtf8Bytes: number
  receivedAt: number
  firstByteAt: number | null
  completedAt: number | null
  responseType: string
  responseStatus: number | null
  simulatedUsage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  } | null
}

export interface MockStepContext {
  index: number
  body: Record<string, unknown> | null
  raw: string
  messages: Array<Record<string, unknown>>
  tools: DeclaredToolRecord[]
}

export type Round2441MockStep =
  | { type: 'text'; text: string; usage?: Record<string, unknown>; delayMs?: number }
  | {
      type: 'tool_calls'
      calls: Array<{ id?: string; name: string; arguments?: Record<string, unknown> }>
      usage?: Record<string, unknown>
      delayMs?: number
    }
  | { type: 'error'; status?: number; message?: string }

export type Round2441MockResponder = (ctx: MockStepContext) => Round2441MockStep | Promise<Round2441MockStep>

export interface MockProviderHandle {
  baseUrl: string
  port: number
  requests: CapturedProviderRequest[]
  stop(): void
}

function extractSystemPrompt(body: Record<string, unknown> | null): string {
  if (!body) return ''
  const messages = Array.isArray(body.messages) ? body.messages : []
  const parts: string[] = []
  for (const item of messages) {
    if (!item || typeof item !== 'object') continue
    const record = item as { role?: unknown; content?: unknown }
    if (record.role !== 'system') continue
    if (typeof record.content === 'string') parts.push(record.content)
    else if (Array.isArray(record.content)) {
      for (const piece of record.content) {
        if (piece && typeof piece === 'object' && (piece as { type?: unknown }).type === 'text') {
          const text = (piece as { text?: unknown }).text
          if (typeof text === 'string') parts.push(text)
        }
      }
    }
  }
  if (parts.length === 0 && typeof body.system === 'string') parts.push(body.system)
  return parts.join('\n\n')
}

function extractTools(body: Record<string, unknown> | null): DeclaredToolRecord[] {
  if (!body || !Array.isArray(body.tools)) return []
  const out: DeclaredToolRecord[] = []
  for (const item of body.tools) {
    const record = item as {
      name?: unknown
      function?: { name?: unknown }
    }
    const name =
      typeof record.function?.name === 'string'
        ? record.function.name
        : typeof record.name === 'string'
          ? record.name
          : ''
    if (!name) continue
    const rawJson = JSON.stringify(item)
    out.push({ name, rawJson, bytes: Buffer.byteLength(rawJson, 'utf8') })
  }
  return out
}

function buildSse(step: Exclude<Round2441MockStep, { type: 'error' }>, index: number, modelId: string): string {
  const chunk = (delta: Record<string, unknown>, finishReason: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r2441-${index}`,
      object: 'chat.completion.chunk',
      model: modelId,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) +
    '\n\n'
  const usageChunk = (usage: Record<string, unknown> | undefined): string =>
    usage
      ? 'data: ' +
        JSON.stringify({
          id: `chatcmpl-r2441-${index}`,
          object: 'chat.completion.chunk',
          model: modelId,
          created: 1,
          choices: [],
          usage,
        }) +
        '\n\n'
      : ''

  if (step.type === 'text') {
    return (
      chunk({ role: 'assistant', content: step.text }, null) +
      chunk({}, 'stop') +
      usageChunk(step.usage) +
      'data: [DONE]\n\n'
    )
  }
  const toolCalls = step.calls.map((call, callIndex) => ({
    index: callIndex,
    id: call.id ?? `call_${index}_${callIndex}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
  }))
  return (
    chunk({ role: 'assistant', tool_calls: toolCalls }, null) +
    chunk({}, 'tool_calls') +
    usageChunk(step.usage) +
    'data: [DONE]\n\n'
  )
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, 'utf8') / 4))
}

export async function startMockProvider(options: {
  modelId: string
  responder: Round2441MockResponder
  /** 可拦截/替换响应，用于模拟 Provider 拒绝工具声明变化。 */
  beforeRespond?: (ctx: MockStepContext) => Round2441MockStep | null | undefined
}): Promise<MockProviderHandle> {
  const requests: CapturedProviderRequest[] = []
  let server: Server
  let port = 0
  const modelId = options.modelId

  const handler = (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): void => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> | null = null
      try {
        const parsed: unknown = JSON.parse(raw)
        body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null
      } catch {
        body = null
      }
      const index = requests.length
      const messages = Array.isArray(body?.messages)
        ? (body!.messages as Array<Record<string, unknown>>)
        : []
      const tools = extractTools(body)
      const systemPrompt = extractSystemPrompt(body)
      const record: CapturedProviderRequest = {
        index,
        url: req.url ?? '/',
        raw,
        bodyText: raw,
        body,
        tools,
        toolCount: tools.length,
        toolSchemaUtf8Bytes: tools.reduce((sum, tool) => sum + tool.bytes, 0),
        systemPrompt,
        systemPromptUtf8Bytes: Buffer.byteLength(systemPrompt, 'utf8'),
        requestBodyUtf8Bytes: Buffer.byteLength(raw, 'utf8'),
        receivedAt: Date.now(),
        firstByteAt: null,
        completedAt: null,
        responseType: 'pending',
        responseStatus: null,
        simulatedUsage: null,
      }
      requests.push(record)
      const ctx: MockStepContext = { index, body, raw, messages, tools }
      void (async () => {
        let step: Round2441MockStep
        try {
          const intercepted = options.beforeRespond?.(ctx)
          step =
            intercepted ??
            (await options.responder(ctx))
        } catch (error) {
          step = {
            type: 'error',
            status: 500,
            message: error instanceof Error ? error.message : String(error),
          }
        }
        const respond = (): void => {
          if (step.type === 'error') {
            const status = step.status ?? 500
            record.firstByteAt = Date.now()
            record.completedAt = Date.now()
            record.responseType = `error:${status}`
            record.responseStatus = status
            res.writeHead(status, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: step.message ?? `mock http ${status}` } }))
            return
          }
          const promptTokens = estimateTokens(raw)
          const completionTokens = estimateTokens(
            step.type === 'text' ? step.text : JSON.stringify(step.calls),
          )
          const usage = step.usage ?? {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          }
          const normalizedStep = { ...step, usage }
          const sse = buildSse(normalizedStep, index, modelId)
          record.simulatedUsage = {
            promptTokens: Number((usage as { prompt_tokens?: number }).prompt_tokens ?? promptTokens),
            completionTokens: Number(
              (usage as { completion_tokens?: number }).completion_tokens ?? completionTokens,
            ),
            totalTokens: Number(
              (usage as { total_tokens?: number }).total_tokens ??
                promptTokens + completionTokens,
            ),
          }
          record.firstByteAt = Date.now()
          record.responseType = step.type
          record.responseStatus = 200
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.end(sse)
          record.completedAt = Date.now()
        }
        const delayMs = step.type === 'error' ? 0 : (step.delayMs ?? 0)
        if (delayMs > 0) setTimeout(respond, delayMs)
        else respond()
      })()
    })
  }

  server = createServer(handler)
  port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    stop() {
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      try {
        server.close()
      } catch {
        /* ignore */
      }
    },
  }
}

export interface MockModelSessionOptions {
  baseUrl: string
  modelId?: string
  providerId?: string
  /** 第二个模型用于模型切换验证。 */
  secondModelId?: string
  agentDir: string
}

export interface MockModelBundle {
  model: ReturnType<typeof buildChannelRunModel>
  secondModel: ReturnType<typeof buildChannelRunModel> | null
  modelRuntime: Awaited<ReturnType<typeof pi.ModelRuntime.create>>
  providerId: string
  modelId: string
}

export async function createMockModelBundle(options: MockModelSessionOptions): Promise<MockModelBundle> {
  const modelId = options.modelId ?? 'r2441-mock-model'
  const providerId = options.providerId ?? 'nioma-r2441-mock'
  const known = {
    id: modelId,
    name: modelId,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 4096,
  }
  const model = buildChannelRunModel({
    channel: { provider: 'openai-compatible', baseUrl: options.baseUrl, modelId },
    providerId,
    hasImages: false,
    known,
  })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: `${options.agentDir}/auth.json`,
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  const registration = buildProviderRegistration(model, 'local-mock-key', { known })
  let secondModel: ReturnType<typeof buildChannelRunModel> | null = null
  if (options.secondModelId) {
    const known2 = { ...known, id: options.secondModelId, name: options.secondModelId }
    secondModel = buildChannelRunModel({
      channel: { provider: 'openai-compatible', baseUrl: options.baseUrl, modelId: options.secondModelId },
      providerId,
      hasImages: false,
      known: known2,
    })
    const reg2 = buildProviderRegistration(secondModel, 'local-mock-key', { known: known2 })
    registration.models.push(...reg2.models)
  }
  modelRuntime.registerProvider(providerId, registration as never)
  return { model, secondModel, modelRuntime, providerId, modelId }
}
