import { prepareHarness } from './lib/e2e-harness'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// 本地模拟模型：首个响应等待界面追加与排队，第二次请求应收到追加内容。
const requests: string[] = []
let release!: () => void
const gate = new Promise<void>(resolve => { release = resolve })
let failCheck!: () => void
const failureGate = new Promise<void>(resolve => { failCheck = resolve })
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    requests.push(await req.text())
    const background = requests.length === 6
    const first = requests.length === 1 || requests.length === 4 || background
    if (requests.length === 1) await gate
    if (requests.length === 4) await failureGate
    const delta = first
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_one', type: 'function',
          function: background ? { name: 'bash_background', arguments: JSON.stringify({ command: 'sleep 45' }) }
            : { name: 'write', arguments: JSON.stringify({ path: 'demo.txt', content: requests.length === 1 ? 'ok' : 'again' }) } }] }
      : { role: 'assistant', content: '已响应第' + requests.length + '次' }
    const chunk = (data: object, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'chatcmpl-demo', object: 'chat.completion.chunk', model: 'placeholder-model',
      created: 1, choices: [{ index: 0, delta: data, finish_reason }],
    }) + '\n\n'
    return new Response(chunk(delta, null) + chunk({}, first ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } })
  },
})
const harness = prepareHarness({ prefix: 'turn-actions', noCredentials: true, extraProjects: [{ id: 'other', name: '其他项目' }] })
const file = join(harness.home, 'channels.json')
const channels = JSON.parse(readFileSync(file, 'utf8'))
Object.assign(channels[0], { provider: 'openai-compatible', baseUrl: server.url.href + 'v1' })
writeFileSync(file, JSON.stringify(channels))
const { app, page } = await harness.launch()
try {
  page.setDefaultTimeout(10000)
  await page.evaluate(() => window.nioma.agent.setAutoMode('default', true))
  await page.getByText('自动验收 · 关').click()
  await page.getByLabel('验收命令').fill('echo check-ok')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  const input = page.locator('.composer-input textarea')
  await input.fill('创建 demo.txt')
  await input.press('Enter')
  for (let n = 0; n < 100 && !requests.length; n++) await Bun.sleep(100)
  assert.equal(requests.length, 1)
  await input.fill('追加内容123')
  await page.getByText('追加到本轮').click()
  await page.getByText('已向本轮追加指令').waitFor()
  await input.fill('排队内容456')
  await input.press('Enter')
  await page.getByText('1. 排队内容456').waitFor()
  release()
  await page.getByText('已响应第3次', { exact: false }).first().waitFor()
  assert.match(requests[1]!, /追加内容123/)
  assert.doesNotMatch(requests[1]!, /排队内容456/)
  assert.match(requests[2]!, /排队内容456/)
  assert.equal(readFileSync(join(harness.project, 'demo.txt'), 'utf8'), 'ok')
  await page.getByText(/自动验收（按配置顺序）：通过/).first().waitFor()
  await page.getByText('自动验收 · 1').click()
  await page.getByLabel('验收命令').fill('false\necho should-not-run')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await input.fill('再改一次')
  await input.press('Enter')
  await page.getByText('追加到本轮').waitFor()
  await input.fill('失败时保留这条')
  await input.press('Enter')
  await page.getByText('1. 失败时保留这条').waitFor()
  failCheck()
  await page.getByText(/自动验收（按配置顺序）：失败/).first().waitFor()
  await page.locator('.turn-queue').getByText('继续').waitFor()
  await page.reload()
  await page.getByText('1. 失败时保留这条').waitFor()
  await page.locator('.turn-queue').getByText('继续').waitFor()
  assert.equal(requests.length, 5)
  const center = page.locator('.task-center-entry')
  await center.click()
  await page.locator('.task-center-row').getByText(/1 条已暂停/).waitFor()
  await page.locator('.task-center-row').getByText('打开会话').click()
  await page.locator('.turn-queue').getByText('继续').click()
  await page.getByText('已响应第7次', { exact: false }).first().waitFor()
  await center.click()
  const row = page.locator('.task-center-row').filter({ hasText: 'sleep 45' })
  await row.getByText('停止作业').waitFor()
  assert.deepEqual(await page.evaluate(() => window.nioma.agent.jobs('other')), [])
  await row.getByText('停止作业').click()
  await page.getByRole('button', { name: '停止', exact: true }).click()
  await row.getByText('已取消', { exact: true }).waitFor()
  console.log('turn actions and task center: ok')
} catch (error) {
  console.log(requests.length, (await page.locator('body').innerText()).slice(-900))
  throw error
} finally {
  release()
  failCheck()
  server.stop(true)
  await app.close()
  harness.cleanup()
}
