/**
 * Round 24.4.1.1 P1-4：Round 24.4.2 真实执行框架（本地 Mock Provider 验证，零真实网络）。
 */
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadCheckpoint,
  resolveRunStatePaths,
  saveCheckpointAtomic,
} from '../round24.3/checkpoint'
import {
  ROUND_2442_LIMITS,
  buildRound2442CheckpointMeta,
} from './round2442-dry-run'
import { GuardRejectedError, openOrCreateCheckpoint } from './round2442-guards'
import { completionUrl, runRound2442Execution, extractUsageFromResponseBody } from './round2442-executor'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn()
    } catch {
      /* ignore */
    }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function seed(stateDir: string, runId: string, repeats = 3) {
  const meta = buildRound2442CheckpointMeta(runId, repeats)
  const paths = resolveRunStatePaths(stateDir, runId)
  const opened = await openOrCreateCheckpoint({ paths, meta, resume: false, readonly: false })
  const checkpoint = opened.state
  return { meta, paths, checkpoint }
}

describe('P1-4 Round 24.4.2 真实执行框架（本地 Mock）', () => {
  it('完整跑通 36 个任务：真实 SDK 路径、逐请求预留、usage/cache/首字节延迟采集、零真实网络', async () => {
    const stateDir = tempDir('nioma-r2442-exec-')
    const runId = 'mock-exec-001'
    const sent: Array<{ url: string; body: string }> = []
    const report = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
      apiKey: 'should-never-persist-secret',
      upstreamFetch: (async (url: string, init: RequestInit) => {
        if (new URL(url).hostname !== '127.0.0.1') throw new Error('offline only')
        sent.push({ url, body: String(init.body) })
        return fetch(url, init)
      }) as typeof fetch,
    })
    expect(report.executionMode).toBe('mock')
    expect(report.realModelCalls).toBe(0)
    expect(report.externalNetworkRequests).toBe(0)
    expect(report.credentialsPersisted).toBe(false)
    expect(JSON.stringify(report)).not.toContain('should-never-persist-secret')
    expect(report.credentialsUsed).toBe(false)
    expect(report.checkpoint.completedTasks).toBe(36)
    expect(report.checkpoint.totalTasks).toBe(36)
    expect(report.tasks).toHaveLength(36)
    expect(report.tasks.every((task) => task.status === 'completed')).toBe(true)
    expect(report.localMockRequests).toBe(114)
    expect(report.localMockRequests).toBeLessThanOrEqual(ROUND_2442_LIMITS.maxRequests)
    expect(report.requests).toHaveLength(114)
    expect(sent).toHaveLength(114)
    for (const [i, entry] of sent.entries()) {
      const body = JSON.parse(entry.body)
      expect(new URL(entry.url).pathname).toBe('/v1/chat/completions')
      expect(body.max_tokens).toBe(report.requests[i]!.effectiveMaxOutputTokens)
      expect(body.max_completion_tokens).toBeUndefined()
      expect(body.thinking).toEqual({ type: 'disabled' })
      expect(body.stream_options.include_usage).toBe(true)
      expect(entry.body).not.toContain('Round24.4.2 模拟任务')
      expect(Buffer.byteLength(entry.body)).toBeLessThanOrEqual(report.requests[i]!.inputTokenUpperBound)
    }
    // 每次请求都有请求前预算预留与转发标记
    for (const request of report.requests) {
      expect(request.reservationId.length).toBeGreaterThan(0)
      expect(request.forwarded).toBe(true)
      expect(request.inputTokenUpperBound).toBeGreaterThan(0)
      expect(request.effectiveMaxOutputTokens).toBeGreaterThan(0)
      expect(request.rejectedByGuard).toBeNull()
      if (request.convergence?.finalReason === 'verified') {
        expect(request.taskKey).toMatch(/^single_file_fix:/)
        expect(request.declaredToolCount).toBe(0)
      } else {
        expect(request.declaredToolCount).toBeGreaterThan(0)
      }
    }
    expect(report.requests.filter(r => r.convergence?.finalReason === 'verified')).toHaveLength(6)
    expect(report.budget.requests).toBe(114)
    expect(report.budget.inputTokens).toBeGreaterThan(0)
    expect(report.budget.outputTokens).toBeGreaterThan(0)
    expect(report.budget.cacheReadTokens).toBeGreaterThan(0)
    expect(report.budget.cacheWriteTokens).toBeGreaterThan(0)
    expect(report.budget.costAmount).toBeGreaterThan(0)
    expect(report.budget.costIncomplete).toBe(false)
    expect(report.budget.pendingReservations).toBe(0)
    expect(report.budget.exceeded).toBe(false)
    expect(report.budget.strictBudget).toBe(true)
    expect(report.latency.firstByteLatencyMsSamples.length).toBe(114)
    expect(report.latency.firstByteLatencyMsMean).not.toBeNull()
    expect(report.latency.measuredBy).toBe('streaming_first_chunk_at_metering_proxy')
    expect(report.errorClassification.unknownCost).toBe(0)
    expect(report.errorClassification.unconfirmedReservations).toBe(0)
    // checkpoint 持久化与报告一致
    // 报告中的路径经过脱敏（<home>），回读 checkpoint 必须用真实 stateDir 重新解析。
    const checkpoint = loadCheckpoint(
      resolveRunStatePaths(stateDir, runId).checkpointPath,
      buildRound2442CheckpointMeta(runId, 3),
    )
    expect(Object.values(checkpoint.tasks).filter((task) => task.status === 'completed')).toHaveLength(36)
    expect(checkpoint.budget.requests).toBe(114)
    expect(checkpoint.budget.pendingReservations).toEqual([])
  }, 60000)

  it('resume 跳过已完成任务且保留累计预算；未显式 resume 拒绝覆盖', async () => {
    const stateDir = tempDir('nioma-r2442-exec-resume-')
    const runId = 'mock-exec-resume-001'
    const first = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
    })
    expect(first.checkpoint.completedTasks).toBe(36)
    const checkpointPath = resolveRunStatePaths(stateDir, runId).checkpointPath
    const before = loadCheckpoint(checkpointPath, buildRound2442CheckpointMeta(runId, 3))

    await expect(
      runRound2442Execution({ executionMode: 'mock', runId, stateDir, repeats: 3 }),
    ).rejects.toThrow(/已存在 checkpoint|拒绝覆盖/)
    // resume：全部跳过，不新增请求，预算不重置
    const resumed = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
      resume: true,
    })
    expect(resumed.checkpoint.resumed).toBe(true)
    expect(resumed.checkpoint.openMode).toBe('resume_validated_writable')
    expect(resumed.checkpoint.completedTasks).toBe(36)
    expect(resumed.tasks.every((task) => task.status === 'skipped_completed')).toBe(true)
    expect(resumed.localMockRequests).toBe(0)
    expect(resumed.budget.requests).toBe(before.budget.requests)
    expect(resumed.budget.inputTokens).toBe(before.budget.inputTokens)
    expect(resumed.budget.costAmount).toBe(before.budget.costAmount)
    // 不兼容配置（repeats 不同）resume 拒绝且原文件不变
    const raw = JSON.parse(JSON.stringify(loadCheckpoint(checkpointPath, buildRound2442CheckpointMeta(runId, 3))))
    const rawString = JSON.stringify(raw)
    await expect(
      runRound2442Execution({
        executionMode: 'mock',
        runId,
        stateDir,
        repeats: 2,
        resume: true,
      }),
    ).rejects.toThrow()
    const after = loadCheckpoint(checkpointPath, buildRound2442CheckpointMeta(runId, 3))
    expect(JSON.stringify(after)).toBe(rawString)
  }, 60000)

  it('预算耗尽（219 次已用）：下一次请求被守卫拒绝并停止，不突破 220 上限', async () => {
    const stateDir = tempDir('nioma-r2442-exec-budget-')
    const runId = 'mock-exec-budget-001'
    const { paths, checkpoint, meta } = await seed(stateDir, runId, 3)
    checkpoint.budget.requests = 219
    saveCheckpointAtomic(paths.checkpointPath, checkpoint)
    const report = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
      resume: true,
    })
    expect(report.realModelCalls).toBe(0)
    expect(report.externalNetworkRequests).toBe(0)
    expect(report.budget.requests).toBeLessThanOrEqual(ROUND_2442_LIMITS.maxRequests)
    expect(report.budget.requests).toBe(220)
    expect(report.budget.exceeded).toBe(true)
    expect(report.guard.rejectedCount).toBeGreaterThanOrEqual(1)
    expect(report.tasks.some((task) => task.status === 'budget_stopped')).toBe(true)
    expect(report.requests[0]?.convergence?.finalReason).toBe('last_request')
    expect(report.requests[0]?.declaredToolCount).toBe(0)
    expect(report.tasks[0]?.blockedReasons).toContain('FINAL_REPLY_ONLY')
    // 模拟 Provider 忽略最后一轮要求仍发出读取，执行门必须拒绝。
    expect(report.checkpoint.completedTasks).toBe(0)
    const persisted = loadCheckpoint(paths.checkpointPath, meta)
    expect(persisted.budget.requests).toBe(220)
    expect(persisted.budget.pendingReservations).toEqual([])
  }, 60000)

  it('未确认预留恢复：按上界保守入账后再继续，不重复获得额度', async () => {
    const stateDir = tempDir('nioma-r2442-exec-pending-')
    const runId = 'mock-exec-pending-001'
    const { paths, checkpoint, meta } = await seed(stateDir, runId, 3)
    checkpoint.budget.requests = 5
    checkpoint.budget.inputTokens = 1000
    checkpoint.budget.pendingReservations = [
      {
        id: 'pending-restore-1',
        taskKey: 'simple_qa:A:0',
        requestIndex: 0,
        createdAt: new Date().toISOString(),
        method: 'utf8-bytes-json-body-v1',
        inputTokenUpperBound: 4096,
        maxOutputTokens: 256,
        costUpperBound: 0.05,
        currency: 'CNY',
      },
    ]
    saveCheckpointAtomic(paths.checkpointPath, checkpoint)
    const report = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
      resume: true,
    })
    expect(report.errorClassification.unconfirmedReservations).toBe(0)
    expect(report.budget.pendingReservations).toBe(0)
    expect(report.budget.requests).toBeGreaterThanOrEqual(5 + 1 + 114)
    expect(report.budget.inputTokens).toBeGreaterThanOrEqual(1000 + 4096)
    expect(report.checkpoint.completedTasks).toBe(36)
    const persisted = loadCheckpoint(paths.checkpointPath, meta)
    expect(persisted.budget.pendingReservations).toEqual([])
    expect(persisted.budget.requests).toBe(report.budget.requests)
  }, 60000)

  it('checkpoint 已标记预算耗尽：恢复后所有请求被拒绝（0 次上游调用）', async () => {
    const stateDir = tempDir('nioma-r2442-exec-exhausted-')
    const runId = 'mock-exec-exhausted-001'
    const { paths, checkpoint } = await seed(stateDir, runId, 3)
    checkpoint.budget.requests = 220
    checkpoint.budget.exceededReason = '请求次数已超过上限 220'
    checkpoint.budget.stoppedReason = 'requests'
    saveCheckpointAtomic(paths.checkpointPath, checkpoint)
    const report = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: 3,
      resume: true,
    })
    expect(report.localMockRequests).toBe(0)
    expect(report.budget.requests).toBe(220)
    expect(report.budget.exceeded).toBe(true)
    expect(report.tasks.every((task) => task.status === 'budget_stopped')).toBe(true)
    expect(report.requests).toHaveLength(0)
  }, 60000)

  it('真实模式未授权：守卫直接拒绝，不创建 checkpoint、不发请求', async () => {
    const stateDir = tempDir('nioma-r2442-exec-real-')
    const runId = 'real-exec-unauthorized-001'
    await expect(
      runRound2442Execution({
        executionMode: 'real',
        runId,
        stateDir,
        repeats: 3,
        authorization: { authorized: false, credentialsAvailable: true, allowRealNetwork: true },
      }),
    ).rejects.toBeInstanceOf(GuardRejectedError)
    const paths = resolveRunStatePaths(stateDir, runId)
    const meta = buildRound2442CheckpointMeta(runId, 3)
    // 未授权时不会写入 checkpoint（loadCheckpoint 返回空状态仅用于验证无任务/无请求）
    const state = loadCheckpoint(paths.checkpointPath, meta)
    expect(state.budget.requests).toBe(0)
    expect(Object.keys(state.tasks)).toHaveLength(0)
  })
})

