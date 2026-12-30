import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WORKER_CONFIG,
  type ApprovalAnswer,
  type InteractionRequest,
  type RuntimePayloadMap,
  type WorkerConfig,
} from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import type { ChannelService } from '../channel-service'
import { GitService } from '../git-service'
import { MemoryStore } from '../memory-store'
import { ProjectSessionStore } from '../project-session-store'
import { SessionLog } from '../session-log'
import { SkillStore } from '../skill-store'
import { WorkerAuth } from './worker-auth'
import { WorkerConfigStore } from './worker-config-store'
import { WorkerEventStore } from './worker-events'
import { WorkerMcpServer } from './worker-mcp-server'
import { WorkerService, type WorkerInteractions } from './worker-service'
import { WorkerTaskStore } from './worker-task-store'

let dir: string | null = null
afterEach(() => {
  vi.useRealTimers()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

async function rpc(address: string, token: string, body: unknown) {
  const response = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, json: JSON.parse(text) as any }
}

async function setup(overrides: Partial<WorkerConfig> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-worker-v2-'))
  const root = join(dir, 'proj')
  mkdirSync(root)
  const projectStore = new ProjectSessionStore(join(dir, 'projects.json'))
  const project = projectStore.createProject({ name: 'demo', root })
  const configStore = new WorkerConfigStore(join(dir, 'worker-config.json'))
  configStore.saveConfig({
    ...DEFAULT_WORKER_CONFIG,
    enabled: true,
    allowedProjectIds: [project.id],
    ...overrides,
  })
  const taskStore = new WorkerTaskStore(join(dir, 'worker-tasks.json'))
  const auth = new WorkerAuth(new MemorySecretStore())
  const sessionLog = new SessionLog(join(dir, 'sessions'))
  const memoryStore = new MemoryStore(join(dir, 'memory.json'))
  const skillStore = new SkillStore({
    skillsDir: join(dir, 'skills'),
    usagePath: join(dir, 'skill-usage.jsonl'),
    indexPath: join(dir, 'skills-index.json'),
  })
  const channelService = {
    list: () => [
      { id: 'ch1', label: '测试渠道', provider: 'deepseek', models: ['m1', 'm2'], hasApiKey: true },
    ],
    getTarget: (id: string) =>
      id === 'ch1'
        ? { provider: 'deepseek', baseUrl: 'https://example.test', models: ['m1', 'm2'], apiKey: 'k' }
        : null,
  } as unknown as ChannelService
  let seq = 0
  const runs: Array<{ runId: string; sessionId: string; input: string; payload: RuntimePayloadMap['startRun'] }> = []
  const cancelled: string[] = []
  const runtime = {
    startRun: async (payload: RuntimePayloadMap['startRun']) => {
      const runId = `run-${++seq}`
      runs.push({ runId, sessionId: payload.sessionId, input: payload.input, payload })
      return { runId }
    },
    cancelRun: async (runId: string) => {
      cancelled.push(runId)
    },
  }
  const pending: InteractionRequest[] = []
  const responses: Array<{ id: string; payload: unknown; source?: string }> = []
  let approvalAnswer: ApprovalAnswer = { decision: 'once', source: 'user' }
  const interactions: WorkerInteractions = {
    isAutoMode: () => false,
    setAutoMode: () => true,
    listPending: () => pending.map((item) => structuredClone(item)),
    respond: (id, payload, source) => {
      const index = pending.findIndex((item) => item.interactionId === id)
      if (index < 0) return false
      pending.splice(index, 1)
      responses.push({ id, payload, ...(source ? { source } : {}) })
      return true
    },
    requestExternalApproval: async () => approvalAnswer,
  }
  const events = new WorkerEventStore(join(dir, 'worker-events.json'))
  const service = new WorkerService({
    configStore,
    tasks: taskStore,
    auth,
    store: projectStore,
    channelService,
    sessionLog,
    memoryStore,
    skillStore,
    runtime,
    interactions,
    events,
    git: new GitService(),
  })
  const server = new WorkerMcpServer(service, '0.0.0-v2')
  await server.start(0)
  const address = server.status().address
  const created = service.createClient('codex', 'V2 客户端')
  return {
    root,
    dir,
    project,
    projectStore,
    configStore,
    taskStore,
    sessionLog,
    service,
    server,
    address,
    client: created.client,
    token: created.token,
    runs,
    cancelled,
    pending,
    responses,
    events,
    setApproval: (answer: ApprovalAnswer) => {
      approvalAnswer = answer
    },
    baseInput: { projectId: project.id, title: '任务', description: '实现功能' },
  }
}

function finish(
  run: { runId: string; sessionId: string },
  text = '完成',
  status: 'done' | 'failed' | 'stopped' = 'done',
) {
  return {
    kind: 'event' as const,
    type: 'run.finished' as const,
    runId: run.runId,
    sessionId: run.sessionId,
    status,
    text,
    changes: [],
    steps: [],
  }
}

describe('Worker V2 permissions and tools discovery', () => {
  it('filters tools by capability and re-checks on execution', async () => {
    const ctx = await setup()
    try {
      const list = await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      const names = list.json.result.tools.map((tool: { name: string }) => tool.name)
      expect(names).toContain('create_task')
      expect(names).not.toContain('read_file')
      expect(names).not.toContain('list_sessions')

      const denied = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { projectId: ctx.project.id, path: 'a.txt' } },
      })
      expect(denied.json.result.isError).toBe(true)
      expect(denied.json.result.content[0].text).toContain('WORKER_PERMISSION_DENIED')

      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'task.create', 'task.observe', 'file.read', 'session.read'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)?.token
      expect(token).toBeTruthy()
      const reloaded = await rpc(ctx.address, token!, { jsonrpc: '2.0', id: 3, method: 'tools/list' })
      const next = reloaded.json.result.tools.map((tool: { name: string }) => tool.name)
      expect(next).toContain('read_file')
      expect(next).toContain('list_sessions')
      expect(next).not.toContain('write_file')
    } finally {
      await ctx.server.stop()
    }
  })

  it('isolates project scope between clients', async () => {
    const ctx = await setup()
    try {
      const second = ctx.service.createClient('claude-code', '受限制客户端')
      ctx.service.updateClientPermissions(second.client.id, {
        permissions: ['task.read', 'file.read'],
        projectIds: ['other-project'],
      })
      const result = await rpc(ctx.address, second.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_files', arguments: { projectId: ctx.project.id } },
      })
      expect(result.json.result.isError).toBe(true)
      expect(result.json.result.content[0].text).toContain('WORKER_PROJECT_NOT_ALLOWED')
    } finally {
      await ctx.server.stop()
    }
  })
})

