import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostRequest, RuntimeEvent, RuntimePayloadMap } from '@nioma/protocol'
import { CoreApp } from './core-app'
import type { AgentRuntimeLike } from './agent-service'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

interface FakeRuntime {
  emit(event: RuntimeEvent): void
  hostRequest(request: HostRequest): Promise<unknown>
  exit(activeRuns: Array<{ runId: string; sessionId: string }>): void
  cancelSession: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  startRun: ReturnType<typeof vi.fn>
  lastStartRun?: RuntimePayloadMap['startRun']
  onEvent(handler: (event: RuntimeEvent) => void): void
  onHostRequest(handler: (request: HostRequest) => Promise<unknown>): void
  onExit(handler: (activeRuns: Array<{ runId: string; sessionId: string }>) => void): void
  getContext: ReturnType<typeof vi.fn>
  compactContext: ReturnType<typeof vi.fn>
}

function createFakeRuntime(): FakeRuntime {
  let eventHandler: ((event: RuntimeEvent) => void) | null = null
  let hostHandler: ((request: HostRequest) => Promise<unknown>) | null = null
  let exitHandler: ((activeRuns: Array<{ runId: string; sessionId: string }>) => void) | null = null
  let counter = 0
  const runtime = {
    lastStartRun: undefined as RuntimePayloadMap['startRun'] | undefined,
    startRun: vi.fn(async (input: RuntimePayloadMap['startRun']) => {
      runtime.lastStartRun = input
      counter += 1
      return { runId: `run-${counter}` }
    }),
    cancelSession: vi.fn(async (_sessionId: string) => runtime.lastStartRun ? `run-${counter}` : null),
    onEvent: (handler: (event: RuntimeEvent) => void) => { eventHandler = handler },
    onHostRequest: (handler: (request: HostRequest) => Promise<unknown>) => { hostHandler = handler },
    onExit: (handler: (activeRuns: Array<{ runId: string; sessionId: string }>) => void) => { exitHandler = handler },
    stop: vi.fn(async () => undefined),
    getContext: vi.fn(async () => ({ context: { tokens: 128 } })),
    compactContext: vi.fn(async () => ({ accepted: true })),
    emit: (event: RuntimeEvent) => { eventHandler?.(event) },
    hostRequest: (request: HostRequest) => {
      if (!hostHandler) throw new Error('host handler not registered')
      return hostHandler(request)
    },
    exit: (activeRuns: Array<{ runId: string; sessionId: string }>) => { exitHandler?.(activeRuns) },
  } as unknown as FakeRuntime
  return runtime
}

async function setup(agentRuntime: FakeRuntime) {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-headless-agent-service-'))
  const projectRoot = join(tempDir, 'project')
  mkdirSync(projectRoot)
  const app = new CoreApp({ configDir: tempDir, agentRuntime: agentRuntime as unknown as AgentRuntimeLike })
  const project = (await app.dispatch('projects.add', { name: 'Demo', root: projectRoot })) as { id: string; root: string }
  const session = (await app.dispatch('sessions.create', {
    projectId: project.id,
    title: 'Headless Agent',
    mode: 'chat',
  })) as { id: string }
  return { app, project, session }
}

const channel = {
  provider: 'openai',
  baseUrl: 'http://127.0.0.1:1/v1',
  modelId: 'mock-model',
  apiKey: 'test-key',
}