describe('24.4.1.2 结果与预算边界', () => {
  it('版本路径只出现一次，拒绝非预期路径', () => {
    for (const suffix of ['', '/', '/v1', '/v1/']) {
      expect(completionUrl('https://api.deepseek.com' + suffix)).toBe('https://api.deepseek.com/v1/chat/completions')
    }
    expect(() => completionUrl('https://api.deepseek.com/v1/v1')).toThrow()
  })

  it('拒绝异常计量数据', () => {
    for (const usage of [{ prompt_tokens: 0 }, { prompt_tokens: 0.1 }, { prompt_tokens: 1, prompt_cache_hit_tokens: 5 }]) {
      expect(extractUsageFromResponseBody(JSON.stringify({ usage: { ...usage, completion_tokens: 1 } })).present).toBe(false)
    }
  })

  it.each(['未执行任何操作', '已全部完成', 'http-error', 'missing-usage', 'over-limit'])(
    '没有完成实际工具目标时不得判成功并必须停止：%s',
    async (reply) => {
      const stateDir = tempDir('nioma-24412-')
      let calls = 0
      const report = await runRound2442Execution({
        executionMode: 'mock', stateDir, runId: 'negative', repeats: 1,
        upstreamFetch: (async () => {
          calls++
          if (reply === 'http-error') return new Response('{"error":{"message":"failed"}}', { status: 401 })
          const chunk = {
            id: 'local', object: 'chat.completion.chunk', model: 'deepseek-flash', created: 1,
            choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
            usage: reply === 'missing-usage' ? undefined : { prompt_tokens: 100, completion_tokens: reply === 'over-limit' ? 1100 : 5 },
          }
          return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
            headers: { 'Content-Type': 'text/event-stream' },
          })
        }) as typeof fetch,
      })
      expect(calls).toBe(1)
      expect(report.tasks).toHaveLength(1)
      expect(report.tasks[0]).toMatchObject({ status: 'failed', goalAchieved: false })
      expect(report.checkpoint.completedTasks).toBe(0)
      expect(report.budget.requests).toBe(1)
      if (reply === 'missing-usage') expect(report.errorClassification.unknownCost).toBe(1)
      if (reply === 'over-limit') expect(report.errorClassification.requestFailures).toBeGreaterThan(0)
    },
  )
})

