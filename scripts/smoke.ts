import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import type { ElectronApplication, MenuItem } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const home = mkdtempSync(join(tmpdir(), 'nioma-smoke-'))

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home
env.NIOMA_E2E_BACKGROUND ??= '1'
// 启动时的自动查新会把界面跳到「设置 → 关于」：冒烟要的是确定性，关掉联网检查。
env.NIOMA_DISABLE_UPDATE_CHECK = '1'

// Seed one skill so discovery and the SkillInfo contract are exercised.
const skillDir = join(home, 'skills', 'smoke-skill')
mkdirSync(skillDir, { recursive: true })
writeFileSync(
  join(skillDir, 'SKILL.md'),
  '---\nname: smoke-skill\ndescription: smoke test skill\n---\n\n# Steps\n1. say hi\n',
)

/**
 * 触发菜单栏里的某个命令。
 *
 * 快捷键现在注册成原生菜单加速键（⌘W/⌘N 这类由系统先分发），而 Playwright
 * 合成的按键只走渲染层，到不了加速键表。所以测试直接点菜单项——和真实按键
 * 走的是同一条链路：菜单项 → 主进程 onCommand → 渲染层执行。
 */
async function clickMenuItem(app: ElectronApplication, label: string): Promise<void> {
  const clicked = await app.evaluate(({ Menu }, target) => {
    const walk = (items: MenuItem[]): boolean => {
      for (const item of items) {
        if (item.label === target) {
          item.click()
          return true
        }
        if (item.submenu && walk(item.submenu.items)) return true
      }
      return false
    }
    const menu = Menu.getApplicationMenu()
    return menu ? walk(menu.items) : false
  }, label)
  if (!clicked) throw new Error(`菜单项未找到：${label}`)
}

// 独立测试实例不恢复 macOS 上次崩溃的窗口，避免 AppKit 在首窗前弹出阻塞对话框。
const args = process.platform === 'darwin' ? [entry, '-ApplePersistenceIgnoreState', 'YES'] : [entry]
const app = await electron.launch({ args, env })
/** 退出后重新启动的实例：验证窗口状态记忆（最大化/全屏）真的跟着重启回来。 */
let relaunchedApp: ElectronApplication | null = null

/**
 * 冷启动动画阶段的退出快捷键。
 *
 * 启动页是 index.html 里的静态动画，主包没解析完 React 还没挂载；拦截主入口
 * chunk 后重载页面，就能稳定停在这一阶段。此时第一次 ⌘Q 必须立即画出提示（且
 * 盖在启动动画上），第二次才真正退出。
 */
async function checkColdBootQuit(): Promise<void> {
  const coldHome = mkdtempSync(join(tmpdir(), 'nioma-smoke-cold-'))
  const cold = await electron.launch({ args, env: { ...env, NIOMA_HOME: coldHome } })
  try {
    const coldPage = await cold.firstWindow()
    await coldPage.waitForLoadState('domcontentloaded')
    await cold.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        callback({ cancel: /\/assets\/index-[^/]+\.js(\?|$)/.test(details.url) })
      })
    })
    await coldPage.reload({ waitUntil: 'domcontentloaded' })
    await coldPage.locator('#boot-screen').waitFor({ timeout: 5000 })
    const bootOnly = await coldPage.evaluate(() => ({
      rootChildren: document.querySelector('#root')?.childElementCount ?? -1,
      bootVisible: Boolean(document.querySelector('#boot-screen')),
    }))
    if (!bootOnly.bootVisible || bootOnly.rootChildren !== 0) {
      throw new Error(`未停在冷启动动画阶段：${JSON.stringify(bootOnly)}`)
    }

    const quitEvent =
      process.platform === 'darwin'
        ? { key: 'q', metaKey: true, ctrlKey: false }
        : { key: 'q', metaKey: false, ctrlKey: true }
    const pressQuit = (): Promise<void> =>
      coldPage.evaluate((event) => {
        window.dispatchEvent(new KeyboardEvent('keydown', event))
      }, quitEvent)

    await pressQuit()
    await coldPage.locator('.quit-exit').waitFor({ timeout: 1500 })
    const prompt = await coldPage.evaluate(() => {
      const el = document.querySelector('.quit-exit')
      const boot = document.querySelector('#boot-screen')
      if (!(el instanceof HTMLElement) || !(boot instanceof HTMLElement)) return null
      return {
        label: el.querySelector('.quit-exit-label')?.textContent ?? '',
        zIndex: Number(getComputedStyle(el).zIndex),
        bootZIndex: Number(getComputedStyle(boot).zIndex),
      }
    })
    if (!prompt || !prompt.label.includes('退出')) {
      throw new Error(`冷启动动画阶段按退出键没有提示：${JSON.stringify(prompt)}`)
    }
    if (!(prompt.zIndex > prompt.bootZIndex)) {
      throw new Error(`退出提示被启动动画盖住：${JSON.stringify(prompt)}`)
    }
    if (cold.process().exitCode !== null) throw new Error('第一次按退出键就退出了')

    const exited = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 8000)
      cold.process().once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
    await pressQuit()
    if (!(await exited)) throw new Error('冷启动动画阶段第二次按退出键没有退出应用')
  } finally {
    try {
      await cold.close()
    } catch {
      /* 已退出 */
    }
    rmSync(coldHome, { recursive: true, force: true })
  }
}

