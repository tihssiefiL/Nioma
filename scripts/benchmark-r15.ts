/**
 * M8 第三阶段（第十五轮）专项桌面性能评测：大型 Markdown 弹性渲染、消息导航与会话侧栏、
 * 输入/大文本粘贴、会话缓存真实淘汰。真实 Electron 生产构建 + 隔离数据目录 + 本地 Mock Provider。
 *
 * 用法：
 *   bun run scripts/benchmark-r15.ts --suite markdown --samples 2 --label after
 *   bun run scripts/benchmark-r15.ts --suite navigation --samples 1 --label after
 *   bun run scripts/benchmark-r15.ts --suite input --samples 1 --label after
 *   bun run scripts/benchmark-r15.ts --suite cache --samples 1 --label after
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import {
  createBenchEnvironment,
  createMockProvider,
  environmentInfo,
  instrumentPoll,
  launchBenchApp,
  readAgentResources,
  readProcessMetrics,
  readRendererCdpMetrics,
  readRenderMetrics,
  type BenchEnvironment,
  type MockProvider,
} from './lib/desktop-benchmark'

interface Options {
  suite: string
  samples: number
  out: string | null
  label: string
}

function parseArgs(argv: string[]): Options {
  const options: Options = { suite: 'markdown', samples: 1, out: null, label: 'unlabeled' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    const next = (): string => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} 缺少参数`)
      return value
    }
    if (arg === '--suite') options.suite = next()
    else if (arg.startsWith('--suite=')) options.suite = arg.slice('--suite='.length)
    else if (arg === '--samples') options.samples = Math.max(1, Number(next()) || 1)
    else if (arg.startsWith('--samples=')) options.samples = Math.max(1, Number(arg.slice('--samples='.length)) || 1)
    else if (arg === '--out') options.out = next()
    else if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length)
    else if (arg === '--label') options.label = next()
    else if (arg.startsWith('--label=')) options.label = arg.slice('--label='.length)
  }
  return options
}

const round = (value: number, digits = 1): number => {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

function summarize(values: number[]): Record<string, number> {
  const sorted = [...values].sort((a, b) => a - b)
  const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))] ?? 0
  const mean = values.reduce((sum, v) => sum + v, 0) / Math.max(1, values.length)
  return {
    n: values.length,
    min: round(sorted[0] ?? 0),
    median: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted[sorted.length - 1] ?? 0),
    mean: round(mean),
  }
}

function summarizeRows(rows: Array<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { n: rows.length }
  const keys = new Set<string>()
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key)
  for (const key of keys) {
    const values = rows
      .map((row) => row[key])
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (values.length > 0) out[key] = summarize(values)
  }
  return out
}

function gitState(): { commit: string | null; dirty: boolean } {
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  const status = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' })
  return {
    commit: rev.status === 0 ? rev.stdout.trim() : null,
    dirty: (status.stdout ?? '').split('\n').filter(Boolean).length > 0,
  }
}

async function closeApp(app: ElectronApplication | null): Promise<void> {
  if (!app) return
  try {
    await app.close()
  } catch {
    /* ignore */
  }
}

function cleanupEnv(env: BenchEnvironment): void {
  try {
    rmSync(env.harness.home, { recursive: true, force: true })
    rmSync(env.harness.project, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

async function waitLastAssistant(page: Page, marker: string, timeout = 120_000): Promise<void> {
  await page.waitForFunction(
    (expected) => {
      const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
      return nodes.length > 0 && (nodes[nodes.length - 1]?.textContent ?? '').includes(expected)
    },
    marker,
    { timeout },
  )
}

async function waitSessionSettled(page: Page): Promise<void> {
  await page.waitForTimeout(180)
}

interface Collector {
  stop(): Promise<{
    longTasks: number[]
    longTaskTotalMs: number
    longTaskMaxMs: number
    frames: number[]
    frameP50: number
    frameP95: number
    frameMax: number
  }>
}

async function installCollector(page: Page): Promise<Collector> {
  await page.evaluate(() => {
    const w = window as unknown as { __r15?: Record<string, unknown> }
    const state = {
      longTasks: [] as number[],
      frames: [] as number[],
      running: true,
      raf: 0,
      last: performance.now(),
      obs: null as PerformanceObserver | null,
    }
    w.__r15 = state
    try {
      state.obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) state.longTasks.push(entry.duration)
      })
      state.obs.observe({ entryTypes: ['longtask'] })
    } catch {
      state.obs = null
    }
    const tick = (now: number): void => {
      if (!state.running) return
      state.frames.push(now - state.last)
      state.last = now
      state.raf = requestAnimationFrame(tick)
    }
    state.raf = requestAnimationFrame(tick)
  })
  return {
    stop: async () =>
      page.evaluate(() => {
        const state = (window as unknown as { __r15?: {
          longTasks: number[]
          frames: number[]
          running: boolean
          raf: number
          obs: PerformanceObserver | null
        } }).__r15!
        state.running = false
        cancelAnimationFrame(state.raf)
        state.obs?.disconnect()
        const frames = state.frames.filter((value) => value > 0 && value < 5000).sort((a, b) => a - b)
        const pick = (q: number): number => frames[Math.min(frames.length - 1, Math.max(0, Math.ceil(frames.length * q) - 1))] ?? 0
        const longTasks = [...state.longTasks]
        return {
          longTasks,
          longTaskTotalMs: longTasks.reduce((sum, value) => sum + value, 0),
          longTaskMaxMs: longTasks.length > 0 ? Math.max(...longTasks) : 0,
          frames,
          frameP50: pick(0.5),
          frameP95: pick(0.95),
          frameMax: frames[frames.length - 1] ?? 0,
        }
      }),
  }
}

