/**
 * 开发模式「执行详情」端到端验收：本地模拟 OpenAI 兼容渠道 + 真实 Electron。
 *
 * 覆盖：普通对话、连续工具调用、并行工具调用、请求失败与重试、用户停止、
 * 上下文压缩、提示词来源与相邻请求差异、请求体一致性、敏感字段脱敏、
 * 非开发模式不暴露入口与接口。
 */
import { isDeepStrictEqual } from 'node:util'
import { createServer, type ServerResponse } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { prepareHarness, waitForIdle } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'

const sessionId = 'default'
const normalBodies: Array<{ marker: string; body: Record<string, unknown> }> = []
const allBodies: Array<Record<string, unknown>> = []
let compactionRequests = 0
let retryAttempts = 0
let stopStreamTimer: ReturnType<typeof setInterval> | undefined

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        return (part as { text: string }).text
      }
      return ''
    })
    .join('\n')
}

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(body.messages)
    ? (body.messages as Array<Record<string, unknown>>)
    : []
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = messagesOf(body)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.role === 'user') return textOfContent(message.content)
  }
  return ''
}

function bodyText(body: Record<string, unknown>): string {
  try {
    return JSON.stringify(body)
  } catch {
    return ''
  }
}

function sendSseHeader(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
}

function sseChunk(
  res: ServerResponse,
  id: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: Record<string, unknown>,
): void {
  const payload = {
    id,
    model: 'placeholder-model',
    object: 'chat.completion.chunk',
    created: 1,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(finishReason && usage ? { usage } : {}),
  }
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function usageFor(input: number, output: number, reasoning = 0): Record<string, unknown> {
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(reasoning > 0 ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

function replyText(
  res: ServerResponse,
  text: string,
  options: {
    id?: string
    thinking?: string
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
  } = {},
): void {
  sendSseHeader(res)
  const id = options.id ?? 'chatcmpl-mock'
  const input = options.inputTokens ?? 80
  const output = options.outputTokens ?? Math.max(1, Math.ceil(text.length / 4))
  const reasoning = options.reasoningTokens ?? 0
  if (options.thinking) {
    sseChunk(res, id, { role: 'assistant', reasoning_content: options.thinking })
  }
  sseChunk(res, id, { role: 'assistant', ...(text ? { content: text } : {}) })
  sseChunk(res, id, {}, 'stop', usageFor(input, output, reasoning))
  res.end('data: [DONE]\n\n')
}

function replyToolCalls(
  res: ServerResponse,
  calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>,
  options: { inputTokens?: number; outputTokens?: number } = {},
): void {
  sendSseHeader(res)
  const id = 'chatcmpl-tools'
  sseChunk(res, id, {
    role: 'assistant',
    tool_calls: calls.map((call, index) => ({
      index,
      id: call.id,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    })),
  })
  sseChunk(res, id, {}, 'tool_calls', usageFor(options.inputTokens ?? 120, options.outputTokens ?? 30))
  res.end('data: [DONE]\n\n')
}

function replyError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ error: { message, type: 'mock_error' } }))
}

function isCompactionRequest(body: Record<string, unknown>): boolean {
  const text = bodyText(body)
  return text.includes('conversation to summarize') || text.includes('<previous-summary>')
}

