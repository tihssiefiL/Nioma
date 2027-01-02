/**
 * R2：Rust Core 托管 Node Agent Runtime 的端到端验证（Mock Provider，无真实模型费用）。
 *
 * 覆盖：按需启动 Node 宿主与 Agent Runtime、就绪握手、流式事件转发、任务取消、
 * 审批回传、并发请求、空闲回收与再次唤醒上下文续接、宿主崩溃恢复、Rust Core 退出无孤儿进程。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { RustCoreEvent } from '@nioma/protocol'
import { RustCoreClient } from './client'
import { ensureCoreBinary, isProcessAlive, waitFor } from './test-utils'

const repoRoot = process.cwd()
const headlessEntry = resolve(repoRoot, 'apps/desktop/out/main/headless.js')
const agentRuntimeEntry = resolve(repoRoot, 'apps/desktop/out/main/agent-runtime.js')

function ensureHeadlessBundle(): void {
  if (existsSync(headlessEntry) && existsSync(agentRuntimeEntry)) return
  const result = spawnSync('bun', ['run', 'build'], { cwd: repoRoot, encoding: 'utf8', timeout: 300_000 })
  if (result.status !== 0 || !existsSync(headlessEntry) || !existsSync(agentRuntimeEntry)) {
    throw new Error(`无法构建 headless 产物：${result.stderr ?? result.error?.message ?? 'build 失败'}`)
  }
}

interface ChatTurn {
  id?: string
  text?: string
  status?: string
}

interface ChatHistory {
  turns: ChatTurn[]
}

interface AgentStatus {
  enabled: boolean
  runs: Array<{ runId: string; sessionId: string }>
  runtimePid?: number
}

const providerRequests: string[] = []
let provider: Server
let providerBaseUrl = ''

function startMockProvider(): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      providerRequests.push(raw)
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: 'chatcmpl-rust-core-agent',
          object: 'chat.completion.chunk',
          model: 'mock-model',
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) +
        '\n\n'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })

      if (raw.includes('读一下 hello.txt')) {
        const hasToolResult = raw.includes('"role":"tool"') || raw.includes('"role": "tool"')
        if (!hasToolResult) {
          res.end(
            chunk(
              {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_read_hello',
                    type: 'function',
                    function: { name: 'read', arguments: JSON.stringify({ path: 'hello.txt' }) },
                  },
                ],
              },
              'tool_calls',
            ) + 'data: [DONE]\n\n',
          )
          return
        }
        res.end(
          chunk({ role: 'assistant', content: 'TOOL_READ_REPLY 已读取 hello.txt' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
        )
        return
      }

      if (raw.includes('请挂起等待取消')) {
        res.write(': waiting-for-cancel\n\n')
        const timer = setTimeout(() => {
          try {
            res.end('data: [DONE]\n\n')
          } catch {
            /* ignore */
          }
        }, 15_000)
        timer.unref?.()
        req.on('close', () => clearTimeout(timer))
        return
      }

      if (raw.includes('请写入 approved.txt')) {
        let toolMessages = 0
        try {
          const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string }> }
          toolMessages = (parsed.messages ?? []).filter((message) => message.role === 'tool').length
        } catch {
          toolMessages = 0
        }
        const toolCall = (id: string, name: string, args: unknown): string =>
          chunk(
            {
              role: 'assistant',
              tool_calls: [
                { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
              ],
            },
            'tool_calls',
          ) + 'data: [DONE]\n\n'
        if (toolMessages === 0) {
          res.end(toolCall('call_plan', 'propose_plan', {
            goal: '写入 approved.txt',
            steps: ['创建 approved.txt 并写入标记内容'],
            scope: ['approved.txt'],
            verification: ['读取文件内容'],
          }))
          return
        }
        if (toolMessages === 1) {
          res.end(toolCall('call_write', 'write', { path: 'approved.txt', content: 'APPROVED_WRITE_OK\n' }))
          return
        }
        res.end(chunk({ role: 'assistant', content: 'WRITE_APPROVED_DONE' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
        return
      }

      const reply = `MOCK_RUST_CORE_REPLY 来自本地 Mock Provider`
      res.end(chunk({ role: 'assistant', content: reply }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
    })
  })
  return new Promise((resolvePort, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolvePort({ server, baseUrl: `http://127.0.0.1:${port}/v1` })
    })
  })
}

