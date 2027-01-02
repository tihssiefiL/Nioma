/**
 * Round 24.4.1.1 P0-2 / P1-2：dry-run checkpoint 预算完整性与请求前守卫验收。
 */
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadCheckpoint,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  taskKey,
  type CheckpointState,
} from '../round24.3/checkpoint'
import {
  ROUND_2442_LIMITS,
  ROUND_2442_PRICE,
  buildRound2442CheckpointMeta,
  createRound2442DryRun,
} from './round2442-dry-run'
import {
  GuardRejectedError,
  createCountingFetchSpy,
  evaluatePreRequestGuard,
  guardedRequestFetch,
  openOrCreateCheckpoint,
} from './round2442-guards'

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

async function seedCheckpoint(stateDir: string, runId: string): Promise<{ path: string; state: CheckpointState }> {
  const meta = buildRound2442CheckpointMeta(runId, 3)
  const paths = resolveRunStatePaths(stateDir, runId)
  const opened = await openOrCreateCheckpoint({ paths, meta, resume: false, readonly: false })
  return { path: paths.checkpointPath, state: opened.state }
}

function mutateRealistic(state: CheckpointState): CheckpointState {
  state.budget.requests = 7
  state.budget.inputTokens = 4321
  state.budget.outputTokens = 678
  state.budget.cacheReadTokens = 123
  state.budget.cacheWriteTokens = 45
  state.budget.costAmount = 1.25
  state.budget.stoppedReason = 'requests'
  state.budget.exceededReason = 'interrupted'
  state.budget.pendingReservations = [
    {
      id: 'reserved-pending-1',
      taskKey: 'simple_qa:A:0',
      requestIndex: 3,
      createdAt: new Date().toISOString(),
      method: 'utf8-bytes-json-body-v1',
      inputTokenUpperBound: 1500,
      maxOutputTokens: 256,
      costUpperBound: 0.01,
      currency: 'CNY',
    },
  ]
  state.tasks['simple_qa:A:0'] = {
    taskKey: 'simple_qa:A:0',
    scenarioId: 'simple_qa',
    mode: 'A',
    repeatIndex: 0,
    status: 'completed',
    requests: 3,
    inputTokens: 1200,
    outputTokens: 200,
    cacheReadTokens: 30,
    cacheWriteTokens: 10,
    goalAchieved: true,
    failureReason: null,
    updatedAt: new Date().toISOString(),
  }
  state.tasks['simple_qa:D:0'] = {
    taskKey: 'simple_qa:D:0',
    scenarioId: 'simple_qa',
    mode: 'D',
    repeatIndex: 0,
    status: 'failed',
    requests: 2,
    inputTokens: 800,
    outputTokens: 150,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
    goalAchieved: false,
    failureReason: 'provider_error_fixture',
    updatedAt: new Date().toISOString(),
  }
  return state
}

