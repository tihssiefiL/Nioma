import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_WORKER_CONFIG, WORKER_ACCESS_LOG_LIMIT, type RuntimePayloadMap, type WorkerAccessEntry } from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import type { ChannelService } from '../channel-service'
import { MemoryStore } from '../memory-store'
import { ProjectSessionStore } from '../project-session-store'
import { SessionLog } from '../session-log'
import { SkillStore } from '../skill-store'
import { WorkerAuth } from './worker-auth'
import { WorkerConfigStore } from './worker-config-store'
import { WorkerMcpServer } from './worker-mcp-server'
import { WorkerService } from './worker-service'
import { WorkerTaskStore } from './worker-task-store'

let dir: string | null = null
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

async function setup() {
  dir = mkdtempSync(join(tmpdir(), 'nioma-worker-mcp-'))
  const root = join(dir, 'proj')
  mkdirSync(root)
  const projectStore = new ProjectSessionStore(join(dir, 'projects.json'))
  const project = projectStore.createProject({ name: 'demo', root })
  const configStore = new WorkerConfigStore(join(dir, 'worker-config.json'))
  configStore.saveConfig({
    ...DEFAULT_WORKER_CONFIG,
    enabled: true,
    allowedProjectIds: [project.id],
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
    list: () => [{ id: 'ch1' }],
    getTarget: () => ({ provider: 'deepseek', baseUrl: 'https://example.test', models: ['m1'], apiKey: 'k' }),
  } as unknown as ChannelService
  const runtime = {
    startRun: async (_payload: RuntimePayloadMap['startRun']) => ({ runId: `run-${Math.random()}` }),
    cancelRun: async () => undefined,
  }
  const onAccess = vi.fn<(entries: WorkerAccessEntry[]) => void>()
  const service = new WorkerService({
    serverStatus: () => server.status(),
    configStore,
    tasks: taskStore,
    auth,
    store: projectStore,
    channelService,
    sessionLog,
    memoryStore,
    skillStore,
    runtime,
    interactions: {
      isAutoMode: () => false,
      setAutoMode: () => true,
    },
  })
  const server: WorkerMcpServer = new WorkerMcpServer(service, '0.0.0-test', onAccess)
  await server.start(0)
  const address = server.status().address
  const { client, token } = service.createClient('codex')
  return { project, service, sessionLog, server, address, client, token, onAccess }
}

async function rpc(
  address: string,
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> {
  const response = await fetch(address, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : null }
}

describe('WorkerMcpServer', () => {
  it('continues a timed-out wait without submitting a second task', async () => {
    const ctx = await setup()
    try {
      const invoke = async (params: unknown) =>
        (await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 9, method: 'tools/call', params }))
          .json.result.structuredContent
      const pending = await invoke({
        name: 'create_task',
        arguments: { projectId: ctx.project.id, title: '等待', description: '检查', waitSeconds: 1 },
      })
      expect(pending.status).toBe('running')
      const lookup = vi.spyOn(ctx.service, 'resolveExternalTask')
      const result = invoke(pending.nextCall)
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(pending.taskId, ''))
      ctx.service.settleRun({
        kind: 'event', type: 'run.finished', runId: pending.runId, sessionId: pending.sessionId,
        status: 'done', text: '已完成检查', changes: [], steps: [],
      })
      expect(await result).toMatchObject({ taskId: pending.taskId, status: 'completed', summary: '已完成检查' })
      expect(ctx.service.listTasks()).toHaveLength(1)
    } finally {
      await ctx.server.stop()
    }
  })

  it('rejects missing or invalid bearer tokens and foreign Host headers', async () => {
    const ctx = await setup()
    try {
      const noToken = await rpc(ctx.address, null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(noToken.status).toBe(401)
      const badToken = await rpc(ctx.address, 'not-a-token', { jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(badToken.status).toBe(401)
      expect(ctx.service.snapshot().accessLog).toEqual([
        { kind: 'auth', error: 'invalid_token', at: expect.any(Number), id: 2 },
        { kind: 'auth', error: 'missing_token', at: expect.any(Number), id: 1 },
      ])
      expect(ctx.service.snapshot().clients[0]?.lastUsedAt).toBeUndefined()
      // fetch 不允许覆盖 Host，用 node:http 发一个伪造 Host 的请求。
      const port = Number(new URL(ctx.address).port)
      const badHostStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port,
            path: '/mcp',
            method: 'POST',
            headers: {
              host: 'evil.example',
              'content-type': 'application/json',
              authorization: `Bearer ${ctx.token}`,
            },
          },
          (res) => {
            res.resume()
            resolve(res.statusCode ?? 0)
          },
        )
        req.on('error', reject)
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
      })
      expect(badHostStatus).toBe(403)
    } finally {
      await ctx.server.stop()
    }
  })

  it('bounds the in-memory log, never echoing untrusted methods, arguments or error details', async () => {
    const ctx = await setup()
    try {
      const send = (method: string, params?: unknown) =>
        rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 1, method, params })
      await send(ctx.token)
      await send('tools/call', { name: ctx.token })
      await send('tools/call', { name: 'get_task', arguments: { taskId: ctx.token } })
      await send('tools/call', {
        name: 'create_task',
        arguments: { projectId: ctx.token, title: 'private title', description: 'private prompt' },
      })
      const entries = ctx.service.snapshot().accessLog
      expect(entries.map((entry) => 'error' in entry && entry.error)).toEqual([
        'WORKER_PROJECT_NOT_ALLOWED', 'WORKER_TASK_NOT_FOUND', 'unknown_tool', 'unknown_method',
      ])
      expect(JSON.stringify(entries)).not.toContain(ctx.token)
      expect(JSON.stringify(entries)).not.toContain('private')
      for (let i = 0; i < WORKER_ACCESS_LOG_LIMIT; i++) await send('tools/list')
      expect(ctx.server.status().accessLog).toHaveLength(WORKER_ACCESS_LOG_LIMIT)
      expect(ctx.server.status().accessLog.at(-1)?.kind).toBe('tools/list')
      await ctx.server.start(Number(new URL(ctx.address).port))
      expect(ctx.server.status().accessLog).toHaveLength(WORKER_ACCESS_LOG_LIMIT)
      await ctx.server.stop()
      await ctx.server.start(0)
      expect(ctx.service.snapshot().accessLog).toEqual([])
    } finally {
      await ctx.server.stop()
    }
  })

  it('records controller self-reported names and prefers explicit task sourceLabel', async () => {
    const ctx = await setup()
    try {
      await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1.0' } },
      })
      expect(ctx.service.snapshot().clients[0]?.reportedName).toBe('claude-code')

      const fallback = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { projectId: ctx.project.id, waitSeconds: 0, title: '自报', description: '描述' },
        },
      })
      const fallbackTask = ctx.service.getTask(fallback.json.result.structuredContent.taskId as string)
      expect(fallbackTask.sourceLabel).toBe('claude-code')

      const explicit = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            projectId: ctx.project.id,
            waitSeconds: 0,
            title: '显式',
            description: '描述',
            sourceLabel: 'cursor',
          },
        },
      })
      const explicitTask = ctx.service.getTask(explicit.json.result.structuredContent.taskId as string)
      expect(explicitTask.sourceLabel).toBe('cursor')
    } finally {
      await ctx.server.stop()
    }
  })

  it('handles initialize, tools/list and a full task round-trip over HTTP', async () => {
    const ctx = await setup()
    try {
      const init = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18' },
      })
      expect(init.status).toBe(200)
      expect(init.json.result.protocolVersion).toBe('2025-06-18')
      expect(init.json.result.serverInfo.name).toBe('nioma-worker')

      const notified = await fetch(ctx.address, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${ctx.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      })
      expect(notified.status).toBe(202)

      const list = await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
      const names = list.json.result.tools.map((tool: { name: string }) => tool.name)
      const resources = await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 21, method: 'resources/list' })
      const templates = await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 22, method: 'resources/templates/list' })
      expect(resources.json.result).toEqual({ resources: [] })
      expect(templates.json.result).toEqual({ resourceTemplates: [] })
      const discovered = ctx.service.snapshot()
      expect(discovered.accessLog).toMatchObject([
        { kind: 'tools/list', clientId: ctx.client.id, count: names.length },
        { kind: 'initialize', clientId: ctx.client.id },
      ])
      expect(discovered.clients[0]?.lastUsedAt).toBeDefined()
      expect(ctx.service.listTasks()).toEqual([])
      await vi.waitFor(() => expect(ctx.onAccess).toHaveBeenLastCalledWith(discovered.accessLog))
      expect(JSON.stringify(discovered)).not.toContain(ctx.token)
      expect(names).toEqual(
        expect.arrayContaining([
          'list_projects',
          'list_workers',
          'create_task',
          'list_tasks',
          'get_task',
          'get_task_result',
          'send_message',
          'cancel_task',
          'retry_task',
          'get_changes',
        ]),
      )

      const projects = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_projects', arguments: {} },
      })
      expect(projects.json.result.structuredContent.projects[0].id).toBe(ctx.project.id)
      expect(ctx.service.snapshot().accessLog[0]).toMatchObject({
        kind: 'tools/call', tool: 'list_projects', clientId: ctx.client.id,
      })
      expect(JSON.stringify(ctx.service.snapshot().accessLog)).not.toContain(ctx.project.root)

      const created = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: {
            projectId: ctx.project.id,
            waitSeconds: 0,
            title: '实现登录页面',
            description: '根据设计规范实现',
            acceptanceCriteria: ['通过单元测试'],
          },
        },
      })
      const taskId = created.json.result.structuredContent.taskId as string
      expect(created.json.result.structuredContent.nextCall).toEqual({
        name: 'wait_task', arguments: { taskId, waitSeconds: 20 },
      })
      expect(taskId).toMatch(/^wt-/)

      const fetched = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'get_task', arguments: { taskId } },
      })
      expect(fetched.json.result.structuredContent.title).toBe('实现登录页面')

      const { sessionId, runId } = ctx.service.getTask(taskId)
      if (!sessionId || !runId) throw new Error('任务尚未启动')
      const text = '答'.repeat(8000) + '结尾'
      ctx.sessionLog.appendTurnEnd(sessionId, { id: runId, text, status: 'done', changes: [] })
      ctx.service.settleRun({ kind: 'event', type: 'run.finished', sessionId, runId, text,
        status: 'done', changes: [], steps: [] })
      const call = async (name: string, args: Record<string, unknown>) =>
        (await rpc(ctx.address, ctx.token, { jsonrpc: '2.0', id: 8, method: 'tools/call',
          params: { name, arguments: { sessionId, ...args } } })).json.result
      const first = (await call('get_task_result', {})).structuredContent
      expect(first.reply.nextOffset).toBe(6000)
      expect((await call('send_message', { taskId: 'wrong', content: '拒绝' })).isError).toBe(true)
      const followUp = call('send_message', { content: '继续' })
      await vi.waitFor(() => expect(ctx.service.getTask(taskId).attempt).toBe(2))
      const second = ctx.service.getTask(taskId).runId!
      ctx.service.settleRun({ kind: 'event', type: 'run.finished', sessionId, runId: second,
        text: '追加完成', status: 'done', changes: [], steps: [] })
      expect((await followUp).structuredContent).toMatchObject({
        targetAttempt: 2, status: 'completed', summary: '追加完成',
      })
      expect((await call('get_task', { includeHistory: true })).structuredContent.runs).toContainEqual({ runId, status: 'done' })
      const last = (await call('get_task_result', { runId, offset: first.reply.nextOffset })).structuredContent
      expect(first.reply.text + last.reply.text).toBe(text)
      expect(ctx.service.getTask(taskId).sessionId).toBe(sessionId)

      // 项目未授权时工具返回 isError 而不是协议错误。
      const denied = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'create_task',
          arguments: { projectId: 'nope', title: 'x', description: 'y' },
        },
      })
      expect(denied.json.result.isError).toBe(true)
      expect(denied.json.result.content[0].text).toContain('项目未授权')

      const retry = await call('retry_task', { taskId, waitSeconds: 0 })
      expect(retry.structuredContent.nextCall.name).toBe('wait_task')
      const cancelled = await rpc(ctx.address, ctx.token, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'cancel_task', arguments: { taskId } },
      })
      expect(['cancelled', 'running', 'queued']).toContain(cancelled.json.result.structuredContent.status)
    } finally {
      await ctx.server.stop()
    }
  })
})