async function measurePage(page: Page, app: ElectronApplication): Promise<Record<string, unknown>> {
  const render = await readRenderMetrics(page)
  const cdp = await readRendererCdpMetrics(page)
  const proc = await readProcessMetrics(app)
  const agent = await readAgentResources(page)
  return {
    domNodes: render.domNodes,
    mountedMessages: render.mountedMessageIds.length,
    cdpNodes: cdp.nodes,
    rendererHeapUsedMB: cdp.jsHeapUsed === null ? null : round(cdp.jsHeapUsed / 1024 / 1024, 2),
    rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
    mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
    gpuRssMB: round(proc.gpuRss / 1024 / 1024, 2),
    utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
    agent,
  }
}

/* ------------------------------------------------------------------------- */
/* 大型 Markdown 场景                                                         */
/* ------------------------------------------------------------------------- */

function repeatTo(text: string, size: number): string {
  return text.repeat(Math.ceil(size / text.length)).slice(0, size)
}

function mixedMarkdown(size: number, marker: string, seed = 0): string {
  const parts: string[] = [`# ${marker}${seed}\n\n`]
  let current = parts[0]!.length
  let index = 0
  while (current < size) {
    const chunk = [
      `## 第 ${index} 节\n\n`,
      `段落 ${index}：用于测量复杂 Markdown 的解析、节点创建与布局成本，包含 **加粗**、\`inline-${index}\` 与 [安全链接](https://example.com/${index})。${'说明文字'.repeat(20)}\n\n`,
      `- 列表 ${index}-a：第一项\n- 列表 ${index}-b：第二项\n- 列表 ${index}-c：第三项\n\n`,
      `| 模块 | 状态 | 耗时 |\n| --- | --- | --- |\n| m-${index} | 通过 | ${index * 3}ms |\n| n-${index} | 观察 | ${index * 5}ms |\n\n`,
      '```ts\n' +
        Array.from({ length: 12 }, (_, line) => `const v${index}_${line} = ${line} // 合成代码`).join('\n') +
        '\n```\n\n',
      `> 引用块 ${index}：保持可读与可复制。\n\n`,
    ].join('')
    parts.push(chunk)
    current += chunk.length
    index += 1
  }
  parts.push(`\n\nTAIL-MARK-${marker}\n`)
  return parts.join('')
}

function plainText(size: number, marker: string): string {
  return `${marker}\n\n` + repeatTo('普通段落文本用于大型纯文本渲染基线。\n\n', Math.max(0, size - marker.length - 12))
}

function largeCode(lines: number, marker: string): string {
  const body = Array.from({ length: lines }, (_, i) =>
    i % 9 === 0
      ? `// ${marker} 段落 ${i}`
      : i % 5 === 0
        ? `export function handler${i}(input: string): string { return input.trim() }`
        : `const value_${i} = ${i} + " 合成代码内容用于大型代码渲染基线"`,
  ).join('\n')
  return `## ${marker}\n\n\`\`\`typescript\n${body}\n\`\`\`\n\n结论段落 END-${marker}`
}

function largeTable(rows: number, marker: string): string {
  const body = Array.from(
    { length: rows },
    (_, row) =>
      `| module-${row} | ${row % 3 === 0 ? '通过' : '观察'} | 第 ${row} 行说明与风险摘要 | ${row * 3}ms |`,
  ).join('\n')
  return `## ${marker}\n\n| 模块 | 状态 | 说明 | 耗时 |\n| --- | --- | --- | --- |\n${body}\n\n表格结束 END-${marker}`
}

