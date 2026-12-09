---
name: test-automation
description: 把用户每次都要手动点一遍的页面流程，做成以后改完代码能自动跑、坏了能指出问题在哪的检查；只用于「要让以后反复自动跑」，只是现在看一眼页面不用它。当用户说「每次都要手动点一遍太麻烦」「以后改完能自己跑一遍吗」「帮我加个自动化测试」「给我留个回归测试」时使用。
category: 前端
tags: 自动化测试,回归,playwright
---

# 把手动流程做成自动测试（test-automation）

目标不是「这次跑通」，而是**留下一份以后每次改代码都能跑、坏了能指出哪里的测试**。所以顺序是：先手动走通流程，再写成文件，最后证明它坏了能定位。

## 说话方式（重要）

用户不需要知道工具名和测试术语。回复里用这些说法：

| 不要这样说 | 这样说 |
| --- | --- |
| e2e / 端到端 | 自动化测试、自动检查 |
| spec / 测试用例文件 | 测试文件 |
| assert / 断言 | 检查项、判断 |
| flaky / 偶发失败 | 有时通过有时失败 |
| selector / locator | 页面上的元素 |
| 跑 pipeline / CI | 自动跑一遍 |

必须在回复里出现的技术名词（如 `Playwright`、文件路径）可以说，但要顺带一句中文解释它是什么。用户先用术语时，才跟着用。

## 何时使用

- 用户有一个反复手动验证的流程（登录 → 下单 → 看到成功页）。
- 用户说「每次都得点一遍」「怕以后改坏」「上之前想再测一遍」。
- 不适用：只看一眼页面（用 page-audit）；流程本身还没走通（先走通，别把猜测写成检查项）。

## 先确认被测对象存在（重要）

写检查项之前先确认：用户说的那个页面/流程**真的在项目里**。

- 找不到就**停下来问**：是哪个文件、哪个地址、要不要先跑起来。
- **绝不要自己编一个假页面来"演示"**。检查编出来的东西，等于什么都没检查；用户还会以为自己的流程被覆盖了。
- 可以先把框架搭好（配置、运行命令、一个明显标了「待填真实地址」的占位检查项），但要说清「这部分还没覆盖你的流程」。

## 前置条件

1. **项目要装测试工具**。先看 `package.json` 有没有 `@playwright/test`；没有就告诉用户需要安装（会下载约 100MB 的浏览器），得到同意再装：
   ```bash
   bun add -d @playwright/test
   bunx playwright install chromium
   ```
2. **页面要能打开**：静态 HTML 可以直接用本地文件路径；需要编译的前端先启动开发服务器，测试里指向它。

## 文件放哪

```text
e2e/
  playwright.config.ts
  smoke.spec.ts
```

```ts
// e2e/playwright.config.ts
import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e',
  timeout: 15_000,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: '.nioma/e2e-report.json' }]],
})
```

- `outputFile` 的上级目录（`.nioma/`）要先创建，否则写报告会失败。
- 项目没有 `"type": "module"` 时，测试文件里不要用 `import.meta.url`，改用 `__dirname` 拼路径。

## 写测试的六条规矩

1. **按用户看到的东西找元素**：按钮上的文字、输入框的标签（`getByRole('button', { name: '提交' })`）优先，其次是专门的测试标记，最后才是样式类名。这样改样式不会把测试弄坏。
2. **每个检查项都要能明确判对错**：可见、有这段文字、属性等于某值、数量是几。不要写「看起来正常」。
3. **不要写死等几秒**：用「等到它出现」代替「睡 3 秒」，否则机器慢一点就失败。
4. **每条测试自己开头自己收尾**，不依赖另一条的结果。
5. **一条测试只验一件事**，失败时才好定位。
6. **样式检查比较算出来的值**（如字号 16px），不要比截图——不同系统渲染有差异。

## 示例

```ts
import { expect, test } from '@playwright/test'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const targetUrl = pathToFileURL(resolve(__dirname, '../site/index.html')).href

test('页面标题、卡片字号、点击反馈', async ({ page }) => {
  await page.goto(targetUrl)

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('本地页面验收')
  await expect(page.locator('.card')).toHaveCSS('font-size', '16px')

  await page.getByRole('button', { name: '点我' }).click()
  await expect(page.locator('#status')).toHaveText('已点击')
})
```

## 步骤

1. **先手动走通**：用页面工具（`page_open` / `page_observe` / `page_act`）把流程点一遍，确认每一步的可靠定位和预期结果。这一步产出的是「稳定的找法 + 明确的预期」。
2. **写文件**：按上面的结构落盘。
3. **跑一次**：`bunx playwright test`。失败先修环境（依赖、浏览器、输出目录、模块格式），别急着改检查条件。
4. **连跑三次**：确认不是碰巧通过。
5. **故意改坏验证**：改一处被测页面（比如把字号从 16px 改成 18px），重跑，确认报错说清「期望 16、实际 18、哪个文件第几行」。**这一步是测试真正值钱的证据**。
6. **改回来复跑全绿**，再向用户汇报。

## 汇报模板

```markdown
## 自动化测试已加好

放在：`e2e/playwright.config.ts`、`e2e/smoke.spec.ts`（3 个检查项）
连跑三次：3/3 通过，没有出现有时过有时不过的情况。
坏掉能不能定位：我把卡片字号从 16px 改成 18px 试了一次，它直接报
  「期望 16px、实际 18px，位置在 e2e/smoke.spec.ts 第 12 行」。
已改回原样，现在全绿。
以后加新检查项：照 smoke.spec.ts 的写法往下加就行。
```

## 边界

- 不把密码、真实账号、线上地址写进测试；需要登录时由用户手动登录一次，保存登录状态给测试用。
- 不做压力测试和性能测试（不是这套工具擅长的）。
- 安装依赖前先问用户；大文件下载要说明体积。
- 测试失败时，环境问题和产品问题都要如实区分，不要为了让测试变绿就放宽检查。