const server = createServer(async (req, res) => {
  let raw = ''
  req.setEncoding('utf8')
  for await (const part of req) raw += part
  let body: Record<string, unknown> = {}
  try {
    body = JSON.parse(raw) as Record<string, unknown>
  } catch {
    body = {}
  }
  allBodies.push(body)

  if (isCompactionRequest(body)) {
    compactionRequests += 1
    replyText(res, '## Goal\n- 完成上下文压缩验收\n\n## Progress\n### Done\n- [x] 摘要已生成', {
      id: 'chatcmpl-summary',
      inputTokens: 500,
      outputTokens: 30,
    })
    return
  }

  const prompt = lastUserText(body)
  if (prompt.includes('普通对话')) {
    normalBodies.push({ marker: '普通对话', body })
    replyText(res, '普通回复内容', {
      id: 'chatcmpl-normal',
      thinking: '先确认一下用户的问题。',
      reasoningTokens: 5,
    })
    return
  }

  if (prompt.includes('连续工具')) {
    normalBodies.push({ marker: '连续工具', body })
    const messages = messagesOf(body)
    const lastUserIndex = messages.findLastIndex((message) => message.role === 'user')
    const toolCount = messages.slice(lastUserIndex + 1).filter((message) => message.role === 'tool').length
    if (toolCount === 0) {
      replyToolCalls(res, [
        { id: 'call_seq_1', name: 'read', arguments: { path: 'sample.txt' } },
      ])
    } else if (toolCount === 1) {
      replyToolCalls(res, [
        { id: 'call_seq_2', name: 'read', arguments: { path: 'other.txt' } },
      ])
    } else {
      replyText(res, '连续工具完成')
    }
    return
  }

  if (prompt.includes('并行工具')) {
    normalBodies.push({ marker: '并行工具', body })
    const messages = messagesOf(body)
    const lastUserIndex = messages.findLastIndex((message) => message.role === 'user')
    const toolCount = messages.slice(lastUserIndex + 1).filter((message) => message.role === 'tool').length
    if (toolCount === 0) {
      replyToolCalls(res, [
        { id: 'call_par_1', name: 'read', arguments: { path: 'sample.txt' } },
        { id: 'call_par_2', name: 'read', arguments: { path: 'other.txt' } },
      ])
    } else {
      replyText(res, '并行工具完成')
    }
    return
  }

  if (prompt.includes('请求重试')) {
    if (retryAttempts === 0) {
      retryAttempts += 1
      replyError(res, 500, 'mock transient failure')
      return
    }
    normalBodies.push({ marker: '请求重试', body })
    replyText(res, '重试后成功')
    return
  }

  if (prompt.includes('请求失败')) {
    replyError(res, 400, 'mock invalid request failure')
    return
  }

  if (prompt.includes('用户停止')) {
    sendSseHeader(res)
    sseChunk(res, 'chatcmpl-stop', { role: 'assistant', content: '正在慢速回复' })
    let count = 0
    stopStreamTimer = setInterval(() => {
      if (res.destroyed || res.writableEnded) return
      count += 1
      sseChunk(res, 'chatcmpl-stop', { content: '…' })
      if (count > 80) {
        if (stopStreamTimer) clearInterval(stopStreamTimer)
        sseChunk(res, 'chatcmpl-stop', {}, 'stop', usageFor(80, 20))
        res.end('data: [DONE]\n\n')
      }
    }, 100)
    req.on('close', () => {
      if (stopStreamTimer) clearInterval(stopStreamTimer)
      stopStreamTimer = undefined
    })
    res.on('close', () => {
      if (stopStreamTimer) clearInterval(stopStreamTimer)
      stopStreamTimer = undefined
    })
    return
  }

  if (prompt.includes('上下文压缩')) {
    normalBodies.push({ marker: '上下文压缩', body })
    replyText(res, '准备压缩上下文', {
      id: 'chatcmpl-compact',
      inputTokens: 127_500,
      outputTokens: 5,
    })
    return
  }

  if (prompt.includes('提示词来源')) {
    normalBodies.push({ marker: '提示词来源', body })
    replyText(res, '来源确认')
    return
  }

  if (prompt.includes('敏感信息')) {
    normalBodies.push({ marker: '敏感信息', body })
    replyText(res, '敏感信息已处理')
    return
  }

  replyText(res, '默认回复')
})

function textOfPromptMarker(body: Record<string, unknown>, marker: string): boolean {
  return lastUserText(body).includes(marker)
}

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
if (!address || typeof address === 'string') throw new Error('本地模拟渠道启动失败')
const serverUrl = `http://127.0.0.1:${address.port}`

