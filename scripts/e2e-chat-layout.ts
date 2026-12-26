import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareHarness } from './lib/e2e-harness'

const harness = prepareHarness({
  prefix: 'responsive-chat',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: { 'deploy/deploy.yml': 'name: deploy' },
  extraProjects: [{ id: 'another', name: 'cydf-pur-manage-vue' }],
  uiPrefs: { theme: 'light', sidebarWidth: 216, sidePanelWidth: 360, sidePanelCollapsed: false },
})
const channels = join(harness.home, 'channels.json')
writeFileSync(channels, readFileSync(channels, 'utf8').replace('placeholder-model', 'deepseek-v4.1-flash-20251206-preview'))
const { app, page } = await harness.launch()
try {
  const folder = page.locator('.tree-row-hit[title="deploy"]')
  const file = page.locator('.tree-row-hit[title="deploy/deploy.yml"]')
  for (const target of [folder, file]) {
    await target.hover({ timeout: 5000 })
    const singleHighlight = await target.evaluate((button) => {
      const row = button.closest('.tree-row')!
      const transparent = 'rgba(0, 0, 0, 0)'
      return row.matches(':hover') && getComputedStyle(row).backgroundColor !== transparent &&
        getComputedStyle(button).backgroundColor === transparent
    })
    if (!singleHighlight) throw new Error('文件树悬停应只高亮整行')
    if (target === folder && await folder.getAttribute('aria-expanded') === 'false') await folder.click()
  }
  if (process.env.CHAT_PREVIEW) {
    await page.locator('.file-tree').first().screenshot({ path: '/tmp/nioma-file-hover.png' })
  }
  await page.mouse.move(4, 420)
  const extensions = page.locator('.composer-extensions button')
  for (const trigger of await extensions.all()) {
    await trigger.click()
    const popup = page.locator('.mcp-popover, .skill-popover, .plugin-popover').first()
    await popup.waitFor({ timeout: 2500 })
    const anchor = await trigger.boundingBox()
    const panel = await popup.boundingBox()
    if (!anchor || !panel || Math.abs(panel.x - anchor.x) > 2 || panel.y + panel.height > anchor.y) {
      throw new Error('扩展弹框应在触发按钮上方左对齐')
    }
    await trigger.click()
  }
  for (const [width, scale, empty] of [
    [1168, 1], [900, 1], [980, 1], [1080, 1], [1240, 1], [1380, 1], [1500, 1],
    [900, 1.1], [900, 1.25], [900, 1.5], [1080, 1, true], [900, 1, true],
  ] as const) {
    if (empty && width === 1080) {
      await page.locator('.project-name').filter({ hasText: 'cydf-pur-manage-vue' }).click()
      await page.locator('.auto-mode-chip').waitFor({ state: 'hidden', timeout: 3000 })
      await page.mouse.move(4, 420)
    }
    await app.evaluate(({ BrowserWindow }, { width, scale }) => {
      const win = BrowserWindow.getAllWindows()[0]!
      win.webContents.setZoomFactor(scale)
      win.setSize(width, 620)
    }, { width, scale })
    await page.waitForTimeout(340)
    const layout = await page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
      const toolbar = rect('.composer-toolbar')
      const card = rect('.composer-card')
      const meter = rect('.composer-meta .context-meter')
      const controls = [...document.querySelectorAll('.composer-toolbar button, .composer-meta .context-meter-main, .composer-extensions button')]
        .filter((el) => !el.parentElement?.closest('.context-meter-main'))
        .map((el) => ({ name: el.className, rect: el.getBoundingClientRect() }))
      const issues: string[] = []
      for (const [i, { name, rect: r }] of controls.entries()) {
        if (r.left < card.left - 1 || r.right > card.right + 1) issues.push(name + ' overflow')
        for (const other of controls.slice(i + 1)) {
          if (Math.min(r.right, other.rect.right) - Math.max(r.left, other.rect.left) > 1 &&
              Math.min(r.bottom, other.rect.bottom) - Math.max(r.top, other.rect.top) > 1) issues.push(name + ' overlaps ' + other.name)
        }
      }
      const send = rect('.composer-send')
      const model = rect('.model-trigger')
      if (Math.abs(model.left - meter.right - 8) > 1 || Math.abs(model.y + model.height / 2 - meter.y - meter.height / 2) > 1) {
        issues.push('context detached from model')
      }
      if (!send.width || Math.abs(send.y - model.y) > 2) issues.push('send detached from model')
      if (rect('.projects-header-actions').height > 30) issues.push('session header wrapped')
      if (rect('.project-name').width < 135) issues.push('project actions reserve space')
      return { chat: rect('.chat').width, toolbar: toolbar.width, height: toolbar.height, issues }
    })
    console.log(width, scale, layout)
    if (process.env.CHAT_PREVIEW) {
      await page.screenshot({ path: `/tmp/chat-${width}-${scale}${empty ? '-empty' : ''}.png`, scale: 'css' })
    }
    if (scale >= 1.25) {
      await page.locator('.side-expand').click({ timeout: 2500 })
      await page.locator('.side-collapse').click({ timeout: 2500 })
      await page.locator('.composer-send').waitFor({ timeout: 2500 })
    }
    if (layout.issues.length) process.exitCode = 1
  }
} finally {
  await app.close()
  harness.cleanup()
}
