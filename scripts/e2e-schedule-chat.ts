/** 用本地模拟渠道穿过真实调度器、工具过滤和导出链路，不读取用户凭据。 */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareHarness } from './lib/e2e-harness'

const harness = prepareHarness({ prefix: 'schedule-chat', noCredentials: true })
const answer = '测试日报正文'
let tools: string[] = []
const server = createServer(async (req, res) => {
  let body = ''
  for await (const part of req) body += part
  const payload = JSON.parse(body)
  tools = (payload.tools ?? []).map((tool: { function: { name: string } }) => tool.function.name)
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = { id: 'chatcmpl-test', model: 'test', object: 'chat.completion.chunk', created: 1 }
  for (const choice of [
    { index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null },
    { index: 0, delta: {}, finish_reason: 'stop' },
  ]) {
    res.write('data: ' + JSON.stringify({ ...chunk, choices: [choice] }) + '\n\n')
  }
  res.end('data: [DONE]\n\n')
})

try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('本地渠道启动失败')
  const { app, page } = await harness.launch()
  try {
    const id = await page.evaluate(async port => {
      const channel = await window.nioma.channels.save({
        provider: 'openai', label: '本地测试', models: ['test'], apiKey: 'test',
        baseUrl: 'http://127.0.0.1:' + port + '/v1',
      })
      const task = await window.nioma.schedule.create({
        title: '测试日报', prompt: '输出测试日报', channelId: channel.id, mode: 'chat', projectId: '',
        kind: 'interval', intervalMinutes: 60, output: 'workspace', filename: 'report.md',
      })
      const result = await window.nioma.schedule.runNow(task.id)
      if (result.status !== 'started') throw new Error(result.note)
      return task.id
    }, address.port)
    const run = await page.evaluate(async taskId => {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline) {
        const task = (await window.nioma.schedule.list()).find(item => item.id === taskId)
        const latest = task?.history[0]
        if (latest && latest.status !== 'running') return latest
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      throw new Error('定时任务未完成')
    }, id)
    if (!run || run.status !== 'done' || !run.sessionId) throw new Error(JSON.stringify(run))
    if (!tools.includes('web_search') || tools.includes('propose_plan') || tools.includes('bash')) {
      throw new Error('通用任务工具集不正确 ' + tools.join(', '))
    }
    const file = join(harness.home, 'workspaces', 'general', run.sessionId, 'report.md')
    if (readFileSync(file, 'utf8').trim() !== answer) throw new Error('日报导出内容不一致')
    // 首轮从历史加载，再在已打开的会话中立即执行同一任务，不能漏掉或重复用户原文。
    await page.getByRole('button', { name: 'Chat', exact: true }).click()
    await page.locator('.project-name').filter({ hasText: '测试日报' }).click({ timeout: 10000 })
    const prompts = page.locator('.message.user').filter({ hasText: '输出测试日报' })
    const replies = page.locator('.message.assistant').filter({ hasText: answer })
    await prompts.first().waitFor({ timeout: 5000 })
    await replies.first().waitFor({ timeout: 5000 })
    const again = await page.evaluate(taskId => window.nioma.schedule.runNow(taskId), id)
    if (again.status !== 'started') throw new Error(again.note)
    await replies.nth(1).waitFor({ timeout: 10000 })
    if (await prompts.count() !== 2) throw new Error('再次立即运行后，用户消息数量不正确')
    console.log('scheduled Chat tools, export and repeated user messages: ok')
  } finally {
    await app.close()
  }
} finally {
  server.close()
  harness.cleanup()
}
