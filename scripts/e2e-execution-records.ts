/**
 * 正式模式执行记录端到端验收：本地模拟模型 + 真实 Electron。
 *
 * 覆盖：正式入口默认可用、默认最小化采集与隐私、设置页 UI 开关与隐私确认、
 * 开启详细正文后的加密持久化与脱敏、应用重启历史恢复、导出内容安全、
 * 清除正文保留统计、单轮删除、会话删除与项目删除联动。
 */
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { prepareHarness, waitForIdle } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import type { Page } from 'playwright'

const sessionId = 'default'
const requestBodies: Array<Record<string, unknown>> = []
const SECRET = 'sk-formalsecret0123456789abcdefghijklmnop'
const TOOL_SECRET = 'sk-toolsecret0123456789abcdefghijklmnop'

function messagesOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  return Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
}

function lastUserText(body: Record<string, unknown>): string {
  const messages = messagesOf(body)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    const content = message.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '',
        )
        .join('\n')
    }
  }
  return ''
}

function sseChunk(
  res: ServerResponse,
  id: string,
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: Record<string, unknown>,
): void {
  res.write(
    `data: ${JSON.stringify({
      id,
      model: 'placeholder-model',
      object: 'chat.completion.chunk',
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...(finishReason && usage ? { usage } : {}),
    })}\n\n`,
  )
}

function usageFor(input: number, output: number): Record<string, unknown> {
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}

function replyText(res: ServerResponse, text: string, thinking?: string): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  if (thinking) sseChunk(res, 'chatcmpl-records', { role: 'assistant', reasoning_content: thinking })
  sseChunk(res, 'chatcmpl-records', { role: 'assistant', content: text })
  sseChunk(res, 'chatcmpl-records', {}, 'stop', usageFor(90, 20))
  res.end('data: [DONE]\n\n')
}

function replyToolCall(res: ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  })
  sseChunk(res, 'chatcmpl-tool', {
    role: 'assistant',
    tool_calls: [
      {
        index: 0,
        id: 'call_formal_read',
        type: 'function',
        function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) },
      },
    ],
  })
  sseChunk(res, 'chatcmpl-tool', {}, 'tool_calls', usageFor(100, 15))
  res.end('data: [DONE]\n\n')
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
  requestBodies.push(body)
  const prompt = lastUserText(body)
  if (prompt.includes('工具记录')) {
    const messages = messagesOf(body)
    const lastUser = messages.findLastIndex((message) => message.role === 'user')
    const toolCount = messages.slice(lastUser + 1).filter((message) => message.role === 'tool').length
    if (toolCount === 0) replyToolCall(res)
    else replyText(res, '工具执行完成 FORMAL-TOOL-RESPONSE', '工具结果已返回 FORMAL-THINKING')
    return
  }
  replyText(res, '正式回复 FORMAL-RESPONSE-MARKER', '先确认用户请求 FORMAL-THINKING')
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
if (!address || typeof address === 'string') throw new Error('本地模拟渠道启动失败')
const serverUrl = `http://127.0.0.1:${address.port}`

const harness = prepareHarness({
  prefix: 'exec-records',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: {
    'sample.txt': '文件内容 FORMAL-FILE-MARKER',
  },
})
// 正式模式：明确不设置 NIOMA_DEV。
delete harness.env.NIOMA_DEV
applyMockChannel(harness.home, serverUrl)

async function sendAndWait(page: Page, text: string): Promise<string> {
  const before = await page.locator('.message.assistant').count()
  await page.locator('.composer textarea').fill(text)
  await page.locator('.composer-send').click()
  await page.locator('.message.assistant').nth(before).waitFor({ timeout: 20_000 })
  await waitForIdle(page)
  const turnId = await page.locator('.message.assistant').last().getAttribute('data-turn-id')
  if (!turnId) throw new Error('最后一条助手消息缺少 turnId')
  return turnId
}

async function openDetails(page: Page, turnId?: string): Promise<void> {
  if (turnId) {
    const msg = page.locator(`.message.assistant[data-turn-id="${turnId}"]`)
    await msg.locator('.execution-details-entry').click()
  } else {
    await page.locator('.message.assistant').last().locator('.execution-details-entry').click()
  }
  await page.getByRole('dialog', { name: /执行详情/ }).waitFor({ timeout: 5000 })
}

async function closeDetails(page: Page): Promise<void> {
  const drawer = page.getByRole('dialog', { name: /执行详情/ })
  if (await drawer.count()) {
    await drawer.getByRole('button', { name: '关闭' }).click()
    await drawer.waitFor({ state: 'detached', timeout: 3000 }).catch(() => undefined)
  }
}

async function openExecutionSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: '设置' }).click()
  await page.locator('.settings-page').waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: '执行记录', exact: true }).click()
  await page.getByRole('heading', { name: '执行记录' }).waitFor({ timeout: 5000 })
}