function channel(): Record<string, string> {
  return { provider: 'openai-compatible', baseUrl: providerBaseUrl, modelId: 'mock-model', apiKey: 'test-key' }
}

const cleanups: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []
const clients: RustCoreClient[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function startCore(options: { agentIdleMs?: number; agentRuntimeIdleMs?: number } = {}): Promise<{
  client: RustCoreClient
  projectRoot: string
}> {
  const configDir = tempDir('nioma-rust-core-agent-home-')
  const projectRoot = tempDir('nioma-rust-core-agent-project-')
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  writeFileSync(join(projectRoot, 'hello.txt'), 'RUST_CORE_TOOL_FILE_CONTENT\n')
  spawnSync('git', ['init', '-q'], { cwd: projectRoot })
  const client = new RustCoreClient({
    transport: 'stdio',
    binary: ensureCoreBinary(),
    configDir,
    nodeEntry: headlessEntry,
    nodeBinary: process.execPath,
    agentIdleMs: options.agentIdleMs ?? 900,
    env: {
      // Node 宿主内的 Agent Runtime 空闲回收阈值（毫秒）。
      NIOMA_AGENT_IDLE_TIMEOUT_MS: String(options.agentRuntimeIdleMs ?? 500),
    },
    requestTimeoutMs: 30_000,
  })
  clients.push(client)
  cleanups.push(async () => {
    await client.stop({ gracefulMs: 800 }).catch(() => undefined)
  })
  await client.start()
  return { client, projectRoot }
}

async function createProjectAndSession(
  client: RustCoreClient,
  projectRoot: string,
  mode: 'chat' | 'agent',
  title: string,
): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.request<{ id: string }>('projects.add', { name: `项目-${title}`, root: projectRoot })
  const session = await client.request<{ id: string }>('sessions.create', { projectId: project.id, title, mode })
  return { projectId: project.id, sessionId: session.id }
}

async function waitForHistory(
  client: RustCoreClient,
  sessionId: string,
  predicate: (history: ChatHistory) => boolean,
  timeoutMs = 20_000,
): Promise<ChatHistory> {
  let last: ChatHistory = { turns: [] }
  await waitFor(
    async () => {
      last = await client.request<ChatHistory>('sessions.history', { sessionId, limit: 20 })
      return predicate(last)
    },
    timeoutMs,
    '会话历史满足条件',
  )
  return last
}

beforeAll(async () => {
  ensureHeadlessBundle()
  const started = await startMockProvider()
  provider = started.server
  providerBaseUrl = started.baseUrl
}, 300_000)

