/**
 * 元素拾取验收：点选 → 元素卡片 → 源码跳转 → 带进提问。
 *
 * 关键设计：探针应用**建在临时项目里**（node_modules 用符号链接复用仓库依赖），
 * 这样开发服务器给的 `/src/components/OrderCard.tsx` 能真正解析到项目文件 ——
 * 否则「点击源码位置打开预览」根本没法验证，只能验到「找不到」。
 *
 * 运行：bun run build && bun run scripts/e2e-pick.ts
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ask, prepareHarness } from './lib/e2e-harness'

const PORT = 5199
const TARGET = `http://localhost:${PORT}/`

const ORDER_CARD = `import './card.css'

export function OrderCard({ price }: { price: string }) {
  return (
    <div className="card">
      <span className="price">{price}</span>
    </div>
  )
}
`

const FILES: Record<string, string> = {
  'README.md': '# 拾取验收\n',
  'package.json': JSON.stringify({ name: 'pick-probe', private: true, type: 'module' }),
  'vite.config.ts': "import react from '@vitejs/plugin-react'\nimport { defineConfig } from 'vite'\n\nexport default defineConfig({ plugins: [react()] })\n",
  'index.html': '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>源码定位探针</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
  'src/main.tsx': "import { createRoot } from 'react-dom/client'\nimport { App } from './App'\n\ncreateRoot(document.getElementById('root')!).render(<App />)\n",
  'src/App.tsx': "import { OrderCard } from './components/OrderCard'\n\nexport function App() {\n  return (\n    <main style={{ padding: 24, fontFamily: 'system-ui' }}>\n      <h1>订单确认</h1>\n      <OrderCard price=\"¥NaN\" />\n    </main>\n  )\n}\n",
  'src/components/OrderCard.tsx': ORDER_CARD,
  'src/components/card.css': '.card {\n  border: 1px solid #ddd;\n  border-radius: 8px;\n  padding: 12px;\n}\n\n.price {\n  font-size: 18px;\n  color: #c00;\n}\n',
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`拾取验收失败: ${message}`)
}

async function waitForServer(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // 还没起来
    }
    await new Promise((done) => setTimeout(done, 300))
  }
  throw new Error(`开发服务器 ${url} 未在 ${timeoutMs}ms 内就绪`)
}

const harness = prepareHarness({ prefix: 'pick', projectFiles: FILES })
let vite: ChildProcess | null = null

try {
  // 探针应用的依赖走符号链接，避免在临时目录里重新装一遍。
  symlinkSync(resolve('node_modules'), join(harness.project, 'node_modules'), 'dir')
  mkdirSync(join(harness.project, 'src', 'components'), { recursive: true })
  // prepareHarness 已经按 projectFiles 建好文件；这里只补 vite 需要的目录结构。

  vite = spawn('bunx', ['vite', '--port', String(PORT), '--strictPort'], {
    cwd: harness.project,
    stdio: 'ignore',
  })
  await waitForServer(TARGET)
  console.log('探针应用已启动:', TARGET)

  const { app, page } = await harness.launch()

  const turn = await ask(
    page,
    `用 page_open 打开 ${TARGET} ，然后用一句话告诉我页面标题。不要用别的工具。`,
    300_000,
    '直接打开这个地址。',
  )
  console.log('轮次:', turn.state.slice(-24), '｜步骤:', turn.steps.join(', '))
  assert(turn.state.endsWith(':done'), `打开页面失败: ${turn.state.slice(-60)}`)

  // 用面板上的真实按钮发起拾取。
  await page.getByRole('button', { name: /选元素|点选元素/ }).click()
  await page.waitForTimeout(900)

  // 在页面里点 .price：坐标取元素中心，拾取器用 elementFromPoint 定位。
  const clicked = await app.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]
    const children = win?.contentView.children as unknown as Array<{ webContents?: Electron.WebContents }> | undefined
    const contents = children?.find((child) => child.webContents)?.webContents
    if (!contents) return { ok: false, reason: 'no page view' }
    return contents.executeJavaScript(
      `(() => {
        const el = document.querySelector('.price');
        if (!el) return { ok: false, reason: 'no .price' };
        const rect = el.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        document.elementFromPoint(x, y).dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y }),
        );
        return { ok: true };
      })()`,
      true,
    ) as Promise<{ ok: boolean; reason?: string }>
  })
  console.log('页面点击:', JSON.stringify(clicked))
  assert(clicked.ok, `页面点击失败: ${clicked.reason ?? ''}`)

  await page.waitForTimeout(1500)

  const card = await page.evaluate(() => {
    const root = document.querySelector('.page-picked')
    if (!root) return null
    return {
      selector: root.querySelector('.page-picked-selector')?.textContent?.trim() ?? '',
      rows: [...root.querySelectorAll('.page-picked-row')].map((row) => row.textContent?.trim() ?? ''),
      link: root.querySelector('.page-picked-link')?.textContent?.trim() ?? null,
    }
  })
  console.log('元素卡片:', JSON.stringify(card))
  assert(card !== null, '点选后没有出现元素卡片')
  assert(card.selector.includes('price'), `卡片选择器不对: ${card.selector}`)
  const joined = card.rows.join(' | ')
  assert(joined.includes('OrderCard'), `卡片没有组件链: ${joined}`)
  assert(card.link !== null, '源码位置不是可点击的链接')

  // 点击源码位置：应当在预览里打开那个文件。
  await page.locator('.page-picked-link').click()
  await page.waitForTimeout(1200)
  const preview = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('.side-preview-tab, [role="tab"]')].map((el) => el.textContent?.trim() ?? '')
    const body = document.querySelector('.side-panel-body')?.textContent ?? ''
    return {
      tabs,
      showsFile: body.includes('OrderCard') || body.includes('export function'),
      error: document.querySelector('.page-picked-error')?.textContent ?? null,
    }
  })
  console.log('预览状态:', JSON.stringify({ tabs: preview.tabs.slice(-4), showsFile: preview.showsFile, error: preview.error }))
  assert(preview.error === null, `点击源码位置报错: ${preview.error}`)
  assert(preview.showsFile, '预览没有打开 OrderCard.tsx')

  // 带进提问：模型不该再反问是哪个元素。
  const followUp = await ask(page, '把这个元素的字号改成 14px。', 300_000)
  console.log('追问轮次:', followUp.state.slice(-24), '｜步骤:', followUp.steps.join(', '))
  console.log('回复:', followUp.answer.slice(0, 240).replace(/\n/g, ' '))
  assert(followUp.state.endsWith(':done'), `追问轮次未完成: ${followUp.state.slice(-60)}`)
  assert(
    !/哪个元素|哪一个元素|具体是哪个/.test(followUp.answer),
    `模型仍在反问是哪个元素: ${followUp.answer.slice(0, 200)}`,
  )

  await app.close()
  console.log('pick e2e: ok')
} finally {
  if (vite) vite.kill()
  harness.cleanup()
}
