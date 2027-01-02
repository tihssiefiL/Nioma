/** bun run build && bun run scripts/startup-profile.ts [轮数] [输入框出现后等待秒数] [--paired] [--large-only] */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { join } from 'node:path'
import type { StartupPoint } from '../apps/desktop/src/main/services/startup-profile'
import { prepareHarness } from './lib/e2e-harness'

const args = process.argv.slice(2).filter(arg => !['--paired', '--large-only', '--matrix', '--index-probe', '--agent-probe', '--execution-probe', '--renderer-probe', '--image-probe'].includes(arg))
const rounds = Number(args[0] ?? 3)
const seconds = Number(args[1] ?? 5)
const paired = process.argv.includes('--paired')
const matrix = process.argv.includes('--matrix')
const indexProbe = process.argv.includes('--index-probe')
const agentProbe = process.argv.includes('--agent-probe')
const executionProbe = process.argv.includes('--execution-probe')
const rendererProbe = process.argv.includes('--renderer-probe')
const imageProbe = process.argv.includes('--image-probe')
const runsArg = process.argv.find((arg) => arg.startsWith('--with-runs='))
const withRuns = runsArg ? Math.max(0, Math.min(20000, Math.floor(Number(runsArg.split('=')[1] ?? 0)))) : 0
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100 || !Number.isFinite(seconds) || seconds < 1 || seconds > 60) {
  throw new Error('轮数范围 1–100，等待时间范围 1–60 秒')
}

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let i = 0; i < 8; i += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([length, typeBuf, data, crc])
}

