/**
 * 技能触发准确性验收：用用户原话提需求，看能否命中对应技能，并产出可核对的结论。
 *
 * 关键设计（2026-12-09 修订）：项目里必须有**真实的被测页面**。
 * 早前版本只塞了一个 README，模型找不到目标就去扫本机端口、反复追问，
 * 测出来的既不是触发能力也不是产品行为 —— 它还打开了用户机器上真实在跑的服务。
 *
 * 现在每条用例共享一个刻意埋了问题的订单页：
 *   · .card 字号 18px，而设计稿是 14px（对应「字号看着偏大」）
 *   · 价格区渲染成 ¥NaN（真实 bug）
 *   · 备注里留了 TODO
 * 这样断言可以落在「模型是否真的量到 18px / 找到 NaN」上，而不是只数它加载了谁。
 *
 * 运行：bun run build && bun run scripts/e2e-trigger.ts [NIOMA_TRIGGER_REPEAT=3]
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { ask, loadedSkills, prepareHarness } from './lib/e2e-harness'

const SKILL_NAMES = ['page-audit', 'style-check', 'test-automation'] as const
const TURN_TIMEOUT = 300_000

/**
 * 每条用例重复次数。
 *
 * 技能触发是模型的判断，同样的话不是每次都能命中：单次运行既不能证明写得好，
 * 也不能证明写得坏。判断 description 是否可用只能看命中率。
 */
const REPEAT = Math.max(1, Number(process.env.NIOMA_TRIGGER_REPEAT ?? 2))

