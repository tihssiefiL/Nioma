/**
 * M8 桌面端性能基线共用工具（第十三轮）。
 *
 * 只在隔离临时 home / 项目目录上运行；不读取、不复制、不修改真实会话数据。
 * 提供：
 * - 确定性合成会话日志（固定规模与内容模板）
 * - 本地 OpenAI-compatible Mock Provider（确定性 SSE 回放，不调用付费模型）
 * - 隔离启动与 Renderer 指标采集辅助
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright'
import { prepareHarness, type Harness } from './e2e-harness'

export const SESSION_HEADER = (() => {
  const line = JSON.stringify({ type: 'session/header', formatVersion: 1, createdAt: 1 })
  return `${line}\n`
})()

export interface SyntheticTurnOptions {
  index: number
  /** 混合大型内容（表格/代码/工具卡片/折叠输出/执行记录等）。 */
  mixed?: boolean
  /** 追加一个指定行数的代码块。 */
  codeLines?: number
  /** 表格行数（默认 4 行；大表格可传更多）。 */
  tableRows?: number
  /** 工具输出大小（字节，重复可预测字符）。 */
  toolOutputBytes?: number
  /** 工具步骤数。 */
  stepCount?: number
  /** 直接指定助手回复 Markdown（大型内容压力场景用）。 */
  markdownText?: string
  /** 是否写入变更记录。 */
  changes?: boolean
  /** 是否写入委派汇总。 */
  delegation?: boolean
}

function codeBlock(lines: number, language = 'typescript'): string {
  const body = Array.from({ length: lines }, (_, line) => {
    if (line % 7 === 0) return `// 段落 ${line}: 处理输入并校验授权边界`
    if (line % 5 === 0) return `export function handler${line}(input: string): string { return input.trim() }`
    return `const value_${line} = ${line} + " 合成代码内容用于渲染与高亮基线"`
  }).join('\n')
  return `\`\`\`${language}\n${body}\n\`\`\``
}

function markdownTable(rows: number): string {
  const header = '| 模块 | 状态 | 说明 | 耗时 |'
  const sep = '| --- | --- | --- | --- |'
  const body = Array.from(
    { length: rows },
    (_, row) => `| module-${row} | ${row % 3 === 0 ? '通过' : '观察'} | 第 ${row} 行说明与风险摘要 | ${row * 3}ms |`,
  ).join('\n')
  return [header, sep, body].join('\n')
}

function largeText(bytes: number, seed: string): string {
  if (bytes <= 0) return ''
  const unit = `${seed}-0123456789abcdef-日志输出行\n`
  const repeat = Math.ceil(bytes / Buffer.byteLength(unit)) + 1
  return unit.repeat(repeat).slice(0, bytes)
}

export function buildAssistantText(turn: SyntheticTurnOptions): string {
  const { index } = turn
  if (turn.codeLines && turn.codeLines > 0) {
    return [
      `## 代码审查 ${index}`,
      '',
      `这是第 ${index} 轮的回答，包含一个大型代码块用于测量 Markdown 与代码渲染开销。`,
      '',
      codeBlock(turn.codeLines, index % 2 === 0 ? 'typescript' : 'python'),
      '',
      '结论：高亮与布局应按需计算，避免历史消息在流式增量期间重复处理。',
    ].join('\n')
  }
  if (turn.tableRows && turn.tableRows > 4) {
    return [
      `## 大表格 ${index}`,
      '',
      markdownTable(turn.tableRows),
      '',
      '以上为合成大表格基线数据。',
    ].join('\n')
  }
  const sections: string[] = []
  sections.push(`这是第 ${index} 轮助手回复，包含普通说明、列表与行内代码 \`value_${index}\`。`)
  sections.push('')
  sections.push(`- 要点一：处理模块 ${index} 的边界条件`)
  sections.push(`- 要点二：验证 \`src/module-${index % 17}.ts\` 的行为`)
  if (turn.mixed || index % 5 === 0) {
    sections.push('', markdownTable(turn.tableRows ?? 4))
  }
  if (turn.mixed || index % 7 === 0) {
    sections.push('', codeBlock(turn.mixed ? 24 : 10, index % 2 === 0 ? 'typescript' : 'json'))
  }
  if (turn.mixed) {
    sections.push('', '### 长列表', '')
    for (let i = 0; i < 12; i += 1) sections.push(`${i + 1}. 清单项 ${index}-${i}：合成内容用于长列表布局`)
  }
  return sections.join('\n')
}

