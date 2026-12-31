import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WORKER_CONFIG,
  type RuntimeEvent,
  type RuntimePayloadMap,
  type WorkerConfig,
} from '@nioma/protocol'
import { MemorySecretStore } from '../../storage/secret-store'
import type { ChannelService } from '../channel-service'
import { MemoryStore } from '../memory-store'
import { ProjectSessionStore } from '../project-session-store'
import { SessionLog } from '../session-log'
import { SkillStore } from '../skill-store'
import { WorkerAuth } from './worker-auth'
import { WorkerConfigStore } from './worker-config-store'
import { WorkerService, type WorkerInteractions } from './worker-service'
import { WorkerTaskStore } from './worker-task-store'

let dir: string | null = null
afterEach(() => {
  vi.useRealTimers()
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = null
})

const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

function setup(overrides: Partial<WorkerConfig> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'nioma-worker-'))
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
    list: () => [{ id: 'ch1' }],
    getTarget: (id: string) =>
      id === 'ch1'
        ? { provider: 'deepseek', baseUrl: 'https://example.test', models: ['m1'], apiKey: 'k' }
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
  const autoModes = new Set<string>()
  const interactions: WorkerInteractions = {
    isAutoMode: (sessionId) => autoModes.has(sessionId),
    setAutoMode: (sessionId, enabled) => {
      if (enabled) autoModes.add(sessionId)
      else autoModes.delete(sessionId)
      return true
    },
  }
  let changes = 0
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
    onChanged: () => {
      changes += 1
    },
  })

  const baseInput = { projectId: project.id, title: '任务', description: '实现功能' }
  return {
    project,
    projectStore,
    configStore,
    taskStore,
    sessionLog,
    service,
    runs,
    cancelled,
    autoModes,
    baseInput,
    changes: () => changes,
  }
}

function finished(
  run: { runId: string; sessionId: string },
  extra: Partial<Extract<RuntimeEvent, { type: 'run.finished' }>> = {},
): Extract<RuntimeEvent, { type: 'run.finished' }> {
  return {
    kind: 'event',
    type: 'run.finished',
    runId: run.runId,
    sessionId: run.sessionId,
    status: 'done',
    text: '完成了',
    changes: [],
    steps: [],
    ...extra,
  }
}