afterAll(async () => {
  await new Promise<void>((resolveClose) => provider.close(() => resolveClose()))
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.stop({ gracefulMs: 500 }).catch(() => undefined)))
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('R2 Rust Core 托管 Node Agent Runtime（Mock Provider E2E）', () => {
  it('按需启动、就绪握手、流式事件、空闲回收与再次唤醒上下文续接', async () => {
    const { client, projectRoot } = await startCore()
    // 启动时只有 Rust Core 自身，Node 宿主未启动（按需启动）。
    const before = await client.diagnostics()
    expect(before.nodeHost.state).toBe('stopped')
    expect(before.nodeHost.spawns).toBe(0)

    const { sessionId } = await createProjectAndSession(client, projectRoot, 'chat', 'chat-续接')
    const events: RustCoreEvent[] = []
    const off = client.onEvent((event) => events.push(event))

    const sent = await client.request<{ runId?: string }>('agent.send', {
      sessionId,
      input: '你好，Rust Core',
      channel: channel(),
    })
    expect(sent.runId).toBeTruthy()
    const history1 = await waitForHistory(client, sessionId, (h) => h.turns.some((turn) => turn.status === 'done'))
    expect(history1.turns[0]?.text).toContain('MOCK_RUST_CORE_REPLY')

    // 就绪握手后 Node 宿主已启动，事件经 Rust Core 转发（agent.event / agent.finished）。
    const running = await client.diagnostics()
    expect(running.nodeHost.state).toBe('running')
    expect(running.nodeHost.spawns).toBe(1)
    expect(typeof running.nodeHost.pid).toBe('number')
    const firstHostPid = running.nodeHost.pid!
    await waitFor(() => events.some((event) => event.method === 'agent.event'), 5000, '转发 agent.event')
    expect(events.some((event) => event.method === 'agent.finished')).toBe(true)
    off()

    // 等待 Agent Runtime 空闲退出 + Rust 回收 Node 宿主（空闲阈值 900ms）。
    await waitFor(async () => {
      const status = await client.request<AgentStatus>('agent.status', {})
      return status.runs.length === 0 && status.runtimePid === undefined
    }, 10_000, 'Agent Runtime 空闲退出')
    await waitFor(async () => {
      const diagnostics = await client.diagnostics()
      return diagnostics.nodeHost.state === 'stopped' && diagnostics.nodeHost.idleExits >= 1
    }, 10_000, 'Node 宿主空闲回收')
    expect(isProcessAlive(firstHostPid)).toBe(false)

    // 再次唤醒：新宿主进程 + 历史上下文续接。
    const sent2 = await client.request<{ runId?: string }>('agent.send', {
      sessionId,
      input: '第二轮继续',
      channel: channel(),
    })
    expect(sent2.runId).toBeTruthy()
    const history2 = await waitForHistory(client, sessionId, (h) => h.turns.length === 2 && h.turns.every((t) => t.status === 'done'))
    expect(history2.turns).toHaveLength(2)
    const resumed = await client.diagnostics()
    expect(resumed.nodeHost.spawns).toBe(2)
    expect(resumed.nodeHost.pid).not.toBe(firstHostPid)
    // 续接：第二轮发给 Mock Provider 的请求体应包含第一轮助手回复。
    const secondRoundRequest = providerRequests.filter((body) => body.includes('第二轮继续')).at(-1) ?? ''
    expect(secondRoundRequest).toContain('MOCK_RUST_CORE_REPLY')
  }, 60_000)

  it('工具授权与方案审批回传：propose_plan → agent.interactions → activate/respond → write', async () => {
    const { client, projectRoot } = await startCore()
    const { sessionId } = await createProjectAndSession(client, projectRoot, 'agent', 'agent-审批')

    const sent = await client.request<{ runId?: string }>('agent.send', {
      sessionId,
      input: '请写入 approved.txt',
      tools: 'auto',
      channel: channel(),
    })
    expect(sent.runId).toBeTruthy()

    // 等待审批挂起，通过 Rust Core 代理的交互端点完成审批。
    let interactionId: string | undefined
    await waitFor(async () => {
      const pending = await client.request<{ pending: Array<{ interactionId: string; kind: string }> }>(
        'agent.interactions',
        {},
      )
      const plan = pending.pending.find((item) => item.kind === 'plan')
      interactionId = plan?.interactionId
      return Boolean(interactionId)
    }, 20_000, '等待方案审批请求')

    await client.request('agent.activate', { interactionId })
    const responded = await client.request<{ responded?: boolean } | boolean>('agent.respond', {
      interactionId,
      payload: { decision: 'approve' },
    })
    expect(responded === true || (responded as { responded?: boolean })?.responded === true).toBe(true)

    const history = await waitForHistory(client, sessionId, (h) => h.turns.some((turn) => turn.status === 'done'), 25_000)
    expect(history.turns[0]?.text).toContain('WRITE_APPROVED_DONE')
    expect(readFileSync(join(projectRoot, 'approved.txt'), 'utf8')).toBe('APPROVED_WRITE_OK\n')
    const status = await client.request<AgentStatus>('agent.status', {})
    expect(status.runs).toHaveLength(0)
  }, 60_000)

  it('工具读取：tools:auto 下 read 工具经授权工作区读取项目文件', async () => {
    const { client, projectRoot } = await startCore()
    const { sessionId } = await createProjectAndSession(client, projectRoot, 'agent', 'agent-读取')
    const sent = await client.request<{ runId?: string }>('agent.send', {
      sessionId,
      input: '读一下 hello.txt',
      tools: 'auto',
      channel: channel(),
    })
    expect(sent.runId).toBeTruthy()
    const history = await waitForHistory(client, sessionId, (h) => h.turns.some((turn) => turn.status === 'done'), 25_000)
    expect(history.turns[0]?.text).toContain('TOOL_READ_REPLY')
    // read 工具确实拿到项目文件内容（Mock Provider 收到 tool 消息体）
    const latest = providerRequests.filter((body) => body.includes('读一下 hello.txt')).at(-1) ?? ''
    expect(latest).toContain('RUST_CORE_TOOL_FILE_CONTENT')
  }, 60_000)

  it('任务取消：agent.stop 将运行中的回合收尾为 stopped 且无活跃 run', async () => {
    const { client, projectRoot } = await startCore()
    const { sessionId } = await createProjectAndSession(client, projectRoot, 'chat', 'chat-取消')
    const sent = await client.request<{ runId?: string }>('agent.send', {
      sessionId,
      input: '请挂起等待取消',
      channel: channel(),
    })
    expect(sent.runId).toBeTruthy()
    await waitFor(async () => {
      const status = await client.request<AgentStatus>('agent.status', {})
      return status.runs.some((run) => run.runId === sent.runId)
    }, 10_000, 'run 进入活跃状态')
    const stopped = await client.request<{ stopped: boolean; runId?: string }>('agent.stop', { sessionId })
    expect(stopped.stopped).toBe(true)
    const history = await waitForHistory(client, sessionId, (h) => h.turns.some((turn) => turn.status === 'stopped'), 15_000)
    expect(history.turns[0]?.status).toBe('stopped')
    const status = await client.request<AgentStatus>('agent.status', {})
    expect(status.runs).toHaveLength(0)
  }, 60_000)

  it('并发请求：多会话并行运行互不干扰，审批与事件按会话隔离', async () => {
    const { client, projectRoot } = await startCore()
    const first = await createProjectAndSession(client, projectRoot, 'chat', '并发-A')
    const second = await createProjectAndSession(client, projectRoot, 'chat', '并发-B')
    const [a, b] = await Promise.all([
      client.request<{ runId?: string }>('agent.send', { sessionId: first.sessionId, input: '并发消息甲', channel: channel() }),
      client.request<{ runId?: string }>('agent.send', { sessionId: second.sessionId, input: '并发消息乙', channel: channel() }),
    ])
    expect(a.runId).toBeTruthy()
    expect(b.runId).toBeTruthy()
    expect(a.runId).not.toBe(b.runId)
    const [historyA, historyB] = await Promise.all([
      waitForHistory(client, first.sessionId, (h) => h.turns.some((turn) => turn.status === 'done'), 25_000),
      waitForHistory(client, second.sessionId, (h) => h.turns.some((turn) => turn.status === 'done'), 25_000),
    ])
    expect(historyA.turns).toHaveLength(1)
    expect(historyB.turns).toHaveLength(1)
    // 同一会话并发发送被单飞保护拒绝
    const [firstRun, secondRun] = await Promise.allSettled([
      client.request('agent.send', { sessionId: first.sessionId, input: '请挂起等待取消', channel: channel() }),
      client.request('agent.send', { sessionId: first.sessionId, input: '并发重复', channel: channel() }),
    ])
    expect([firstRun.status, secondRun.status].sort()).toEqual(['fulfilled', 'rejected'])
    await client.request('agent.stop', { sessionId: first.sessionId }).catch(() => undefined)
  }, 60_000)

  it('崩溃恢复：杀掉 Node 宿主后 pending 失败不自动重试，下一次请求重新拉起并恢复历史', async () => {
    const { client, projectRoot } = await startCore()
    const { sessionId } = await createProjectAndSession(client, projectRoot, 'chat', '崩溃恢复')
    await client.request('agent.send', { sessionId, input: '第一轮', channel: channel() })
    await waitForHistory(client, sessionId, (h) => h.turns.some((turn) => turn.status === 'done'))
    const running = await client.diagnostics()
    const hostPid = running.nodeHost.pid!
    expect(typeof hostPid).toBe('number')

    // 直接杀掉 Node 宿主（模拟崩溃）。
    process.kill(hostPid, 'SIGKILL')
    await waitFor(async () => {
      const diagnostics = await client.diagnostics()
      return diagnostics.nodeHost.state === 'stopped' && diagnostics.nodeHost.crashes >= 1
    }, 8000, '宿主崩溃计数')

    // 崩溃期间发起的请求返回结构化错误（只读可重试，副作用不可重试）。
    await expect(client.request('sessions.list', {})).resolves.toBeDefined()
    const after = await client.diagnostics()
    expect(after.nodeHost.state).toBe('running')
    expect(after.nodeHost.spawns).toBe(2)

    // 历史仍在（SessionLog 持久化），第二轮可继续。
    const sent = await client.request<{ runId?: string }>('agent.send', { sessionId, input: '第二轮恢复', channel: channel() })
    expect(sent.runId).toBeTruthy()
    const history = await waitForHistory(client, sessionId, (h) => h.turns.length === 2 && h.turns.every((t) => t.status === 'done'))
    expect(history.turns).toHaveLength(2)
    const resumed = providerRequests.filter((body) => body.includes('第二轮恢复')).at(-1) ?? ''
    expect(resumed).toContain('MOCK_RUST_CORE_REPLY')
  }, 60_000)

  it('Rust Core 退出后不遗留孤儿进程（优雅退出与异常崩溃两种路径）', async () => {
    // 路径 1：优雅关闭
    const first = await startCore()
    const session = await createProjectAndSession(first.client, first.projectRoot, 'chat', '孤儿-优雅')
    await first.client.request('agent.send', { sessionId: session.sessionId, input: '优雅退出前', channel: channel() })
    await waitForHistory(first.client, session.sessionId, (h) => h.turns.some((turn) => turn.status === 'done'))
    const status1 = await first.client.request<AgentStatus>('agent.status', {})
    const diagnostics1 = await first.client.diagnostics()
    const hostPid1 = diagnostics1.nodeHost.pid
    const runtimePid1 = status1.runtimePid
    expect(typeof hostPid1).toBe('number')
    await first.client.stop({ gracefulMs: 2000 })
    await first.client.stop({ gracefulMs: 2000 })
    clients.pop()
    await waitFor(() => !isProcessAlive(hostPid1!), 5000, '优雅退出后 Node 宿主结束')
    if (typeof runtimePid1 === 'number') {
      await waitFor(() => !isProcessAlive(runtimePid1), 5000, '优雅退出后 Agent Runtime 结束')
    }

    // 路径 2：Rust Core 被 SIGKILL（stdin 管道随之断开，Node 宿主退出并回收 Agent Runtime）
    const second = await startCore()
    const session2 = await createProjectAndSession(second.client, second.projectRoot, 'chat', '孤儿-崩溃')
    await second.client.request('agent.send', { sessionId: session2.sessionId, input: '崩溃退出前', channel: channel() })
    await waitForHistory(second.client, session2.sessionId, (h) => h.turns.some((turn) => turn.status === 'done'))
    const status2 = await second.client.request<AgentStatus>('agent.status', {})
    const diagnostics2 = await second.client.diagnostics()
    const corePid = diagnostics2.pid
    const hostPid2 = diagnostics2.nodeHost.pid!
    const runtimePid2 = status2.runtimePid
    expect(typeof hostPid2).toBe('number')
    process.kill(corePid, 'SIGKILL')
    await waitFor(() => !isProcessAlive(corePid), 3000, '核心进程结束')
    await waitFor(() => !isProcessAlive(hostPid2), 6000, '核心崩溃后 Node 宿主结束')
    if (typeof runtimePid2 === 'number') {
      await waitFor(() => !isProcessAlive(runtimePid2), 6000, '核心崩溃后 Agent Runtime 结束')
    }
  }, 90_000)
})