function manyCodeBlocks(count: number, linesEach: number, marker: string): string {
  const parts = [`# ${marker}\n\n`]
  for (let i = 0; i < count; i += 1) {
    parts.push(
      `## 代码块 ${i}\n\n`,
      `说明 ${i}：\n\n`,
      '```ts\n',
      Array.from({ length: linesEach }, (_, line) => `const block${i}_${line} = ${line}`).join('\n'),
      '\n```\n\n',
    )
  }
  parts.push(`END-${marker}`)
  return parts.join('')
}

function nestedLists(depth: number, marker: string): string {
  const parts = [`# ${marker}\n\n`]
  for (let i = 0; i < depth; i += 1) {
    const indent = '  '.repeat(i % 6)
    parts.push(`${indent}- 嵌套列表项 ${i}：${'引用与列表混排内容'.repeat(4)}\n`)
    if (i % 7 === 0) parts.push(`${indent}> 引用 ${i}：块级引用内容用于排版测量。\n`)
  }
  parts.push(`\nEND-${marker}`)
  return parts.join('\n')
}

interface MarkdownScenario {
  id: string
  manifest: { id: string; marker: string; turns: number; build: (index: number) => { index: number; markdownText?: string; toolOutputBytes?: number; stepCount?: number; mixed?: boolean } }
  /** 点击后要等待的文本标记。 */
  marker: string
  /** B11 类：跟踪窗口与 DOM。 */
  detail?: boolean
}

function markdownScenarios(): MarkdownScenario[] {
  const single = (
    id: string,
    marker: string,
    text: string,
  ): MarkdownScenario => ({
    id,
    marker,
    manifest: {
      id,
      marker,
      turns: 1,
      build: (index) => ({ index, markdownText: text }),
    },
  })
  const b11Turns = 80
  const b11Complex = new Set(Array.from({ length: 12 }, (_, i) => 44 + i * 3))
  return [
    single('B1-10KB-plain', 'MARK-B1', plainText(10_000, 'MARK-B1')),
    single('B2-40KB-mixed', 'MARK-B2', mixedMarkdown(40_000, 'MARK-B2')),
    single('B3-100KB-mixed', 'MARK-B3', mixedMarkdown(100_000, 'MARK-B3')),
    single('B4-500KB-mixed', 'MARK-B4', mixedMarkdown(500_000, 'MARK-B4')),
    single('B5-1000-lines-code', 'MARK-B5', largeCode(1000, 'MARK-B5')),
    single('B6-5000-lines-code', 'MARK-B6', largeCode(5000, 'MARK-B6')),
    single('B7-20000-lines-code', 'MARK-B7', largeCode(20_000, 'MARK-B7')),
    single('B8-500-row-table', 'MARK-B8', largeTable(500, 'MARK-B8')),
    single('B9-2000-row-table', 'MARK-B9', largeTable(2000, 'MARK-B9')),
    single('B10-30-code-blocks', 'MARK-B10', manyCodeBlocks(30, 40, 'MARK-B10')),
    {
      id: 'B11-80msgs-12x40KB',
      marker: 'MARK-B11',
      detail: true,
      manifest: {
        id: 'B11',
        marker: 'MARK-B11',
        turns: b11Turns,
        build: (index) => ({
          index,
          markdownText: b11Complex.has(index)
            ? mixedMarkdown(40_000, `MARK-B11-COMPLEX-${index}`, index)
            : `这是第 ${index} 轮普通回复，包含简短说明与 \`value_${index}\`。\n\nEND-${index}`,
        }),
      },
      // 等待窗口内最后一个复杂消息的起始标记（弹性预览也包含开头）。
    },
    {
      id: 'B12-expand-collapse',
      marker: 'MARK-B12',
      manifest: {
        id: 'B12',
        marker: 'MARK-B12',
        turns: 1,
        build: (index) => ({ index, markdownText: mixedMarkdown(120_000, 'MARK-B12-END', index) }),
      },
    },
    {
      id: 'B13-mixed-code-tools',
      marker: 'MARK-B13',
      manifest: {
        id: 'B13',
        marker: 'MARK-B13',
        turns: 1,
        build: (index) => ({
          index,
          markdownText: `${mixedMarkdown(20_000, 'MARK-B13', index)}\n\n${largeCode(500, 'MARK-B13-CODE')}`,
          toolOutputBytes: 300_000,
          stepCount: 3,
        }),
      },
    },
    single('B15-nested-list-quote', 'MARK-B15', nestedLists(600, 'MARK-B15')),
  ]
}