describe('WorkerService', () => {
  it('requires the service to be enabled and the project to be allowed', () => {
    const ctx = setup({ enabled: false })
    expect(() => ctx.service.createTask(ctx.baseInput)).toThrow('外部接管未启用')
    ctx.configStore.saveConfig({ ...DEFAULT_WORKER_CONFIG, enabled: true, allowedProjectIds: [] })
    expect(() => ctx.service.createTask(ctx.baseInput)).toThrow('项目未授权')
    expect(() => ctx.service.createTask({ ...ctx.baseInput, title: '' })).toThrow('title')
  })

  it('runs a task, creates a worker session and settles the structured result', async () => {
    const ctx = setup()
    const created = ctx.service.createTask({
      ...ctx.baseInput,
      acceptanceCriteria: ['通过单元测试'],
    })
    await flush()
    expect(ctx.runs).toHaveLength(1)
    expect(ctx.runs[0]!.input).toContain('实现功能')
    expect(ctx.runs[0]!.input).toContain('通过单元测试')
    expect(ctx.runs[0]!.payload.planApproval).toBe(true)

    const running = ctx.service.getTask(created.id)
    expect(running.status).toBe('running')
    expect(running.sessionId).toBeDefined()
    const session = ctx.projectStore.getSession(running.sessionId!)
    expect(session?.workerTaskId).toBe(created.id)
    expect(session?.title).toContain('🤖')

    const handled = ctx.service.settleRun(
      finished(ctx.runs[0]!, {
        text: '已实现登录页',
        changes: [
          { path: 'src/Login.tsx', added: 30, removed: 2 },
          { path: 'src/old.ts', added: 0, removed: 3, reverted: true },
        ],
        steps: [
          { id: 's1', name: 'bash', input: { command: 'bun run test' }, status: 'ok' },
          { id: 's2', name: 'bash', input: { command: 'bun run typecheck' }, status: 'error' },
        ],
        durationMs: 120_000,
        usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
      }),
    )
    expect(handled).toBe(true)
    const done = ctx.service.getTask(created.id)
    expect(done.status).toBe('completed')
    expect(done.result).toMatchObject({
      summary: '已实现登录页',
      changedFiles: ['src/Login.tsx'],
      durationSeconds: 120,
      usage: { inputTokens: 100, outputTokens: 50 },
    })
    expect(done.result?.verification).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'test', status: 'passed' }),
        expect.objectContaining({ name: 'typecheck', status: 'failed' }),
      ]),
    )
    // 轮次日志带 source: worker，界面据此与用户消息区分。
    const turns = ctx.sessionLog.readTurns(running.sessionId!)
    expect(turns[0]?.source).toBe('worker')
  })

  it('persists a controller self-reported source label on task, session and turn', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput, 'codex')
    await flush()
    expect(ctx.service.getTask(created.id).sourceLabel).toBe('codex')
    const run = ctx.runs[0]!
    expect(run.payload.sourceLabel).toBe('codex')
    const session = ctx.projectStore.getSession(run.sessionId)!
    expect(session.workerLabel).toBe('codex')
    expect(ctx.sessionLog.readTurns(session.id)[0]?.sourceLabel).toBe('codex')

    // 未自报时不写标签，界面统一回退「外部」。
    const plain = ctx.service.createTask({ ...ctx.baseInput, title: '无标签', mode: 'readonly' })
    await flush()
    const plainRun = ctx.runs.at(-1)!
    expect(ctx.service.getTask(plain.id).sourceLabel).toBeUndefined()
    expect(ctx.projectStore.getSession(plainRun.sessionId)?.workerLabel).toBeUndefined()
    expect(ctx.sessionLog.readTurns(plainRun.sessionId)[0]?.sourceLabel).toBeUndefined()
    expect(plainRun.payload.sourceLabel).toBeUndefined()
  })

  it('prefers explicit sourceLabel over initialize self name and configured client name', () => {
    const ctx = setup()
    const { client } = ctx.service.createClient('cursor')
    expect(ctx.service.sourceLabelForClient(client, 'cc')).toBe('cc')
    expect(ctx.service.sourceLabelForClient(client)).toBe('Cursor')
    ctx.service.noteClientSelfName(client.id, 'claude-code')
    const updated = ctx.configStore.getClient(client.id)!
    expect(updated.reportedName).toBe('claude-code')
    expect(ctx.service.sourceLabelForClient(updated)).toBe('claude-code')
    expect(ctx.service.sourceLabelForClient(updated, '  explicit\n')).toBe('explicit')
  })

  it('serializes write tasks of the same project and allows readonly tasks in parallel', async () => {
    const ctx = setup({ maxConcurrentTasks: 3 })
    const w1 = ctx.service.createTask(ctx.baseInput)
    const w2 = ctx.service.createTask({ ...ctx.baseInput, title: '任务2' })
    const r1 = ctx.service.createTask({ ...ctx.baseInput, title: '只读任务', mode: 'readonly' })
    await flush()

    expect(ctx.runs).toHaveLength(2)
    expect(ctx.service.getTask(w1.id).status).toBe('running')
    expect(ctx.service.getTask(r1.id).status).toBe('running')
    expect(ctx.service.getTask(w2.id).status).toBe('queued')

    ctx.service.settleRun(finished(ctx.runs[0]!))
    await flush()
    expect(ctx.runs).toHaveLength(3)
    expect(ctx.service.getTask(w2.id).status).toBe('running')
  })

  it('cancels a running task and ignores the later finish event', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    const run = ctx.runs[0]!
    const cancelledTask = ctx.service.cancelTask(created.id)
    expect(cancelledTask.status).toBe('cancelled')
    expect(ctx.cancelled).toEqual([run.runId])
    ctx.service.settleRun(finished(run))
    expect(ctx.service.getTask(created.id).status).toBe('cancelled')
  })

  it('restores legacy MCP activity without moving newer sessions back', async () => {
    const ctx = setup()
    const task = ctx.service.createTask(ctx.baseInput)
    await flush()
    const sessionId = ctx.runs[0]!.sessionId
    const session = ctx.projectStore.getSession(sessionId)!
    const startedAt = session.updatedAt + 60000
    ctx.projectStore.restoreWorkerActivity([{ id: task.id, sessionId, startedAt }])
    ctx.projectStore.restoreWorkerActivity([{ id: task.id, sessionId, startedAt: session.createdAt }])
    expect(ctx.projectStore.getSession(sessionId)).toMatchObject({ ...session, updatedAt: startedAt })
  })

  it('queues follow-up messages as the next attempt while running, and re-runs finished tasks', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    const sessionId = ctx.runs[0]!.sessionId
    const before = ctx.projectStore.getSession(sessionId)!.updatedAt
    const clock = vi.spyOn(Date, 'now').mockReturnValue(before + 60000)
    ctx.service.sendMessage(created.id, '把错误提示改成中文')
    expect(ctx.service.getTask(created.id).messages).toHaveLength(1)
    ctx.service.settleRun(finished(ctx.runs[0]!))
    await flush()

    expect(ctx.runs).toHaveLength(2)
    clock.mockRestore()
    expect(ctx.projectStore.getSession(sessionId)?.updatedAt).toBe(before + 60000)
    expect(ctx.runs[1]!.input).toContain('把错误提示改成中文')
    expect(ctx.runs[1]!.payload).toMatchObject({ visibleInput: '把错误提示改成中文', source: 'worker' })
    expect(ctx.service.getTask(created.id).attempt).toBe(2)
    expect(ctx.service.getTask(created.id).sessionId).toBe(ctx.runs[0]!.sessionId)

    ctx.service.settleRun(finished(ctx.runs[1]!))
    await flush()
    expect(ctx.service.getTask(created.id).status).toBe('completed')

    // 已结束任务追加要求：直接开启新尝试。
    ctx.service.sendMessage(created.id, '再补一个单测')
    await flush()
    expect(ctx.runs).toHaveLength(3)
    expect(ctx.service.getTask(created.id).attempt).toBe(3)
  })

  it('marks a task as waiting_approval when an interaction is requested', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    const run = ctx.runs[0]!
    ctx.service.handleRunEvent({
      kind: 'event',
      type: 'interaction.requested',
      runId: run.runId,
      sessionId: run.sessionId,
      interaction: {
        interactionId: 'i1',
        kind: 'approval',
        approval: {
          sessionId: run.sessionId,
          runId: run.runId,
          toolName: 'bash',
          command: 'rm -rf build',
          cwd: '/tmp',
          signature: 'sig',
          rule: { id: 'r1', title: '删除目录', reason: 'x' },
          preview: [],
          timeoutMs: 120_000,
        },
      },
    })
    expect(ctx.service.getTask(created.id).status).toBe('waiting_approval')
    expect(ctx.service.getTask(created.id).awaitingApproval?.tool).toBe('bash')
    ctx.service.handleRunEvent({
      kind: 'event',
      type: 'interaction.resolved',
      runId: run.runId,
      sessionId: run.sessionId,
      interactionId: 'i1',
    })
    expect(ctx.service.getTask(created.id).status).toBe('running')
  })

  it('enables full auto mode only for the worker session and clears it when settled', async () => {
    const ctx = setup({ approvalPolicy: 'full_auto' })
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    const run = ctx.runs[0]!
    expect(ctx.autoModes.has(run.sessionId)).toBe(true)
    expect(ctx.runs[0]!.payload.planApproval).toBe(false)
    ctx.service.settleRun(finished(run))
    expect(ctx.autoModes.has(run.sessionId)).toBe(false)
    expect(ctx.service.getTask(created.id).status).toBe('completed')
  })

  it('times out a task that never finishes', async () => {
    vi.useFakeTimers()
    const ctx = setup({ timeoutSeconds: 60 })
    const created = ctx.service.createTask(ctx.baseInput)
    await vi.advanceTimersByTimeAsync(0)
    expect(ctx.service.getTask(created.id).status).toBe('running')
    await vi.advanceTimersByTimeAsync(61_000)
    const timedOut = ctx.service.getTask(created.id)
    expect(timedOut.status).toBe('timeout')
    expect(timedOut.error).toContain('60')
    expect(ctx.cancelled).toEqual([ctx.runs[0]!.runId])
  })

  it('retries a failed task as a new attempt and reports errors for unfinished results', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(finished(ctx.runs[0]!, { status: 'failed', text: '模型调用失败' }))
    expect(ctx.service.getTask(created.id).status).toBe('failed')
    expect(ctx.service.getTask(created.id).error).toBe('模型调用失败')
    expect(() => ctx.service.getResult(created.id)).toThrow('尚未完成')

    ctx.service.retryTask(created.id)
    await flush()
    expect(ctx.runs).toHaveLength(2)
    expect(ctx.service.getTask(created.id).attempt).toBe(2)
    ctx.service.settleRun(finished(ctx.runs[1]!))
    expect(ctx.service.getResult(created.id).summary).toBe('完成了')
  })

  it('issues and verifies per-client tokens', () => {
    const ctx = setup()
    const { client, token } = ctx.service.createClient('codex')
    expect(client.kind).toBe('codex')
    expect(ctx.service.verifyToken(token)?.id).toBe(client.id)
    const rotated = ctx.service.regenerateToken(client.id)
    expect(rotated && rotated.token).not.toBe(token)
    expect(ctx.service.verifyToken(token)).toBeUndefined()
    expect(ctx.service.verifyToken(rotated!.token)?.id).toBe(client.id)
    ctx.service.revokeClient(client.id)
    expect(ctx.service.verifyToken(rotated!.token)).toBeUndefined()
  })
})