export function writeSyntheticSessionLog(
  home: string,
  sessionId: string,
  turns: number,
  build: (index: number) => SyntheticTurnOptions = (index) => ({ index }),
): { bytes: number; messages: number; turns: number } {
  const dir = join(home, 'sessions', sessionId)
  mkdirSync(dir, { recursive: true })
  const lines: string[] = [SESSION_HEADER.trimEnd()]
  const base = 1_700_000_000_000
  for (let turn = 0; turn < turns; turn += 1) {
    const spec = build(turn)
    const index = spec.index
    const turnId = `${sessionId}-t${turn}`
    const startedAt = base + turn * 5000
    const finishedAt = startedAt + 1200
    lines.push(
      JSON.stringify({
        type: 'turn/start',
        turnId,
        input: spec.mixed
          ? `请详细分析第 ${index} 个合成需求，包含工具输出与变更记录。`
          : `分析模块 ${index} 并给出验证结论。`,
        modelId: 'placeholder-model',
        at: startedAt,
      }),
    )
    const stepCount = spec.stepCount ?? (spec.mixed ? 4 : index % 4 === 0 ? 2 : 0)
    const steps = Array.from({ length: stepCount }, (_, step) => ({
      id: `step-${turn}-${step}`,
      name: ['read', 'grep', 'bash', 'write'][step % 4],
      input: { path: `src/module-${index % 17}.ts`, pattern: `value_${index}` },
      status: step === stepCount - 1 && index % 9 === 0 ? 'error' : 'ok',
      output:
        spec.toolOutputBytes && step === 0
          ? largeText(spec.toolOutputBytes, `turn-${turn}`)
          : `step ${step} output for turn ${turn}: synthetic result line\n`.repeat(spec.mixed ? 12 : 2),
      durationMs: 3 + (step % 5) * 4,
    }))
    const changes =
      spec.changes || (spec.mixed && index % 3 === 0)
        ? [
            {
              path: `src/module-${index % 17}.ts`,
              added: 12,
              removed: 3,
              diff: `@@ -1,2 +1,4 @@\n-old line\n+new line ${index}`,
              afterHash: `hash-${index}`,
            },
          ]
        : []
    const usage = {
      input: 500 + index * 13,
      output: 120 + index * 3,
      cacheRead: 100,
      cacheWrite: 20,
      total: 740 + index * 16,
      billing: { source: 'reported', currency: 'CNY', amount: 0.0012 },
      context: { tokens: 2000 + index * 20, contextWindow: 128_000, percent: ((2000 + index * 20) / 128_000) * 100 },
    }
    lines.push(
      JSON.stringify({
        type: 'turn/end',
        turnId,
        text: spec.markdownText ?? buildAssistantText(spec),
        status: 'done',
        changes,
        steps,
        usage,
        startedAt,
        durationMs: 1200,
        ...(index % 4 === 0 && !spec.mixed ? { thinkingChars: 320 } : {}),
        ...(spec.delegation
          ? {
              delegation: {
                batchId: `batch-${turn}`,
                parentSessionId: sessionId,
                parentRunId: turnId,
                children: [
                  {
                    childSessionId: `child-${turn}`,
                    title: `子任务 ${turn}`,
                    role: 'explore',
                    status: 'done',
                    usage: { available: true, totalTokens: 320, cost: 0.0004, currency: 'CNY' },
                  },
                ],
                counts: {
                  total: 1, done: 1, failed: 0, cancelled: 0, timeout: 0,
                  verified: 1, unverified: 0, conflictOrPartial: 0, blocked: 0, queued: 0,
                },
                parallelWallClockMs: 420,
                parentUsage: { available: true, totalTokens: 740, cost: 0.0012, currency: 'CNY' },
                childUsage: { available: true, totalTokens: 320, cost: 0.0004, currency: 'CNY' },
                totalUsage: { available: true, totalTokens: 1060, cost: 0.0016, currency: 'CNY' },
                complete: true,
                decision: 'delegate',
                generatedAt: finishedAt,
              },
            }
          : {}),
        at: finishedAt,
      }),
    )
  }
  const text = `${lines.join('\n')}\n`
  writeFileSync(join(dir, 'events.jsonl'), text, 'utf8')
  return { bytes: Buffer.byteLength(text), messages: turns * 2, turns }
}

