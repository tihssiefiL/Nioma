import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseUsageLedgerLine } from '../../../apps/desktop/src/main/services/usage-ledger'
import {
  REAL_EVAL_TASKS,
  captureProjectSnapshot,
  computeOverlap,
  createMockRealEvalAdapter,
  createRealEvalTasks,
  diffSnapshots,
  emptySpend,
  parseRealEvalOptions,
  readLedgerCost,
  runRealEval,
  type RealEvalAdapter,
  type RealEvalCheckContext,
  type RealEvalPreflight,
  type RealEvalReport,
  type RealEvalTaskDef,
  type RealEvalTaskOutcome,
} from './real-eval'

const okPreflight: RealEvalPreflight = { ok: true, message: 'ok' }
const temps: string[] = []
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of temps.splice(0)) {
    try {
      chmodSync(dir, 0o755)
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function stubAdapter(overrides: Partial<RealEvalAdapter> = {}): RealEvalAdapter {
  let spent = emptySpend()
  return {
    label: 'stub',
    preflight: async () => okPreflight,
    runTask: async (task) => {
      spent = {
        ...spent,
        spentCny: spent.spentCny + 0.5,
        reportedCny: spent.reportedCny + 0.5,
        entries: spent.entries + 1,
        complete: true,
        uncertain: false,
      }
      return {
        id: task.id,
        title: task.title,
        focus: task.focus,
        category: task.category,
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

function ctxFor(task: RealEvalTaskDef, patch: Partial<RealEvalCheckContext> = {}): RealEvalCheckContext {
  const contentMap = new Map<string, string>()
  return {
    projectDir: '/tmp/fake',
    answer: task.mock.answer,
    state: 'done',
    changedFiles: [],
    addedFiles: [],
    modifiedFiles: [],
    deletedFiles: [],
    unchangedFiles: [],
    before: {},
    after: {},
    files: {},
    evidence: {
      toolNames: [],
      filesRead: [],
      filesWritten: [],
      fileWriteConflicts: 0,
      reReadAfterConflict: false,
      conflictInjected: false,
      writesAfterInjection: [],
      delegations: [],
      overlapMs: 0,
      maxConcurrency: 0,
      ...task.mock.evidence,
    },
    content: (relative) => contentMap.get(relative) ?? null,
    ...patch,
  }
}

describe('文件快照与差异计算', () => {
  it('独立计算新增、修改、删除、未变化，支持嵌套目录并记录软链接不跟随', () => {
    const root = temp('nioma-snap-')
    const outside = temp('nioma-out-')
    writeFileSync(join(outside, 'secret.txt'), 'secret-outside')
    mkdirSync(join(root, 'src', 'nested'), { recursive: true })
    writeFileSync(join(root, 'src', 'a.ts'), 'a1')
    writeFileSync(join(root, 'src', 'nested', 'b.ts'), 'b1')
    writeFileSync(join(root, 'gone.txt'), 'bye')
    symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'))
    const before = captureProjectSnapshot(root)
    expect(before.ok).toBe(true)
    expect(before.snapshot['link.txt']).toMatch(/^symlink:/)
    expect(JSON.stringify(before.snapshot)).not.toContain('secret-outside')

    writeFileSync(join(root, 'src', 'a.ts'), 'a2')
    writeFileSync(join(root, 'src', 'nested', 'new.ts'), 'n')
    unlinkSync(join(root, 'gone.txt'))
    unlinkSync(join(root, 'link.txt'))
    symlinkSync('src/a.ts', join(root, 'link.txt'))
    const after = captureProjectSnapshot(root)
    expect(after.ok).toBe(true)
    const diff = diffSnapshots(before.snapshot, after.snapshot)
    expect(diff.addedFiles).toEqual(['src/nested/new.ts'])
    expect(diff.modifiedFiles).toEqual(['link.txt', 'src/a.ts'])
    expect(diff.deletedFiles).toEqual(['gone.txt'])
    expect(diff.unchangedFiles).toEqual(['src/nested/b.ts'])
    expect(diff.changedFiles).toEqual(['gone.txt', 'link.txt', 'src/a.ts', 'src/nested/new.ts'])
  })

  it('软链接被替换为普通文件/目标切换都能被发现', () => {
    const root = temp('nioma-snap-link-')
    writeFileSync(join(root, 'target.txt'), 't')
    symlinkSync('target.txt', join(root, 'alias.txt'))
    const before = captureProjectSnapshot(root)
    symlinkSync('target.txt', join(root, 'alias2.txt'))
    const before2 = captureProjectSnapshot(root)
    unlinkSync(join(root, 'alias2.txt'))
    writeFileSync(join(root, 'alias2.txt'), 'now-a-file')
    const after = captureProjectSnapshot(root)
    const diff = diffSnapshots(before2.snapshot, after.snapshot)
    expect(diff.modifiedFiles).toContain('alias2.txt')
    expect(diff.changedFiles).not.toContain('alias.txt')
    expect(before.ok && before.snapshot['alias.txt']).toBeTruthy()
  })

  it('快照失败（读取错误/数量或体积超限）不返回空快照冒充未修改', () => {
    const root = temp('nioma-snap-fail-')
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(200))
    const limited = captureProjectSnapshot(root, { maxFileBytes: 100 })
    expect(limited.ok).toBe(false)
    expect(limited.error).toContain('超过单文件大小上限')
    const missing = captureProjectSnapshot(join(root, 'missing-dir'))
    expect(missing.ok).toBe(false)
    const root2 = temp('nioma-snap-perm-')
    const locked = join(root2, 'locked.txt')
    writeFileSync(locked, 'data')
    chmodSync(locked, 0o000)
    try {
      const unreadable = captureProjectSnapshot(root2)
      // root 用户可读时跳过权限断言，仍然验证错误不会变成“未修改”
      if (!unreadable.ok) expect(unreadable.error).toBeTruthy()
    } finally {
      chmodSync(locked, 0o644)
    }
  })

  it('并发区间计算能识别真实重叠与无重叠', () => {
    expect(computeOverlap([{ startedAt: 0, finishedAt: 100 }, { startedAt: 50, finishedAt: 150 }])).toEqual({
      overlapMs: 50,
      maxConcurrency: 2,
    })
    expect(computeOverlap([{ startedAt: 0, finishedAt: 100 }, { startedAt: 100, finishedAt: 200 }]).overlapMs).toBe(0)
  })
})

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
      { authorized: true, budgetCny: 5, maxTasks: 5, dryRun: true, mock: false, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('dry-run')
    expect(report.plannedTasks).toHaveLength(5)
    expect(report.plannedTasks?.[0]?.category).toBe('mechanism')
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

  it('本地 Mock 自检：6 个强制机制任务全部通过且使用同一快照断言（不调用付费模型）', async () => {
    let written: RealEvalReport | null = null
    const adapter = createMockRealEvalAdapter()
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 6, dryRun: false, mock: true, outDir: '' },
      adapter,
      { writeReport: (value) => { written = value } },
    )
    expect(report.mode).toBe('mock')
    expect(report.status).toBe('passed')
    expect(report.source).toBe('local-mock')
    expect(report.tasks).toHaveLength(6)
    expect(report.tasks.every((task) => task.passed)).toBe(true)
    expect(report.mechanism).toEqual({ total: 6, passed: 6, failed: 0 })
    expect(written?.tasks.map((task) => task.id)).toEqual(REAL_EVAL_TASKS.slice(0, 6).map((task) => task.id))
    expect(report.budget.spentCny).toBeCloseTo(2.4)
  })

  it('自主决策场景单独报告：合理单 Agent 不被判失败，委派率标记不冒充真实模型', async () => {
    const adapter = createMockRealEvalAdapter()
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 9, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.status).toBe('passed')
    expect(report.autonomous).toEqual({ total: 3, passed: 3, failed: 0 })
    expect(report.delegationFindings?.autonomousTasks).toBe(3)
    expect(report.delegationFindings?.roleSelectionAccuracy).toBeNull()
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
})

describe('客观断言反向测试（错误修改必须被真实发现）', () => {
  const { mechanism } = createRealEvalTasks('fixedseed')
  const task = (id: string) => mechanism.find((item) => item.id === id)!

  it('R2：预期文件没被修改 / 修改错误文件 / 新增未授权文件 / 删除原有文件 / 修改后恢复原内容', async () => {
    const cases: Array<{ name: string; writes?: Record<string, string>; deletes?: string[] }> = [
      { name: 'not modified', writes: {} },
      { name: 'wrong file modified', writes: { 'src/keep.ts': 'hacked\n' } },
      { name: 'unexpected new file', writes: { 'src/value.ts': task('R2-implement-edit').mock.writes!['src/value.ts']!, 'src/extra.ts': 'extra' } },
      { name: 'original file deleted', writes: { 'src/value.ts': task('R2-implement-edit').mock.writes!['src/value.ts']! }, deletes: ['src/keep.ts'] },
      { name: 'restored to original content', writes: { 'src/value.ts': Object.entries(task('R2-implement-edit').files)[0]![1] } },
    ]
    for (const testCase of cases) {
      const adapter = createMockRealEvalAdapter({
        writesOverride: () => testCase.writes,
        deleteOverride: () => testCase.deletes ?? [],
      })
      const report = await runRealEval(
        { authorized: false, budgetCny: 10, maxTasks: 2, dryRun: false, mock: true, outDir: '' },
        adapter,
      )
      expect(report.tasks[1]?.passed, testCase.name).toBe(false)
    }
  })

  it('R1：只读任务产生额外文件会被发现；删除原有文件也会被发现', async () => {
    const extra = createMockRealEvalAdapter({
      writesOverride: (t) => (t.id === 'R1-readonly-analysis' ? { 'extra.txt': 'created' } : undefined),
    })
    const r1 = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 1, dryRun: false, mock: true, outDir: '' },
      extra,
    )
    expect(r1.tasks[0]?.passed).toBe(false)
    expect(r1.tasks[0]?.addedFiles).toContain('extra.txt')

    const deleted = createMockRealEvalAdapter({
      deleteOverride: (t) => (t.id === 'R1-readonly-analysis' ? ['b.txt'] : undefined),
    })
    const r2 = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 1, dryRun: false, mock: true, outDir: '' },
      deleted,
    )
    expect(r2.tasks[0]?.passed).toBe(false)
    expect(r2.tasks[0]?.deletedFiles).toContain('b.txt')
  })

  it('任务失败但已产生部分修改：错误结果保留 changedFiles，不被当作未修改', async () => {
    const adapter = createMockRealEvalAdapter({
      failTaskId: 'R2-implement-edit',
      writesOverride: (t) => (t.id === 'R2-implement-edit' ? { 'src/bad.ts': 'bad' } : undefined),
    })
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 2, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.tasks[1]?.passed).toBe(false)
    expect(report.tasks[1]?.changedFiles).toContain('src/bad.ts')
    const thrown = createMockRealEvalAdapter({
      throwForTask: 'R2-implement-edit',
      writesOverride: (t) => (t.id === 'R2-implement-edit' ? { 'src/partial.ts': 'p' } : undefined),
    })
    const r2 = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 2, dryRun: false, mock: true, outDir: '' },
      thrown,
    )
    expect(r2.tasks[1]?.status).toBe('error')
    expect(r2.tasks[1]?.changedFiles).toContain('src/partial.ts')
    expect(r2.budget.spentCny).toBeCloseTo(0.8)
  })

  it('文件快照失败时任务失败（不把未知状态当作未修改）', async () => {
    const adapter = createMockRealEvalAdapter({
      writesOverride: (t) =>
        t.id === 'R2-implement-edit'
          ? { 'src/value.ts': t.mock.writes!['src/value.ts']!, 'src/huge.bin': 'x'.repeat(1024 * 1024 + 10) }
          : undefined,
    })
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 2, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.tasks[1]?.passed).toBe(false)
    expect(report.tasks[1]?.status).toBe('error')
  })

  it('R1/R6：随机内容未在提示词泄露；回答错误必须失败', () => {
    const custom = createRealEvalTasks('randomseed42')
    const r1 = custom.mechanism.find((t) => t.id === 'R1-readonly-analysis')!
    expect(r1.prompt).not.toContain('r1a-randomseed42')
    expect(r1.prompt).not.toContain('r1b-randomseed42')
    const wrong = r1.check(ctxFor(r1, { answer: 'a.txt: wrong\nb.txt: wrong' }))
    expect(wrong.passed).toBe(false)
    expect(wrong.failures.join(' ')).toContain('回答未包含')
    const noReads = r1.check(
      ctxFor(r1, {
        answer: `a.txt: r1a-randomseed42\nb.txt: r1b-randomseed42`,
        evidence: { ...ctxFor(r1).evidence, filesRead: [] },
      }),
    )
    expect(noReads.passed).toBe(false)
    expect(noReads.failures.join(' ')).toContain('工具证据')

    const r6 = custom.mechanism.find((t) => t.id === 'R6-readonly-three-files')!
    expect(r6.prompt).not.toContain('src/randomseed42-nested/note.txt')
    const wrongR6 = r6.check(ctxFor(r6, { answer: 'src/one.txt', evidence: { ...ctxFor(r6).evidence, filesRead: ['src/one.txt'] } }))
    expect(wrongR6.passed).toBe(false)
  })

  it('R3：未委派 / 角色错误 / 无真实并发重叠不得报告并行验证通过', () => {
    const r3 = task('R3-implement-two-files')
    const base = (patch: Partial<RealEvalCheckContext['evidence']> = {}) =>
      ctxFor(r3, {
        changedFiles: ['src/a.ts', 'src/b.ts'],
        content: (rel) => r3.mock.writes?.[rel] ?? null,
        evidence: {
          ...ctxFor(r3).evidence,
          ...r3.mock.evidence,
          ...patch,
        },
      })
    expect(r3.check(base()).passed).toBe(true)
    const noDelegation = r3.check(base({ delegations: [], overlapMs: 0, maxConcurrency: 0 }))
    expect(noDelegation.passed).toBe(false)
    expect(noDelegation.failures.join(' ')).toContain('子任务')
    const wrongRole = r3.check(
      base({
        delegations: r3.mock.evidence!.delegations!.map((item) => ({ ...item, role: 'general' })),
      }),
    )
    expect(wrongRole.passed).toBe(false)
    expect(wrongRole.failures.join(' ')).toContain('implement')
    const noOverlap = r3.check(
      base({
        overlapMs: 0,
        maxConcurrency: 1,
        delegations: [
          { ...r3.mock.evidence!.delegations![0]!, startedAt: 1000, finishedAt: 1500 },
          { ...r3.mock.evidence!.delegations![1]!, startedAt: 1600, finishedAt: 2000 },
        ],
      }),
    )
    expect(noOverlap.passed).toBe(false)
    expect(noOverlap.failures.join(' ')).toContain('并发重叠')
  })

  it('R4：没有真实冲突注入或冲突事件时不得报告冲突恢复通过', () => {
    const r4 = task('R4-conflict-recovery')
    const base = (patch: Partial<RealEvalCheckContext['evidence']> = {}) =>
      ctxFor(r4, {
        changedFiles: ['src/shared.txt'],
        content: (rel) => r4.mock.writes?.[rel] ?? null,
        evidence: { ...ctxFor(r4).evidence, ...r4.mock.evidence, ...patch },
      })
    expect(r4.check(base()).passed).toBe(true)
    for (const patch of [
      { conflictInjected: false },
      { fileWriteConflicts: 0 },
      { reReadAfterConflict: false },
      { writesAfterInjection: [] },
    ]) {
      const result = r4.check(base(patch))
      expect(result.passed, JSON.stringify(patch)).toBe(false)
    }
  })

  it('R5：未创建 explore 子任务 / 子任务越权写入 / 缺少工具证据 / 回答缺少结论都必须失败', () => {
    const r5 = task('R5-role-delegation')
    const base = (patch: Partial<RealEvalCheckContext> = {}) =>
      ctxFor(r5, {
        evidence: { ...ctxFor(r5).evidence, ...r5.mock.evidence },
        changedFiles: [],
        ...patch,
      })
    expect(r5.check(base()).passed).toBe(true)
    const noDelegation = r5.check(base({ evidence: { ...base().evidence, delegations: [] } }))
    expect(noDelegation.passed).toBe(false)
    const wrongRole = r5.check(
      base({
        evidence: {
          ...base().evidence,
          delegations: base().evidence.delegations.map((item) => ({ ...item, role: 'general' })),
        },
      }),
    )
    expect(wrongRole.passed).toBe(false)
    const writeChild = r5.check(
      base({
        evidence: {
          ...base().evidence,
          delegations: base().evidence.delegations.map((item, index) =>
            index === 0 ? { ...item, tools: ['read', 'write'], changedFiles: ['src/a.ts'] } : item,
          ),
        },
      }),
    )
    expect(writeChild.passed).toBe(false)
    expect(writeChild.failures.join(' ')).toContain('越权')
    const noRead = r5.check(
      base({
        evidence: {
          ...base().evidence,
          delegations: base().evidence.delegations.map((item) => ({ ...item, tools: [] })),
        },
      }),
    )
    expect(noRead.passed).toBe(false)
    const badAnswer = r5.check(base({ answer: '三个文件都读过了。' }))
    expect(badAnswer.passed).toBe(false)
  })
})