describe('Worker V2 events, waiting, and SSE', () => {
  it('emits redacted events with cursors and supports wait_task', async () => {
    const ctx = await setup()
    try {
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, ctx.token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result.structuredContent
      const pending = await invoke('create_task', { ...ctx.baseInput, waitSeconds: 0 })
      const run = ctx.runs[0]!
      ctx.service.handleRunEvent({
        kind: 'event',
        type: 'run.delta',
        runId: run.runId,
        sessionId: run.sessionId,
        seq: 1,
        delta: { type: 'thinking', text: '隐藏推理不应出现' },
      })
      ctx.service.handleRunEvent({
        kind: 'event',
        type: 'run.delta',
        runId: run.runId,
        sessionId: run.sessionId,
        seq: 2,
        delta: { type: 'text', text: '公开回复' },
      })
      ctx.service.handleRunEvent({
        kind: 'event',
        type: 'run.tool',
        runId: run.runId,
        sessionId: run.sessionId,
        step: { id: 't1', name: 'bash', input: { command: 'echo sk-secret-token-123456' }, status: 'running' },
      })
      const waiting = invoke('wait_task', { taskId: pending.taskId, waitSeconds: 1 })
      setTimeout(() => ctx.service.settleRun(finish(run, '最终回复')), 50)
      const final = await waiting
      expect(final.status).toBe('completed')
      expect(final.summary).toBe('最终回复')

      const page = await invoke('get_task_events', { taskId: pending.taskId, after: 0 })
      const types = page.events.map((event: { type: string }) => event.type)
      expect(types).toContain('message.delta')
      expect(types).toContain('tool.call')
      expect(types).toContain('task.finished')
      expect(JSON.stringify(page)).not.toContain('隐藏推理')
      expect(JSON.stringify(page)).not.toContain('sk-secret-token-123456')

      const cursor = page.nextCursor as number
      const tail = await invoke('watch_task', { taskId: pending.taskId, after: cursor, waitSeconds: 0 })
      expect(tail.events).toEqual([])
      expect(tail.nextCursor).toBe(cursor)

      // SSE 断线重连：Last-Event-ID 之后补读遗漏事件。
      const controller = new AbortController()
      const response = await fetch(`${ctx.address}?taskId=${pending.taskId}`, {
        headers: {
          authorization: `Bearer ${ctx.token}`,
          accept: 'text/event-stream',
          'last-event-id': '0',
        },
        signal: controller.signal,
      })
      expect(response.status).toBe(200)
      const reader = response.body!.getReader()
      let text = ''
      const deadline = Date.now() + 2000
      while (!text.includes('task.finished') && Date.now() < deadline) {
        const chunk = await reader.read()
        if (chunk.done) break
        text += new TextDecoder().decode(chunk.value)
      }
      expect(text).toContain('message.delta')
      expect(text).toContain('task.finished')
      expect(text).not.toContain('隐藏推理')
      controller.abort()
      await reader.cancel().catch(() => undefined)
    } finally {
      await ctx.server.stop()
    }
  })

  it('bounds event buffer per task', async () => {
    const store = new WorkerEventStore(null)
    for (let i = 0; i < 700; i += 1) {
      store.append({
        taskId: 't1',
        sessionId: 's1',
        runId: 'r1',
        attempt: 1,
        type: 'task.progress',
        payload: { i },
      })
    }
    const page = store.page({ taskId: 't1', after: 0, limit: 500 })
    expect(page.events.length).toBe(500)
    expect(page.hasMore).toBe(false)
    expect(store.page({ taskId: 't1', after: 0, limit: 1 }).latestSequence).toBe(700)
  })
})