export interface BenchSessionSpec {
  id: string
  title: string
  updatedOffset: number
  turns?: number
  build?: (index: number) => SyntheticTurnOptions
}

export interface BenchEnvironment {
  harness: Harness
  home: string
  project: string
  projectId: string
  channelId: string
}

export function createBenchEnvironment(options: {
  prefix: string
  projectName?: string
  sessions: BenchSessionSpec[]
  activeSessionId?: string
  projectFiles?: Record<string, string>
  mode?: 'agent' | 'chat'
  /** 不关闭用户配置更新检查等（默认隔离确定性）。 */
  uiPrefs?: Record<string, unknown>
  projectInRepo?: boolean
}): BenchEnvironment {
  const harness = prepareHarness({
    prefix: options.prefix,
    noCredentials: true,
    ready: { selector: '.composer-send' },
    ...(options.projectFiles ? { projectFiles: options.projectFiles } : {}),
    ...(options.projectInRepo ? { projectInRepo: true, repoRoot: resolve('.') } : {}),
  })
  const projectId = `${options.prefix}-project`
  const project = harness.projects[projectId] ?? harness.project
  const channels = JSON.parse(readFileSync(join(harness.home, 'channels.json'), 'utf8')) as Array<{ id: string }>
  const channelId = channels[0]?.id ?? ''
  const now = Date.now()
  const sessions = options.sessions.map((spec) => ({
    id: spec.id,
    projectId: spec.id.startsWith('chat-') ? '' : projectId,
    mode: options.mode === 'chat' ? 'chat' : spec.id.startsWith('chat-') ? 'chat' : 'agent',
    ...(spec.id.startsWith('chat-') ? { scope: 'general', tools: 'auto' } : { scope: 'project' }),
    title: spec.title,
    channelId,
    modelId: 'placeholder-model',
    status: 'idle',
    createdAt: now - spec.updatedOffset - 60_000,
    updatedAt: now - spec.updatedOffset,
  }))
  for (const spec of options.sessions) {
    if (!spec.id.startsWith('chat-')) {
      writeSyntheticSessionLog(harness.home, spec.id, spec.turns ?? 0, spec.build)
    }
  }
  writeFileSync(
    join(harness.home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: projectId,
          name: options.projectName ?? 'Benchmark Project',
          root: project,
          createdAt: now - 1_000_000,
          updatedAt: now,
        },
      ],
      sessions,
    }),
  )
  const active = options.activeSessionId ?? options.sessions[0]?.id ?? sessions[0]?.id ?? 'default'
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({
      theme: 'dark',
      selection: { mode: options.mode ?? 'agent', projectId, sessionId: active },
      ...(options.uiPrefs ?? {}),
    }),
  )
  return { harness, home: harness.home, project, projectId, channelId }
}

