import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  REAL_EVAL_TASKS,
  createMockRealEvalAdapter,
  parseRealEvalOptions,
  readLedgerCost,
  runRealEval,
  type RealEvalAdapter,
  type RealEvalPreflight,
  type RealEvalReport,
} from './real-eval'

const okPreflight: RealEvalPreflight = { ok: true, message: 'ok' }

function stubAdapter(overrides: Partial<RealEvalAdapter> = {}): RealEvalAdapter {
  const spent = { spentCny: 0, reportedCny: 0, estimatedCny: 0, entries: 0 }
  return {
    label: 'stub',
    preflight: async () => okPreflight,
    runTask: async (task) => {
      spent.spentCny += 0.5
      spent.reportedCny += 0.5
      spent.entries += 1
      return {
        id: task.id,
        title: task.title,
        focus: task.focus,
        passed: true,
        status: 'passed' as const,
        durationMs: 1,
        answerPreview: '',
        changedFiles: [],
      }
    },
    spent: () => ({ ...spent }),
    ...overrides,
  }
}

describe('真实模型评测入口（默认不调用付费模型）', () => {
  it('未授权时不执行任何任务，输出 not-run 原因', async () => {
    let called = 0
    const adapter = stubAdapter({
      runTask: async () => {
        called += 1
        throw new Error('should not run')
      },
    })
    let written: RealEvalReport | null = null
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 5, dryRun: false, mock: false, outDir: '' },
      adapter,
      { writeReport: (value) => { written = value } },
    )
    expect(report.status).toBe('not-run')
    expect(report.reason).toContain('未获得真实模型调用授权')
    expect(called).toBe(0)
    expect(written?.status).toBe('not-run')
  })

  it('预算超过 10 元或未确认预算时拒绝执行', async () => {
    const adapter = stubAdapter()
    const over = await runRealEval(
      { authorized: true, budgetCny: 11, maxTasks: 5, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(over.status).toBe('not-run')
    expect(over.reason).toContain('10 元')
    const zero = await runRealEval(
      { authorized: true, budgetCny: 0, maxTasks: 5, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(zero.status).toBe('not-run')
  })

  it('dry-run 只做预检并输出任务计划，不执行任务', async () => {
    let called = 0
    const adapter = stubAdapter({
      runTask: async () => {
        called += 1
        throw new Error('no run in dry-run')
      },
    })
    const report = await runRealEval(
      { authorized: true, budgetCny: 5, maxTasks: 3, dryRun: true, mock: false, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('dry-run')
    expect(report.plannedTasks).toHaveLength(3)
    expect(report.preflight?.ok).toBe(true)
    expect(called).toBe(0)
  })

  it('预检失败时返回 not-run 并保留诊断码，不调用模型', async () => {
    let called = 0
    const adapter = stubAdapter({
      preflight: async () => ({ ok: false, code: 'NO_CREDENTIALS', message: '缺少凭据' }),
      runTask: async () => {
        called += 1
        throw new Error('no')
      },
    })
    const report = await runRealEval(
      { authorized: true, budgetCny: 5, maxTasks: 2, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('not-run')
    expect(report.reason).toContain('NO_CREDENTIALS')
    expect(called).toBe(0)
  })

  it('参数校验：预算非正/超上限、任务数超 20 被拒绝', () => {
    const badBudget = parseRealEvalOptions(['--confirm-budget', '20'], {})
    expect(badBudget.errors.join(' ')).toContain('10 元')
    const badTasks = parseRealEvalOptions(['--tasks', '21'], {})
    expect(badTasks.errors.join(' ')).toContain('20')
    const ok = parseRealEvalOptions(
      ['--confirm-budget', '5', '--tasks', '4', '--dry-run'],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(ok.errors).toEqual([])
    expect(ok.options).toMatchObject({ authorized: true, budgetCny: 5, maxTasks: 4, dryRun: true })
  })

  it('本地 Mock Provider 自检：任务编排、真实断言与结果写入均通过（不调用付费模型）', async () => {
    let written: RealEvalReport | null = null
    const adapter = createMockRealEvalAdapter()
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 4, dryRun: false, mock: true, outDir: '' },
      adapter,
      { writeReport: (value) => { written = value } },
    )
    expect(report.mode).toBe('mock')
    expect(report.status).toBe('passed')
    expect(report.source).toBe('local-mock')
    expect(report.tasks).toHaveLength(4)
    expect(report.tasks.every((task) => task.passed)).toBe(true)
    expect(written).not.toBeNull()
    expect(written!.tasks.map((task) => task.id)).toEqual(REAL_EVAL_TASKS.slice(0, 4).map((task) => task.id))
    expect(report.budget.spentCny).toBeCloseTo(1.6)
  })

  it('Mock 适配器任务失败时保留失败原因，不伪造成功', async () => {
    const adapter = createMockRealEvalAdapter({ failTaskId: 'R2-implement-edit' })
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 2, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('failed')
    expect(report.tasks[0]?.passed).toBe(true)
    expect(report.tasks[1]?.passed).toBe(false)
    expect(report.tasks[1]?.objectiveFailure).toBeTruthy()
  })

  it('预算达到上限/并发预留不足时立即停止后续任务并记录', async () => {
    let taskCount = 0
    const adapter = createMockRealEvalAdapter({ costPerTaskCny: 0.4 })
    const wrapped: RealEvalAdapter = {
      ...adapter,
      runTask: async (task) => {
        taskCount += 1
        return adapter.runTask(task)
      },
    }
    const report = await runRealEval(
      { authorized: false, budgetCny: 1, maxTasks: 6, dryRun: false, mock: true, outDir: '' },
      wrapped,
    )
    expect(report.status).toBe('budget-stopped')
    expect(report.budget.stopped).toBe(true)
    expect(report.budget.stopReason).toBeTruthy()
    // 预留 0.5 元：0 → 0.4 后，0.4+0.5=0.9≤1 再跑 1 个 → 0.8；0.8+0.5>1 停止，不超额。
    expect(taskCount).toBe(2)
    expect(report.budget.spentCny).toBeLessThanOrEqual(1)
  })

  it('真实调用抛错时保留实际错误信息', async () => {
    const adapter = stubAdapter({
      runTask: async (task) => {
        throw new Error(`provider 401: ${task.id} unauthorized`)
      },
    })
    const report = await runRealEval(
      { authorized: true, budgetCny: 5, maxTasks: 1, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('failed')
    expect(report.tasks[0]?.status).toBe('error')
    expect(report.tasks[0]?.error).toContain('provider 401')
  })

  it('账本费用缺失时使用保守估算并区分 reported/estimated', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-real-cost-'))
    try {
      const entries = [
        {
          version: 1,
          turnId: 't1',
          sessionId: 's1',
          source: 'user',
          status: 'done',
          at: 1,
          input: 1000,
          output: 500,
          cacheRead: 200,
          cacheWrite: 0,
          cost: 0.5,
          costCurrency: 'CNY',
          costSource: 'reported',
        },
        {
          version: 1,
          turnId: 't2',
          sessionId: 's2',
          source: 'child',
          status: 'done',
          at: 2,
          input: 1000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
        },
      ]
      const { writeFileSync } = require('node:fs') as typeof import('node:fs')
      writeFileSync(join(dir, 'usage-ledger.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n'))
      const cost = readLedgerCost(dir)
      expect(cost.entries).toBe(2)
      expect(cost.reportedCny).toBeCloseTo(0.5)
      expect(cost.estimatedCny).toBeCloseTo(0.013)
      expect(cost.spentCny).toBeCloseTo(0.513)
      expect(readFileSync(join(dir, 'usage-ledger.jsonl'), 'utf8')).toContain('t2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