it('真实调度保留未达标样本，恢复时不重复计费（注入本地响应）', async () => {
  const stateDir = tempDir('nioma-2442-scored-')
  let calls = 0
  const options = {
    executionMode: 'real' as const, stateDir, runId: 'scored', repeats: 1,
    authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
    reportPath: join(stateDir, 'report.json'),
    upstreamBaseUrl: 'https://api.deepseek.com/v1', apiKey: 'test-only',
    upstreamFetch: (async () => {
      calls++
      const chunk = {
        id: 'local', object: 'chat.completion.chunk', model: 'deepseek-flash', created: 1,
        choices: [calls === 1 ? {
          index: 0, delta: { role: 'assistant', tool_calls: [{
            index: 0, id: 'disabled', type: 'function', function: { name: 'unavailable_fixture_tool', arguments: '{}' },
          }] }, finish_reason: 'tool_calls',
        } : { index: 0, delta: { role: 'assistant', content: '未执行' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 5 },
      }
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch,
  }
  await expect(runRound2442Execution({ ...options, resume: true })).rejects.toThrow('缺少原检查点')
  expect(calls).toBe(0)
  const first = await runRound2442Execution(options)
  expect(first.checkpoint.failedTasks).toBe(12)
  expect(first.tasks[0]).toMatchObject({ status: 'failed', blockedReasons: ['TOOL_NOT_AUTHORIZED'] })
  expect(first.tasks[0]?.failedChecks).toContain('permission_blocked')
  expect(first.tasks.find(t => t.scenarioId === 'mcp_tool_task')?.failedChecks).toContain('mcp_target')
  expect(first.tasks.find(t => t.scenarioId === 'multi_agent_collab')?.failedChecks).toContain('delegation_count')
  rmSync(options.reportPath)
  const resumed = await runRound2442Execution({ ...options, resume: true })
  expect(calls).toBe(13)
  expect(resumed.budget.requests).toBe(13)
  expect(resumed.tasks).toEqual(first.tasks)
  expect(resumed.requests).toEqual(first.requests)
  const journal = join(resolveRunStatePaths(stateDir, options.runId).runDir, 'sample-evidence.json')
  const data = JSON.parse(readFileSync(journal, 'utf8'))
  data.tasks[0].blockedReasons = ['TOOL_LOADOUT_BLOCKED']
  writeFileSync(journal, JSON.stringify(data))
  await expect(runRound2442Execution({ ...options, resume: true })).rejects.toThrow('拒绝续跑')
  data.tasks[0].blockedReasons = ['TOOL_NOT_AUTHORIZED']
  data.requests[0].taskKey = data.requests[2].taskKey
  writeFileSync(journal, JSON.stringify(data))
  await expect(runRound2442Execution({ ...options, resume: true })).rejects.toThrow('拒绝续跑')
  expect(calls).toBe(13)
}, 30000)

it('SSE 结束标记先到、连接延迟关闭时，下一次调用必须等上一条用量落盘', async () => {
  const stateDir = tempDir('nioma-2443-stream-')
  const runId = 'slow-stream'
  const paths = resolveRunStatePaths(stateDir, runId)
  const snapshots: number[][] = []
  const report = await runRound2442Execution({
    executionMode: 'mock', stateDir, runId, repeats: 1,
    upstreamFetch: (async (url: string, init: RequestInit) => {
      if (new URL(url).hostname !== '127.0.0.1') throw new Error('offline only')
      const { budget } = loadCheckpoint(paths.checkpointPath, buildRound2442CheckpointMeta(runId, 1))
      snapshots.push([budget.requests, budget.pendingReservations.length])
      const response = await fetch(url, init)
      const bytes = new Uint8Array(await response.arrayBuffer())
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 11))
          controller.enqueue(bytes.slice(11))
          setTimeout(() => controller.close(), 12)
        },
      }), { headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch,
  })
  expect(report.checkpoint.completedTasks).toBe(12)
  expect(report.guard.rejectedCount).toBe(0)
  expect(report.budget.pendingReservations).toBe(0)
  expect(snapshots).toEqual(Array.from({ length: 38 }, (_, i) => [i, 1]))
  for (const task of report.tasks) {
    const sent = report.requests.filter(r => r.forwarded && r.taskKey === task.taskKey)
    expect(sent).toHaveLength(task.requests)
    expect(task.inputTokens).toBe(sent.reduce((sum, r) => sum + r.usage.promptTokens!, 0))
    expect(task.failedChecks).toEqual([])
  }
}, 30000)