export interface LaunchTiming {
  app: ElectronApplication
  page: Page
  timings: {
    launchMs: number
    windowMs: number
    domContentLoadedMs: number
    shellMountedMs: number
    bootRemovedMs: number
    interactiveMs: number
    historyMs: number
  }
}

/** 启动隔离 Electron 并记录关键时间点（生产构建 out/main/index.js）。 */
export async function launchBenchApp(
  env: BenchEnvironment,
  options: { expectMessages?: number; expectMarker?: string; interactiveCheck?: boolean; entry?: string } = {},
): Promise<LaunchTiming> {
  const entry = options.entry ?? resolve('apps/desktop/out/main/index.js')
  const args = [entry, '-ApplePersistenceIgnoreState', 'YES']
  if (env.harness.env.NIOMA_E2E_NO_SANDBOX === '1') {
    // 隔离测试环境需要 --no-sandbox；GPU 模式可用 NIOMA_E2E_DISABLE_GPU=0 单独切换，
    // 正常 GPU 与禁用 GPU 的测量结果分开归档，不混合比较。
    args.unshift('--no-sandbox')
    if (env.harness.env.NIOMA_E2E_DISABLE_GPU !== '0') args.unshift('--disable-gpu')
  }
  const t0 = performance.now()
  const app = await electron.launch({ args, env: env.harness.env })
  const launchMs = performance.now() - t0
  const page = await app.firstWindow({ timeout: 30_000 })
  const windowMs = performance.now() - t0
  await page.waitForLoadState('domcontentloaded')
  const domContentLoadedMs = performance.now() - t0
  await page.locator('.composer-send').first().waitFor({ timeout: 30_000 })
  const shellMountedMs = performance.now() - t0
  await page.waitForFunction(() => !document.getElementById('boot-screen'), undefined, { timeout: 30_000 })
  const bootRemovedMs = performance.now() - t0
  let interactiveMs = bootRemovedMs
  if (options.interactiveCheck !== false) {
    await page.waitForFunction(
      () => {
        const ta = document.querySelector<HTMLTextAreaElement>('.composer textarea')
        return Boolean(ta && !ta.disabled && !ta.readOnly)
      },
      undefined,
      { timeout: 30_000 },
    )
    await page.locator('.composer textarea').click({ timeout: 10_000 })
    await page.keyboard.type('x')
    const ok = await page.evaluate(
      () => (document.querySelector<HTMLTextAreaElement>('.composer textarea')?.value ?? '').length >= 1,
    )
    if (!ok) throw new Error('启动后可交互验证失败：输入框未接收字符')
    await page.locator('.composer textarea').fill('')
    interactiveMs = performance.now() - t0
  }
  let historyMs = interactiveMs
  if (options.expectMarker) {
    await page.waitForFunction(
      (marker) => {
        const nodes = [...document.querySelectorAll('.message.assistant .message-text')]
        return nodes.length > 0 && (nodes[nodes.length - 1]?.textContent ?? '').includes(marker)
      },
      options.expectMarker,
      { timeout: 60_000 },
    )
    historyMs = performance.now() - t0
  } else if (options.expectMessages && options.expectMessages > 0) {
    await page.waitForFunction(
      (count) => document.querySelectorAll('.message').length >= count,
      options.expectMessages,
      { timeout: 60_000 },
    )
    historyMs = performance.now() - t0
  }
  return {
    app,
    page,
    timings: { launchMs, windowMs, domContentLoadedMs, shellMountedMs, bootRemovedMs, interactiveMs, historyMs },
  }
}

export interface OpenAiPrefillSpec {
  content?: string
  toolName?: string
  toolArgs?: Record<string, unknown>
  usage?: { prompt: number; completion: number; reasoning?: number }
}

export interface MockStreamContext {
  body: unknown
  res: ServerResponse
  req: IncomingMessage
  writeChunk: (delta: Record<string, unknown>, finishReason?: string | null, usage?: unknown) => void
  end: (finishReason?: string) => void
  sleep: (ms: number) => Promise<void>
  requestIndex: number
}

