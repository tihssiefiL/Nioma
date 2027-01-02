/**
 * 三模式性能对照：A. 优化后 Electron；B. Node Headless；C. Rust Core 常驻 + Node Agent 按需运行。
 *
 * 用法：
 *   bun run scripts/rust-core-perf.ts [rounds=10] [--modes=electron,node,rust] [--sessions=40] [--turns=8]
 *     [--idle-window=5000] [--out=.temp/rust-core-perf-raw.jsonl] [--summary=.temp/rust-core-perf-summary.json]
 *
 * 口径：
 * - 所有内存/CPU 均统计「完整进程树」（ps -axo pid,ppid,rss,time 递归汇总），避免进程拆分造成虚假收益；
 * - 三种模式使用同一夹具生成器（scripts/lib/perf-fixture.ts）：相同会话数、轮次与日志字节；
 * - Mock Provider 本地回环，不产生真实模型费用；
 * - Electron 模式使用真实构建（apps/desktop/out/main/index.js）+ Playwright，只测启动/可交互/空闲与内存，
 *   其 Agent 对话指标标记为未测（详见文档 19 的口径与限制说明）。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { writePerfFixture, type PerfFixture } from './lib/perf-fixture'
import { TreeSampler, collectTree, median, measureTreeCpuPercent, percentile } from './lib/perf-measure'
import { ensureCoreBinary } from '../apps/desktop/src/main/rust-core/test-utils'

const argv = process.argv.slice(2)
const positional = argv.filter((arg) => !arg.startsWith('--'))
const flag = (name: string): string | undefined => argv.find((arg) => arg.startsWith(`--${name}=`))?.split('=').slice(1).join('=')

const rounds = Math.max(1, Number(positional[0] ?? 10))
const modes = (flag('modes') ?? 'electron,node,rust').split(',').map((item) => item.trim()).filter(Boolean) as Array<'electron' | 'node' | 'rust'>
const sessions = Math.max(1, Number(flag('sessions') ?? 40))
const turns = Math.max(1, Number(flag('turns') ?? 8))
const idleWindowMs = Math.max(500, Number(flag('idle-window') ?? 5000))
const outPath = resolve(flag('out') ?? '.temp/rust-core-perf-raw.jsonl')
const summaryPath = resolve(flag('summary') ?? '.temp/rust-core-perf-summary.json')

const headlessEntry = resolve('apps/desktop/out/main/headless.js')
const coreBinary = ensureCoreBinary()
const nodeBinary = process.execPath

interface RoundRecord {
  mode: 'electron' | 'node' | 'rust'
  round: number
  ts: number
  fixture: { sessions: number; turns: number; logBytes: number; totalTurns: number }
  coldStartMs: number
  windowInteractiveMs?: number
  firstHealthMs?: number | null
  idleRssBytes: number
  idleCpuPercent: number
  idleProcessCount: number
  startupPeakRssBytes: number
  firstAgentLatencyMs?: number | null
  chatSecondLatencyMs?: number | null
  agentPeakRssBytes?: number | null
  agentPeakProcessCount?: number | null
  afterReclaimRssBytes?: number | null
  agentReclaimMs?: number | null
  rpcP50Ms?: number | null
  rpcP95Ms?: number | null
  recoveryMs?: number | null
  recoveryMethod?: string | null
  orphanCount: number
  peakProcessCount: number
  notes?: string
}

function log(message: string): void {
  console.error(`[perf] ${message}`)
}

// ---------- Mock Provider（本地回环，固定即时回复） ----------
const providerRequests: Array<{ body: string }> = []
let providerServer: Server
let providerBaseUrl = ''

function startMockProvider(): Promise<void> {
  return new Promise((resolveListen, reject) => {
    providerServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        providerRequests.push({ body: raw })
        const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
          'data: ' +
          JSON.stringify({
            id: 'chatcmpl-perf',
            object: 'chat.completion.chunk',
            model: 'mock-model',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
          }) +
          '\n\n'
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(
          chunk({ role: 'assistant', content: 'PERF_MOCK_REPLY 性能对照固定回复' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
        )
      })
    })
    providerServer.once('error', reject)
    providerServer.listen(0, '127.0.0.1', () => {
      const address = providerServer.address()
      const port = typeof address === 'object' && address ? address.port : 0
      providerBaseUrl = `http://127.0.0.1:${port}/v1`
      resolveListen()
    })
  })
}

function makeFixture(mode: string, round: number): PerfFixture {
  const base = mkdtempSync(join(tmpdir(), `nioma-perf-${mode}-r${round}-`))
  return writePerfFixture({ homeDir: join(base, 'home'), projectRoot: join(base, 'project'), sessions, turnsPerSession: turns })
}

function cleanupFixture(fixture: PerfFixture): void {
  try {
    rmSync(resolve(fixture.homeDir, '..'), { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}

function agentChannel(): Record<string, string> {
  return { provider: 'openai-compatible', baseUrl: providerBaseUrl, modelId: 'mock-model', apiKey: 'test-key' }
}

async function waitFor<T>(label: string, timeoutMs: number, fn: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((resolveWait) => setTimeout(resolveWait, 15))
  }
  throw new Error(`等待超时：${label}`)
}

async function waitPidDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return true
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return false
}

// ---------- 模式 B：Node Headless ----------
interface NodeHeadlessHandle {
  child: ChildProcess
  url: string
  token: string
  readyMs: number
  rpc: <T = unknown>(method: string, params?: unknown) => Promise<T>
  stop: () => Promise<void>
}

async function startNodeHeadless(fixture: PerfFixture, token: string): Promise<NodeHeadlessHandle> {
  const startedAt = Date.now()
  const child = spawn(nodeBinary, [headlessEntry], {
    env: {
      ...process.env,
      NIOMA_HOME: fixture.homeDir,
      PI_CODING_AGENT_DIR: join(fixture.homeDir, 'pi'),
      NIOMA_HEADLESS_PORT: '0',
      NIOMA_HEADLESS_HOST: '127.0.0.1',
      NIOMA_HEADLESS_TOKEN: token,
      NIOMA_AGENT_IDLE_TIMEOUT_MS: '800',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
  const line = await new Promise<string>((resolveLine, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error(`headless 启动超时：${stderr.slice(-500)}`)), 20_000)
    child.stdout?.on('data', (chunk) => {
      buffer += String(chunk)
      const newline = buffer.indexOf('\n')
      if (newline >= 0) {
        clearTimeout(timer)
        resolveLine(buffer.slice(0, newline))
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`headless 提前退出 code=${code} ${stderr.slice(-500)}`))
    })
  })
  const readyMs = Date.now() - startedAt
  const parsed = JSON.parse(line) as { url?: string; port?: number }
  const url = parsed.url ?? `http://127.0.0.1:${parsed.port}`
  const rpc = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    const response = await fetch(`${url}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ method, params }),
    })
    const body = (await response.json()) as { ok?: boolean; result?: T; error?: { message?: string } }
    if (!body.ok) throw new Error(`${method} 失败：${body.error?.message ?? JSON.stringify(body)}`)
    return body.result as T
  }
  return {
    child,
    url,
    token,
    readyMs,
    rpc,
    stop: async () => {
      const waitExit = (ms: number): Promise<boolean> =>
        new Promise<boolean>((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolveExit(true)
          const timer = setTimeout(() => resolveExit(false), ms)
          child.once('exit', () => {
            clearTimeout(timer)
            resolveExit(true)
          })
        })
      if (await waitExit(0)) return
      child.kill('SIGTERM')
      if (await waitExit(2000)) return
      child.kill('SIGKILL')
      await waitExit(1000)
    },
  }
}

async function waitHistoryDone(
  rpc: <T = unknown>(method: string, params?: unknown) => Promise<T>,
  sessionId: string,
  expectedTurns: number,
  timeoutMs = 30_000,
): Promise<{ turns: Array<{ status?: string; text?: string }> }> {
  return waitFor(`会话 ${sessionId} 第 ${expectedTurns} 轮完成`, timeoutMs, async () => {
    const history = await rpc<{ turns: Array<{ status?: string; text?: string }> }>('sessions.history', { sessionId, limit: 30 })
    if (history.turns.length >= expectedTurns && history.turns[expectedTurns - 1]?.status === 'done') return history
    return null
  })
}

async function runNodeRound(fixture: PerfFixture, round: number): Promise<RoundRecord> {
  const token = 'perf-token'
  const sampler = new TreeSampler()
  const handle = await startNodeHeadless(fixture, token)
  const rootPid = handle.child.pid!
  sampler.start(rootPid, 100)
  let orphanCount = 0
  try {
    // 首次请求延迟（health）
    const healthStarted = Date.now()
    await handle.rpc('health')
    const firstHealthMs = Date.now() - healthStarted

    // 空闲内存与 CPU（窗口 5s）
    await new Promise((resolveWait) => setTimeout(resolveWait, 500))
    const idleCpu = await measureTreeCpuPercent(rootPid, idleWindowMs)
    const idleRssBytes = idleCpu.rssBytes

    // IPC 开销（200 次顺序 health）
    const ipcSamples: number[] = []
    for (let index = 0; index < 200; index += 1) {
      const started = Date.now()
      await handle.rpc('health')
      ipcSamples.push(Date.now() - started)
    }

    // 首次 Agent 请求
    const sessionId = fixture.sessionIds[0]!
    const firstStarted = Date.now()
    await handle.rpc('agent.send', { sessionId, input: 'perf first question', channel: agentChannel() })
    await waitHistoryDone(handle.rpc, sessionId, turns + 1)
    const firstAgentLatencyMs = Date.now() - firstStarted

    // 连续对话（第二轮）
    const secondStarted = Date.now()
    await handle.rpc('agent.send', { sessionId, input: 'perf second question', channel: agentChannel() })
    await waitHistoryDone(handle.rpc, sessionId, turns + 2)
    const chatSecondLatencyMs = Date.now() - secondStarted

    const status = await handle.rpc<{ runtimePid?: number }>('agent.status', {})
    const agentPeak = sampler.currentPeak
    const agentPeakRssBytes = agentPeak?.rssBytes ?? 0
    const agentPeakProcessCount = agentPeak?.processes.length ?? 0

    // Agent 空闲回收
    const reclaimStarted = Date.now()
    await waitFor('Agent 空闲退出', 15_000, async () => {
      const current = await handle.rpc<{ runs: unknown[]; runtimePid?: number }>('agent.status', {})
      return current.runs.length === 0 && current.runtimePid === undefined
    })
    const agentReclaimMs = Date.now() - reclaimStarted
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
    const afterReclaimRssBytes = collectTree(rootPid).rssBytes

    // 异常恢复：杀掉 headless 进程后重新拉起并 health 成功
    const recoveryStarted = Date.now()
    const oldPid = rootPid
    handle.child.kill('SIGKILL')
    await waitPidDead(oldPid, 3000)
    const recovered = await startNodeHeadless(fixture, token)
    await recovered.rpc('health')
    const recoveryMs = Date.now() - recoveryStarted
    await recovered.stop()
    const samplerResult = sampler.stop()
    orphanCount = collectTree(oldPid).processes.length
    return {
      mode: 'node',
      round,
      ts: Date.now(),
      fixture: { sessions, turns, logBytes: fixture.totalLogBytes, totalTurns: fixture.turnCount },
      coldStartMs: handle.readyMs,
      firstHealthMs,
      idleRssBytes,
      idleCpuPercent: idleCpu.cpuPercent,
      idleProcessCount: idleCpu.processes,
      startupPeakRssBytes: samplerResult.peak?.rssBytes ?? 0,
      firstAgentLatencyMs,
      chatSecondLatencyMs,
      agentPeakRssBytes,
      agentPeakProcessCount,
      afterReclaimRssBytes,
      agentReclaimMs,
      rpcP50Ms: median(ipcSamples),
      rpcP95Ms: percentile(ipcSamples, 95),
      recoveryMs,
      recoveryMethod: 'kill headless → 重新启动 + health',
      orphanCount: Math.max(0, orphanCount - 1 - (status.runtimePid ? 1 : 0)),
      peakProcessCount: samplerResult.maxProcessCount,
      notes: `providerRequests=${providerRequests.length}`,
    }
  } finally {
    sampler.stop()
    await handle.stop()
  }
}

// ---------- 模式 C：Rust Core + 按需 Node 宿主 ----------
interface LineCore {
  child: ChildProcess
  pid: number
  request: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>
  stop: () => Promise<void>
}

async function startRustCore(fixture: PerfFixture): Promise<LineCore> {
  const child = spawn(
    coreBinary,
    [
      '--stdio',
      '--config-dir',
      fixture.homeDir,
      '--node-entry',
      headlessEntry,
      '--node-binary',
      nodeBinary,
      '--agent-idle-ms',
      '1200',
      '--log-level',
      'error',
    ],
    {
      env: { ...process.env, NIOMA_AGENT_IDLE_TIMEOUT_MS: '800' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  const pid = child.pid!
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  let seq = 0
  let buffer = ''
  let exited = false
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line) {
        try {
          const message = JSON.parse(line) as { id?: string; ok?: boolean; result?: unknown; error?: { message?: string } }
          if (message.id) {
            const entry = pending.get(String(message.id))
            if (entry) {
              pending.delete(String(message.id))
              if (message.ok) entry.resolve(message.result)
              else entry.reject(new Error(message.error?.message ?? '核心返回错误'))
            }
          }
        } catch {
          /* ignore */
        }
      }
      newline = buffer.indexOf('\n')
    }
  })
  child.stderr?.resume()
  child.on('exit', () => {
    exited = true
    for (const entry of pending.values()) entry.reject(new Error('核心进程已退出'))
    pending.clear()
  })
  const request = <T = unknown>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> => {
    if (exited) return Promise.reject(new Error('核心进程已退出'))
    const id = `c${++seq}`
    return new Promise<T>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectRequest(new Error(`请求超时：${method}`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolveRequest(value as T)
        },
        reject: (error) => {
          clearTimeout(timer)
          rejectRequest(error)
        },
      })
      child.stdin?.write(`${JSON.stringify({ id, method, params: params ?? {}, deadlineMs: timeoutMs })}\n`)
    })
  }
  return {
    child,
    pid,
    request,
    stop: async () => {
      const waitExit = (ms: number): Promise<boolean> =>
        new Promise<boolean>((resolveExit) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolveExit(true)
          const timer = setTimeout(() => resolveExit(false), ms)
          child.once('exit', () => {
            clearTimeout(timer)
            resolveExit(true)
          })
        })
      if (await waitExit(0)) return
      child.kill('SIGTERM')
      if (await waitExit(3000)) return
      child.kill('SIGKILL')
      await waitExit(1000)
    },
  }
}