const harness = prepareHarness({
  prefix: 'timeline',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: {
    'AGENTS.md': '项目规则：回答保持简洁。\n',
    'sample.txt': 'sample content for timeline tool\n',
    'other.txt': 'other content for parallel tool\n',
  },
})
harness.env.NIOMA_DEV = '1'
applyMockChannel(harness.home, serverUrl)
mkdirSync(join(harness.home, 'pi'), { recursive: true })
writeFileSync(
  join(harness.home, 'pi', 'settings.json'),
  JSON.stringify({
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 60 },
    compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 50 },
  }),
)

async function sendAndWait(page: Page, text: string): Promise<void> {
  const before = await page.locator('.message.assistant').count()
  await page.locator('.composer textarea').fill(text)
  await page.locator('.composer-send').click()
  await page.locator('.message.assistant').nth(before).waitFor({ timeout: 20_000 })
  await waitForIdle(page)
}

async function lastTimeline(page: Page): Promise<{
  turnId: string
  timeline: Record<string, unknown>
}> {
  const assistant = page.locator('.message.assistant').last()
  const turnId = await assistant.getAttribute('data-turn-id')
  if (!turnId) throw new Error('最后一条助手消息缺少 turnId')
  const timeline = await page.evaluate(
    async ({ sessionId, runId }) => {
      const api = (window as unknown as { nioma: { agent?: { getExecutionTimeline?: Function } } })
        .nioma.agent?.getExecutionTimeline
      if (!api) throw new Error('getExecutionTimeline 不可用')
      return await api(sessionId, runId)
    },
    { sessionId, runId: turnId },
  )
  return { turnId, timeline: timeline as Record<string, unknown> }
}

async function openDetails(page: Page): Promise<void> {
  const button = page.locator('.message.assistant').last().locator('.execution-details-entry')
  await button.click()
  const drawer = page.getByRole('dialog', { name: /执行详情/ })
  await drawer.waitFor({ timeout: 5000 })
  // 默认简洁视图；验收需要查看模型请求与详情时切到详细视图。
  await drawer.getByRole('button', { name: '详细视图' }).click()
}

async function closeDetails(page: Page): Promise<void> {
  const drawer = page.getByRole('dialog', { name: /执行详情/ })
  if (await drawer.count()) {
    await drawer.getByRole('button', { name: '关闭' }).click()
    await drawer.waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined)
  }
}

function assertEventKinds(timeline: Record<string, unknown>, expected: string[]): void {
  const events = Array.isArray(timeline.events) ? (timeline.events as Array<{ kind: string }>) : []
  const kinds = new Set(events.map((event) => event.kind))
  for (const kind of expected) {
    if (!kinds.has(kind)) throw new Error(`时间线缺少事件 ${kind}，实际：${[...kinds].join(',')}`)
  }
}

