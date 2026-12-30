/**
 * Round 22.2 第二阶段：真实 Electron + 真实 Agent utilityProcess + 本机 Mock Provider
 * 的零自动重试与请求分类端到端回归（永久离线测试，不访问真实模型）。
 *
 * 需要构建产物 apps/desktop/out/main/index.js（缺失时先执行 bun run build）。
 * 与 runtime-retry.test.ts（真实 Pi SDK 执行链路）互补，覆盖真实 IPC/utilityProcess 集成。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getTask } from './catalog'
import { BudgetController } from './budget'
import { createTaskMockResponder, executeTask } from './runner'
import { DEFAULT_PRICING } from './preflight'
import { resolveEvalBunExecutable } from './runtime-env'

const repoRoot = resolve('.')
const outMain = join(repoRoot, 'apps', 'desktop', 'out', 'main', 'index.js')
const pricing = DEFAULT_PRICING

beforeAll(() => {
  // 受限沙箱/CI 环境需要关闭 Chromium sandbox；仅影响自动化测试夹具。
  process.env.NIOMA_E2E_NO_SANDBOX = '1'
  if (!existsSync(outMain)) {
    const bun = resolveEvalBunExecutable({ env: { ...process.env, PATH: `${repoRoot}/node_modules/.bin:${process.env.PATH ?? ''}` } })
    execFileSync(bun, ['run', 'scripts/run-tool.ts', 'electron-vite', 'build'], {
      cwd: repoRoot,
      stdio: 'ignore',
      timeout: 180_000,
    })
  }
})

async function withTaskBudget(
  fn: (budget: BudgetController) => Promise<Awaited<ReturnType<typeof executeTask>>>,
  limits: { maxRequests?: number; maxTotalInputTokens?: number },
): Promise<Awaited<ReturnType<typeof executeTask>>> {
  const budget = new BudgetController(
    {
      maxTasks: 1,
      maxConcurrency: 1,
      maxRetries: 0,
      strictCostCap: false,
      pricing,
      ...limits,
    },
    () => Date.now(),
  )
  const slot = budget.acquireTaskSlot('A1')
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  try {
    return await fn(budget)
  } finally {
    budget.releaseTaskSlot('A1')
  }
}

describe('Round 22.2 真实 Electron + Mock Provider 零重试端到端回归', () => {
  it(
    'E-R9 正常任务：真实运行时加载零重试配置，初始请求与工具后续请求归类正确',
    async () => {
      const task = getTask('A1')
      const result = await withTaskBudget(
        (budget) =>
          executeTask(task, {
            mode: 'offline',
            pricing,
            budget,
            skipCommands: true,
          }),
        { maxRequests: 5 },
      )
      const stats = result.metadata.requestStats!
      expect(result.evidence.environmentError).toBeUndefined()
      expect(stats.runtimeVerified).toBe(true)
      expect(stats.runtimeLoaded?.enabled).toBe(false)
      expect(stats.runtimeLoaded?.maxRetries).toBe(0)
      expect(stats.runtimeLoaded?.providerMaxRetries).toBe(0)
      expect(stats.receivedRequests).toBe(2)
      expect(stats.upstreamRequests).toBe(2)
      expect(stats.actualRetries).toBe(0)
      expect(stats.budgetRejections).toBe(0)
      expect(stats.requestKinds).toEqual({ initial: 1, 'tool-followup': 1 })
      expect(stats.unknownRequests).toBe(0)
      expect(stats.autoRetryEvents.start).toBe(0)
      expect(result.evidence.requestBodies).toHaveLength(2)
      expect(result.evidence.runtimeStatus).toBe('completed')
    },
    120_000,
  )

  it(
    'E-R3 真实 Electron 收到 Provider 429 时上游只收到一次请求且无自动重试',
    async () => {
      const task = getTask('A1')
      const result = await withTaskBudget(
        (budget) =>
          executeTask(task, {
            mode: 'offline',
            pricing,
            budget,
            skipCommands: true,
            skipEvaluation: true,
            responderFactory: () => () => ({
              type: 'error',
              status: 429,
              message: 'rate limit exceeded 429 too many requests',
            }),
          }),
        { maxRequests: 5 },
      )
      const stats = result.metadata.requestStats!
      expect(stats.runtimeVerified).toBe(true)
      expect(stats.receivedRequests).toBe(1)
      expect(stats.upstreamRequests).toBe(1)
      expect(stats.actualRetries).toBe(0)
      expect(stats.autoRetryEvents.start).toBe(0)
      expect(result.evidence.requestBodies).toHaveLength(1)
    },
    120_000,
  )

  it(
    'E-R13 真实 Electron 最大请求数 1：第二次请求被预算拒绝且无重试循环',
    async () => {
      const task = getTask('A1')
      const result = await withTaskBudget(
        (budget) =>
          executeTask(task, {
            mode: 'offline',
            pricing,
            budget,
            skipCommands: true,
            skipEvaluation: true,
            responderFactory: () => createTaskMockResponder(task),
          }),
        { maxRequests: 1 },
      )
      const stats = result.metadata.requestStats!
      expect(stats.runtimeVerified).toBe(true)
      expect(stats.receivedRequests).toBe(2)
      expect(stats.upstreamRequests).toBe(1)
      expect(stats.budgetRejections).toBe(1)
      expect(stats.actualRetries).toBe(0)
      expect(stats.retryBlocked).toBe(0)
      expect(stats.autoRetryEvents.start).toBe(0)
      expect(result.evidence.requestBodies).toHaveLength(1)
    },
    120_000,
  )
})
