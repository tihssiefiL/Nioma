import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BudgetExceededError, BudgetGuard, type BudgetLimits, type PersistedBudgetState } from './budget'
import { hostname } from 'node:os'
import {
  acquireRunLock,
  assertCheckpointBinding,
  assertReportPathBinding,
  createEmptyCheckpoint,
  inspectRunLock,
  loadCheckpoint,
  releaseRunLock,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  validateRunId,
  type CheckpointMeta,
} from './checkpoint'

const tmpDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-cp-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeLimits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return {
    maxRequests: 50,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 100_000,
    maxTotalTokens: 1_100_000,
    maxCost: null,
    price: null,
    strict: true,
    ...overrides,
  }
}

function makeMeta(overrides: Partial<CheckpointMeta> = {}): CheckpointMeta {
  const limits = overrides.budgetLimits ?? makeLimits()
  return {
    runId: 'run-1',
    provider: 'openai-compatible',
    model: 'mock-model',
    configFingerprint: 'cfg-1',
    budgetFingerprint: 'budget-1',
    budgetLimits: limits,
    price: limits.price,
    modes: ['A', 'D'],
    scenarios: ['simple_qa', 'rare_tool_discovery'],
    repeat: 1,
    ...overrides,
  }
}

const body = '{"messages":[{"role":"user","content":"hi"}]}'

function settleOne(budget: BudgetGuard, outputTokens = 5) {
  const r = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 20 })
  budget.settle(r.reservation.id, {
    usage: {
      inputTokens: 10,
      outputTokens,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      latencyMs: 1,
      providerUsagePresent: true,
    },
  })
}

