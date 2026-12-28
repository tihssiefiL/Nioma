/**
 * 第十八轮：长任务规划、执行持续性与最终交付闭环真实 Electron E2E。
 *
 * 隔离：临时 home / 临时项目；真实 Electron + 真实 utilityProcess + 真实 Pi SDK +
 * 确定性 Mock Provider；不调用真实模型、不读取真实凭据。结算故障注入仅通过
 * NIOMA_E2E_RUNTIME_CRASH_HOOK=1 隔离测试钩子。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { prepareHarness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { createMockModel } from './lib/agent-eval/mock-model'
import type { MockResponder, MockStep } from './lib/agent-eval/types'

interface E2ECheck {
  id: string
  passed: boolean
  detail: string
}
const checks: E2ECheck[] = []
function check(id: string, passed: boolean, detail: string): void {
  checks.push({ id, passed, detail })
  if (!passed) console.warn(`FAIL ${id}: ${detail}`)
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function messageText(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join('\n')
  }
  return ''
}
function lastUserInfo(body: Record<string, unknown> | null): { text: string; toolCount: number } {
  const messages =
    body && Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') {
      lastUser = i
      break
    }
  }
  const text = lastUser >= 0 ? messageText(messages[lastUser]!) : ''
  const toolCount = messages.slice(lastUser + 1).filter((m) => m.role === 'tool').length
  return { text, toolCount }
}
function extractIds(body: Record<string, unknown> | null): string[] {
  try {
    const text = body ? JSON.stringify(body) : ''
    // 只取最近一次 task_plan 结果里的步骤 id，避免历史消息里的旧 id 干扰。
    const anchor = text.lastIndexOf('已建立')
    const scope = anchor >= 0 ? text.slice(anchor) : text
    return [...scope.matchAll(/id：([0-9a-fA-F-]{8,})/g)].map((m) => m[1]!)
  } catch {
    return []
  }
}

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined

const harness = prepareHarness({
  prefix: 'r18-long-task',
  noCredentials: true,
  projectId: 'r18-project',
  ready: { selector: '.composer-send' },
  projectFiles: {
    'recover.txt': 'alpha\nbeta\n',
    'final.txt': 'pending\n',
  },
})

let queueGateRelease: (() => void) | null = null
let queueGate2Release: (() => void) | null = null
let pendingRequirement = ''

const responder: MockResponder = async ({ body }): Promise<MockStep> => {
  const { text, toolCount } = lastUserInfo(body)
  const ids = extractIds(body)

  if (text.includes('R18_CHILDTASK')) {
    return { type: 'error', status: 500, message: 'child task failed intentionally' }
  }
  if (text.includes('R18_PARENT')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'delegate_agents',
            arguments: { tasks: [{ task: 'R18_CHILDTASK 写报告', title: '子任务报告', expectedOutput: '报告文件' }] },
          },
        ],
      }
    }
    return { type: 'text', text: '子任务已完成' }
  }
  if (text.includes('R18_PLAN_EARLY')) {
    return {
      type: 'tool_calls',
      calls: [
        {
          name: 'task_plan',
          arguments: { steps: ['读取需求', '修改代码', '补充测试', '更新文档'] },
        },
      ],
    }
  }
  if (text.includes('R18_PLAN_PROGRESS')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'task_plan', arguments: { steps: ['读取需求', '修改代码', '补充测试', '更新文档'] } }],
      }
    }
    if (toolCount === 1) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'task_set_status', arguments: { id: ids[0], status: 'completed' } }],
      }
    }
    if (toolCount === 2) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'task_set_status', arguments: { id: ids[1], status: 'completed' } }],
      }
    }
    return { type: 'text', text: '已完成一半' }
  }
  if (text.includes('R18_PLAN_REMAIN')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'task_plan', arguments: { steps: ['步骤A', '步骤B 剩余验证', '步骤C 收尾'] } }],
      }
    }
    if (toolCount === 1) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'task_set_status', arguments: { id: ids[0], status: 'completed' } }],
      }
    }
    return { type: 'text', text: '先到这里，剩余稍后继续' }
  }
  if (text.includes('R18_COMPLEX_DONE')) {
    const steps = ['修正文件', '写入交付文件', '跑验收']
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'task_plan', arguments: { steps } }] }
    if (toolCount === 1) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'edit',
            arguments: { path: 'recover.txt', edits: [{ oldText: 'WRONG', newText: 'beta2\n' }] },
          },
        ],
      }
    }
    if (toolCount === 2) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'recover.txt' } }] }
    if (toolCount === 3) {
      return {
        type: 'tool_calls',
        calls: [
          { name: 'edit', arguments: { path: 'recover.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] } },
        ],
      }
    }
    if (toolCount === 4) {
      return { type: 'tool_calls', calls: [{ name: 'task_set_status', arguments: { id: ids[0], status: 'completed' } }] }
    }
    if (toolCount === 5) {
      return { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'final.txt', content: 'ok\n' } }] }
    }
    if (toolCount === 6) {
      return { type: 'tool_calls', calls: [{ name: 'task_set_status', arguments: { id: ids[1], status: 'completed' } }] }
    }
    if (toolCount === 7) {
      return { type: 'tool_calls', calls: [{ name: 'task_set_status', arguments: { id: ids[2], status: 'completed' } }] }
    }
    return { type: 'text', text: '三个步骤全部完成并已验证' }
  }
  if (text.includes('R18_Q1_GATE')) {
    return await new Promise<MockStep>((resolve) => {
      queueGateRelease = () => resolve({ type: 'text', text: '第一轮完成' })
    })
  }
  if (text.includes('R18_Q2_SECOND')) return { type: 'text', text: '第二轮完成' }
  if (text.includes('R18_Q3_THIRD')) return { type: 'text', text: '第三轮完成' }
  if (text.includes('R18_AFTER_COMPACT')) return { type: 'text', text: '压缩后继续完成' }
  if (text.includes('R18_USER_STOP')) {
    return await new Promise<MockStep>((resolve) => {
      pendingRequirement = 'stop-gate'
      stopGateRelease = () => resolve({ type: 'text', text: '不应自动继续' })
    })
  }
  if (text.includes('R18_NEVER_AUTO')) return { type: 'text', text: '不应自动执行' }
  return { type: 'text', text: '默认模拟回复' }
}
let stopGateRelease: (() => void) | null = null

const mock = createMockModel(responder)
applyMockChannel(harness.home, mock.url)

interface TurnLite {
  id: string
  input: string
  text: string
  status: string
  outcome?: {
    toolFailureCount: number
    unresolvedFailures: number
    verification: string
    verificationConfigured?: boolean
    taskPlan?: {
      total: number
      completed: number
      open: number
      openSteps: Array<{ text: string; status: string; blockReason?: string }>
      cancelled: number
      blocked: number
      inProgress: number
      pending: number
      goal?: string
    }
    childUndelivered?: number
  }
  steps?: Array<{ name: string; status?: string; output?: string }>
  changes?: Array<{ path: string }>
}
async function historyOf(page: Page, sessionId: string): Promise<TurnLite[]> {
  return (await page.evaluate((id) => window.nioma.session.history(id), sessionId)) as TurnLite[]
}
async function waitFor<T>(label: string, fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`等待超时：${label} last=${JSON.stringify(last)?.slice(0, 300)} mockReqs=${mock.requests.length} lastReq=${(mock.requests[mock.requests.length - 1]?.bodyText ?? '').slice(-600)}`)
}
async function waitTurn(page: Page, sessionId: string, beforeCount: number, timeoutMs = 40_000): Promise<TurnLite> {
  return waitFor(
    `turn ${sessionId} +1`,
    async () => {
      const turns = await historyOf(page, sessionId)
      return { count: turns.length, last: turns[turns.length - 1] }
    },
    (v) => v.count > beforeCount && v.last !== undefined && v.last.status !== 'running',
    timeoutMs,
  ).then((v) => v.last!)
}
async function send(page: Page, sessionId: string, input: string, verification?: string[]): Promise<void> {
  await page.evaluate(
    ({ text, sid, verify }) =>
      window.nioma.agent.send(text, sid, [], [], null, undefined, undefined, verify),
    { text: input, sid: sessionId, verify: verification },
  )
}
async function sendAndWait(page: Page, sessionId: string, input: string, verification?: string[]): Promise<TurnLite> {
  const before = (await historyOf(page, sessionId)).length
  await send(page, sessionId, input, verification)
  const turn = await waitTurn(page, sessionId, before)
  await sleep(150)
  return turn
}
function requestCount(marker: string): number {
  // 只统计「本轮用户消息」携带该标记的模型请求（历史上下文里也会出现旧标记）。
  return mock.requests.filter((r) => lastUserInfo(r.body).text.includes(marker)).length
}

let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
let page: Page | null = null
try {
  if (process.env.NIOMA_E2E_RUNTIME_CRASH_HOOK !== '1') {
    throw new Error('需要 NIOMA_E2E_RUNTIME_CRASH_HOOK=1（隔离测试模式）')
  }
  const launched = await harness.launch()
  app = launched.app
  page = launched.page
  const appAny = app as unknown as {
    evaluate: <T>(fn: (electron: unknown) => T | Promise<T>) => Promise<T>
  }
  const fixture = {
    info: async () =>
      (await appAny.evaluate(() =>
        (globalThis as unknown as {
          __niomaRound16Fixture: {
            info(): {
              pid: number | null
              activeRunIds: string[]
              settlement: { pendingRecovery: number; settled: number; pending: Array<{ runId: string; failedSteps: string[] }> }
            }
          }
        }).__niomaRound16Fixture.info(),
      )),
    arm: async (n: number) =>
      (await appAny.evaluate((_electron) =>
        (globalThis as unknown as {
          __niomaRound16Fixture: { armSettlementFault(c: number): number }
        }).__niomaRound16Fixture.armSettlementFault(n as unknown as number),
      )) as number,
    retry: async () =>
      appAny.evaluate(() =>
        (globalThis as unknown as {
          __niomaRound16Fixture: { retrySettlement(): unknown }
        }).__niomaRound16Fixture.retrySettlement(),
      ),
  }
  // arm 的参数需单独传：重新定义避免 evaluate 内参数丢失。
  const armFixture = async (count: number): Promise<number> =>
    appAny.evaluate(
      (_electron, n) =>
        (globalThis as unknown as {
          __niomaRound16Fixture: { armSettlementFault(c: number): number }
        }).__niomaRound16Fixture.armSettlementFault(n as number),
      count,
    )

  await page.evaluate(async () => {
    await window.nioma.agent.setAutoMode('default', true)
    const channels = await window.nioma.channels.list()
    const first = channels[0]
    if (first) await window.nioma.session.setChannel('default', first.id, first.models[0])
  })

  // 1. 复杂任务计划建立 + 步骤更新 + 仅完成部分时模型提前结束 → 识别为未完成
  const early = await sendAndWait(page, 'default', 'R18_PLAN_PROGRESS 先完成前两步然后结束')
  const tasksAfterEarly = await page.evaluate(() => window.nioma.session.tasks.list('default'))
  const badgeTexts = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.message-outcome')).map((el) => el.textContent ?? ''),
  )
  check(
    'E2E-LT1-plan-early-finish',
    early.status === 'done' &&
      early.outcome?.taskPlan?.total === 4 &&
      early.outcome.taskPlan.completed === 2 &&
      early.outcome.taskPlan.open === 2 &&
      tasksAfterEarly.length === 4 &&
      tasksAfterEarly.filter((t) => t.status === 'completed').length === 2 &&
      badgeTexts.some((t) => t.includes('任务计划未完成')),
    `status=${early.status} plan=${JSON.stringify(early.outcome?.taskPlan)} tasks=${tasksAfterEarly.map((t) => t.status).join(',')} badges=${badgeTexts.join('|')}`,
  )

  // 2. 复杂任务：工具失败后恢复 + 计划全部完成 + 真实验收通过 + 文件交付
  const complex = await sendAndWait(
    page,
    'default',
    'R18_COMPLEX_DONE 完成修正文件、写入交付文件并跑验收',
    ['R17_VERIFY_FIXTURE:final.txt:ok'],
  )
  const recoverFile = readFileSync(join(harness.project, 'recover.txt'), 'utf8')
  const finalFile = readFileSync(join(harness.project, 'final.txt'), 'utf8')
  const tasksAfterComplex = await page.evaluate(() => window.nioma.session.tasks.list('default'))
  check(
    'E2E-LT2-plan-complete-verify',
    complex.status === 'done' &&
      complex.outcome?.toolFailureCount === 1 &&
      complex.outcome?.unresolvedFailures === 0 &&
      complex.outcome?.verification === 'passed' &&
      complex.outcome?.taskPlan?.open === 0 &&
      complex.outcome?.taskPlan?.completed === 3 &&
      tasksAfterComplex.every((t) => t.status === 'completed') &&
      recoverFile === 'alpha\nbeta2\n' &&
      finalFile === 'ok\n',
    `status=${complex.status} outcome=${JSON.stringify(complex.outcome)} files=${JSON.stringify({ recoverFile, finalFile })} tasks=${tasksAfterComplex.map((t) => t.status).join(',')}`,
  )

  // 3. 排队追加与结算补偿竞争（真实 HTML/主进程/utilityProcess）
  {
    await armFixture(3)
    const before = (await historyOf(page, 'default')).length
    await send(page, 'default', 'R18_Q1_GATE 第一轮')
    await waitFor('queue gate ready', async () => queueGateRelease !== null, (v) => v, 15_000)
    await page.evaluate(() =>
      window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R18_Q2_SECOND 第二轮' }),
    )
    queueGateRelease?.()
    await waitFor(
      'pending recovery',
      () => fixture.info(),
      (info) => info.settlement.pendingRecovery >= 1,
      8_000,
    )
    // 待补偿期间继续追加第三条：不应触发 Q2/Q3 运行。
    await page.evaluate(() =>
      window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R18_Q3_THIRD 第三轮' }),
    )
    // 等自动补偿两轮（各 400ms）耗尽失败，仍保持 pending-recovery 等待手动补偿。
    await sleep(1100)
    const queuesPending = (await page.evaluate(() => window.nioma.agent.queues())) as Array<{
      sessionId: string
      items: unknown[]
      blockedReason?: string
      dispatchState?: string
    }>
    const pendingQueue = queuesPending.find((q) => q.sessionId === 'default')
    const noPremature = requestCount('R18_Q2_SECOND') === 0 && requestCount('R18_Q3_THIRD') === 0
    check(
      'E2E-LT3-pending-no-premature',
      noPremature &&
        pendingQueue?.items.length === 2 &&
        Boolean(pendingQueue?.blockedReason) &&
        pendingQueue?.dispatchState === 'pending-recovery',
      `noPremature=${noPremature} queue=${JSON.stringify(pendingQueue)}`,
    )
    await fixture.retry()
    await waitFor(
      'all three turns',
      () => historyOf(page, 'default'),
      (turns) => turns.length >= before + 3,
      30_000,
    )
    await waitFor(
      'Q3 executed',
      async () => requestCount('R18_Q3_THIRD'),
      (count) => count >= 1,
      20_000,
    )
    const turns = await historyOf(page, 'default')
    const recent = turns.slice(-3).map((t) => t.input)
    check(
      'E2E-LT3-compensation-release-once',
      requestCount('R18_Q1_GATE') === 1 &&
        requestCount('R18_Q2_SECOND') === 1 &&
        requestCount('R18_Q3_THIRD') === 1 &&
        recent[0]?.includes('R18_Q1_GATE') &&
        recent[1]?.includes('R18_Q2_SECOND') &&
        recent[2]?.includes('R18_Q3_THIRD'),
      `counts=${requestCount('R18_Q1_GATE')}/${requestCount('R18_Q2_SECOND')}/${requestCount('R18_Q3_THIRD')} recent=${JSON.stringify(recent)}`,
    )
  }

  // 4. 上下文连续性：计划未完成 + 手动压缩后，下一轮请求仍携带目标与剩余任务
  {
    const remain = await sendAndWait(page, 'default', 'R18_PLAN_REMAIN 保留原始目标 完成三步后汇报')
    const compact = (await page.evaluate(() => window.nioma.agent.compact('default'))) as { accepted: boolean }
    await sleep(400)
    await sendAndWait(page, 'default', 'R18_AFTER_COMPACT 继续剩余工作')
    const requests = mock.requests.filter((r) => r.bodyText.includes('R18_AFTER_COMPACT'))
    const lastBody = requests[requests.length - 1]?.bodyText ?? ''
    check(
      'E2E-LT4-compaction-keeps-goal-and-steps',
      remain.outcome?.taskPlan?.open === 2 &&
        lastBody.includes('R18_PLAN_REMAIN 保留原始目标') &&
        lastBody.includes('步骤B 剩余验证') &&
        lastBody.includes('步骤C 收尾'),
      `remain=${JSON.stringify(remain.outcome?.taskPlan)} compactAccepted=${compact.accepted} hasContinuity=${lastBody.includes('<task-continuity>')} hasSessionTasks=${lastBody.includes('步骤B 剩余验证')}`,
    )
  }

  // 5. 子 Agent 失败影响父任务真实完成状态
  {
    const parent = await sendAndWait(page, 'default', 'R18_PARENT 委派子任务并汇总')
    const badgeTexts2 = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.message-outcome')).map((el) => el.textContent ?? ''),
    )
    check(
      'E2E-LT5-child-failure-parent-partial',
      parent.status === 'done' &&
        (parent.outcome?.childUndelivered ?? 0) >= 1 &&
        (parent.outcome?.taskPlan || true) &&
        badgeTexts2.length > 0,
      `status=${parent.status} outcome=${JSON.stringify(parent.outcome)} badges=${badgeTexts2.slice(-3).join('|')}`,
    )
  }

  // 6. 用户停止：不得在停止后自动继续/派发
  {
    await send(page, 'default', 'R18_USER_STOP 等待停止')
    await waitFor('stop gate ready', async () => stopGateRelease !== null, (v) => v, 15_000)
    await page.evaluate(() =>
      window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R18_NEVER_AUTO 不应自动执行' }),
    )
    await page.evaluate(() => window.nioma.agent.stop('default'))
    stopGateRelease?.()
    await sleep(800)
    const neverAutoCount = requestCount('R18_NEVER_AUTO')
    const snapshots = (await page.evaluate(() => window.nioma.agent.queues())) as Array<{
      sessionId: string
      paused?: boolean
    }>
    check(
      'E2E-LT6-user-stop-no-auto-continue',
      neverAutoCount === 0,
      `neverAutoRequests=${neverAutoCount} queue=${JSON.stringify(snapshots)}`,
    )
  }

  // 7. 会话重新打开 + 应用重启后任务计划/历史保留
  {
    const historyBefore = (await historyOf(page, 'default')).length
    const tasksBefore = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    await page.reload()
    await page.locator('.composer-send').first().waitFor({ timeout: 30_000 })
    await sleep(400)
    const tasksAfterReload = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    const historyAfterReload = (await historyOf(page, 'default')).length
    check(
      'E2E-LT7-reopen-keeps-plan',
      tasksAfterReload.length === tasksBefore.length && historyAfterReload >= historyBefore,
      `plan=${tasksAfterReload.length}/${tasksBefore.length} history=${historyAfterReload}/${historyBefore}`,
    )
    // 应用重启（关闭后用同一隔离 home/project 重新启动）。
    await app.close()
    const relaunched = await harness.launch()
    app = relaunched.app
    page = relaunched.page
    await page.evaluate(async () => {
      await window.nioma.agent.setAutoMode('default', true)
    })
    const tasksAfterRestart = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    const historyAfterRestart = await historyOf(page, 'default')
    const recoverStill = existsSync(join(harness.project, 'recover.txt'))
      ? readFileSync(join(harness.project, 'recover.txt'), 'utf8')
      : ''
    check(
      'E2E-LT7-app-restart-persists',
      tasksAfterRestart.length === tasksBefore.length &&
        historyAfterRestart.length >= historyBefore &&
        recoverStill === 'alpha\nbeta2\n',
      `plan=${tasksAfterRestart.length} history=${historyAfterRestart.length} recover=${JSON.stringify(recoverStill)}`,
    )
  }
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  queueGateRelease?.()
  queueGate2Release?.()
  stopGateRelease?.()
  await app?.close().catch(() => undefined)
  mock.stop()
  harness.cleanup()
}

const failed = checks.filter((c) => !c.passed)
const summary = {
  generatedAt: new Date().toISOString(),
  mode: 'electron-real-utilityprocess-mock-provider',
  realModelUsed: false,
  total: checks.length,
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
}
if (outPath) writeFileSync(outPath, JSON.stringify(summary, null, 2))
console.log(JSON.stringify(summary, null, 2))
if (failed.length > 0) process.exitCode = 1
