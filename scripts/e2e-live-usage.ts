/** 本地模型在第二次请求中暂停，用真实 Electron 面板验证流式估计与最终校准。 */
import { isDeepStrictEqual } from 'node:util'
import { createServer } from 'node:http'
import { prepareHarness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'

const harness = prepareHarness({
  prefix: 'live-usage', noCredentials: true, ready: { selector: '.composer-send' },
  projectFiles: { 'sample.txt': 'sample text for the tool' },
})
let release!: () => void
const gate = new Promise<void>(resolve => { release = resolve })
const bodies: unknown[] = []
let calls = 0
const server = createServer(async (req, res) => {
  let body = ''
  req.setEncoding('utf8')
  for await (const part of req) body += part
  bodies.push(JSON.parse(body))
  const first = ++calls === 1
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: object, finish_reason: string | null = null) => {
    res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + calls, model: 'placeholder-model', object: 'chat.completion.chunk', created: 1,
      choices: [{ index: 0, delta, finish_reason }],
      ...(finish_reason ? { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
        completion_tokens_details: { reasoning_tokens: 7 } } } : {}),
    }) + '\n\n')
  }
  if (first) {
    chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_read', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) } }] })
  } else {
    chunk({ role: 'assistant', content: '正在回复' })
    await gate
  }
  chunk({}, first ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
})
try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地渠道启动失败')
  applyMockChannel(harness.home, 'http://127.0.0.1:' + address.port)
  const { app, page } = await harness.launch()
  try {
    await page.locator('.composer textarea').fill('读取 sample.txt')
    await page.locator('.composer-send').click()
    await page.locator('.message.assistant').filter({ hasText: '正在回复' }).waitFor({ timeout: 15000 })
    await page.locator('.context-meter-trigger').hover()
    const panel = page.locator('.context-pop')
    await panel.filter({ hasText: '工具返回' }).waitFor({ timeout: 3000 })
    const live = await panel.innerText()
    if (!/实时/.test(live) || !/思考输出\s*7/.test(live) || !/工具调用/.test(live) || !/本轮合计（预估）/.test(live)) throw new Error(live)
    release()
    await page.locator('.composer-send').waitFor({ timeout: 10000 })
    await page.locator('.context-meter-trigger').hover()
    const settled = await panel.innerText()
    if (calls !== 2 || !/本轮合计\s*240/.test(settled) || !/思考输出\s*14/.test(settled) || !/工具返回/.test(settled)) throw new Error(settled)
    console.log('实时用量与最终统计通过')
    const inspect = page.locator('.execution-details-entry')
    if (process.env.NIOMA_DEV === '1') {
      await inspect.last().click({ timeout: 3000 })
      const drawer = page.getByRole('dialog', { name: /执行详情/ })
      await drawer.locator('.exec-timeline').waitFor({ timeout: 5000 })
      await drawer.getByRole('tab', { name: /模型请求/ }).click()
      await drawer.locator('.exec-meta-grid').waitFor({ timeout: 5000 })
      await drawer.getByRole('combobox', { name: '选择模型请求' }).click()
      await page.getByRole('option', { name: /第 1 次/ }).click({ timeout: 3000 })
      await drawer.getByRole('tab', { name: '原始 JSON' }).click()
      const json = drawer.locator('.exec-request-view .exec-pre')
      await json.filter({ hasText: '读取 sample.txt' }).waitFor({ timeout: 5000 })
      if (!isDeepStrictEqual(JSON.parse(await json.innerText()), bodies[0])) throw new Error('首轮请求体与渠道收到的内容不一致')
      await drawer.getByRole('combobox', { name: '选择模型请求' }).click()
      await page.getByRole('option', { name: /第 2 次/ }).click({ timeout: 3000 })
      await json.filter({ hasText: 'sample text for the tool' }).waitFor({ timeout: 5000 })
      if (!isDeepStrictEqual(JSON.parse(await json.innerText()), bodies[1])) throw new Error('工具返回后的请求体不一致')
      console.log('两次请求均与本地模型收到的 JSON 一致')
    } else if (
      (await inspect.count()) ||
      (await page.evaluate(() => {
        const agent = (window as unknown as { nioma: { agent?: Record<string, unknown> } }).nioma.agent ?? {}
        return typeof agent.inspectPrompt === 'function' || typeof agent.getExecutionTimeline === 'function'
      }))
    ) {
      throw new Error('非开发模式不应暴露执行详情入口与接口')
    }
  } finally {
    release()
    await app.close()
  }
} finally {
  server.close()
  harness.cleanup()
}