describe('Worker V2 pause and resume', () => {
  it('pauses queued tasks immediately and resumes into the same session', async () => {
    const ctx = await setup()
    try {
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, ctx.token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result.structuredContent
      const first = await invoke('create_task', { ...ctx.baseInput, waitSeconds: 0 })
      const task = await invoke('create_task', {
        ...ctx.baseInput,
        title: '排队任务',
        waitSeconds: 0,
      })
      expect(task.status).toBe('queued')
      const paused = await invoke('pause_task', { taskId: task.taskId })
      expect(paused.status).toBe('paused')
      const checkpoint = await invoke('get_task_checkpoint', { taskId: task.taskId })
      expect(checkpoint.hasCheckpoint).toBe(true)
      // 运行中的第一个任务结束后，恢复第二个任务进入执行。
      ctx.service.settleRun(finish(ctx.runs[0]!, '第一个完成'))
      const resumed = await invoke('resume_task', { taskId: task.taskId })
      expect(['running', 'queued', 'resuming']).toContain(resumed.status)
      expect(ctx.runs).toHaveLength(2)
      expect(ctx.service.getTask(task.taskId).sessionId).toBeDefined()
      expect(first.taskId).not.toBe(task.taskId)
    } finally {
      await ctx.server.stop()
    }
  })

  it('pauses running task only at safe boundary and keeps checkpoint for resume', async () => {
    const ctx = await setup()
    try {
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'task.create', 'task.control', 'task.observe'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result.structuredContent
      const created = await invoke('create_task', { ...ctx.baseInput, waitSeconds: 0 })
      const run = ctx.runs[0]!
      const pausing = await invoke('pause_task', { taskId: created.taskId })
      expect(pausing.status).toBe('pausing')
      ctx.service.settleRun(finish(run, '阶段性完成', 'stopped'))
      const paused = ctx.service.getTask(created.taskId)
      expect(paused.status).toBe('paused')
      expect(paused.checkpoint?.summary).toContain('阶段性完成')
      expect(paused.sessionId).toBe(run.sessionId)

      const resumed = await invoke('resume_task', { taskId: created.taskId, waitSeconds: 0 })
      expect(ctx.runs).toHaveLength(2)
      expect(ctx.runs[1]!.sessionId).toBe(run.sessionId)
      expect(ctx.runs[1]!.input).toContain('暂停')
      expect(resumed.attempt).toBe(1)
    } finally {
      await ctx.server.stop()
    }
  })
})