async function checkDevMode(): Promise<void> {
  const { app, page } = await harness.launch()
  try {
    // 1. 普通对话 + 思考内容 + 请求体一致性 + 界面入口
    await sendAndWait(page, '普通对话：请回答')
    const normal = await lastTimeline(page)
    const normalTimeline = normal.timeline as {
      status?: string
      summary?: { modelRequests?: number; totalTokens?: number }
      events?: Array<{ kind: string; status: string }>
      requests?: Array<{ id: number; status: string }>
    }
    if (normalTimeline.status !== 'done') throw new Error(`普通对话状态异常：${normalTimeline.status}`)
    assertEventKinds(normal.timeline as Record<string, unknown>, [
      'user_input',
      'context_build',
      'system_prompt',
      'model_request',
      'model_response',
      'thinking',
      'run_end',
    ])
    if (normalTimeline.summary?.modelRequests !== 1) {
      throw new Error(`普通对话模型请求次数异常：${JSON.stringify(normalTimeline.summary)}`)
    }

    await openDetails(page)
    const drawer = page.getByRole('dialog', { name: /执行详情/ })
    await drawer.locator('.exec-timeline .exec-event').first().waitFor({ timeout: 5000 })
    const timelineText = await drawer.innerText()
    for (const label of ['用户输入', '上下文构建', '系统提示词组装', '模型请求', '模型回复', '本轮执行结束']) {
      if (!timelineText.includes(label)) throw new Error(`时间线界面缺少「${label}」：${timelineText.slice(0, 500)}`)
    }
    // 筛选与搜索
    const search = drawer.getByRole('searchbox', { name: '搜索执行事件' })
    await search.fill('模型请求')
    await page.waitForTimeout(150)
    const filteredCount = await drawer.locator('.exec-timeline .exec-event').count()
    if (filteredCount < 1) throw new Error('搜索模型请求后没有匹配事件')
    await search.fill('')
    // 展开一个事件并读取详情
    const firstExpandable = drawer.locator('.exec-event-head').first()
    await firstExpandable.click()
    await drawer.locator('.exec-event-detail .exec-pre').first().waitFor({ timeout: 5000 })
    await drawer.getByRole('button', { name: '全部展开' }).click()
    await drawer.locator('.exec-event-detail').first().waitFor({ timeout: 5000 })
    await drawer.getByRole('button', { name: '全部收起' }).click()
    await drawer.getByRole('button', { name: '定位最新事件' }).click()

    // 模型请求详情：元信息、视图、原始 JSON 与实际请求体一致
    await drawer.getByRole('tab', { name: /模型请求/ }).click()
    await drawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    const metaText = await drawer.locator('.exec-meta-grid').innerText()
    for (const label of ['渠道 / 模型', '请求时间', '首 Token 延迟', '生成耗时', '输出速度', '输入 Token', '思考 Token', '上下文', '费用']) {
      if (!metaText.includes(label)) throw new Error(`请求详情缺少「${label}」`)
    }
    await drawer.getByRole('tab', { name: '消息' }).click()
    await drawer.locator('.exec-prompt-block').first().waitFor({ timeout: 5000 })
    await drawer.getByRole('tab', { name: '工具' }).click()
    await drawer.locator('.exec-request-view .exec-pre').waitFor({ timeout: 5000 })
    const toolsView = await drawer.locator('.exec-request-view .exec-pre').innerText()
    if (!toolsView.includes('read')) throw new Error('工具视图缺少工具定义')
    await drawer.getByRole('tab', { name: '参数' }).click()
    await drawer.locator('.exec-request-view .exec-pre').waitFor({ timeout: 5000 })
    const paramsView = await drawer.locator('.exec-request-view .exec-pre').innerText()
    if (!paramsView.includes('temperature') && !paramsView.includes('max_tokens') && !paramsView.includes('model')) {
      throw new Error(`参数视图缺少实际请求字段：${paramsView.slice(0, 200)}`)
    }
    await drawer.getByRole('tab', { name: '响应' }).click()
    await drawer.locator('.exec-request-view .exec-pre').waitFor({ timeout: 5000 })
    const responseView = await drawer.locator('.exec-request-view .exec-pre').innerText()
    if (!responseView.includes('普通回复内容')) throw new Error('响应视图缺少模型回复')
    await drawer.getByRole('tab', { name: '来源' }).click()
    await drawer.locator('.exec-source-list').waitFor({ timeout: 5000 })
    const sourcesText = await drawer.innerText()
    for (const label of ['Nioma 系统基础提示词', 'AGENTS.md 等项目规则', 'MCP 与工具定义', '当前用户输入', '估算']) {
      if (!sourcesText.includes(label)) throw new Error(`来源分析缺少「${label}」`)
    }
    await drawer.getByRole('tab', { name: '原始 JSON' }).click()
    await drawer.locator('.exec-request-view .exec-pre').waitFor({ timeout: 5000 })
    const rawText = await drawer.locator('.exec-request-view .exec-pre').innerText()
    const normalBody = normalBodies.find((item) => item.marker === '普通对话')?.body
    if (!normalBody) throw new Error('模拟渠道没有收到普通对话请求')
    if (!isDeepStrictEqual(JSON.parse(rawText), normalBody)) {
      throw new Error('执行详情中的请求体与本地模拟渠道实际收到的 JSON 不一致')
    }
    await closeDetails(page)

    // 2. 连续多次工具调用 + 提示词来源与相邻请求差异
    await sendAndWait(page, '连续工具：依次读取两个文件')
    const seq = await lastTimeline(page)
    const seqTimeline = seq.timeline as {
      summary?: { modelRequests?: number; toolCalls?: number }
      events?: Array<{ id: string; kind: string }>
      requests?: Array<{ id: number; status: string }>
    }
    if (seqTimeline.summary?.toolCalls !== 2 || seqTimeline.summary?.modelRequests !== 3) {
      throw new Error(`连续工具统计异常：${JSON.stringify(seqTimeline.summary)}`)
    }
    assertEventKinds(seq.timeline as Record<string, unknown>, ['tool_call', 'model_request', 'model_response', 'run_end'])
    await openDetails(page)
    const seqDrawer = page.getByRole('dialog', { name: /执行详情/ })
    await seqDrawer.getByRole('tab', { name: /模型请求/ }).click()
    await seqDrawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    await seqDrawer.getByRole('tab', { name: '来源' }).click()
    await seqDrawer.locator('.exec-source-list').waitFor({ timeout: 5000 })
    await seqDrawer.getByRole('tab', { name: '对比' }).click()
    await seqDrawer.locator('.exec-diff-body').waitFor({ timeout: 5000 })
    const diffText = await seqDrawer.locator('.exec-diff-body').innerText()
    for (const label of ['消息变化', '本次新增内容及 Token 估算', '上下文 Token', '缓存命中率']) {
      if (!diffText.includes(label)) throw new Error(`请求对比缺少「${label}」`)
    }
    const onlyChangesSwitch = seqDrawer.getByRole('switch', { name: '只看变化' })
    if ((await onlyChangesSwitch.getAttribute('aria-checked')) !== 'true') {
      throw new Error('对比默认应只看变化')
    }
    await seqDrawer.locator('.exec-diff-toggles label').filter({ hasText: '只看变化' }).click()
    await seqDrawer.locator('.exec-diff-toggles label').filter({ hasText: '展开完整内容' }).click()
    await seqDrawer.locator('.exec-diff-pre').first().waitFor({ timeout: 5000 })
    await seqDrawer.getByRole('button', { name: '复制差异' }).click()
    await closeDetails(page)

    // 3. 并行工具调用
    await sendAndWait(page, '并行工具：同时读取两个文件')
    const parallel = await lastTimeline(page)
    const parallelTimeline = parallel.timeline as {
      summary?: { toolCalls?: number; totalDurationMs?: number }
      events?: Array<{ kind: string; parallel?: boolean; durationMs?: number; toolCallId?: string }>
    }
    if (parallelTimeline.summary?.toolCalls !== 2) {
      throw new Error(`并行工具计数异常：${JSON.stringify(parallelTimeline.summary)}`)
    }
    const parallelTools = (parallelTimeline.events ?? []).filter((event) => event.kind === 'tool_call')
    if (parallelTools.length !== 2 || !parallelTools.every((event) => event.parallel === true)) {
      throw new Error(`并行工具事件缺少并行标记：${JSON.stringify(parallelTools)}`)
    }
    const parallelDuration = parallelTimeline.summary?.totalDurationMs ?? 0
    const sumToolDurations = parallelTools.reduce((sum, event) => sum + (event.durationMs ?? 0), 0)
    if (sumToolDurations > 0 && parallelDuration < sumToolDurations) {
      throw new Error(`总耗时不应小于并行工具累计耗时：run=${parallelDuration}, tools=${sumToolDurations}`)
    }
    await openDetails(page)
    const parallelDrawer = page.getByRole('dialog', { name: /执行详情/ })
    await parallelDrawer.locator('.exec-event[data-event-kind="tool_call"]').first().waitFor({ timeout: 5000 })
    if ((await parallelDrawer.locator('.exec-event[data-event-kind="tool_call"]').count()) !== 2) {
      throw new Error('界面上并行工具事件数量不正确')
    }
    await closeDetails(page)

    // 4. 请求失败及重试
    await sendAndWait(page, '请求重试：第一次失败第二次成功')
    const retry = await lastTimeline(page)
    const retryTimeline = retry.timeline as {
      status?: string
      requests?: Array<{ id: number; status: string }>
      events?: Array<{ kind: string; status: string }>
    }
    if (retryTimeline.status !== 'done') throw new Error(`重试后状态应完成：${retryTimeline.status}`)
    assertEventKinds(retry.timeline as Record<string, unknown>, ['retry', 'model_request', 'model_response', 'run_end'])
    if ((retryTimeline.requests ?? []).length < 2) {
      throw new Error(`重试应记录多次模型请求：${JSON.stringify(retryTimeline.requests)}`)
    }
    if ((retryTimeline.requests ?? [])[0]?.status !== 'error') {
      throw new Error(`首次失败请求状态应为 error：${JSON.stringify(retryTimeline.requests)}`)
    }
    if ((retryTimeline.requests ?? []).at(-1)?.status !== 'ok') {
      throw new Error(`重试请求状态应为 ok：${JSON.stringify(retryTimeline.requests)}`)
    }
    await openDetails(page)
    const retryDrawer = page.getByRole('dialog', { name: /执行详情/ })
    await retryDrawer.locator('.exec-event[data-event-kind="retry"]').first().waitFor({ timeout: 5000 })
    await closeDetails(page)

    await sendAndWait(page, '请求失败：不可重试错误')
    const failed = await lastTimeline(page)
    const failedTimeline = failed.timeline as {
      status?: string
      events?: Array<{ kind: string }>
      requests?: Array<{ status: string }>
    }
    if (failedTimeline.status !== 'failed') throw new Error(`请求失败轮次状态异常：${failedTimeline.status}`)
    assertEventKinds(failed.timeline as Record<string, unknown>, ['error', 'run_end'])
    if ((failedTimeline.requests ?? [])[0]?.status !== 'error') {
      throw new Error('失败请求状态未标记为 error')
    }

    // 5. 用户停止执行
    const beforeStop = await page.locator('.message.assistant').count()
    await page.locator('.composer textarea').fill('用户停止：慢慢回复')
    await page.locator('.composer-send').click()
    await page.locator('.message.assistant').nth(beforeStop).waitFor({ timeout: 10_000 })
    await page.locator('.message.assistant').last().filter({ hasText: '正在慢速回复' }).waitFor({ timeout: 10_000 })
    await page.locator('.composer-stop').click()
    await waitForIdle(page)
    const stopped = await lastTimeline(page)
    const stoppedTimeline = stopped.timeline as {
      status?: string
      events?: Array<{ kind: string }>
    }
    if (stoppedTimeline.status !== 'stopped') throw new Error(`停止后状态应为 stopped：${stoppedTimeline.status}`)
    assertEventKinds(stopped.timeline as Record<string, unknown>, ['cancel', 'run_end'])
    const cancelEnd = (stoppedTimeline.events ?? []).find((event) => event.kind === 'run_end') as
      | { status?: string }
      | undefined
    if (cancelEnd?.status !== 'stopped') throw new Error('停止后的本轮结束事件状态应 stopped')

    // 6. 上下文压缩
    await sendAndWait(page, '上下文压缩：触发自动压缩')
    const compact = await lastTimeline(page)
    const compactTimeline = compact.timeline as {
      status?: string
      events?: Array<{ kind: string; status: string; summary: string }>
      summary?: { totalTokens?: number }
    }
    if (compactTimeline.status !== 'done') throw new Error(`压缩轮次状态异常：${compactTimeline.status}`)
    const compactEvents = (compactTimeline.events ?? []).filter((event) => event.kind === 'compaction')
    if (compactEvents.length === 0 || compactEvents.some((event) => event.status === 'running')) {
      throw new Error(`上下文压缩事件缺失或未闭合：${JSON.stringify({ events: compactTimeline.events, requests: compactTimeline.requests })}`)
    }
    if (!compactEvents.some((event) => event.summary.includes('压缩前'))) {
      throw new Error(`压缩事件缺少前后 Token：${JSON.stringify(compactEvents)}`)
    }
    if (compactionRequests === 0) throw new Error('模拟渠道未收到压缩摘要请求')
    await openDetails(page)
    const compactDrawer = page.getByRole('dialog', { name: /执行详情/ })
    await compactDrawer.locator('.exec-event[data-event-kind="compaction"]').waitFor({ timeout: 5000 })
    await closeDetails(page)

    // 7. 敏感字段脱敏（请求体真实包含敏感串，查看器不得展示）
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789'
    await sendAndWait(
      page,
      `敏感信息：Authorization: Bearer ${secret}\nCookie: sid=secret-cookie-value\n用户任务：测试脱敏`,
    )
    const sensitiveBody = normalBodies.find((item) => item.marker === '敏感信息')?.body
    if (!sensitiveBody || !JSON.stringify(sensitiveBody).includes(secret)) {
      throw new Error('模拟渠道收到的实际请求体应包含原始敏感串，才能验证查看器脱敏')
    }
    await openDetails(page)
    const sensitiveDrawer = page.getByRole('dialog', { name: /执行详情/ })
    const sensitiveTimelineText = await sensitiveDrawer.innerText()
    if (sensitiveTimelineText.includes(secret) || sensitiveTimelineText.includes('secret-cookie-value')) {
      throw new Error('执行详情时间线泄露了敏感凭据')
    }
    await sensitiveDrawer.getByRole('tab', { name: /模型请求/ }).click()
    await sensitiveDrawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    await sensitiveDrawer.getByRole('tab', { name: '原始 JSON' }).click()
    await sensitiveDrawer.locator('.exec-request-view .exec-pre').waitFor({ timeout: 5000 })
    const sensitiveRaw = await sensitiveDrawer.locator('.exec-request-view .exec-pre').innerText()
    if (sensitiveRaw.includes(secret) || sensitiveRaw.includes('secret-cookie-value')) {
      throw new Error('原始 JSON 视图泄露了敏感凭据')
    }
    if (!sensitiveRaw.includes('[已隐藏凭据]')) {
      throw new Error('原始 JSON 视图应明确显示脱敏占位')
    }
    await closeDetails(page)

    // 8. 提示词来源确认（独立轮次）
    await sendAndWait(page, '提示词来源：确认来源拆分')
    const sourceTurn = await lastTimeline(page)
    assertEventKinds(sourceTurn.timeline as Record<string, unknown>, ['system_prompt', 'model_request', 'run_end'])
    await openDetails(page)
    const sourceDrawer = page.getByRole('dialog', { name: /执行详情/ })
    await sourceDrawer.getByRole('tab', { name: /模型请求/ }).click()
    await sourceDrawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    await sourceDrawer.getByRole('tab', { name: '来源' }).click()
    await sourceDrawer.locator('.exec-source-list').waitFor({ timeout: 5000 })
    const sourceRows = await sourceDrawer.locator('.exec-source-row').count()
    if (sourceRows < 5) throw new Error(`提示词来源拆分过少：${sourceRows}`)
    await closeDetails(page)

    console.log('开发模式执行详情验收通过：普通对话 / 连续工具 / 并行工具 / 失败重试 / 停止 / 压缩 / 来源差异 / 请求体一致 / 脱敏')
  } finally {
    if (stopStreamTimer) clearInterval(stopStreamTimer)
    await app.close()
  }
}