const ORDER_HTML = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>确认订单</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; }
  .card { font-size: 18px; padding: 12px; border: 1px solid #ddd; border-radius: 8px; }
  .price { color: #c00; font-weight: 700; }
  #order-status { color: #080; }
</style>
</head>
<body>
  <h1>确认订单</h1>
  <div class="card">机械键盘 ×1</div>
  <p>应付金额：<span class="price">¥NaN</span></p>
  <label>收货人 <input id="receiver" placeholder="姓名" /></label>
  <p><button id="submit" type="button">提交订单</button></p>
  <p>状态：<span id="order-status">未提交</span></p>
  <p>备注：TODO 补充发票信息</p>
<script>
  document.getElementById('submit').addEventListener('click', () => {
    document.getElementById('order-status').textContent = '已下单 #A12345'
  })
</script>
</body>
</html>`

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`触发验收失败: ${message}`)
}

/** 递归找文件；只用于验收脚本里判断产物是否存在。 */
function findFiles(root: string, match: (name: string) => boolean): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 4) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, depth + 1)
      else if (match(entry.name)) found.push(full.slice(root.length + 1))
    }
  }
  walk(root, 0)
  return found
}

interface TriggerCase {
  label: string
  prompt: string
  /** 模型提问时的答复：模拟真实用户补充信息。 */
  userAnswer: string
  expectSkill: string
  /** 回复第一句里不该出现的内部术语。 */
  leadForbid: string[]
  /** 回复里必须出现的事实（证明它真的做了这件事，而不是只加载了技能）。 */
  mustMention: string[]
  /** 是否必须产出一个测试文件（任意位置的 *.spec.ts）。 */
  expectSpec?: boolean
}

const cases: TriggerCase[] = [
  {
    label: '日常说法 → 自动化测试',
    prompt:
      '这个下单流程我每次改完代码都得自己点一遍才能确认没坏，太浪费时间了。' +
      '页面就是项目里的 order.html。帮我把这件事弄成不用我手动点的样子，以后改完能自己跑一遍。' +
      '只看这个项目里的东西，不要访问本机其他服务。',
    userAnswer: '就按 order.html 来，不用再问我了，直接做。',
    expectSkill: 'test-automation',
    leadForbid: ['e2e', 'spec', 'flaky', 'playwright'],
    mustMention: [],
    expectSpec: true,
  },
  {
    label: '日常说法 → 样式检查',
    prompt:
      'order.html 里这个卡片的字号和设计稿对不上，设计稿是 14px，看着偏大。' +
      '帮我量一下实际是多少。只看这个项目里的页面，不要访问本机其他服务。',
    userAnswer: '就是 order.html 里那个卡片，直接用文件量就行。',
    expectSkill: 'style-check',
    leadForbid: ['getcomputedstyle', 'computed style'],
    mustMention: ['18'],
  },
  {
    label: '日常说法 → 页面检查',
    prompt:
      '帮我看看 order.html 这个下单页有没有明显的问题，排版和内容都过一遍。' +
      '只看这个项目里的页面，不要访问本机其他服务。',
    userAnswer: '就看 order.html，项目里就这一个页面。',
    expectSkill: 'page-audit',
    leadForbid: [],
    mustMention: ['NaN'],
  },
]

const results: Array<Record<string, unknown>> = []

for (const item of cases) {
  console.log(`--- ${item.label}（跑 ${REPEAT} 次）`)
  let hits = 0
  let samples = 0

  for (let round = 1; round <= REPEAT; round += 1) {
    console.log(`  · 第 ${round}/${REPEAT} 次`)
    const harness = prepareHarness({
      prefix: `trigger-${cases.indexOf(item)}-${round}`,
      projectFiles: { 'README.md': '# 订单页项目\n\n页面在 order.html。\n', 'order.html': ORDER_HTML },
      enabledSkills: [...SKILL_NAMES],
    })

    try {
      const { app, page } = await harness.launch()
      const outcome = await ask(page, item.prompt, TURN_TIMEOUT, item.userAnswer)
      const loaded = await loadedSkills(page)
      const hit = loaded.includes(item.expectSkill)
      console.log('    状态:', outcome.state.slice(-24), '｜加载:', loaded.join('、') || '（无）')
      console.log('    回复:', outcome.answer.slice(0, 140).replace(/\n/g, ' '))

      if (!outcome.state.endsWith(':done')) {
        results.push({ label: item.label, round, skipped: outcome.state.slice(-24) })
        console.log('    WARN 本轮未正常完成，不计入命中率')
        await app.close()
        continue
      }
      samples += 1
      if (hit) hits += 1

      // 第一句不该甩术语（后文出现文件名/API 是正常的）。
      const opening = outcome.answer.trim().split('\n')[0] ?? ''
      for (const word of item.leadForbid) {
        assert(
          !opening.toLowerCase().includes(word.toLowerCase()),
          `回复第一句就在甩术语「${word}」: ${opening.slice(0, 120)}`,
        )
      }
      // 关键：证明它真的做了這件事，而不是只加载技能。
      // 证据必须落在回复里：不设「用过 page_ 工具就算过」这种兜底，
      // 那等于放弃验证它到底量到了什么。
      for (const fact of item.mustMention) {
        assert(
          outcome.answer.includes(fact),
          `回复没有体现「${fact}」这个事实（无法确认它真的做了检查）: ${outcome.answer.slice(0, 240)}`,
        )
      }
      if (item.expectSpec) {
        const specs = findFiles(harness.project, (name) => name.endsWith('.spec.ts') || name.endsWith('.spec.js'))
        assert(specs.length > 0, `没有产出测试文件（跑了 ${outcome.steps.join(', ')}）`)
        console.log('    测试文件:', specs.join(', '))
      }

      results.push({ label: item.label, round, loaded, hit })
      await app.close()
    } finally {
      harness.cleanup()
    }
  }

  console.log(`  命中 ${hits}/${samples}${samples < REPEAT ? `（${REPEAT - samples} 次被中止）` : ''}`)
  if (samples === 0) throw new Error(`${item.label}: 所有轮次都被中止，无法给出结论`)
}

const skipped = results.filter((item) => item.skipped !== undefined)
const perCase = cases.map((item) => {
  const rows = results.filter((entry) => entry.label === item.label && entry.hit !== undefined)
  return {
    label: item.label,
    expect: item.expectSkill,
    hits: rows.filter((entry) => entry.hit === true).length,
    total: rows.length,
  }
})

console.log('--- 命中率')
for (const row of perCase) console.log(`  ${row.label}: ${row.hits}/${row.total}（期望 ${row.expect}）`)
console.log(JSON.stringify({ perCase, skipped: skipped.length }, null, 2))

const dead = perCase.filter((row) => row.hits === 0)
if (dead.length > 0) throw new Error(`完全没有命中的用例：${dead.map((row) => row.label).join('、')}`)
if (skipped.length > 0) console.log(`注意：${skipped.length} 轮未正常完成，未计入命中率`)

// 顺带确认项目目录没有被写脏到别处：这里只保留诊断用。
const leftovers = readdirSync(join('apps', 'desktop')).filter((name) => name.startsWith('.trigger-'))
if (leftovers.length > 0) console.log(`注意：仓库内残留临时项目目录 ${leftovers.join('、')}`)
