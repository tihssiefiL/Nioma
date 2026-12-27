/**
 * 第二十轮：真实 Electron + utilityProcess + Pi SDK 会话链路的性能与资源基准
 * （隔离实验 home、Mock Provider、无付费模型）。
 *
 * 记录：连续多轮耗时、大工具结果轮次、多会话并发、重启恢复（启动+历史+上下文读取）、
 * runtime/main 进程内存峰值、fd 峰值、运行时事件队列的 IPC 传输量估算（inputBytes /
 * deliveredBytes / peakBytes / spilled/dropped），以及 Pi transcript 跨 IPC 传输量
 * （设计上为 0：加密持久化在 utilityProcess 内部完成）。
 */
import { randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { piTranscriptPaths } from '../apps/desktop/src/main/storage/pi-session-encryption'

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface MockServer {
  url: string
  calls: number
  close(): void
}

async function startMock(): Promise<MockServer> {
  let calls = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(raw) as Record<string, unknown>
      } catch {
        body = {}
      }
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<{ role?: string; content?: unknown }>)
        : []
      const last = messages[messages.length - 1]
      const lastIsTool = last?.role === 'tool'
      const textOf = (content: unknown): string => {
        if (typeof content === 'string') return content
        if (Array.isArray(content)) {
          return content
            .map((part) => String((part as { text?: string })?.text ?? ''))
            .join('\n')
        }
        return ''
      }
      let userText = ''
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          userText = textOf(messages[i]!.content)
          break
        }
      }
      const call = ++calls
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-perf-${call}`,
            model: 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? { usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } }
              : {}),
          })}\n\n`,
        )
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (lastIsTool) {
        chunk({ role: 'assistant', reasoning_content: '性能基准思考' })
        chunk({ content: '大文件读取完成 R20_PERF_LARGE_ANSWER' })
        chunk({}, 'stop')
        res.end('data: [DONE]\n\n')
        return
      }
      if (userText.includes('R20_PERF_LARGE_READ')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_large_${call}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'large.txt' }) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        res.end('data: [DONE]\n\n')
        return
      }
      chunk({ role: 'assistant', reasoning_content: '性能基准思考内容' })
      chunk({ content: `R20_PERF_ANSWER 收到 ${userText.slice(0, 50)}` })
      chunk({}, 'stop')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    get calls() {
      return calls
    },
    close() {
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      server.close()
    },
  }
}

function lsofFdCount(pid: number): number {
  try {
    const output = execFileSync('/usr/sbin/lsof', ['-p', String(pid), '-Fn'], {
      encoding: 'utf8',
    })
    return output.split('\n').filter((line) => line.startsWith('f')).length
  } catch {
    return -1
  }
}

const harness: Harness = prepareHarness({
  prefix: 'r20-perf-runtime',
  noCredentials: true,
  ready: { selector: '.composer-send' },
  projectFiles: {
    'large.txt':
      'R20_LARGE_START\n' +
      Array.from({ length: 40 }, (_, i) => `LINE_${i}_` + 'Q'.repeat(2000)).join('\n') +
      '\nR20_LARGE_END\n',
  },
})
const mock = await startMock()
const report: Record<string, unknown> = { ok: false }
let experimentRoot = ''
const testKey = randomBytes(32).toString('hex')
const launches: Array<() => Promise<{ app: any; page: any }>> = []