async function runMarkdownSuite(options: Options): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  for (const scenario of markdownScenarios()) {
    const samples: Array<Record<string, unknown>> = []
    const runs = scenario.id.includes('500KB') || scenario.id.includes('20000') || scenario.id === 'B11-80msgs-12x40KB'
      ? Math.max(1, Math.min(options.samples, 2))
      : options.samples
    for (let sample = 0; sample < runs; sample += 1) {
      const env = createBenchEnvironment({
        prefix: `bench-r15-md-${scenario.id}`,
        sessions: [
          { id: `bench-r15-start-${scenario.id}`, title: 'Markdown 起始', updatedOffset: 0, turns: 0 },
          {
            id: `bench-r15-target-${scenario.id}`,
            title: 'Markdown 目标',
            updatedOffset: 1000,
            turns: scenario.manifest.turns,
            build: scenario.manifest.build as never,
          },
        ],
        activeSessionId: `bench-r15-start-${scenario.id}`,
        projectFiles: { 'README.md': '# bench\n' },
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMessages: 0 })
        app = launched.app
        const page = launched.page
        const collector = await installCollector(page)
        const t0 = performance.now()
        await page.locator('.session-name[title*="Markdown 目标"]').first().click()
        // 等待目标会话渲染稳定：用首条或尾部标记。
        if (scenario.detail) {
          await page.waitForFunction(
            () => document.querySelectorAll('.message.assistant .message-text').length > 0,
            undefined,
            { timeout: 120_000 },
          )
          await page.waitForTimeout(450)
        } else {
          await waitLastAssistant(page, scenario.marker)
          await waitSessionSettled(page)
        }
        const openMs = performance.now() - t0
        const metrics = await measurePage(page, app)
        let expandMs: number | null = null
        let collapseMs: number | null = null
        let afterExpandMetrics: Record<string, unknown> | null = null
        if (scenario.id === 'B12-expand-collapse') {
          // 只对弹性实现存在的按钮操作；旧实现没有分页按钮时记录 null。
          const expandAll = page.getByRole('button', { name: '显示全部内容' })
          if ((await expandAll.count()) > 0) {
            const tExpand = performance.now()
            await expandAll.first().click()
            await page.waitForTimeout(200)
            expandMs = performance.now() - tExpand
            afterExpandMetrics = await measurePage(page, app)
            const collapse = page.getByRole('button', { name: '收起大型内容' })
            if ((await collapse.count()) > 0) {
              const tCollapse = performance.now()
              await collapse.first().click()
              await page.waitForTimeout(120)
              collapseMs = performance.now() - tCollapse
            }
          }
        }
        const collected = await collector.stop()
        samples.push({
          openMs: round(openMs),
          ...metrics,
          longTasks: collected.longTasks.length,
          longTaskTotalMs: round(collected.longTaskTotalMs),
          longTaskMaxMs: round(collected.longTaskMaxMs),
          frameP50: round(collected.frameP50),
          frameP95: round(collected.frameP95),
          frameMax: round(collected.frameMax),
          expandMs: expandMs === null ? null : round(expandMs),
          collapseMs: collapseMs === null ? null : round(collapseMs),
          afterExpandDomNodes: afterExpandMetrics?.domNodes ?? null,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[scenario.id] = { samples, summary: summarizeRows(samples) }
    console.log(
      `[markdown] ${scenario.id}: open=${(results[scenario.id] as { summary: { openMs?: { median: number } } }).summary.openMs?.median ?? 0}ms dom=${(results[scenario.id] as { summary: { domNodes?: { median: number } } }).summary.domNodes?.median ?? 0}`,
    )
  }
  return results
}

/* ------------------------------------------------------------------------- */
/* 消息导航与会话侧栏                                                         */
/* ------------------------------------------------------------------------- */

async function measureMessageNav(options: Options, messageCounts: number[]): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  for (const count of messageCounts) {
    const samples: Array<Record<string, unknown>> = []
    for (let sample = 0; sample < options.samples; sample += 1) {
      const turns = messageCounts.includes(5000) ? count / 2 : count / 2
      const env = createBenchEnvironment({
        prefix: `bench-r15-nav-${count}`,
        sessions: [
          { id: `bench-r15-nav-start-${count}`, title: '导航起始', updatedOffset: 0, turns: 0 },
          { id: `bench-r15-nav-target-${count}`, title: `导航目标 ${count}`, updatedOffset: 1000, turns: Math.round(turns) },
        ],
        activeSessionId: `bench-r15-nav-start-${count}`,
        projectFiles: { 'README.md': '# nav\n' },
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMessages: 0 })
        app = launched.app
        const page = launched.page
        await page.locator(`.session-name[title*="导航目标 ${count}"]`).first().click()
        await page.waitForTimeout(350)
        const collector = await installCollector(page)
        const trigger = page.locator('.message-nav-trigger').first()
        await trigger.waitFor({ timeout: 20_000 })
        const t0 = performance.now()
        // 悬停即展开（点击会先触发 pointerenter 打开再 toggle 关闭）。
        await trigger.hover()
        await page.locator('.message-nav-panel').waitFor({ timeout: 20_000 })
        const openMs = performance.now() - t0
        const mounted = await page.locator('.message-nav-item').count()
        const list = page.locator('.message-nav-list').first()
        const tScroll = performance.now()
        await list.evaluate((el) => {
          el.scrollTop = Math.max(0, el.scrollHeight * 0.6)
          el.dispatchEvent(new Event('scroll', { bubbles: true }))
        })
        await page.waitForTimeout(60)
        const scrollMs = performance.now() - tScroll
        const metrics = await measurePage(page, app)
        const collected = await collector.stop()
        samples.push({
          openMs: round(openMs),
          scrollMs: round(scrollMs),
          mountedItems: mounted,
          totalMessages: count,
          domNodes: metrics.domNodes,
          dialogDomNodes: await page.locator('.message-nav-panel').first().evaluate((el) => el.querySelectorAll('*').length),
          longTaskMaxMs: round(collected.longTaskMaxMs),
          frameP95: round(collected.frameP95),
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`N-${count}-user-messages`] = { samples, summary: summarizeRows(samples) }
    console.log(
      `[nav] ${count} user messages: open=${(results[`N-${count}-user-messages`] as { summary: { openMs?: { median: number } } }).summary.openMs?.median ?? 0}ms mounted=${(results[`N-${count}-user-messages`] as { summary: { mountedItems?: { median: number } } }).summary.mountedItems?.median ?? 0}`,
    )
  }
  return results
}

async function runNavigationSuite(options: Options): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  Object.assign(results, await measureMessageNav(options, [200, 2000, 5000]))
  for (const count of [100, 1000, 5000]) {
    const samples: Array<Record<string, unknown>> = []
    for (let sample = 0; sample < Math.min(options.samples, count >= 5000 ? 1 : options.samples); sample += 1) {
      const sessions = Array.from({ length: count }, (_, index) => ({
        id: `bench-r15-side-${count}-${index}`,
        title: `会话 ${index}`,
        updatedOffset: 2000 + index,
        turns: 0,
      }))
      const env = createBenchEnvironment({
        prefix: `bench-r15-side-${count}`,
        sessions,
        activeSessionId: sessions[0]!.id,
        projectFiles: { 'README.md': '# side\n' },
      })
      let app: ElectronApplication | null = null
      try {
        const t0 = performance.now()
        const launched = await launchBenchApp(env, { expectMessages: 0 })
        app = launched.app
        const page = launched.page
        const shellMs = performance.now() - t0
        const listCount = await page.locator('.session-groups .project-list > li').count()
        const domNodes = await page.locator('.session-groups').last().evaluate((el) => el.querySelectorAll('*').length)
        const scroll = await page.locator('.session-groups').first().evaluate((el) => {
          const t = performance.now()
          el.scrollTop = el.scrollHeight
          el.dispatchEvent(new Event('scroll', { bubbles: true }))
          return new Promise<number>((resolve) => requestAnimationFrame(() => resolve(performance.now() - t)))
        })
        await page.waitForTimeout(80)
        const afterScrollRows = await page.locator('.session-groups .project-list > li').count()
        samples.push({
          shellMs: round(shellMs),
          sessionCount: count,
          renderedRows: listCount,
          afterScrollRows,
          sidebarDomNodes: domNodes,
          scrollFrameMs: round(scroll),
          launch: launched.timings,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`N-${count}-sessions-sidebar`] = { samples, summary: summarizeRows(samples) }
    console.log(
      `[sidebar] ${count} sessions: shell=${(results[`N-${count}-sessions-sidebar`] as { summary: { shellMs?: { median: number } } }).summary.shellMs?.median ?? 0}ms rows=${(results[`N-${count}-sessions-sidebar`] as { summary: { renderedRows?: { median: number } } }).summary.renderedRows?.median ?? 0}`,
    )
  }
  return results
}

/* ------------------------------------------------------------------------- */
/* 输入 / IME / 大文本粘贴                                                    */
/* ------------------------------------------------------------------------- */

async function installInputTracker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __r15input?: { delays: number[]; frames: number[]; lastFrame: number; raf: number; running: boolean } }
    const state = { delays: [] as number[], frames: [] as number[], lastFrame: performance.now(), raf: 0, running: true }
    w.__r15input = state
    const tick = (now: number): void => {
      if (!state.running) return
      state.frames.push(now - state.lastFrame)
      state.lastFrame = now
      state.raf = requestAnimationFrame(tick)
    }
    state.raf = requestAnimationFrame(tick)
    const textarea = document.querySelector<HTMLTextAreaElement>('.composer textarea')
    textarea?.addEventListener('input', (event) => {
      const start = event.timeStamp
      requestAnimationFrame(() => state.delays.push(performance.now() - start))
    })
  })
}

async function readInputTracker(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const state = (window as unknown as { __r15input?: { delays: number[]; frames: number[]; running: boolean; raf: number } }).__r15input
    if (!state) return {}
    state.running = false
    cancelAnimationFrame(state.raf)
    const delays = [...state.delays].sort((a, b) => a - b)
    const frames = state.frames.filter((value) => value > 0 && value < 5000).sort((a, b) => a - b)
    const pick = (values: number[], q: number): number => values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * q) - 1))] ?? 0
    return {
      inputSamples: delays.length,
      inputDelayP50: delays.length ? Math.round(pick(delays, 0.5) * 10) / 10 : null,
      inputDelayP95: delays.length ? Math.round(pick(delays, 0.95) * 10) / 10 : null,
      inputDelayMax: delays.length ? Math.round((delays[delays.length - 1] ?? 0) * 10) / 10 : null,
      frameP50: frames.length ? Math.round(pick(frames, 0.5) * 10) / 10 : null,
      frameP95: frames.length ? Math.round(pick(frames, 0.95) * 10) / 10 : null,
    }
  })
}

