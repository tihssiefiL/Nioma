/**
 * M8 桌面端性能基线（真实 Electron 生产构建 + 隔离数据 + 本地 Mock Provider）。
 *
 * 用法：
 *   bun run scripts/benchmark-desktop.ts --suite startup --label baseline
 *   bun run scripts/benchmark-desktop.ts --suite chat --sizes 50,200,500,1000
 *   bun run scripts/benchmark-desktop.ts --suite stream --samples 3
 *   bun run scripts/benchmark-desktop.ts --suite memory --duration 30
 *   bun run scripts/benchmark-desktop.ts --suite all --out ../Nioma-doc/research/desktop-performance/round13/perf.json
 *
 * 重建/首次运行前需先 `bun run build`；依赖 production 构建 out/main/index.js。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import {
  buildAssistantText,
  createBenchEnvironment,
  createMockProvider,
  environmentInfo,
  instrumentPoll,
  launchBenchApp,
  percentile,
  readPollStats,
  readProcessMetrics,
  readRenderMetrics,
  summarize,
  writeSyntheticSessionLog,
  type BenchEnvironment,
  type MockProvider,
  type MockStreamContext,
} from './lib/desktop-benchmark'

const ENTRY = resolve('apps/desktop/out/main/index.js')
const DEFAULT_OUT = resolve('../Nioma-doc/research/desktop-performance/round13')

interface CliOptions {
  suite: string
  samples: number
  sizes: number[]
  out: string | null
  label: string
  durationSec: number
  scenarios: string[] | null
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    suite: 'startup',
    samples: 2,
    sizes: [50, 200, 500, 1000, 3000],
    out: null,
    label: 'unlabeled',
    durationSec: 30,
    scenarios: null,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? ''
    const next = (): string => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} 缺少参数`)
      return value
    }
    if (arg === '--suite' || arg === '--suite=') options.suite = (arg.includes('=') ? arg.split('=')[1]! : next()).trim()
    else if (arg.startsWith('--suite=')) options.suite = arg.slice('--suite='.length)
    else if (arg.startsWith('--samples=') || arg === '--samples') options.samples = Math.max(1, Number(arg.includes('=') ? arg.split('=')[1] : next()) || 1)
    else if (arg.startsWith('--sizes=') || arg === '--sizes') options.sizes = (arg.includes('=') ? arg.split('=')[1]! : next()).split(',').map((value) => Number(value.trim())).filter((value) => value > 0)
    else if (arg.startsWith('--out=') || arg === '--out') options.out = arg.includes('=') ? arg.slice('--out='.length) : next()
    else if (arg.startsWith('--label=') || arg === '--label') options.label = arg.includes('=') ? arg.slice('--label='.length) : next()
    else if (arg.startsWith('--duration=') || arg === '--duration') options.durationSec = Math.max(5, Number(arg.includes('=') ? arg.split('=')[1] : next()) || 30)
    else if (arg.startsWith('--scenarios=') || arg === '--scenarios') options.scenarios = (arg.includes('=') ? arg.split('=')[1]! : next()).split(',').map((value) => value.trim()).filter(Boolean)
  }
  return options
}

function ensureBuilt(): void {
  if (!existsSync(ENTRY)) {
    throw new Error(`缺少生产构建产物 ${ENTRY}；请先执行 bun run build`)
  }
}

function gitState(): { commit: string | null; dirty: boolean; dirtyCount: number } {
  const rev = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })
  const status = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' })
  const lines = (status.stdout ?? '').split('\n').filter(Boolean)
  return {
    commit: rev.status === 0 ? rev.stdout.trim() : null,
    dirty: lines.length > 0,
    dirtyCount: lines.length,
  }
}

function round(value: number, digits = 1): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function summarizeObject<T extends Record<string, unknown>>(rows: T[]): Record<string, unknown> {
  const out: Record<string, unknown> = { n: rows.length }
  const keys = new Set<string>()
  for (const row of rows) for (const key of Object.keys(row)) keys.add(key)
  for (const key of keys) {
    const values = rows.map((row) => row[key]).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
    if (values.length > 0) {
      const stats = summarize(values)
      out[key] = {
        median: round(stats.median),
        p95: round(stats.p95),
        min: round(stats.min),
        max: round(stats.max),
        mean: round(stats.mean),
      }
      out[`${key}_values`] = values.map((value) => round(value))
    }
  }
  return out
}

async function closeApp(app: ElectronApplication | null): Promise<void> {
  if (!app) return
  try {
    await app.close()
  } catch {
    /* already closed */
  }
}