async function checkNonDevMode(): Promise<void> {
  const harness2 = prepareHarness({
    prefix: 'timeline-nodev',
    noCredentials: true,
    ready: { selector: '.composer-send' },
    projectFiles: { 'sample.txt': 'sample' },
  })
  // 明确以正式模式启动（即便调用方 shell 里带着 NIOMA_DEV）。
  delete harness2.env.NIOMA_DEV
  applyMockChannel(harness2.home, serverUrl)
  const { app, page } = await harness2.launch()
  try {
    await sendAndWait(page, '普通对话：非开发模式')
    if ((await page.locator('.execution-details-entry').count()) === 0) {
      throw new Error('正式模式应在每轮助手消息底部暴露「执行详情」入口')
    }
    const runInfo = await page.evaluate(() => {
      const agent = (window as unknown as { nioma: { agent?: Record<string, unknown> } }).nioma.agent ?? {}
      return {
        hasTimeline: typeof agent.getExecutionTimeline === 'function',
        hasSettings: typeof agent.getExecutionRecordSettings === 'function',
        hasInspectPrompt: typeof agent.inspectPrompt === 'function',
      }
    })
    if (!runInfo.hasTimeline || !runInfo.hasSettings) {
      throw new Error(`正式模式应暴露执行记录接口：${JSON.stringify(runInfo)}`)
    }
    if (runInfo.hasInspectPrompt) {
      throw new Error('inspectPrompt 仍应只在开发模式暴露')
    }
    const settings = await page.evaluate(async () => {
      const agent = (window as unknown as { nioma: { agent: { getExecutionRecordSettings: () => Promise<Record<string, unknown>> } } }).nioma.agent
      return await agent.getExecutionRecordSettings()
    })
    if (
      settings.recordTimeline !== true ||
      settings.saveRequestBodies !== false ||
      settings.saveResponseBodies !== false ||
      settings.saveToolDetails !== false ||
      settings.redactSensitive !== true ||
      settings.retentionDays !== 7
    ) {
      throw new Error(`正式模式默认执行记录配置不符合预期：${JSON.stringify(settings)}`)
    }
    await openDetails(page)
    const drawer = page.getByRole('dialog', { name: /执行详情/ })
    await drawer.locator('.exec-timeline .exec-event').first().waitFor({ timeout: 5000 })
    const timelineText = await drawer.innerText()
    if (!timelineText.includes('模型请求') || !timelineText.includes('本轮执行结束')) {
      throw new Error(`正式模式时间线缺少步骤摘要：${timelineText.slice(0, 500)}`)
    }
    await drawer.getByRole('tab', { name: /模型请求/ }).click()
    await drawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    await drawer.getByRole('tab', { name: '消息' }).click()
    await drawer.locator('.exec-request-view').waitFor({ timeout: 5000 })
    const requestViewText = await drawer.locator('.exec-request-view').innerText()
    if (!requestViewText.includes('未开启「保存模型请求正文」')) {
      throw new Error(`正式模式默认未记录请求正文时应给出清晰原因：${requestViewText}`)
    }
    if (requestViewText.includes('普通对话：非开发模式')) {
      throw new Error('正式模式默认不应保存模型请求正文')
    }
    console.log('正式模式执行详情入口、默认最小采集与接口暴露验收通过')
  } finally {
    await app.close()
    harness2.cleanup()
  }
}

try {
  await checkDevMode()
  await checkNonDevMode()
  // 确认关键测试用的请求数据确实来自模拟渠道
  if (!normalBodies.some((item) => textOfPromptMarker(item.body, '普通对话'))) {
    throw new Error('模拟渠道未记录普通对话请求')
  }
} finally {
  if (stopStreamTimer) clearInterval(stopStreamTimer)
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  harness.cleanup()
}