async function resetInputTracker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = (window as unknown as { __r15input?: { delays: number[]; frames: number[]; running: boolean; raf: number; lastFrame: number } }).__r15input
    if (!state) return
    state.delays = []
    state.frames = []
    state.lastFrame = performance.now()
    if (!state.running) {
      state.running = true
      const tick = (now: number): void => {
        if (!state.running) return
        state.frames.push(now - state.lastFrame)
        state.lastFrame = now
        state.raf = requestAnimationFrame(tick)
      }
      state.raf = requestAnimationFrame(tick)
    }
  })
}

async function runInputSuite(options: Options, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  const env = createBenchEnvironment({
    prefix: 'bench-r15-input',
    sessions: [
      { id: 'bench-r15-input-target', title: '输入目标', updatedOffset: 100, turns: 30 },
      { id: 'bench-r15-input-b', title: '输入会话 B', updatedOffset: 2000, turns: 5 },
      { id: 'bench-r15-input-c', title: '输入会话 C', updatedOffset: 2100, turns: 5 },
    ],
    activeSessionId: 'bench-r15-input-target',
    projectFiles: { 'README.md': '# input\n' },
  })
  applyMockChannel(env.home, provider.url)
  provider.setHandler(async (ctx) => {
    const text = JSON.stringify(ctx.body)
    const mark = text.includes('BG-INPUT') ? 'BG-INPUT-DONE' : 'INPUT-OK-DONE'
    if (text.includes('BG-INPUT')) {
      for (let i = 0; i < 40; i += 1) {
        ctx.writeChunk({ role: 'assistant', content: `后台流式输出片段 ${i}，包含 **Markdown** 与 \`code\`。\n\n` })
        await ctx.sleep(20)
      }
      ctx.writeChunk({ role: 'assistant', content: `\n\n${mark}` })
      ctx.writeChunk({}, 'stop')
      ctx.end()
      return
    }
    ctx.writeChunk({ role: 'assistant', content: `回复完成：${mark}` })
    ctx.writeChunk({}, 'stop')
    ctx.end()
  })
  let app: ElectronApplication | null = null
  try {
    const launched = await launchBenchApp(env, { expectMessages: 0 })
    app = launched.app
    const page = launched.page
    await instrumentPoll(page)
    await installInputTracker(page)

    // I1 普通输入
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    const tType = performance.now()
    await page.keyboard.type('abcdefghijklmnopqrstuvwxyz0123456789', { delay: 5 })
    const typingMs = performance.now() - tType
    results.I1 = { ...(await readInputTracker(page)), typingMs: round(typingMs) }

    // I2 中文组合输入（合成事件）
    await page.locator('.composer textarea').fill('')
    await resetInputTracker(page)
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
      ta.focus()
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      ta.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: 'nioma' }))
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'nioma', inputType: 'insertCompositionText', isComposing: true }))
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '你好' }))
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: '你好', inputType: 'insertCompositionText' }))
    })
    await page.waitForTimeout(50)
    results.I2 = { ...(await readInputTracker(page)), note: 'synthetic composition events; 真实系统 IME 仍需人工验证' }

    // I3 组合态按 Enter 选词不发送
    await page.locator('.composer textarea').fill('')
    const messagesBefore = await page.locator('.message').count()
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
      ta.focus()
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }))
      ta.value = '候选词'
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: '候选词', inputType: 'insertCompositionText', isComposing: true }))
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await page.waitForTimeout(80)
    const messagesAfterComposeEnter = await page.locator('.message').count()
    await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '候选词' }))
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, data: '候选词', inputType: 'insertCompositionText' }))
    })
    await page.waitForTimeout(60)
    results.I3 = {
      sentDuringComposition: messagesAfterComposeEnter > messagesBefore,
      draftAfterComposition: await page.locator('.composer textarea').inputValue(),
    }

    // I5/I6/I7 粘贴 1 万 / 10 万 / 50 万字符
    for (const [id, length] of [['I5', 10_000], ['I6', 100_000], ['I7', 500_000]] as const) {
      await page.locator('.composer textarea').fill('')
      await resetInputTracker(page)
      const collector = await installCollector(page)
      const paste = await page.evaluate((chars) => {
        const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        const payload = '大文本粘贴测试内容-'.repeat(Math.ceil(chars / 10)).slice(0, chars)
        const t = performance.now()
        setter.call(ta, payload)
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: payload }))
        const sync = performance.now() - t
        return new Promise<{ sync: number; frame: number; len: number }>((resolveFrame) => {
          requestAnimationFrame(() => resolveFrame({ sync, frame: performance.now() - t, len: ta.value.length }))
        })
      }, length)
      const collected = await collector.stop()
      await page.waitForTimeout(30)
      results[id] = {
        ...(await readInputTracker(page)),
        pasteSyncMs: round(paste.sync),
        pasteFrameMs: round(paste.frame),
        length: paste.len,
        expectedLength: length,
        longTaskMaxMs: round(collected.longTaskMaxMs),
      }
    }

    // I8 后台三个会话流式输出期间输入
    await page.locator('.composer textarea').fill('')
    const bgTitles = ['输入会话 B', '输入会话 C']
    for (const title of bgTitles) {
      await page.locator(`.session-name[title*="${title}"]`).first().click()
      await page.locator('.composer textarea').fill('BG-INPUT 后台流式输出')
      await page.locator('.composer-send').click()
      await page.waitForTimeout(80)
    }
    await page.locator('.session-name[title*="输入目标"]').first().click()
    await page.waitForTimeout(150)
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    await page.keyboard.type('foreground-input-during-background-streams', { delay: 6 })
    results.I8 = await readInputTracker(page)

    // I10 粘贴后立即切换会话，再切回保留草稿
    await page.locator('.composer textarea').fill('')
    const bigDraft = await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
      const payload = '切换会话草稿内容-'.repeat(10_000)
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(ta, payload)
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: payload }))
      return payload.length
    })
    await page.locator('.session-name[title*="输入会话 B"]').first().click()
    await page.waitForTimeout(120)
    await page.locator('.session-name[title*="输入目标"]').first().click()
    await page.waitForTimeout(160)
    const restoredLength = await page.locator('.composer textarea').inputValue().then((v) => v.length)
    results.I10 = { pastedLength: bigDraft, restoredLength, preserved: restoredLength === bigDraft }

    // I11 粘贴后立即发送（10 万字符），确认消息可见
    await page.locator('.composer textarea').fill('')
    const sendPayload = '立即发送测试-'.repeat(17_000).slice(0, 100_000)
    await page.evaluate((payload) => {
      const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(ta, payload)
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: payload }))
    }, sendPayload)
    const tSend = performance.now()
    await page.locator('.composer-send').click()
    await page.waitForFunction(
      () => [...document.querySelectorAll('.message.assistant .message-text')].some((node) => (node.textContent ?? '').includes('INPUT-OK-DONE')),
      undefined,
      { timeout: 30_000 },
    )
    const sendMs = performance.now() - tSend
    results.I11 = { sendMs: round(sendMs), sent: true }

    results.pollStats = await page.evaluate(() => (window as unknown as {
      __niomaDiag?: () => { agentEvents?: unknown }
    }).__niomaDiag?.() ?? null).catch(() => null)
  } finally {
    await closeApp(app)
    cleanupEnv(env)
  }
  return results
}