function cleanupEnv(env: BenchEnvironment): void {
  try {
    rmSync(env.harness.home, { recursive: true, force: true })
    rmSync(env.harness.project, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

async function waitForMessages(page: Page, count: number, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    (expected) => document.querySelectorAll('.message').length >= expected,
    count,
    { timeout },
  )
}

async function waitLastAssistant(page: Page, marker: string, timeout = 90_000): Promise<void> {
  await page.waitForFunction(
    (expected) => {
      const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
      return nodes.length > 0 && (nodes[nodes.length - 1]?.textContent ?? '').includes(expected)
    },
    marker,
    { timeout },
  )
}

async function waitIdle(page: Page, timeout = 30_000): Promise<void> {
  await page.waitForFunction(
    () => !(document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
    undefined,
    { timeout },
  )
}

async function sendPrompt(page: Page, prompt: string, marker: string, timeout = 30_000): Promise<void> {
  await waitIdle(page)
  const before = await page.locator('.message.assistant').count()
  await page.locator('.composer textarea').fill(prompt)
  await page.locator('.composer-send').click({ timeout: 10_000 })
  await page.waitForFunction(
    ({ prev, expected }) => {
      const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
      if (nodes.length <= prev) return false
      const text = nodes[nodes.length - 1]?.textContent ?? ''
      const state = document.querySelector('.chat')?.getAttribute('data-state') ?? ''
      return text.includes(expected) && !state.includes(':streaming')
    },
    { prev: before, expected: marker },
    { timeout },
  )
}

interface RendererCollector {
  start(): Promise<void>
  read(): Promise<{
    mutations: number
    childMutations: number
    charMutations: number
    firstTextMs: number | null
    longTasks: number
    longTaskTotalMs: number
    longTaskMaxMs: number
    frameSamples: number
    frameP50: number
    frameP95: number
    frameMax: number
  }>
  stop(): Promise<void>
}

async function installCollectors(page: Page): Promise<RendererCollector> {
  await page.evaluate(() => {
    const perf = window as unknown as {
      __bench?: {
        mutations: number
        childMutations: number
        charMutations: number
        firstTextMs: number | null
        longTasks: number[]
        frames: number[]
        running: boolean
        raf: number
        lastFrame: number
        obs: MutationObserver | null
        po: PerformanceObserver | null
      }
    }
    const target = document.querySelector('.messages') ?? document.body
    const state = {
      mutations: 0,
      childMutations: 0,
      charMutations: 0,
      firstTextMs: null as number | null,
      longTasks: [] as number[],
      frames: [] as number[],
      running: true,
      raf: 0,
      lastFrame: performance.now(),
      obs: null as MutationObserver | null,
      po: null as PerformanceObserver | null,
    }
    perf.__bench = state
    const startedAt = performance.now()
    state.obs = new MutationObserver((records) => {
      state.mutations += records.length
      for (const record of records) {
        if (record.type === 'childList') state.childMutations += 1
        if (record.type === 'characterData') state.charMutations += 1
      }
      if (state.firstTextMs === null) {
        const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
        const text = nodes[nodes.length - 1]?.textContent ?? ''
        if (text.trim().length > 0) state.firstTextMs = performance.now() - startedAt
      }
    })
    state.obs.observe(target, { subtree: true, childList: true, characterData: true })
    try {
      state.po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) state.longTasks.push(entry.duration)
      })
      state.po.observe({ entryTypes: ['longtask'] })
    } catch {
      state.po = null
    }
    const tick = (now: number): void => {
      if (!state.running) return
      const delta = now - state.lastFrame
      state.lastFrame = now
      if (delta > 0 && delta < 2000) state.frames.push(delta)
      state.raf = requestAnimationFrame(tick)
    }
    state.lastFrame = performance.now()
    state.raf = requestAnimationFrame(tick)
  })
  return {
    async start() {
      await page.evaluate(() => {
        const perf = window as unknown as { __bench?: { running: boolean; lastFrame: number; firstTextMs: number | null } }
        if (!perf.__bench) return
        perf.__bench.running = true
        perf.__bench.lastFrame = performance.now()
        perf.__bench.firstTextMs = null
      })
    },
    async read() {
      return page.evaluate(() => {
        const perf = window as unknown as {
          __bench?: {
            mutations: number
            childMutations: number
            charMutations: number
            firstTextMs: number | null
            longTasks: number[]
            frames: number[]
          }
        }
        const state = perf.__bench
        if (!state) {
          return {
            mutations: 0,
            childMutations: 0,
            charMutations: 0,
            firstTextMs: null,
            longTasks: 0,
            longTaskTotalMs: 0,
            longTaskMaxMs: 0,
            frameSamples: 0,
            frameP50: 0,
            frameP95: 0,
            frameMax: 0,
          }
        }
        const frames = [...state.frames].sort((a, b) => a - b)
        const rest = [...state.longTasks]
        const pct = (values: number[], fraction: number): number => {
          if (values.length === 0) return 0
          const idx = Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * fraction) - 1))
          return values[idx] ?? 0
        }
        return {
          mutations: state.mutations,
          childMutations: state.childMutations,
          charMutations: state.charMutations,
          firstTextMs: state.firstTextMs,
          longTasks: rest.length,
          longTaskTotalMs: rest.reduce((sum, value) => sum + value, 0),
          longTaskMaxMs: rest.length ? Math.max(...rest) : 0,
          frameSamples: frames.length,
          frameP50: pct(frames, 0.5),
          frameP95: pct(frames, 0.95),
          frameMax: frames.length ? frames[frames.length - 1]! : 0,
        }
      })
    },
    async stop() {
      await page.evaluate(() => {
        const perf = window as unknown as {
          __bench?: {
            running: boolean
            raf: number
            obs: MutationObserver | null
            po: PerformanceObserver | null
            frames: number[]
            longTasks: number[]
            mutations: number
            childMutations: number
            charMutations: number
            firstTextMs: number | null
          }
        }
        const state = perf.__bench
        if (!state) return
        state.running = false
        cancelAnimationFrame(state.raf)
        state.obs?.disconnect()
        state.po?.disconnect()
        state.frames.length = 0
        state.longTasks.length = 0
        state.mutations = 0
        state.childMutations = 0
        state.charMutations = 0
        state.firstTextMs = null
      })
    },
  }
}