/** 生成噪声 RGB PNG（约 8.6MB），验证 Electron nativeImage 缩放真实开销。 */
function buildNoisePng(width: number, height: number): Buffer {
  const stride = width * 3 + 1
  const raw = Buffer.allocUnsafe(stride * height)
  let state = 123456789
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width * 3; x += 1) {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0
      raw[row + 1 + x] = state >>> 24
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeRealisticReply(length = 8192): string {
  const paragraph = '这是一段用于渲染探针的示例回复内容，包含正常的段落文字与标点，用于近似真实对话消息。\n\n'
  const parts: string[] = ['# 说明\n\n']
  let used = parts[0]!.length
  while (used + paragraph.length + 120 < length) {
    parts.push(paragraph)
    used += paragraph.length
  }
  parts.push('```ts\nconst answer = 42\nconsole.log(answer)\n```\n')
  const rest = length - parts.join('').length
  if (rest > 0) parts.push('补充说明：' + 'x'.repeat(Math.max(0, rest - 6)) + '\n')
  return parts.join('').slice(0, length)
}

async function measure(count: number, round: number) {
  // 固定总字节实验：50 会话 × 128 轮 与 200 会话 × 32 轮（每轮 8KB 正文）字节数一致。
  const turns = matrix ? (count === 50 ? 128 : 32) : 32
  const harness = prepareHarness({ prefix: 'startup-profile', noCredentials: true, ready: { selector: '.composer textarea' } })
  try {
    const file = join(harness.home, 'projects.json')
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const now = Date.now()
    const lines = [{ type: 'session/header', formatVersion: 1, createdAt: now }].map(row => JSON.stringify(row))
    const replyText = rendererProbe ? makeRealisticReply(8192) : 'x'.repeat(8192)
    for (let i = 0; i < turns; i++) {
      const turnId = 't' + i
      lines.push(JSON.stringify({ type: 'turn/start', turnId, input: 'test', at: now + i * 2 }))
      lines.push(JSON.stringify({ type: 'turn/end', turnId, status: 'done', text: replyText, changes: [], steps: [], at: now + i * 2 + 1 }))
    }
    const log = lines.join('\n') + '\n'
    const sessionIds: string[] = []
    for (let i = 0; i < count; i++) {
      const id = 'history-' + i
      const dir = join(harness.home, 'sessions', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'events.jsonl'), log)
      data.sessions.push({ ...data.sessions[0], id, title: id })
      sessionIds.push(id)
    }
    writeFileSync(file, JSON.stringify(data))
    if (withRuns > 0) {
      // 合成历史执行记录（明文信封），用于验证 O2 惰性初始化 vs eager 扫描。
      const runsRoot = join(harness.home, 'execution-records', 'runs')
      const targets = sessionIds.length > 0 ? sessionIds : ['default']
      const nowMs = Date.now()
      for (let i = 0; i < withRuns; i += 1) {
        const sessionId = targets[i % targets.length]!
        const runId = `run-${i}`
        const dir = join(runsRoot, sessionId)
        mkdirSync(dir, { recursive: true })
        const events = Array.from({ length: 5 }, (_, index) => ({
          summary: {
            id: `evt-${i}-${index}`,
            kind: 'tool_call',
            label: '工具调用',
            startedAt: nowMs + index,
            durationMs: 10,
            status: 'ok',
            summary: `step ${index}`,
            hasDetail: index === 0,
          },
          ...(index === 0
            ? { detail: { kind: 'sections', sections: [{ label: '输出', text: 'y'.repeat(2048) }] } }
            : {}),
        }))
        const manifest = {
          schemaVersion: 1,
          sessionId,
          runId,
          startedAt: nowMs,
          finishedAt: nowMs + 100,
          status: 'done',
          updatedAt: nowMs + 100,
          summary: {
            totalDurationMs: 100,
            modelRequests: 1,
            toolCalls: 5,
            inputTokens: 10,
            outputTokens: 5,
            reasoningTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 15,
            cacheHitRate: 0,
            cost: null,
            status: 'done',
            startedAt: nowMs,
            finishedAt: nowMs + 100,
          },
          recordMeta: {
            version: 1,
            protectedAtRest: false,
            requestBodies: 'not_recorded',
            responseBodies: 'not_recorded',
            toolDetails: 'not_recorded',
            redactionEnabled: true,
          },
          events,
          requests: [],
        }
        writeFileSync(
          join(dir, `${runId}.json`),
          JSON.stringify({ v: 1, encrypted: false, data: manifest }),
        )
      }
    }
    harness.env.NIOMA_E2E_STARTUP_PROFILE = '1'
    for (const launch of paired ? ['fresh', 'restart'] : ['fresh']) {
      const { app, page } = await harness.launch()
      try {
        let probe: {
          elapsedMs: number
          startRss: number
          peakRss: number
          endRss: number
          samples: Array<{ t: number; rss: number }>
        } | undefined
        let agentProbeResult:
          | {
              beforePid?: number
              beforeRss?: number
              afterPid?: number
              afterRss?: number
              waitMs?: number
              beforeGroups?: string[]
              afterGroups?: string[]
              coldStartMs?: number
              restartedPid?: number
              restartedGroups?: string[]
            }
          | undefined
        if (agentProbe) {
          // O8 空闲退出探针：等待 runtime 启动后读取资源采样中的 agent 进程，空闲超时后再查一次。
          const findAgent = async (): Promise<{ pid?: number; rss?: number; groups?: string[] }> => {
            const history = await page.evaluate(
              'window.nioma.diagnostics.resources(0)',
            ) as import('@nioma/protocol').ResourceHistory
            const latest = history.points.at(-1)
            const agent = latest?.processes?.find((item) => item.group === 'agent')
            return {
              ...(agent ? { pid: agent.pid, rss: agent.memory } : {}),
              groups: (latest?.processes ?? []).map((item) => `${item.group}:${item.type}`),
            }
          }
          // 先通过诊断 IPC 触发 runtime.getState() 启动 Agent runtime（无凭据启动不会自动拉起）。
          await page.evaluate('window.nioma.diagnostics.get()').catch(() => undefined)
          await new Promise(resolve => setTimeout(resolve, 1800))
          const before = await findAgent()
          const idleWaitMs = Math.max(2500, Number(process.env.NIOMA_E2E_PROBE_IDLE_WAIT_MS ?? 2500))
          await new Promise(resolve => setTimeout(resolve, idleWaitMs))
          const after = await findAgent()
          // 空闲退出后再触发一次冷启动，记录耗时与恢复后的进程 PID。
          const restartStartedAt = Date.now()
          await page.evaluate('window.nioma.diagnostics.get()').catch(() => undefined)
          const coldStartMs = Date.now() - restartStartedAt
          await new Promise(resolve => setTimeout(resolve, 1800))
          const restarted = await findAgent()
          agentProbeResult = {
            ...(before.pid !== undefined ? { beforePid: before.pid } : {}),
            ...(before.rss !== undefined ? { beforeRss: before.rss } : {}),
            ...(after.pid !== undefined ? { afterPid: after.pid } : {}),
            ...(after.rss !== undefined ? { afterRss: after.rss } : {}),
            ...(before.groups ? { beforeGroups: before.groups } : {}),
            ...(after.groups ? { afterGroups: after.groups } : {}),
            waitMs: idleWaitMs,
            coldStartMs,
            ...(restarted.pid !== undefined ? { restartedPid: restarted.pid } : {}),
            restartedGroups: restarted.groups ?? [],
          }
        }
        let imageProbeResult:
          | {
              elapsedMs: number
              inputBytes: number
              outputBytes: number
              width: number
              height: number
              beforeRss: number
              afterRss: number
            }
          | undefined
        if (imageProbe) {
          const imagePath = join(harness.home, 'probe-image.png')
          writeFileSync(imagePath, buildNoisePng(2400, 1200))
          imageProbeResult = await app.evaluate(async ({ nativeImage }, path: string) => {
            const fs = process.getBuiltinModule('fs')
            const data = fs.readFileSync(path)
            const before = process.memoryUsage().rss
            const started = Date.now()
            const image = nativeImage.createFromBuffer(data)
            const size = image.getSize()
            const resized = image.resize({ width: 2048, height: 1024, quality: 'good' })
            const out = resized.toPNG()
            return {
              elapsedMs: Date.now() - started,
              inputBytes: data.length,
              outputBytes: out.length,
              width: size.width,
              height: size.height,
              beforeRss: before,
              afterRss: process.memoryUsage().rss,
            }
          }, imagePath)
        }
        let rendererProbeResult:
          | {
              before: Array<{ pid: number; rssKiB: number; cpu: number }>
              after: Array<{ pid: number; rssKiB: number; cpu: number }>
              loadedMessages: number
              switched: number
            }
          | undefined
        if (rendererProbe) {
          const readTabs = async () =>
            await app.evaluate(({ app }) =>
              app.getAppMetrics()
                .filter((metric) => metric.type === 'Tab')
                .map((metric) => ({
                  pid: metric.pid,
                  rssKiB: metric.memory.workingSetSize,
                  cpu: metric.cpu.percentCPUUsage,
                })),
            )
          const domCount = async () =>
            await page.evaluate('document.querySelectorAll("*").length') as number
          const domTop = async () =>
            await page.evaluate(`(() => {
              const counts = new Map()
              for (const el of document.querySelectorAll('*')) {
                const key = el.tagName.toLowerCase() + (el.className && typeof el.className === 'string' ? '.' + el.className.split(/\\s+/).slice(0, 2).join('.') : '')
                counts.set(key, (counts.get(key) || 0) + 1)
              }
              return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)
            })()`) as Array<[string, number]>
          const jsHeap = async () =>
            await page.evaluate(
              '({ used: performance.memory?.usedJSHeapSize ?? 0, total: performance.memory?.totalJSHeapSize ?? 0 })',
            ) as { used: number; total: number }
          const before = await readTabs()
          const beforeDom = await domCount()
          const beforeHeap = await jsHeap()
          const beforeDomTop = await domTop()
          let switched = 0
          const steps: Array<{ index: number; rssKiB: number; messages: number; clicked: boolean; dom: number; heapUsed: number }> = []
          for (let i = 0; i < Math.min(count, 5); i += 1) {
            const clicked = await page
              .getByText(`history-${i}`, { exact: true })
              .first()
              .click({ timeout: 3000 })
              .then(() => true)
              .catch(() => false)
            if (clicked) switched += 1
            await new Promise((resolve) => setTimeout(resolve, 1200))
            const tab = (await readTabs())[0]
            steps.push({
              index: i,
              rssKiB: tab?.rssKiB ?? 0,
              messages: await page.locator('.message').count(),
              clicked,
              dom: await domCount(),
              heapUsed: (await jsHeap()).used,
            })
          }
          const after = await readTabs()
          rendererProbeResult = {
            before,
            after,
            beforeDom,
            beforeDomTop,
            beforeHeap,
            afterHeap: await jsHeap(),
            loadedMessages: await page.locator('.message').count(),
            switched,
            steps,
          } as typeof rendererProbeResult
        }
        let executionProbeResult:
          | { elapsedMs: number; beforeRss: number; afterRss: number; total: number; items: number }
          | undefined
        if (executionProbe) {
          // O2 探针：首次打开执行记录列表会触发惰性对账，测量首开延迟与 RSS。
          const before = await app.evaluate(() => process.memoryUsage().rss)
          const startedAt = Date.now()
          const result = await page.evaluate(
            'window.nioma.agent.listExecutionRecords({ limit: 10 })',
          ) as { items?: unknown[]; total?: number }
          executionProbeResult = {
            elapsedMs: Date.now() - startedAt,
            beforeRss: before,
            afterRss: await app.evaluate(() => process.memoryUsage().rss),
            total: typeof result?.total === 'number' ? result.total : 0,
            items: Array.isArray(result?.items) ? result.items.length : 0,
          }
        }
        if (indexProbe) {
          // O5 按需索引探针：启动加载后触发一次搜索，等待 worker 建完索引并采样内存。
          const before = await app.evaluate(() => ({
            rss: process.memoryUsage().rss,
            maxRssKiB: process.resourceUsage().maxRSS,
          }))
          const startedAt = Date.now()
          await page.evaluate('window.nioma.session.search({ query: "test" })')
          let peakRss = before.rss
          const samples: Array<{ t: number; rss: number }> = [{ t: 0, rss: before.rss }]
          const deadline = startedAt + seconds * 1000
          let status: import('@nioma/protocol').SearchIndexStatus
          while (true) {
            status = await page.evaluate('window.nioma.searchIndex.status()') as import('@nioma/protocol').SearchIndexStatus
            const usage = await app.evaluate(() => ({ rss: process.memoryUsage().rss, maxRssKiB: process.resourceUsage().maxRSS }))
            peakRss = Math.max(peakRss, usage.rss)
            if (samples.length < 120) samples.push({ t: Date.now() - startedAt, rss: usage.rss })
            if (status.state === 'ready' && status.indexedSessions === count && status.pendingJobs === 0) break
            if (Date.now() >= deadline) break
            await new Promise(resolve => setTimeout(resolve, 500))
          }
          const after = await app.evaluate(() => ({ rss: process.memoryUsage().rss }))
          // 可选的空闲关闭观测：O10 空闲超时后 worker 停止，观察状态与 RSS 回落。
          const idleWaitMs = Number(process.env.NIOMA_E2E_PROBE_IDLE_WAIT_MS ?? 0)
          let idleProbe: { waitMs: number; rss: number; index: import('@nioma/protocol').SearchIndexStatus } | undefined
          if (Number.isFinite(idleWaitMs) && idleWaitMs > 0) {
            await new Promise(resolve => setTimeout(resolve, idleWaitMs))
            const idleRss = await app.evaluate(() => process.memoryUsage().rss)
            const idleIndex = await page.evaluate('window.nioma.searchIndex.status()') as import('@nioma/protocol').SearchIndexStatus
            idleProbe = { waitMs: idleWaitMs, rss: idleRss, index: idleIndex }
          }
          probe = {
            elapsedMs: Date.now() - startedAt,
            startRss: before.rss,
            peakRss,
            endRss: after.rss,
            samples,
            ...(idleProbe ? { idleProbe } : {}),
          } as typeof probe & { idleProbe?: typeof idleProbe }
        } else {
          await new Promise(resolve => setTimeout(resolve, seconds * 1000))
        }
        const points = await app.evaluate(() =>
          (globalThis as typeof globalThis & { __niomaStartupPoints: StartupPoint[] }).__niomaStartupPoints)
        if (points.find(p => p.phase === 'hydrate.end')?.count !== count ||
            !points.some(p => p.phase === 'loaded') || points.some(p => p.phase === 'records.error')) {
          throw new Error('启动阶段或历史会话计数异常，丢弃本次结果')
        }
        const { state, indexedSessions, pendingJobs, staleSessions } =
          await page.evaluate('window.nioma.searchIndex.status()') as import('@nioma/protocol').SearchIndexStatus
        const index = { state, indexedSessions, pendingJobs, staleSessions }
        console.log(JSON.stringify({ round, count, turns, launch, bytes: Buffer.byteLength(log) * count, seconds, index, points, ...(probe ? { indexProbe: probe } : {}), ...(agentProbeResult ? { agentProbe: agentProbeResult } : {}), ...(executionProbeResult ? { executionProbe: executionProbeResult } : {}), ...(rendererProbeResult ? { rendererProbe: rendererProbeResult } : {}), ...(imageProbeResult ? { imageProbe: imageProbeResult } : {}) }))
      } finally {
        await app.close()
      }
    }
  } finally {
    harness.cleanup()
  }
}

const sizes = matrix ? [50, 200] : process.argv.includes('--large-only') ? [200] : [0, 50, 200]
for (let i = 0; i < rounds; i++) {
  for (const count of sizes) await measure(count, i + 1)
  sizes.push(sizes.shift()!)
}