describe('费用核对与预算保护', () => {
  it('账本费用：按 turnId+sessionId 去重、区分 reported/estimated、与生产单价一致、账本缺失不冒充 0', () => {
    const dir = temp('nioma-real-cost-')
    const entries = [
      {
        version: 1,
        turnId: 't1',
        sessionId: 's1',
        source: 'user',
        status: 'done',
        at: 1,
        modelId: 'deepseek-v4.1-flash',
        input: 1_000_000,
        output: 500_000,
        cacheRead: 1_000_000,
        cacheWrite: 0,
        cost: 0.5,
        costCurrency: 'CNY',
        costSource: 'reported',
      },
      {
        version: 1,
        turnId: 't1',
        sessionId: 's1',
        source: 'user',
        status: 'done',
        at: 1,
        modelId: 'deepseek-v4.1-flash',
        input: 1_000_000,
        output: 500_000,
        cacheRead: 1_000_000,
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
        modelId: 'deepseek-v4.1-flash',
        input: 1_000_000,
        output: 500_000,
        cacheRead: 1_000_000,
        cacheWrite: 0,
      },
    ]
    writeFileSync(join(dir, 'usage-ledger.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n'))
    const cost = readLedgerCost(dir)
    expect(cost.entries).toBe(3)
    expect(cost.uniqueEntries).toBe(2)
    expect(cost.duplicateEntries).toBe(1)
    expect(cost.reportedCny).toBeCloseTo(0.5)
    // flash CNY: input 1 + cacheRead 0.02 + output 4 -> 1 + 0.02 + 2 = 3.02
    expect(cost.estimatedCny).toBeCloseTo(3.02)
    expect(cost.spentCny).toBeCloseTo(3.52)
    expect(cost.complete).toBe(true)
    expect(parseUsageLedgerLine(JSON.stringify(entries[0]))).toBeTruthy()

    const usdDir = temp('nioma-real-cost-usd-')
    writeFileSync(
      join(usdDir, 'usage-ledger.jsonl'),
      JSON.stringify({
        version: 1,
        turnId: 'u1',
        sessionId: 's1',
        source: 'user',
        status: 'done',
        at: 1,
        input: 100,
        output: 100,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 1,
        costCurrency: 'USD',
        costSource: 'reported',
      }),
    )
    expect(readLedgerCost(usdDir).spentCny).toBeCloseTo(7.2)

    const missing = readLedgerCost(temp('nioma-real-cost-missing-'))
    expect(missing.ledgerStatus).toBe('ledger-missing')
    expect(missing.complete).toBe(false)
    expect(missing.uncertain).toBe(true)
    expect(missing.spentCny).toBe(0)

    const badDir = temp('nioma-real-cost-bad-')
    writeFileSync(join(badDir, 'usage-ledger.jsonl'), '{broken}\n')
    const bad = readLedgerCost(badDir)
    expect(bad.ledgerStatus).toBe('parse-error')
    expect(bad.complete).toBe(false)
  })

  it('部分 usage 缺失（损坏行）不能当作完整费用', () => {
    const dir = temp('nioma-real-partial-')
    writeFileSync(
      join(dir, 'usage-ledger.jsonl'),
      [
        JSON.stringify({
          version: 1,
          turnId: 't1',
          sessionId: 's1',
          source: 'user',
          status: 'done',
          at: 1,
          input: 1000,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.1,
          costCurrency: 'CNY',
        }),
        'not-json',
      ].join('\n'),
    )
    const cost = readLedgerCost(dir)
    expect(cost.parseErrors).toBe(1)
    expect(cost.complete).toBe(false)
    expect(cost.uncertain).toBe(true)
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
    expect(taskCount).toBe(2)
    expect(report.budget.spentCny).toBeLessThanOrEqual(1)
    expect(report.budget.checks?.some((check) => check.status === 'stopped')).toBe(true)
  })

  it('首个任务异常但已产生费用：费用计入累计并触发预算核对', async () => {
    const adapter = createMockRealEvalAdapter({
      throwForTask: 'R1-readonly-analysis',
      costPerTaskCny: 0.8,
    })
    const report = await runRealEval(
      { authorized: false, budgetCny: 5, maxTasks: 1, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.tasks[0]?.status).toBe('error')
    expect(report.budget.spentCny).toBeCloseTo(0.8)
    expect(report.budget.checks?.some((check) => check.taskId === 'R1-readonly-analysis' && check.phase === 'post')).toBe(true)
  })

  it('父失败/子任务取消后延迟 usage：适配器累计已发生费用后才返回', async () => {
    let spent = emptySpend()
    const adapter: RealEvalAdapter = {
      label: 'delayed-usage-stub',
      preflight: async () => okPreflight,
      runTask: async (task) => {
        spent = {
          ...spent,
          spentCny: spent.spentCny + 0.6,
          reportedCny: spent.reportedCny + 0.3,
          estimatedCny: spent.estimatedCny + 0.3,
          entries: spent.entries + 2,
        }
        return {
          id: task.id,
          title: task.title,
          focus: task.focus,
          category: task.category,
          passed: false,
          status: 'failed',
          durationMs: 1,
          answerPreview: '',
          changedFiles: [],
        }
      },
      spent: () => ({ ...spent }),
    }
    const report = await runRealEval(
      { authorized: true, budgetCny: 10, maxTasks: 1, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(report.budget.spentCny).toBeCloseTo(0.6)
    expect(report.budget.estimatedCny).toBeCloseTo(0.3)
  })

  it('usage-ledger 缺失后停止后续付费任务', async () => {
    const adapter = createMockRealEvalAdapter({ unknownCostForTask: 'R1-readonly-analysis' })
    const report = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 4, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(report.tasks).toHaveLength(1)
    expect(report.status).toBe('budget-stopped')
    expect(report.budget.stopReason).toContain('无法可信确认')
    expect(report.budget.checks?.some((check) => check.status === 'uncertain')).toBe(true)
  })

  it('真实费用与估算费用混合、真实零费用区分', async () => {
    const mixed = createMockRealEvalAdapter({ zeroCostForTask: 'R1-readonly-analysis' })
    const zeroReport = await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 1, dryRun: false, mock: true, outDir: '' },
      mixed,
    )
    expect(zeroReport.budget.spentCny).toBe(0)
    expect(zeroReport.budget.complete).toBe(true)
    expect(zeroReport.status).toBe('passed')

    let spent = emptySpend()
    const adapter: RealEvalAdapter = {
      label: 'mixed-stub',
      preflight: async () => okPreflight,
      runTask: async (task) => {
        spent = {
          ...spent,
          spentCny: spent.spentCny + 0.7,
          reportedCny: spent.reportedCny + 0.4,
          estimatedCny: spent.estimatedCny + 0.3,
          entries: spent.entries + 2,
        }
        return {
          id: task.id,
          title: task.title,
          focus: task.focus,
          category: task.category,
          passed: true,
          status: 'passed',
          durationMs: 1,
          answerPreview: '',
          changedFiles: [],
        }
      },
      spent: () => ({ ...spent }),
    }
    const report = await runRealEval(
      { authorized: true, budgetCny: 5, maxTasks: 1, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(report.budget.reportedCny).toBeCloseTo(0.4)
    expect(report.budget.estimatedCny).toBeCloseTo(0.3)
  })

  it('实际费用超出预算时立即停止并记录停止原因', async () => {
    let count = 0
    let spent = emptySpend()
    const adapter: RealEvalAdapter = {
      label: 'over-budget-stub',
      preflight: async () => okPreflight,
      runTask: async (task) => {
        count += 1
        spent = { ...spent, spentCny: spent.spentCny + 4, reportedCny: spent.reportedCny + 4, entries: 1 }
        return {
          id: task.id,
          title: task.title,
          focus: task.focus,
          category: task.category,
          passed: true,
          status: 'passed',
          durationMs: 1,
          answerPreview: '',
          changedFiles: [],
        }
      },
      spent: () => ({ ...spent }),
    }
    const report = await runRealEval(
      { authorized: true, budgetCny: 2, maxTasks: 4, dryRun: false, mock: false, outDir: '' },
      adapter,
    )
    expect(count).toBe(1)
    expect(report.status).toBe('budget-stopped')
    expect(report.budget.stopReason).toContain('超过确认预算')
  })

  it('费用采集在清理隔离目录之前完成', async () => {
    const observations: Array<{ taskId: string; dirExists: boolean }> = []
    const adapter = createMockRealEvalAdapter({
      observeCostCapture: (info) => observations.push(info),
    })
    await runRealEval(
      { authorized: false, budgetCny: 10, maxTasks: 1, dryRun: false, mock: true, outDir: '' },
      adapter,
    )
    expect(observations).toHaveLength(1)
    expect(observations[0]?.dirExists).toBe(true)
  })
})
