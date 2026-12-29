/**
 * 第二十二轮真实 Electron 离线演练场景：
 * - 正常任务链路（Mock Provider 脚本驱动真实 Electron / utilityProcess / 文件工具）；
 * - 用户中止；
 * - 预算耗尽阻止后续模型请求（Mock Server 429，不发往模型）；
 * - 进程异常退出后的证据采集、验收与重跑恢复。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { MockResponder, MockStep } from '../types'
import { getTask } from './catalog'
import { BudgetController, type BudgetLimits, type PriceTable } from './budget'
import { executeTask, createTaskMockResponder, type TaskExecutionResult } from './runner'
import { evaluateTask } from './evaluator'
import { DEFAULT_PRICING } from './preflight'

export interface RehearsalScenarioResult {
  id: string
  title: string
  passed: boolean
  checks: Array<{ id: string; passed: boolean; detail: string }>
  data: Record<string, unknown>
}

function budgetFor(limits: BudgetLimits, pricing: PriceTable): BudgetController {
  return new BudgetController(
    {
      ...limits,
      pricing,
      strictCostCap: false,
    },
    Date.now,
  )
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function usageStep(step: MockStep, index: number): MockStep {
  if (step.type === 'error') return step
  return {
    ...step,
    usage: {
      prompt_tokens: 900 + index * 100,
      completion_tokens: 60 + index * 20,
      total_tokens: 960 + index * 120,
    },
  }
}

export async function runOfflineTaskScenario(taskId: string): Promise<{
  result: TaskExecutionResult
  scenario: RehearsalScenarioResult
}> {
  const task = getTask(taskId)
  const pricing = DEFAULT_PRICING
  const budget = budgetFor(
    { maxTasks: 1, maxRequests: 12, maxConcurrency: 1, maxRetries: 0 },
    pricing,
  )
  const slot = budget.acquireTaskSlot(task.id)
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  let result: TaskExecutionResult
  try {
    result = await executeTask(task, { mode: 'offline', pricing, budget })
  } finally {
    budget.releaseTaskSlot(task.id)
  }
  const evaluation = result.evaluation!
  const checks = [
    {
      id: `${taskId}-executed-in-electron`,
      passed: result.metadata.requestCount > 0 && result.evidence.toolCalls.length > 0,
      detail: `requests=${result.metadata.requestCount} tools=${result.evidence.toolCalls.map((t) => t.name).join(',')}`,
    },
    {
      id: `${taskId}-tokens-captured`,
      passed: result.evidence.usage.some((item) => item.inputTokens > 0 && item.outputTokens > 0),
      detail: JSON.stringify(result.evidence.usage.map((item) => ({ input: item.inputTokens, output: item.outputTokens }))),
    },
    {
      id: `${taskId}-independent-acceptance`,
      passed: evaluation.completed && evaluation.requirements.every((req) => req.passed),
      detail: `status=${evaluation.status} score=${evaluation.score}`,
    },
  ]
  const scenario: RehearsalScenarioResult = {
    id: `offline-task-${taskId}`,
    title: `真实 Electron + Mock Provider 任务 ${taskId}`,
    passed: checks.every((item) => item.passed),
    checks,
    data: {
      evaluation,
      requestCount: result.metadata.requestCount,
      finalState: result.metadata.finalState,
      changedFiles: evaluation.changedFiles,
      tokenUsage: result.evidence.usage,
      toolCalls: result.evidence.toolCalls.map((item) => ({ name: item.name, status: item.status })),
    },
  }
  return { result, scenario }
}

export async function runUserAbortScenario(): Promise<RehearsalScenarioResult> {
  const task = getTask('A1')
  const pricing = DEFAULT_PRICING
  const budget = budgetFor({ maxTasks: 1, maxRequests: 6, maxConcurrency: 1 }, pricing)
  const gate = deferred<MockStep>()
  const slot = budget.acquireTaskSlot(task.id)
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  let result: TaskExecutionResult
  try {
    result = await executeTask(task, {
      mode: 'offline',
      pricing,
      budget,
      skipPrompts: true,
      responderFactory: () => async (ctx) => {
        if (ctx.index === 0) {
          return usageStep(
            {
              type: 'tool_calls',
              calls: [
                {
                  name: 'write',
                  arguments: {
                    path: 'src/discount.ts',
                    content: task.referenceFiles!['src/discount.ts']!,
                  },
                },
              ],
            },
            0,
          )
        }
        return gate.promise
      },
      onReady: async ({ page, mock, harness }) => {
        const input = page.locator('.composer-input textarea')
        await input.fill(task.prompt)
        await input.press('Enter')
        await mock!.waitForRequests(2, 20_000)
        await page.evaluate(() =>
          (
            window as unknown as {
              nioma: { agent: { stop(sessionId?: string): Promise<void> } }
            }
          ).nioma.agent.stop('default'),
        )
        const eventsFile = join(harness.home, 'sessions', 'default', 'events.jsonl')
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          if (existsSync(eventsFile) && readFileSync(eventsFile, 'utf8').includes('"type":"turn/end"')) break
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        gate.resolve(usageStep({ type: 'text', text: '被中止后的占位回复' }, 2))
        if (!existsSync(eventsFile) || !readFileSync(eventsFile, 'utf8').includes('"type":"turn/end"')) {
          throw new Error('用户中止后未观察到持久化 turn/end')
        }
      },
    })
  } finally {
    budget.releaseTaskSlot(task.id)
  }
  const evaluation = result.evaluation!
  const checks = [
    {
      id: 'user-abort-terminal',
      passed: result.metadata.finalState === 'stopped',
      detail: `finalState=${result.metadata.finalState}`,
    },
    {
      id: 'user-abort-status',
      passed: evaluation.status === 'cancelled' && !evaluation.completed,
      detail: `status=${evaluation.status}`,
    },
    {
      id: 'user-abort-usage-preserved',
      passed: result.evidence.usage.length > 0,
      detail: `usageRecords=${result.evidence.usage.length}`,
    },
  ]
  return {
    id: 'user-abort',
    title: '用户中止：停止本轮且不误判完成',
    passed: checks.every((item) => item.passed),
    checks,
    data: { evaluationStatus: evaluation.status, finalState: result.metadata.finalState },
  }
}

export async function runBudgetStopScenario(): Promise<RehearsalScenarioResult> {
  const task = getTask('A1')
  const pricing = DEFAULT_PRICING
  const budget = budgetFor({ maxTasks: 1, maxRequests: 1, maxConcurrency: 1 }, pricing)
  const slot = budget.acquireTaskSlot(task.id)
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  let result: TaskExecutionResult
  const responder: MockResponder = (ctx) => {
    if (ctx.index === 0) {
      return usageStep(
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'write',
              arguments: { path: 'src/discount.ts', content: task.referenceFiles!['src/discount.ts']! },
            },
          ],
        },
        0,
      )
    }
    return usageStep({ type: 'text', text: '第二次请求本应完成。' }, ctx.index)
  }
  try {
    result = await executeTask(task, {
      mode: 'offline',
      pricing,
      budget,
      responderFactory: () => responder,
    })
  } finally {
    budget.releaseTaskSlot(task.id)
  }
  const snapshot = budget.snapshot()
  const evaluation = result.evaluation!
  const checks = [
    {
      id: 'budget-request-blocked',
      passed: result.metadata.modelCallsBlocked >= 1 && result.metadata.requestCount === 1,
      detail: `blocked=${result.metadata.modelCallsBlocked} allowedRequests=${result.metadata.requestCount}`,
    },
    {
      id: 'budget-stopped-flag',
      passed: snapshot.stopped && Boolean(snapshot.stopReason),
      detail: snapshot.stopReason ?? 'not stopped',
    },
    {
      id: 'budget-not-completed',
      passed: !evaluation.completed && evaluation.status !== 'completed',
      detail: `status=${evaluation.status} finalState=${result.metadata.finalState}`,
    },
  ]
  return {
    id: 'budget-stop',
    title: '预算耗尽后停止新请求（Mock Server 拦截，不进入付费调用）',
    passed: checks.every((item) => item.passed),
    checks,
    data: { snapshot, status: evaluation.status, finalState: result.metadata.finalState },
  }
}

export async function runCrashRecoveryScenario(): Promise<RehearsalScenarioResult> {
  const task = getTask('A1')
  const pricing = DEFAULT_PRICING
  const budget = budgetFor({ maxTasks: 1, maxRequests: 6, maxConcurrency: 1 }, pricing)
  const gate = deferred<MockStep>()
  const slot = budget.acquireTaskSlot(task.id)
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  let crashed: TaskExecutionResult
  try {
    crashed = await executeTask(task, {
      mode: 'offline',
      pricing,
      budget,
      skipPrompts: true,
      responderFactory: () => async (ctx) => {
        if (ctx.index === 0) {
          return usageStep(
            {
              type: 'tool_calls',
              calls: [
                {
                  name: 'write',
                  arguments: { path: 'src/discount.ts', content: task.referenceFiles!['src/discount.ts']! },
                },
              ],
            },
            0,
          )
        }
        return gate.promise
      },
      onReady: async ({ page, app, mock, harness }) => {
        const input = page.locator('.composer-input textarea')
        await input.fill(task.prompt)
        await input.press('Enter')
        await mock!.waitForRequests(1, 20_000)
        const outputFile = join(harness.project, 'src/discount.ts')
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          if (existsSync(outputFile) && readFileSync(outputFile, 'utf8').includes('safePercent')) break
          await new Promise((resolve) => setTimeout(resolve, 100))
        }
        // 强制终止 Electron（模拟进程异常退出）。
        const proc = app.process()
        try {
          proc.kill('SIGKILL')
        } catch {
          // 某些环境不支持直接 kill，退化为关闭应用。
          await app.close().catch(() => undefined)
        }
        await new Promise((resolve) => setTimeout(resolve, 400))
        gate.resolve(usageStep({ type: 'text', text: '崩溃后占位回复' }, 1))
      },
    })
  } finally {
    budget.releaseTaskSlot(task.id)
  }

  // 恢复：同一任务在新隔离环境中重新执行，验证评测器可继续产出客观结果。
  const recovered = await runOfflineTaskScenario('A1')
  const crashEvaluation = crashed.evaluation!
  const persistedChange =
    crashEvaluation.changedFiles.modified.includes('src/discount.ts') ||
    crashEvaluation.changedFiles.added.includes('src/discount.ts')
  const persistedCheckPassed = crashEvaluation.checks.some((check) => check.id === 'A1-core' && check.passed)
  const checks = [
    {
      id: 'crash-not-completed',
      passed: !crashEvaluation.completed && ['interrupted', 'failed', 'blocked'].includes(crashEvaluation.status),
      detail: `status=${crashEvaluation.status} finalState=${crashed.metadata.finalState}`,
    },
    {
      id: 'crash-evidence-preserved',
      passed: persistedChange || persistedCheckPassed,
      detail: `changed=${crashEvaluation.changedFiles.modified.concat(crashEvaluation.changedFiles.added).join(',')} coreCheck=${persistedCheckPassed} toolCalls=${crashed.evidence.toolCalls.map((call) => call.name).join(',')}`,
    },
    {
      id: 'recovery-rerun-completed',
      passed: recovered.result.evaluation?.completed === true,
      detail: `status=${recovered.result.evaluation?.status} score=${recovered.result.evaluation?.score}`,
    },
  ]
  return {
    id: 'crash-recovery',
    title: 'Electron 进程异常退出后的证据采集、验收与重跑恢复',
    passed: checks.every((item) => item.passed),
    checks,
    data: {
      crashedStatus: crashEvaluation.status,
      crashedFinalState: crashed.metadata.finalState,
      recoveredStatus: recovered.result.evaluation?.status,
      recoveredScore: recovered.result.evaluation?.score,
    },
  }
}

export function createRehearsalResponder(task: ReturnType<typeof getTask>): MockResponder {
  return createTaskMockResponder(task)
}

export { evaluateTask }