async function leaveSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: /返回对话/ }).click()
  await page.locator('.chat').waitFor({ timeout: 5000 })
}

async function clickSwitch(page: Page, name: string): Promise<void> {
  const control = page.getByRole('switch', { name })
  // Switch 的原生输入在视觉上隐藏，真实用户点击的是它的 label / 轨道。
  await control.locator('xpath=..').click()
}

async function api<T>(page: Page, fn: string, args: unknown[] = []): Promise<T> {
  return await page.evaluate(
    async ({ fn: fnName, args: fnArgs }) => {
      const agent = (window as unknown as { nioma: { agent: Record<string, (...a: unknown[]) => Promise<unknown>> } }).nioma.agent
      const method = agent[fnName]
      if (typeof method !== 'function') throw new Error(`接口不可用：${fnName}`)
      return await method(...fnArgs)
    },
    { fn, args },
  ) as T
}

const { app, page } = await harness.launch()
try {
  // 1. 默认最小化采集：入口可用、简洁视图、详细视图缺失原因说明。
  const turn1 = await sendAndWait(page, `普通正式对话：Authorization: Bearer ${SECRET} FORMAL-REQUEST-MARKER`)
  const snapshot1 = await api<Record<string, unknown>>(page, 'getExecutionTimeline', [sessionId, turn1])
  if (!snapshot1) throw new Error('正式模式应有执行记录快照')
  const record1 = snapshot1.record as Record<string, unknown>
  if (record1.requestBodies !== 'not_recorded' || record1.responseBodies !== 'not_recorded') {
    throw new Error(`正式版默认不应记录详细正文：${JSON.stringify(record1)}`)
  }
  if (JSON.stringify(snapshot1).includes(SECRET)) throw new Error('默认快照泄露了敏感凭据')
  const defaultRaw = await api<Record<string, unknown> | null>(page, 'getTimelineRequest', [sessionId, turn1, 1, 'messages'])
  if (defaultRaw?.omittedReason !== 'request_body_disabled') {
    throw new Error(`默认请求正文应明确标注未开启：${JSON.stringify(defaultRaw)}`)
  }
  await openDetails(page)
  const drawer1 = page.getByRole('dialog', { name: /执行详情/ })
  await drawer1.locator('.exec-timeline .exec-event').first().waitFor({ timeout: 5000 })
  if ((await drawer1.getByRole('tab', { name: /模型请求/ }).count()) !== 0) {
    throw new Error('简洁视图不应直接展示完整模型请求详情页签')
  }
  await drawer1.getByRole('button', { name: '详细视图' }).click()
  await drawer1.getByRole('tab', { name: /模型请求/ }).click()
  await drawer1.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
  await drawer1.getByRole('tab', { name: '消息' }).click()
  await drawer1.locator('.exec-request-view').waitFor({ timeout: 5000 })
  const reasonText = await drawer1.locator('.exec-request-view').innerText()
  if (!reasonText.includes('未开启「保存模型请求正文」')) {
    throw new Error(`未记录请求正文时缺少清晰原因：${reasonText}`)
  }
  if ((await drawer1.innerText()).includes(SECRET)) throw new Error('执行详情泄露了敏感凭据')
  await closeDetails(page)

  // 2. 设置页：默认值、依赖关系、隐私说明确认后开启详细记录。
  await openExecutionSettings(page)
  const switchTimeline = page.getByRole('switch', { name: '记录执行时间线' })
  const switchRequest = page.getByRole('switch', { name: '保存模型请求正文' })
  const switchResponse = page.getByRole('switch', { name: '保存模型响应正文' })
  const switchTool = page.getByRole('switch', { name: '保存工具详细输入输出' })
  const switchRedact = page.getByRole('switch', { name: '自动隐藏敏感信息' })
  if ((await switchTimeline.getAttribute('aria-checked')) !== 'true') throw new Error('默认应开启执行时间线')
  for (const sw of [switchRequest, switchResponse, switchTool]) {
    if ((await sw.getAttribute('aria-checked')) !== 'false') throw new Error('详细正文开关默认应关闭')
  }
  if ((await switchRedact.getAttribute('aria-checked')) !== 'true') throw new Error('默认应开启自动隐藏敏感信息')
  const panelText = await page.locator('.settings-content').innerText()
  for (const label of ['当前占用', '记录数量', '最早记录时间', '正文加密', '清理过期记录', '清除已保存正文', '清空全部记录']) {
    if (!panelText.includes(label)) throw new Error(`执行记录设置页缺少「${label}」`)
  }
  for (const [sw, name] of [
    [switchRequest, '保存模型请求正文'],
    [switchResponse, '保存模型响应正文'],
    [switchTool, '保存工具详细输入输出'],
  ] as const) {
    await clickSwitch(page, name)
    await page.getByRole('button', { name: '已了解并开启' }).click()
    await page.waitForFunction(
      (name) => {
        const element = document.querySelector(`[role="switch"][aria-label="${name}"]`)
        return element?.getAttribute('aria-checked') === 'true'
      },
      sw === switchRequest ? '保存模型请求正文' : sw === switchResponse ? '保存模型响应正文' : '保存工具详细输入输出',
    )
  }
  await leaveSettings(page)

  // 3. 开启详细正文后执行带工具的轮次：加密保存、查看及脱敏。
  const turn2 = await sendAndWait(page, `工具记录：请读取 sample.txt，Authorization: Bearer ${TOOL_SECRET}`)
  const raw2 = await api<Record<string, unknown> | null>(page, 'getTimelineRequest', [sessionId, turn2, 1, 'raw'])
  if (!raw2 || typeof raw2.text !== 'string') throw new Error('开启正文后应能查看请求原始 JSON')
  if (!raw2.text.includes('工具记录')) throw new Error('请求正文未包含本轮用户输入')
  if (raw2.text.includes(TOOL_SECRET)) throw new Error('请求正文泄露了凭据')
  if (!raw2.text.includes('[已隐藏凭据]')) throw new Error('请求正文应显示脱敏占位')
  const snapshot2 = await api<{ requests?: Array<{ id: number }> } | null>(page, 'getExecutionTimeline', [sessionId, turn2])
  const lastRequestId = snapshot2?.requests?.at(-1)?.id ?? 1
  const response2 = await api<Record<string, unknown> | null>(page, 'getTimelineRequest', [sessionId, turn2, lastRequestId, 'response'])
  if (!response2 || typeof response2.text !== 'string' || !response2.text.includes('FORMAL-TOOL-RESPONSE')) {
    throw new Error('开启响应正文后应能查看模型响应')
  }
  await openDetails(page, turn2)
  const drawer2 = page.getByRole('dialog', { name: /执行详情/ })
  await drawer2.getByRole('button', { name: '详细视图' }).click()
  await drawer2.locator('.exec-event[data-event-kind="tool_call"]').first().waitFor({ timeout: 5000 })
  await drawer2.locator('.exec-event[data-event-kind="tool_call"] .exec-event-head').first().click()
  await drawer2.locator('.exec-event-detail .exec-pre').first().waitFor({ timeout: 5000 })
  const toolDetailText = await drawer2.locator('.exec-event-detail').first().innerText()
  if (!toolDetailText.includes('FORMAL-FILE-MARKER')) {
    throw new Error(`工具详情应包含读取到的文件内容：${toolDetailText}`)
  }
  await closeDetails(page)

  // 4. 应用重启后从本地持久化恢复历史执行记录。
  await app.close()
  const relaunched = await harness.launch()
  const page2 = relaunched.page
  try {
    await openDetails(page2, turn2)
    const drawer3 = page2.getByRole('dialog', { name: /执行详情/ })
    await drawer3.getByRole('button', { name: '详细视图' }).click()
    await drawer3.getByRole('tab', { name: /模型请求/ }).click()
    await drawer3.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
    await drawer3.getByRole('tab', { name: '消息' }).click()
    await drawer3.locator('.exec-request-view').waitFor({ timeout: 5000 })
    const restoredText = await drawer3.locator('.exec-request-view').innerText()
    if (!restoredText.includes('工具记录')) throw new Error('重启后未能恢复执行记录正文')
    if (restoredText.includes(TOOL_SECRET)) throw new Error('重启恢复后泄露了凭据')
    await closeDetails(page2)

    const summaryExport = await api<{ content: string; filename: string }>(page2, 'exportExecutionRecord', [
      sessionId,
      turn2,
      { format: 'json', includeDetails: false },
    ])
    if (summaryExport.content.includes('FORMAL-FILE-MARKER') || summaryExport.content.includes(TOOL_SECRET)) {
      throw new Error('导出摘要不应包含详细正文或凭据')
    }
    const detailExport = await api<{ content: string }>(page2, 'exportExecutionRecord', [
      sessionId,
      turn2,
      { format: 'markdown', includeDetails: true },
    ])
    if (!detailExport.content.includes('工具记录')) throw new Error('导出详情应包含已记录正文')
    if (detailExport.content.includes(TOOL_SECRET)) throw new Error('导出详情泄露了凭据')
    if (!detailExport.content.includes('[已隐藏凭据]')) throw new Error('导出详情应保留脱敏占位')

    // 5. 设置页清除已保存正文：保留统计与事件摘要，并明确标注已清除。
    await openExecutionSettings(page2)
    await page2.getByRole('button', { name: '清除已保存正文' }).click()
    await page2.getByRole('button', { name: '清除正文' }).click()
    await page2.waitForTimeout(400)
    const afterClearText = await page2.locator('.settings-content').innerText()
    if (!afterClearText.includes('记录数量')) throw new Error('清除正文后仍应显示统计')
    await leaveSettings(page2)
    const clearedDetail = await api<Record<string, unknown> | null>(page2, 'getTimelineRequest', [
      sessionId,
      turn2,
      1,
      'messages',
    ])
    if (clearedDetail?.omittedReason !== 'purged') {
      throw new Error(`清除正文后应标注已清除：${JSON.stringify(clearedDetail)}`)
    }
    const stillSummary = await api<{ summary?: { totalTokens?: number } }>(page2, 'getExecutionTimeline', [sessionId, turn2])
    if (!stillSummary?.summary || stillSummary.summary.totalTokens === undefined) {
      throw new Error('清除正文后应保留统计信息')
    }

    // 6. 单轮记录删除：从界面删除并留下明确原因。
    await openDetails(page2, turn2)
    const drawer4 = page2.getByRole('dialog', { name: /执行详情/ })
    await drawer4.getByRole('button', { name: '删除本轮' }).click()
    await page2.getByRole('button', { name: '删除记录' }).click()
    await drawer4.waitFor({ state: 'detached', timeout: 5000 }).catch(() => undefined)
    const deletedStatus = await api<{ exists: boolean; reason?: string }>(page2, 'getExecutionRecordStatus', [
      sessionId,
      turn2,
    ])
    if (deletedStatus.exists !== false || deletedStatus.reason !== 'deleted') {
      throw new Error(`单轮删除后状态异常：${JSON.stringify(deletedStatus)}`)
    }

    // 7. 会话删除联动：删除会话后对应执行记录不可再读取。
    const turn3 = await sendAndWait(page2, '会话删除联动验证')
    const beforeDelete = await api<Record<string, unknown> | null>(page2, 'getExecutionTimeline', [sessionId, turn3])
    if (!beforeDelete) throw new Error('删除会话前应存在执行记录')
    await page2.evaluate(async () => {
      await (window as unknown as { nioma: { session: { remove: (id: string) => Promise<unknown> } } }).nioma.session.remove('default')
    })
    await page2.waitForTimeout(300)
    const afterSessionDelete = await api<{ exists: boolean; reason?: string }>(page2, 'getExecutionRecordStatus', [
      sessionId,
      turn3,
    ])
    if (afterSessionDelete.exists !== false || afterSessionDelete.reason !== 'deleted') {
      throw new Error(`删除会话未同步删除执行记录：${JSON.stringify(afterSessionDelete)}`)
    }

    // 8. 项目删除联动：在另一个新会话执行一轮后删除项目，记录同步删除。
    const projectId = 'exec-records-project'
    const runResult = await page2.evaluate(async (pid) => {
      const nioma = (window as unknown as {
        nioma: {
          session: { create: (input: Record<string, unknown>) => Promise<{ id: string }> }
          agent: { send: (input: string, sessionId: string) => Promise<{ runId?: string; cancelled?: boolean }> }
        }
      }).nioma
      const created = await nioma.session.create({ projectId: pid, mode: 'agent' })
      const sent = await nioma.agent.send('项目删除联动验证', created.id)
      if (!sent.runId) throw new Error('新会话发送失败')
      return { sessionId: created.id, runId: sent.runId }
    }, projectId)
    let ready = false
    for (let i = 0; i < 100; i += 1) {
      const snap = await api<{ status?: string } | null>(page2, 'getExecutionTimeline', [
        runResult.sessionId,
        runResult.runId,
      ])
      if (snap && snap.status && snap.status !== 'running') {
        ready = true
        break
      }
      await page2.waitForTimeout(200)
    }
    if (!ready) throw new Error('项目删除联动验证轮次未完成')
    await page2.evaluate(async (pid) => {
      await (window as unknown as { nioma: { projects: { remove: (id: string) => Promise<unknown> } } }).nioma.projects.remove(pid)
    }, projectId)
    await page2.waitForTimeout(400)
    const afterProjectDelete = await api<{ exists: boolean; reason?: string }>(page2, 'getExecutionRecordStatus', [
      runResult.sessionId,
      runResult.runId,
    ])
    if (afterProjectDelete.exists !== false || afterProjectDelete.reason !== 'deleted') {
      throw new Error(`删除项目未同步删除执行记录：${JSON.stringify(afterProjectDelete)}`)
    }

    console.log('正式模式执行记录验收通过：默认最小采集 / 设置页与隐私确认 / 加密持久化 / 重启恢复 / 导出脱敏 / 清理与删除联动')
  } finally {
    await relaunched.app.close()
  }
} finally {
  await app.close().catch(() => undefined)
  harness.cleanup()
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}