describe('HeadlessAgentService', () => {
  it('runs a tool-less chat turn, persists history and emits events', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    const events: Array<{ method: string; params: unknown }> = []
    app.events.subscribe((event) => events.push({ method: event.method, params: event.params }))

    const sent = (await app.dispatch('agent.send', {
      sessionId: session.id,
      input: '你好 Headless Agent',
      channel,
    })) as { runId: string }
    expect(sent.runId).toBe('run-1')
    expect(runtime.lastStartRun).toMatchObject({
      sessionId: session.id,
      input: '你好 Headless Agent',
      mode: 'chat',
      tools: 'off',
      grants: [],
      mcp: { mode: 'off', servers: [] },
      channel,
    })
    expect(await app.dispatch('agent.status', {})).toEqual({
      enabled: true,
      runs: [expect.objectContaining({ sessionId: session.id, runId: 'run-1', modelId: 'mock-model' })],
    })
    await expect(app.dispatch('agent.send', { sessionId: session.id, input: 'again', channel }))
      .rejects.toThrow('该会话已有运行中的任务')

    runtime.emit({
      kind: 'event',
      type: 'run.delta',
      runId: 'run-1',
      sessionId: session.id,
      delta: { text: '你好' },
    } as RuntimeEvent)
    runtime.emit({
      kind: 'event',
      type: 'run.finished',
      runId: 'run-1',
      sessionId: session.id,
      status: 'done',
      text: 'Headless 回复',
      changes: [],
      outcome: {
        toolFailureCount: 0,
        unresolvedFailures: 0,
        unresolvedTools: [],
        unresolvedDetails: [],
        verification: 'not-run',
      },
    } as RuntimeEvent)

    const history = (await app.dispatch('sessions.history', { sessionId: session.id, limit: 10 })) as {
      turns: Array<{ id: string; text: string; status: string; input: string }>
    }
    expect(history.turns).toHaveLength(1)
    expect(history.turns[0]).toMatchObject({ id: 'run-1', text: 'Headless 回复', status: 'done', input: '你好 Headless Agent' })
    expect(events.map((event) => event.method)).toEqual(expect.arrayContaining(['agent.started', 'agent.event', 'agent.finished']))
    expect(await app.dispatch('agent.status', {})).toEqual({ enabled: true, runs: [] })
    await app.dispose()
    expect(runtime.stop).toHaveBeenCalled()
  })

  it('stops an active run and wires HostRequest to the headless allowlist', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    await app.dispatch('agent.send', { sessionId: session.id, input: '执行中', channel })

    const memory = await runtime.hostRequest({
      kind: 'request',
      id: 'req-1',
      method: 'memoryList',
      payload: { sessionId: session.id },
    } as HostRequest) as { items: unknown[] }
    expect(Array.isArray(memory.items)).toBe(true)
    await expect(runtime.hostRequest({
      kind: 'request',
      id: 'req-2',
      method: 'pageOpen',
      payload: { sessionId: session.id, url: 'https://example.com' },
    } as HostRequest)).rejects.toThrow(/Headless 模式暂不支持 Host 方法/)

    const stopped = await app.dispatch('agent.stop', { sessionId: session.id })
    expect(stopped).toMatchObject({ stopped: true, runId: 'run-1' })
    expect(runtime.cancelSession).toHaveBeenCalledWith(session.id)
    runtime.emit({
      kind: 'event',
      type: 'run.finished',
      runId: 'run-1',
      sessionId: session.id,
      status: 'stopped',
      text: '',
      changes: [],
    } as RuntimeEvent)
    const history = (await app.dispatch('sessions.history', { sessionId: session.id, limit: 10 })) as {
      turns: Array<{ status: string }>
    }
    expect(history.turns[0]?.status).toBe('stopped')
  })

  it('marks active turns failed on runtime exit', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    await app.dispatch('agent.send', { sessionId: session.id, input: '会崩溃', channel })
    runtime.exit([{ runId: 'run-1', sessionId: session.id }])
    const history = (await app.dispatch('sessions.history', { sessionId: session.id, limit: 10 })) as {
      turns: Array<{ status: string }>
    }
    expect(history.turns[0]?.status).toBe('failed')
    expect(await app.dispatch('agent.status', {})).toEqual({ enabled: true, runs: [] })
  })
  it('surfaces pending approval interactions and resolves them through agent.* RPC', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    const operations: string[] = []
    app.events.subscribe((event) => {
      const first = event.params as { type?: string }
      if (first && typeof first.type === 'string') operations.push(first.type)
    })
    const approvalPromise = runtime.hostRequest({
      kind: 'request',
      id: 'req-approval-1',
      method: 'approval',
      payload: {
        sessionId: session.id,
        runId: 'run-approval',
        toolName: 'bash',
        command: 'rm -rf /tmp/example',
        cwd: '/tmp',
        signature: 'sig-approval',
        rule: { id: 'danger', title: '危险命令', reason: '删除目录' },
        preview: ['删除 /tmp/example'],
        timeoutMs: 5000,
      },
    } as unknown as HostRequest)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const pending = (await app.dispatch('agent.interactions', {})) as {
      pending: Array<{ interactionId: string; kind: string }>
    }
    expect(pending.pending).toHaveLength(1)
    expect(pending.pending[0]?.kind).toBe('approval')
    const interactionId = pending.pending[0]!.interactionId
    const activated = (await app.dispatch('agent.activate', { interactionId })) as {
      activeId?: string
    }
    expect(activated.activeId).toBe(interactionId)
    expect(await app.dispatch('agent.respond', { interactionId, payload: { decision: 'once' } })).toBe(true)
    await expect(approvalPromise).resolves.toMatchObject({ decision: 'once', source: 'user' })
    expect(operations).toEqual(expect.arrayContaining(['interaction.requested', 'interaction.resolved']))
    expect(await app.dispatch('agent.interactions', {})).toEqual({ pending: [] })
  })

  it('enables project tools explicitly with workspace grants and plan approval', async () => {
    const runtime = createFakeRuntime()
    const { app, project } = await setup(runtime)
    const agentSession = (await app.dispatch('sessions.create', {
      projectId: project.id,
      title: 'Agent 工具会话',
      mode: 'agent',
    })) as { id: string }
    await expect(app.dispatch('agent.send', {
      sessionId: agentSession.id,
      input: '列出文件',
      channel,
      tools: 'auto',
    })).resolves.toMatchObject({ runId: 'run-1' })
    expect(runtime.lastStartRun).toMatchObject({
      sessionId: agentSession.id,
      mode: 'agent',
      scope: 'project',
      tools: 'auto',
      planApproval: true,
      mcp: { mode: 'off', servers: [] },
    })
    expect(runtime.lastStartRun?.grants?.[0]).toMatchObject({
      root: expect.any(String),
      mode: 'write',
      source: 'project',
    })
    expect(Array.isArray(runtime.lastStartRun?.context?.todos)).toBe(true)
    expect(Array.isArray(runtime.lastStartRun?.context?.tasks)).toBe(true)
  })

  it('rejects enabling tools on a chat session', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    await expect(app.dispatch('agent.send', {
      sessionId: session.id,
      input: '不能带工具',
      channel,
      tools: 'auto',
    })).rejects.toThrow('Chat 会话不能启用工具')
    expect(runtime.startRun).not.toHaveBeenCalled()
  })

  it('exposes agent.context and agent.compact endpoints', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    expect(await app.dispatch('agent.context', { sessionId: session.id, channel })).toEqual({
      context: { tokens: 128 },
    })
    expect(await app.dispatch('agent.compact', { sessionId: session.id, channel })).toEqual({ accepted: true })
    expect(runtime.getContext).toHaveBeenCalledWith({ sessionId: session.id, channel })
    expect(runtime.compactContext).toHaveBeenCalledWith({ sessionId: session.id, channel })
    await expect(app.dispatch('agent.context', { sessionId: 'missing', channel })).rejects.toThrow('会话不存在')
  })

  it('rejects concurrent sends for the same session while the first startRun is pending', async () => {
    const runtime = createFakeRuntime()
    const { app, session } = await setup(runtime)
    const [first, second] = await Promise.allSettled([
      app.dispatch('agent.send', { sessionId: session.id, input: '并发一', channel }),
      app.dispatch('agent.send', { sessionId: session.id, input: '并发二', channel }),
    ])
    const statuses = [first.status, second.status].sort()
    expect(statuses).toEqual(['fulfilled', 'rejected'])
    const rejected = first.status === 'rejected' ? first : second
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ message: '该会话已有运行中的任务' })
    expect(runtime.startRun).toHaveBeenCalledTimes(1)
    const active = (await app.dispatch('agent.status', {})) as { runs: unknown[] }
    expect(active.runs).toHaveLength(1)
  })

})
