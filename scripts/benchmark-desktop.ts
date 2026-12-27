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
  readRenderedMessages,
  readAgentResources,
  readRendererCdpMetrics,
  summarize,
  writeSyntheticSessionLog,
  type BenchEnvironment,
  type MockProvider,
  type MockStreamContext,
} from './lib/desktop-benchmark'
import { sessionMarker, verifyFinalText, verifySessionTranscript } from './lib/benchmark-assertions'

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

function parseDurationSeconds(raw: string): number {
  const match = /^(\d+(?:\.\d+)?)([smh]?)$/i.exec(raw.trim())
  if (!match) return 30
  const value = Number(match[1])
  const unit = (match[2] ?? 's').toLowerCase()
  const seconds = unit === 'h' ? value * 3600 : unit === 'm' ? value * 60 : value
  return Number.isFinite(seconds) ? Math.max(5, seconds) : 30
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
    else if (arg.startsWith('--duration=') || arg === '--duration') options.durationSec = parseDurationSeconds(arg.includes('=') ? arg.split('=')[1]! : next())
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
  try {
    await page.waitForFunction(
      ({ prev, expected }) => {
        const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
        // 有界历史窗口会随新消息回收最旧消息，节点数量不一定增加；
        // 改为要求「最后一条助手消息包含目标标记」且窗口至少不减少。
        if (nodes.length < Math.min(prev, 1)) return false
        const text = nodes[nodes.length - 1]?.textContent ?? ''
        const state = document.querySelector('.chat')?.getAttribute('data-state') ?? ''
        return text.includes(expected) && !state.includes(':streaming')
      },
      { prev: before, expected: marker },
      { timeout },
    )
  } catch (error) {
    const diag = await page.evaluate(() => ({
      assistantCount: document.querySelectorAll('.message.assistant').length,
      lastTexts: [...document.querySelectorAll('.message.assistant .message-text')].slice(-3).map((node) => node.textContent),
      streaming: (document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
      error: document.querySelector('.alert.error')?.textContent ?? null,
      textarea: document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value ?? null,
      mounted: document.querySelectorAll('.message[data-message-id]').length,
      win: (window as unknown as { __benchHistoryWindow?: unknown }).__benchHistoryWindow,
    }))
    console.log(
      '[sendPrompt timeout]',
      JSON.stringify({ before, ...diag, lastTexts: diag.lastTexts.map((text) => (text ?? '').slice(0, 40)) }),
    )
    throw error
  }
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

async function waitForHistoryRestore(page: Page, sessionId: string, total: number, timeout = 60_000): Promise<void> {
  await page.waitForFunction(
    ({ id, expected }) => {
      const w = (window as unknown as { __benchHistoryWindow?: { total?: number } }).__benchHistoryWindow
      const restored = (window as unknown as { __benchScrollRestore?: { sessionId?: string; ok?: boolean } }).__benchScrollRestore
      return Boolean(w && w.total === expected && restored && restored.sessionId === id)
    },
    { id: sessionId, expected: total },
    { timeout },
  )
}

async function readScrollRestore(page: Page): Promise<unknown> {
  return page.evaluate(() => (window as unknown as { __benchScrollRestore?: unknown }).__benchScrollRestore ?? null)
}

async function runChat(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  for (const messageCount of options.sizes) {
    const samples: Array<Record<string, unknown>> = []
    for (let sample = 0; sample < options.samples; sample += 1) {
      const turns = Math.floor(messageCount / 2)
      const sessionId = `bench-long-${messageCount}`
      const env = createBenchEnvironment({
        prefix: `bench-chat-${messageCount}`,
        sessions: [
          { id: 'bench-start', title: '起始会话', updatedOffset: 0, turns: 0 },
          {
            id: sessionId,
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
      provider.setHandler(({ res }) => {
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
        const cdpAfterOpen = await readRendererCdpMetrics(page)
        const procAfter = await readProcessMetrics(app)
        const collect = await collectors.read()
        const hasBoundedWindow = await page.evaluate(() =>
          Boolean((window as unknown as { __benchHistoryWindow?: unknown }).__benchHistoryWindow),
        )

        if (!hasBoundedWindow) {
          // 旧实现（b06ac73 及之前）没有有界窗口/锚点恢复机制：走兼容测量路径，
          // 避免把旧实现牵进全量挂载数千条消息的数分钟渲染。仍记录其真实的
          // 首次打开、重新进入（无记忆滚动）与「有记忆滚动」时的全量挂载行为。
          const scroll = await scrollMessages(page)
          const tNew = performance.now()
          const beforeCount = await page.locator('.message').count()
          await sendPrompt(page, '新增一条消息', 'CHAT-NEW-END', 20_000)
          const newMessageMs = performance.now() - tNew
          await page.waitForTimeout(100)
          const afterNew = await readRenderMetrics(page)
          const newCount = await page.locator('.message').count()
          // 回到底部后切走再回来（无记忆像素位置，旧实现保持 80 条挂载）
          await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('.messages')
            if (el) el.scrollTop = el.scrollHeight
          })
          await page.waitForTimeout(120)
          await page.locator('.session-name[title*="起始会话"]').first().click()
          await page.waitForTimeout(150)
          const tClean = performance.now()
          await page.locator(`.session-name[title*="长会话 ${messageCount}"]`).first().click()
          await page.waitForFunction(
            () =>
              document.querySelectorAll('.message.assistant .message-text').length > 0 &&
              !(document.querySelector('.chat')?.getAttribute('data-state') ?? '').includes(':streaming'),
            undefined,
            { timeout: 30_000 },
          )
          const reenterCleanMs = performance.now() - tClean
          await page.waitForTimeout(100)
          const afterReenter = await readRenderMetrics(page)
          // 有记忆像素位置时旧实现会 setHistoryStart(0) 全量挂载：每个规模只跑一次，
          // 10000 条规模跳过以避免旧实现全量渲染拖垮基线运行。
          let rememberedScrollReenter: Record<string, unknown> | null = null
          if (sample === 0 && messageCount <= 3000) {
            await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>('.messages')
              if (el) el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.3
            })
            await page.waitForTimeout(150)
            await page.locator('.session-name[title*="起始会话"]').first().click()
            await page.waitForTimeout(150)
            const tRemembered = performance.now()
            await page.locator(`.session-name[title*="长会话 ${messageCount}"]`).first().click()
            await page
              .waitForFunction(
                (expected) => document.querySelectorAll('.message[data-message-id]').length >= expected,
                messageCount,
                { timeout: 45_000 },
              )
              .catch(() => undefined)
            await page.waitForTimeout(200)
            const mountedAfter = await readRenderMetrics(page)
            rememberedScrollReenter = {
              reenterMs: round(performance.now() - tRemembered),
              mountedMessages: mountedAfter.mountedMessageIds.length,
              messages: mountedAfter.messages,
              domNodes: mountedAfter.domNodes,
            }
          }
          await collectors.stop()
          await page.locator('.session-name[title*="起始会话"]').first().click()
          await page.waitForTimeout(150)
          const afterSwitch = await readRenderMetrics(page)
          const procEnd = await readProcessMetrics(app)
          samples.push({
            messageCount,
            expectedMessageCount: messageCount,
            legacyBaseline: true,
            hasBoundedWindow: false,
            loadMs: round(loadMs),
            reenterMs: round(reenterCleanMs),
            reenterCleanMs: round(reenterCleanMs),
            rememberedScrollReenter,
            firstTextMs: collect.firstTextMs === null ? null : round(collect.firstTextMs),
            domNodesAfterOpen: afterOpen.domNodes,
            domNodesBeforeOpen: before.domNodes,
            messages: afterOpen.messages,
            mountedAfterOpen: afterOpen.mountedMessageIds.length,
            domNodesAfterReenter: afterReenter.domNodes,
            mountedAfterReenter: afterReenter.mountedMessageIds.length,
            mainRssMB: round(procAfter.mainRss / 1024 / 1024, 2),
            rendererRssMB: round(procAfter.rendererRss / 1024 / 1024, 2),
            mainRssEndMB: round(procEnd.mainRss / 1024 / 1024, 2),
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
            afterNewMounted: afterNew.mountedMessageIds.length,
            afterNewDom: afterNew.domNodes,
            navJumpMs: null,
            navJumpRestored: false,
            backToBottomMs: null,
            resizeAnchorErrorPx: null,
            resizeBottomStayedPinned: null,
            domNodesAfterSwitchAway: afterSwitch.domNodes,
            messagesAfterSwitchAway: afterSwitch.messages,
          })
        } else {
        const scroll = await scrollMessages(page)

        // V4：滚动到历史中段 → 切走 → 重新进入，检查锚点恢复与重复进入性能。
        await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('.messages')!
          el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.45
        })
        await page.waitForTimeout(200)
        const midAnchor = await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('.messages')
          if (!el) return null
          const box = el.getBoundingClientRect()
          for (const row of document.querySelectorAll<HTMLElement>('.message[data-message-id]')) {
            const rect = row.getBoundingClientRect()
            if (rect.bottom <= box.top + 1) continue
            if (rect.top >= box.bottom - 1) return null
            return {
              id: row.getAttribute('data-message-id'),
              offset: rect.top - box.top,
              scrollTop: el.scrollTop,
            }
          }
          return null
        })
        await page.locator('.session-name[title*="起始会话"]').first().click()
        await page.waitForTimeout(200)
        await page.evaluate(() => {
          delete (window as unknown as { __benchScrollRestore?: unknown }).__benchScrollRestore
          const w = window as unknown as { __benchHistoryWindow?: unknown }
          w.__benchHistoryWindow = null
        })
        const tReenter = performance.now()
        await page.locator(`.session-name[title*="长会话 ${messageCount}"]`).first().click()
        await waitForHistoryRestore(page, sessionId, messageCount, 60_000)
        const reenterMs = performance.now() - tReenter
        await page.waitForTimeout(120)
        const afterReenter = await readRenderMetrics(page)
        const restoreMid = await readScrollRestore(page)
        const midAnchorMounted = midAnchor?.id
          ? afterReenter.mountedMessageIds.includes(midAnchor.id)
          : false

        // V6：完整浏览（从当前中段 → 顶部 → 底部），采样峰值挂载/ DOM 与回收结果。
        const browseTop = await page.evaluate(async () => {
          const el = document.querySelector<HTMLElement>('.messages')!
          const frames = () =>
            new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          let peakMounted = 0
          let peakDom = 0
          const measure = (): void => {
            peakMounted = Math.max(peakMounted, document.querySelectorAll('.message[data-message-id]').length)
            peakDom = Math.max(peakDom, document.querySelectorAll('*').length)
          }
          const start = el.scrollTop
          const steps = 40
          for (let i = 1; i <= steps; i += 1) {
            el.scrollTop = Math.max(0, start * (1 - i / steps))
            await frames()
            measure()
          }
          el.scrollTop = 0
          await frames()
          await frames()
          measure()
          const first = document.querySelector<HTMLElement>('.message[data-message-id]')
          return {
            peakMounted,
            peakDom,
            mounted: document.querySelectorAll('.message[data-message-id]').length,
            domNodes: document.querySelectorAll('*').length,
            firstId: first?.getAttribute('data-message-id') ?? null,
            firstVisible:
              first !== null && first.getBoundingClientRect().top < el.getBoundingClientRect().bottom,
            hiddenLabel: document.querySelector('.history-more-button')?.textContent ?? null,
          }
        })
        const browseBottom = await page.evaluate(async () => {
          const el = document.querySelector<HTMLElement>('.messages')!
          const frames = () =>
            new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          let peakMounted = 0
          let peakDom = 0
          const sample = (): void => {
            peakMounted = Math.max(peakMounted, document.querySelectorAll('.message[data-message-id]').length)
            peakDom = Math.max(peakDom, document.querySelectorAll('*').length)
          }
          const steps = 40
          for (let i = 1; i <= steps; i += 1) {
            const max = el.scrollHeight - el.clientHeight
            el.scrollTop = max * (i / steps)
            await frames()
            sample()
          }
          el.scrollTop = el.scrollHeight
          await frames()
          await frames()
          sample()
          const max = el.scrollHeight - el.clientHeight
          const rows = [...document.querySelectorAll<HTMLElement>('.message[data-message-id]')]
          const last = rows[rows.length - 1]
          return {
            peakMounted,
            peakDom,
            mounted: rows.length,
            domNodes: document.querySelectorAll('*').length,
            nearBottom: el.scrollHeight - el.scrollTop - el.clientHeight <= 80,
            lastId: last?.getAttribute('data-message-id') ?? null,
            lastVisible: last ? last.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 80 : false,
          }
        })

        // 新增一条消息（本地 Mock 短回复）；位于底部时继续跟随且 DOM 有界。
        const t1 = performance.now()
        const beforeCount = await page.locator('.message').count()
        await sendPrompt(page, '新增一条消息', 'CHAT-NEW-END', 20_000)
        const newMessageMs = performance.now() - t1
        await page.waitForTimeout(120)
        const afterNew = await readRenderMetrics(page)
        const newCount = await page.locator('.message').count()

        // V13：MessageNav 跳转到未挂载的最早消息，再回到底部。
        // 旧版本（b06ac73 及之前）没有有界窗口标记；跳转到最早消息会触发全量挂载，
        // 基线对比时跳过此新能力场景，避免把旧实现拖入数分钟全量渲染。
        let navJumpMs: number | null = null
        let navJumpRestored = false
        let navJumpMountedAfter = 0
        let backToBottomMs: number | null = null
        let backToBottomDom = afterNew.domNodes
        try {
          if (!hasBoundedWindow) throw new Error('legacy-baseline-skip-nav')
          await page.locator('.message-nav-trigger').hover({ timeout: 5000 })
          await page.locator('.message-nav-item').first().waitFor({ timeout: 5000 })
          const tNav = performance.now()
          await page.locator('.message-nav-item').first().click({ timeout: 5000 })
          await page.waitForFunction(
            (expectedId) => Boolean(document.querySelector(`[data-message-id="${expectedId}"]`)),
            `u-${sessionId}-t0`,
            { timeout: 20_000 },
          )
          navJumpMs = performance.now() - tNav
          await page.waitForTimeout(150)
          navJumpRestored = await page.evaluate((expectedId) => {
            const el = document.querySelector<HTMLElement>('.messages')
            const row = document.querySelector<HTMLElement>(`[data-message-id="${expectedId}"]`)
            if (!el || !row) return false
            const r = row.getBoundingClientRect()
            const c = el.getBoundingClientRect()
            return r.top < c.bottom && r.bottom > c.top
          }, `u-${sessionId}-t0`)
          navJumpMountedAfter = await page.evaluate(
            () => document.querySelectorAll('.message[data-message-id]').length,
          )
          const jumpLatest = page.locator('.jump-latest')
          if ((await jumpLatest.count()) > 0) {
            const tBottom = performance.now()
            await jumpLatest.first().click({ timeout: 5000 })
            await page.waitForFunction(
              (expectedId) => Boolean(document.querySelector(`[data-message-id="${expectedId}"]`)),
              `a-${sessionId}-t${turns - 1}`,
              { timeout: 20_000 },
            )
            await page.waitForTimeout(120)
            backToBottomMs = performance.now() - tBottom
            backToBottomDom = await page.evaluate(() => document.querySelectorAll('*').length)
          }
        } catch {
          navJumpRestored = false
        }

        // V15：窗口尺寸变化后重新测量并保持阅读位置（在中段阅读位置测试，底部的跟随状态另行验证）。
        let resizeAnchorErrorPx: number | null = null
        let resizeBottomStayedPinned: boolean | null = null
        try {
          if (!hasBoundedWindow) throw new Error('legacy-baseline-skip-resize')
          await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('.messages')!
            el.scrollTop = (el.scrollHeight - el.clientHeight) * 0.4
          })
          await page.waitForTimeout(180)
          const anchorBefore = await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('.messages')
            if (!el) return null
            const box = el.getBoundingClientRect()
            for (const row of document.querySelectorAll<HTMLElement>('.message[data-message-id]')) {
              const rect = row.getBoundingClientRect()
              if (rect.bottom <= box.top + 1) continue
              if (rect.top >= box.bottom - 1) return null
              return { id: row.getAttribute('data-message-id'), offset: rect.top - box.top }
            }
            return null
          })
          if (anchorBefore) {
            await app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width - 180, height)
            })
            await page.waitForTimeout(350)
            resizeAnchorErrorPx = await page.evaluate(({ id, offset }) => {
              const el = document.querySelector<HTMLElement>('.messages')
              const row = document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
              if (!el || !row) return null
              const actual = row.getBoundingClientRect().top - el.getBoundingClientRect().top
              return Math.round(Math.abs(actual - offset) * 10) / 10
            }, anchorBefore)
            await app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width + 180, height)
            })
            await page.waitForTimeout(200)
            // 滚回底部后改变窗口尺寸：跟随状态应保持在底部。
            await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>('.messages')!
              el.scrollTop = el.scrollHeight
            })
            await page.waitForTimeout(180)
            await app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width - 120, height)
            })
            await page.waitForTimeout(300)
            resizeBottomStayedPinned = await page.evaluate(() => {
              const el = document.querySelector<HTMLElement>('.messages')
              if (!el) return false
              return el.scrollHeight - el.scrollTop - el.clientHeight <= 80
            })
            await app.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width + 120, height)
            })
            await page.waitForTimeout(150)
          }
        } catch {
          resizeAnchorErrorPx = null
        }

        await collectors.stop()
        // 切回起始会话，测量非活动缓存/卸载
        await page.locator('.session-name[title*="起始会话"]').first().click()
        await page.waitForTimeout(250)
        const afterSwitch = await readRenderMetrics(page)
        const procEnd = await readProcessMetrics(app)
        const agentResources = await readAgentResources(page)
        samples.push({
          messageCount,
          expectedMessageCount: messageCount,
          loadMs: round(loadMs),
          reenterMs: round(reenterMs),
          scrollRestoreMid: restoreMid,
          midAnchorId: midAnchor?.id ?? null,
          midAnchorMounted,
          firstTextMs: collect.firstTextMs === null ? null : round(collect.firstTextMs),
          domNodesAfterOpen: afterOpen.domNodes,
          domNodesBeforeOpen: before.domNodes,
          messages: afterOpen.messages,
          mountedAfterOpen: afterOpen.mountedMessageIds.length,
          domNodesAfterReenter: afterReenter.domNodes,
          mountedAfterReenter: afterReenter.mountedMessageIds.length,
          rendererJsHeapUsedMB: cdpAfterOpen.jsHeapUsed === null ? null : round(cdpAfterOpen.jsHeapUsed / 1024 / 1024, 2),
          rendererJsHeapTotalMB: cdpAfterOpen.jsHeapTotal === null ? null : round(cdpAfterOpen.jsHeapTotal / 1024 / 1024, 2),
          rendererDomNodesCdp: cdpAfterOpen.nodes,
          heapUsedAfterMB: afterOpen.heapUsed === null ? null : round(afterOpen.heapUsed / 1024 / 1024, 2),
          heapUsedAfterNewMB: afterNew.heapUsed === null ? null : round(afterNew.heapUsed / 1024 / 1024, 2),
          mainRssMB: round(procAfter.mainRss / 1024 / 1024, 2),
          rendererRssMB: round(procAfter.rendererRss / 1024 / 1024, 2),
          mainRssBeforeMB: round(procBefore.mainRss / 1024 / 1024, 2),
          mainRssEndMB: round(procEnd.mainRss / 1024 / 1024, 2),
          utilityRssEndMB: round(procEnd.utilityRss / 1024 / 1024, 2),
          agentResources,
          longTasks: collect.longTasks,
          longTaskTotalMs: round(collect.longTaskTotalMs),
          longTaskMaxMs: round(collect.longTaskMaxMs),
          mutations: collect.mutations,
          childMutations: collect.childMutations,
          charMutations: collect.charMutations,
          scrollFrameP50: round(scroll.frameP50),
          scrollFrameP95: round(scroll.frameP95),
          scrollFrameMax: round(scroll.frameMax),
          browseTop,
          browseBottom,
          hasBoundedWindow,
          maxMountedDuringBrowse: Math.max(
            Number(browseTop.peakMounted ?? 0),
            Number(browseBottom.peakMounted ?? 0),
          ),
          maxDomDuringBrowse: Math.max(Number(browseTop.peakDom ?? 0), Number(browseBottom.peakDom ?? 0)),
          newMessageMs: round(newMessageMs),
          newMessageAdded: newCount - beforeCount,
          afterNewMounted: afterNew.mountedMessageIds.length,
          afterNewDom: afterNew.domNodes,
          navJumpMs: navJumpMs === null ? null : round(navJumpMs),
          navJumpRestored,
          navJumpMountedAfter,
          backToBottomMs: backToBottomMs === null ? null : round(backToBottomMs),
          backToBottomDom,
          resizeAnchorErrorPx,
          resizeBottomStayedPinned,
          hiddenHistoryLabel: null,
          loadEarlierMs: null,
          messagesAfterLoadEarlier: null,
          allLoadedMs: null,
          messagesAfterLoadAll: null,
          domNodesAfterSwitchAway: afterSwitch.domNodes,
          messagesAfterSwitchAway: afterSwitch.messages,
        })
        }
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`C-${messageCount}`] = { samples, summary: summarizeObject(samples) }
    console.log(`[chat] ${messageCount} messages: load median=${
      (results[`C-${messageCount}`] as { summary: { loadMs?: { median: number } } }).summary.loadMs?.median ?? 0
    }ms reenter=${
      (results[`C-${messageCount}`] as { summary: { reenterMs?: { median: number } } }).summary.reenterMs?.median ?? 0
    }ms mounted=${
      (results[`C-${messageCount}`] as { summary: { mountedAfterOpen?: { median: number } } }).summary.mountedAfterOpen?.median ?? 0
    }`)
  }
  return results
}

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
          return history.map((turn) => ({
            id: turn.id,
            text: turn.text,
            status: turn.status,
            steps: (turn.steps ?? []).map((step) => ({ id: step.id, name: step.name, status: step.status })),
            interactions: (turn.interactions ?? []).length,
          }))
        })
        const last = persisted[persisted.length - 1]
        const finalText = last?.text ?? ''
        const compare = verifyFinalText(finalText, expected, 'allow-difference')
        const toolStepOk = scenario.tool
          ? toolCalls >= 1 && (last?.steps ?? []).some((step) => step.name === 'read' && step.status === 'ok')
          : true
        const cancelTextOk = scenario.cancelAfterMs
          ? !finalText.includes('T10-END') && finalText.length < expected.length
          : true
        const consistent = scenario.cancelAfterMs
          ? last?.status === 'stopped' && cancelTextOk
          : compare.ok && toolStepOk
        samples.push({
          scenario: scenario.id,
          chunks: Math.ceil(expected.length / scenario.chunkSize),
          expectedChars: expected.length,
          finalChars: finalText.length,
          consistent,
          rawConsistent: scenario.cancelAfterMs ? last?.status === 'stopped' : compare.rawEqual,
          normalizedConsistent: scenario.cancelAfterMs ? last?.status === 'stopped' : compare.normalizedEqual,
          newlinePolicy: compare.policy,
          ...(compare.reason ? { mismatchReason: compare.reason } : {}),
          toolStepOk,
          cancelTextOk,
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
      { id: 'bench-input', title: '输入测试会话', updatedOffset: 100, turns: 100 },
      { id: 'bench-input-bg', title: '后台会话', updatedOffset: 2000, turns: 20 },
      { id: 'bench-input-bg2', title: '后台会话 2', updatedOffset: 2100, turns: 10 },
      { id: 'bench-input-bg3', title: '后台会话 3', updatedOffset: 2200, turns: 10 },
      { id: 'bench-input-bg4', title: '后台会话 4', updatedOffset: 2300, turns: 10 },
    ],
    activeSessionId: 'bench-input',
    projectFiles: { 'README.md': '# benchmark background project\n' },
  })
  applyMockChannel(env.home, provider.url)
  const slowText = repeatToLength('后台持续流式输出文本，用于输入期间刷新与后台会话测试。', 1200)
  const slowBgText = repeatToLength(
    '后台会话持续流式输出用于前台输入隔离测量，包含 Markdown **强调**、`code` 与列表项。\n\n',
    9000,
  )
  provider.setHandler(async (ctx) => {
    const text = lastUserText(ctx.body)
    const body = ctx.body as { messages?: Array<{ role?: string }> } | null
    const hasToolResult = (body?.messages ?? []).some((message) => message?.role === 'tool')
    if (text.includes('BG-TOOL') && !hasToolResult) {
      ctx.writeChunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_bg_tool_${ctx.requestIndex}`,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) },
          },
        ],
      })
      ctx.writeChunk({}, 'tool_calls')
      ctx.res.write('data: [DONE]\n\n')
      ctx.res.end()
      return
    }
    if (text.includes('BG-STREAM')) {
      await streamTextChunks(ctx, `${slowBgText}BG-STREAM-END`, 30, 18)
    } else if (text.includes('BG-TOOL')) {
      await streamTextChunks(ctx, `${slowBgText}BG-TOOL-END`, 60, 4)
    } else if (text.includes('SLOW-BG')) {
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
    await instrumentPoll(page)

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

    // I7 前台输入与三个后台会话（流式 + 工具 + 时间线/费用统计）隔离
    await page.locator('.session-name[title*="输入测试会话"]').first().click()
    await waitIdle(page, 15_000).catch(() => undefined)
    const backgroundSessions = [
      { title: '后台会话 2', prompt: 'BG-STREAM 后台流式 A', marker: 'BG-STREAM-END' },
      { title: '后台会话 3', prompt: 'BG-STREAM 后台流式 B', marker: 'BG-STREAM-END' },
      { title: '后台会话 4', prompt: 'BG-TOOL 读取项目文件', marker: 'BG-TOOL-END' },
    ]
    const bgStart = performance.now()
    for (const bg of backgroundSessions) {
      await page.locator(`.session-name[title*="${bg.title}"]`).first().click()
      await page.locator('.composer textarea').fill(bg.prompt)
      await page.locator('.composer-send').click({ timeout: 10_000 })
      await page.waitForTimeout(120)
    }
    await page.locator('.session-name[title*="输入测试会话"]').first().click()
    await page.waitForTimeout(350)
    await page.evaluate(() => {
      const target = document.querySelector<HTMLElement>('.messages')
      const state = { foregroundMutations: 0, foregroundChildMutations: 0, installed: false }
      ;(window as unknown as { __benchIsolation?: typeof state }).__benchIsolation = state
      if (!target) return
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          state.foregroundMutations += 1
          if (record.type === 'childList') state.foregroundChildMutations += 1
        }
      })
      observer.observe(target, { childList: true, subtree: true, characterData: true })
      ;(window as unknown as { __benchIsolationObserver?: MutationObserver }).__benchIsolationObserver = observer
      state.installed = true
    })
    await page.locator('.composer textarea').click()
    await resetInputTracker(page)
    const diagBefore = await page.evaluate(() => {
      const fn = (window as unknown as { __niomaDiag?: () => unknown }).__niomaDiag
      return fn ? fn() : null
    })
    await page.keyboard.type('foreground-input-with-three-background-agents', { delay: 8 })
    await page.waitForTimeout(120)
    const bgInputSamples = await readInputSamples(page)
    const isolation = await page.evaluate(() => {
      const state = (window as unknown as { __benchIsolation?: { foregroundMutations: number; foregroundChildMutations: number; installed: boolean } }).__benchIsolation
      ;(window as unknown as { __benchIsolationObserver?: MutationObserver }).__benchIsolationObserver?.disconnect()
      return state ?? null
    })
    await page
      .waitForFunction(
        () => {
          const fn = (window as unknown as { __niomaDiag?: () => { chatCache?: { sessions?: Array<{ id: string; status: string; loaded: boolean }> } } }).__niomaDiag
          if (!fn) return true
          const diag = fn()
          const sessions = diag.chatCache?.sessions ?? []
          const bg = sessions.filter((session) => session.id.startsWith('bench-input-bg'))
          return bg.length >= 3 && bg.every((session) => session.loaded && session.status !== 'streaming' && session.status !== 'running')
        },
        undefined,
        { timeout: 90_000 },
      )
      .catch(() => undefined)
    const backgroundElapsedMs = performance.now() - bgStart
    const diagAfter = await page.evaluate(() => {
      const fn = (window as unknown as { __niomaDiag?: () => unknown }).__niomaDiag
      return fn ? fn() : null
    })
    const queueStats = await page.evaluate(() =>
      window.nioma.agent.queueStats ? window.nioma.agent.queueStats() : null,
    )
    const pollStats = await readPollStats(page)
    await page.locator('.session-name[title*="后台会话 3"]').first().click()
    await waitLastAssistant(page, 'BG-STREAM-END', 20_000).catch(() => undefined)
    const bg3Text = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
      return nodes[nodes.length - 1]?.textContent ?? ''
    })
    const bg3Verified = bg3Text.includes('BG-STREAM-END')
    await page.locator('.session-name[title*="后台会话 4"]').first().click()
    await waitLastAssistant(page, 'BG-TOOL-END', 20_000).catch(() => undefined)
    const bg4Text = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
      return nodes[nodes.length - 1]?.textContent ?? ''
    })
    const bg4Verified = bg4Text.includes('BG-TOOL-END')
    results.I7 = {
      ...bgInputSamples,
      foregroundMutations: isolation?.foregroundMutations ?? null,
      foregroundChildMutations: isolation?.foregroundChildMutations ?? null,
      isolationInstalled: isolation?.installed ?? false,
      backgroundElapsedMs: round(backgroundElapsedMs),
      backgroundSessions: backgroundSessions.length,
      queueStats,
      pollStats,
      diagBefore,
      diagAfter,
      bg3Verified,
      bg4Verified,
    }
    results.notes = {
      ime: 'I2 为合成 composition 事件，不能替代真实系统中文输入法人工复核',
      sizes: 'I1 连续输入、I5/I6/I7 流式期间输入均使用真实 Electron 键盘事件与捕获监听',
      isolation: 'I7 后台 3 个会话同时流式/工具执行，前台输入期间统计前景 DOM 变更与队列状态',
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

async function runSession(options: CliOptions, provider: MockProvider): Promise<Record<string, unknown>> {
  const results: Record<string, unknown> = {}
  let verifyMarker = '会话验证回复'
  provider.setHandler(async (ctx) => {
    await streamTextChunks(ctx, verifyMarker, 4, 1)
  })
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
          build: (index: number) => ({ index, mixed: index % 10 === 0 }),
        })),
        activeSessionId: 'bench-sess-0',
      })
      applyMockChannel(env.home, provider.url)
      verifyMarker = sessionMarker(`sess-${sessionCount}-${sample}-${Date.now()}`, 'bench-sess-1')
      let app: ElectronApplication | null = null
      try {
        const launched = await launchBenchApp(env, { expectMarker: '第 99 轮' })
        app = launched.app
        const page = launched.page
        const listMetrics = await page.evaluate(() => ({
          sessionRows: document.querySelectorAll('.session-name').length,
          domNodes: document.querySelectorAll('*').length,
        }))
        const switchTimes: number[] = []
        for (let i = 0; i < 20; i += 1) {
          const target = i % 2 === 0 ? 'bench-sess-1' : 'bench-sess-0'
          const title = target === 'bench-sess-1' ? '会话列表 1' : '会话列表 0'
          const t = performance.now()
          await page.locator(`.session-name[title*="${title}"]`).first().click()
          await waitLastAssistant(page, '第 99 轮', 30_000)
          switchTimes.push(performance.now() - t)
        }
        for (let i = 0; i < 10; i += 1) {
          await page.locator('.session-name[title*="会话列表 0"]').first().click()
          await page.locator('.session-name[title*="会话列表 1"]').first().click()
        }
        await waitLastAssistant(page, '第 99 轮', 30_000)
        await page.waitForTimeout(250)

        const syntheticRendered = await readRenderedMessages(page)
        const syntheticTargetId = 'a-bench-sess-1-t99'
        const syntheticTarget = syntheticRendered.find((message) => message.id === syntheticTargetId)
        const syntheticOwnership = syntheticRendered.every(
          (message) => message.sessionId === undefined || message.sessionId === 'bench-sess-1',
        )
        const noForeignSynthetic = !syntheticRendered.some(
          (message) => message.sessionId === 'bench-sess-0' || message.id.includes('bench-sess-0-'),
        )

        const beforeSend = await readRenderMetrics(page)
        await sendPrompt(page, `会话严格校验 ${sample}`, verifyMarker, 30_000)
        await page.waitForTimeout(120)
        const rendered = await readRenderedMessages(page)
        const persisted = await page.evaluate(async () => {
          const turns = await window.nioma.session.history('bench-sess-1')
          const last = turns[turns.length - 1]
          return last ? { id: last.id, text: last.text, status: last.status, turns: turns.length } : null
        })
        const targetMessageId = persisted ? `a-${persisted.id}` : ''
        const verification = verifySessionTranscript(rendered, {
          activeSessionId: 'bench-sess-1',
          targetMessageId,
          expectedFinalText: verifyMarker,
          newlinePolicy: 'exact',
          foreignMarkers: ['bench-sess-0'],
        })
        const persistedExact = persisted
          ? verifyFinalText(persisted.text, verifyMarker, 'exact')
          : null
        const after = await readRenderMetrics(page)
        const proc = await readProcessMetrics(app)
        const cdp = await readRendererCdpMetrics(page)
        const agentResources = await readAgentResources(page)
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
          mountedMessageCount: after.mountedMessageIds.length,
          finalTextConsistent: verification.ok && Boolean(persistedExact?.ok) && Boolean(syntheticTarget) && syntheticOwnership && noForeignSynthetic,
          verification: {
            ok: verification.ok,
            checks: verification.checks,
            reasons: verification.reasons,
            rawEqual: verification.text.rawEqual,
            normalizedEqual: verification.text.normalizedEqual,
            newlinePolicy: verification.text.policy,
            persistedRawEqual: persistedExact?.rawEqual ?? false,
            persistedNormalizedEqual: persistedExact?.normalizedEqual ?? false,
            syntheticTargetPresent: Boolean(syntheticTarget),
            syntheticOwnership,
            noForeignSynthetic,
          },
          ...(verification.reasons.length > 0 ? { verificationReasons: verification.reasons } : {}),
          markerLength: verifyMarker.length,
          renderedBeforeSend: beforeSend.messages,
          heapUsedMB: after.heapUsed === null ? null : round(after.heapUsed / 1024 / 1024, 2),
          rendererJsHeapUsedMB: cdp.jsHeapUsed === null ? null : round(cdp.jsHeapUsed / 1024 / 1024, 2),
          rendererJsHeapTotalMB: cdp.jsHeapTotal === null ? null : round(cdp.jsHeapTotal / 1024 / 1024, 2),
          rendererDomNodesCdp: cdp.nodes,
          rendererLayoutCount: cdp.layoutCount,
          mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
          mainHeapMB: round(proc.mainHeapUsed / 1024 / 1024, 2),
          rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
          utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
          gpuRssMB: round(proc.gpuRss / 1024 / 1024, 2),
          agentResources,
        })
      } finally {
        await closeApp(app)
        cleanupEnv(env)
      }
    }
    results[`W-${sessionCount}`] = { samples, summary: summarizeObject(samples) }
    const verified = samples.filter((sample) => sample.finalTextConsistent === true).length
    console.log(
      `[session] ${sessionCount} sessions: switch median=${(
        (results[`W-${sessionCount}`] as { summary: { switchMedianMs?: { median: number } } }).summary.switchMedianMs?.median ?? 0
      ).toFixed(1)}ms verified=${verified}/${samples.length}`,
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
        updatedOffset: 100,
        turns: 1500,
        build: (index) => ({ index, mixed: index % 20 === 0, stepCount: 3 }),
      },
      {
        id: 'bench-mem-b',
        title: '内存压力 B',
        updatedOffset: 2000,
        turns: 500,
        build: (index) => ({ index, mixed: index % 10 === 0, stepCount: 3 }),
      },
      { id: 'bench-bg-1', title: '后台 1', updatedOffset: 3000, turns: 20 },
      { id: 'bench-bg-2', title: '后台 2', updatedOffset: 3100, turns: 20 },
      { id: 'bench-bg-3', title: '后台 3', updatedOffset: 3200, turns: 20 },
    ],
    activeSessionId: 'bench-mem-a',
    projectFiles: { 'README.md': '# soak project\n' },
  })
  applyMockChannel(env.home, provider.url)
  const longBgText = repeatToLength('长测后台流式文本，用于并发输出与事件队列压力。', 24_000)
  const markdownText = repeatToLength(
    '## 长测 Markdown 段落\n\n- 列表项 1：渲染与解析\n- 列表项 2：代码块与表格\n\n```ts\nconst value = 42 // 长测代码块\nfunction verify() { return value }\n```\n\n| 列 | 值 |\n| --- | --- |\n| a | 1 |\n\n',
    40_000,
  )
  provider.setHandler(async (ctx) => {
    const text = lastUserText(ctx.body)
    const body = ctx.body as { messages?: Array<{ role?: string }> } | null
    const hasToolResult = (body?.messages ?? []).some((message) => message?.role === 'tool')
    if (text.includes('SOAK-TOOL') && !hasToolResult) {
      ctx.writeChunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_soak_tool_${ctx.requestIndex}`,
            type: 'function',
            function: { name: 'read', arguments: JSON.stringify({ path: 'README.md' }) },
          },
        ],
      })
      ctx.writeChunk({}, 'tool_calls')
      ctx.res.write('data: [DONE]\n\n')
      ctx.res.end()
      return
    }
    if (text.includes('SOAK-CANCEL')) {
      await streamTextChunks(ctx, `${longBgText}SOAK-CANCEL-END`, 80, 35)
    } else if (text.includes('SOAK-LONG')) {
      await streamTextChunks(ctx, `${longBgText}SOAK-LONG-END`, 120, 25)
    } else if (text.includes('SOAK-MD')) {
      await streamTextChunks(ctx, `${markdownText}\n\nSOAK-MD-END`, 220, 2)
    } else if (text.includes('SOAK-TOOL')) {
      await streamTextChunks(ctx, '长测工具调用完成 SOAK-TOOL-END', 8, 2)
    } else {
      await streamTextChunks(ctx, '内存压力短回复-OK', 6, 1)
    }
  })
  let app: ElectronApplication | null = null
  const samples: Array<Record<string, unknown>> = []
  const results: Record<string, unknown> = {}
  const ops: Record<string, number> = {
    switches: 0,
    scrolls: 0,
    stepsToggles: 0,
    navJumps: 0,
    sends: 0,
    cancels: 0,
    draftSwitches: 0,
    backgroundStarts: 0,
    resizes: 0,
    minimizeRestore: 0,
  }
  try {
    const launched = await launchBenchApp(env, { expectMarker: '第 1499 轮' })
    app = launched.app
    const page = launched.page
    await instrumentPoll(page)
    const startedAt = performance.now()
    const durationMs = options.durationSec * 1000
    const sampleIntervalMs = options.durationSec >= 600 ? 10_000 : 5_000
    const deadline = startedAt + durationMs
    let iteration = 0
    let lastSampleAt = 0
    let lastBgStartAt = 0
    let lastCancelAt = 0
    let lastNavAt = 0

    const diagSnapshot = async (): Promise<unknown> =>
      page.evaluate(() => {
        const fn = (window as unknown as { __niomaDiag?: () => unknown }).__niomaDiag
        return fn ? fn() : null
      })
    const queueStats = async (): Promise<unknown> =>
      page.evaluate(() => (window.nioma.agent?.queueStats ? window.nioma.agent.queueStats() : null))
    const sessionStatus = async (): Promise<Record<string, string>> =>
      page.evaluate(() => {
        const fn = (window as unknown as { __niomaDiag?: () => { chatCache?: { sessions?: Array<{ id: string; status: string }> } } }).__niomaDiag
        const sessions = fn?.().chatCache?.sessions ?? []
        const out: Record<string, string> = {}
        for (const session of sessions) out[session.id] = session.status
        return out
      })

    const sample = async (phase: string): Promise<void> => {
      const render = await readRenderMetrics(page)
      const cdp = await readRendererCdpMetrics(page)
      const proc = await readProcessMetrics(app!)
      const agent = await readAgentResources(page)
      const queue = await queueStats()
      const diag = await diagSnapshot()
      const poll = await readPollStats(page)
      lastSampleAt = performance.now()
      samples.push({
        phase,
        iteration,
        tSec: round((performance.now() - startedAt) / 1000, 1),
        domNodes: render.domNodes,
        mountedMessages: render.mountedMessageIds.length,
        perfMemoryHeapUsedMB: render.heapUsed === null ? null : round(render.heapUsed / 1024 / 1024, 2),
        rendererJsHeapUsedMB: cdp.jsHeapUsed === null ? null : round(cdp.jsHeapUsed / 1024 / 1024, 2),
        rendererJsHeapTotalMB: cdp.jsHeapTotal === null ? null : round(cdp.jsHeapTotal / 1024 / 1024, 2),
        rendererNodesCdp: cdp.nodes,
        rendererDocumentsCdp: cdp.documents,
        rendererListenersCdp: cdp.jsEventListeners,
        rendererLayoutCount: cdp.layoutCount,
        rendererRecalcStyleCount: cdp.recalcStyleCount,
        rendererCpuPercent: proc.rendererCpuPercent,
        mainRssMB: round(proc.mainRss / 1024 / 1024, 2),
        mainHeapUsedMB: round(proc.mainHeapUsed / 1024 / 1024, 2),
        mainHeapTotalMB: round(proc.mainHeapTotal / 1024 / 1024, 2),
        mainExternalMB: round(proc.mainExternal / 1024 / 1024, 2),
        mainArrayBuffersMB: round(proc.mainArrayBuffers / 1024 / 1024, 2),
        mainActiveResources: proc.mainActiveResources,
        rendererRssMB: round(proc.rendererRss / 1024 / 1024, 2),
        gpuRssMB: round(proc.gpuRss / 1024 / 1024, 2),
        utilityRssMB: round(proc.utilityRss / 1024 / 1024, 2),
        processCounts: proc.processCounts,
        processes: proc.processes,
        agentResources: agent,
        queueStats: queue,
        pollStats: poll,
        diag,
      })
    }

    const clickSession = async (title: string): Promise<void> => {
      try {
        await page.locator(`.session-name[title*="${title}"]`).first().click({ timeout: 5000 })
        ops.switches += 1
      } catch {
        /* ignore */
      }
    }
    const scrollSession = async (fraction: number): Promise<void> => {
      try {
        await page.evaluate((ratio) => {
          const el = document.querySelector<HTMLElement>('.messages')
          if (!el) return
          el.scrollTop = Math.max(0, (el.scrollHeight - el.clientHeight) * ratio)
        }, fraction)
        await page.waitForTimeout(40)
        ops.scrolls += 1
      } catch {
        /* ignore */
      }
    }
    const toggleSteps = async (): Promise<void> => {
      try {
        const headers = page.locator('.steps-header')
        const count = await headers.count()
        if (count === 0) return
        const target = headers.nth(Math.min(count - 1, 3))
        await target.click({ timeout: 2000 })
        ops.stepsToggles += 1
      } catch {
        /* ignore */
      }
    }
    const sendInSession = async (title: string, prompt: string, waitDone: boolean): Promise<boolean> => {
      try {
        await clickSession(title)
        const textarea = page.locator('.composer textarea')
        if (await textarea.isDisabled().catch(() => true)) return false
        await textarea.fill(prompt)
        await page.locator('.composer-send').click({ timeout: 5000 })
        ops.sends += 1
        if (waitDone) {
          await waitIdle(page, 20_000).catch(() => undefined)
        }
        return true
      } catch {
        return false
      }
    }

    await sample('baseline')
    while (performance.now() < deadline) {
      iteration += 1
      const elapsed = performance.now() - startedAt
      const fraction = elapsed / durationMs
      const phase =
        fraction < 0.1
          ? 'warmup'
          : fraction < 0.55
            ? 'sustained'
            : fraction < 0.75
              ? 'peak-concurrency'
              : fraction < 0.9
                ? 'drain'
                : 'settle'

      if (phase === 'drain' || phase === 'settle') {
        await page.waitForTimeout(1500)
        if (performance.now() - lastSampleAt >= sampleIntervalMs) await sample(phase)
        continue
      }

      const foreground = iteration % 2 === 0 ? '内存压力 A' : '内存压力 B'
      const longSession = foreground === '内存压力 A' ? '内存压力 A' : '内存压力 B'
      try {
        if (iteration % 3 === 0) await clickSession(longSession)
        if (iteration % 4 === 0) await scrollSession([0.15, 0.4, 0.65, 0.9, 1][iteration % 5] ?? 0.5)
        if (iteration % 7 === 0) await toggleSteps()
        if (iteration % 53 === 0 && elapsed - lastNavAt > 30_000) {
          lastNavAt = elapsed
          try {
            await page.locator('.message-nav-trigger').hover({ timeout: 2000 })
            await page.locator('.message-nav-item').nth(Math.min(50, iteration % 200)).click({ timeout: 3000 })
            ops.navJumps += 1
            await page.waitForTimeout(60)
            await page.keyboard.press('Escape')
          } catch {
            /* ignore */
          }
        }
        if (iteration % 60 === 0) {
          // 周期性发送普通/大型 Markdown 消息（不等待完成，随后切走模拟后台完成）
          const prompt =
            iteration % 180 === 0
              ? 'SOAK-MD 长测大型 Markdown'
              : iteration % 120 === 0
                ? 'SOAK-TOOL 长测工具调用'
                : '长测普通消息'
          const sent = await sendInSession(foreground, prompt, false)
          if (sent) {
            await page.waitForTimeout(250)
            await clickSession(foreground === '内存压力 A' ? '内存压力 B' : '内存压力 A')
          }
        }
        if (iteration % 97 === 0 && elapsed - lastCancelAt > 20_000) {
          lastCancelAt = elapsed
          const sent = await sendInSession('内存压力 B', 'SOAK-CANCEL 长测取消', false)
          if (sent) {
            await page.waitForTimeout(260)
            await page.locator('.composer-stop').click({ timeout: 3000 }).catch(() => undefined)
            ops.cancels += 1
            await waitIdle(page, 10_000).catch(() => undefined)
          }
        }
        if (phase === 'peak-concurrency' && elapsed - lastBgStartAt > 3500) {
          lastBgStartAt = elapsed
          const status = await sessionStatus()
          const backgrounds = ['bench-bg-1', 'bench-bg-2', 'bench-bg-3']
          const idleBg = backgrounds.find((id) => status[id] !== 'streaming' && status[id] !== 'running')
          if (idleBg) {
            const title = idleBg === 'bench-bg-1' ? '后台 1' : idleBg === 'bench-bg-2' ? '后台 2' : '后台 3'
            const sent = await sendInSession(title, 'SOAK-LONG 长测后台流式', false)
            if (sent) ops.backgroundStarts += 1
          }
          // 模拟在后台输出期间前台打字/切换草稿
          await clickSession(foreground)
          await page.locator('.composer textarea').click({ timeout: 3000 }).catch(() => undefined)
          await page.keyboard.type('草稿输入-', { delay: 12 }).catch(() => undefined)
          ops.draftSwitches += 1
          await page.locator('.composer textarea').fill('').catch(() => undefined)
        }
        if (phase === 'warmup' && fraction > 0.04 && fraction < 0.06) {
          try {
            await app!.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              win.minimize()
            })
            await page.waitForTimeout(1200)
            await app!.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              win.restore()
              win.show()
            })
            await page.waitForTimeout(1200)
            ops.minimizeRestore += 1
          } catch {
            /* environment may disallow minimize */
          }
        }
        if (iteration % 400 === 0) {
          try {
            await app!.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width - 160, height)
            })
            await page.waitForTimeout(400)
            await app!.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0]
              if (!win) return
              const [width, height] = win.getSize()
              win.setSize(width + 160, height)
            })
            await page.waitForTimeout(300)
            ops.resizes += 1
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* 单个操作失败不中止长测 */
      }
      if (performance.now() - lastSampleAt >= sampleIntervalMs) await sample(phase)
      await page.waitForTimeout(120)
    }

    // 结束后等待未完成任务收敛（最多 45s）再取最终样本
    const drainDeadline = performance.now() + 45_000
    while (performance.now() < drainDeadline) {
      const status = await sessionStatus()
      const active = Object.values(status).some((value) => value === 'streaming' || value === 'running')
      if (!active) break
      await page.waitForTimeout(1000)
    }
    await page.waitForTimeout(6000)
    await sample('after-settle')
    const finalDiag = await diagSnapshot()
    const finalQueue = await queueStats()
    const finalAgent = await readAgentResources(page)
    const finalProc = await readProcessMetrics(app)
    const finalCdp = await readRendererCdpMetrics(page)
    const finalRender = await readRenderMetrics(page)
    const first = samples[0]!
    const last = samples[samples.length - 1]!
    const numeric = (sample: Record<string, unknown>, key: string): number => {
      const value = sample[key]
      return typeof value === 'number' ? value : 0
    }
    const during = samples.filter((item) => String(item.phase).includes('sustained') || String(item.phase).includes('peak'))
    const firstDuring = during[0] ?? first
    const lastDuring = during[during.length - 1] ?? last
    results.summary = {
      durationSec: round((performance.now() - startedAt) / 1000, 1),
      requestedDurationSec: options.durationSec,
      iterations: iteration,
      sampleCount: samples.length,
      ops,
      mainRssDeltaMB: round(numeric(last, 'mainRssMB') - numeric(first, 'mainRssMB'), 2),
      mainHeapDeltaMB: round(numeric(last, 'mainHeapUsedMB') - numeric(first, 'mainHeapUsedMB'), 2),
      rendererJsHeapDeltaMB: round(
        numeric(last, 'rendererJsHeapUsedMB') - numeric(first, 'rendererJsHeapUsedMB'),
        2,
      ),
      rendererRssDeltaMB: round(numeric(last, 'rendererRssMB') - numeric(first, 'rendererRssMB'), 2),
      domNodesDelta: numeric(last, 'domNodes') - numeric(first, 'domNodes'),
      duringTrend: {
        mainRssDeltaMB: round(numeric(lastDuring, 'mainRssMB') - numeric(firstDuring, 'mainRssMB'), 2),
        rendererJsHeapDeltaMB: round(
          numeric(lastDuring, 'rendererJsHeapUsedMB') - numeric(firstDuring, 'rendererJsHeapUsedMB'),
          2,
        ),
        rendererRssDeltaMB: round(numeric(lastDuring, 'rendererRssMB') - numeric(firstDuring, 'rendererRssMB'), 2),
      },
      final: {
        main: {
          rssMB: round(finalProc.mainRss / 1024 / 1024, 2),
          heapUsedMB: round(finalProc.mainHeapUsed / 1024 / 1024, 2),
          heapTotalMB: round(finalProc.mainHeapTotal / 1024 / 1024, 2),
          externalMB: round(finalProc.mainExternal / 1024 / 1024, 2),
          arrayBuffersMB: round(finalProc.mainArrayBuffers / 1024 / 1024, 2),
          activeResources: finalProc.mainActiveResources,
        },
        renderer: {
          rssMB: round(finalProc.rendererRss / 1024 / 1024, 2),
          jsHeapUsedMB: finalCdp.jsHeapUsed === null ? null : round(finalCdp.jsHeapUsed / 1024 / 1024, 2),
          jsHeapTotalMB: finalCdp.jsHeapTotal === null ? null : round(finalCdp.jsHeapTotal / 1024 / 1024, 2),
          nodes: finalCdp.nodes,
          documents: finalCdp.documents,
          listeners: finalCdp.jsEventListeners,
          domNodes: finalRender.domNodes,
          mountedMessages: finalRender.mountedMessageIds.length,
        },
        gpuRssMB: round(finalProc.gpuRss / 1024 / 1024, 2),
        utilityRssMB: round(finalProc.utilityRss / 1024 / 1024, 2),
        processCounts: finalProc.processCounts,
        agentResources: finalAgent,
        queueStats: finalQueue,
        diag: finalDiag,
      },
      note: 'RSS 不立即下降不等于内存泄漏；区分 JS Heap、Chromium 缓存、原生内存与 V8 保留内存。',
    }
  } finally {
    await closeApp(app)
    cleanupEnv(env)
  }
  console.log(
    `[memory] duration=${(results.summary as { durationSec: number }).durationSec}s iterations=${(results.summary as { iterations: number }).iterations}`,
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
    if (suite === 'session' || suite === 'all') results.session = await runSession(options, provider)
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
