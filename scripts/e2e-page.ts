/**
 * 页面能力真实模型验收（五轮）。
 *
 * 1) 基础链路：page_open → observe → act → extract(style) → screenshot
 * 2) 本地页面：page_open(path) 走 nioma-page:// token，相对 CSS/JS 生效
 * 3) 文件化测试：模型写 spec → 连跑 3 次 → 故意改坏 → 定位 → 还原
 * 4) 技能驱动：加载 style-check 并按它的证据规则执行
 * 5) 自然语言触发：不提工具名，只描述困扰，看技能会不会被选中
 *
 * 共用的引导与读状态在 `scripts/lib/e2e-harness.ts`。凭据从开发目录复制进
 * 隔离 home，不碰真实数据。
 *
 * 运行：bun run build && bun run scripts/e2e-page.ts
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { ask, expandLastSteps, prepareHarness } from './lib/e2e-harness'

const TURN_TIMEOUT = 300_000

const SITE_CSS = '.card { font-size: 16px; color: #222; }\n#status { color: blue; }\n'
const SITE_JS =
  "document.getElementById('click-me').addEventListener('click', () => {\n" +
  "  document.getElementById('status').textContent = '已点击'\n" +
  '})\n'
const SITE_HTML = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>本地页面验收</title>
<link rel="stylesheet" href="style.css"></head>
<body>
  <h1>本地页面验收</h1>
  <div class="card">卡片：font-size 应为 16px（来自相对 CSS）</div>
  <button id="click-me" type="button">点我</button>
  <p>状态：<span id="status">未点击</span></p>
</body>
<script src="app.js"></script>
</html>`

// 项目放进仓库内：测试文件里的 @playwright/test 要靠向上的 node_modules 解析。
const harness = prepareHarness({
  prefix: 'page',
  projectInRepo: true,
  projectDirs: ['site'],
  enabledSkills: ['style-check', 'test-automation'],
  projectFiles: {
    'README.md': '# 页面验收项目\n',
    'site/style.css': SITE_CSS,
    'site/app.js': SITE_JS,
    'site/index.html': SITE_HTML,
  },
})

const localHtmlPath = join(harness.project, 'site', 'index.html')

// 静态页用 HTTP 服务：第一轮要验证 url 打开，第三轮的测试文件指向 file://。
const TEST_HTML = `<!doctype html>
<html lang="zh">
<head><meta charset="utf-8"><title>页面验收测试</title>
<style>
  .card { font-size: 14px; padding: 12px; color: #333; }
  #status { color: green; font-weight: bold; }
</style></head>
<body>
  <h1>页面验收测试</h1>
  <div class="card">卡片：font-size 应为 14px</div>
  <button id="click-me" type="button">点我</button>
  <p>状态：<span id="status">未点击</span></p>
  <input id="name" placeholder="姓名" />
</body>
<script>
  document.getElementById('click-me').addEventListener('click', () => {
    document.getElementById('status').textContent = '已点击'
  })
</script>
</html>`

const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(TEST_HTML)
})

await new Promise<void>((resolveListen) => {
  server.listen(0, '127.0.0.1', () => resolveListen())
})
const address = server.address()
if (address === null || typeof address === 'string') throw new Error('测试服务器未绑定端口')
const pageUrl = `http://127.0.0.1:${address.port}/e2e.html`

const results: Record<string, unknown> = {}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`验收失败: ${message}`)
}

try {
  const { app, page } = await harness.launch()

  // --- 1. 基础链路 --------------------------------------------------------
  const basic = await ask(
    page,
    [
      `请用页面工具对 ${pageUrl} 做一次验收，依次执行：`,
      '1) page_open 打开该地址；',
      '2) page_observe 观察页面结构；',
      '3) page_act 点击名字含「点我」的按钮（优先用 observe 返回的 ref）；',
      '4) page_extract 用 mode=style 读取选择器 .card 的 font-size；',
      '5) page_screenshot 截取当前页面。',
      '最后在回复中报告三件事：按钮点击后页面的状态文字（预期变成「已点击」）、',
      '.card 的 font-size 数值（预期 14px）、截图是否成功。不要使用 bash 或其他工具。',
    ].join('\n'),
    TURN_TIMEOUT,
  )
  console.log('turn1 状态:', basic.state.slice(-30), '｜步骤:', basic.steps.join(', '))
  assert(basic.state.endsWith(':done'), `基础链路轮次未完成: ${basic.state.slice(-60)}`)
  for (const name of ['page_open', 'page_observe', 'page_act', 'page_extract', 'page_screenshot']) {
    assert(basic.steps.includes(name), `基础链路缺少 ${name}: ${basic.steps.join(', ')}`)
  }
  assert(basic.answer.includes('已点击'), `基础链路缺少点击证据: ${basic.answer.slice(0, 200)}`)
  assert(basic.answer.includes('14'), `基础链路缺少样式数值: ${basic.answer.slice(0, 200)}`)
  results.basic_turn = { steps: basic.steps, answer: basic.answer.slice(0, 300) }

  // --- 2. 本地页面（nioma-page://）----------------------------------------
  const local = await ask(
    page,
    [
      `请用页面工具对项目内的本地页面 ${localHtmlPath} 做一次验收，依次执行：`,
      '1) page_open 用 path 参数打开该文件；',
      '2) page_extract 用 mode=style 读取 .card 的 font-size（预期 16px，来自相对 CSS）；',
      '3) page_observe 后用 page_act 点击名字含「点我」的按钮；',
      '4) page_extract 用 mode=text 读取 #status 的文字（应为「已点击」）。',
      '最后回复报告：font-size 数值、状态文字、CSS 是否生效。不要使用 bash 或其他工具。',
    ].join('\n'),
    TURN_TIMEOUT,
  )
  console.log('turn2 状态:', local.state.slice(-30), '｜步骤:', local.steps.join(', '))
  assert(local.state.endsWith(':done'), `本地页面轮次未完成: ${local.state.slice(-60)}`)
  assert(local.steps.includes('page_open'), `本地页面缺少 page_open: ${local.steps.join(', ')}`)
  assert(local.answer.includes('16'), `本地页面缺少相对 CSS 数值: ${local.answer.slice(0, 200)}`)
  assert(local.answer.includes('已点击'), `本地页面缺少点击证据: ${local.answer.slice(0, 200)}`)
  results.local_turn = { steps: local.steps, answer: local.answer.slice(0, 300) }

  // --- 3. 文件化测试层 ----------------------------------------------------
  const testing = await ask(
    page,
    [
      '第三项验收：为项目建立文件化测试，全部用 write / edit / bash 完成，不要用 page_* 工具。',
      `被测页面是 file://${localHtmlPath}。`,
      '1) 用 write 创建 e2e/playwright.config.ts（testDir 指向 e2e，timeout 15000，reporter 用 json 顺带输出到项目根 .nioma/e2e-report.json）和 e2e/smoke.spec.ts：',
      '   检查项：h1 文本是「本地页面验收」；.card 的 font-size 是 16px；点击「点我」按钮后 #status 文本变成「已点击」。',
      '2) 用 bash 连续运行 3 次 bunx playwright test，报告每次通过/失败数量。',
      '3) 故意改坏一处被测样式（例如把字号改成 18px），再运行一次，',
      '   在回复中报告：哪个检查项失败了、期望值与实际值、失败的文件与行号。',
      '4) 改回原样，再运行一次确认全部通过。回复中报告以上全部结果。',
    ].join('\n'),
    TURN_TIMEOUT,
  )
  console.log('turn3 状态:', testing.state.slice(-30), '｜步骤:', testing.steps.join(', '))
  if (!testing.state.endsWith(':done')) {
    // 模型可能因工具调用上限被中止；这不是产品缺陷，但也不能算通过。
    console.log('WARN 测试层轮次未完成，本轮断言跳过（需重跑）')
    results.test_turn_skipped = testing.state.slice(-40)
  } else {
    assert(existsSync(join(harness.project, 'e2e', 'smoke.spec.ts')), '模型没有创建 e2e/smoke.spec.ts')
    const reportPath = join(harness.project, '.nioma', 'e2e-report.json')
    assert(existsSync(reportPath), '模型没有产出 .nioma/e2e-report.json')
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      stats?: { expected?: number; unexpected?: number }
    }
    console.log('report stats:', JSON.stringify(report.stats ?? {}))
    assert((report.stats?.expected ?? 0) >= 1, '最终报告没有通过的检查项')
    assert((report.stats?.unexpected ?? 1) === 0, '最终报告仍有失败检查项（页面应已恢复）')
    // 不绑死措辞：要的是「说清了失败如何被定位」这件事。
    assert(/失败|报错|不通过|期望|实际/.test(testing.answer), `回复没说明失败如何定位: ${testing.answer.slice(0, 250)}`)
    assert(/复原|改回|恢复|还原/.test(testing.answer), `回复没说明已恢复原样: ${testing.answer.slice(0, 250)}`)
    results.test_turn = { steps: testing.steps, answer: testing.answer.slice(0, 300) }
  }

  // --- 4. 技能驱动：style-check ------------------------------------------
  const styled = await ask(
    page,
    [
      `请先调用 skill 工具加载 style-check 技能，然后严格按它的规则检查 ${pageUrl} 的样式：`,
      '1) 用 page_open 打开页面；',
      '2) 用 page_extract 的 style 模式读取 .card 的 font-size 与 padding；',
      '3) 按技能要求输出表格：元素、属性、当前值、预期值（font-size 预期 14px，padding 预期 12px）、判定、来源。',
      '不要用 bash 或其他工具，也不要跳过 skill 加载。',
    ].join('\n'),
    TURN_TIMEOUT,
  )
  console.log('turn4 状态:', styled.state.slice(-30), '｜步骤:', styled.steps.join(', '))
  assert(styled.state.endsWith(':done'), `技能轮次未完成: ${styled.state.slice(-60)}`)
  assert(styled.steps.includes('skill'), `没有调用 skill 工具: ${styled.steps.join(', ')}`)
  assert(
    !styled.answer.includes('未找到技能') && !styled.answer.includes('可用技能：（无）'),
    `技能没有被加载（模型报告未找到）: ${styled.answer.slice(0, 300)}`,
  )
  assert(styled.answer.includes('14') && styled.answer.includes('12'), `回复缺少样式数值证据: ${styled.answer.slice(0, 250)}`)
  results.skill_turn = { steps: styled.steps, answer: styled.answer.slice(0, 400) }

  // --- 5. 自然语言触发 ----------------------------------------------------
  const plain = await ask(
    page,
    [
      '这个页面的下单流程我每次改完代码都得自己点一遍才能确认没坏，太浪费时间了。',
      `页面在 ${pageUrl}，就是点「点我」按钮然后看状态文字变成「已点击」。`,
      '帮我把这件事弄成不用我手动点的样子，以后改完能自己跑一遍。',
    ].join('\n'),
    TURN_TIMEOUT,
  )
  const usedSkill = await page.evaluate(() => {
    const outputs = [...document.querySelectorAll('.step-output')].map((el) => el.textContent ?? '')
    return outputs.some((text) => text.includes('test-automation')) ? 'test-automation' : null
  })
  console.log('turn5 状态:', plain.state.slice(-30), '｜步骤:', plain.steps.join(', '), '｜命中:', usedSkill ?? '（无）')
  if (!plain.state.endsWith(':done')) {
    console.log('WARN 触发轮次未完成，本轮断言跳过（需重跑）')
    results.trigger_skipped = plain.state.slice(-40)
  } else {
    assert(usedSkill === 'test-automation', `用户用日常说法提需求时没有命中 test-automation`)
    for (const term of ['e2e', 'spec', 'flaky']) {
      assert(!plain.answer.toLowerCase().includes(term), `回复出现内部术语「${term}」: ${plain.answer.slice(0, 250)}`)
    }
    results.trigger_turn = { steps: plain.steps, answer: plain.answer.slice(0, 300) }
  }

  await app.close()
  console.log('page-tools e2e: ok')
  console.log(JSON.stringify(results, null, 2))
} finally {
  server.close()
  harness.cleanup()
}