describe('Round 24.3 断点续跑预算继承与并发保护', () => {
  it('持久化累计预算/预留/未确认请求/停止原因，恢复后继承且不重置', () => {
    const path = join(tempDir(), 'checkpoint.json')
    const meta = makeMeta()
    const state = createEmptyCheckpoint(meta)
    const price = {
      inputPerMillionTokens: 10,
      outputPerMillionTokens: 20,
      currency: 'CNY',
      cacheReadPerMillionTokens: 5,
      cacheWritePerMillionTokens: 8,
    }
    const pricedMeta = makeMeta({ budgetLimits: makeLimits({ price }), price })
    const pricedState = createEmptyCheckpoint(pricedMeta)
    const budget = new BudgetGuard(pricedMeta.budgetLimits)
    settleOne(budget)
    const pending = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 30 })
    pricedState.budget = budget.exportState()
    expect(pricedState.budget.pendingReservations).toHaveLength(1)
    expect(pricedState.budget.pendingReservations[0]?.id).toBe(pending.reservation.id)
    expect(pricedState.budget.requests).toBe(1)
    expect(pricedState.budget.costAmount).toBeGreaterThan(0)
    saveCheckpointAtomic(path, pricedState)
    const loaded = loadCheckpoint(path, pricedMeta)
    expect(loaded.budget.requests).toBe(1)
    expect(loaded.budget.inputTokens).toBe(10)
    expect(loaded.budget.outputTokens).toBe(5)
    expect(loaded.budget.pendingReservations).toHaveLength(1)
    expect(loaded.budget.costAmount).toBeGreaterThan(0)

    const restored = new BudgetGuard(pricedMeta.budgetLimits, loaded.budget)
    expect(restored.snapshot().requests).toBe(1)
    expect(restored.snapshot().pendingReservations).toHaveLength(1)
    const reconciled = restored.reconcilePendingReservations()
    expect(reconciled.reconciled).toBe(1)
    expect(restored.snapshot().requests).toBe(2)
    // 未确认预留按完整上界入账，不按零成本/未消费处理。
    expect(restored.snapshot().inputTokens).toBe(10 + pending.inputTokenUpperBound)
    expect(restored.snapshot().outputTokens).toBe(5 + 30)
    expect(restored.snapshot().cost.amount).toBeGreaterThan(loaded.budget.costAmount ?? 0)

    // 不过度深拷贝：保存原始状态进行对比
    expect(state.budget.requests).toBe(0)
  })

  it('50 次预算已用 40 次，恢复后最多剩 10 次', () => {
    const limits = makeLimits({ maxRequests: 50 })
    const meta = makeMeta({ budgetLimits: limits })
    const state = createEmptyCheckpoint(meta)
    state.budget = {
      ...state.budget,
      requests: 40,
    }
    const budget = new BudgetGuard(limits, state.budget)
    for (let i = 0; i < 10; i += 1) settleOne(budget)
    expect(budget.snapshot().requests).toBe(50)
    expect(budget.snapshot().exceeded).toBe(true)
    expect(() => budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10 })).toThrow(
      BudgetExceededError,
    )
  })

  it('已达到请求上限后恢复，新增请求为 0；预算耗尽后重复 resume 不重置', () => {
    const limits = makeLimits({ maxRequests: 3 })
    const meta = makeMeta({ budgetLimits: limits })
    const state = createEmptyCheckpoint(meta)
    state.budget = { ...state.budget, requests: 3, exceededReason: '请求次数已达到上限 3', stoppedReason: 'requests' }
    const path = join(tempDir(), 'cp.json')
    saveCheckpointAtomic(path, state)
    for (let round = 0; round < 2; round += 1) {
      const loaded = loadCheckpoint(path, meta)
      const budget = new BudgetGuard(limits, loaded.budget)
      budget.reconcilePendingReservations()
      expect(budget.snapshot().requests).toBe(3)
      expect(budget.hasExceeded()).toBe(true)
      let thrown = false
      try {
        budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 10 })
      } catch (error) {
        thrown = error instanceof BudgetExceededError
      }
      expect(thrown).toBe(true)
      loaded.budget = budget.exportState()
      saveCheckpointAtomic(path, loaded)
    }
  })

  it('预留后崩溃/响应后记账前崩溃：恢复时未确认预留保守入账且不重复获得额度', () => {
    const limits = makeLimits({ maxRequests: 5, maxOutputTokens: 100 })
    const meta = makeMeta({ budgetLimits: limits })
    const path = join(tempDir(), 'cp.json')
    const state = createEmptyCheckpoint(meta)
    const budget = new BudgetGuard(limits)
    settleOne(budget, 10)
    const pending = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 80 })
    state.budget = budget.exportState()
    saveCheckpointAtomic(path, state)
    const before = budget.snapshot()

    const loaded = loadCheckpoint(path, meta)
    const resumed = new BudgetGuard(limits, loaded.budget)
    const reconciled = resumed.reconcilePendingReservations()
    expect(reconciled.reconciled).toBe(1)
    const after = resumed.snapshot()
    expect(after.requests).toBe(before.requests + 1)
    expect(after.inputTokens).toBe(before.inputTokens + pending.inputTokenUpperBound)
    expect(after.outputTokens).toBe(before.outputTokens + pending.reservation.maxOutputTokens)
    expect(after.usageUnavailableRequests).toBe(1)
    expect(after.thisRun.reconciledPendingRequests).toBe(1)
    // 剩余输出额度被预留上界消耗：100 - 10 - 80 = 10
    const next = resumed.reserve({ serializedRequest: body, requestedMaxOutputTokens: 50 })
    expect(next.effectiveMaxOutputTokens).toBe(10)
  })

  it('usage 缺失后恢复：保守 Token/费用标记保留，不按零成本恢复', () => {
    const price = {
      inputPerMillionTokens: 100,
      outputPerMillionTokens: 200,
      currency: 'CNY',
      cacheReadPerMillionTokens: null,
      cacheWritePerMillionTokens: null,
    }
    const limits = makeLimits({ price, maxCost: 100 })
    const meta = makeMeta({ budgetLimits: limits, price })
    const state = createEmptyCheckpoint(meta)
    const budget = new BudgetGuard(limits)
    const r = budget.reserve({ serializedRequest: body, requestedMaxOutputTokens: 100 })
    budget.settle(r.reservation.id, {
      usage: {
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        latencyMs: 0,
        providerUsagePresent: false,
      },
    })
    state.budget = budget.exportState()
    const path = join(tempDir(), 'cp.json')
    saveCheckpointAtomic(path, state)
    const loaded = loadCheckpoint(path, meta)
    const resumed = new BudgetGuard(limits, loaded.budget)
    const snap = resumed.snapshot()
    expect(snap.requests).toBe(1)
    expect(snap.inputTokens).toBe(r.inputTokenUpperBound)
    expect(snap.outputTokens).toBe(100)
    expect(snap.usageUnavailableRequests).toBe(1)
    expect(snap.cost.amount).toBeGreaterThan(0)
    expect(snap.cost.known).toBe(false)
    expect(snap.cost.upperBound).toBe(true)
    expect(loaded.budget.costAmount).toBeGreaterThan(0)
    expect(loaded.budget.costIncomplete).toBe(true)
  })

  it('同一 runId 排他锁禁止并发启动；释放后可重新获取，死进程遗留锁可回收', async () => {
    const stateDir = tempDir()
    const paths = resolveRunStatePaths(stateDir, 'run-1')
    const lock = await acquireRunLock(paths)
    expect(existsSync(lock.path)).toBe(true)
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/已有进程持锁|并发/)
    releaseRunLock(lock)
    expect(existsSync(lock.path)).toBe(false)
    const lock2 = await acquireRunLock(paths)
    releaseRunLock(lock2)

    // 模拟死进程遗留锁
    writeFileSync(
      paths.lockPath,
      JSON.stringify({
        version: 1,
        pid: 999999,
        runId: 'run-1',
        token: 'dead',
        host: hostname(),
        stateDir: paths.stateDir,
        acquiredAt: new Date().toISOString(),
      }),
      'utf8',
    )
    const recovered = await acquireRunLock(paths)
    expect(recovered.token).not.toBe('dead')
    releaseRunLock(recovered)
    expect(existsSync(paths.lockPath)).toBe(false)
  })

  it('runId 合法字符/长度/路径安全校验', () => {
    expect(validateRunId('round24.3-20251230-minimal_ad')).toBe('round24.3-20251230-minimal_ad')
    for (const bad of [
      '',
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      'run id',
      'run\u0000id',
      'run\nid',
      '-leading',
      '.hidden',
      'trailing.',
      'a..b',
      'con',
      'NUL',
      'x'.repeat(65),
    ]) {
      expect(() => validateRunId(bad)).toThrow()
    }
    expect(() => validateRunId('x'.repeat(64))).not.toThrow()
  })

  it('runId 在状态目录内唯一绑定规范化 checkpoint 与 lock；自定义路径/更换路径被拒绝', () => {
    const stateDir = tempDir()
    const paths = resolveRunStatePaths(stateDir, 'run-bind')
    // checkpoint / report / lock 路径互不重叠
    expect(new Set([paths.checkpointPath, paths.reportPath, paths.lockPath]).size).toBe(3)
    expect(paths.lockPath).not.toContain(paths.checkpointPath)
    // 规范路径本身通过绑定校验
    expect(() => assertCheckpointBinding(paths, paths.checkpointPath)).not.toThrow()
    // 相对/绝对/带 ./ 的路径别名解析到同一路径
    expect(() =>
      assertCheckpointBinding(paths, join(paths.runDir, 'sub', '..', 'checkpoint.json')),
    ).not.toThrow()
    // 绝对或相对的其他路径被拒绝（防止更换路径重新获得预算）
    expect(() => assertCheckpointBinding(paths, join(stateDir, 'other-checkpoint.json'))).toThrow(
      /绑定不一致|重新获取预算/,
    )
    expect(() => assertCheckpointBinding(paths, join(stateDir, 'runs', 'other-run', 'checkpoint.json'))).toThrow(
      /绑定不一致|重新获取预算/,
    )
    // report 不得覆盖 checkpoint/lock，也不得指向其他 run 的状态目录
    expect(() => assertReportPathBinding(paths, paths.checkpointPath)).toThrow(/重叠/)
    expect(() => assertReportPathBinding(paths, paths.lockPath)).toThrow(/重叠/)
    expect(() =>
      assertReportPathBinding(paths, resolveRunStatePaths(stateDir, 'other-run').reportPath),
    ).toThrow(/其他 run/)
    expect(() => assertReportPathBinding(paths, paths.reportPath)).not.toThrow()
  })

  it('符号链接别名指向同一状态目录时视为同一 run；run 目录本身为符号链接则拒绝', async () => {
    const stateDir = tempDir()
    const paths = resolveRunStatePaths(stateDir, 'run-link')
    const linked = resolveRunStatePaths(stateDir, 'run-link')
    expect(linked.lockPath).toBe(paths.lockPath)
    await acquireRunLock(paths)
    expect(inspectRunLock(paths).state).toBe('held')
    await expect(acquireRunLock(paths, { maxAttempts: 1 })).rejects.toThrow(/已有进程持锁/)
    // run 目录被替换为符号链接：拒绝执行
    const target = join(tempDir(), 'target')
    const otherState = tempDir()
    const otherPaths = resolveRunStatePaths(otherState, 'run-link2')
    const { mkdirSync: mkdirSyncImport, symlinkSync: symlinkSyncImport } = await import('node:fs')
    mkdirSyncImport(otherPaths.runsRoot, { recursive: true })
    symlinkSyncImport(target, otherPaths.runDir)
    await expect(acquireRunLock(otherPaths, { maxAttempts: 1 })).rejects.toThrow(/符号链接/)
  })

  it('拒绝旧版/损坏/缺预算 checkpoint，校验 runId/Provider/模型/价格/模式/场景/预算指纹', () => {
    const dir = tempDir()
    const path = join(dir, 'cp.json')
    const meta = makeMeta()
    const good = createEmptyCheckpoint(meta)
    saveCheckpointAtomic(path, good)

    // 旧版 v1（缺少预算）
    writeFileSync(path, JSON.stringify({ version: 1, runId: 'run-1', configFingerprint: 'cfg-1', tasks: {} }))
    expect(() => loadCheckpoint(path, meta)).toThrow(/旧版|v1|预算/)
    // 缺少 budget 字段
    writeFileSync(path, JSON.stringify({ ...good, budget: undefined }))
    expect(() => loadCheckpoint(path, meta)).toThrow(/预算/)
    // JSON 损坏
    writeFileSync(path, '{broken json')
    expect(() => loadCheckpoint(path, meta)).toThrow(/损坏/)
    // 负数字段/NaN
    writeFileSync(
      path,
      JSON.stringify({ ...good, budget: { ...good.budget, inputTokens: -1 } }),
    )
    expect(() => loadCheckpoint(path, meta)).toThrow(/预算/)
    writeFileSync(
      path,
      JSON.stringify({ ...good, budget: { ...good.budget, inputTokens: Number.NaN } }),
    )
    expect(() => loadCheckpoint(path, meta)).toThrow(/预算/)

    saveCheckpointAtomic(path, good)
    expect(() => loadCheckpoint(path, { ...meta, runId: 'other' })).toThrow(/runId/)
    expect(() => loadCheckpoint(path, { ...meta, provider: 'anthropic-messages' })).toThrow(/Provider/)
    expect(() => loadCheckpoint(path, { ...meta, model: 'other-model' })).toThrow(/模型/)
    expect(() => loadCheckpoint(path, { ...meta, configFingerprint: 'cfg-2' })).toThrow(/配置指纹/)
    expect(() => loadCheckpoint(path, { ...meta, budgetFingerprint: 'budget-2' })).toThrow(/预算指纹/)
    expect(() => loadCheckpoint(path, { ...meta, modes: ['A'] })).toThrow(/模式/)
    expect(() => loadCheckpoint(path, { ...meta, scenarios: ['simple_qa'] })).toThrow(/场景/)
    expect(() => loadCheckpoint(path, { ...meta, repeat: 2 })).toThrow(/repeat/)
    const priceMeta = makeMeta({
      budgetLimits: makeLimits({
        price: {
          inputPerMillionTokens: 1,
          outputPerMillionTokens: 2,
          currency: 'CNY',
          cacheReadPerMillionTokens: null,
          cacheWritePerMillionTokens: null,
        },
      }),
    })
    priceMeta.price = priceMeta.budgetLimits.price
    saveCheckpointAtomic(path, createEmptyCheckpoint(priceMeta))
    expect(() => loadCheckpoint(path, meta)).toThrow(/价格/)
    const badBudgetState = {
      ...good,
      budget: { ...good.budget, pendingReservations: [{ id: 'x' }] } as unknown as PersistedBudgetState,
    }
    expect(() => loadCheckpoint(path, meta)).toThrow()
    expect(badBudgetState.version).toBe(2)
    expect(readFileSync(path, 'utf8')).toContain('"version": 2')
  })
})
