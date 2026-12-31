import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigError, parseRealEvalConfig, safeConfigSummary, type RealEvalConfig } from './config'
import { BudgetExceededError, BudgetGuard } from './budget'
import { createEmptyCheckpoint, loadCheckpoint, resolveRunStatePaths, saveCheckpointAtomic, type CheckpointMeta } from './checkpoint'
import { redactReport, redactText } from './redaction'
import { createIsolatedTaskWorkspace } from './workspace'
import { buildDryRunReport, runRealEval } from './runner'

const tmpDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-test-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function baseConfig(overrides: Partial<RealEvalConfig> = {}): RealEvalConfig {
  const stateDir = overrides.stateDir ?? tempDir()
  const runId = overrides.runId ?? 'test-run'
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: ['A'],
    provider: 'openai-compatible',
    model: 'mock-model',
    scenarios: ['simple_qa'],
    maxRequests: 10,
    maxInputTokens: 100000,
    maxOutputTokens: 10000,
    maxTotalTokens: 110000,
    maxCost: null,
    price: null,
    strictBudget: true,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 1000,
    failStop: true,
    resume: false,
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

describe('Round 24.3 真实评测准备（默认 dry-run 与硬预算）', () => {
  it('默认 dry-run，真实执行必须显式授权；缺价格不编造费用', () => {
    const defaults = parseRealEvalConfig([], {})
    expect(defaults.config.dryRun).toBe(true)
    expect(defaults.config.authorized).toBe(false)
    expect(defaults.config.modes).toEqual(['A', 'B', 'C', 'D'])
    expect(defaults.config.scenarios.length).toBeGreaterThanOrEqual(30)
    expect(safeConfigSummary(defaults.config)).not.toHaveProperty('apiKey')

    expect(() => parseRealEvalConfig(['--real'], {})).toThrow(ConfigError)
    expect(() =>
      parseRealEvalConfig(['--real', '--authorize-real-eval'], { NIOMA_EVAL_REAL_AUTHORIZED: '1' }),
    ).toThrow(/model/)
    expect(() =>
      parseRealEvalConfig(
        ['--real', '--authorize-real-eval', '--model', 'm', '--base-url', 'http://x'],
        { NIOMA_EVAL_REAL_AUTHORIZED: '1', NIOMA_EVAL_API_KEY: 'sk-secret12345678' },
      ),
    ).not.toThrow()
    expect(() => parseRealEvalConfig(['--dry-run', '--max-cost', '5'], {})).toThrow(/单价/)
    expect(() =>
      parseRealEvalConfig(
        [
          '--dry-run',
          '--modes',
          'A,C',
          '--scenarios',
          'simple_qa,pure_chat',
          '--max-requests',
          '12',
          '--max-input-tokens',
          '5000',
          '--max-output-tokens',
          '1000',
          '--price-input-per-mtok',
          '2',
          '--price-output-per-mtok',
          '8',
          '--price-cache-read-per-mtok',
          '0.5',
          '--price-cache-write-per-mtok',
          '2',
          '--max-cost',
          '3',
          '--cost-guarantee',
          'local-upper-bound',
        ],
        {},
      ),
    ).not.toThrow()
    // 严格模式 + 费用上限未声明保证等级：显式拒绝，不隐式降级
    expect(() =>
      parseRealEvalConfig(
        [
          '--price-input-per-mtok',
          '2',
          '--price-output-per-mtok',
          '8',
          '--max-cost',
          '3',
        ],
        {},
      ),
    ).toThrow(/严格模式拒绝|未声明/)
    expect(() => parseRealEvalConfig(['--modes', 'Z'], {})).toThrow(ConfigError)
  })

  it('预算硬限制请求数/Token/费用，未知价格时费用为 null', () => {
    const unknownPrice = new BudgetGuard({
      maxRequests: 2,
      maxInputTokens: 100,
      maxOutputTokens: 50,
      maxTotalTokens: 150,
      maxCost: null,
      price: null,
    })
    unknownPrice.recordRequestStart()
    unknownPrice.recordUsage({
      inputTokens: 60,
      outputTokens: 20,
      cacheReadTokens: 10,
      cacheWriteTokens: null,
      latencyMs: 12,
      providerUsagePresent: true,
    })
    expect(unknownPrice.snapshot().cost.known).toBe(false)
    expect(unknownPrice.snapshot().cost.amount).toBeNull()
    unknownPrice.recordRequestStart()
    unknownPrice.recordUsage({
      inputTokens: 50,
      outputTokens: 10,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      latencyMs: 10,
      providerUsagePresent: true,
    })
    expect(unknownPrice.snapshot().inputTokens).toBe(110)
    expect(unknownPrice.snapshot().exceeded).toBe(true)
    expect(() => unknownPrice.assertCanStartRequest()).toThrow(BudgetExceededError)

    const priced = new BudgetGuard({
      maxRequests: 10,
      maxInputTokens: 100000,
      maxOutputTokens: 100000,
      maxTotalTokens: 200000,
      maxCost: 0.001,
      price: {
        inputPerMillionTokens: 10,
        outputPerMillionTokens: 20,
        currency: 'CNY',
        cacheReadPerMillionTokens: null,
        cacheWritePerMillionTokens: null,
      },
    })
    priced.recordRequestStart()
    priced.recordUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      latencyMs: 5,
      providerUsagePresent: true,
    })
    const snapshot = priced.snapshot()
    expect(snapshot.cost.amount).toBeCloseTo(0.002, 6)
    expect(snapshot.cost.known).toBe(true) // 输入/输出单价已知；缓存单价未知在 note 标注
  })

  it('断点状态原子读写且拒绝不同配置混用；隔离工作区清理且拒绝逃逸', () => {
    const path = join(tempDir(), 'checkpoint.json')
    const meta: CheckpointMeta = {
      runId: 'run-1',
      provider: 'openai-compatible',
      model: 'mock-model',
      configFingerprint: 'fp-1',
      budgetFingerprint: 'bfp-1',
      budgetLimits: {
        maxRequests: 10,
        maxInputTokens: 100000,
        maxOutputTokens: 10000,
        maxTotalTokens: 110000,
        maxCost: null,
        price: null,
        strict: true,
      },
      price: null,
      modes: ['A'],
      scenarios: ['a'],
      repeat: 1,
    }
    const state = createEmptyCheckpoint(meta)
    state.tasks['a:A:0'] = {
      taskKey: 'a:A:0',
      scenarioId: 'a',
      mode: 'A',
      repeatIndex: 0,
      status: 'completed',
      requests: 1,
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      goalAchieved: true,
      failureReason: null,
      updatedAt: new Date().toISOString(),
    }
    saveCheckpointAtomic(path, state)
    expect(loadCheckpoint(path, meta).tasks['a:A:0']?.status).toBe('completed')
    expect(() => loadCheckpoint(path, { ...meta, runId: 'run-2' })).toThrow()
    expect(() => loadCheckpoint(path, { ...meta, configFingerprint: 'fp-2' })).toThrow()

    const workspace = createIsolatedTaskWorkspace({ files: { 'src/a.ts': 'value' } })
    expect(workspace.readFixtureFile('src/a.ts')).toBe('value')
    expect(workspace.root).toContain('nioma-r24.3-')
    expect(workspace.readFixtureFile('../escape')).toBeNull()
    workspace.cleanup()
    expect(existsSync(workspace.root)).toBe(false)
    expect(() => createIsolatedTaskWorkspace({ files: { '../escape.txt': 'x' } })).toThrow()
  })

  it('报告脱敏移除 API Key、Bearer、用户目录与工作区路径', () => {
    const text = redactText(
      'Authorization: Bearer sk-testsecret123456 at /Users/alice/project/repo key sk-abcdef1234567890',
      { homeDir: '/Users/alice' },
    )
    expect(text).not.toContain('sk-testsecret123456')
    expect(text).not.toContain('sk-abcdef1234567890')
    expect(text).not.toContain('/Users/alice')
    const sanitized = redactReport({ apiKey: 'sk-should-hide', nested: { token: 'sk-x1234567890' } })
    expect(JSON.stringify(sanitized)).not.toContain('sk-should-hide')
    expect(JSON.stringify(sanitized)).not.toContain('sk-x1234567890')
  })

  it('dry-run 输出最小真实评测计划且不调用真实模型', async () => {
    const parsed = parseRealEvalConfig(
      ['--modes', 'A,C', '--scenarios', 'simple_qa,single_file_read', '--max-requests', '50'],
      {},
    )
    const report = await buildDryRunReport(parsed.config, parsed.warnings)
    expect(report.realModelCalls).toBe(0)
    expect(report.dryRun).toBe(true)
    expect(report.authorized).toBe(false)
    expect(report.plan).toHaveLength(4)
    expect(Number(report.budget?.estimatedRequests)).toBeGreaterThan(0)
    expect(report.budget?.estimatedRequestsWithinLimit).toBe(true)
    expect(report.budget?.estimatedOutputTokens).toBeNull()
    expect((report.budget?.estimatedCost as { priceProvided: boolean }).priceProvided).toBe(false)
    expect((report.safety.isolatedWorkspace as { probeCreated: boolean }).probeCreated).toBe(true)
    expect(JSON.stringify(report)).not.toMatch(/sk-[A-Za-z0-9]{8,}/)
  })

  it('真实执行注入 Mock Provider：记录实际 usage/缓存/延迟，预算停止、断点续跑与脱敏', async () => {
    const dir = tempDir()
    const config = baseConfig({
      scenarios: ['simple_qa', 'pure_chat'],
      maxRequests: 1,
      resume: true,
      stateDir: dir,
      price: {
        inputPerMillionTokens: 2,
        outputPerMillionTokens: 8,
        currency: 'CNY',
        cacheReadPerMillionTokens: 0.5,
        cacheWritePerMillionTokens: null,
      },
    })
    const calls: number[] = []
    const provider = {
      async complete() {
        calls.push(1)
        return {
          content: '这个项目使用 Bun 运行时。',
          toolCalls: [],
          usage: {
            inputTokens: 120,
            outputTokens: 12,
            cacheReadTokens: 30,
            cacheWriteTokens: null,
            providerUsagePresent: true,
          },
          latencyMs: 15,
        }
      },
    }
    const checkpointPath = config.checkpointPath
    const env = {
      NIOMA_EVAL_API_KEY: 'sk-unit-test-secret-1234567890',
      NIOMA_EVAL_BASE_URL: 'https://example.invalid/v1',
      HOME: '/Users/unit-test-user',
    }
    const first = await runRealEval(config, { providerClient: provider, env })
    expect(first.dryRun).toBe(false)
    expect(first.realModelCalls).toBe(1)
    expect(calls).toHaveLength(1)
    expect(first.requests?.[0]?.inputTokens).toBe(120)
    expect(first.requests?.[0]?.cacheReadTokens).toBe(30)
    expect(typeof first.requests?.[0]?.latencyMs).toBe('number')
    expect(JSON.stringify(first)).not.toContain('sk-unit-test-secret-1234567890')
    expect(JSON.stringify(first)).not.toContain('这个项目使用 Bun 运行时')
    expect(JSON.stringify(first)).not.toContain('/Users/unit-test-user')
    // 第一条任务完成；第二条因 1 次请求预算被硬停止。
    expect(first.summary?.tasksCompleted).toBe(1)
    expect(first.summary?.stoppedByBudget).toBe(true)
    expect((first.summary?.budget as { exceeded: boolean }).exceeded).toBe(true)

    // 同配置断点续跑：恢复累计预算，已达到请求上限时不得重置额度或继续请求。
    const second = await runRealEval(config, { providerClient: provider, env })
    expect(second.summary?.tasksSkippedByResume).toBe(1)
    expect(second.summary?.tasksCompleted).toBe(0)
    expect(second.summary?.stoppedByBudget).toBe(true)
    expect(second.realModelCalls).toBe(0)
    expect(calls).toHaveLength(1)
    const secondBudget = second.summary?.budget as {
      requests: number
      thisRun: { requests: number }
      cumulative: { requests: number }
    }
    expect(secondBudget.requests).toBe(1)
    expect(secondBudget.thisRun.requests).toBe(0)
    expect(secondBudget.cumulative.requests).toBe(1)
    // checkpoint 不含提示词、回复正文或密钥。
    expect(existsSync(checkpointPath)).toBe(true)
    const cpText = readFileSync(checkpointPath, 'utf8')
    expect(cpText).toContain('pure_chat:A:0')
    expect(cpText).not.toContain('sk-unit-test-secret-1234567890')
    expect(cpText).not.toContain('这个项目使用 Bun 运行时')
  })

  it('真实执行超时/失败停止后不再继续后续任务', async () => {
    const config = baseConfig({
      scenarios: ['simple_qa', 'pure_chat'],
      failStop: true,
    })
    let callCount = 0
    const provider = {
      async complete() {
        callCount += 1
        throw new Error('timeout')
      },
    }
    const report = await runRealEval(config, {
      providerClient: provider,
      env: {
        NIOMA_EVAL_API_KEY: 'sk-test-secret-1234567890',
        NIOMA_EVAL_BASE_URL: 'https://example.invalid/v1',
        HOME: '/Users/tester',
      },
    })
    expect(callCount).toBe(1)
    expect(report.summary?.stoppedByFailStop).toBe(true)
    expect(report.tasks?.[0]?.failureReason).toBe('timeout')
    expect(JSON.stringify(report)).not.toContain('sk-test-secret-1234567890')
  })
})