describe('Worker V2 sessions, interactions, models, files, commands, git', () => {
  it('reads session history and continues a session', async () => {
    const ctx = await setup()
    try {
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'task.create', 'task.control', 'session.read', 'session.continue', 'task.observe'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result.structuredContent
      const created = await invoke('create_task', { ...ctx.baseInput, waitSeconds: 0 })
      const run = ctx.runs[0]!
      ctx.sessionLog.appendTurnEnd(run.sessionId, {
        id: run.runId,
        text: '完整回复',
        status: 'done',
        changes: [],
      })
      ctx.service.settleRun(finish(run, '完整回复'))
      const history = await invoke('get_session_history', { sessionId: run.sessionId })
      expect(history.turns).toHaveLength(1)
      const turn = await invoke('get_turn', { sessionId: run.sessionId, runId: run.runId, offset: 0, limit: 2 })
      expect(turn.reply.text).toBe('完整')
      expect(turn.reply.nextOffset).toBe(2)
      const messages = await invoke('get_session_messages', { sessionId: run.sessionId })
      expect(messages.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant'])
      const continued = await invoke('continue_session', {
        sessionId: run.sessionId,
        content: '继续优化',
        waitSeconds: 0,
      })
      expect(continued.sessionId).toBe(run.sessionId)
      expect(ctx.runs).toHaveLength(2)
      expect(ctx.runs[1]!.input).toContain('继续优化')
    } finally {
      await ctx.server.stop()
    }
  })

  it('handles remote interactions once and rejects duplicates or cross-task answers', async () => {
    const ctx = await setup()
    try {
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'task.create', 'interaction.answer', 'interaction.approve'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result
      const created = await invoke('create_task', { ...ctx.baseInput, waitSeconds: 0 })
      const run = ctx.runs[0]!
      ctx.pending.push({
        interactionId: 'int-1',
        kind: 'approval',
        approval: {
          sessionId: run.sessionId,
          runId: run.runId,
          toolName: 'bash',
          command: 'rm -rf dist',
          cwd: ctx.root,
          signature: 'sig',
          rule: { id: 'r', title: '删除', reason: 'x' },
          preview: [],
          timeoutMs: 60_000,
        },
      })
      ctx.service.handleRunEvent({
        kind: 'event',
        type: 'interaction.requested',
        runId: run.runId,
        sessionId: run.sessionId,
        interaction: ctx.pending[0]!,
      })
      const list = await invoke('list_pending_interactions', { taskId: created.structuredContent.taskId })
      expect(list.structuredContent.interactions).toHaveLength(1)
      const approved = await invoke('approve_action', {
        interactionId: 'int-1',
        taskId: created.structuredContent.taskId,
      })
      expect(approved.structuredContent.status).toBe('resolved')
      expect(ctx.responses).toHaveLength(1)
      expect(ctx.responses[0]?.source).toBe('controller')

      const duplicate = await invoke('approve_action', { interactionId: 'int-1' })
      expect(duplicate.isError).toBe(true)
      expect(duplicate.content[0].text).toContain('WORKER_INTERACTION_INVALID')

      ctx.pending.push({
        interactionId: 'int-2',
        kind: 'ask_user',
        askUser: {
          sessionId: run.sessionId,
          runId: run.runId,
          questions: [{ id: 'q1', header: '确认', question: '选哪个？', options: [{ label: 'A' }] }],
          timeoutMs: 60_000,
        },
      })
      const wrongKind = await invoke('approve_action', { interactionId: 'int-2' })
      expect(wrongKind.isError).toBe(true)
      const answered = await invoke('answer_question', { interactionId: 'int-2', answers: [['A']] })
      expect(answered.structuredContent.status).toBe('resolved')
      expect(ctx.responses.at(-1)?.payload).toEqual({ answers: [['A']] })
    } finally {
      await ctx.server.stop()
    }
  })

  it('lists channels/models without secrets and validates create_task selection', async () => {
    const ctx = await setup()
    try {
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'task.create', 'model.read'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result
      const channels = await invoke('list_channels', {})
      expect(channels.structuredContent.channels[0].available).toBe(true)
      expect(JSON.stringify(channels)).not.toContain('"k"')
      const models = await invoke('list_models', {})
      expect(models.structuredContent.models.map((m: { modelId: string }) => m.modelId)).toEqual(['m1', 'm2'])
      const info = await invoke('get_model_info', { channelId: 'ch1', modelId: 'm2' })
      expect(info.structuredContent.modelId).toBe('m2')
      const bad = await invoke('create_task', {
        ...ctx.baseInput,
        channelId: 'ch1',
        modelId: 'nope',
        waitSeconds: 0,
      })
      expect(bad.isError).toBe(true)
      const good = await invoke('create_task', {
        ...ctx.baseInput,
        channelId: 'ch1',
        modelId: 'm2',
        waitSeconds: 0,
      })
      expect(good.isError).toBeUndefined()
    } finally {
      await ctx.server.stop()
    }
  })

  it('enforces direct tool switches, path boundaries, and approvals', async () => {
    const ctx = await setup()
    try {
      writeFileSync(join(ctx.root, 'a.txt'), 'hello\n')
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'file.read', 'file.write', 'file.delete', 'command.execute'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result
      const read = await invoke('read_file', { projectId: ctx.project.id, path: 'a.txt' })
      expect(read.structuredContent.content).toBe('hello\n')
      const escape = await invoke('read_file', { projectId: ctx.project.id, path: '../x' })
      expect(escape.isError).toBe(true)
      const disabled = await invoke('write_file', { projectId: ctx.project.id, path: 'a.txt', content: 'x' })
      expect(disabled.isError).toBe(true)
      expect(disabled.content[0].text).toContain('WORKER_TOOL_DISABLED')

      ctx.configStore.saveConfig({
        ...ctx.service.getConfig(),
        allowDirectFileWrite: true,
        allowDirectCommands: true,
      })
      const conflict = await invoke('write_file', {
        projectId: ctx.project.id,
        path: 'a.txt',
        content: 'x',
        expectedSha256: 'wrong',
      })
      expect(conflict.isError).toBe(true)
      const written = await invoke('write_file', {
        projectId: ctx.project.id,
        path: 'a.txt',
        content: 'world\n',
      })
      expect(written.structuredContent.sha256).toBeTruthy()
      expect(readFileSync(join(ctx.root, 'a.txt'), 'utf8')).toBe('world\n')
      const rolledBack = await invoke('rollback_file', {
        projectId: ctx.project.id,
        backupId: written.structuredContent.backupId,
      })
      expect(rolledBack.isError).toBeUndefined()
      expect(readFileSync(join(ctx.root, 'a.txt'), 'utf8')).toBe('hello\n')

      // 符号链接逃逸：指向项目外部的软链接不可读取。
      const outside = join(ctx.dir, 'outside.txt')
      writeFileSync(outside, 'secret-outside')
      symlinkSync(outside, join(ctx.root, 'link.txt'))
      const escaped = await invoke('read_file', { projectId: ctx.project.id, path: 'link.txt' })
      expect(escaped.isError).toBe(true)
      expect(escaped.content[0].text).toContain('WORKER_FORBIDDEN')

      // 破坏性操作：拒绝审批时被拦截。
      ctx.setApproval({ decision: 'deny', source: 'user' })
      const deniedDelete = await invoke('delete_file', { projectId: ctx.project.id, path: 'a.txt' })
      expect(deniedDelete.isError).toBe(true)
      expect(deniedDelete.content[0].text).toContain('WORKER_FORBIDDEN')

      const command = await invoke('execute_command', {
        projectId: ctx.project.id,
        command: 'echo nioma-ok',
        waitSeconds: 5,
      })
      expect(command.structuredContent.output).toContain('nioma-ok')
      expect(command.structuredContent.status).toBe('done')
    } finally {
      await ctx.server.stop()
    }
  })

  it('supports git status, stage, commit and rejects implicit commit-all', async () => {
    const ctx = await setup()
    try {
      execFileSync('git', ['init', '-q'], { cwd: ctx.root })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: ctx.root })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ctx.root })
      writeFileSync(join(ctx.root, 'a.txt'), 'one\n')
      ctx.service.updateClientPermissions(ctx.client.id, {
        permissions: ['task.read', 'git.read', 'git.write'],
      })
      const token = ctx.service.regenerateToken(ctx.client.id)!.token
      const invoke = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, token, {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        })).json.result
      const status = await invoke('git_status', { projectId: ctx.project.id })
      expect(status.structuredContent.files.length).toBeGreaterThan(0)
      const noPaths = await invoke('git_commit', {
        projectId: ctx.project.id,
        message: 'init',
        paths: [],
      })
      expect(noPaths.isError).toBe(true)
      const commit = await invoke('git_commit', {
        projectId: ctx.project.id,
        message: 'init',
        paths: ['a.txt'],
      })
      expect(commit.isError).toBeUndefined()
      const log = await invoke('git_log', { projectId: ctx.project.id, limit: 5 })
      expect(log.structuredContent[0].subject).toBe('init')
    } finally {
      await ctx.server.stop()
    }
  })
})