describe('WorkerService 任务完成真实性（W1–W8）', () => {
  const clean = {
    toolFailureCount: 0,
    unresolvedFailures: 0,
    unresolvedTools: [],
    unresolvedDetails: [],
    verification: 'not-run' as const,
  }

  it('W1 运行 done 但存在未解决工具失败 → failed 而不是 completed', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(
      finished(ctx.runs[0]!, {
        text: '全部完成',
        outcome: {
          ...clean,
          toolFailureCount: 1,
          unresolvedFailures: 1,
          unresolvedTools: ['edit'],
          unresolvedDetails: ['edit(a.ts): EDIT_TARGET_NOT_FOUND'],
        },
      }),
    )
    const task = ctx.service.getTask(created.id)
    expect(task.status).toBe('failed')
    expect(task.error).toContain('未解决')
    expect(() => ctx.service.getResult(created.id)).toThrow()
  })

  it('W2 自动验收失败 → failed，不返回完成结果', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(finished(ctx.runs[0]!, { outcome: { ...clean, verification: 'failed' } }))
    const task = ctx.service.getTask(created.id)
    expect(task.status).toBe('failed')
    expect(task.error).toContain('验收')
  })

  it('W3 配置验收但未执行 → failed', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(
      finished(ctx.runs[0]!, { outcome: { ...clean, verificationConfigured: true } as never }),
    )
    const task = ctx.service.getTask(created.id)
    expect(task.status).toBe('failed')
    expect(task.error).toContain('验收')
  })

  it('W4 模型输出为空 → failed', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(finished(ctx.runs[0]!, { text: '  ', outcome: clean }))
    expect(ctx.service.getTask(created.id).status).toBe('failed')
  })

  it('W5 用户停止事件 → cancelled 而非 completed/failed 混淆', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(finished(ctx.runs[0]!, { status: 'stopped', text: '' }))
    const task = ctx.service.getTask(created.id)
    expect(task.status).toBe('cancelled')
    expect(task.error).toContain('停止')
  })

  it('W6 重复 run.finished 不会重复结算或改写已完成任务', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    const event = finished(ctx.runs[0]!, { outcome: clean })
    ctx.service.settleRun(event)
    const first = ctx.service.getTask(created.id)
    expect(first.status).toBe('completed')
    ctx.service.settleRun({ ...event, status: 'failed', text: '重复失败事件' })
    const second = ctx.service.getTask(created.id)
    expect(second.status).toBe('completed')
    expect(second.result?.summary).toBe(first.result?.summary)
  })

  it('W7 正常完成时结果附带结构化交付判定', async () => {
    const ctx = setup()
    const created = ctx.service.createTask(ctx.baseInput)
    await flush()
    ctx.service.settleRun(
      finished(ctx.runs[0]!, {
        text: '实现完成',
        outcome: { ...clean, verification: 'passed' },
      }),
    )
    const task = ctx.service.getTask(created.id)
    expect(task.status).toBe('completed')
    expect(task.result?.delivery).toMatchObject({
      kind: 'completed',
      succeeded: true,
      verified: true,
      verification: 'passed',
    })
  })
})