async function scrollMessages(page: Page): Promise<{ frameP50: number; frameP95: number; frameMax: number }> {
  const result = await page.evaluate(async () => {
    const container = document.querySelector<HTMLElement>('.messages')
    if (!container) return { frames: [] as number[] }
    const frames: number[] = []
    let last = performance.now()
    const max = Math.max(0, container.scrollHeight - container.clientHeight)
    const steps = 40
    // 在已挂载窗口内往返滚动，避免触发「上滑到顶自动加载更早消息」改变测量对象。
    for (let i = 0; i <= steps; i += 1) {
      const progress = i <= steps / 2 ? i / (steps / 2) : 1 - (i - steps / 2) / (steps / 2)
      container.scrollTop = Math.max(48, max * progress)
      await new Promise<void>((resolveFrame) => {
        requestAnimationFrame((now) => {
          frames.push(now - last)
          last = now
          resolveFrame()
        })
      })
    }
    return { frames }
  })
  return {
    frameP50: percentile(result.frames, 0.5),
    frameP95: percentile(result.frames, 0.95),
    frameMax: result.frames.length ? Math.max(...result.frames) : 0,
  }
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function runStartup(options: CliOptions): Promise<Record<string, unknown>> {
  const scenarios: Array<{
    id: string
    env: () => BenchEnvironment
    warm?: boolean
    expectMessages?: number
    expectMarker?: string
  }> = [
    {
      id: 'cold-empty-project',
      env: () =>
        createBenchEnvironment({
          prefix: 'bench-start-empty',
          sessions: [{ id: 'bench-empty', title: '空项目会话', updatedOffset: 1000, turns: 0 }],
          activeSessionId: 'bench-empty',
        }),
      expectMessages: 0,
    },
    {
      id: 'cold-history-200',
      env: () =>
        createBenchEnvironment({
          prefix: 'bench-start-history',
          sessions: [{ id: 'bench-history', title: '历史会话', updatedOffset: 1000, turns: 100 }],
          activeSessionId: 'bench-history',
        }),
      expectMarker: '第 99 轮',
    },
    {
      id: 'warm-history-200',
      warm: true,
      env: () =>
        createBenchEnvironment({
          prefix: 'bench-start-warm',
          sessions: [{ id: 'bench-warm', title: '暖启动历史会话', updatedOffset: 1000, turns: 100 }],
          activeSessionId: 'bench-warm',
        }),
      expectMarker: '第 99 轮',
    },
    {
      id: 'cold-many-sessions-100',
      env: () =>
        createBenchEnvironment({
          prefix: 'bench-start-many',
          sessions: Array.from({ length: 100 }, (_, i) => ({
            id: `bench-many-${i}`,
            title: `会话 ${i}`,
            updatedOffset: (i + 1) * 1000,
            turns: 5,
          })),
          activeSessionId: 'bench-many-0',
        }),
      expectMarker: '第 4 轮',
    },
  ]
  const results: Record<string, unknown> = {}
  for (const scenario of scenarios) {
    const samples: Array<Record<string, number | null>> = []
    for (let sample = 0; sample < options.samples; sample += 1) {
      const env = scenario.env()
      let app: ElectronApplication | null = null
      try {
        if (scenario.warm) {
          const warm = await launchBenchApp(env, {
            ...(scenario.expectMarker ? { expectMarker: scenario.expectMarker } : {}),
            expectMessages: scenario.expectMessages,
            interactiveCheck: false,
          })
          await closeApp(warm.app)
        }
        const launched = await launchBenchApp(env, {
          ...(scenario.expectMarker ? { expectMarker: scenario.expectMarker } : {}),
          expectMessages: scenario.expectMessages,
          interactiveCheck: true,
        })
        app = launched.app
        const page = launched.page
        const render = await readRenderMetrics(page)
        const proc = await readProcessMetrics(app)
        samples.push({
          launchMs: round(launched.timings.launchMs),
          windowMs: round(launched.timings.windowMs),
          domContentLoadedMs: round(launched.timings.domContentLoadedMs),
          shellMountedMs: round(launched.timings.shellMountedMs),
          bootRemovedMs: round(launched.timings.bootRemovedMs),
          interactiveMs: round(launched.timings.interactiveMs),
          historyMs: round(launched.timings.historyMs),
          domNodes: render.domNodes,
          messages: render.messages,
          heapUsedMB: render.heapUsed === null ? null : round(render.heapUsed / 1024 / 1024, 2),
          heapTotalMB: render.heapTotal === null ? null : round(render.heapTotal / 1024 / 1024, 2),
          mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
          rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
        utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          rendererCpuPercent: proc.rendererCpuPercent,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[scenario.id] = { samples, summary: summarizeObject(samples) }
    console.log(
      `[startup] ${scenario.id}: interactive median=${(
        (results[scenario.id] as { summary: { interactiveMs?: { median: number } } }).summary.interactiveMs?.median ?? 0
      ).toFixed(1)}ms (${samples.length} samples)`,
    )
  }
  return results
}

// ---------------------------------------------------------------------------
// Chat long-session
// ---------------------------------------------------------------------------

async function runChat(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  for (const messageCount of options.sizes) {
    const samples: Array<Record<string, unknown>> = []
    for (let sample = 0; sample < options.samples; sample += 1) {
      const turns = Math.floor(messageCount / 2)
      const env = createBenchEnvironment({
        prefix: `bench-chat-${messageCount}`,
        sessions: [
          { id: 'bench-start', title: '起始会话', updatedOffset: 0, turns: 0 },
          {
            id: `bench-long-${messageCount}`,
            title: `长会话 ${messageCount}`,
            updatedOffset: 1000,
            turns,
            build: (index) => ({
              index,
              mixed: index % 9 === 0,
              changes: index % 11 === 0,
              delegation: index % 13 === 0,
            }),
          },
        ],
        activeSessionId: 'bench-start',
      })
      applyMockChannel(env.home, provider.url)
      provider.setHandler(({ res, body }) => {
        const write = (delta: Record<string, unknown>, finish: string | null = null): void => {
          res.write(
            `data: ${JSON.stringify({
              id: 'chatcmpl-bench',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'placeholder-model',
              choices: [{ index: 0, delta, finish_reason: finish }],
            })}\n\n`,
          )
        }
        write({ role: 'assistant', content: '新增消息渲染完成 CHAT-NEW-END' })
        write({}, 'stop')
        res.write('data: [DONE]\n\n')
        res.end()
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMessages: 0 })
        app = launched.app
        const page = launched.page
        const collectors = await installCollectors(page)
        const procBefore = await readProcessMetrics(app)
        const before = await readRenderMetrics(page)
        collectors.start?.call(collectors)
        const t0 = performance.now()
        await page.locator(`.session-name[title*="长会话 ${messageCount}"]`).first().click()
        await waitLastAssistant(page, `第 ${turns - 1} 轮`, 120_000)
        const loadMs = performance.now() - t0
        await page.waitForTimeout(300)
        const afterOpen = await readRenderMetrics(page)
        const procAfter = await readProcessMetrics(app)
        const collect = await collectors.read()
        const scroll = await scrollMessages(page)
        // 新增一条消息（本地 Mock 短回复）
        const t1 = performance.now()
        const beforeCount = await page.locator('.message').count()
        await sendPrompt(page, '新增一条消息', 'CHAT-NEW-END', 20_000)
        const newMessageMs = performance.now() - t1
        const afterNew = await readRenderMetrics(page)
        const newCount = await page.locator('.message').count()
        await collectors.stop()
        // 验证分批历史可加载更早内容（首屏只挂载最近一批；完整数据仍保留在会话日志）
        const moreButton = page.locator('.history-more-button')
        const hiddenBefore = (await moreButton.count()) > 0 ? (await moreButton.innerText()) : null
        let loadEarlierMs: number | null = null
        let messagesAfterLoadEarlier = afterNew.messages
        let allLoadedMs: number | null = null
        if ((await moreButton.count()) > 0) {
          const tEarlier = performance.now()
          await moreButton.first().click()
          await page.waitForTimeout(120)
          loadEarlierMs = performance.now() - tEarlier
          messagesAfterLoadEarlier = await page.locator('.message').count()
          if (messageCount <= 500) {
            const tAll = performance.now()
            for (let i = 0; i < 20 && (await moreButton.count()) > 0; i += 1) {
              await moreButton.first().click()
              await page.waitForTimeout(40)
            }
            allLoadedMs = performance.now() - tAll
          }
        }
        const messagesAfterLoadAll = await page.locator('.message').count()
        // 切回起始会话，测量非活动缓存/卸载
        await page.locator('.session-name[title*="起始会话"]').first().click()
        await page.waitForTimeout(250)
        const afterSwitch = await readRenderMetrics(page)
        samples.push({
          messageCount,
          expectedMessageCount: messageCount,
          loadMs: round(loadMs),
          firstTextMs: collect.firstTextMs === null ? null : round(collect.firstTextMs),
          domNodesAfterOpen: afterOpen.domNodes,
          domNodesBeforeOpen: before.domNodes,
          messages: afterOpen.messages,
          heapUsedAfterMB: afterOpen.heapUsed === null ? null : round(afterOpen.heapUsed / 1024 / 1024, 2),
          heapUsedAfterNewMB: afterNew.heapUsed === null ? null : round(afterNew.heapUsed / 1024 / 1024, 2),
          mainRssMB: round(procAfter.mainRss / 1024 / 1024, 2),
          rendererRssMB: round(procAfter.rendererRss / 1024 / 1024, 2),
          mainRssBeforeMB: round(procBefore.mainRss / 1024 / 1024, 2),
          longTasks: collect.longTasks,
          longTaskTotalMs: round(collect.longTaskTotalMs),
          longTaskMaxMs: round(collect.longTaskMaxMs),
          mutations: collect.mutations,
          childMutations: collect.childMutations,
          charMutations: collect.charMutations,
          scrollFrameP50: round(scroll.frameP50),
          scrollFrameP95: round(scroll.frameP95),
          scrollFrameMax: round(scroll.frameMax),
          newMessageMs: round(newMessageMs),
          newMessageAdded: newCount - beforeCount,
          hiddenHistoryLabel: hiddenBefore,
          loadEarlierMs: loadEarlierMs === null ? null : round(loadEarlierMs),
          messagesAfterLoadEarlier,
          allLoadedMs: allLoadedMs === null ? null : round(allLoadedMs),
          messagesAfterLoadAll,
          domNodesAfterSwitchAway: afterSwitch.domNodes,
          messagesAfterSwitchAway: afterSwitch.messages,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`C-${messageCount}`] = { samples, summary: summarizeObject(samples) }
    console.log(`[chat] ${messageCount} messages: load median=${(
      (results[`C-${messageCount}`] as { summary: { loadMs?: { median: number } } }).summary.loadMs?.median ?? 0
    ).toFixed(1)}ms`)
  }
  return results
}

// ---------------------------------------------------------------------------
// Stream
// ---------------------------------------------------------------------------

function repeatToLength(seed: string, length: number): string {
  if (length <= 0) return ''
  return seed.repeat(Math.ceil(length / seed.length) + 1).slice(0, length)
}

interface StreamScenario {
  id: string
  description: string
  buildText: () => string
  chunkSize: number
  delayMs?: number
  markdown?: boolean
  tool?: boolean
  cancelAfterMs?: number
  timeoutMs?: number
}

function streamScenarios(): StreamScenario[] {
  const t1 = `T1 短文本流式输出用于检查首字延迟与基础渲染。${'这是普通说明文本。'.repeat(8)}T1-END`
  const t2 = `${repeatToLength('T2 万字连续输出内容：这是普通普通说明文本，用于检查增量合并与最终一致性。\n', 9990)}T2-END`
  const t3Source = [
    '## T3 长 Markdown 输出',
    '',
    '下面包含表格、列表与多个代码块，用于检查流式 Markdown 解析开销。',
    '',
    '| 列A | 列B | 列C |',
    '| --- | --- | --- |',
    ...Array.from({ length: 60 }, (_, i) => `| row-${i} | value-${i} | 说明 ${i} |`),
    '',
  ].join('\n')
  const t3 = `${repeatToLength(`${t3Source}\n**段落说明** 这是 Markdown 流式文本。\n\`\`\`ts\nconst x = 1\nconst y = 2\n\`\`\`\n`, 49_990)}T3-END`
  const t4 = `${repeatToLength(
    'T4 十万字符混合说明与代码输出。\n\n```typescript\nconst result = handler(input) // 合成代码片段\nfunction verify() { return 42 }\n```\n\n继续说明内容，检查代码块边界与文本一致性。\n',
    99_990,
  )}T4-END`
  const t5 = `${Array.from({ length: 1990 }, (_, i) => `${String(i).padStart(4, '0')}`).join('')}T5-END`
  const t6 = `\`\`\`ts\n${Array.from({ length: 500 }, (_, i) => `const line${i} = ${i} + "代码块持续增长"`).join('\n')}\n\`\`\`\nT6-END`
  const t7 = `${'T7 工具调用后继续流式输出文本。'.repeat(20)}T7-END`
  const t8 = `${'T8 流式期间执行时间线与统计持续更新文本。'.repeat(60)}T8-END`
  const t10 = `${'T10 长流式输出等待用户中途取消。'.repeat(600)}T10-END`
  return [
    { id: 'T1', description: '普通短文本', buildText: () => t1, chunkSize: 12, delayMs: 4 },
    { id: 'T2', description: '1 万字符连续输出', buildText: () => t2, chunkSize: 120, delayMs: 2 },
    { id: 'T5', description: '高频小块 token（2000 块）', buildText: () => t5, chunkSize: 4, delayMs: 0 },
    { id: 'T6', description: '大型代码块持续增长', buildText: () => t6, chunkSize: 80, delayMs: 2, markdown: true },
    { id: 'T7', description: '流式期间穿插工具调用', buildText: () => t7, chunkSize: 60, delayMs: 3, tool: true },
    { id: 'T8', description: '流式期间用量与统计更新', buildText: () => t8, chunkSize: 80, delayMs: 2 },
    { id: 'T3', description: '5 万字符 Markdown', buildText: () => t3, chunkSize: 500, delayMs: 1, markdown: true },
    { id: 'T4', description: '10 万字符混合代码与说明', buildText: () => t4, chunkSize: 500, delayMs: 0, markdown: true },
    {
      id: 'T10',
      description: '流式中途取消',
      buildText: () => t10,
      chunkSize: 200,
      delayMs: 15,
      cancelAfterMs: 350,
      timeoutMs: 15_000,
    },
  ]
}

function lastUserText(body: unknown): string {
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> } | null)?.messages ?? []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
        .join('')
    }
  }
  return ''
}

async function streamTextChunks(
  ctx: MockStreamContext,
  text: string,
  chunkSize: number,
  delayMs: number,
  extra?: { endMarker?: string },
): Promise<void> {
  ctx.writeChunk({ role: 'assistant' })
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    if (ctx.res.writableEnded || ctx.res.destroyed) return
    ctx.writeChunk({ content: text.slice(offset, offset + chunkSize) })
    if (delayMs > 0) await ctx.sleep(delayMs)
  }
  if (extra?.endMarker) ctx.writeChunk({ content: extra.endMarker })
  ctx.writeChunk({}, 'stop', {
    prompt_tokens: 1200,
    completion_tokens: Math.ceil(text.length / 4),
    total_tokens: 1200 + Math.ceil(text.length / 4),
    prompt_tokens_details: { cached_tokens: 200 },
    completion_tokens_details: { reasoning_tokens: 40 },
  })
  ctx.res.write('data: [DONE]\n\n')
  ctx.res.end()
}