try {
  const page = await app.firstWindow()
  if (env.NIOMA_E2E_BACKGROUND === '1' && await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some(win => win.isVisible() || win.isFocused())
  )) throw new Error('后台冒烟测试不应显示或聚焦主窗口')
  await page.waitForLoadState('domcontentloaded')

  const title = await page.title()
  const pong = await page.evaluate('window.nioma.ping()')
  const sdk = await page.evaluate(() => window.nioma.piSdk({ action: 'status' }))
  if (!sdk.builtin || sdk.current !== sdk.builtin || sdk.selected !== sdk.current || sdk.policy !== 'off') {
    throw new Error('首次启动应使用内置 Pi SDK，默认关闭自动更新')
  }
  const runtime = (await page.evaluate('window.nioma.runtimeState()')) as { status?: string }

  // --- First-run onboarding: no channels seeded, wizard must appear ---------
  await page.getByRole('heading', { name: '欢迎使用 Nioma' }).waitFor({ timeout: 15_000 })
  await page.getByText('第 1 / 3 步').waitFor()

  // Step 1: configure the channel through the shared form. DeepSeek is the
  // default vendor, so the model list already holds deepseek-flash; drop it and
  // add it back by hand to exercise the multi-model editor too.
  await page.getByLabel('显示名称').fill('Smoke Channel')
  await page.getByLabel('Base URL').fill('https://api.deepseek.com/v1')
  await page.getByRole('button', { name: '移除模型 deepseek-flash' }).click()
  await page.getByLabel('手动输入模型 ID').fill('deepseek-flash')
  await page.getByRole('button', { name: '添加', exact: true }).click()
  await page.getByRole('button', { name: '保存' }).click()

  // Step 2: project import uses a native dialog (not drivable here) -> skip.
  await page.getByText('第 2 / 3 步').waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: '跳过' }).click()

  // Step 3: finish; the chat workspace must replace the wizard.
  await page.getByText('第 3 / 3 步').waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: '开始对话' }).click()
  // 首装没有项目：默认进入 Chat 标签（通用助手），零项目也能直接提问。
  await page.getByText('通用会话').waitFor({ timeout: 15_000 })
  await page.getByText('通用助手 · 工具自动（读写限本次会话工作目录）').waitFor({ timeout: 15_000 })
  const onboardingGone = (await page.getByRole('heading', { name: '欢迎使用 Nioma' }).count()) === 0

  // Chat 标签：标签下是通用会话（sessionScopeOf = general），不绑定项目。
  const thumbChat = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transform',
  )) as string
  const sessionsBeforeCreate = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
  }>
  await clickMenuItem(app, '新建会话')
  await page.waitForFunction(
    async (before: number) => (await window.nioma.session.list()).length > before,
    sessionsBeforeCreate.length,
    { timeout: 10_000 },
  )
  const afterCreate = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    scope?: string
    mode?: string
    tools?: string
    projectId?: string
  }>
  const newest = afterCreate.find((item) => !sessionsBeforeCreate.some((prev) => prev.id === item.id))
  if (!newest) throw new Error('新建会话没有落盘')
  if (newest.projectId) throw new Error('通用会话不能绑定任何项目')
  if (newest.scope !== 'general') {
    throw new Error(`新会话的 scope 应为 general，实际 ${String(newest.scope)}`)
  }
  if (newest.mode !== 'agent') {
    throw new Error(`Chat 标签新建应为 general + agent，实际 ${String(newest.mode)}`)
  }
  if (newest.tools === 'off') throw new Error('Chat 标签新建默认应开启工具（auto）')

  await page.getByRole('button', { name: /^任务中心/ }).click()
  await page.getByText('任务中心 · Chat').waitFor({ timeout: 5000 })
  await page.evaluate(() => window.nioma.agent.jobs(null))
  await page.keyboard.press('Escape')
  await page.getByText('任务中心 · Chat').waitFor({ state: 'hidden', timeout: 5000 })

  // 切到 Agent 标签：标签按 sessionScopeOf 分流，滑块要真的动而不是瞬移。
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('项目会话').waitFor({ timeout: 10_000 })
  // Chat 在右侧，Agent 在左侧。等滑块回到原点，避免读到切换前的正偏移。
  await page.waitForFunction(
    () => {
      const thumb = document.querySelector('.mode-switch[data-mode="agent"] .mode-thumb')
      if (!thumb) return false
      const transform = getComputedStyle(thumb).transform
      return transform === 'none' || new DOMMatrixReadOnly(transform).m41 === 0
    },
    undefined,
    { timeout: 5_000 },
  )
  const thumbAgent = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transform',
  )) as string
  const thumbDuration = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transitionDuration',
  )) as string
  if (thumbAgent === thumbChat) throw new Error(`mode thumb did not move: ${thumbChat}`)
  if (thumbDuration === '0s') throw new Error('mode thumb must animate, transitionDuration=0s')

  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByText('通用会话').waitFor({ timeout: 10_000 })
  await page.locator('.side-panel:not(.collapsed)').waitFor({ timeout: 10_000 })
  await page.locator('.conversation-files').waitFor({ timeout: 10_000 })
  if ((await page.locator('.project-files').count()) !== 0) {
    throw new Error('Chat mode must show conversation files without project files')
  }

  // 会话任务进度：Agent 工具写入后，输入框上方应出现 chip；展开可见步骤，
  // 推进/清空后 chip 跟着变。用当前活跃的 chat 会话验证，不碰项目待办。
  const sessionList = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    mode: string
    scope?: string
  }>
  const activeChatId = sessionList.find((session) => session.scope === 'general')?.id
  if (!activeChatId) throw new Error('冒烟环境没有活跃的 chat 会话')
  const planned = (await page.evaluate(
    `window.nioma.session.tasks.plan(${JSON.stringify(activeChatId)}, ["第一步", "第二步"])`,
  )) as Array<{ id: string; status: string }>
  if (planned.length !== 2 || planned[0]?.status !== 'in_progress') {
    throw new Error('task plan defaults wrong')
  }

  await page.locator('.task-progress').waitFor({ timeout: 10_000 })
  const chipCount = (await page.locator('.task-progress-count').innerText()).trim()
  if (chipCount !== '0/2') throw new Error(`步骤 chip 初始应为 0/2，实际 ${chipCount}`)
  const chipCurrent = (await page.locator('.task-progress-current').innerText()).trim()
  if (!chipCurrent.includes('第一步')) throw new Error(`chip 未显示当前步骤：${chipCurrent}`)

  await page.locator('.task-progress-head').click()
  await page.locator('.task-progress-list').waitFor({ timeout: 5_000 })
  if ((await page.locator('.task-progress-item').count()) !== 2) {
    throw new Error('展开后的步骤数不对')
  }

  const advanced = (await page.evaluate(
    `window.nioma.session.tasks.setStatus(${JSON.stringify(activeChatId)}, ${JSON.stringify(planned[0].id)}, "completed")`,
  )) as { status: string }
  if (advanced.status !== 'completed') throw new Error('task setStatus failed')
  await page.waitForFunction(
    () => document.querySelector('.task-progress-count')?.textContent === '1/2',
    undefined,
    { timeout: 5_000 },
  )
  await page.screenshot({ path: '.temp/session-tasks-chip.png' })

  const clearedTasks = (await page.evaluate(
    `window.nioma.session.tasks.clear(${JSON.stringify(activeChatId)})`,
  )) as number
  if (clearedTasks !== 2) throw new Error('task clear failed')
  await page.waitForFunction(() => !document.querySelector('.task-progress'), undefined, {
    timeout: 5_000,
  })

  // Hidden title bar: the drag strip and chat header must be window-drag
  // regions while interactive controls stay clickable.
  const regions = (await page.evaluate(`(() => {
    const region = (sel) => getComputedStyle(document.querySelector(sel)).webkitAppRegion
    return {
      strip: region('.titlebar-drag'),
      header: region('.chat-header'),
      modeButton: region('.mode-switch .mode'),
    }
  })()`)) as { strip: string; header: string; modeButton: string }
  if (regions.strip !== 'drag' || regions.header !== 'drag') {
    throw new Error(`titlebar drag regions missing: ${JSON.stringify(regions)}`)
  }
  if (regions.modeButton === 'drag') throw new Error('mode buttons must stay clickable (no-drag)')
  await page.screenshot({ path: '.temp/titlebar-check.png' })

  // Composer controls: paperclip + model picker + send/stop button.
  await page.locator('.tool-icon[aria-label="添加附件"]').waitFor({ timeout: 10_000 })
  await page.locator('.composer-send:disabled').waitFor({ timeout: 10_000 })
  const triggerName = (await page.locator('.model-trigger-name').innerText()).trim()
  if (triggerName !== 'deepseek-flash') {
    throw new Error(`model trigger should show the session model, got ${triggerName}`)
  }
  await page.locator('.model-trigger').click()
  await page.getByRole('dialog', { name: '选择模型' }).waitFor({ timeout: 10_000 })
  await page.locator('.model-option', { hasText: 'deepseek-flash' }).first().waitFor()
  await page.locator('.model-search input').fill('claude')
  await page.locator('.model-empty').waitFor({ timeout: 10_000 })
  await page.locator('.model-search input').fill('')
  await page.screenshot({ path: '.temp/composer-model-picker.png' })
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '选择模型' }).waitFor({ state: 'detached', timeout: 10_000 })
  // Sending is impossible until there is text; the send icon reflects that.
  await page.locator('.composer textarea').fill('冒烟：草稿')
  await page.locator('.composer-send:not(:disabled)').waitFor({ timeout: 10_000 })
  await page.locator('.composer textarea').fill('')
  await page.locator('.composer-send:disabled').waitFor({ timeout: 10_000 })

  const composer = page.locator('.composer textarea')
  const inlineRefs = page.locator('.composer-mirror .mention-pill')
  await composer.fill('')
  // A real (visible) PNG keeps the gallery screenshots meaningful: a 1x1
  // fixture would render as an indistinct dot and hide layout problems.
  const samplePng = (await page.evaluate(`(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1200
    canvas.height = 900
    const ctx = canvas.getContext('2d')
    const gradient = ctx.createLinearGradient(0, 0, 1200, 900)
    gradient.addColorStop(0, '#2f6fed')
    gradient.addColorStop(1, '#7a5af8')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 1200, 900)
    ctx.fillStyle = '#ffffff'
    ctx.font = 'bold 320px sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText('A', 600, 470)
    return canvas.toDataURL('image/png').split(',')[1]
  })()`)) as string
  const pasteImage = async (name: string): Promise<void> => {
    await page.locator('.composer textarea').evaluate(
      (element, payload) => {
        const bytes = Uint8Array.from(atob(payload.base64), (character) => character.charCodeAt(0))
        const transfer = new DataTransfer()
        transfer.items.add(new File([bytes], payload.name, { type: 'image/png' }))
        const event = new Event('paste', { bubbles: true, cancelable: true })
        Object.defineProperty(event, 'clipboardData', { value: transfer })
        element.dispatchEvent(event)
      },
      { base64: samplePng, name },
    )
  }
  await pasteImage('smoke-paste.png')
  await inlineRefs.filter({ hasText: 'smoke-paste.png' }).waitFor({ timeout: 10_000 })
  await pasteImage('smoke-paste-2.png')
  await inlineRefs.filter({ hasText: 'smoke-paste-2.png' }).waitFor({ timeout: 10_000 })
  await page.locator('.composer-card').evaluate((element) => {
    const transfer = new DataTransfer()
    transfer.items.add(
      new File([new TextEncoder().encode('smoke drop body')], 'smoke-drop.txt', {
        type: 'text/plain',
      }),
    )
    element.dispatchEvent(
      new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    )
    element.dispatchEvent(
      new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }),
    )
  })
  await inlineRefs.filter({ hasText: 'smoke-drop.txt' }).waitFor({ timeout: 10_000 })
  if ((await inlineRefs.count()) !== 3) throw new Error('expected three inline references')
  await page.screenshot({ path: '.temp/composer-attachments.png' })

  // Click the first inline image to open its gallery.
  const firstImageTag = inlineRefs.filter({ hasText: 'smoke-paste.png' })
  async function checkPreviewCursor(x: number): Promise<void> {
    // 每次都先回到正文，避免只验证第一次进入标签时的 CSS。
    const textPoint = await composer.evaluate(field => {
      const rect = field.getBoundingClientRect()
      for (let y = 6; y < rect.height - 2; y += 8) {
        for (let x = 6; x < rect.width - 2; x += 12) {
          if (document.elementFromPoint(rect.left + x, rect.top + y) === field) return { x, y }
        }
      }
      throw new Error('输入框内找不到可悬停的正文区域')
    })
    await composer.hover({ position: textPoint })
    await page.waitForFunction(() => {
      const field = document.querySelector('.composer textarea:hover')
      return field && getComputedStyle(field).cursor === 'text'
    }, undefined, { timeout: 3000 })
    await firstImageTag.hover({ position: { x, y: 10 } })
    const hit = await firstImageTag.evaluate(node => {
      const cursor = getComputedStyle(node).cursor
      const field = document.querySelector('.composer textarea')
      return node.matches(':hover') && cursor.startsWith('url(') && cursor.endsWith('zoom-in') &&
        field && getComputedStyle(field).cursor === cursor
    })
    if (!hit) throw new Error('图片标签重新悬停时未切换放大镜光标')
  }
  for (const x of [4, 36, (await firstImageTag.boundingBox())!.width - 5]) {
    await checkPreviewCursor(x)
  }
  await firstImageTag.click()
  await page.getByRole('dialog', { name: '附件大图预览' }).waitFor({ timeout: 10_000 })
  await page.locator('.lightbox-image').waitFor({ timeout: 10_000 })
  await page.waitForFunction(
    () => getComputedStyle(document.querySelector('.lightbox')).opacity === '1',
    undefined,
    { timeout: 5_000 },
  )
  const firstGalleryName = (await page.locator('.lightbox-name').innerText()).trim()

  // Zoom is quarter-step and pannable only while enlarged; a stray drag on a
  // 100% image must not move it, and reset must snap back to 1x.
  await page.getByRole('button', { name: '放大', exact: true }).click()
  await page.waitForFunction(
    () => document.querySelector('.lightbox-zoom-value')?.textContent?.trim() === '125%',
    undefined,
    { timeout: 5_000 },
  )
  const canvasBox = await page.locator('.lightbox-canvas').boundingBox()
  if (!canvasBox) throw new Error('lightbox canvas missing')
  const centerX = canvasBox.x + canvasBox.width / 2
  const centerY = canvasBox.y + canvasBox.height / 2
  await page.mouse.move(centerX, centerY)
  await page.mouse.down()
  await page.mouse.move(centerX + 48, centerY + 24, { steps: 4 })
  await page.mouse.up()
  const pannedTransform = (await page.evaluate(
    "getComputedStyle(document.querySelector('.lightbox-image')).transform",
  )) as string
  if (!/matrix\(1\.25, 0, 0, 1\.25, (4[0-9]|5[0-9]), 2[0-9]/.test(pannedTransform)) {
    throw new Error(`zoomed drag did not pan the image: ${pannedTransform}`)
  }
  await page.screenshot({ path: '.temp/composer-lightbox-zoom.png' })
  await page.getByRole('button', { name: '还原大小', exact: true }).click()
  await page.waitForFunction(
    () => document.querySelector('.lightbox-zoom-value')?.textContent?.trim() === '100%',
    undefined,
    { timeout: 5_000 },
  )

  // 1:1 mode stops scaling the image and scrolls the canvas instead; zoom
  // controls are disabled there because the two models would compound.
  await page.getByRole('button', { name: '按原始尺寸显示', exact: true }).click()
  await page.locator('.lightbox-canvas.actual').waitFor({ timeout: 5_000 })
  // The image transform animates out of the previous zoom; sample after it settles.
  await page.waitForTimeout(350)
  const actualMode = (await page.evaluate(() => {
    const canvas = document.querySelector('.lightbox-canvas')
    if (!canvas) return null
    const box = canvas.getBoundingClientRect()
    const probe = document.elementFromPoint(window.innerWidth / 2, box.bottom + 12)
    return {
      scrollW: canvas.scrollWidth,
      scrollH: canvas.scrollHeight,
      clientW: canvas.clientWidth,
      clientH: canvas.clientHeight,
      zoomDisabled: (document.querySelector('[aria-label="放大"]') as HTMLButtonElement | null)?.disabled ?? null,
      hitBelowCanvas: probe ? (probe as HTMLElement).className : null,
    }
  })) as {
    scrollW: number
    scrollH: number
    clientW: number
    clientH: number
    zoomDisabled: boolean | null
    hitBelowCanvas: string | null
  } | null
  if (!actualMode) throw new Error('actual-size canvas missing')
  if (actualMode.scrollH <= actualMode.clientH && actualMode.scrollW <= actualMode.clientW) {
    throw new Error(`actual size must overflow the canvas: ${JSON.stringify(actualMode)}`)
  }
  if (actualMode.zoomDisabled !== true) throw new Error('zoom controls must be disabled at actual size')
  // The image may overflow its canvas scroll area, never paint over the app.
  if (!actualMode.hitBelowCanvas?.includes('lightbox')) {
    throw new Error(`image painted below the canvas: ${JSON.stringify(actualMode.hitBelowCanvas)}`)
  }
  await page.screenshot({ path: '.temp/composer-lightbox-actual.png' })
  await page.getByRole('button', { name: '适应窗口显示', exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('.lightbox-canvas.actual'), undefined, {
    timeout: 5_000,
  })

  await page.keyboard.press('ArrowRight')
  await page.waitForFunction(
    () => document.querySelector('.lightbox-name')?.textContent?.trim() === 'smoke-paste-2.png',
    undefined,
    { timeout: 10_000 },
  )
  await page.screenshot({ path: '.temp/composer-lightbox.png' })
  await page.keyboard.press('ArrowLeft')
  await page.waitForFunction(
    (expected) => document.querySelector('.lightbox-name')?.textContent?.trim() === expected,
    firstGalleryName,
    { timeout: 10_000 },
  )
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '附件大图预览' }).waitFor({ state: 'detached', timeout: 10_000 })
  await checkPreviewCursor(14)
  // The icon and the filename are both single-click targets.
  await firstImageTag.click({ position: { x: 14, y: 10 } })
  await page.getByRole('dialog', { name: '附件大图预览' }).waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.getByRole('dialog', { name: '附件大图预览' }).waitFor({ state: 'detached' })
  if ((await inlineRefs.count()) !== 3) {
    throw new Error('closing the gallery must not change the pending attachments')
  }

  await page.evaluate("document.documentElement.dataset.theme = 'light'")
  await page.waitForTimeout(300)
  await page.screenshot({ path: '.temp/composer-attachments-light.png' })
  await page.evaluate("document.documentElement.dataset.theme = 'dark'")
  for (const name of ['smoke-paste.png', 'smoke-paste-2.png', 'smoke-drop.txt']) {
    await composer.evaluate((node: HTMLTextAreaElement, name) => {
      const start = node.value.indexOf(name)
      node.setSelectionRange(start, start)
    }, name)
    await composer.press('Delete')
    const selected = await composer.evaluate((node: HTMLTextAreaElement) =>
      node.value.slice(node.selectionStart, node.selectionEnd))
    if (selected !== '@「' + name + '」') throw new Error('first Delete must select the whole reference')
    const selectedTag = inlineRefs.filter({ hasText: name })
    await selectedTag.and(page.locator('[data-selected]')).waitFor({ timeout: 3000 })
    if (await selectedTag.evaluate(el => getComputedStyle(el).boxShadow === 'none')) {
      throw new Error('missing selected tag outline')
    }
    if (name === 'smoke-paste.png') await page.screenshot({ path: '.temp/selected-image.png' })
    await composer.press('Delete')
    await inlineRefs.filter({ hasText: name }).waitFor({ state: 'detached', timeout: 10_000 })
  }
  if ((await composer.inputValue()).trim()) throw new Error('inline deletion left partial references')
  await composer.fill('')

  // Drag a saved item back into the middle of a prompt, without re-uploading.
  const savedFile = page.locator('.conversation-files .tree-row-hit[title="smoke-drop.txt"]')
  await composer.fill('查看再总结')
  await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(2, 2))
  // 从行左侧内边距起拖，确保空白区域也能拖动。
  const savedRow = page.locator('.conversation-files .tree-row').filter({ has: page.locator('[title="smoke-drop.txt"]') })
  await savedRow.dragTo(page.locator('.conversation-files .side-file-heading'))
  if (await page.getByText('无法识别拖入的内容').count() || await composer.inputValue() !== '查看再总结') {
    throw new Error('cancelled panel drag should not import or warn')
  }
  await savedRow.dragTo(composer, { sourcePosition: { x: 4, y: 8 } })
  if (await composer.inputValue() !== '查看 @「smoke-drop.txt」 再总结') {
    throw new Error('panel drop missed the caret: ' + await composer.inputValue())
  }
  const undoKey = process.platform === 'darwin' ? 'Meta+z' : 'Control+z'
  const redoKey = process.platform === 'darwin' ? 'Meta+Shift+z' : 'Control+Shift+z'
  await composer.press(undoKey)
  if (await composer.inputValue() !== '查看再总结') throw new Error('undo did not remove panel drop: ' + await composer.inputValue())
  await composer.press(redoKey)
  if (await composer.inputValue() !== '查看 @「smoke-drop.txt」 再总结') throw new Error('redo did not restore panel drop')
  await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(8, 8))
  await composer.press('x')
  if (!(await composer.inputValue()).includes('@「smoke-drop.txt」')) throw new Error('typing split an attachment')
  await composer.evaluate((node: HTMLTextAreaElement) => node.setSelectionRange(10, 10))
  await savedFile.dragTo(composer)
  if ((await inlineRefs.count()) !== 2) throw new Error('drag split an attachment')
  await composer.fill('参考 @「smoke-paste.png」 修改 @「smoke-drop.txt」')
  await composer.blur()
  await page.locator('.composer-mirror .tree-icon').first().waitFor()
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
    await page.waitForTimeout(250)
    await page.screenshot({ path: `.temp/inline-files-${theme}.png` })
  }
  await composer.fill('')
  await pasteImage('smoke-paste.png')
  await inlineRefs.filter({ hasText: 'smoke-paste.png' }).waitFor()
  const imageRows = page.locator('.conversation-files .tree-row-hit[title="smoke-paste.png"]')
  if (await imageRows.count() !== 1) throw new Error('duplicate image record')
  await composer.fill('')
  console.log('inline attachment drag, paste and preview: ok')

  // 系统级唤起热键必须注册上；提示已经搬进「设置 → 快捷键」，侧栏不该再显示。
  const shortcut = (await page.evaluate('window.nioma.shortcutState()')) as {
    accelerator: string
    registered: boolean
  }
  if ((await page.getByText(/全局唤起: /).count()) !== 0) {
    throw new Error('侧栏不该再显示全局唤起提示')
  }

  // Chrome text must not be drag-selectable; form fields stay selectable.
  const selectStyles = (await page.evaluate(`(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel)).userSelect
    return { brand: cs('.brand'), send: cs('.composer-send'), textarea: cs('textarea') }
  })()`)) as { brand: string; send: string; textarea: string }
  const brandBox = await page.locator('.brand').boundingBox()
  if (!brandBox) throw new Error('brand not visible for selection test')
  await page.mouse.move(brandBox.x + 4, brandBox.y + brandBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(brandBox.x + brandBox.width - 4, brandBox.y + brandBox.height / 2, { steps: 8 })
  await page.mouse.up()
  const chromeSelection = (await page.evaluate('window.getSelection()?.toString() ?? ""')) as string
  await page.locator('.brand span').last().dblclick()
  const chromeDblclick = (await page.evaluate('window.getSelection()?.toString() ?? ""')) as string
  await page.evaluate('window.getSelection()?.removeAllRanges()')

  // Settings is a dedicated page opened from the sidebar gear.
  // 先把右侧栏停到「记忆」（Chat 模式也有这个标签）：设置页没有侧栏，这一步必须
  // 先做，后面重载后再验证它跟着回来。
  await page.getByRole('tab', { name: '记忆', exact: true }).click()
  await page.waitForFunction(
    () =>
      document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() === '记忆',
    undefined,
    { timeout: 10_000 },
  )
  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor()

  // Theme switching must repaint CSS variables immediately.
  await page.getByRole('radiogroup', { name: '主题' }).waitFor()
  await page.getByRole('radio', { name: /浅色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  const lightBg = (await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')) as string
  await page.getByRole('radio', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  const darkBg = (await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')) as string
  await page.getByRole('radio', { name: /跟随系统/ }).click()
  await page.waitForFunction(() => ['dark', 'light'].includes(document.documentElement.dataset.theme ?? ''))
  // Keep dark for the rest of the smoke run.
  await page.getByRole('radio', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')

  // 视图记忆回归：重载渲染层会重走 preload bootstrap + 渲染层挂载，等价于用户重启。
  // 这里同时盯三件事：主题与右侧栏标签必须来自落盘（不是首帧默认），视图记忆
  // （模式 + 会话）也必须在没有点任何东西之前就恢复到上次的位置。
  await page.getByRole('radio', { name: /浅色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  // 右侧栏切到「记忆」（Chat 模式也有），验证它跟着重启回来。
  // 写盘是异步 IPC：轮询 ui.json，而不是点完立刻读（会读到上一个值）。
  async function waitForUiPrefs(
    check: (prefs: {
      theme?: string
      sidePanelTab?: string
      sidePanelCollapsed?: boolean
      windowState?: string
      selection?: { mode?: string; sessionId?: string | null }
    }) => boolean,
    what: string,
  ): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const prefs = JSON.parse(readFileSync(join(home, 'ui.json'), 'utf8')) as {
        theme?: string
        sidePanelTab?: string
        sidePanelCollapsed?: boolean
        windowState?: string
        selection?: { mode?: string; sessionId?: string | null }
      }
      if (check(prefs)) return
      await page.waitForTimeout(100)
    }
    throw new Error(`ui.json 没有记住${what}：${readFileSync(join(home, 'ui.json'), 'utf8')}`)
  }
  await waitForUiPrefs(
    (prefs) => prefs.theme === 'light' && prefs.sidePanelTab === 'memory',
    '主题与右侧栏标签',
  )
  const persistedPrefs = JSON.parse(readFileSync(join(home, 'ui.json'), 'utf8')) as {
    selection?: { mode?: string; sessionId?: string | null }
  }
  const persistedView = persistedPrefs.selection
  if (persistedView?.mode !== 'chat') {
    throw new Error(`当前模式没有被记住：${JSON.stringify(persistedView)}`)
  }
  if (!persistedView.sessionId) throw new Error('当前会话没有被记住')
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', undefined, {
    timeout: 10_000,
  })
  // 模式由视图记忆恢复：不点模式开关，Chat 也应当是按下态。
  await page.waitForFunction(
    () => document.querySelector('[aria-label="模式切换"] [aria-pressed="true"]')?.textContent === 'Chat',
    undefined,
    { timeout: 10_000 },
  )
  // 右侧栏标签也回来了：不点任何标签，选中的仍是「记忆」。
  await page.waitForFunction(
    () =>
      document.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim() === '记忆',
    undefined,
    { timeout: 10_000 },
  )
  // 并恢复同一条会话：列表里有一条高亮行，而不是空的新对话。
  await page.locator('.project-item.active').first().waitFor({ timeout: 10_000 })
  await page.getByText('通用会话').waitFor({ timeout: 10_000 })
  // 侧栏折叠状态也落盘：收起后 ui.json 立刻变成 true，展开又回到 false。
  await page.getByRole('button', { name: '收起侧栏' }).click()
  await waitForUiPrefs((prefs) => prefs.sidePanelCollapsed === true, '侧栏折叠状态')
  await page.getByRole('button', { name: '展开侧栏' }).click()
  await page.locator('.side-panel:not(.collapsed)').waitFor({ timeout: 10_000 })
  // 回「文件」并回设置页：后面的渠道/记忆/技能步骤默认从文件Tab出发。
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  // 回设置页把主题恢复成深色，后面的渠道/记忆/技能步骤继续在这页跑。
  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
  await page.getByRole('radiogroup', { name: '主题' }).waitFor()
  if (!(await page.getByRole('radio', { name: /浅色/ }).isChecked())) {
    throw new Error('settings page does not show the persisted light theme')
  }
  await page.getByRole('radio', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')

  // The channel section shows the channel created during onboarding.
  await page.getByRole('button', { name: '模型渠道', exact: true }).click()
  await page.getByRole('heading', { name: '模型渠道' }).waitFor()
  await page.getByText('Smoke Channel').waitFor()

  const missingKey = await page.getByText('未配置 Key').count()

  // Memory IPC round-trip: add -> list -> update -> remove.
  const added = (await page.evaluate(
    'window.nioma.memory.add({ text: "冒烟记忆", source: "user" })',
  )) as { id: string; version: number; confidence: number }
  const listed = (await page.evaluate('window.nioma.memory.list()')) as Array<{ id: string }>
  const updated = (await page.evaluate(
    `window.nioma.memory.update(${JSON.stringify(added.id)}, { text: "冒烟记忆改" })`,
  )) as { version: number; text: string }
  await page.evaluate(`window.nioma.memory.remove(${JSON.stringify(added.id)})`)
  const afterRemove = (await page.evaluate('window.nioma.memory.list()')) as Array<{ id: string }>

  // Skills catalog IPC: seeded skill must be discovered with usage stats shape.
  const skills = (await page.evaluate('window.nioma.skills.list()')) as Array<{
    name: string
    usage: unknown
    stale: boolean
  }>

  // The settings page sections render their panels.
  // 快捷键面板：九项可改绑，其中全局唤起是系统级热键。
  await page.getByRole('button', { name: '快捷键', exact: true }).click()
  await page.locator('.shortcut-row').first().waitFor({ timeout: 10_000 })
  const shortcutRows = await page.locator('.shortcut-row').count()
  const globalRow = await page.locator('.shortcut-row').filter({ hasText: '全局唤起窗口' }).count()
  if (shortcutRows !== 9) throw new Error(`快捷键面板应有 9 项，实际 ${shortcutRows}`)
  if (globalRow !== 1) throw new Error('快捷键面板缺少全局唤起项')
  await page.getByRole('button', { name: '用量统计', exact: true }).click()
  await page.getByRole('heading', { name: '用量统计' }).waitFor({ timeout: 10_000 })
  const usageHeading = await page.getByRole('heading', { name: '用量统计' }).count()
  if (usageHeading !== 1) throw new Error('用量统计面板未渲染')
  await page.getByRole('button', { name: '长期记忆', exact: true }).click()
  const memoryHeading = await page.getByRole('heading', { name: '长期记忆' }).count()
  await page.getByRole('button', { name: '技能', exact: true }).click()
  // 面板主标题是「技能库」；分组小标题（我的技能/内置技能…）也是 heading，
  // 用主标题定位，避免子串匹配在分组 UI 下产生 strict-mode 歧义。
  await page.getByRole('heading', { name: '技能库' }).waitFor()
  const skillsHeading = await page.getByRole('heading', { name: '技能库' }).count()
  await page.getByText('smoke-skill').waitFor()
  const skillItem = await page.getByText('smoke-skill').count()
  const skillUnused = await page.getByText('未使用').count()

  // --- MCP servers: settings CRUD, config file, chat-mode guard ------------
  await page.getByRole('button', { name: 'MCP 服务器', exact: true }).click()
  await page.getByRole('heading', { name: 'MCP 服务器' }).waitFor({ timeout: 10_000 })
  await page.getByText('还没有配置 MCP 服务器。').waitFor({ timeout: 10_000 })

  await page.getByRole('button', { name: '添加服务器' }).click()
  await page.getByLabel('名称').fill('smoke-mcp')
  await page.getByLabel('启动命令').fill('node')
  // 参数与环境变量是结构化的行编辑：逐行添加，而不是一段多行文本。
  await page.getByRole('button', { name: '添加参数' }).click()
  await page.getByLabel('参数 第 1 项').fill('--version')
  await page.getByRole('button', { name: '添加变量' }).click()
  await page.getByLabel('环境变量第 1 行名称').fill('SMOKE_TOKEN')
  await page.getByLabel('环境变量第 1 行取值').fill('${SMOKE_TOKEN}')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await page.locator('.channel-card', { hasText: 'smoke-mcp' }).waitFor({ timeout: 10_000 })

  const mcpSnapshot = (await page.evaluate('window.nioma.mcp.list()')) as {
    servers: Array<{ name: string; transport: string; command?: string; args?: string[] }>
    errors: string[]
  }
  const mcpFile = JSON.parse(readFileSync(join(home, 'mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { command?: string }>
  }
  // 通用会话（Chat 标签）带工具时可以使用 MCP，与其他会话同一套宿主策略。
  const mcpSessions = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    scope?: string
  }>
  const mcpGeneralSession = mcpSessions.find((session) => session.scope === 'general')
  if (!mcpGeneralSession) throw new Error('mcp check needs a general session')
  const generalMcpError = await page
    .evaluate(
      `window.nioma.session.setMcp(${JSON.stringify(mcpGeneralSession.id)}, { mode: 'auto' }).then(() => '')`,
    )
    .then(
      (value) => value as string,
      (error: Error) => error.message,
    )
  if (generalMcpError) throw new Error(`general session should accept MCP: ${generalMcpError}`)

  if (mcpSnapshot.servers.length !== 1 || mcpSnapshot.errors.length !== 0) {
    throw new Error(`mcp list should hold one clean server: ${JSON.stringify(mcpSnapshot)}`)
  }
  const savedMcp = mcpSnapshot.servers[0]
  if (savedMcp?.name !== 'smoke-mcp' || savedMcp.transport !== 'stdio') {
    throw new Error(`mcp server saved wrong: ${JSON.stringify(savedMcp)}`)
  }
  if (savedMcp.args?.join(' ') !== '--version') {
    throw new Error(`mcp args not persisted: ${JSON.stringify(savedMcp.args)}`)
  }
  const savedEnv = (savedMcp as { env?: Record<string, string> }).env
  if (savedEnv?.SMOKE_TOKEN !== '${SMOKE_TOKEN}') {
    throw new Error(`mcp env not persisted: ${JSON.stringify(savedEnv)}`)
  }
  if (mcpFile.mcpServers['smoke-mcp']?.command !== 'node') {
    throw new Error(`mcp.json not written in the portable shape: ${JSON.stringify(mcpFile)}`)
  }
  console.log('mcp: ok')

  // --- Plugins: builtin discovery, detail, config round-trip, enable/disable ---
  const pluginSnapshot = (await page.evaluate('window.nioma.plugins.list()')) as {
    plugins: Array<{
      manifest: { id: string; version: string }
      source: string
      status: string
      enabled: boolean
      capabilities: {
        skills: Array<{ namespaced: string }>
        commands: Array<{ name: string }>
      }
    }>
    errors: string[]
  }
  if (pluginSnapshot.errors.length !== 0) {
    throw new Error(`plugin list should be clean: ${JSON.stringify(pluginSnapshot.errors)}`)
  }
  const builtinPlugin = pluginSnapshot.plugins.find(
    (item) => item.manifest.id === 'com.nioma.code-review',
  )
  if (!builtinPlugin || builtinPlugin.source !== 'builtin' || builtinPlugin.status !== 'enabled') {
    throw new Error(
      `builtin plugin should be loaded and enabled: ${JSON.stringify(pluginSnapshot.plugins.map((p) => p.manifest.id))}`,
    )
  }
  if (!builtinPlugin.capabilities.commands.some((command) => command.name === 'review')) {
    throw new Error('builtin plugin should contribute the /review command')
  }
  if (
    !builtinPlugin.capabilities.skills.some(
      (skill) => skill.namespaced === 'com.nioma.code-review/code-review',
    )
  ) {
    throw new Error('builtin plugin should contribute its namespaced skill')
  }
  const pluginDetail = (await page.evaluate(
    `window.nioma.plugins.get('com.nioma.code-review')`,
  )) as { readme: string; readonly: boolean }
  if (!pluginDetail.readme.trim() || !pluginDetail.readonly) {
    throw new Error('plugin detail should expose README and mark builtin plugins read-only')
  }
  const pluginConfigBefore = (await page.evaluate(
    `window.nioma.plugins.getConfig('com.nioma.weekly-report')`,
  )) as { values: Record<string, unknown>; missing: string[] }
  if (
    pluginConfigBefore.values.days !== 7 ||
    pluginConfigBefore.values.language !== '中文' ||
    pluginConfigBefore.missing.length !== 0
  ) {
    throw new Error(`plugin config defaults wrong: ${JSON.stringify(pluginConfigBefore)}`)
  }
  const pluginConfigAfter = (await page.evaluate(
    `window.nioma.plugins.updateConfig('com.nioma.weekly-report', { values: { days: 14 } })`,
  )) as { values: Record<string, unknown> }
  if (pluginConfigAfter.values.days !== 14) {
    throw new Error('plugin config update did not persist')
  }
  await page.evaluate(
    `window.nioma.plugins.updateConfig('com.nioma.weekly-report', { values: { days: 7 } })`,
  )
  const disabledSnapshot = (await page.evaluate(
    `window.nioma.plugins.disable('com.nioma.code-review')`,
  )) as typeof pluginSnapshot
  if (
    disabledSnapshot.plugins.find((item) => item.manifest.id === 'com.nioma.code-review')?.status !==
    'disabled'
  ) {
    throw new Error('plugin disable did not apply')
  }
  const enabledSnapshot = (await page.evaluate(
    `window.nioma.plugins.enable('com.nioma.code-review')`,
  )) as typeof pluginSnapshot
  if (
    enabledSnapshot.plugins.find((item) => item.manifest.id === 'com.nioma.code-review')?.status !==
    'enabled'
  ) {
    throw new Error('plugin enable did not apply')
  }
  console.log('plugins: ok')

  // --- 设置页：未保存表单守卫 + 开发预览分区隐藏 ---------------------------
  // 构建产物是生产模式：「界面组件」开发预览不该出现在设置导航里。
  if ((await page.getByRole('button', { name: '界面组件', exact: true }).count()) !== 0) {
    throw new Error('正式包里不该出现「界面组件」开发预览分区')
  }
  // 脏表单切分区：先确认；「继续编辑」保留草稿，「放弃修改」才真的切走。
  await page.getByRole('button', { name: '添加服务器' }).click()
  await page.getByLabel('名称', { exact: true }).fill('guard-draft')
  await page.getByRole('button', { name: '长期记忆', exact: true }).click()
  await page.getByRole('heading', { name: '放弃未保存的修改？' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '继续编辑' }).click()
  await page
    .getByRole('heading', { name: '放弃未保存的修改？' })
    .waitFor({ state: 'detached', timeout: 10_000 })
  if ((await page.getByLabel('名称', { exact: true }).inputValue()) !== 'guard-draft') {
    throw new Error('取消离开后表单草稿应当保留')
  }
  await page.getByRole('button', { name: '长期记忆', exact: true }).click()
  await page.getByRole('heading', { name: '放弃未保存的修改？' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '放弃修改' }).click()
  await page.getByRole('heading', { name: '长期记忆' }).waitFor({ timeout: 10_000 })
  // 子页返回链接走同一套守卫。
  await page.getByRole('button', { name: 'MCP 服务器', exact: true }).click()
  await page.getByRole('heading', { name: 'MCP 服务器' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '添加服务器' }).click()
  await page.getByLabel('名称', { exact: true }).fill('guard-draft-2')
  await page.getByRole('button', { name: '← MCP 服务器' }).click()
  await page.getByRole('heading', { name: '放弃未保存的修改？' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '继续编辑' }).click()
  await page
    .getByRole('heading', { name: '放弃未保存的修改？' })
    .waitFor({ state: 'detached', timeout: 10_000 })
  await page.getByRole('button', { name: '← MCP 服务器' }).click()
  await page.getByRole('heading', { name: '放弃未保存的修改？' }).waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '放弃修改' }).click()
  await page.getByRole('heading', { name: 'MCP 服务器' }).waitFor({ timeout: 10_000 })
  // 确认框有 180ms 退出动画，期间遮罩仍会吞点击；等它真的卸载再往下走，
  // 否则后续分区的首次点击会被挡路遮罩拦下。
  await page.locator('.ui-modal-backdrop').waitFor({ state: 'detached', timeout: 5_000 })
  console.log('settings form guard: ok')

  // 生成目录根：渲染层用它把改动的绝对路径归类成生成文件预览，
  // 必须指向该会话自己的 generated 目录（配置目录可被 NIOMA_HOME 覆盖）。
  const rootSession = mcpSessions[0]
  if (rootSession) {
    const generatedRoot = (await page.evaluate(
      `window.nioma.attachments.generatedRoot(${JSON.stringify(rootSession.id)})`,
    )) as string
    if (!generatedRoot.endsWith(join('sessions', rootSession.id, 'generated'))) {
      throw new Error(`generatedRoot should point at the session generated dir: ${generatedRoot}`)
    }
    console.log('attachments.generatedRoot: ok')
  }

  console.log(
    JSON.stringify({
      title,
      pong,
      runtime: runtime.status,
      channel: 'Smoke Channel',
      missingKey,
      onboarding: { steps: 3, finished: onboardingGone },
      shortcut,
      memory: {
        addedVersion: added.version,
        confidence: added.confidence,
        listed: listed.length,
        updatedVersion: updated.version,
        afterRemove: afterRemove.length,
      },
      skills: skills.length,
      memoryHeading,
      skillsHeading,
      skillItem,
      skillUnused,
      theme: { lightBg, darkBg },
      selection: { ...selectStyles, chromeDrag: chromeSelection, chromeDblclick },
    }),
  )

  if (title !== 'Nioma') throw new Error(`unexpected title: ${title}`)
  if (pong !== 'pong') throw new Error(`unexpected ping result: ${String(pong)}`)
  // 日志模块可能被打包到 chunks，验证独立入口实际可加载。
  const hangLog = readFileSync(join(home, 'logs', 'hang', 'main.jsonl'), 'utf8')
  if (!hangLog.includes('"phase":"start"')) throw new Error('主进程卡死诊断线程未启动')
  console.log('hang diagnostics: ok')

  if (runtime.status !== 'idle') throw new Error(`unexpected runtime state: ${String(runtime.status)}`)
  if (!onboardingGone) throw new Error('onboarding wizard did not finish')
  if (!shortcut.registered || shortcut.accelerator !== 'Alt+Space') {
    throw new Error(`summon hotkey not registered: ${JSON.stringify(shortcut)}`)
  }
  if (missingKey < 1) throw new Error('channel was saved without key state')
  if (added.version !== 1 || added.confidence !== 1) throw new Error('memory add defaults wrong')
  if (listed.length !== 1) throw new Error('memory list did not return the added item')
  if (updated.version !== 2 || updated.text !== '冒烟记忆改') throw new Error('memory update failed')
  if (afterRemove.length !== 0) throw new Error('memory remove failed')
  if (!Array.isArray(skills)) throw new Error('skills list did not resolve to an array')
  // 内置技能现在也会被发现，所以不能假设列表只有一个元素；按名字定位 seeded 技能。
  const seededSkill = skills.find((skill) => skill.name === 'smoke-skill')
  if (!seededSkill) {
    throw new Error('seeded skill was not discovered')
  }
  if (seededSkill.usage !== null || seededSkill.stale !== false) {
    throw new Error('never-used skill must have usage=null and stale=false')
  }
  if (memoryHeading < 1 || skillsHeading < 1) throw new Error('settings panels not rendered')
  if (skillItem < 1 || skillUnused < 1) throw new Error('skill usage not rendered in panel')
  if (lightBg !== 'rgb(245, 246, 248)' || darkBg !== 'rgb(15, 17, 21)') {
    throw new Error(`theme switch did not repaint: light=${lightBg} dark=${darkBg}`)
  }
  if (selectStyles.brand !== 'none' || selectStyles.send !== 'none') {
    throw new Error(`chrome text is drag-selectable: ${JSON.stringify(selectStyles)}`)
  }
  if (selectStyles.textarea !== 'text') throw new Error('textarea must stay selectable')
  if (chromeSelection !== '') throw new Error(`chrome drag selected text: ${chromeSelection}`)
  if (chromeDblclick !== '') throw new Error(`chrome dblclick selected text: ${chromeDblclick}`)

  // --- 会话归档：手动归档 → 归档组 → 打开 → 取消归档 ----------------------
  // 侧栏把会话分成「最近」和「归档」两组；归档是行尾按钮触发的可逆动作，
  // 归档后的对话仍要能打开、能读历史，取消归档后回到最近列表。
  await clickMenuItem(app, '设置…')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ state: 'detached', timeout: 10_000 })

  // --- 插件分区：设置页「扩展 → 插件」、内置插件卡片与返回对话 -------------
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '插件', exact: true }).click()
  await page.getByRole('heading', { name: '插件中心', exact: true }).waitFor({ timeout: 10_000 })
  await page.locator('.plugin-card').first().waitFor({ timeout: 10_000 })
  const pluginCardCount = await page.locator('.plugin-card').count()
  if (pluginCardCount < 10) {
    throw new Error(`插件中心应列出 10 个内置插件，实际 ${pluginCardCount}`)
  }
  if ((await page.locator('.plugin-card', { hasText: '代码审查' }).count()) < 1) {
    throw new Error('插件中心缺少内置插件「代码审查」')
  }
  if ((await page.locator('.plugin-card', { hasText: 'GitHub 助手' }).count()) < 1) {
    throw new Error('插件中心缺少内置插件「GitHub 助手」')
  }
  if ((await page.locator('.plugin-card', { hasText: '数据库助手' }).count()) < 1) {
    throw new Error('插件中心缺少内置插件「数据库助手」')
  }
  await page.getByRole('button', { name: '← 返回对话 (Esc)', exact: true }).click()
  await page
    .getByRole('heading', { name: '插件中心', exact: true })
    .waitFor({ state: 'detached', timeout: 10_000 })
  console.log('plugins ui: ok')

  const chatSection = page.locator('section.projects').filter({ hasText: '通用会话' })
  // 不靠 Cmd+N（快捷键本身是另一条测试用例的断言）：直接用分区标题里的 +。
  await chatSection.waitFor({ timeout: 10_000 })
  if ((await chatSection.locator('.project-item').count()) === 0) {
    await chatSection.getByRole('button', { name: '新建对话', exact: true }).click()
  }
  await chatSection.locator('.project-item').first().waitFor({ timeout: 10_000 })
  const recentRows = () => chatSection.locator('.session-groups > ul.project-list > .project-item')
  const chatRowsBefore = await recentRows().count()
  const archiveSourceRow = recentRows().first()
  await archiveSourceRow.locator('.project-name').click()
  await archiveSourceRow.hover()
  const more = archiveSourceRow.locator('.row-more')
  const moreBox = await more.boundingBox()
  if (!moreBox || moreBox.width < 26 || moreBox.height < 26) {
    throw new Error(`menu hit area too small: ${JSON.stringify(moreBox)}`)
  }
  await more.hover()
  const sessionMenuBox = await page.getByRole('menu', { name: /^会话更多操作/ }).boundingBox()
  if (!sessionMenuBox || sessionMenuBox.x < moreBox.x + moreBox.width) {
    throw new Error('session menu did not open to the right')
  }
  await page.getByRole('menuitem', { name: '归档', exact: true }).click()
  // 归档后行离开最近列表，面板底部出现吸底的归档入口。
  await chatSection.locator('.archive-entry').waitFor({ timeout: 10_000 })
  if ((await recentRows().count()) !== chatRowsBefore - 1) {
    throw new Error('archived row did not leave the recent list')
  }

  // 归档列表是独立视图：点底部入口进去，行保持选中，用户看得见它搬去了哪里。
  await chatSection.locator('.archive-entry').click()
  await chatSection.locator('.archive-view-head').waitFor({ timeout: 10_000 })
  const archivedRows = () => chatSection.locator('.session-groups > ul.project-list > .project-item')
  const archivedRow = archivedRows().first()
  if (!(await archivedRow.evaluate((el) => el.classList.contains('active')))) {
    throw new Error('archived active session lost its highlight')
  }
  const archivedInStore = (await page.evaluate(
    '(async () => (await window.nioma.session.list()).filter((s) => s.scope === "general" && s.archived === true))()',
  )) as Array<{ id: string }>
  if (archivedInStore.length !== 1) throw new Error('manual archive did not persist')
  const archivedId = archivedInStore[0]?.id ?? ''

  // 打开归档会话：历史回填走同一条 IPC，不应该因为归档而失败。
  await archivedRow.locator('.project-name').click()
  const archivedTurns = await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(archivedId)})`,
  )
  if (!Array.isArray(archivedTurns)) throw new Error('archived session history did not load')

  // 取消归档：回到最近列表，并且写成显式 false，避免 30 天规则下一秒又弹回去。
  await archivedRow.hover()
  await page.waitForTimeout(300) // 行尾按钮同样是悬停才现行
  await archivedRow.locator('.row-more').hover()
  await page.getByRole('menuitem', { name: '取消归档', exact: true }).click()
  // 归档视图里已经没有它了，点「返回」回到最近列表。
  await archivedRows().first().waitFor({ state: 'detached', timeout: 10_000 })
  await chatSection.locator('.archive-view-back').click()
  await chatSection.locator('.archive-view-head').waitFor({ state: 'detached', timeout: 10_000 })
  const restoredRows = await recentRows().count()
  if (restoredRows !== chatRowsBefore) {
    throw new Error(`unarchive did not return the row: ${restoredRows} != ${chatRowsBefore}`)
  }
  const restoredSession = (await page.evaluate(
    `(async () => (await window.nioma.session.list()).find((s) => s.id === ${JSON.stringify(archivedId)}))()`,
  )) as { archived?: boolean }
  if (restoredSession.archived !== false) throw new Error('unarchive must persist an explicit false')
  console.log('archive: ok')

  // --- 分叉通道：没有对话记录的会话必须被如实拒绝 ----------------------
  // 冒烟没有可用的模型 Key，跑不出 Pi transcript，所以这里验证的是反面：
  // 通道真实注册、参数校验生效，且不会悄悄建出一个空副本。
  const emptyForkSession = (await page.evaluate(
    '(async () => (await window.nioma.session.list()).find((s) => s.scope === "general"))()',
  )) as { id: string } | undefined
  if (!emptyForkSession) throw new Error('fork check needs a chat session')
  const forkFailure = (await page.evaluate(
    `(async () => {
       try {
         await window.nioma.session.fork({ sessionId: ${JSON.stringify(emptyForkSession.id)} })
         return 'unexpected-success'
       } catch (error) {
         return String(error && error.message ? error.message : error)
       }
     })()`,
  )) as string
  if (!forkFailure.includes('FORK_NO_TRANSCRIPT')) {
    throw new Error(`fork without a transcript must be refused, got: ${forkFailure}`)
  }
  console.log('fork: ok')

  // --- 回退通道：空会话没有可回退的轮次，必须报“找不到轮次”而不是静默成功 --
  const rewindFailure = (await page.evaluate(
    `(async () => {
       try {
         await window.nioma.session.rewind({ sessionId: ${JSON.stringify(emptyForkSession.id)}, turnId: 'nope' })
         return 'unexpected-success'
       } catch (error) {
         return String(error && error.message ? error.message : error)
       }
     })()`,
  )) as string
  if (!rewindFailure.includes('REWIND_TARGET_MISSING')) {
    throw new Error(`rewind of an unknown turn must be refused, got: ${rewindFailure}`)
  }
  console.log('rewind: ok')

  // --- 刷新恢复通道：空闲会话无 run 可恢复，必须安静返回；非法 id 拒绝 ----
  await page.evaluate(
    `window.nioma.agent.recover(${JSON.stringify(emptyForkSession.id)})`,
  )
  const recoverFailure = (await page.evaluate(
    `(async () => {
       try {
         await window.nioma.agent.recover('')
         return 'unexpected-success'
       } catch (error) {
         return String(error && error.message ? error.message : error)
       }
     })()`,
  )) as string
  if (!recoverFailure.includes('会话 ID 无效')) {
    throw new Error(`recover with an empty id must be refused, got: ${recoverFailure}`)
  }
  console.log('recover: ok')

  // --- 会话星标：纯标记，不改变位置 --------------------------------------
  // 列表顺序只有一种（最近活动在前）；星标只是第二行的一个记号，不动顺序也不动归档。
  if ((await recentRows().count()) < 2) {
    await chatSection.getByRole('button', { name: '新建对话', exact: true }).click()
    await page.waitForFunction(
      () => {
        const section = [...document.querySelectorAll('section.projects')].find((item) =>
          item.textContent?.includes('通用会话'),
        )
        const rows = section?.querySelectorAll(
          '.session-groups > ul.project-list > .project-item',
        )
        return (rows?.length ?? 0) >= 2
      },
      undefined,
      { timeout: 10_000 },
    )
  }

  const rowTitles = () =>
    recentRows().evaluateAll((rows) =>
      rows.map((row) => row.querySelector('.session-title')?.textContent ?? ''),
    )

  const titlesBeforeStar = await rowTitles()
  const starRow = recentRows().first()
  await starRow.hover()
  await starRow.locator('.row-more').hover()
  await page.getByRole('menuitem', { name: '星标会话', exact: true }).click()
  // 标记出现在第二行（时间前面），行的位置与标题顺序都不变。
  await page.waitForFunction(() => Boolean(document.querySelector('.session-star-mark')), undefined, {
    timeout: 10_000,
  })
  const titlesAfterStar = await rowTitles()
  if (titlesAfterStar.join('\u0000') !== titlesBeforeStar.join('\u0000')) {
    throw new Error(`star must not move the row: ${titlesAfterStar.join(',')}`)
  }
  const starredInStore = (await page.evaluate(
    '(async () => (await window.nioma.session.list()).filter((s) => s.scope === "general" && s.starred === true).map((s) => s.id))()',
  )) as string[]
  if (starredInStore.length !== 1) throw new Error('star did not persist')

  // 侧栏不再提供拖动排序：行里没有手柄，也没有「按时间」入口。
  if ((await chatSection.locator('.session-handle').count()) !== 0) {
    throw new Error('manual sorting was removed: no drag handle expected')
  }
  if ((await chatSection.locator('.ui-sortable').count()) !== 0) {
    throw new Error('manual sorting was removed: no sortable list expected')
  }
  console.log('star: ok')

  // 菜单命令：设置项在对话/设置之间切换，新建会话真的多出一个会话。
  const sessionsBefore = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    mode: string
  }>
  const chatBefore = sessionsBefore.filter((session) => session.scope === 'general').length
  // 设置项是开关：两个方向各断言一次，不依赖进入这一段时停在哪个视图。
  await clickMenuItem(app, '设置…')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ timeout: 10_000 })
  const diagnosticsNav = page.getByRole('button', { name: '诊断', exact: true })
  await diagnosticsNav.click()
  await page.getByRole('button', { name: '开始采样' }).click()
  await clickMenuItem(app, '设置…')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ state: 'detached', timeout: 10_000 })
  // 跨设置页采样，持续输入覆盖至少一个完整 CPU 采样周期。
  const savedInput = await composer.inputValue()
  await composer.pressSequentially('input-performance', { delay: 80 })
  await composer.fill(savedInput)
  await clickMenuItem(app, '设置…')
  await diagnosticsNav.click()
  await page.getByRole('button', { name: '结束采样' }).click()
  const stats = page.getByRole('region', { name: '输入性能' })
  await stats.getByRole('listitem').first().filter({ hasText: /平均 CPU [0-9.]+%/ }).waitFor({ timeout: 5000 })
  await clickMenuItem(app, '设置…')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ state: 'detached' })
  await clickMenuItem(app, '新建会话')
  // Count list items, not button names: two untitled sessions both read
  // '新会话' and would trip strict-mode locator resolution.
  await page.waitForFunction(
    (expected) => {
      const sections = [...document.querySelectorAll('section.projects')]
      const chat = sections.find((section) => section.textContent?.includes('通用会话'))
      return chat ? chat.querySelectorAll('.project-name').length === expected : false
    },
    chatBefore + 1,
    { timeout: 10_000 },
  ).catch(async () => {
    const dump = await page.evaluate(`(async () => ({
      list: await window.nioma.session.list(),
      sections: [...document.querySelectorAll('section.projects')].map((s) => s.textContent),
      view: document.querySelector('.settings-page') ? 'settings' : 'chat',
    }))()`)
    throw new Error(`shortcut list wait failed: ${JSON.stringify(dump)} expected=${chatBefore + 1}`)
  })
  const sessionsAfter = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  if (sessionsAfter.length !== sessionsBefore.length + 1) {
    throw new Error('新建会话命令没有创建会话')
  }
  console.log('shortcuts: ok')

  // --- ⌘W 归属：先关预览，窗口的关闭键退到 ⇧⌘W --------------------------
  // 拦截点必须在菜单里：默认菜单的 close 角色才是“⌘W 直接关掉整个窗口”的来源。
  // 这条在 Windows 上后果更重（关窗 → window-all-closed → 整个进程退出），
  // 所以不只比加速键，还要确认全表没有 close 角色。
  const menuAudit = await app.evaluate(({ Menu }) => {
    const accelerators: Record<string, string | undefined> = {}
    const closeRoles: string[] = []
    const walk = (items: MenuItem[]): void => {
      for (const item of items) {
        if (item.label === '关闭预览标签') accelerators['close-preview'] = item.accelerator
        if (item.label === '关闭窗口') accelerators['close-window'] = item.accelerator
        if (item.label === '退出 Nioma') accelerators['quit'] = item.accelerator
        if (item.role === 'close') closeRoles.push(item.label)
        if (item.submenu) walk(item.submenu.items)
      }
    }
    const menu = Menu.getApplicationMenu()
    if (menu) walk(menu.items)
    return { accelerators, closeRoles }
  })
  const accelerators = menuAudit.accelerators
  if (accelerators['close-preview'] !== 'CmdOrCtrl+W') {
    throw new Error(`⌘W 没有挂到关闭预览：${JSON.stringify(accelerators)}`)
  }
  if (accelerators['close-window'] !== 'CmdOrCtrl+Shift+W') {
    throw new Error(`关窗口没有退到 ⇧⌘W：${JSON.stringify(accelerators)}`)
  }
  if (menuAudit.closeRoles.length > 0) {
    throw new Error(`菜单里还有 close 角色（会抢 Ctrl+W 关窗口）：${JSON.stringify(menuAudit.closeRoles)}`)
  }
  console.log('close-preview shortcut: ok')

  // --- 窗口状态记忆：最大化/全屏也要跟着重启还原 -------------------------
  // 用户实机报过的问题：双击标题栏（macOS 的 Zoom，即 maximize）后关窗，
  // 重开时窗口变回了普通大小。这里先最大化并确认落盘，然后借下面真实的 ⌘Q
  // 退出 + 重新启动，验证主进程建窗时把它重新应用了回去。
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.maximize()
  })
  await waitForUiPrefs((prefs) => prefs.windowState === 'maximized', '最大化状态')
  console.log('window state persisted: ok')

  // --- ⌘Q 二次确认：退出项不能挂 accelerator ----------------------------
  // macOS 会把菜单加速键交给 NSMenu 先行处理，registerAccelerator 在 darwin 上也
  // 不生效（类型标注 @platform linux,win32）。退出项一旦带 ⌘Q，按键就被系统吃掉、
  // 渲染层收不到 keydown，二次确认必然失效。所以断言“没有 accelerator”。
  if (accelerators['quit']) {
    throw new Error(`退出项仍挂了 ${accelerators['quit']}，会抢在二次确认前面：${JSON.stringify(accelerators)}`)
  }
  console.log('quit accelerator: ok')

  // --- 退出方式与长按时长可配置，并真的落到主进程偏好 --------------------
  const quitPrefs = await page.evaluate(async () => {
    const before = await window.nioma.ui.get()
    await window.nioma.ui.set({ quitMode: 'hold', quitHoldMs: 1500 })
    const after = await window.nioma.ui.get()
    // 复位成默认的连按确认，后面的断言按默认方式跑。
    await window.nioma.ui.set({ quitMode: 'confirm' })
    return { beforeMode: before.quitMode ?? null, afterMode: after.quitMode, afterHold: after.quitHoldMs }
  })
  if (quitPrefs.afterMode !== 'hold' || quitPrefs.afterHold !== 1500) {
    throw new Error(`退出方式没有持久化：${JSON.stringify(quitPrefs)}`)
  }
  console.log('quit prefs: ok')

  await pasteImage('draft-no-extension')
  const draftImage = inlineRefs.filter({ hasText: 'draft-no-extension' })
  await draftImage.waitFor()
  const draftImageId = await draftImage.getAttribute('data-image-id')
  if (!draftImageId) throw new Error('missing draft image ID')
  await page.waitForFunction(async id => {
    const prefs = await window.nioma.ui.get()
    return Object.values(prefs.composerDraftFiles ?? {}).some(refs =>
      refs.some(ref => 'attachmentId' in ref && ref.attachmentId === id))
  }, draftImageId, { timeout: 5000 })

  // --- 第一次按 ⌘Q 只提示，不退出 ---------------------------------------
  const prompted = await page.evaluate(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', metaKey: true }))
    const deadline = performance.now() + 400
    while (performance.now() < deadline && !document.querySelector('.quit-exit')) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return Boolean(document.querySelector('.quit-exit'))
  })
  if (!prompted) throw new Error('第一次按 ⌘Q 没有出现二次确认提示')
  if (app.process().exitCode !== null) throw new Error('第一次按 ⌘Q 就退出了，二次确认没有生效')
  console.log('quit confirm prompt: ok')

  // --- 窗口内再按一次：真的退出（最后一步，退出之后不再断言应用）---------
  const exitHandled = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 8000)
    app.process().once('exit', () => {
      clearTimeout(timer)
      resolve(true)
    })
  })
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', metaKey: true }))
  })
  if (!(await exitHandled)) throw new Error('第二次按 ⌘Q 没有退出应用')
  console.log('quit confirm exit: ok')

  // --- 重新启动：窗口应该直接回到最大化 ---------------------------------
  relaunchedApp = await electron.launch({ args, env })
  await relaunchedApp.firstWindow()
  let restoredMaximized = false
  for (let attempt = 0; attempt < 50; attempt += 1) {
    restoredMaximized = await relaunchedApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]?.isMaximized() ?? false,
    )
    if (restoredMaximized) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (!restoredMaximized) throw new Error('重启后窗口没有回到最大化（ui.json 的 windowState 被忽略）')
  console.log('window state restore: ok')

  // 隔离仓库：只替换原生文件夹选择框，其余通过真实面板和 Git 验收。
  const repo = join(home, 'review-project')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-q')
  const localRemote = join(home, 'review-remote.git')
  git('init', '--bare', '-q', localRemote)
  git('remote', 'add', 'origin', localRemote)
  git('config', 'user.name', 'Nioma Smoke')
  git('config', 'user.email', 'smoke@example.com')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'demo.ts'), 'const value = 42\n')
  writeFileSync(join(repo, 'other.md'), 'leave this out\n')
  await relaunchedApp.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, repo)
  const review = await relaunchedApp.firstWindow()
  review.setDefaultTimeout(8000)
  await review.locator(`.composer-mirror [data-image-id="${draftImageId}"]`).waitFor()
  await review.locator('.composer-mirror [data-image-id]').click()
  await review.locator('.lightbox-name', { hasText: 'draft-no-extension' }).waitFor()
  await review.locator('.lightbox-image').evaluate(async (image: HTMLImageElement) => {
    await image.decode()
    if (!image.src.startsWith('nioma-media://attachment/') || image.naturalWidth !== 1200 || image.naturalHeight !== 900) {
      throw new Error('无扩展名草稿图片未通过媒体协议正确加载')
    }
  })
  await review.keyboard.press('Escape')
  await review.locator('.composer textarea').fill('')
  console.log('draft image restored and previewed after relaunch: ok')
  await review.getByRole('button', { name: 'Agent', exact: true }).click()
  await review.getByRole('button', { name: '新建项目', exact: true }).click()
  await review.getByText('从已有文件夹创建', { exact: true }).click()
  // 通用会话激活时不显示项目 Git 控件：用项目行的加号新建绑定该项目的会话。
  const reviewProjectRow = review.locator('.project-item', { hasText: 'review-project' }).first()
  await reviewProjectRow.hover()
  await reviewProjectRow.locator('.row-more').hover()
  await review.getByRole('menuitem', { name: '新建项目会话', exact: true }).click()
  const bar = review.locator('.git-statusbar')
  await bar.waitFor({ timeout: 10_000 })
  const todosButton = bar.getByRole('button', { name: '待办', exact: true })
  await todosButton.click()
  await review.getByRole('tab', { name: '任务库', selected: true }).waitFor()
  await todosButton.click()
  await review.getByLabel('侧栏已收起').waitFor()
  await bar.getByLabel('切换 Git 分支').click()
  await review.getByRole('menuitem', { name: '管理分支…' }).click()
  await review.locator('.git-branches').waitFor()
  await bar.getByLabel('打开 Git 面板').click()
  await review.locator('.git-file-main').first().waitFor()
  await bar.getByLabel('收起 Git 面板').click()
  await review.getByLabel('侧栏已收起').waitFor()
  await bar.getByLabel('打开 Git 面板').click()
  await review.locator('.git-file-main').first().waitFor()
  await bar.getByLabel('Git 同步').click()
  await review.getByRole('menuitem', { name: '刷新', exact: true }).click()
  console.log('workspace shortcuts and Git menus: ok')
  const sync = review.locator('.git-head-row .git-sync-row')
  const currentBranch = git('branch', '--show-current').trim()
  for (const [name, command] of [
    ['获取', 'git fetch --all --prune'],
    ['拉取', 'git pull --ff-only'],
    ['推送', 'git push -u origin ' + currentBranch],
    ['刷新', 'git status --porcelain=v2 -z --branch --untracked-files=all'],
  ] as const) {
    const button = sync.getByRole('button', { name, exact: true })
    await button.locator('svg').waitFor()
    await button.hover()
    await review.locator('.ui-tooltip').getByText(command, { exact: true }).waitFor()
  }
  await review.locator('.git-file-main').filter({ hasText: 'demo.ts' }).click()
  await review.locator('.review-code .tok-keyword').first().waitFor()
  // 左右对比开关持久化在 Electron userData（不随 NIOMA_HOME 隔离）：上次运行
  // 点过之后这里可能已经是对比视图。只在统一视图时才点击，避免按钮名不匹配。
  const splitButton = review.getByRole('button', { name: '左右对比' })
  if (await splitButton.count()) await splitButton.click()
  await review.locator('.review-row .git-diff-line:nth-child(2)').first().waitFor()
  await review.getByRole('button', { name: '返回对话', exact: true }).click()
  await review.locator('.git-file').filter({ hasText: 'demo.ts' }).locator('.ui-checkbox').click()
  await review.getByRole('button', { name: '提交 1 个文件' }).waitFor()
  await review.getByLabel('提交信息', { exact: true }).fill('feat: review smoke')
  await review.getByRole('button', { name: '提交 1 个文件' }).click()
  await review.getByRole('button', { name: '提交 0 个文件' }).waitFor()
  if (git('ls-tree', '--name-only', 'HEAD').trim() !== 'demo.ts') throw new Error('提交范围与勾选不符')
  await review.locator('.git-commit-options .ui-checkbox').click()
  await review.getByLabel('提交信息', { exact: true }).fill('docs: include remaining file')
  await review.getByRole('button', { name: '更多提交操作' }).click()
  await review.getByText('提交并推送', { exact: true }).click()
  await review.getByText('工作区干净，没有待提交的改动。').waitFor()
  if (await review.getByLabel('提交全部改动（含未跟踪）').isChecked()) throw new Error('提交全部未重置')
  const branch = git('branch', '--show-current').trim()
  if (git('--git-dir', localRemote, 'rev-parse', 'refs/heads/' + branch) !== git('rev-parse', 'HEAD')) {
    throw new Error('临时远端与本地提交不一致')
  }
  // 同一文件两段独立改动：只将第二段加入索引，再取消暂存。
  const baseline = Array.from({ length: 24 }, (_, i) => 'line ' + i).join('\n') + '\n'
  writeFileSync(join(repo, 'demo.ts'), baseline)
  git('add', 'demo.ts')
  git('commit', '-qm', 'baseline')
  const changed = baseline.replace('line 0', 'first').replace('line 23', 'last')
  writeFileSync(join(repo, 'demo.ts'), changed)
  await review.locator('.git-refresh').click()
  await review.locator('.git-file-main').filter({ hasText: 'demo.ts' }).click()
  await review.getByRole('button', { name: '暂存此段', exact: true }).nth(1).click()
  await review.getByRole('button', { name: '提交 1 个文件' }).waitFor()
  if (git('show', ':demo.ts') !== baseline.replace('line 23', 'last')) throw new Error('暂存段不匹配')
  await review.locator('.git-group:has(.is-staged) .git-file-main').click()
  await review.getByRole('button', { name: '取消暂存此段' }).click()
  await review.getByRole('button', { name: '提交 0 个文件' }).waitFor()
  if (git('show', ':demo.ts') !== baseline || readFileSync(join(repo, 'demo.ts'), 'utf8') !== changed) {
    throw new Error('取消暂存影响了工作区')
  }
  console.log('git review, hunk selection and local push: ok')

  writeFileSync(join(repo, 'other.md'), 'new docs\n')
  await review.locator('.git-refresh').click()
  await review.getByRole('button', { name: '全部暂存', exact: true }).click()
  await review.getByRole('button', { name: '提交 2 个文件' }).waitFor()
  await review.getByRole('button', { name: '更多提交操作' }).click()
  await review.getByText('本地拆分暂存区', { exact: true }).click()
  await review.getByLabel('第 1 次提交信息').fill('feat: split first')
  await review.getByLabel('第 2 次提交信息').fill('docs: split second')
  await review.getByRole('button', { name: '按顺序提交 2 次' }).click()
  await review.getByText('工作区干净，没有待提交的改动。').waitFor()
  if (git('log', '-2', '--format=%s').trim() !== 'docs: split second\nfeat: split first') {
    throw new Error('拆分提交的顺序或标题不正确')
  }
  await review.locator('.git-pages').getByText('历史').click()
  await review.locator('.git-history-row svg').first().waitFor()
  await review.locator('.git-history-row').filter({ hasText: 'docs: split second' }).click()
  await review.locator('.git-detail-file-name').filter({ hasText: 'other.md' }).waitFor()
  await relaunchedApp.evaluate(({ dialog }, parent) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [parent] })
  }, home)
  await review.locator('.git-pages').getByText('分支').click()
  const branchPane = review.locator('.git-branches')
  await branchPane.locator('[aria-current="true"] strong').filter({ hasText: branch }).waitFor()
  await branchPane.getByText('docs: split second').waitFor()
  await branchPane.getByRole('button', { name: '新建独立工作区', exact: true }).click()
  await review.getByLabel('独立工作区分支名').fill('test/isolated')
  await review.getByRole('button', { name: '选择位置并创建' }).click()
  await review.waitForFunction(async () => {
    const project = (await window.nioma.projects.list()).find((item) => item.name === 'test/isolated · Worktree')
    return project && (await window.nioma.session.list()).some((s) => s.projectId === project.id && s.mode === 'agent')
  })
  await review.locator('.git-branch').filter({ hasText: 'test/isolated' }).waitFor()
  if (git('branch', '--show-current').trim() !== branch) throw new Error('独立工作区切换了原分支')
  console.log('git graph, split and worktree session: ok')
  await review.evaluate(async () => {
    const sessions = await window.nioma.session.list()
    const project = sessions.find(s => s.projectId && s.mode === 'agent' && s.scope !== 'general')
    const general = sessions.find(s => s.scope === 'general')
    if (!project || !general) throw new Error('任务中心缺少跨范围测试会话')
    for (const [scope, sessionId] of [[null, project.id], [project.projectId, general.id]] as const) {
      try {
        await window.nioma.agent.cancelJob(scope, sessionId, 'smoke-nonexistent-job')
      } catch (error) {
        if (String(error).includes('后台作业与项目不匹配')) continue
        throw error
      }
      throw new Error('任务中心未拒绝跨范围停止作业')
    }
  })
  console.log('task center scope isolation: ok')
  // 第四、五阶段：贮藏往返、冲突解决与已合入的独立工作区清理。
  const gitButton = (name: string) => review.getByRole('button', { name, exact: true })
  const managerButton = (name: string) => review.locator('.git-tools').getByRole('button', { name, exact: true })
  await review.locator('.git-statusbar').filter({ hasText: 'test/isolated' }).waitFor()
  await review.locator('.project-name').filter({ hasText: 'review-project' }).first().click()
  await review.locator('.git-branch').filter({ hasText: branch }).waitFor()
  await gitButton('Git 管理').click()
  await managerButton('清理工作区').click()
  await gitButton('确认').click()
  await review.getByText(/暂无其他已登记/).waitFor()
  await review.getByRole('dialog').getByLabel('关闭', { exact: true }).click()
  if (git('worktree', 'list').includes('test/isolated')) throw new Error('清理工作区失败')
  writeFileSync(join(repo, 'draft.txt'), 'untracked')
  await review.locator('.git-refresh').click()
  await review.locator('.git-file-main').filter({ hasText: 'draft.txt' }).waitFor()
  // 等工作区清理的成功通知退出，避免遮挡右上方按钮。
  await review.locator('.ui-notify.tone-success').first().waitFor({ state: 'hidden', timeout: 15000 })
  await gitButton('贮藏').click()
  await review.getByLabel('贮藏说明').fill('smoke stash')
  await managerButton('贮藏改动').click()
  await gitButton('确认').click()
  await managerButton('恢复').click()
  await gitButton('确认').click()
  await review.locator('.git-file-main').filter({ hasText: 'draft.txt' }).waitFor()
  if (readFileSync(join(repo, 'draft.txt'), 'utf8') !== 'untracked') throw new Error('贮藏未恢复')
  git('add', 'draft.txt')
  git('commit', '-qm', 'draft')
  git('checkout', '-qb', 'test/conflict')
  writeFileSync(join(repo, 'draft.txt'), 'theirs\n')
  git('commit', '-qam', 'other side')
  git('checkout', '-q', branch)
  const branchTrigger = bar.getByLabel('切换 Git 分支')
  await branchTrigger.click()
  const branchMenu = review.getByRole('menu', { name: '切换 Git 分支' })
  await branchMenu.getByText('test/conflict', { exact: true }).waitFor()
  const triggerBox = await branchTrigger.boundingBox()
  const menuBox = await branchMenu.boundingBox()
  if (!triggerBox || !menuBox || menuBox.y + menuBox.height > triggerBox.y - 3) {
    throw new Error('加载分支后菜单未与底部分支按钮保持间距')
  }
  await branchMenu.press('Escape')
  writeFileSync(join(repo, 'draft.txt'), 'ours\n')
  git('commit', '-qam', 'our side')
  try { git('merge', '--no-edit', 'test/conflict') } catch { /* 预期冲突 */ }
  await review.locator('.git-refresh').click()
  await review.locator('.git-group:has(.is-conflicted) .git-file-main').click()
  await managerButton('保留双方').click()
  await managerButton('确认合并并暂存').click()
  await gitButton('确认').click()
  await review.locator('.git-group:has(.is-staged) .git-file-main').waitFor()
  await gitButton('继续或中止').click()
  await managerButton('继续').click()
  await gitButton('确认').click()
  await review.getByText('工作区干净，没有待提交的改动。').waitFor()
  if (git('show', 'HEAD:draft.txt').trim() !== 'ours\ntheirs') throw new Error('冲突合并结果不正确')
  console.log('git stash, conflict and worktree cleanup: ok')

  await relaunchedApp.close()
  relaunchedApp = null
  await checkColdBootQuit()
  console.log('cold boot quit: ok')
  console.log('smoke: ok')
} finally {
  // 二次确认的用例会让应用真的退出，此时 close() 已经没有窗口可关。
  try {
    await app.close()
  } catch {
    /* 已退出 */
  }
  try {
    await relaunchedApp?.close()
  } catch {
    /* 已退出 */
  }
  rmSync(home, { recursive: true, force: true })
}
