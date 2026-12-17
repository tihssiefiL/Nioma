/**
 * 项目内置终端 M0 原型验证脚本。
 *
 * 不依赖真实模型凭据：使用占位渠道配置跳过首次引导，隔离 HOME 与临时项目，
 * 不发任何模型请求。默认验证开发构建（out/main/index.js），可用 `--exe` 指向
 * 安装包里的可执行文件验证打包后的应用。
 *
 * 覆盖：打开前不启动宿主、确认后创建、双 PTY 独立、ASCII/中文输入输出、
 * Ctrl+C 中断、背压期间另一标签仍可输入、自然退出与标签关闭。
 *
 * 用法：
 *   bun run scripts/e2e-terminal.ts
 *   bun run scripts/e2e-terminal.ts --exe "apps/desktop/release/mac-arm64/Nioma.app/Contents/MacOS/Nioma"
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import type { ElectronApplication, Page } from 'playwright'

const exeIndex = process.argv.indexOf('--exe')
const packagedExe = exeIndex >= 0 ? resolve(process.argv[exeIndex + 1] ?? '') : null

const home = mkdtempSync(join(tmpdir(), 'nioma-terminal-home-'))
const project = mkdtempSync(join(tmpdir(), 'nioma-terminal-proj-'))
mkdirSync(join(project, '子 目录(1)'), { recursive: true })
writeFileSync(join(project, 'README.md'), 'terminal m0\n')

// 带子进程与孙进程的测试服务：孙进程监听端口，用来验证关闭标签后进程树是否被清理。
const fixture = join(project, 'server.js')
writeFileSync(
  fixture,
  `const { spawn } = require('node:child_process')
const port = process.argv[2]
const role = process.argv[3] ?? 'parent'
if (role === 'listen') {
  require('node:http').createServer((req, res) => res.end('ok')).listen(Number(port), '127.0.0.1', () => {
    console.log('FIXTURE_LISTENING ' + port)
  })
  setInterval(() => {}, 1000)
} else {
  spawn(process.execPath, [__filename, port, role === 'parent' ? 'child' : 'listen'], { stdio: 'inherit' })
  setInterval(() => {}, 1000)
}
`,
)

const now = Date.now()
// 占位渠道：只为跳过首次引导，脚本不会向它发任何请求。
writeFileSync(
  join(home, 'channels.json'),
  JSON.stringify([
    {
      id: 'm0-channel',
      provider: 'openai',
      label: '占位渠道',
      baseUrl: 'https://example.invalid/v1',
      models: ['m0-placeholder'],
      createdAt: now,
      updatedAt: now,
    },
  ]),
)
writeFileSync(
  join(home, 'projects.json'),
  JSON.stringify({
    version: 1,
    projects: [{ id: 'm0-project', name: 'm0 项目', root: project, createdAt: now, updatedAt: now }],
    sessions: [
      {
        id: 'default',
        projectId: 'm0-project',
        mode: 'agent',
        title: '默认会话',
        channelId: '',
        modelId: '',
        status: 'idle',
        createdAt: now,
        updatedAt: now,
      },
    ],
  }),
)
writeFileSync(
  join(home, 'ui.json'),
  JSON.stringify({
    theme: 'dark',
    selection: { mode: 'agent', projectId: 'm0-project', sessionId: 'default' },
  }),
)

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home
env.NIOMA_DISABLE_UPDATE_CHECK = '1'
delete env.ELECTRON_RENDERER_URL

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`)
}

function nodeServices(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ app }) =>
    app.getAppMetrics().filter((metric) => metric.serviceName === 'node.mojom.NodeService').length,
  )
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  message: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: unknown
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      last = error
    }
    if (Date.now() > deadline) {
      throw new Error(`超时：${message}${last instanceof Error ? `（${last.message}）` : ''}`)
    }
    await new Promise((done) => setTimeout(done, 150))
  }
}

interface TerminalRow {
  id: string
  state: string
}

function listTerminals(page: Page): Promise<TerminalRow[]> {
  return page.evaluate(() =>
    (
      window as unknown as {
        nioma: { terminal: { list(id: string): Promise<Array<{ id: string; state: string }>> } }
      }
    ).nioma.terminal.list('m0-project'),
  )
}

/** 当前可见的终端屏幕文本（隐藏标签的屏幕仍在 DOM 里，需要排除）。 */
function visibleScreenText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const body = document.querySelector('.terminal-dock-body:not([hidden])')
    return body?.textContent ?? ''
  })
}