async function runRustRound(fixture: PerfFixture, round: number): Promise<RoundRecord> {
  const startedAt = Date.now()
  const sampler = new TreeSampler()
  const core = await startRustCore(fixture)
  const rootPid = core.pid
  sampler.start(rootPid, 100)
  try {
    // 冷启动：spawn → core.hello 握手完成
    await core.request('core.hello', { protocolVersion: '0.1', clientVersion: 'perf' })
    const coldStartMs = Date.now() - startedAt

    const healthStarted = Date.now()
    await core.request('health')
    const firstHealthMs = Date.now() - healthStarted

    // 纯后台空闲（Node 宿主尚未启动）
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
    const idleCpu = await measureTreeCpuPercent(rootPid, idleWindowMs)
    const idleRssBytes = idleCpu.rssBytes

    // IPC 开销（200 次顺序 core.ping）
    const ipcSamples: number[] = []
    for (let index = 0; index < 200; index += 1) {
      const started = Date.now()
      await core.request('core.ping')
      ipcSamples.push(Date.now() - started)
    }

    // 首次 Agent 请求（触发 Node 宿主按需启动 + 就绪握手 + Agent Runtime 冷启动）
    const sessionId = fixture.sessionIds[0]!
    const firstStarted = Date.now()
    await core.request('agent.send', { sessionId, input: 'perf first question', channel: agentChannel() })
    await waitHistoryDone(core.request, sessionId, turns + 1)
    const firstAgentLatencyMs = Date.now() - firstStarted

    // 连续对话
    const secondStarted = Date.now()
    await core.request('agent.send', { sessionId, input: 'perf second question', channel: agentChannel() })
    await waitHistoryDone(core.request, sessionId, turns + 2)
    const chatSecondLatencyMs = Date.now() - secondStarted

    await core.request('agent.status', {})
    const diagnosticsDuring = await core.request<{ nodeHost: { pid: number | null } }>('core.diagnostics', {})
    const agentPeak = sampler.currentPeak
    const agentPeakRssBytes = agentPeak?.rssBytes ?? 0
    const agentPeakProcessCount = agentPeak?.processes.length ?? 0
    const hostPid = diagnosticsDuring.nodeHost.pid

    // 空闲回收：Agent Runtime 先退出，随后 Rust 回收 Node 宿主
    const reclaimStarted = Date.now()
    await waitFor('Rust Core 回收空闲 Node 宿主', 20_000, async () => {
      const diagnostics = await core.request<{ nodeHost: { state: string; idleExits: number }; pid: number }>('core.diagnostics', {})
      return diagnostics.nodeHost.state === 'stopped' && diagnostics.nodeHost.idleExits >= 1
    })
    const agentReclaimMs = Date.now() - reclaimStarted
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
    const afterReclaimRssBytes = collectTree(rootPid).rssBytes
    const hostStopped = hostPid !== null && (await waitPidDead(hostPid, 3000))

    // 异常恢复：杀掉 Node 宿主 → 下一次 Agent 请求重新拉起宿主并完成
    await core.request('agent.send', { sessionId, input: 'perf respawn question', channel: agentChannel() })
    await waitHistoryDone(core.request, sessionId, turns + 3)
    const diagnosticsBeforeKill = await core.request<{ nodeHost: { pid: number | null } }>('core.diagnostics', {})
    const killTarget = diagnosticsBeforeKill.nodeHost.pid
    let recoveryMs: number | null = null
    if (typeof killTarget === 'number') {
      process.kill(killTarget, 'SIGKILL')
      await waitPidDead(killTarget, 4000)
      const recoveryStarted = Date.now()
      await core.request('agent.send', { sessionId, input: 'perf recovery question', channel: agentChannel() })
      await waitHistoryDone(core.request, sessionId, turns + 4)
      recoveryMs = Date.now() - recoveryStarted
    }

    // 记下仍在运行的进程（宿主 + Agent Runtime），退出核心后检查孤儿
    const diagnosticsBeforeExit = await core.request<{ nodeHost: { pid: number | null } }>('core.diagnostics', {})
    const statusBeforeExit = await core.request<{ runtimePid?: number }>('agent.status', {})
    const survivorPids = [diagnosticsBeforeExit.nodeHost.pid, statusBeforeExit.runtimePid].filter(
      (pid): pid is number => typeof pid === 'number',
    )
    const samplerResult = sampler.stop()
    await core.stop()
    await new Promise((resolveWait) => setTimeout(resolveWait, 400))
    let orphanCount = 0
    for (const pid of survivorPids) {
      let alive = true
      try {
        process.kill(pid, 0)
      } catch {
        alive = false
      }
      if (alive && !(await waitPidDead(pid, 3000))) orphanCount += 1
    }
    return {
      mode: 'rust',
      round,
      ts: Date.now(),
      fixture: { sessions, turns, logBytes: fixture.totalLogBytes, totalTurns: fixture.turnCount },
      coldStartMs,
      firstHealthMs,
      idleRssBytes,
      idleCpuPercent: idleCpu.cpuPercent,
      idleProcessCount: idleCpu.processes,
      startupPeakRssBytes: samplerResult.peak?.rssBytes ?? 0,
      firstAgentLatencyMs,
      chatSecondLatencyMs,
      agentPeakRssBytes,
      agentPeakProcessCount,
      afterReclaimRssBytes,
      agentReclaimMs,
      rpcP50Ms: median(ipcSamples),
      rpcP95Ms: percentile(ipcSamples, 95),
      recoveryMs,
      recoveryMethod: 'kill Node 宿主 → 下一次 Agent 请求重新拉起并完成',
      orphanCount,
      peakProcessCount: samplerResult.maxProcessCount,
      notes: `hostStoppedOnIdle=${hostStopped} providerRequests=${providerRequests.length}`,
    }
  } finally {
    sampler.stop()
    await core.stop()
  }
}