export interface MockProvider {
  url: string
  port: number
  requests: Array<{ at: number; body: unknown }>
  setHandler: (handler: (ctx: MockStreamContext) => Promise<void> | void) => void
  close: () => Promise<void>
}

/** 本地 OpenAI-compatible SSE Mock Provider；所有流式场景都不访问外网。 */
export async function createMockProvider(): Promise<MockProvider> {
  let handler: (ctx: MockStreamContext) => Promise<void> | void = ({ res, writeChunk, end }) => {
    writeChunk({ role: 'assistant', content: 'mock ok' })
    end()
  }
  let requestIndex = 0
  const requests: Array<{ at: number; body: unknown }> = []
  const server: Server = createServer(async (req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    for await (const part of req) raw += part
    let body: unknown = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = raw
    }
    requestIndex += 1
    requests.push({ at: performance.now(), body })
    if (req.method !== 'POST') {
      res.writeHead(404)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
    const id = `chatcmpl-${requestIndex}`
    const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null, usage?: unknown): void => {
      if (res.writableEnded) return
      const payload = {
        id,
        object: 'chat.completion.chunk',
        created: 1,
        model: 'placeholder-model',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...(usage ? { usage } : {}),
      }
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }
    const end = (finishReason = 'stop'): void => {
      if (res.writableEnded) return
      writeChunk({}, finishReason)
      res.write('data: [DONE]\n\n')
      res.end()
    }
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolveSleep) => {
        if (ms <= 0) resolveSleep()
        else setTimeout(resolveSleep, ms)
      })
    const ctx: MockStreamContext = {
      body,
      res,
      req,
      writeChunk,
      end,
      sleep,
      requestIndex,
    }
    try {
      await handler(ctx)
    } catch {
      try {
        end()
      } catch {
        /* connection closed */
      }
    }
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock Provider 监听失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    setHandler: (next) => {
      handler = next
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.()
        server.close(() => resolveClose())
      }),
  }
}

export async function readRenderMetrics(page: Page): Promise<{
  domNodes: number
  messages: number
  mountedMessageIds: string[]
  heapUsed: number | null
  heapTotal: number | null
  scrollTop: number
  scrollHeight: number
  historyWindow?: { start: number; end: number; total: number } | null
}> {
  return page.evaluate(() => {
    const perf = performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number }
    }
    const messages = document.querySelector<HTMLElement>('.messages')
    const mounted = [...document.querySelectorAll<HTMLElement>('.message[data-message-id]')].map(
      (node) => node.getAttribute('data-message-id') ?? '',
    )
    const windowState = (window as unknown as {
      __benchHistoryWindow?: { start: number; end: number; total: number } | null
    }).__benchHistoryWindow
    return {
      domNodes: document.querySelectorAll('*').length,
      messages: document.querySelectorAll('.message').length,
      mountedMessageIds: mounted,
      heapUsed: perf.memory ? perf.memory.usedJSHeapSize : null,
      heapTotal: perf.memory ? perf.memory.totalJSHeapSize : null,
      scrollTop: messages?.scrollTop ?? 0,
      scrollHeight: messages?.scrollHeight ?? 0,
      historyWindow: windowState ?? null,
    }
  })
}

/** 读取当前渲染的消息及其会话归属、文本（用于断言校验）。 */
export async function readRenderedMessages(
  page: Page,
): Promise<Array<{ id: string; role: string; text: string; sessionId?: string }>> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.message[data-message-id]')].map((node) => ({
      id: node.getAttribute('data-message-id') ?? '',
      role: node.getAttribute('data-message-role') ?? '',
      ...(node.getAttribute('data-session-id')
        ? { sessionId: node.getAttribute('data-session-id') ?? undefined }
        : {}),
      text: node.querySelector('.message-text')?.textContent ?? '',
    })),
  )
}

