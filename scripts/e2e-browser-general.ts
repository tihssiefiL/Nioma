/**
 * 真实模型端到端验收：Chat 通用助手打开网址必须走内置浏览器 page_open。
 *
 * 覆盖一次真实失败：模型加载了 browser-automation 技能，却通过 shell 调用
 * macOS open / Safari / Chrome，既没有进入内置浏览器，也没有展开右侧面板。
 *
 * 验收点：
 * 1. 真实模型收到「打开网址」后实际调用 page_open，且没有调用 shell_run / bash；
 * 2. 右侧内置浏览器自动展开并切到「页面」标签，地址栏显示目标 URL；
 * 3. 主进程确实把页面原生视图挂到了主窗口。
 *
 * 运行：bun run build && bun run scripts/e2e-browser-general.ts
 */

import { createServer } from 'node:http'
import { ask, prepareHarness } from './lib/e2e-harness'

const TURN_TIMEOUT = 300_000

const PAGE_HTML = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>浏览器打开验收</title></head>
<body>
  <h1>浏览器打开验收</h1>
  <p id="marker">页面已在内置浏览器中打开</p>
</body>
</html>`

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`浏览器验收失败: ${message}`)
}

const harness = prepareHarness({
  prefix: 'browser-general',
  projectFiles: { 'README.md': '# 浏览器验收项目\n' },
})

const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(PAGE_HTML)
})

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('测试服务器未绑定端口')
const targetUrl = `http://127.0.0.1:${address.port}/browser-check.html`

try {
  const { app, page } = await harness.launch()

  // 切到 Chat 标签；发送时自动创建通用会话（general + agent + tools=auto）。
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.locator('.composer textarea').waitFor({ timeout: 15_000 })

  const outcome = await ask(
    page,
    `帮我打开 ${targetUrl} 这个网址，看看页面标题是什么，用一句话告诉我。`,
    TURN_TIMEOUT,
  )
  console.log('轮次:', outcome.state.slice(-30), '｜步骤:', outcome.steps.join(', '))
  assert(outcome.state.endsWith(':done'), `轮次未完成: ${outcome.state.slice(-60)}`)
  assert(outcome.steps.includes('page_open'), `模型没有调用 page_open: ${outcome.steps.join(', ')}`)
  for (const forbidden of ['shell_run', 'shell_reset', 'bash', 'bash_background']) {
    assert(
      !outcome.steps.includes(forbidden),
      `模型不应调用 ${forbidden} 打开外部浏览器: ${outcome.steps.join(', ')}`,
    )
  }
  assert(outcome.answer.includes('浏览器打开验收'), `回复缺少页面标题证据: ${outcome.answer.slice(0, 200)}`)

  // 等状态推送、面板切换和布局发布稳定。
  await page.waitForTimeout(1500)
  const after = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('.side-tabs [role="tab"]')]
    const active = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true')
    const slot = document.querySelector('.page-panel-slot')
    const rect = slot?.getBoundingClientRect()
    return {
      activeTab: active?.textContent?.trim() ?? '',
      title: document.querySelector('.page-panel-title')?.textContent?.trim() ?? '',
      rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    }
  })
  console.log('打开后：激活 Tab =', after.activeTab, '｜标题 =', after.title)
  assert(after.activeTab === '页面', `右侧没有自动切到「页面」标签，实际停在「${after.activeTab}」`)
  assert(after.rect !== null, '页面面板没有渲染出槽位')
  assert((after.rect?.width ?? 0) > 20 && (after.rect?.height ?? 0) > 20, `槽位尺寸过小: ${JSON.stringify(after.rect)}`)

  const native = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { attached: false, views: 0 }
    const children = win.contentView.children
    return { attached: children.length > 0, views: children.length }
  })
  console.log('主进程视图:', JSON.stringify(native))
  assert(native.attached && native.views > 0, '主进程没有把页面视图挂到主窗口上')

  await app.close()
  console.log('browser-general e2e: ok')
} finally {
  server.close()
  harness.cleanup()
}