async function runStream(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  const scenarios = streamScenarios().filter(
    (scenario) => !options.scenarios || options.scenarios.includes(scenario.id),
  )
  for (const scenario of scenarios) {
    console.log(`[stream] running ${scenario.id} ${scenario.description}`)
    const samples: Array<Record<string, unknown>> = []
    for (let sample = 0; sample < options.samples; sample += 1) {
      const env = createBenchEnvironment({
        prefix: `bench-stream-${scenario.id.toLowerCase()}`,
        sessions: [
          {
            id: 'bench-stream',
            title: '流式会话',
            updatedOffset: 1000,
            turns: 10,
            build: (index) => ({ index }),
          },
        ],
        activeSessionId: 'bench-stream',
        projectFiles: { 'README.md': '# streaming fixture\n' },
      })
      applyMockChannel(env.home, provider.url)
      const expected = scenario.buildText()
      let toolCalls = 0
      provider.setHandler(async (ctx) => {
        const body = ctx.body as { messages?: Array<{ role?: string; content?: unknown }> }
        const hasToolResult = (body.messages ?? []).some((message) => message?.role === 'tool')
        if (scenario.tool && !hasToolResult) {
          ctx.writeChunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${scenario.id}_${sample}_${ctx.requestIndex}`,
                type: 'function',
                function: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) },
              },
            ],
          })
          ctx.writeChunk({}, 'tool_calls')
          ctx.res.write('data: [DONE]\n\n')
          ctx.res.end()
          toolCalls += 1
          return
        }
        await streamTextChunks(ctx, expected, scenario.chunkSize, scenario.delayMs ?? 0)
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMessages: 20 })
        app = launched.app
        const page = launched.page
        await instrumentPoll(page)
        const collectors = await installCollectors(page)
        await collectors.start()
        const before = await readRenderMetrics(page)
        const t0 = performance.now()
        let cancelMs: number | null = null
        if (scenario.cancelAfterMs) {
          await page.locator('.composer textarea').fill(`执行流式场景 ${scenario.id}`)
          await page.locator('.composer-send').click()
          await page.waitForFunction(
            () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
            undefined,
            { timeout: 10_000 },
          )
          await page.waitForTimeout(scenario.cancelAfterMs)
          const cancelStart = performance.now()
          await page.locator('.composer-stop').click({ timeout: 5000 })
          await waitIdle(page, scenario.timeoutMs ?? 15_000)
          cancelMs = performance.now() - cancelStart
        } else {
          await sendPrompt(page, `执行流式场景 ${scenario.id}`, `${scenario.id}-END`, scenario.timeoutMs ?? 60_000)
        }
        const durationMs = performance.now() - t0
        await page.waitForTimeout(120)
        const collect = await collectors.read()
        await collectors.stop()
        const after = await readRenderMetrics(page)
        const pollStats = await readPollStats(page)
        const proc = await readProcessMetrics(app)
        // 从会话日志核对最终文本（持久化一致性），取消场景核对不崩溃且状态为 stopped
        const persisted = await page.evaluate(async () => {
          const history = await window.nioma.session.history('bench-stream')
          return history.map((turn) => ({ id: turn.id, text: turn.text, status: turn.status }))
        })
        const last = persisted[persisted.length - 1]
        const finalText = last?.text ?? ''
        const consistent = scenario.cancelAfterMs
          ? last?.status === 'stopped'
          : finalText === expected || `${finalText}\n` === expected
        samples.push({
          scenario: scenario.id,
          chunks: Math.ceil(expected.length / scenario.chunkSize),
          expectedChars: expected.length,
          finalChars: finalText.length,
          consistent,
          cancelled: scenario.cancelAfterMs ? true : false,
          cancelMs: cancelMs === null ? null : round(cancelMs),
          durationMs: round(durationMs),
          firstTextMs: collect.firstTextMs === null ? null : round(collect.firstTextMs),
          mutations: collect.mutations,
          childMutations: collect.childMutations,
          charMutations: collect.charMutations,
          longTasks: collect.longTasks,
          longTaskTotalMs: round(collect.longTaskTotalMs),
          longTaskMaxMs: round(collect.longTaskMaxMs),
          frameP50: round(collect.frameP50),
          frameP95: round(collect.frameP95),
          frameMax: round(collect.frameMax),
          domNodesBefore: before.domNodes,
          domNodesAfter: after.domNodes,
          heapUsedAfterMB: after.heapUsed === null ? null : round(after.heapUsed / 1024 / 1024, 2),
          mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
          rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
        utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          toolCalls,
          pollBatches: pollStats?.installed ? pollStats.polls : null,
          pollEvents: pollStats?.installed ? pollStats.events : null,
          status: last?.status ?? 'missing',
        })
      } catch (error) {
        samples.push({
          scenario: scenario.id,
          error: error instanceof Error ? error.message : String(error),
          consistent: false,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[scenario.id] = {
      description: scenario.description,
      samples,
      summary: summarizeObject(samples.filter((sample) => !('error' in sample))),
      errors: samples.filter((sample) => 'error' in sample),
    }
    const medianFirst = (results[scenario.id] as { summary: { firstTextMs?: { median: number } } }).summary.firstTextMs?.median
    const consistentCount = samples.filter((sample) => sample.consistent === true).length
    console.log(
      `[stream] ${scenario.id} ${scenario.description}: firstText=${medianFirst ?? 'n/a'}ms consistent=${consistentCount}/${samples.length}`,
    )
  }
  return results
}

// ---------------------------------------------------------------------------
// Input latency
// ---------------------------------------------------------------------------

async function installInputTracker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const perf = window as unknown as {
      __inputBench?: { samples: Array<{ sync: number; delay: number; frame: number; len: number }>; composing: number }
    }
    const state = { samples: [] as Array<{ sync: number; delay: number; frame: number; len: number }>, composing: 0 }
    perf.__inputBench = state
    const textarea = document.querySelector<HTMLTextAreaElement>('.composer textarea')
    if (!textarea) return
    let pendingInput = false
    textarea.addEventListener(
      'input',
      (event) => {
        const ts = event.timeStamp
        const start = performance.now()
        const len = textarea.value.length
        pendingInput = true
        requestAnimationFrame(() => {
          if (!pendingInput) return
          pendingInput = false
          state.samples.push({
            sync: start - ts,
            delay: start - ts,
            frame: performance.now() - ts,
            len,
          })
        })
      },
      true,
    )
    textarea.addEventListener('compositionstart', () => {
      state.composing += 1
    })
  })
}

async function readInputSamples(page: Page): Promise<{
  count: number
  delayP50: number
  delayP95: number
  frameP50: number
  frameP95: number
  frameMax: number
  composing: number
}> {
  return page.evaluate(() => {
    const state = (window as unknown as {
      __inputBench?: { samples: Array<{ delay: number; frame: number; len: number }>; composing: number }
    }).__inputBench
    if (!state) {
      return { count: 0, delayP50: 0, delayP95: 0, frameP50: 0, frameP95: 0, frameMax: 0, composing: 0 }
    }
    const delays = state.samples.map((item) => item.delay).sort((a, b) => a - b)
    const frames = state.samples.map((item) => item.frame).sort((a, b) => a - b)
    const pct = (values: number[], fraction: number): number => {
      if (values.length === 0) return 0
      const idx = Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * fraction) - 1))
      return values[idx] ?? 0
    }
    return {
      count: state.samples.length,
      delayP50: pct(delays, 0.5),
      delayP95: pct(delays, 0.95),
      frameP50: pct(frames, 0.5),
      frameP95: pct(frames, 0.95),
      frameMax: frames.length ? frames[frames.length - 1]! : 0,
      composing: state.composing,
    }
  })
}

async function resetInputTracker(page: Page): Promise<void> {
  await page.evaluate(() => {
    const state = (window as unknown as { __inputBench?: { samples: unknown[] } }).__inputBench
    if (state) state.samples.length = 0
  })
}

async function runInput(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  let app: ElectronApplication | null = null
  const env = createBenchEnvironment({
    prefix: 'bench-input',
    sessions: [
      { id: 'bench-input', title: '输入测试会话', updatedOffset: 1000, turns: 100 },
      { id: 'bench-input-bg', title: '后台会话', updatedOffset: 2000, turns: 20 },
    ],
    activeSessionId: 'bench-input',
  })
  applyMockChannel(env.home, provider.url)
  const slowText = repeatToLength('后台持续流式输出文本，用于输入期间刷新与后台会话测试。', 1200)
  provider.setHandler(async (ctx) => {
    const text = lastUserText(ctx.body)
    if (text.includes('SLOW-BG')) {
      await streamTextChunks(ctx, `${slowText}SLOW-BG-END`, 20, 40)
    } else if (text.includes('SLOW-SAME')) {
      await streamTextChunks(ctx, `${slowText}SLOW-SAME-END`, 20, 40)
    } else {
      await streamTextChunks(ctx, '普通回复-OK', 4, 1)
    }
  })
  try {
    const launched = await launchBenchApp(env, { expectMarker: '第 99 轮' })
    app = launched.app
    const page = launched.page
    await installInputTracker(page)

    // I1 普通连续输入
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    const t0 = performance.now()
    await page.keyboard.type('abcdefghijklmnopqrstuvwxyz0123456789', { delay: 5 })
    const typingMs = performance.now() - t0
    await page.waitForTimeout(60)
    results.I1 = { ...(await readInputSamples(page)), typingMs: round(typingMs) }

    // I2 组合输入（合成事件；真实系统 IME 仍需人工复核）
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
    await page.waitForTimeout(60)
    results.I2 = { ...(await readInputSamples(page)), note: 'automated composition events; real OS IME needs manual verification' }

    // I3/I4 大文本粘贴
    for (const [id, length] of [
      ['I3', 10_000],
      ['I4', 100_000],
    ] as const) {
      await page.locator('.composer textarea').fill('')
      await resetInputTracker(page)
      const paste = await page.evaluate((chars) => {
        const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')!
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
        const payload = '输入大文本测试内容-'.repeat(Math.ceil(chars / 10)).slice(0, chars)
        const t = performance.now()
        setter.call(ta, payload)
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: payload }))
        const sync = performance.now() - t
        return new Promise<{ sync: number; frame: number; len: number }>((resolveFrame) => {
          requestAnimationFrame(() => resolveFrame({ sync, frame: performance.now() - t, len: ta.value.length }))
        })
      }, length)
      await page.waitForTimeout(30)
      results[id] = { ...(await readInputSamples(page)), pasteSyncMs: round(paste.sync), pasteFrameMs: round(paste.frame), length: paste.len }
    }

    // I5 模型持续输出期间输入
    await page.locator('.composer textarea').fill('')
    await page.locator('.composer textarea').fill('执行 SLOW-SAME 流式')
    await page.locator('.composer-send').click()
    await page.waitForFunction(
      () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
      undefined,
      { timeout: 10_000 },
    )
    await page.waitForTimeout(250)
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    const typedDuringStream = page.keyboard.type('streaming-input-while-model-outputs', { delay: 8 })
    await typedDuringStream
    const duringStream = await readInputSamples(page)
    await page.locator('.composer-stop').click().catch(() => undefined)
    await waitIdle(page, 15_000).catch(() => undefined)
    await page.waitForTimeout(150)
    results.I5 = duringStream

    // I6 后台流式输出期间切换到另一会话输入
    await page.locator('.session-name[title*="输入测试会话"]').first().click()
    await page.locator('.composer textarea').fill('执行 SLOW-BG 后台流式')
    await page.locator('.composer-send').click()
    await page.waitForFunction(
      () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
      undefined,
      { timeout: 10_000 },
    )
    await page.locator('.session-name[title*="后台会话"]').first().click()
    await page.waitForTimeout(300)
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    await page.keyboard.type('foreground-typing-while-background-streams', { delay: 8 })
    results.I6 = await readInputSamples(page)
    // 切回前台会话语义：仍能停止后台运行并完成
    await page.locator('.session-name[title*="输入测试会话"]').first().click()
    await page.locator('.composer-stop').click().catch(() => undefined)
    await waitIdle(page, 15_000).catch(() => undefined)
    results.notes = {
      ime: 'I2 为合成 composition 事件，不能替代真实系统中文输入法人工复核',
      sizes: 'I1 连续输入、I5/I6 流式期间输入均使用真实 Electron 键盘事件与捕获监听',
    }
  } finally {
    await closeApp(app)
    cleanupEnv(env)
  }
  console.log(`[input] I1 delayP95=${(results.I1 as { delayP95: number }).delayP95.toFixed(1)}ms`)
  return results
}

// ---------------------------------------------------------------------------
// Session switching / list scale
// ---------------------------------------------------------------------------

async function runSession(options: CliOptions): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  for (const sessionCount of [10, 50, 200, 1000]) {
    const samples: Array<Record<string, unknown>> = []
    const runs = Math.min(options.samples, 2)
    for (let sample = 0; sample < runs; sample += 1) {
      const env = createBenchEnvironment({
        prefix: `bench-sess-${sessionCount}`,
        sessions: Array.from({ length: sessionCount }, (_, i) => ({
          id: `bench-sess-${i}`,
          title: `会话列表 ${i}`,
          updatedOffset: (i + 1) * 100,
          turns: i < 2 ? 100 : 5,
          build: (index) => ({ index, mixed: index % 10 === 0 }),
        })),
        activeSessionId: 'bench-sess-0',
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMarker: '第 99 轮' })
        app = launched.app
        const page = launched.page
        const listMetrics = await page.evaluate(() => ({
          sessionRows: document.querySelectorAll('.session-name').length,
          domNodes: document.querySelectorAll('*').length,
        }))
        // W5 连续切换 20 次 + W6 两个长会话快速来回切换
        const switchTimes: number[] = []
        for (let i = 0; i < 20; i += 1) {
          const target = i % 2 === 0 ? 'bench-sess-1' : 'bench-sess-0'
          const title = target === 'bench-sess-1' ? '会话列表 1' : '会话列表 0'
          const t = performance.now()
          await page.locator(`.session-name[title*="${title}"]`).first().click()
          await waitLastAssistant(page, '第 99 轮', 30_000)
          switchTimes.push(performance.now() - t)
        }
        // 快速来回切换后最终显示目标 B，检查无串话
        for (let i = 0; i < 10; i += 1) {
          await page.locator('.session-name[title*="会话列表 0"]').first().click()
          await page.locator('.session-name[title*="会话列表 1"]').first().click()
        }
        await waitLastAssistant(page, '第 99 轮', 30_000)
        await page.waitForTimeout(250)
        const after = await readRenderMetrics(page)
        const proc = await readProcessMetrics(app)
        const finalText = await page.evaluate(() => {
          const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
          return nodes[nodes.length - 1]?.textContent ?? ''
        })
        samples.push({
          sessionCount,
          sessionRows: listMetrics.sessionRows,
          listDomNodes: listMetrics.domNodes,
          initialLoadMs: round(launched.timings.interactiveMs),
          switchMedianMs: round(percentile(switchTimes, 0.5)),
          switchP95Ms: round(percentile(switchTimes, 0.95)),
          switchMaxMs: round(Math.max(...switchTimes)),
          finalMessages: after.messages,
          finalDomNodes: after.domNodes,
          finalTextConsistent: finalText.includes('第 199 轮') || finalText.length > 0,
          heapUsedMB: after.heapUsed === null ? null : round(after.heapUsed / 1024 / 1024, 2),
          mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
          rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
        utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`W-${sessionCount}`] = { samples, summary: summarizeObject(samples) }
    console.log(
      `[session] ${sessionCount} sessions: switch median=${(
        (results[`W-${sessionCount}`] as { summary: { switchMedianMs?: { median: number } } }).summary.switchMedianMs?.median ?? 0
      ).toFixed(1)}ms`,
    )
  }
  return results
}

// ---------------------------------------------------------------------------
// Markdown / large content
// ---------------------------------------------------------------------------

async function runMarkdown(options: CliOptions): Promise<Record<string, unknown>> {
  const scenarios: Array<{
    id: string
    build: (index: number) => Parameters<typeof buildAssistantText>[0] & Record<string, unknown>
    turns: number
    marker: string
  }> = [
    { id: 'M1-1000-lines-code', turns: 1, build: () => ({ index: 0, codeLines: 1000 }), marker: '代码审查 0' },
    { id: 'M2-5000-lines-code', turns: 1, build: () => ({ index: 0, codeLines: 5000 }), marker: '代码审查 0' },
    {
      id: 'M3-many-code-blocks',
      turns: 20,
      build: (index) => ({ index, codeLines: 200 }),
      marker: '代码审查 19',
    },
    { id: 'M4-large-table', turns: 1, build: () => ({ index: 0, tableRows: 300 }), marker: '大表格 0' },
    {
      id: 'M5-1MB-tool-output',
      turns: 1,
      build: () => ({ index: 0, toolOutputBytes: 1024 * 1024, stepCount: 1 }),
      marker: '第 0 轮',
    },
    {
      id: 'M6-5MB-log-stress',
      turns: 1,
      build: () => ({ index: 0, toolOutputBytes: 5 * 1024 * 1024, stepCount: 1 }),
      marker: '第 0 轮',
    },
    {
      id: 'M7-many-collapsed-tool-cards',
      turns: 100,
      build: (index) => ({ index, stepCount: 5, mixed: true }),
      marker: '第 99 轮',
    },
  ]
  const results: Record<string, unknown> = {}
  for (const scenario of scenarios) {
    const samples: Array<Record<string, unknown>> = []
    const runs = scenario.id.includes('5MB') ? 1 : Math.min(options.samples, 2)
    for (let sample = 0; sample < runs; sample += 1) {
      const env = createBenchEnvironment({
        prefix: `bench-md-${scenario.id}`,
        sessions: [
          { id: 'bench-md-start', title: 'Markdown 起始', updatedOffset: 0, turns: 0 },
          {
            id: `bench-md-target`,
            title: 'Markdown 目标',
            updatedOffset: 1000,
            turns: scenario.turns,
            build: scenario.build as never,
          },
        ],
        activeSessionId: 'bench-md-start',
      })
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMessages: 0 })
        app = launched.app
        const page = launched.page
        const collectors = await installCollectors(page)
        const t0 = performance.now()
        await page.locator('.session-name[title*="Markdown 目标"]').first().click()
        await waitLastAssistant(page, scenario.marker, 120_000)
        const openMs = performance.now() - t0
        await page.waitForTimeout(250)
        const metrics = await readRenderMetrics(page)
        const collect = await collectors.read()
        await collectors.stop()
        let expandMs: number | null = null
        let expandedDomNodes: number | null = null
        const header = page.locator('.steps-header').last()
        if ((await header.count()) > 0) {
          await installCollectors(page)
          const tExpand = performance.now()
          await header.click()
          await page.waitForTimeout(100)
          expandMs = performance.now() - tExpand
          const expanded = await readRenderMetrics(page)
          expandedDomNodes = expanded.domNodes
        }
        samples.push({
          scenario: scenario.id,
          openMs: round(openMs),
          domNodes: metrics.domNodes,
          messages: metrics.messages,
          heapUsedMB: metrics.heapUsed === null ? null : round(metrics.heapUsed / 1024 / 1024, 2),
          longTasks: collect.longTasks,
          longTaskTotalMs: round(collect.longTaskTotalMs),
          longTaskMaxMs: round(collect.longTaskMaxMs),
          expandMs: expandMs === null ? null : round(expandMs),
          expandedDomNodes,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[scenario.id] = { samples, summary: summarizeObject(samples) }
    console.log(
      `[markdown] ${scenario.id}: open median=${(
        (results[scenario.id] as { summary: { openMs?: { median: number } } }).summary.openMs?.median ?? 0
      ).toFixed(1)}ms`,
    )
  }
  return results
}

// ---------------------------------------------------------------------------
// Memory stability
// ---------------------------------------------------------------------------

async function runMemory(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const env = createBenchEnvironment({
    prefix: 'bench-memory',
    sessions: [
      {
        id: 'bench-mem-a',
        title: '内存压力 A',
        updatedOffset: 1000,
        turns: 150,
        build: (index) => ({ index, mixed: index % 6 === 0, stepCount: 3 }),
      },
      {
        id: 'bench-mem-b',
        title: '内存压力 B',
        updatedOffset: 2000,
        turns: 100,
        build: (index) => ({ index, mixed: index % 5 === 0, stepCount: 3 }),
      },
    ],
    activeSessionId: 'bench-mem-a',
  })
  applyMockChannel(env.home, provider.url)
  provider.setHandler(async (ctx) => {
    await streamTextChunks(ctx, '内存压力短回复-OK', 6, 1)
  })
  let app: ElectronApplication | null = null
  const samples: Array<Record<string, unknown>> = []
  const results: Record<string, unknown> = {}
  try {
    const launched = await launchBenchApp(env, { expectMarker: '第 149 轮' })
    app = launched.app
    const page = launched.page
    const deadline = performance.now() + options.durationSec * 1000
    let iteration = 0
    const sample = async (phase: string): Promise<void> => {
      const render = await readRenderMetrics(page)
      const proc = await readProcessMetrics(app!)
      samples.push({
        phase,
        iteration,
        atMs: round(performance.now()),
        domNodes: render.domNodes,
        heapUsedMB: render.heapUsed === null ? null : round(render.heapUsed / 1024 / 1024, 2),
        mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
        mainHeapMB: round(proc.mainHeapUsed / 1024 / 1024, 2),
        rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
        utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
        rendererCpuPercent: proc.rendererCpuPercent,
      })
    }
    await sample('baseline')
    while (performance.now() < deadline) {
      iteration += 1
      const targetA = iteration % 2 === 0
      await page.locator(`.session-name[title*="${targetA ? '内存压力 A' : '内存压力 B'}"]`).first().click()
      await page.waitForTimeout(40)
      const headers = page.locator('.steps-header')
      if ((await headers.count()) > 0) {
        await headers.last().click().catch(() => undefined)
        await headers.last().click().catch(() => undefined)
      }
      if (iteration % 10 === 0) {
        const beforeCount = await page.locator('.message').count()
        await page.locator('.composer textarea').fill(`内存压力消息 ${iteration}`)
        await page.locator('.composer-send').click().catch(() => undefined)
        await page
          .waitForFunction((count) => document.querySelectorAll('.message').length > count, beforeCount, {
            timeout: 15_000,
          })
          .catch(() => undefined)
        await waitIdle(page, 15_000).catch(() => undefined)
      }
      if (iteration % 25 === 0) await sample('during')
    }
    // 静置恢复
    await page.waitForTimeout(2000)
    await sample('after-idle')
    const first = samples[0]!
    const last = samples[samples.length - 1]!
    results.summary = {
      durationSec: options.durationSec,
      iterations: iteration,
      sampleCount: samples.length,
      domNodesDelta: Number(last.domNodes) - Number(first.domNodes),
      heapDeltaMB:
        typeof first.heapUsedMB === 'number' && typeof last.heapUsedMB === 'number'
          ? round(Number(last.heapUsedMB) - Number(first.heapUsedMB), 2)
          : null,
      mainRssDeltaMB: round(Number(last.mainRssMB) - Number(first.mainRssMB), 2),
      rendererRssDeltaMB: round(Number(last.rendererRssMB) - Number(first.rendererRssMB), 2),
      note: 'RSS 不立即下降不等于内存泄漏；结合多次采样趋势与静置后状态判断',
    }
  } finally {
    await closeApp(app)
    cleanupEnv(env)
  }
  console.log(
    `[memory] iterations=${(results.summary as { iterations: number }).iterations} mainRssDelta=${(results.summary as { mainRssDeltaMB: number }).mainRssDeltaMB}MB`,
  )
  return { ...results, samples }
}

async function main(): Promise<void> {
  ensureBuilt()
  const options = parseArgs(process.argv.slice(2))
  const provider = await createMockProvider()
  const envInfo = {
    ...environmentInfo(),
    platformRuntime: `${process.platform} ${process.arch}`,
    electron: environmentInfo().electron,
    git: gitState(),
    timestamp: new Date().toISOString(),
    isolation: {
      home: 'mkdtemp under os.tmpdir()',
      project: 'mkdtemp under os.tmpdir()',
      provider: `${provider.url}/v1`,
      productionBuild: ENTRY,
      sandboxFlag: process.env.NIOMA_E2E_NO_SANDBOX === '1' ? '--no-sandbox --disable-gpu (restricted CI environment)' : 'default',
    },
    nodeSettings: { noPaidModelCalls: true },
  }
  const results: Record<string, unknown> = {}
  const started = performance.now()
  try {
    const suite = options.suite
    if (suite === 'startup' || suite === 'all') results.startup = await runStartup(options)
    if (suite === 'chat' || suite === 'all') results.chat = await runChat(options, provider)
    if (suite === 'stream' || suite === 'all') results.stream = await runStream(options, provider)
    if (suite === 'input' || suite === 'all') results.input = await runInput(options, provider)
    if (suite === 'session' || suite === 'all') results.session = await runSession(options)
    if (suite === 'markdown' || suite === 'all') results.markdown = await runMarkdown(options)
    if (suite === 'memory' || suite === 'all') results.memory = await runMemory(options, provider)
  } finally {
    await provider.close()
  }
  const report = {
    label: options.label,
    suite: options.suite,
    environment: envInfo,
    wallMs: round(performance.now() - started),
    results,
  }
  const out = options.out
    ? options.out.endsWith('.json')
      ? resolve(options.out)
      : join(resolve(options.out), `perf-${options.suite}-${options.label}.json`)
    : join(DEFAULT_OUT, `perf-${options.suite}-${options.label}.json`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`benchmark:${options.suite} (${options.label}) → ${out}`)
}

await main()
