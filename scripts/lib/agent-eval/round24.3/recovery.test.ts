import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BudgetLimits, PersistedBudgetState } from './budget'
import {
  createEmptyCheckpoint,
  loadCheckpoint,
  resolveRunStatePaths,
  saveCheckpointAtomic,
  type CheckpointMeta,
} from './checkpoint'
import { ROUND_2421_SCENARIOS } from '../round24.2.1/scenarios'
import { budgetFingerprint, configFingerprint, runRealEval } from './runner'
import type { RealEvalConfig } from './config'

const tmpDirs: string[] = []
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-recovery-'))
  tmpDirs.push(dir)
  return dir
}

function baseConfig(overrides: Partial<RealEvalConfig> = {}): RealEvalConfig {
  const dir = tempDir()
  const runId = overrides.runId ?? `recovery-${Math.random().toString(36).slice(2, 10)}`
  const stateDir = overrides.stateDir ?? dir
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: ['A'],
    provider: 'openai-compatible',
    model: 'mock-model',
    scenarios: ['simple_qa'],
    maxRequests: 50,
    maxInputTokens: 5_000_000,
    maxOutputTokens: 500_000,
    maxTotalTokens: 10_000_000,
    maxCost: null,
    price: null,
    strictBudget: true,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
    failStop: true,
    resume: true,
    stateDir,
    checkpointPath: paths.checkpointPath,
    reportPath: paths.reportPath,
    workspaceRoot: null,
    runId,
    repeat: 1,
    costGuarantee: 'none',
    ...overrides,
  }
}

function limitsFor(config: RealEvalConfig): BudgetLimits {
  return {
    maxRequests: config.maxRequests,
    maxInputTokens: config.maxInputTokens,
    maxOutputTokens: config.maxOutputTokens,
    maxTotalTokens: config.maxTotalTokens,
    maxCost: config.maxCost,
    price: config.price,
    strict: config.strictBudget,
  }
}

function metaFor(config: RealEvalConfig): CheckpointMeta {
  return {
    runId: config.runId,
    provider: config.provider,
    model: config.model,
    configFingerprint: configFingerprint(config),
    budgetFingerprint: budgetFingerprint(config),
    budgetLimits: limitsFor(config),
    price: config.price,
    modes: config.modes,
    scenarios: config.scenarios,
    repeat: config.repeat,
  }
}

function seedCheckpoint(config: RealEvalConfig, budget: Partial<PersistedBudgetState>): void {
  const meta = metaFor(config)
  const state = createEmptyCheckpoint(meta)
  state.budget = { ...state.budget, ...budget }
  saveCheckpointAtomic(config.checkpointPath, state)
}

function envFor() {
  return {
    NIOMA_EVAL_API_KEY: 'sk-recovery-test-1234567890',
    NIOMA_EVAL_BASE_URL: 'https://example.invalid/v1',
    HOME: '/Users/recovery-user',
  }
}

function makeProvider(options: { delayMs?: number } = {}) {
  let calls = 0
  return {
    provider: {
      async complete() {
        calls += 1
        if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
        return {
          content: 'pong',
          toolCalls: [],
          usage: {
            inputTokens: 100,
            outputTokens: 20,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            providerUsagePresent: true,
          },
          latencyMs: 1,
          finishReason: 'stop',
        }
      },
    },
    calls: () => calls,
  }
}