describe('P0-2 dry-run 不得覆盖 checkpoint / 预算不得被重复运行清零', () => {
  it('同 runId 再次 dry-run 默认拒绝，原 budget.requests=7 与全部字段保持不变', async () => {
    const stateDir = tempDir('nioma-r2442-p02-')
    const runId = 'fixed-run-id-001'
    const { path } = await seedCheckpoint(stateDir, runId)
    const meta = buildRound2442CheckpointMeta(runId, 3)
    const seeded = mutateRealistic(loadCheckpoint(path, meta))
    saveCheckpointAtomic(path, seeded)
    const rawBefore = readFileSync(path, 'utf8')

    await expect(
      createRound2442DryRun({ stateDir, runId, repeats: 3 }),
    ).rejects.toThrow(/已存在 checkpoint|拒绝覆盖/)
    expect(readFileSync(path, 'utf8')).toBe(rawBefore)
    expect(loadCheckpoint(path, meta).budget.requests).toBe(7)

    // 显式 resume：只读校验，不重写原文件；保留请求数/Token/费用/预留/任务/状态/指纹
    const report = await createRound2442DryRun({ stateDir, runId, repeats: 3, resume: true })
    expect(report.checkpointResume.openMode).toBe('resume_validated_readonly')
    expect(report.checkpointResume.existingPreserved).not.toBeNull()
    expect(report.checkpointResume.existingPreserved!.requests).toBe(7)
    expect(report.checkpointResume.existingPreserved!.inputTokens).toBe(4321)
    expect(report.checkpointResume.existingPreserved!.outputTokens).toBe(678)
    expect(report.checkpointResume.existingPreserved!.cacheReadTokens).toBe(123)
    expect(report.checkpointResume.existingPreserved!.cacheWriteTokens).toBe(45)
    expect(report.checkpointResume.existingPreserved!.costAmount).toBe(1.25)
    expect(report.checkpointResume.existingPreserved!.pendingReservations).toBe(1)
    expect(report.checkpointResume.existingPreserved!.completedTasks).toBe(1)
    expect(report.checkpointResume.existingPreserved!.failedTasks).toBe(1)
    expect(report.checkpointResume.existingPreserved!.stoppedReason).toBe('requests')
    expect(report.checkpointResume.existingPreserved!.exceededReason).toBe('interrupted')
    expect(readFileSync(path, 'utf8')).toBe(rawBefore)
    expect(report.realModelCalls).toBe(0)
    expect(report.checkpointResume.resumeSimulation.verified).toBe(true)
    expect(report.checkpointResume.resumeSimulation.pendingReservationsPreserved).toBe(true)
  })

  it('模型/预算指纹/执行顺序/预算上限/损坏 checkpoint 恢复全部拒绝且原文件不变', async () => {
    const stateDir = tempDir('nioma-r2442-p02-incompat-')
    const runId = 'fixed-run-id-002'
    const { path } = await seedCheckpoint(stateDir, runId)
    const meta = buildRound2442CheckpointMeta(runId, 3)
    const base = mutateRealistic(loadCheckpoint(path, meta))
    saveCheckpointAtomic(path, base)
    const cases: Array<{ name: string; mutate: (state: CheckpointState) => void }> = [
      { name: 'model', mutate: (s) => { s.model = 'deepseek-chat' } },
      { name: 'budget_fingerprint', mutate: (s) => { s.budgetFingerprint = 'deadbeef' } },
      { name: 'config_fingerprint', mutate: (s) => { s.configFingerprint = 'badconfig' } },
      { name: 'scenario_order', mutate: (s) => { s.scenarios = [...s.scenarios].reverse() } },
      { name: 'budget_limits', mutate: (s) => { s.budgetLimits = { ...s.budgetLimits, maxRequests: 999 } } },
      { name: 'price', mutate: (s) => { s.price = { ...ROUND_2442_PRICE, inputPerMillionTokens: 99 } } },
    ]
    for (const item of cases) {
      const state = structuredClone(base)
      item.mutate(state)
      saveCheckpointAtomic(path, state)
      const raw = readFileSync(path, 'utf8')
      await expect(
        createRound2442DryRun({ stateDir, runId, repeats: 3, resume: true }),
        `case ${item.name}`,
      ).rejects.toThrow()
      expect(readFileSync(path, 'utf8'), item.name).toBe(raw)
    }
    // 损坏 JSON
    writeFileSync(path, '{not-json', 'utf8')
    const corruptRaw = readFileSync(path, 'utf8')
    await expect(
      createRound2442DryRun({ stateDir, runId, repeats: 3, resume: true }),
    ).rejects.toThrow(/损坏|checkpoint/)
    expect(readFileSync(path, 'utf8')).toBe(corruptRaw)
    // 预算指纹不一致（重新写回合法 JSON 但不同预算配置）
    const wrongBudget = structuredClone(base)
    wrongBudget.budgetFingerprint = 'ffffffffffffffff'
    saveCheckpointAtomic(path, wrongBudget)
    const raw2 = readFileSync(path, 'utf8')
    await expect(
      createRound2442DryRun({ stateDir, runId, repeats: 3, resume: true }),
    ).rejects.toThrow(/预算指纹不一致|拒绝恢复/)
    expect(readFileSync(path, 'utf8')).toBe(raw2)
  })

  it('已有真实评测状态（非 dry-run）遭遇同 runId dry-run：拒绝覆盖且预算保持', async () => {
    const stateDir = tempDir('nioma-r2442-p02-real-')
    const runId = 'real-eval-run-001'
    const { path } = await seedCheckpoint(stateDir, runId)
    const meta = buildRound2442CheckpointMeta(runId, 3)
    const real = mutateRealistic(loadCheckpoint(path, meta))
    real.budget.requests = 110
    real.budget.costAmount = 9.5
    saveCheckpointAtomic(path, real)
    const rawBefore = readFileSync(path, 'utf8')
    await expect(createRound2442DryRun({ stateDir, runId, repeats: 3 })).rejects.toThrow(/已存在/)
    await expect(
      createRound2442DryRun({ stateDir, runId, repeats: 3, resume: true }),
    ).resolves.toMatchObject({
      checkpointResume: {
        openMode: 'resume_validated_readonly',
        existingPreserved: { requests: 110, costAmount: 9.5 },
      },
    })
    expect(readFileSync(path, 'utf8')).toBe(rawBefore)
  })

  it('并发使用同一 runId：只有一个写入者，其余拒绝', async () => {
    const stateDir = tempDir('nioma-r2442-p02-concurrent-')
    const runId = 'concurrent-run-001'
    const results = await Promise.allSettled([
      createRound2442DryRun({ stateDir, runId, repeats: 3 }),
      createRound2442DryRun({ stateDir, runId, repeats: 3 }),
    ])
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    const checkpoint = loadCheckpoint(
      resolveRunStatePaths(stateDir, runId).checkpointPath,
      buildRound2442CheckpointMeta(runId, 3),
    )
    expect(checkpoint.budget.requests).toBe(0)
    expect(checkpoint.tasks).toEqual({})
  })

  it('写入失败后原 checkpoint 文件不变', async () => {
    const dir = tempDir('nioma-r2442-p02-writefail-')
    const path = join(dir, 'checkpoint.json')
    const meta = buildRound2442CheckpointMeta('write-fail-001', 3)
    const state = createEmptyFor(meta)
    state.budget.requests = 5
    saveCheckpointAtomic(path, state)
    const original = readFileSync(path, 'utf8')
    chmodSync(dir, 0o555)
    try {
      expect(() => saveCheckpointAtomic(path, { ...state, budget: { ...state.budget, requests: 99 } })).toThrow()
    } finally {
      chmodSync(dir, 0o755)
    }
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(JSON.parse(original).budget.requests).toBe(5)
  })

  it('预算耗尽/已有未确认预留时请求前守卫拒绝，fetch 调用数为 0', async () => {
    const reason = evaluatePreRequestGuard({
      dryRun: false,
      authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
      budgetExceeded: { exceeded: true, reason: 'cost' },
    })
    expect(reason.allowed).toBe(false)
    expect(reason.category).toBe('budget_exceeded')
    const pending = evaluatePreRequestGuard({
      dryRun: false,
      authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
      pendingReservations: 2,
    })
    expect(pending.allowed).toBe(false)
    expect(pending.category).toBe('pending_reservation')
    const spy = createCountingFetchSpy()
    await expect(
      guardedRequestFetch({
        guard: {
          dryRun: false,
          authorization: { authorized: true, credentialsAvailable: true, allowRealNetwork: true },
          budgetExceeded: { exceeded: true, reason: 'requests' },
        },
        fetchImpl: spy.fetchImpl,
        url: 'http://127.0.0.1:1/v1/chat/completions',
      }),
    ).rejects.toBeInstanceOf(GuardRejectedError)
    expect(spy.count()).toBe(0)
  })

  it('零授权守卫场景与正向对照：全部由实际结果计算，正向对照仅进入本地计数边界', async () => {
    const stateDir = tempDir('nioma-r2442-p02-guard-')
    const report = await createRound2442DryRun({ stateDir, repeats: 3 })
    expect(report.zeroGrantGuard.scenarios.length).toBeGreaterThanOrEqual(7)
    for (const item of report.zeroGrantGuard.scenarios) {
      expect(item.rejected, item.name).toBe(true)
      expect(item.rejectedByGuard, item.name).toBe(true)
      expect(item.fetchCalls, item.name).toBe(0)
      expect(item.verified, item.name).toBe(true)
    }
    expect(report.zeroGrantGuard.positiveControl.verified).toBe(true)
    expect(report.zeroGrantGuard.positiveControl.fetchCalls).toBe(1)
    expect(report.zeroGrantGuard.positiveControl.usedLocalMockOnly).toBe(true)
    expect(report.zeroGrantGuard.dryRunRealFetchCalls).toBe(0)
    expect(report.zeroGrantGuard.verified).toBe(true)
    expect(report.realModelCalls).toBe(0)
    expect(report.networkRequestsMade).toBe(0)
    // preconditions 不再硬编码 pass：未执行的 Pi SDK 检查为 not_run
    const sdkPre = report.preconditions.find((item) => item.name.includes('Pi SDK'))
    expect(sdkPre?.status).toBe('not_run')
    expect(report.preconditions.some((item) => item.status === 'pending')).toBe(true)
    for (const pre of report.preconditions) {
      if (pre.status === 'pass') expect(pre.detail.length).toBeGreaterThan(0)
    }
  })
})

function createEmptyFor(meta: ReturnType<typeof buildRound2442CheckpointMeta>): CheckpointState {
  return {
    version: 2,
    runId: meta.runId,
    provider: meta.provider,
    model: meta.model,
    configFingerprint: meta.configFingerprint,
    budgetFingerprint: meta.budgetFingerprint,
    modes: [...meta.modes],
    scenarios: [...meta.scenarios],
    repeat: meta.repeat,
    price: meta.price ? { ...meta.price } : null,
    budgetLimits: { ...meta.budgetLimits },
    budget: {
      version: 1,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      usageUnavailableRequests: 0,
      costAmount: 0,
      costIncomplete: false,
      costCurrency: 'CNY',
      exceededReason: null,
      stoppedReason: null,
      pendingReservations: [],
    },
    updatedAt: new Date().toISOString(),
    tasks: {},
  }
}

void existsSync
void mkdirSync
void taskKey
void ROUND_2442_LIMITS