/**
 * Chromium CDP 的真实 Renderer 堆与 DOM 指标。
 *
 * performance.memory 的数值在本项目里长期不变，不能据此判断内存趋势；CDP
 * Performance.getMetrics / Runtime.getHeapUsage 给出 Chromium 自己统计的
 * JSHeapUsedSize/TotalSize、DOM 节点数、文档数、监听器与布局计数。
 */
export async function readRendererCdpMetrics(page: Page): Promise<{
  jsHeapUsed: number | null
  jsHeapTotal: number | null
  nodes: number | null
  documents: number | null
  jsEventListeners: number | null
  layoutCount: number | null
  recalcStyleCount: number | null
  taskDurationSec: number | null
  runtimeHeapUsed: number | null
  runtimeHeapTotal: number | null
}> {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Performance.enable')
    const perf = await cdp.send('Performance.getMetrics')
    const byName = new Map(perf.metrics.map((metric) => [metric.name, metric.value]))
    let heap: { usedSize: number; totalSize: number } | null = null
    try {
      heap = await cdp.send('Runtime.getHeapUsage')
    } catch {
      heap = null
    }
    return {
      jsHeapUsed: heap?.usedSize ?? byName.get('JSHeapUsedSize') ?? null,
      jsHeapTotal: heap?.totalSize ?? byName.get('JSHeapTotalSize') ?? null,
      nodes: byName.get('Nodes') ?? null,
      documents: byName.get('Documents') ?? null,
      jsEventListeners: byName.get('JSEventListeners') ?? null,
      layoutCount: byName.get('LayoutCount') ?? null,
      recalcStyleCount: byName.get('RecalcStyleCount') ?? null,
      taskDurationSec: byName.get('TaskDuration') ?? null,
      runtimeHeapUsed: heap?.usedSize ?? null,
      runtimeHeapTotal: heap?.totalSize ?? null,
    }
  } finally {
    await cdp.detach().catch(() => undefined)
  }
}

/** 读取 Agent utilityProcess 的资源与堆计数。 */
export async function readAgentResources(page: Page): Promise<unknown> {
  return page
    .evaluate(async () => {
      const agent = (window as unknown as { nioma?: { agent?: { resources?: () => Promise<unknown> } } }).nioma?.agent
      if (!agent?.resources) return null
      return await agent.resources()
    })
    .catch(() => null)
}

export interface ProcessMetrics {
  mainRss: number
  mainHeapUsed: number
  mainHeapTotal: number
  mainExternal: number
  mainArrayBuffers: number
  mainActiveResources: number
  rendererRss: number
  gpuRss: number
  utilityRss: number
  rendererCpuPercent: number | null
  processes: Array<{ type: string; pid: number; memoryKb: number; cpu: number; name?: string }>
  processCounts: Record<string, number>
}