// ---------- 模式 A：Electron（优化后构建） ----------
async function runElectronRound(fixture: PerfFixture, round: number): Promise<RoundRecord> {
  const { prepareHarness } = await import('./lib/e2e-harness')
  const harness = prepareHarness({ prefix: 'nioma-perf', noCredentials: true })
  try {
    // 用统一夹具覆盖 harness 写入的初始数据（保持 home/project 目录不变）。
    const home = harness.home
    const project = harness.project
    rmSync(join(home, 'sessions'), { recursive: true, force: true })
    writePerfFixture({ homeDir: home, projectRoot: project, sessions, turnsPerSession: turns })

    // Playwright 会把 Electron 主进程作为本脚本的直接子进程拉起：轮询本进程的进程树，
    // 通过「新出现的直接子进程」尽早捕获 Electron 主进程 pid 并开始采样启动峰值。
    const baselineChildren = new Set(
      collectTree(process.pid)
        .processes.filter((item) => item.ppid === process.pid)
        .map((item) => item.pid),
    )
    const sampler = new TreeSampler()
    let rootPid: number | undefined
    const poll = setInterval(() => {
      if (rootPid) return
      const tree = collectTree(process.pid)
      for (const item of tree.processes) {
        if (item.ppid === process.pid && !baselineChildren.has(item.pid) && item.rssBytes > 16 * 1024 * 1024) {
          rootPid = item.pid
          sampler.start(item.pid, 100)
          return
        }
      }
    }, 60)
    const startedAt = Date.now()
    const { app } = await harness.launch()
    const launchMs = Date.now() - startedAt
    clearInterval(poll)
    const appPid = app.process().pid
    if (!rootPid) {
      rootPid = appPid
      sampler.start(rootPid, 100)
    }
    try {
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
      const idleCpu = await measureTreeCpuPercent(rootPid, idleWindowMs)
      const samplerResult = sampler.stop()
      const treeDeadline = Date.now() + 5000
      const survivors = new Set<number>()
      await app.close()
      while (Date.now() < treeDeadline) {
        const alive = [...samplerResult.peak?.processes ?? []].filter((row) => {
          try {
            process.kill(row.pid, 0)
            return true
          } catch {
            return false
          }
        })
        if (survivors.size === 0) for (const row of alive) survivors.add(row.pid)
        else {
          for (const pid of [...survivors]) {
            try {
              process.kill(pid, 0)
            } catch {
              survivors.delete(pid)
            }
          }
        }
        if (survivors.size === 0) break
        await new Promise((resolveWait) => setTimeout(resolveWait, 200))
      }
      return {
        mode: 'electron',
        round,
        ts: Date.now(),
        fixture: { sessions, turns, logBytes: fixture.totalLogBytes, totalTurns: fixture.turnCount },
        coldStartMs: launchMs,
        windowInteractiveMs: launchMs,
        firstHealthMs: null,
        idleRssBytes: idleCpu.rssBytes,
        idleCpuPercent: idleCpu.cpuPercent,
        idleProcessCount: idleCpu.processes,
        startupPeakRssBytes: samplerResult.peak?.rssBytes ?? 0,
        firstAgentLatencyMs: null,
        chatSecondLatencyMs: null,
        agentPeakRssBytes: null,
        agentPeakProcessCount: null,
        afterReclaimRssBytes: null,
        agentReclaimMs: null,
        rpcP50Ms: null,
        rpcP95Ms: null,
        recoveryMs: null,
        recoveryMethod: null,
        orphanCount: survivors.size,
        peakProcessCount: samplerResult.maxProcessCount,
        notes: 'Electron 模式未测 Agent 对话/RPC/恢复指标（需在界面注入 Mock Provider 凭据）；coldStart 含 Playwright 附着',
      }
    } finally {
      sampler.stop()
      await app.close().catch(() => undefined)
    }
  } finally {
    harness.cleanup()
  }
}