async function main(): Promise<void> {
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = testKey
  mkdirSync(join(harness.home, 'pi'), { recursive: true })
  writeFileSync(
    join(harness.home, 'pi', 'settings.json'),
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
      retry: { enabled: false },
    }),
  )
  const seeded = resolveEncryptedStorageExperiment({
    env: {
      NIOMA_HOME: harness.home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: testKey,
    },
    configDir: harness.home,
  })
  if (!seeded.enabled || !seeded.projectStoreFactory) throw new Error('实验加密初始化失败')
  experimentRoot = seeded.rootDir!
  const seededStore = seeded.projectStoreFactory(harness.home)
  const project = seededStore.createProject({ name: 'PERF_PROJECT', root: harness.project })
  const sessionId = 'perf-main'
  seededStore.createSession({
    projectId: project.id,
    id: sessionId,
    title: 'PERF_MAIN',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  const concurrentA = 'perf-conc-a'
  const concurrentB = 'perf-conc-b'
  for (const id of [concurrentA, concurrentB]) {
    seededStore.createSession({
      projectId: project.id,
      id,
      title: `PERF_${id}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
  }
  // 清除 harness 预置的明文项目索引；加密模式只读加密元数据
  const { rmSync } = await import('node:fs')
  rmSync(join(harness.home, 'projects.json'), { force: true })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: project.id, sessionId } }),
  )
  seeded.storage?.close()
  applyMockChannel(harness.home, mock.url)

  const launchStart = performance.now()
  const launched = await harness.launch()
  const coldLaunchMs = performance.now() - launchStart
  const app = launched.app
  const page = launched.page
  const runInPage = async <T,>(fn: any, arg: any = null): Promise<T> =>
    (await page.evaluate(`(${fn.toString()})(window, ${JSON.stringify(arg)})`)) as T

  // 渠道绑定到种子会话（真实 app 创建会话会自动带渠道，这里手动设置）
  for (const id of [sessionId, concurrentA, concurrentB]) {
    await runInPage(async (win: any, targetId: string) => {
      const channels = await win.nioma.channels.list()
      const first = channels[0]
      if (first) {
        await win.nioma.session
          .setChannel(targetId, first.id, first.models?.[0] ?? 'placeholder-model')
          .catch(() => undefined)
      }
      await win.nioma.agent.setAutoMode(targetId, true).catch(() => false)
    }, id)
  }

  const runtimeStateBefore = await runInPage<{ status: string; pid: number }>(async (win: any) => {
    return await win.nioma.runtimeState()
  })
  const runtimePid = runtimeStateBefore.pid
  const mainPid = await app.evaluate(() => process.pid)
  const runtimeBaseline = await runInPage<any>(async (win: any) => await win.nioma.agent.resources())
  const mainBaselineMem = await app.evaluate(() => process.memoryUsage())
  const baseQueue = await runInPage<any>(async (win: any) => await win.nioma.agent.queueStats())
  const runtimeFdBase = lsofFdCount(runtimePid)
  const mainFdBase = lsofFdCount(mainPid)

  const turnDurations: number[] = []
  const runtimeRss: number[] = []
  const runtimeHeap: number[] = []
  const mainRss: number[] = []
  let runtimeFdPeak = runtimeFdBase
  let mainFdPeak = mainFdBase
  let largeTurnDuration = 0
  const turns = 12
  for (let i = 0; i < turns; i += 1) {
    const input =
      i === 6
        ? 'R20_PERF_LARGE_READ 读取大文件进行性能基准'
        : `R20_PERF_TURN_${i} 连续追加性能基准消息内容 ` + 'x'.repeat(i === 5 ? 2000 : 120)
    const start = performance.now()
    await runInPage(
      async (win: any, args: { id: string; input: string }) => {
        const before = ((await win.nioma.session.history(args.id)) as unknown[]).length
        await win.nioma.agent.send(args.input, args.id)
        const deadline = Date.now() + 60_000
        while (Date.now() < deadline) {
          const history = (await win.nioma.session.history(args.id)) as Array<Record<string, any>>
          if (history.length > before) {
            const last = history[history.length - 1]
            if (last && String(last.input ?? '') === args.input) return last
          }
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        throw new Error('等待轮次完成超时')
      },
      { id: sessionId, input },
    )
    const duration = performance.now() - start
    turnDurations.push(duration)
    if (i === 6) largeTurnDuration = duration
    const resources = await runInPage<any>(async (win: any) => await win.nioma.agent.resources())
    const runtimeMem = resources?.memory
    if (runtimeMem) {
      runtimeRss.push(runtimeMem.rss)
      runtimeHeap.push(runtimeMem.heapUsed)
    }
    const mainMem = await app.evaluate(() => process.memoryUsage())
    mainRss.push(mainMem.rss)
    const rtFd = lsofFdCount(runtimePid)
    if (rtFd > runtimeFdPeak) runtimeFdPeak = rtFd
    const mnFd = lsofFdCount(mainPid)
    if (mnFd > mainFdPeak) mainFdPeak = mnFd
  }
  const midQueue = await runInPage<any>(async (win: any) => await win.nioma.agent.queueStats())

  // 多会话并发（两个会话同时发送）
  const concurrentStart = performance.now()
  await runInPage(
    async (win: any, args: { a: string; b: string }) => {
      await Promise.all([
        win.nioma.agent.send('R20_PERF_CONCURRENT_A 并发会话', args.a),
        win.nioma.agent.send('R20_PERF_CONCURRENT_B 并发会话', args.b),
      ])
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const ha = (await win.nioma.session.history(args.a)) as Array<Record<string, any>>
        const hb = (await win.nioma.session.history(args.b)) as Array<Record<string, any>>
        const doneA = ha.some((turn) => String(turn.input ?? '').includes('R20_PERF_CONCURRENT_A') && turn.status === 'done')
        const doneB = hb.some((turn) => String(turn.input ?? '').includes('R20_PERF_CONCURRENT_B') && turn.status === 'done')
        if (doneA && doneB) return
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error('并发轮次超时')
    },
    { a: concurrentA, b: concurrentB },
  )
  const concurrentMs = performance.now() - concurrentStart
  const concurrentResources = await runInPage<any>(async (win: any) => await win.nioma.agent.resources())

  // IPC 体积：历史/上下文读取的 JSON 响应大小
  const historySizeStart = performance.now()
  const historyJson = await page.evaluate(async (id: string) => {
    const history = await (window as any).nioma.session.history(id)
    return JSON.stringify(history)
  }, sessionId)
  const historyLoadMs = performance.now() - historySizeStart
  const contextStart = performance.now()
  const contextResponse = await page.evaluate(async (id: string) => {
    const value = await (window as any).nioma.agent.context(id)
    return JSON.stringify(value)
  }, sessionId)
  const contextReadMs = performance.now() - contextStart
  const endQueue = await runInPage<any>(async (win: any) => await win.nioma.agent.queueStats())
  const runtimeEnd = await runInPage<any>(async (win: any) => await win.nioma.agent.resources())

  const transcriptFile = piTranscriptPaths.file(experimentRoot, sessionId)
  const transcriptBytes = existsSync(transcriptFile) ? statSync(transcriptFile).size : 0
  const transcriptIdx = existsSync(`${transcriptFile}.idx`)
    ? statSync(`${transcriptFile}.idx`).size
    : 0
  const transcriptMeta = existsSync(piTranscriptPaths.marker(experimentRoot, sessionId))
    ? statSync(piTranscriptPaths.marker(experimentRoot, sessionId)).size
    : 0

  // 重启恢复耗时
  await app.close()
  const restartStart = performance.now()
  const relaunched = await harness.launch()
  const restartLaunchMs = performance.now() - restartStart
  const page2 = relaunched.page
  const historyReloadStart = performance.now()
  const historyAfterRestart = await page2.evaluate(async (id: string) => {
    const history = await (window as any).nioma.session.history(id)
    return { count: history.length, bytes: JSON.stringify(history).length }
  }, sessionId)
  const historyReloadMs = performance.now() - historyReloadStart
  const contextReloadStart = performance.now()
  const contextAfterRestart = await page2.evaluate(async (id: string) => {
    const value = (await (window as any).nioma.agent.context(id)) as { context?: Record<string, unknown> }
    return { bytes: JSON.stringify(value).length, context: value.context ?? null }
  }, sessionId)
  const contextReloadMs = performance.now() - contextReloadStart
  await relaunched.app.close()

  const avg = (values: number[]): number =>
    values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0
  const p95 = (values: number[]): number => {
    if (!values.length) return 0
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.min(sorted.length - 1, Math.floor(0.95 * sorted.length))]!
  }
  report.workload = {
    turns,
    largeToolReadAtTurn: 7,
    runtimePid,
    mainPid,
    mockCalls: mock.calls,
  }
  report.turns = {
    durationsMs: turnDurations.map((v) => Number(v.toFixed(1))),
    avgMs: Number(avg(turnDurations).toFixed(1)),
    p95Ms: Number(p95(turnDurations).toFixed(1)),
    maxMs: Number(Math.max(...turnDurations).toFixed(1)),
    largeToolReadTurnMs: Number(largeTurnDuration.toFixed(1)),
  }
  report.concurrentSessions = {
    sessions: [concurrentA, concurrentB],
    totalMs: Number(concurrentMs.toFixed(1)),
    bothDone: true,
  }
  report.memory = {
    runtimeBaseline: runtimeBaseline?.memory ?? null,
    runtimePeakRssMB: Number(Math.max(...runtimeRss, 0) / 1024 / 1024).toFixed(1),
    runtimePeakHeapUsedMB: Number(Math.max(...runtimeHeap, 0) / 1024 / 1024).toFixed(1),
    runtimeEnd: runtimeEnd?.memory ?? null,
    concurrentSnapshot: concurrentResources?.memory ?? null,
    mainRssBaselineMB: Number(mainBaselineMem.rss / 1024 / 1024).toFixed(1),
    mainRssPeakMB: Number(Math.max(...mainRss, 0) / 1024 / 1024).toFixed(1),
  }
  report.fileDescriptors = {
    runtimeBaseline: runtimeFdBase,
    runtimePeak: runtimeFdPeak,
    runtimeDelta: runtimeFdPeak - runtimeFdBase,
    mainBaseline: mainFdBase,
    mainPeak: mainFdPeak,
    mainDelta: mainFdPeak - mainFdBase,
  }
  report.ipc = {
    method:
      'runtime 事件队列（runtime→main→renderer）按 serialized event 大小累计：inputBytes/deliveredBytes；' +
      '含 runtime event queue 的 merged/replaced/spilled/dropped 统计。',
    queueBaseline: baseQueue,
    queueBeforeRestart: midQueue,
    queueEnd: endQueue,
    queueDelta: {
      inputEvents: endQueue.inputEvents - baseQueue.inputEvents,
      inputBytes: endQueue.inputBytes - baseQueue.inputBytes,
      outputEvents: endQueue.outputEvents - baseQueue.outputEvents,
      deliveredBytes: endQueue.deliveredBytes - baseQueue.deliveredBytes,
      peakBytes: endQueue.peakBytes,
      peakEntries: endQueue.peakEntries,
      mergedEvents: endQueue.mergedEvents - baseQueue.mergedEvents,
      replacedSnapshots: endQueue.replacedSnapshots - baseQueue.replacedSnapshots,
      spilledEvents: endQueue.spilledEvents - baseQueue.spilledEvents,
      droppedEvents: endQueue.droppedEvents - baseQueue.droppedEvents,
    },
    historyResponseBytes: historyJson.length,
    historyLoadMs: Number(historyLoadMs.toFixed(1)),
    contextResponseBytes: contextResponse.length,
    contextReadMs: Number(contextReadMs.toFixed(1)),
    piTranscriptPersistenceIpcBytes: 0,
    piTranscriptPersistenceIpcNote:
      'Pi transcript 的读取/加密追加/恢复全部发生在 utilityProcess 内（文件系统 + 加密存储），不通过 IPC 传输；主进程只接收运行时事件与最终轮次记录。',
    transcriptDiskBytes: transcriptBytes,
    transcriptIdxBytes: transcriptIdx,
    transcriptMetaBytes: transcriptMeta,
  }
  report.restart = {
    coldLaunchMs: Number(coldLaunchMs.toFixed(1)),
    restartLaunchMs: Number(restartLaunchMs.toFixed(1)),
    historyReloadMs: Number(historyReloadMs.toFixed(1)),
    historyAfterRestart,
    contextReloadMs: Number(contextReloadMs.toFixed(1)),
    contextAfterRestart,
  }
  report.environment = {
    node: process.versions.node,
    bun: (process.versions as { bun?: string }).bun ?? null,
    platform: process.platform,
    arch: process.arch,
    generatedAt: new Date().toISOString(),
  }
  report.ok = true
}

try {
  await main()
} catch (error) {
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
  report.ok = false
} finally {
  try {
    await harness.cleanup()
  } catch {
    /* ignore */
  }
  mock.close()
}
const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0
    ? process.argv[outIndex + 1]
    : '../Nioma-doc/research/data-security/round20/raw/pi-runtime-benchmark.json'
if (outPath) writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
process.exit(report.ok ? 0 : 1)