export async function readProcessMetrics(app: ElectronApplication): Promise<ProcessMetrics> {
  const main = await app.evaluate(() => {
    const usage = process.memoryUsage()
    const resources = typeof process.getActiveResourcesInfo === 'function' ? process.getActiveResourcesInfo() : []
    return {
      rss: usage.rss,
      heapUsed: usage.heapUsed,
      heapTotal: usage.heapTotal,
      external: usage.external,
      arrayBuffers: usage.arrayBuffers,
      activeResources: resources.length,
    }
  })
  try {
    const metrics = await app.evaluate(({ app: electronApp }) => {
      const list = electronApp.getAppMetrics()
      return list.map((item) => ({
        type: item.type,
        memoryKb: item.memory.workingSetSize,
        cpu: item.cpu.percentCPUUsage,
        pid: item.pid,
        ...(item.serviceName ? { name: item.serviceName } : {}),
      }))
    })
    const renderer = metrics.find((item) => item.type === 'Tab' || item.type === 'Renderer')
    const gpu = metrics.filter((item) => item.type === 'GPU').reduce((sum, item) => sum + (item.memoryKb ?? 0), 0)
    const utility = metrics.filter((item) => item.type === 'Utility').reduce((sum, item) => sum + (item.memoryKb ?? 0), 0)
    const processCounts: Record<string, number> = {}
    for (const item of metrics) processCounts[item.type] = (processCounts[item.type] ?? 0) + 1
    return {
      mainRss: main.rss,
      mainHeapUsed: main.heapUsed,
      mainHeapTotal: main.heapTotal,
      mainExternal: main.external,
      mainArrayBuffers: main.arrayBuffers,
      mainActiveResources: main.activeResources,
      rendererRss: renderer?.memoryKb ? renderer.memoryKb * 1024 : 0,
      gpuRss: gpu * 1024,
      utilityRss: utility * 1024,
      rendererCpuPercent: renderer?.cpu ?? null,
      processes: metrics,
      processCounts,
    }
  } catch {
    return {
      mainRss: main.rss,
      mainHeapUsed: main.heapUsed,
      mainHeapTotal: main.heapTotal,
      mainExternal: main.external,
      mainArrayBuffers: main.arrayBuffers,
      mainActiveResources: main.activeResources,
      rendererRss: 0,
      gpuRss: 0,
      utilityRss: 0,
      rendererCpuPercent: null,
      processes: [],
      processCounts: {},
    }
  }
}

export function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return sorted[index] ?? 0
}

export interface SummaryStats {
  n: number
  median: number
  p95: number
  min: number
  max: number
  mean: number
}

export function summarize(values: number[]): SummaryStats {
  if (values.length === 0) return { n: 0, median: 0, p95: 0, min: 0, max: 0, mean: 0 }
  return {
    n: values.length,
    median: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    min: Math.min(...values),
    max: Math.max(...values),
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
  }
}

/** 读取机器/Git/构建环境信息，写入基线归档。 */
export function environmentInfo(): Record<string, unknown> {
  const cpus = (process.getBuiltinModule?.('node:os') as typeof import('node:os') | undefined) ?? null
  const info = {
    platform: process.platform,
    arch: process.arch,
    bun: (globalThis as { Bun?: { version?: string } }).Bun?.version ?? process.version,
    node: process.version,
    electron: (() => {
      try {
        return String(
          JSON.parse(readFileSync(resolve('node_modules/electron/package.json'), 'utf8')).version,
        )
      } catch {
        return 'unknown'
      }
    })(),
    cpus: cpus ? cpus.cpus().map((cpu) => cpu.model) : [],
    totalMemory: cpus ? cpus.totalmem() : null,
    build: 'production (electron-vite build)',
  }
  return info
}


/** 尽力包装 renderer 的 agent.poll，统计 IPC 轮询批次数与事件数（失败则返回 null）。 */
export async function instrumentPoll(page: Page): Promise<void> {
  await page.evaluate(() => {
    const target = window as unknown as {
      __benchPoll?: { polls: number; events: number; installed: boolean }
      nioma?: { agent?: { poll?: (...args: unknown[]) => Promise<unknown[]> } }
    }
    const state = { polls: 0, events: 0, installed: false }
    target.__benchPoll = state
    try {
      const agent = target.nioma?.agent
      if (!agent || typeof agent.poll !== 'function') return
      const original = agent.poll.bind(agent)
      agent.poll = async (...args: unknown[]) => {
        const events = await original(...args)
        state.polls += 1
        state.events += Array.isArray(events) ? events.length : 0
        return events
      }
      state.installed = true
    } catch {
      state.installed = false
    }
  })
}

export async function readPollStats(page: Page): Promise<{ installed: boolean; polls: number; events: number } | null> {
  return page.evaluate(() => {
    const state = (window as unknown as { __benchPoll?: { installed: boolean; polls: number; events: number } })
      .__benchPoll
    if (!state) return null
    return { installed: state.installed, polls: state.polls, events: state.events }
  })
}