/* ------------------------------------------------------------------------- */
/* 会话缓存真实淘汰                                                           */
/* ------------------------------------------------------------------------- */

async function runCacheSuite(options: Options): Promise<Record<string, unknown>> {
  const samples: Array<Record<string, unknown>> = []
  for (let sample = 0; sample < options.samples; sample += 1) {
    const count = 20
    const sessions = [
      { id: 'bench-r15-cache-start', title: '缓存起始', updatedOffset: 0, turns: 0 },
      ...Array.from({ length: count }, (_, index) => ({
        id: `bench-r15-cache-${index}`,
        title: `缓存会话 ${index}`,
        updatedOffset: 1000 + index * 10,
        turns: 20,
        build: (turn: number) => ({
          index: turn,
          mixed: turn % 5 === 0,
          markdownText: turn === 19
            ? mixedMarkdown(24_000, `CACHE-${index}`, turn)
            : `缓存会话 ${index} 第 ${turn} 轮回复。\n\n- 条目 A\n- 条目 B\n\nEND-${index}-${turn}`,
        }),
      })),
    ]
    const env = createBenchEnvironment({
      prefix: 'bench-r15-cache',
      sessions: sessions as never,
      activeSessionId: 'bench-r15-cache-start',
      projectFiles: { 'README.md': '# cache\n' },
    })
    let app: ElectronApplication | null = null
    try {
      const launched = await launchBenchApp(env, { expectMessages: 0 })
      app = launched.app
      const page = launched.page
      const visits: Array<Record<string, unknown>> = []
      const switchTimes: number[] = []
      for (let index = 0; index < count; index += 1) {
        const t = performance.now()
        await page.locator(`.session-name[title*="缓存会话 ${index}"]`).first().click()
        await page.waitForTimeout(120)
        switchTimes.push(performance.now() - t)
        if (index === 0) {
          // 在第一个会话留下草稿，验证缓存淘汰不影响草稿桶。
          await page.locator('.composer textarea').fill('缓存淘汰期间保留的草稿')
        }
        if (index % 4 === 0) {
          const diag = await page.evaluate(() => (window as unknown as {
            __niomaDiag?: () => { chatCache?: { size: number; totalWeight: number; stats: Record<string, number> } }
          }).__niomaDiag?.() ?? null)
          visits.push({ index, chatCache: diag?.chatCache ?? null })
        }
      }
      const finalDiag = await page.evaluate(() => (window as unknown as {
        __niomaDiag?: () => { chatCache?: unknown }
      }).__niomaDiag?.() ?? null)
      // 回到最早的会话（应已被淘汰）：从磁盘日志恢复，草稿仍在。
      const reloadStart = performance.now()
      await page.locator('.session-name[title*="缓存会话 0"]').first().click()
      await page.waitForFunction(
        () => [...document.querySelectorAll('.message.assistant .message-text')].some((node) => (node.textContent ?? '').includes('CACHE-0')),
        undefined,
        { timeout: 20_000 },
      )
      const reloadMs = performance.now() - reloadStart
      await page.waitForTimeout(150)
      const restoredDraft = await page.locator('.composer textarea').inputValue()
      const afterReload = await page.evaluate(() => (window as unknown as {
        __niomaDiag?: () => { chatCache?: unknown }
      }).__niomaDiag?.() ?? null)
      samples.push({
        sessions: count,
        switchMedianMs: round(summarize(switchTimes).median),
        switchP95Ms: round(summarize(switchTimes).p95),
        visits,
        finalDiag,
        reloadMs: round(reloadMs),
        reloadedContentOk: true,
        draftPreserved: restoredDraft === '缓存淘汰期间保留的草稿',
        afterReload,
      })
    } finally {
      await closeApp(app)
      cleanupEnv(env)
    }
  }
  return { samples, summary: summarizeRows(samples.filter((row) => typeof row.reloadMs === 'number')) }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const started = performance.now()
  const provider = await createMockProvider()
  const results: Record<string, unknown> = {}
  try {
    if (options.suite === 'markdown' || options.suite === 'all') {
      results.markdown = await runMarkdownSuite(options)
    }
    if (options.suite === 'navigation' || options.suite === 'all') {
      results.navigation = await runNavigationSuite(options)
    }
    if (options.suite === 'input' || options.suite === 'all') {
      results.input = await runInputSuite(options, provider)
    }
    if (options.suite === 'cache' || options.suite === 'all') {
      results.cache = await runCacheSuite(options)
    }
  } finally {
    await provider.close()
  }
  const report = {
    label: options.label,
    suite: options.suite,
    environment: environmentInfo(),
    git: gitState(),
    wallMs: round(performance.now() - started),
    results,
  }
  const out = options.out ?? resolve(`/tmp/benchmark-r15-${options.suite}-${options.label}.json`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`benchmark-r15:${options.suite} (${options.label}) → ${out}`)
}

await main()