// ---------- 主流程 ----------
async function main(): Promise<void> {
  if (!existsSync(headlessEntry)) throw new Error(`缺少 headless 构建产物：${headlessEntry}（先执行 bun run build）`)
  mkdirSync(resolve(outPath, '..'), { recursive: true })
  await startMockProvider()
  const records: RoundRecord[] = []
  try {
    for (let round = 1; round <= rounds; round += 1) {
      for (const mode of modes) {
        const fixture = makeFixture(mode, round)
        try {
          const record =
            mode === 'node'
              ? await runNodeRound(fixture, round)
              : mode === 'rust'
                ? await runRustRound(fixture, round)
                : await runElectronRound(fixture, round)
          records.push(record)
          writeFileSync(outPath, `${JSON.stringify(record)}\n`, { flag: 'a' })
          log(
            `round ${round}/${rounds} ${mode}: cold=${record.coldStartMs}ms idleRss=${(record.idleRssBytes / 1048576).toFixed(1)}MiB ` +
              `idleCpu=${record.idleCpuPercent}% peak=${(record.startupPeakRssBytes / 1048576).toFixed(1)}MiB ` +
              `firstAgent=${record.firstAgentLatencyMs ?? '-'}ms secondChat=${record.chatSecondLatencyMs ?? '-'}ms ` +
              `reclaim=${record.agentReclaimMs ?? '-'}ms afterReclaim=${record.afterReclaimRssBytes ? (record.afterReclaimRssBytes / 1048576).toFixed(1) + 'MiB' : '-'} ` +
              `ipcP50=${record.rpcP50Ms ?? '-'}ms recovery=${record.recoveryMs ?? '-'}ms orphans=${record.orphanCount}`,
          )
        } finally {
          cleanupFixture(fixture)
        }
      }
    }
  } finally {
    providerServer.closeAllConnections?.()
    await new Promise<void>((resolveClose) => providerServer.close(() => resolveClose()))
  }

  const metricKeys = [
    'coldStartMs',
    'windowInteractiveMs',
    'firstHealthMs',
    'idleRssBytes',
    'idleCpuPercent',
    'idleProcessCount',
    'startupPeakRssBytes',
    'firstAgentLatencyMs',
    'chatSecondLatencyMs',
    'agentPeakRssBytes',
    'agentPeakProcessCount',
    'afterReclaimRssBytes',
    'agentReclaimMs',
    'rpcP50Ms',
    'rpcP95Ms',
    'recoveryMs',
    'orphanCount',
    'peakProcessCount',
  ] as const
  const summary: Record<string, Record<string, { median: number | null; p95: number | null; values: Array<number | null> }>> = {}
  for (const mode of modes) {
    const modeRecords = records.filter((record) => record.mode === mode)
    summary[mode] = {}
    for (const key of metricKeys) {
      const rawValues = modeRecords.map((record) => (record[key] as number | null | undefined) ?? null)
      const numbers = rawValues.filter((value): value is number => typeof value === 'number')
      summary[mode]![key] = {
        median: numbers.length > 0 ? Number(median(numbers).toFixed(2)) : null,
        p95: numbers.length > 0 ? Number(percentile(numbers, 95).toFixed(2)) : null,
        values: rawValues,
      }
    }
  }
  writeFileSync(summaryPath, `${JSON.stringify({ generatedAt: new Date().toISOString(), rounds, sessions, turns, fixtureTurns: sessions * turns, records, summary }, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(summary, null, 2))
  log(`已写入原始数据 ${outPath} 与汇总 ${summaryPath}`)
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