describe('Round 24.3 断点续跑集成（runRealEval）', () => {
  it('50 次预算已使用 40 次，恢复后最多发起 10 次请求', async () => {
    const scenarioIds = ROUND_2421_SCENARIOS.slice(0, 12).map((scenario) => scenario.id)
    const config = baseConfig({
      scenarios: scenarioIds,
      maxRequests: 50,
    })
    seedCheckpoint(config, { requests: 40 })
    const provider = makeProvider()
    const report = await runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    expect(provider.calls()).toBe(10)
    expect(report.realModelCalls).toBe(10)
    expect(report.summary?.stoppedByBudget).toBe(true)
    const budget = report.summary?.budget as {
      requests: number
      cumulative: { requests: number }
      thisRun: { requests: number }
    }
    expect(budget.requests).toBe(50)
    expect(budget.cumulative.requests).toBe(50)
    expect(budget.thisRun.requests).toBe(10)
  })

  it('已达到请求上限后恢复，新增请求为 0', async () => {
    const config = baseConfig({ scenarios: ['simple_qa', 'pure_chat'], maxRequests: 5 })
    seedCheckpoint(config, {
      requests: 5,
      exceededReason: '请求次数已达到上限 5',
      stoppedReason: 'requests',
    })
    const provider = makeProvider()
    const report = await runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    expect(provider.calls()).toBe(0)
    expect(report.realModelCalls).toBe(0)
    expect(report.summary?.stoppedByBudget).toBe(true)
    const budget = report.summary?.budget as {
      requests: number
      thisRun: { requests: number }
    }
    expect(budget.requests).toBe(5)
    expect(budget.thisRun.requests).toBe(0)
  })

  it('预留后崩溃 / Provider 响应后记账前崩溃：恢复时按预留上界保守入账', async () => {
    const config = baseConfig({
      scenarios: ['simple_qa'],
      maxRequests: 5,
      maxOutputTokens: 150,
    })
    seedCheckpoint(config, {
      requests: 0,
      pendingReservations: [
        {
          id: 'res-crashed-1',
          taskKey: 'simple_qa:A:0',
          requestIndex: 0,
          createdAt: new Date().toISOString(),
          method: 'utf8-bytes-json-body-v1',
          inputTokenUpperBound: 500,
          maxOutputTokens: 100,
          costUpperBound: null,
          currency: null,
        },
      ],
    })
    const provider = makeProvider()
    const report = await runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    expect(provider.calls()).toBe(1)
    expect(report.warnings.some((warning) => warning.includes('未确认预留'))).toBe(true)
    const budget = report.summary?.budget as {
      requests: number
      inputTokens: number
      outputTokens: number
      pendingReservations: unknown[]
      usageUnavailableRequests: number
      cumulative: { requests: number; inputTokens: number; outputTokens: number }
      thisRun: { requests: number; reconciledPendingRequests: number }
    }
    // 恢复预留计入 1 次请求 + 上界 500 输入/100 输出；本次新请求 1 次 + 实际 100/20。
    expect(budget.cumulative.requests).toBe(2)
    expect(budget.cumulative.inputTokens).toBe(600)
    expect(budget.cumulative.outputTokens).toBe(120)
    expect(budget.pendingReservations).toHaveLength(0)
    expect(budget.usageUnavailableRequests).toBe(1)
    expect(budget.thisRun.requests).toBe(1)
    expect(budget.thisRun.reconciledPendingRequests).toBe(1)
    const persisted = loadCheckpoint(config.checkpointPath, metaFor(config))
    expect(persisted.budget.pendingReservations).toHaveLength(0)
    expect(persisted.budget.requests).toBe(2)
  })

  it('usage 缺失后恢复：累计缺失记录与非零费用保留，不按零成本继续', async () => {
    const price = {
      inputPerMillionTokens: 10,
      outputPerMillionTokens: 20,
      currency: 'CNY',
      cacheReadPerMillionTokens: 5,
      cacheWritePerMillionTokens: 8,
    }
    const config = baseConfig({
      scenarios: ['simple_qa'],
      price,
      maxCost: 100,
      costGuarantee: 'local-upper-bound',
    })
    seedCheckpoint(config, {
      requests: 1,
      inputTokens: 500,
      outputTokens: 100,
      usageUnavailableRequests: 1,
      costAmount: 0.007,
      costIncomplete: true,
      costCurrency: 'CNY',
    })
    const provider = makeProvider()
    const report = await runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    expect(provider.calls()).toBe(1)
    const budget = report.summary?.budget as {
      requests: number
      usageUnavailableRequests: number
      cost: { known: boolean; upperBound: boolean; amount: number }
      cumulative: { requests: number; usageUnavailableRequests: number; cost: { known: boolean } }
    }
    expect(budget.cumulative.requests).toBe(2)
    expect(budget.cumulative.usageUnavailableRequests).toBe(1)
    expect(budget.cost.known).toBe(false)
    expect(budget.cost.upperBound).toBe(true)
    expect(budget.cost.amount).toBeGreaterThan(0.007)
    expect(report.summary?.providerActualUsage).toBe(false)
  })

  it('预算已耗尽后重复 resume：不重置额度、不再发起请求', async () => {
    const config = baseConfig({ scenarios: ['simple_qa', 'pure_chat'], maxRequests: 3 })
    seedCheckpoint(config, {
      requests: 3,
      inputTokens: 120,
      outputTokens: 20,
      exceededReason: '请求次数已达到上限 3',
      stoppedReason: 'requests',
    })
    const provider = makeProvider()
    for (let run = 0; run < 2; run += 1) {
      const report = await runRealEval(config, {
        providerClient: provider.provider,
        env: envFor(),
      })
      expect(provider.calls()).toBe(0)
      expect(report.realModelCalls).toBe(0)
      expect(report.summary?.stoppedByBudget).toBe(true)
      const budget = report.summary?.budget as {
        requests: number
        cumulative: { requests: number }
        thisRun: { requests: number }
      }
      expect(budget.requests).toBe(3)
      expect(budget.cumulative.requests).toBe(3)
      expect(budget.thisRun.requests).toBe(0)
    }
    // 第二次 resume 未重置 checkpoint 累计请求数
    const persisted = JSON.parse(readFileSync(config.checkpointPath, 'utf8')) as {
      budget: { requests: number }
    }
    expect(persisted.budget.requests).toBe(3)
  })

  it('并发启动同一 runId：第二个进程被排他锁拒绝，不重复消费预算', async () => {
    const config = baseConfig({ scenarios: ['pure_chat'] })
    const provider = makeProvider({ delayMs: 30 })
    const first = runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    const second = runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    await expect(second).rejects.toThrow(/持锁|并发|锁/)
    const firstReport = await first
    expect(provider.calls()).toBe(1)
    expect(firstReport.realModelCalls).toBe(1)
    // 完成后锁释放，可正常再次 resume（不会重复请求已完成任务）
    const third = await runRealEval(config, {
      providerClient: provider.provider,
      env: envFor(),
    })
    expect(third.summary?.tasksSkippedByResume).toBe(1)
    expect(provider.calls()).toBe(1)
  })

  it('checkpoint 损坏/旧版/配置不匹配/未启用 resume 拒绝恢复且不调用 Provider', async () => {
    const config = baseConfig({ scenarios: ['simple_qa'] })
    const provider = makeProvider()
    await runRealEval(config, { providerClient: provider.provider, env: envFor() })
    expect(provider.calls()).toBe(1)

    // 未启用 resume 时不覆盖已有 checkpoint
    await expect(
      runRealEval({ ...config, resume: false }, { providerClient: provider.provider, env: envFor() }),
    ).rejects.toThrow(/checkpoint 已存在/)
    expect(provider.calls()).toBe(1)

    // 旧版 v1
    const validContent = readFileSync(config.checkpointPath, 'utf8')
    writeFileSync(config.checkpointPath, JSON.stringify({ version: 1, runId: config.runId, tasks: {} }))
    await expect(
      runRealEval(config, { providerClient: provider.provider, env: envFor() }),
    ).rejects.toThrow(/旧版|v1|预算/)
    expect(provider.calls()).toBe(1)

    // 损坏 JSON
    writeFileSync(config.checkpointPath, '{broken')
    await expect(
      runRealEval(config, { providerClient: provider.provider, env: envFor() }),
    ).rejects.toThrow(/损坏/)
    expect(provider.calls()).toBe(1)

    // 配置不匹配（模型变化）
    writeFileSync(config.checkpointPath, validContent)
    await expect(
      runRealEval(
        { ...config, model: 'other-model' },
        { providerClient: provider.provider, env: envFor() },
      ),
    ).rejects.toThrow(/模型|配置指纹/)
    expect(provider.calls()).toBe(1)

    // 价格/预算变化
    await expect(
      runRealEval(
        {
          ...config,
          maxRequests: config.maxRequests + 1,
        },
        { providerClient: provider.provider, env: envFor() },
      ),
    ).rejects.toThrow(/预算|指纹/)
    expect(provider.calls()).toBe(1)
  })
})
