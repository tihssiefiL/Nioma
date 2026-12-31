/**
 * Round 22.2 第十三阶段永久回归：A1 64K 预算方案正式接入与真实执行入口收尾。
 *
 * 覆盖 A1-A12：
 * - dry-run / real-provider 同一 64K 预算方案（预检、预算控制器、Token/费用上限、报告一致）
 * - 授权、预算确认、渠道校验全部保留；--dry-run 绝不触发真实请求；冲突参数与未知参数明确拒绝
 * - 64K 仅适用于显式 A1 单任务，不扩大到其他任务或首批 10 项；费用上界动态计算且统一
 * - 其他 29 项任务原有预算行为不变
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BudgetController } from './budget'
import { ROUND22_TASKS, getTask } from './catalog'
import { computeWorstCaseRequestCostCny } from './pricing'
import {
  A1_64K_BUDGET_PROFILE,
  A1_64K_BUDGET_PROFILE_ID,
  DEFAULT_PRICING,
  HARD_MAX_REAL_BUDGET_CNY,
  buildFirstBatchPlan,
  buildPreflight,
  buildRealBudgetLimits,
  buildReportTargetExtras,
  parseRound22Options,
} from './preflight'
import { resolveEvalBunExecutable } from './runtime-env'
import { serveLocalHttp } from '../local-http-server'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function createHome(baseUrl = 'https://opencode.ai/zen/go/v1'): string {
  const home = mkdtempSync(join(tmpdir(), 'nioma-stage13-'))
  tempDirs.push(home)
  const channels = JSON.stringify([
    {
      id: 'ch-opencode',
      provider: 'opencode-go',
      label: 'OpenCode Go',
      baseUrl,
      models: ['deepseek-v4.1-flash'],
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  writeFileSync(join(home, 'channels.json'), channels)
  // 子进程 CLI 通过 os.homedir() 读取 ~/.nioma/channels.json（隔离 fixture）。
  mkdirSync(join(home, '.nioma'), { recursive: true })
  writeFileSync(join(home, '.nioma', 'channels.json'), channels)
  return home
}

const PRICE_ARGS = ['--price-input', '4', '--price-output', '16']

function dryProfileArgs(): string[] {
  return [
    '--mode',
    'dry-run',
    '--tasks',
    'A1',
    '--budget-profile',
    A1_64K_BUDGET_PROFILE_ID,
    '--confirm-budget',
    '1',
    ...PRICE_ARGS,
  ]
}

function realProfileArgs(confirmBudget = '1'): string[] {
  return [
    '--mode',
    'real-provider',
    '--tasks',
    'A1',
    '--budget-profile',
    A1_64K_BUDGET_PROFILE_ID,
    '--confirm-budget',
    confirmBudget,
    '--authorized',
    ...PRICE_ARGS,
  ]
}

describe('Round 22.2 第十三阶段：A1 64K 预算方案与真实入口收尾', () => {
  it('A1 A1 64K dry-run 正确生成预算（64K/8K/72K/5次/240s/费用上限1元）', () => {
    const home = createHome()
    const options = parseRound22Options(dryProfileArgs(), {})
    expect(options.errors).toEqual([])
    expect(options.mode).toBe('dry-run')
    expect(options.budgetProfile).toBe(A1_64K_BUDGET_PROFILE_ID)
    const preflight = buildPreflight(options, { homes: [home] })
    expect(preflight.ok).toBe(true)
    expect(preflight.dryRun).toBe(true)
    expect(preflight.realCallEnabled).toBe(false)
    expect(preflight.plan.budgetProfile).toBe(A1_64K_BUDGET_PROFILE_ID)
    expect(preflight.plan.taskIds).toEqual(['A1'])
    expect(preflight.plan.taskSource).toBe('explicit-tasks')
    expect(preflight.plan.tasks).toHaveLength(1)
    const task = preflight.plan.tasks[0]!
    expect(task.maxInputTokens).toBe(64_000)
    expect(task.maxOutputTokens).toBe(8_000)
    expect(task.maxInputTokens + task.maxOutputTokens).toBe(72_000)
    expect(task.maxDurationMs).toBe(240_000)
    expect(preflight.plan.totalMaxInputTokens).toBe(64_000)
    expect(preflight.plan.totalMaxOutputTokens).toBe(8_000)
    expect(preflight.plan.maxTotalRequests).toBe(5)
    expect(preflight.plan.maxTotalDurationMs).toBe(240_000)
    expect(preflight.plan.strictTotalCostCapCny).toBe(1)
    expect(task.worstCaseCostCny).toBeCloseTo(0.64, 6)
    expect(task.strictCostCapCny).toBeCloseTo(0.64, 6)
    expect(preflight.checks.find((item) => item.id === 'budget-profile')?.passed).toBe(true)
  })

  it('A2 64K real-provider 预检、预算控制器与报告和 dry-run 完全一致', () => {
    const home = createHome()
    const dryOptions = parseRound22Options(dryProfileArgs(), {})
    const realOptions = parseRound22Options(realProfileArgs(), { NIOMA_EVAL_REAL_AUTHORIZED: '1' })
    expect(realOptions.errors).toEqual([])
    expect(realOptions.authorized).toBe(true)
    const dry = buildPreflight(dryOptions, { homes: [home] })
    const real = buildPreflight(realOptions, { homes: [home] })
    expect(real.ok).toBe(true)
    expect(real.realCallEnabled).toBe(true)
    expect(real.dryRun).toBe(false)
    expect(real.plan.budgetProfile).toBe(A1_64K_BUDGET_PROFILE_ID)
    const dryTask = dry.plan.tasks[0]!
    const realTask = real.plan.tasks[0]!
    expect(realTask.maxInputTokens).toBe(dryTask.maxInputTokens)
    expect(realTask.maxOutputTokens).toBe(dryTask.maxOutputTokens)
    expect(realTask.maxDurationMs).toBe(dryTask.maxDurationMs)
    expect(realTask.worstCaseCostCny).toBe(dryTask.worstCaseCostCny)
    expect(realTask.strictCostCapCny).toBe(dryTask.strictCostCapCny)
    expect(real.plan.totalMaxInputTokens).toBe(dry.plan.totalMaxInputTokens)
    expect(real.plan.totalMaxOutputTokens).toBe(dry.plan.totalMaxOutputTokens)
    expect(real.plan.maxTotalRequests).toBe(dry.plan.maxTotalRequests)
    expect(real.plan.maxTotalDurationMs).toBe(dry.plan.maxTotalDurationMs)
    expect(real.plan.strictTotalCostCapCny).toBe(dry.plan.strictTotalCostCapCny)
    expect(buildRealBudgetLimits(real.plan, realOptions)).toEqual(buildRealBudgetLimits(dry.plan, dryOptions))
    expect(buildReportTargetExtras(real).budgetProfile).toEqual(buildReportTargetExtras(dry).budgetProfile)
    expect(buildReportTargetExtras(real).budgetProfile).toMatchObject({
      id: A1_64K_BUDGET_PROFILE_ID,
      taskId: 'A1',
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000,
      maxTotalTokens: 72_000,
      maxRequests: 5,
      maxDurationMs: 240_000,
      maxConcurrency: 1,
      maxRetries: 0,
      allowModelFallback: false,
      maxTotalCostCny: 1,
      maxCostPerTaskCny: 0.64,
      worstCaseCostCny: 0.64,
    })
  })

  it('A3 缺少授权时真实调用被拒绝（环境变量与 --authorized 缺一不可）', () => {
    const home = createHome()
    const noAuth = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--confirm-budget', '1', ...PRICE_ARGS],
      {},
    )
    expect(noAuth.authorized).toBe(false)
    expect(noAuth.errors.some((item) => item.includes('授权'))).toBe(true)
    const noAuthPreflight = buildPreflight(noAuth, { homes: [home] })
    expect(noAuthPreflight.ok).toBe(false)
    expect(noAuthPreflight.realCallEnabled).toBe(false)

    const envOnly = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--confirm-budget', '1', ...PRICE_ARGS],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(envOnly.authorized).toBe(false)
    expect(envOnly.errors.some((item) => item.includes('--authorized'))).toBe(true)

    const flagOnly = parseRound22Options(realProfileArgs(), {})
    expect(flagOnly.authorized).toBe(false)
    expect(flagOnly.errors.some((item) => item.includes('NIOMA_EVAL_REAL_AUTHORIZED'))).toBe(true)
    expect(buildPreflight(flagOnly, { homes: [home] }).realCallEnabled).toBe(false)
  })

  it('A4 预算确认不足时真实调用被拒绝', () => {
    const home = createHome()
    const options = parseRound22Options(realProfileArgs('0.5'), { NIOMA_EVAL_REAL_AUTHORIZED: '1' })
    expect(options.errors).toEqual([])
    expect(options.authorized).toBe(true)
    const preflight = buildPreflight(options, { homes: [home] })
    expect(preflight.ok).toBe(false)
    expect(preflight.realCallEnabled).toBe(false)
    expect(preflight.plan.strictTotalCostCapCny).toBeCloseTo(0.5, 6)
    const budgetCheck = preflight.checks.find((item) => item.id === 'budget-cap')
    expect(budgetCheck?.passed).toBe(false)
    expect(budgetCheck?.detail).toContain('预算不足')

    const zero = parseRound22Options(realProfileArgs('0'), { NIOMA_EVAL_REAL_AUTHORIZED: '1' })
    expect(zero.authorized).toBe(false)
    expect(zero.errors.some((item) => item.includes('confirm-budget'))).toBe(true)
  })

  it('A5 --dry-run 与 real-provider 冲突时零真实请求（子进程 CLI 验证）', () => {
    let hits = 0
    const server = serveLocalHttp({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        hits += 1
        return new Response('should not be called', { status: 500 })
      },
    })
    try {
      const home = createHome(`${server.url.origin}/v1`)
      const outDir = mkdtempSync(join(tmpdir(), 'nioma-stage13-out-'))
      tempDirs.push(outDir)
      const jar = resolveEvalBunExecutable()
      const result = spawnSync(
        jar,
        [
          resolve('scripts/eval-round22.ts'),
          '--mode',
          'real-provider',
          '--dry-run',
          '--tasks',
          'A1',
          '--budget-profile',
          A1_64K_BUDGET_PROFILE_ID,
          '--confirm-budget',
          '1',
          '--authorized',
          '--channel-id',
          'ch-opencode',
          '--model',
          'deepseek-v4.1-flash',
          ...PRICE_ARGS,
          '--output',
          outDir,
        ],
        {
          cwd: resolve('.'),
          env: {
            ...process.env,
            HOME: home, USERPROFILE: home,
            NIOMA_EVAL_REAL_AUTHORIZED: '1',
          },
          encoding: 'utf8',
          timeout: 60_000,
        },
      )
      // 冲突参数被拒绝：非零退出，且摘要明确显示 dry-run / 真实调用 DISABLED。
      expect(result.status).not.toBe(0)
      expect(`${result.stdout}\n${result.stderr}`).toContain('--dry-run')
      expect(result.stdout).toContain('执行模式=dry-run')
      expect(result.stdout).toContain(`预算方案=${A1_64K_BUDGET_PROFILE_ID}`)
      expect(result.stdout).toContain('真实调用=DISABLED')
      const preflightJson = JSON.parse(readFileSync(join(outDir, 'preflight.json'), 'utf8')) as {
        options: { mode: string; dryRunRequested: boolean }
        preflight: { realCallEnabled: boolean; plan: { budgetProfile: string | null } }
      }
      expect(preflightJson.options.mode).toBe('dry-run')
      expect(preflightJson.options.dryRunRequested).toBe(true)
      expect(preflightJson.preflight.realCallEnabled).toBe(false)
      // 真实调用路径的关键产物不应出现真实请求统计（dry-run 报告为 0）。
      const reportPath = join(outDir, 'evaluation-report.json')
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as {
        mode: string
        requestStats: { upstreamRequests: number; receivedRequests: number }
      }
      expect(report.mode).toBe('dry-run')
      expect(report.requestStats.upstreamRequests).toBe(0)
      expect(report.requestStats.receivedRequests).toBe(0)
      expect(hits).toBe(0)
    } finally {
      server.stop(true)
    }
  })

  it('A6 即使同时存在完整授权，dry-run 仍然零调用且报告一致', () => {
    const home = createHome()
    const outDir = mkdtempSync(join(tmpdir(), 'nioma-stage13-out-'))
    tempDirs.push(outDir)
    const jar = resolveEvalBunExecutable()
    const result = spawnSync(
      jar,
      [
        resolve('scripts/eval-round22.ts'),
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--budget-profile',
        A1_64K_BUDGET_PROFILE_ID,
        '--confirm-budget',
        '1',
        '--authorized',
        '--channel-id',
        'ch-opencode',
        '--model',
        'deepseek-v4.1-flash',
        ...PRICE_ARGS,
        '--output',
        outDir,
      ],
      {
        cwd: resolve('.'),
        env: {
          ...process.env,
          HOME: home, USERPROFILE: home,
          NIOMA_EVAL_REAL_AUTHORIZED: '1',
        },
        encoding: 'utf8',
        timeout: 60_000,
      },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('执行模式=dry-run')
    expect(result.stdout).toContain(`预算方案=${A1_64K_BUDGET_PROFILE_ID}`)
    expect(result.stdout).toContain('真实调用=DISABLED')
    const preflightJson = JSON.parse(readFileSync(join(outDir, 'preflight.json'), 'utf8')) as {
      options: { mode: string; authorized: boolean }
      preflight: { realCallEnabled: boolean }
    }
    expect(preflightJson.options.mode).toBe('dry-run')
    // dry-run 下即使带齐授权环境变量与 --authorized，授权开关也不生效。
    expect(preflightJson.options.authorized).toBe(false)
    expect(preflightJson.preflight.realCallEnabled).toBe(false)
    const report = JSON.parse(readFileSync(join(outDir, 'evaluation-report.json'), 'utf8')) as {
      mode: string
      dataSource: string
      budgetProfile: { id: string; maxInputTokens: number; maxOutputTokens: number; maxTotalCostCny: number } | null
      requestStats: { upstreamRequests: number; receivedRequests: number; budgetRejections: number }
    }
    expect(report.mode).toBe('dry-run')
    expect(report.dataSource).toBe('none')
    expect(report.requestStats.upstreamRequests).toBe(0)
    expect(report.requestStats.receivedRequests).toBe(0)
    expect(report.budgetProfile).toMatchObject({
      id: A1_64K_BUDGET_PROFILE_ID,
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000,
      maxTotalCostCny: 1,
    })
  })

  it('A7 64K 方案不得应用于其他任务或多任务组合', () => {
    const home = createHome()
    const other = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'B1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, ...PRICE_ARGS],
      {},
    )
    expect(other.errors.some((item) => item.includes('仅适用于明确选择的 A1 单任务'))).toBe(true)
    const otherPreflight = buildPreflight(other, { homes: [home] })
    expect(otherPreflight.ok).toBe(false)
    expect(otherPreflight.plan.budgetProfile).toBeNull()
    expect(otherPreflight.plan.tasks[0]?.maxInputTokens).toBe(
      buildFirstBatchPlan({ tasks: [getTask('B1')], applyA1OfflineCandidate: false }).tasks[0]?.maxInputTokens,
    )

    const combined = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1,B1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--authorized', '--confirm-budget', '1', ...PRICE_ARGS],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(combined.errors.some((item) => item.includes('仅适用于明确选择的 A1 单任务'))).toBe(true)
    const combinedPreflight = buildPreflight(combined, { homes: [home] })
    expect(combinedPreflight.ok).toBe(false)
    expect(combinedPreflight.realCallEnabled).toBe(false)
    expect(combinedPreflight.plan.budgetProfile).toBeNull()
    const b1Combined = combinedPreflight.plan.tasks.find((item) => item.taskId === 'B1')
    const b1Legacy = buildFirstBatchPlan({ tasks: [getTask('B1')], applyA1OfflineCandidate: false }).tasks[0]
    expect(b1Combined?.maxInputTokens).toBe(b1Legacy?.maxInputTokens)
    expect(b1Combined?.strictCostCapCny).toBe(b1Legacy?.strictCostCapCny)

    // 直接调用计划构造器也不能把方案挂到其他任务上。
    const b1Plan = buildFirstBatchPlan({
      tasks: [getTask('B1')],
      budgetProfile: A1_64K_BUDGET_PROFILE_ID,
      applyA1OfflineCandidate: false,
    })
    expect(b1Plan.budgetProfile).toBeNull()
    expect(b1Plan.tasks[0]?.maxInputTokens).toBe(b1Legacy?.maxInputTokens)
  })

  it('A8 64K 方案不得自动扩大到首批 10 项', () => {
    const home = createHome()
    const options = parseRound22Options(
      ['--mode', 'dry-run', '--first-batch', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, ...PRICE_ARGS],
      {},
    )
    expect(options.errors.some((item) => item.includes('仅适用于明确选择的 A1 单任务'))).toBe(true)
    const preflight = buildPreflight(options, { homes: [home] })
    expect(preflight.ok).toBe(false)
    expect(preflight.plan.tasks).toHaveLength(10)
    expect(preflight.plan.budgetProfile).toBeNull()
    // 首批全局严格上限仍为默认 5 元，不是 64K 方案的 1 元。
    expect(preflight.plan.strictTotalCostCapCny).toBe(5)
    // 其余 9 项预算保持默认。
    const legacy = buildFirstBatchPlan({ applyA1OfflineCandidate: false })
    for (const task of preflight.plan.tasks.filter((item) => item.taskId !== 'A1')) {
      const old = legacy.tasks.find((item) => item.taskId === task.taskId)
      expect(task.maxInputTokens).toBe(old?.maxInputTokens)
      expect(task.maxOutputTokens).toBe(old?.maxOutputTokens)
      expect(task.worstCaseCostCny).toBe(old?.worstCaseCostCny)
      expect(task.strictCostCapCny).toBe(old?.strictCostCapCny)
    }
  })

  it('A9 费用上界保持统一且动态计算（不硬编码 0.64）', () => {
    const a1 = getTask('A1')
    const expected = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 64_000, estimatedOutputTokens: 8_000 },
      DEFAULT_PRICING,
    )!
    expect(expected).toBeCloseTo(0.64, 6)
    const plan = buildFirstBatchPlan({
      tasks: [a1],
      budgetProfile: A1_64K_BUDGET_PROFILE_ID,
      pricing: DEFAULT_PRICING,
    })
    expect(plan.tasks[0]?.worstCaseCostCny).toBeCloseTo(expected, 6)
    expect(plan.tasks[0]?.strictCostCapCny).toBeCloseTo(expected, 6)
    const limits = buildRealBudgetLimits(plan, { maxConcurrency: 1, confirmBudgetCny: 1 })
    expect(limits.maxTotalCostCny).toBe(1)
    expect(limits.maxCostPerTaskCnyByTask?.A1).toBeCloseTo(expected, 6)
    expect(limits.maxTotalInputTokens).toBe(64_000)
    expect(limits.maxTotalOutputTokens).toBe(8_000)

    const cheaperPricing = { ...DEFAULT_PRICING, inputPerMillionCny: 2, outputPerMillionCny: 8 }
    const cheaperExpected = computeWorstCaseRequestCostCny(
      { estimatedInputTokens: 64_000, estimatedOutputTokens: 8_000 },
      cheaperPricing,
    )!
    const cheaperPlan = buildFirstBatchPlan({
      tasks: [a1],
      budgetProfile: A1_64K_BUDGET_PROFILE_ID,
      pricing: cheaperPricing,
    })
    expect(cheaperPlan.tasks[0]?.worstCaseCostCny).toBeCloseTo(cheaperExpected, 6)
    expect(cheaperPlan.tasks[0]?.strictCostCapCny).toBeCloseTo(cheaperExpected, 6)
    expect(cheaperPlan.tasks[0]?.strictCostCapCny).not.toBeCloseTo(0.64, 4)

    // 预算控制器使用同一上界：低于上界的总额会被原子拒绝。
    const tight = new BudgetController({ ...limits, maxTotalCostCny: 0.63 }, () => 1000)
    const denied = tight.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 64_000,
      estimatedOutputTokens: 8_000,
    })
    expect(denied.allowed).toBe(false)
  })

  it('A10 未知预算方案、未知参数与冲突模式被明确拒绝', () => {
    const unknownProfile = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1', '--budget-profile', 'a1-128k', ...PRICE_ARGS],
      {},
    )
    expect(unknownProfile.errors.some((item) => item.includes('未知预算方案'))).toBe(true)

    const missingProfileValue = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1', '--budget-profile'],
      {},
    )
    expect(missingProfileValue.errors.some((item) => item.includes('--budget-profile 缺少参数值'))).toBe(true)

    const unknownFlag = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1', '--authorized', '--confirm-budget', '1', '--unknown-flag', ...PRICE_ARGS],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(unknownFlag.errors.some((item) => item.includes('未知参数：--unknown-flag'))).toBe(true)

    const stray = parseRound22Options(['--mode', 'dry-run', 'surprise'], {})
    expect(stray.errors.some((item) => item.includes('无法识别的参数'))).toBe(true)

    const inline = parseRound22Options(
      ['--mode=dry-run', '--tasks=A1', `--budget-profile=${A1_64K_BUDGET_PROFILE_ID}`, ...PRICE_ARGS],
      {},
    )
    expect(inline.errors).toEqual([])
    expect(inline.budgetProfile).toBe(A1_64K_BUDGET_PROFILE_ID)

    const conflict = parseRound22Options(
      ['--mode', 'real-provider', '--dry-run', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--authorized', '--confirm-budget', '1', ...PRICE_ARGS],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(conflict.mode).toBe('dry-run')
    expect(conflict.authorized).toBe(false)
    expect(conflict.errors.some((item) => item.includes('--dry-run') && item.includes('冲突'))).toBe(true)

    // 预算方案不能绕过授权：a1-64k 若无授权仍被拒绝。
    const profileNoAuth = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--confirm-budget', '1', ...PRICE_ARGS],
      {},
    )
    expect(profileNoAuth.authorized).toBe(false)
    expect(profileNoAuth.errors.length).toBeGreaterThan(0)

    // 硬上限未被放宽。
    const overHard = parseRound22Options(
      ['--mode', 'real-provider', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--authorized', '--confirm-budget', String(HARD_MAX_REAL_BUDGET_CNY + 1), ...PRICE_ARGS],
      { NIOMA_EVAL_REAL_AUTHORIZED: '1' },
    )
    expect(overHard.errors.some((item) => item.includes('硬上限'))).toBe(true)

    // 方案不允许超出 1 元总上限或并发/重试设置。
    const overProfileRequests = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--max-requests', '6', ...PRICE_ARGS],
      {},
    )
    expect(overProfileRequests.errors.some((item) => item.includes('最大请求数'))).toBe(true)
    const overConcurrency = parseRound22Options(
      ['--mode', 'dry-run', '--tasks', 'A1', '--budget-profile', A1_64K_BUDGET_PROFILE_ID, '--max-concurrency', '2', ...PRICE_ARGS],
      {},
    )
    expect(overConcurrency.errors.some((item) => item.includes('--max-concurrency 1'))).toBe(true)
  })

  it('A11 真实执行器预算控制器实际接收 64000/8000 限制', () => {
    const home = createHome()
    const options = parseRound22Options(realProfileArgs(), { NIOMA_EVAL_REAL_AUTHORIZED: '1' })
    const preflight = buildPreflight(options, { homes: [home] })
    expect(preflight.ok).toBe(true)
    const limits = buildRealBudgetLimits(preflight.plan, options)
    expect(limits.maxTokensPerTaskByTask?.A1).toEqual({ input: 64_000, output: 8_000, total: 72_000 })
    expect(limits.maxCostPerTaskCnyByTask?.A1).toBeCloseTo(0.64, 6)
    expect(limits.maxTaskDurationMsByTask?.A1).toBe(240_000)
    expect(limits.maxTotalInputTokens).toBe(64_000)
    expect(limits.maxTotalOutputTokens).toBe(8_000)
    expect(limits.maxTotalCostCny).toBe(1)
    expect(limits.maxRequests).toBe(5)
    expect(limits.maxConcurrency).toBe(1)
    expect(limits.maxRetries).toBe(0)
    expect(limits.strictCostCap).toBe(true)

    const controller = new BudgetController(limits, () => 1000)
    const allowed = controller.reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 64_000,
      estimatedOutputTokens: 8_000,
    })
    expect(allowed.allowed).toBe(true)
    controller.releaseRequest(allowed.reservationId!, 'test release')
    const overInput = new BudgetController(limits, () => 1000).reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 64_001,
      estimatedOutputTokens: 100,
    })
    expect(overInput.allowed).toBe(false)
    const overOutput = new BudgetController(limits, () => 1000).reserveRequest({
      taskId: 'A1',
      estimatedInputTokens: 1000,
      estimatedOutputTokens: 8_001,
    })
    expect(overOutput.allowed).toBe(false)
  })

  it('A12 其他 29 项任务原有预算行为不变', () => {
    expect(ROUND22_TASKS.length).toBe(30)
    const baseline = buildFirstBatchPlan({ tasks: ROUND22_TASKS, applyA1OfflineCandidate: false })
    const withCandidate = buildFirstBatchPlan({ tasks: ROUND22_TASKS, applyA1OfflineCandidate: true })
    const otherTasks = withCandidate.tasks.filter((item) => item.taskId !== 'A1')
    expect(otherTasks).toHaveLength(29)
    for (const task of otherTasks) {
      const old = baseline.tasks.find((item) => item.taskId === task.taskId)!
      expect(task.maxInputTokens).toBe(old.maxInputTokens)
      expect(task.maxOutputTokens).toBe(old.maxOutputTokens)
      expect(task.maxDurationMs).toBe(old.maxDurationMs)
      expect(task.worstCaseCostCny).toBe(old.worstCaseCostCny)
      expect(task.strictCostCapCny).toBe(old.strictCostCapCny)
    }
    // 默认 real-provider（未显式选择方案）A1 保持旧 44000 上限，其他 29 项不变。
    const realLegacyA1 = buildFirstBatchPlan({ tasks: [getTask('A1')], applyA1OfflineCandidate: false })
    expect(realLegacyA1.tasks[0]?.maxInputTokens).toBe(44_000)
    expect(realLegacyA1.tasks[0]?.worstCaseCostCny).toBeCloseTo(0.48, 6)
    // 显式方案常量与 64K 配置一致，不含自动扩大范围标记。
    expect(A1_64K_BUDGET_PROFILE.maxInputTokens).toBe(64_000)
    expect(A1_64K_BUDGET_PROFILE.maxOutputTokens).toBe(8_000)
    expect(A1_64K_BUDGET_PROFILE.maxTotalTokens).toBe(72_000)
    expect(A1_64K_BUDGET_PROFILE.maxRequests).toBe(5)
    expect(A1_64K_BUDGET_PROFILE.maxDurationMs).toBe(240_000)
    expect(A1_64K_BUDGET_PROFILE.maxConcurrency).toBe(1)
    expect(A1_64K_BUDGET_PROFILE.maxRetries).toBe(0)
    expect(A1_64K_BUDGET_PROFILE.allowModelFallback).toBe(false)
    expect(A1_64K_BUDGET_PROFILE.maxTotalCostCny).toBe(1)
  })
})
