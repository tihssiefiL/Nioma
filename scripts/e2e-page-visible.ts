/**
 * 可见页面验收：模型打开页面后，用户能否在侧栏里看到它。
 *
 * 两层证据：
 * 1. 渲染层 —— 「页面」Tab 自动激活、挖洞容器有真实矩形；
 * 2. 主进程 —— 原生视图确实挂到了主窗口，且 bounds 与渲染层上报的一致。
 *
 * 第 2 条必须从主进程取：WebContentsView 是原生子视图，DOM 查询看不到它。
 * 注意：Playwright/CDP 的窗口截图**不包含**原生子视图，所以视觉证据只能用
 * 系统级截图（screencapture）；用 CDP 截图会拍到一个黑槽，从而误判成"没显示"。
 *
 * 运行：bun run build && bun run scripts/e2e-page-visible.ts
 */

import { execFileSync } from 'node:child_process'
import { ask, prepareHarness } from './lib/e2e-harness'

const TURN_TIMEOUT = 300_000

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`可见页面验收失败: ${message}`)
}

const PAGE_HTML = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>可见页面验收</title>
<style>body{font-family:system-ui;margin:24px} h1{color:#2563eb}</style></head>
<body>
  <h1>可见页面验收</h1>
  <p id="marker">这是 Agent 正在操作的页面</p>
  <button id="go" type="button">点我</button>
</body>
</html>`

const harness = prepareHarness({
  prefix: 'visible',
  projectFiles: { 'README.md': '# 可见页面验收\n', 'demo.html': PAGE_HTML },
})

try {
  const { app, page } = await harness.launch()

  const before = await page.evaluate(() => ({
    tabActive: document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() ?? '',
    slot: document.querySelector('.page-panel-slot')?.getBoundingClientRect().width ?? 0,
  }))
  console.log('打开前：激活 Tab =', before.tabActive || '（无）', '｜槽位宽 =', before.slot)

  const outcome = await ask(
    page,
    [
      `请用 page_open 打开项目里的本地页面 ${harness.project}/demo.html，`,
      '然后 page_observe 看一下结构，最后用一句话告诉我页面标题是什么。',
      '不要用 bash 或其他工具。',
    ].join('\n'),
    TURN_TIMEOUT,
    '就打开 demo.html 这个页面，不用再问我。',
  )
  console.log('轮次:', outcome.state.slice(-30), '｜步骤:', outcome.steps.join(', '))
  assert(outcome.state.endsWith(':done'), `轮次未完成: ${outcome.state.slice(-60)}`)

  // 等侧栏把布局发出去（打开页面 → 主进程推送状态 → 面板挂载 → 发布布局）。
  await page.waitForTimeout(1200)

  // 渲染层证据：Tab 已切到「页面」，槽位有真实尺寸。
  const after = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('[role="tab"]')]
    const active = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true')
    const slot = document.querySelector('.page-panel-slot')
    const rect = slot?.getBoundingClientRect()
    return {
      activeTab: active?.textContent?.trim() ?? '',
      title: document.querySelector('.page-panel-title')?.textContent?.trim() ?? '',
      url: document.querySelector('.page-panel-url')?.textContent?.trim() ?? '',
      rect: rect ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null,
    }
  })
  console.log('打开后：激活 Tab =', after.activeTab, '｜标题 =', after.title, '｜URL =', after.url)
  console.log('槽位矩形:', JSON.stringify(after.rect))

  assert(after.activeTab === '页面', `侧栏没有切到「页面」Tab，实际停在「${after.activeTab}」`)
  assert(after.rect !== null, '页面面板没有渲染出槽位')
  assert((after.rect?.width ?? 0) > 20 && (after.rect?.height ?? 0) > 20, `槽位尺寸过小: ${JSON.stringify(after.rect)}`)
  assert(after.url.includes('nioma-page://') || after.url.includes('demo.html'), `地址栏没有显示页面: ${after.url}`)

  // 主进程证据：原生视图真的挂上了，且 bounds 与槽位一致（允许缩放误差）。
  const native = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { attached: false, bounds: null, views: 0 }
    // contentView 的子视图数量就是判断是否挂载的直接证据。
    const children = win.contentView.children
    // 页面视图是唯一带 webContents 的 WebContentsView 子视图。
    const view = children.find((child) => 'webContents' in child && (child as { webContents?: unknown }).webContents)
    return {
      attached: children.length > 0,
      views: children.length,
      bounds: view ? view.getBounds() : null,
      zoom: win.webContents.getZoomFactor(),
    }
  })
  console.log('主进程视图:', JSON.stringify(native))

  assert(native.attached && native.views > 0, '主进程没有把页面视图挂到主窗口上')
  const bounds = native.bounds as { x: number; y: number; width: number; height: number } | null
  const zoom = native.zoom as number
  assert(bounds !== null, '页面视图没有 bounds')
  // 渲染层量的是 CSS 像素，原生视图要乘 zoomFactor —— 换算错了会出现「视图偏大一圈」。
  const expectedWidth = (after.rect?.width ?? 0) * zoom
  const expectedX = (after.rect?.x ?? 0) * zoom
  assert(
    Math.abs(bounds.width - expectedWidth) <= 4,
    `视图宽度与槽位不一致：视图 ${bounds.width} vs 期望 ${Math.round(expectedWidth)}（zoom ${zoom}）`,
  )
  assert(
    Math.abs(bounds.x - expectedX) <= 4,
    `视图横向位置与槽位不一致：视图 ${bounds.x} vs 期望 ${Math.round(expectedX)}（zoom ${zoom}）`,
  )

  // 视觉证据：系统级截图（含原生子视图）。CDP 截图拍不到它，这里刻意不用。
  const windowBounds = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return null
    win.show()
    win.focus()
    return win.getBounds()
  })
  if (windowBounds) {
    await page.waitForTimeout(600)
    const region = `${windowBounds.x},${windowBounds.y},${windowBounds.width},${windowBounds.height}`
    execFileSync('screencapture', ['-x', `-R${region}`, '/tmp/nioma-page-visible.png'])
    console.log('系统截图已存 /tmp/nioma-page-visible.png（区域', region, '）')
  }

  await app.close()
  console.log('page-visible e2e: ok')
} finally {
  harness.cleanup()
}