async function typeInActiveTerminal(page: Page, text: string): Promise<void> {
  await page.locator('.terminal-dock-body:not([hidden]) .terminal-host').click()
  await page.keyboard.type(text)
}

async function waitForScreen(page: Page, text: string, timeoutMs = 10_000): Promise<void> {
  await page.waitForFunction(
    (target) => {
      const body = document.querySelector('.terminal-dock-body:not([hidden])')
      return body?.textContent?.includes(target) ?? false
    },
    text,
    { timeout: timeoutMs },
  )
}

function canBindPort(port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const server = createServer()
    server.once('error', () => resolvePort(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolvePort(true))
    })
  })
}

async function pickFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port
      server.close(() => resolvePort(port))
    })
  })
}

function controlServerAlive(port: number): Promise<boolean> {
  return new Promise((resolveAlive) => {
    const socket = createConnection({ port, host: '127.0.0.1' })
    socket.once('connect', () => {
      socket.end()
      resolveAlive(true)
    })
    socket.once('error', () => resolveAlive(false))
  })
}

let app: ElectronApplication | null = null
let failed = false

try {
  app = await electron.launch(
    packagedExe
      ? { executablePath: packagedExe, env }
      : { args: [resolve('apps/desktop/out/main/index.js')], env },
  )
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  console.log(`启动方式：${packagedExe ? `安装包 ${packagedExe}` : '开发构建 out/main/index.js'}`)

  // 1. 打开前不启动终端宿主
  const button = page.locator('.workspace-shortcuts').getByRole('button', { name: '终端', exact: true })
  await button.waitFor({ timeout: 30_000 })
  const before = await nodeServices(app)
  console.log(`✓ 打开前未启动终端宿主（Node utility 进程数：${before}，仅 Agent 运行时）`)

  // 2. 首次打开：确认提示后仅创建一个 PTY
  await button.click()
  await page.getByText('终端以你的系统账户运行').waitFor({ timeout: 5_000 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const dock = document.querySelector<HTMLElement>('.terminal-dock')
      if (dock?.querySelector('.terminal-starting')) {
        dock.dataset.sawStartup = 'true'
        observer.disconnect()
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
    document.addEventListener('transitionrun', (event) => {
      const dock = event.target
      if (event.propertyName === 'height' && dock instanceof HTMLElement && dock.matches('.terminal-dock')) {
        dock.dataset.motion = dock.inert ? 'closing' : 'opening'
      }
    })
  })
  await page.getByRole('button', { name: '打开终端' }).click()

  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 1 && list[0]?.state === 'running' ? list : null
    },
    '终端 1 进入 running 状态',
  )
  const after = await nodeServices(app)
  assert(after === before + 1, `打开后应新增 1 个终端宿主进程（之前 ${before}，之后 ${after}）`)
  console.log('✓ 确认后创建 1 个终端（running），新增 1 个终端宿主进程')

  const dock = page.getByRole('region', { name: '项目终端' })
  const firstId = (await listTerminals(page))[0]?.id
  const waitForDock = (motion: 'opening' | 'closing') => page.waitForFunction((motion) => {
    const panel = document.querySelector<HTMLElement>('.terminal-dock')
    return panel?.dataset.motion === motion && panel.getAnimations().length === 0 &&
      (motion === 'opening' ? panel.offsetHeight > 0 : panel.offsetHeight === 0)
  }, motion, { timeout: 3000 })
  await waitForDock('opening')
  assert(await dock.getAttribute('data-saw-startup') === 'true', '冷启动应显示终端启动提示')
  await dock.locator('.terminal-starting').waitFor({ state: 'hidden', timeout: 3000 })
  const height = await dock.evaluate((panel) => panel.offsetHeight)
  await button.click()
  await waitForDock('closing')
  await dock.waitFor({ state: 'hidden' })
  assert(await button.getAttribute('aria-pressed') === 'false', '收起后工具栏应取消高亮')
  await button.click()
  await waitForDock('opening')
  await dock.waitFor({ state: 'visible' })
  assert(await dock.evaluate((panel) => panel.offsetHeight) === height, '展开后应恢复原高度')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await button.click()
  await button.click()
  assert(await dock.evaluate((panel) => panel.getAnimations().length === 0), '减弱动态效果时应立即切换')
  await page.emulateMedia({ reducedMotion: null })
  const restored = await listTerminals(page)
  assert(restored.length === 1 && restored[0]?.id === firstId && restored[0]?.state === 'running', '收起再展开应复用终端')
  console.log('✓ 右下角终端按钮收起和展开，同一终端保持运行')

  // 在隔离配置下压低上限，验证设置往返、顶部通知和即时恢复。
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.locator('.settings-nav').getByRole('button', { name: '终端', exact: true }).click()
  const projectLimit = page.getByLabel('单个项目上限')
  const windowLimit = page.getByLabel('整个窗口上限')
  const saveLimits = page.getByRole('button', { name: '保存上限' })
  await projectLimit.waitFor()
  assert(await projectLimit.inputValue() === '12' && await windowLimit.inputValue() === '24', '默认标签上限应为 12 / 24')
  await projectLimit.fill('1')
  await saveLimits.click()
  await page.locator('.settings-back').click()
  await dock.waitFor({ state: 'visible', timeout: 3000 })
  await page.getByText('设置已保存', { exact: true }).waitFor()
  await page.locator('.ui-notify.tone-success .ui-notify-close').click()
  await page.locator('.ui-notify.tone-success').waitFor({ state: 'hidden' })
  const errors = page.locator('.ui-notify.tone-error')
  for (let i = 0; i < 2; i++) {
    await page.getByRole('button', { name: '新建终端' }).click()
    await errors.nth(i).waitFor({ timeout: 3000 })
  }
  const message = await errors.first().innerText()
  assert(message.includes('项目上限为 1 个') && !/TERMINAL_|Error|terminal:create/.test(message), '上限提示应只显示中文说明')
  const firstNotice = await errors.first().elementHandle()
  await errors.first().getByLabel('关闭通知').click()
  await page.waitForFunction((notice) => !notice.isConnected, firstNotice, { timeout: 3000 })
  assert(await errors.count() === 1, '关闭首条通知不应影响第二条')
  await errors.getByText('调整终端上限').click()
  await page.getByRole('button', { name: '恢复默认值' }).click()
  await saveLimits.click()
  await page.locator('.settings-back').click()
  await dock.waitFor({ state: 'visible', timeout: 3000 })
  assert((await listTerminals(page))[0]?.id === firstId, '设置往返应保留原终端')
  console.log('✓ 终端上限即时生效，连续报错时首条可关闭，设置往返保留终端')

  // 3. 第二个终端：独立 PTY，互不串输出
  await page.getByRole('button', { name: '新建终端' }).click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 2 && list.every((item) => item.state === 'running') ? list : null
    },
    '终端 2 进入 running 状态',
  )
  await typeInActiveTerminal(page, 'echo SECOND_TAB_OK\r')
  await waitForScreen(page, 'SECOND_TAB_OK')
  assert(!(await visibleScreenText(page)).includes('FIRST_TAB_OK'), '终端 2 不应出现终端 1 的输出')

  await page.getByRole('button', { name: '终端 1', exact: true }).click()
  await typeInActiveTerminal(page, 'echo FIRST_TAB_OK\r')
  await waitForScreen(page, 'FIRST_TAB_OK')
  await typeInActiveTerminal(page, 'echo 中文_终端_M0\r')
  await waitForScreen(page, '中文_终端_M0')
  console.log('✓ 两个 PTY 独立运行，ASCII 与中文输入输出正常')

  // 4. Ctrl+C 中断前台任务，Shell 保持可用
  await typeInActiveTerminal(page, 'sleep 30\r')
  await new Promise((done) => setTimeout(done, 400))
  await page.keyboard.press('Control+c')
  await typeInActiveTerminal(page, 'echo AFTER_CTRL_C\r')
  await waitForScreen(page, 'AFTER_CTRL_C')
  console.log('✓ Ctrl+C 中断 sleep 后 Shell 可继续输入')

  // 5. 背压：终端 1 持续输出时，终端 2 仍能输入
  await typeInActiveTerminal(page, 'yes\r')
  await new Promise((done) => setTimeout(done, 1_500))
  await page.getByRole('button', { name: '终端 2', exact: true }).click()
  await typeInActiveTerminal(page, 'echo TAB2_ALIVE\r')
  await waitForScreen(page, 'TAB2_ALIVE', 8_000)
  await page.getByRole('button', { name: '终端 1', exact: true }).click()
  await page.locator('.terminal-dock-body:not([hidden]) .terminal-host').click()
  await page.keyboard.press('Control+c')
  await typeInActiveTerminal(page, 'echo TAB1_RECOVERED\r')
  await waitForScreen(page, 'TAB1_RECOVERED', 8_000)
  console.log('✓ 终端 1 持续输出期间终端 2 仍可输入；中断后终端 1 恢复')

  // 5b. 关闭带子进程/孙进程的测试服务：端口可重新绑定，另一个标签与外部对照服务存活
  const fixturePort = await pickFreePort()
  const controlPort = await pickFreePort()
  const controlServer = createServer()
  await new Promise<void>((resolveListen) => controlServer.listen(controlPort, '127.0.0.1', resolveListen))
  await typeInActiveTerminal(page, `node ${JSON.stringify(fixture)} ${fixturePort} parent\r`)
  await waitForScreen(page, `FIXTURE_LISTENING ${fixturePort}`, 15_000)
  assert(await controlServerAlive(controlPort), '外部对照服务应在监听')

  // 切到终端 2 确认另一个标签仍可用
  await page.getByRole('button', { name: '终端 2', exact: true }).click()
  await typeInActiveTerminal(page, 'echo OTHER_TAB_STILL_ALIVE\r')
  await waitForScreen(page, 'OTHER_TAB_STILL_ALIVE')

  // 从终端 2 直接关闭后台的终端 1，确认后释放端口。
  await page.locator('.terminal-dock-tab').getByRole('button', { name: '关闭终端 1', exact: true }).click()
  await page.getByRole('heading', { name: '关闭终端 1？' }).waitFor({ timeout: 3000 })
  assert(await page.locator('.terminal-dock-tab.is-active').innerText() === '终端 2', '关闭后台标签不应先切换标签')
  await page.getByRole('button', { name: '结束终端' }).click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 1 ? list : null
    },
    '关闭终端 1 后只剩 1 个终端',
  )
  await new Promise((done) => setTimeout(done, 500))
  const rebound = await canBindPort(fixturePort)
  assert(rebound, `关闭标签后 ${fixturePort} 端口应可重新绑定（原进程未完全回收）`)
  assert(await controlServerAlive(controlPort), '外部对照服务不应受影响')
  await typeInActiveTerminal(page, 'echo OTHER_TAB_AFTER_CLOSE\r')
  await waitForScreen(page, 'OTHER_TAB_AFTER_CLOSE')
  controlServer.close()
  console.log('✓ 关闭含子进程/孙进程的测试服务后端口可重新绑定，另一标签与外部服务存活')

  // 6. Shell 自然退出：保留只读屏幕与退出码，关闭不再二次确认
  // 现在只剩终端 2（重新编号为「终端 1」），先切回它
  await page.getByRole('button', { name: /^终端 1/ }).click()
  await typeInActiveTerminal(page, 'exit\r')
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.filter((item) => item.state === 'exited').length === 1 ? list : null
    },
    'Shell 退出后状态变为 exited',
  )
  await page.getByRole('button', { name: '关闭终端 1', exact: true }).click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 0 ? true : null
    },
    '关闭已退出标签后元数据释放',
  )
  console.log('✓ Shell 自然退出后状态 exited（只读屏幕保留），关闭只读标签直接释放')

  console.log('M0 原型验证通过')
} catch (error) {
  failed = true
  console.error(error instanceof Error ? error.stack ?? error.message : error)
} finally {
  try {
    await app?.close()
  } catch {
    // ignore
  }
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}

if (failed) process.exit(1)
