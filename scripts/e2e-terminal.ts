/**
 * 项目内置终端验收脚本（第二阶段）。
 *
 * 无模型凭据：走共用 harness 的无凭据模式（占位渠道跳过首次引导），隔离 HOME
 * 与临时项目，不发任何模型请求。默认验证开发构建（out/main/index.js），
 * 可用 `--exe` 指向安装包里的可执行文件验证打包后的应用。
 *
 * 覆盖：打开前不启动宿主、确认后创建、双 PTY 独立、计算结果标记（避免命令回显
 * 误判）、中文输入输出、尺寸变化、Ctrl+C 中断、持续输出期间另一标签仍可输入、
 * 带孙进程的临时端口服务关闭后端口可重绑、自然退出只读与退出码、关闭标签释放。
 *
 * 用法：
 *   bun run scripts/e2e-terminal.ts
 *   bun run scripts/e2e-terminal.ts --exe "apps/desktop/release/mac-arm64/Nioma.app/Contents/MacOS/Nioma"
 */
import { createConnection, createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { prepareHarness } from './lib/e2e-harness'

const exeIndex = process.argv.indexOf('--exe')
const packagedExe = exeIndex >= 0 ? resolve(process.argv[exeIndex + 1] ?? '') : undefined

/** 夹具由终端里的 Shell 执行：用测试环境已知运行时的绝对路径，不依赖 PATH。 */
const runtimePath = process.execPath

const fixtureSource = `const { spawn } = require('node:child_process')
const mode = process.argv[2] || 'print'
const arg = process.argv[3] || ''
function markerFor(seed) {
  return 'MARK_' + [...seed].reverse().join('') + '_' + seed.length
}
if (mode === 'print') {
  console.log(markerFor(arg))
  process.exit(0)
} else if (mode === 'wait') {
  console.log('WAIT_READY')
  setInterval(() => {}, 1000)
} else if (mode === 'flood') {
  let i = 0
  setInterval(() => {
    for (let k = 0; k < 200; k += 1) {
      console.log('FLOOD_LINE_' + (i++) + ' ' + 'x'.repeat(60))
    }
  }, 10)
} else if (mode === 'exit') {
  console.log('EXIT_MARK_' + [...arg].reverse().join(''))
  process.exit(Number(process.argv[4] || 7))
} else if (mode === 'service') {
  const port = arg
  if (mode === 'service' && process.argv[4] === 'listen') {
    require('node:http').createServer((req, res) => res.end('ok')).listen(Number(port), '127.0.0.1', () => {
      console.log('FIXTURE_LISTENING ' + port)
    })
    setInterval(() => {}, 1000)
  } else {
    spawn(process.execPath, [__filename, 'service', port, process.argv[4] === 'child' ? 'listen' : 'child'], { stdio: 'inherit' })
    setInterval(() => {}, 1000)
  }
} else {
  console.log('UNKNOWN_MODE')
  process.exit(2)
}
`

const harness = prepareHarness({
  prefix: 'terminal',
  noCredentials: true,
  projectDirs: ['子 目录(1)'],
  projectFiles: {
    'README.md': 'terminal e2e\n',
    'fixture.cjs': fixtureSource,
  },
  ...(packagedExe ? { exe: packagedExe } : {}),
  ready: { selector: '.workspace-shortcuts' },
})
const project = harness.project
const fixture = join(project, 'fixture.cjs')
const PROJECT_ID = 'terminal-project'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`)
}

function nodeServices(app: ElectronApplication): Promise<number> {
  return app
    .evaluate(({ app: electronApp }) => electronApp.getAppMetrics())
    .then(
      (metrics) =>
        (metrics as Array<{ serviceName?: string }>).filter(
          (metric) => metric.serviceName === 'node.mojom.NodeService',
        ).length,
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
    await new Promise((done) => setTimeout(done, 120))
  }
}

interface TerminalRow {
  id: string
  state: string
  reason?: string
}

function listTerminals(page: Page): Promise<TerminalRow[]> {
  return page.evaluate(
    (projectId) =>
      (
        window as unknown as {
          nioma: {
            terminal: {
              list(id: string): Promise<Array<{ id: string; state: string; reason?: string }>>
            }
          }
        }
      ).nioma.terminal.list(projectId),
    PROJECT_ID,
  )
}

/** 当前可见终端屏幕文本（只有当前活动标签的宿主节点挂在 Dock 里）。 */
function visibleScreenText(page: Page): Promise<string> {
  return visualRows(page)
}

async function typeInActiveTerminal(page: Page, text: string): Promise<void> {
  await page.locator('.terminal-dock-body .terminal-host').click()
  await page.keyboard.type(text)
}

async function waitForScreen(page: Page, text: string, timeoutMs = 10_000): Promise<void> {
  await page.waitForFunction(
    (target) => {
      const rows = document.querySelector('.terminal-dock-body .xterm-rows')
      return rows?.textContent?.includes(target) ?? false
    },
    text,
    { timeout: timeoutMs },
  )
}

function quote(value: string): string {
  return `"${value}"`
}

function fixtureCommand(...args: Array<string | number>): string {
  return [quote(runtimePath), quote(fixture), ...args.map((arg) => String(arg))].join(' ')
}

/** 经剪贴板粘贴并回车：用于含中文的命令（系统输入法验收另行人工执行）。 */
async function pasteAndEnter(page: Page, text: string): Promise<void> {
  await page.evaluate(async (value) => {
    const api = (window as unknown as { nioma: { clipboard: { write(text: string): Promise<void> } } })
      .nioma.clipboard
    await api.write(value)
  }, text)
  await page.locator('.terminal-dock-body .terminal-host').click()
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+Shift+V')
  // 粘贴走异步剪贴板读取与分片队列：等文本真正出现在屏幕上再回车。
  await waitForScreen(page, text.slice(-6), 5_000)
  await page.keyboard.press('Enter')
}

async function runPrint(page: Page, seed: string, timeoutMs = 12_000): Promise<string> {
  const marker = `MARK_${[...seed].reverse().join('')}_${seed.length}`
  const command = fixtureCommand('print', seed)
  // 含中文/非 ASCII 的命令走剪贴板粘贴：合成键盘输入在 Chromium 里会触发
  // composition 事件，Enter 可能停在未提交状态；真实系统输入法验收另行人工执行。
  if (/[^\x20-\x7e]/.test(command)) {
    await pasteAndEnter(page, `${command}`)
  } else {
    await typeInActiveTerminal(page, `${command}\r`)
  }
  try {
    await waitForScreen(page, marker, timeoutMs)
  } catch (error) {
    const tail = await visualRows(page)
    throw new Error(`等待标记 ${marker} 超时；屏幕尾部：${tail.slice(-400)}`)
  }
  return marker
}

/** 只读 xterm 的可见行文本（不含 xterm 注入的样式表），用于断言与失败诊断。 */
function visualRows(page: Page): Promise<string> {
  return page.evaluate(() => {
    const rows = document.querySelector('.terminal-dock-body .xterm-rows')
    return rows?.textContent ?? ''
  })
}

async function selectTabByIndex(page: Page, index: number): Promise<void> {
  await page.locator('.terminal-dock-tab-main').nth(index).click()
  await page.locator('.terminal-dock-body .terminal-host').waitFor({ timeout: 5_000 })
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
let activePage: Page | null = null
let controlServer: ReturnType<typeof createServer> | null = null
let failed = false

try {
  const launched = await harness.launch()
  app = launched.app
  const page = launched.page
  activePage = page
  console.log(`启动方式：${packagedExe ? `安装包 ${packagedExe}` : '开发构建 out/main/index.js'}`)

  // 1. 打开前不启动终端宿主
  const terminalButton = page.locator('.workspace-shortcuts').getByRole('button', { name: '终端', exact: true })
  await terminalButton.waitFor({ timeout: 30_000 })
  const before = await nodeServices(app)
  console.log(`✓ 打开前未启动终端宿主（Node utility 进程数：${before}，仅 Agent 运行时）`)

  // 2. 首次打开：确认提示后仅创建一个 PTY
  await terminalButton.click()
  await page.getByText('终端以你的系统账户运行').waitFor({ timeout: 5_000 })
  await page.getByRole('button', { name: '打开终端', exact: true }).click()

  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 1 && list[0]?.state === 'running' ? list : null
    },
    '终端 1 进入 running 状态',
  )
  const after = await nodeServices(app)
  assert(after === before + 1, `打开后应新增 1 个终端宿主进程（之前 ${before}，之后 ${after}）`)
  const firstTabName = await page.locator('.terminal-dock-tab-main').first().innerText()
  console.log(`✓ 确认后创建 1 个终端（running），新增 1 个终端宿主进程；标签名「${firstTabName.trim()}」`)

  // 2b. 关窗协调取消：弹定向确认，取消后窗口与终端都保持原样
  await page.evaluate(() => window.nioma.ui.closeWindow())
  await page.getByRole('heading', { name: '关闭窗口前结束终端？' }).waitFor({ timeout: 5_000 })
  await page.locator('.ui-modal').filter({ hasText: '关闭窗口前结束终端？' }).getByRole('button', { name: '取消' }).click()
  await new Promise((done) => setTimeout(done, 400))
  const afterCancel = await listTerminals(page)
  assert(
    afterCancel.length === 1 && afterCancel[0]?.state === 'running',
    '取消关窗后终端应保持运行',
  )
  console.log('✓ 关窗定向确认取消后，窗口与运行中的终端保持原样')

  // 3. 第二个终端：独立 PTY，互不串输出（用夹具计算出的标记，避免命令回显误判）
  await page.getByRole('button', { name: '新建终端', exact: true }).click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 2 && list.every((item) => item.state === 'running') ? list : null
    },
    '终端 2 进入 running 状态',
  )
  const markerB = await runPrint(page, 'bravo')
  assert((await visibleScreenText(page)).includes(markerB), '终端 2 应显示自己的计算结果')
  await selectTabByIndex(page, 0)
  const markerA = await runPrint(page, 'alpha')
  assert(markerA !== markerB, '两个标签应各自得到不同的计算结果')
  assert(!(await visibleScreenText(page)).includes(markerB), '终端 1 不应出现终端 2 的输出')
  await selectTabByIndex(page, 1)
  assert(!(await visibleScreenText(page)).includes(markerA), '终端 2 不应出现终端 1 的输出')
  await selectTabByIndex(page, 0)
  await runPrint(page, 'cjk测试')
  console.log('✓ 两个 PTY 独立运行，计算结果双向核对通过，ASCII 与中文输入输出正常')

  // 4. Ctrl+C 中断前台任务，Shell 保持可用
  await typeInActiveTerminal(page, `${fixtureCommand('wait')}\r`)
  await waitForScreen(page, 'WAIT_READY')
  await page.keyboard.press('Control+c')
  const markerAfterInterrupt = await runPrint(page, 'charlie', 10_000)
  assert((await visibleScreenText(page)).includes(markerAfterInterrupt), 'Ctrl+C 后 Shell 应可继续输入')
  console.log('✓ Ctrl+C 中断前台任务后 Shell 可继续输入')

  // 5. 持续输出期间另一标签仍可输入；中断后恢复
  await typeInActiveTerminal(page, `${fixtureCommand('flood')}\r`)
  await waitForScreen(page, 'FLOOD_LINE_', 10_000)
  await selectTabByIndex(page, 1)
  const markerWhileFlood = await runPrint(page, 'delta', 10_000)
  assert((await visibleScreenText(page)).includes(markerWhileFlood), '终端 1 持续输出期间终端 2 仍应可输入')
  await selectTabByIndex(page, 0)
  await typeInActiveTerminal(page, '')
  await page.locator('.terminal-dock-body .terminal-host').click()
  await page.keyboard.press('Control+c')
  const markerRecovered = await runPrint(page, 'echo', 12_000)
  assert((await visibleScreenText(page)).includes(markerRecovered), '中断持续输出后终端 1 应恢复')
  console.log('✓ 终端 1 持续输出期间终端 2 仍可输入；中断后终端 1 恢复')

  // 6. 窗口尺寸变化后仍可输入（尺寸变化不打断终端）
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (win) win.setSize(1000, 700)
  })
  const markerResized = await runPrint(page, 'resize', 12_000)
  assert((await visibleScreenText(page)).includes(markerResized), '窗口尺寸变化后终端应继续可用')
  console.log('✓ 窗口尺寸变化后终端仍可输入并输出')

  // 7. 关闭带子进程/孙进程的测试服务：端口可重新绑定，另一标签与外部对照服务存活
  const fixturePort = await pickFreePort()
  const controlPort = await pickFreePort()
  controlServer = createServer()
  await new Promise<void>((resolveListen) =>
    controlServer!.listen(controlPort, '127.0.0.1', resolveListen),
  )
  await typeInActiveTerminal(page, `${fixtureCommand('service', fixturePort)}\r`)
  await waitForScreen(page, `FIXTURE_LISTENING ${fixturePort}`, 15_000)
  assert(await controlServerAlive(controlPort), '外部对照服务应在监听')

  await selectTabByIndex(page, 1)
  const markerOther = await runPrint(page, 'foxtrot', 10_000)
  assert((await visibleScreenText(page)).includes(markerOther), '关闭前另一标签应仍可用')

  await selectTabByIndex(page, 0)
  await page.locator('.terminal-dock-tab.is-active .terminal-dock-tab-close').click()
  await page.getByRole('button', { name: '结束终端' }).click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 1 ? list : null
    },
    '关闭终端 1 后只剩 1 个终端',
  )
  await waitFor(async () => (await canBindPort(fixturePort)) === true, '关闭后原端口应可重新绑定', 6_000)
  assert(await controlServerAlive(controlPort), '外部对照服务不应受影响')
  await selectTabByIndex(page, 0)
  const markerAfterClose = await runPrint(page, 'golf', 10_000)
  assert((await visibleScreenText(page)).includes(markerAfterClose), '关闭终端 1 后另一标签应仍可用')
  console.log('✓ 关闭含子进程/孙进程的测试服务后 5 秒内端口可重新绑定，另一标签与外部服务存活')

  // 8. Shell 自然退出：保留只读屏幕与退出码
  await typeInActiveTerminal(page, 'exit 7\r')
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.filter((item) => item.state === 'exited').length === 1 ? list : null
    },
    'Shell 退出后状态变为 exited',
  )
  // 退出码显示在终端面板的详情栏（xterm 屏幕之外）
  await page.locator('.terminal-dock-detail').filter({ hasText: '退出码 7' }).waitFor({ timeout: 8_000 })
  // 关闭已退出标签：不再二次确认，直接释放
  await page.locator('.terminal-dock-tab.is-active .terminal-dock-tab-close').click()
  await waitFor(
    async () => {
      const list = await listTerminals(page)
      return list.length === 0 ? true : null
    },
    '关闭已退出标签后元数据释放',
  )
  console.log('✓ Shell 自然退出后状态 exited（只读屏幕与退出码保留），关闭只读标签直接释放')

  console.log('内置终端第二阶段验收通过')
} catch (error) {
  failed = true
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  try {
    if (activePage && !activePage.isClosed()) {
      const rows = await visualRows(activePage)
      console.error('当前屏幕尾部：', rows.slice(-500))
      console.error(
        '当前焦点：',
        await activePage.evaluate(() => `${document.activeElement?.tagName}.${document.activeElement?.className}`),
      )
      console.error(
        '终端列表：',
        JSON.stringify(await listTerminals(activePage)),
      )
    }
  } catch {
    // 诊断失败不影响清理
  }
} finally {
  try {
    controlServer?.close()
  } catch {
    // ignore
  }
  // 测试收尾先结束终端（走无交互的 close），避免退出协调弹窗阻塞 app.close()。
  try {
    if (activePage && !activePage.isClosed()) {
      await activePage.evaluate(async (projectId) => {
        const api = (window as unknown as {
          nioma: {
            terminal: {
              list(id: string): Promise<Array<{ id: string }>>
              close(id: string): Promise<{ released: boolean }>
            }
          }
        }).nioma.terminal
        const items = await api.list(projectId).catch(() => [])
        for (const item of items) await api.close(item.id).catch(() => undefined)
      }, PROJECT_ID)
    }
  } catch {
    // ignore
  }
  try {
    const closing = app?.close()
    if (closing) {
      await Promise.race([
        closing,
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ])
    }
  } catch {
    // ignore
  }
  try {
    app?.process().kill()
  } catch {
    // ignore
  }
  harness.cleanup()
}

if (failed) process.exit(1)
