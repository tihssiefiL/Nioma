/**
 * 第十七轮：真实 Electron + 真实 Agent utilityProcess + 真实 Pi SDK +
 * 确定性 Mock Provider 的工具可靠性与结算一致性端到端验收（12 场景）。
 *
 * 隔离：临时 home / 临时项目；不读取真实凭据、不调用真实模型；
 * 结算故障/进程终止只通过 NIOMA_E2E_RUNTIME_CRASH_HOOK 隔离测试钩子。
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
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined

const harness = prepareHarness({
  prefix: 'r17-tool-rel',
  noCredentials: true,
  projectId: 'r17-project',
  ready: { selector: '.composer-send' },
  projectFiles: {
    'conflict.txt': 'base\n',
    'note.txt': 'note\n',
    'repeat-fail.txt': 'actual content\n',
    'recover.txt': 'alpha\nbeta\n',
    'shared-multi.txt': 'base\n',
  },
})

let queueGateRelease: (() => void) | null = null
let crashWriteRelease: (() => void) | null = null
let netAttempts = 0
const multiWaiters: Array<() => void> = []
let multiReached = 0

const responder: MockResponder = async ({ body }): Promise<MockStep> => {
  const { text, toolCount } = lastUserInfo(body)
  if (text.includes('R17_RECOVER')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          { name: 'edit', arguments: { path: 'recover.txt', edits: [{ oldText: 'WRONG', newText: 'beta2\n' }] } },
        ],
      }
    }
    if (toolCount === 1) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'recover.txt' } }] }
    if (toolCount === 2) {
      return {
        type: 'tool_calls',
        calls: [
          { name: 'edit', arguments: { path: 'recover.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] } },
        ],
      }
    }
    return { type: 'text', text: '已恢复并完成 recover.txt' }
  }
  if (text.includes('R17_CONFLICT')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'conflict.txt' } }] }
    if (toolCount === 1) {
      writeFileSync(join(harness.project, 'conflict.txt'), 'user-edit\n', 'utf8')
      return { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'conflict.txt', content: 'agent-1\n' } }] }
    }
    if (toolCount === 2) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'conflict.txt' } }] }
    if (toolCount === 3) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'conflict.txt', content: 'user-edit\nagent-2\n' } }],
      }
    }
    return { type: 'text', text: '冲突后基于最新内容恢复' }
  }
  if (text.includes('R17_INVALID')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'read', arguments: {} }] }
    return { type: 'text', text: '收到参数错误提示' }
  }
  if (text.includes('R17_VERIFY_START')) {
    if (toolCount === 0) {
      return { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'verify2.txt', content: 'wrong\n' } }] }
    }
    return { type: 'text', text: '已写入 verify2.txt' }
  }
  if (text.includes('R17_VERIFY_FIX')) {
    if (toolCount === 0) {
      return { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'verify2.txt', content: 'fixed\n' } }] }
    }
    return { type: 'text', text: '已修复 verify2.txt' }
  }
  if (text.includes('R17_REPEAT_FAIL')) {
    if (toolCount < 4) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'edit', arguments: { path: 'repeat-fail.txt', edits: [{ oldText: 'MISSING', newText: 'X' }] } }],
      }
    }
    return { type: 'text', text: '已多次尝试修改' }
  }
  if (text.includes('R17_UNRELATED')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'edit', arguments: { path: 'repeat-fail.txt', edits: [{ oldText: 'MISSING', newText: 'X' }] } }],
      }
    }
    if (toolCount === 1) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'note.txt' } }] }
    return { type: 'text', text: '所有操作都已完成' }
  }
  if (text.includes('R17_QUEUE_FIRST')) {
    return await new Promise<MockStep>((resolve) => {
      queueGateRelease = () => resolve({ type: 'text', text: '第一轮完成' })
    })
  }
  if (text.includes('R17_QUEUE_SECOND')) return { type: 'text', text: '第二轮完成' }
  if (text.includes('R17_QUEUE_CANCEL_SECOND')) return { type: 'text', text: '已取消的排队项不应执行' }
  if (text.includes('R17_NET')) {
    netAttempts += 1
    if (netAttempts === 1) return { type: 'error', status: 500, message: 'mock transient 500' }
    return { type: 'text', text: '重试后完成' }
  }
  if (text.includes('R17_MULTI_A') || text.includes('R17_MULTI_B')) {
    if (toolCount === 0) {
      return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'shared-multi.txt' } }] }
    }
    if (toolCount === 1) {
      multiReached += 1
      if (multiReached >= 2) {
        for (const release of multiWaiters.splice(0)) release()
      } else {
        await new Promise<void>((resolve) => multiWaiters.push(resolve))
      }
      const content = text.includes('R17_MULTI_A') ? 'A-write\n' : 'B-write\n'
      return { type: 'tool_calls', calls: [{ name: 'write', arguments: { path: 'shared-multi.txt', content } }] }
    }
    return { type: 'text', text: '并行任务结束' }
  }
  if (text.includes('R17_CRASH_WRITE')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'crash-after-tool.txt', content: 'after-tool\n' } }],
      }
    }
    return await new Promise<MockStep>((resolve) => {
      crashWriteRelease = () => resolve({ type: 'text', text: '迟到回复' })
    })
  }
  if (text.includes('R17_OK')) return { type: 'text', text: '正常继续完成' }
  return { type: 'text', text: '默认模拟回复' }
}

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
    unresolvedTools: string[]
    unresolvedDetails: string[]
    verification: string
    verificationConfigured?: boolean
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
  throw new Error(`等待超时：${label} last=${JSON.stringify(last)?.slice(0, 240)}`)
}
async function waitTurn(page: Page, sessionId: string, beforeCount: number, timeoutMs = 30_000): Promise<TurnLite> {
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
  await sleep(120)
  return turn
}
function requestCount(marker: string): number {
  return mock.requests.filter((r) => r.bodyText.includes(marker)).length
}

interface MainFixture {
  info(): Promise<{
    pid: number | null
    activeRunIds: string[]
    settlement: { pendingRecovery: number; settled: number; pending: Array<{ runId: string; failedSteps: string[] }> }
    progress: Array<{ runId: string; currentPhase: string; retryCount: number }>
  }>
  kill(): Promise<{ pid: number | null; killed: boolean }>
  arm(n: number): Promise<number>
  retry(): Promise<unknown>
}

let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
let page: Page | null = null
let fixture: MainFixture | null = null

try {
  if (process.env.NIOMA_E2E_RUNTIME_CRASH_HOOK !== '1') {
    throw new Error('需要 NIOMA_E2E_RUNTIME_CRASH_HOOK=1（隔离测试模式）')
  }
  const launched = await harness.launch()
  app = launched.app
  page = launched.page
  const electronApp = app
  const appAny = electronApp as unknown as {
    evaluate: <T>(fn: (electron: unknown, arg?: unknown) => T | Promise<T>, arg?: unknown) => Promise<T>
  }
  const fixtureBridge = {
    info: () =>
      appAny.evaluate(() => (globalThis as unknown as { __niomaRound16Fixture: MainFixture }).__niomaRound16Fixture.info()) as never,
    kill: () =>
      appAny.evaluate(() => (globalThis as unknown as { __niomaRound16Fixture: MainFixture }).__niomaRound16Fixture.killRuntime() as never) as never,
    arm: (n: number) =>
      appAny.evaluate((_electron, count) => (globalThis as unknown as { __niomaRound16Fixture: { armSettlementFault: (c: number) => number } }).__niomaRound16Fixture.armSettlementFault(count as number), n) as never,
    retry: () =>
      appAny.evaluate(() => (globalThis as unknown as { __niomaRound16Fixture: { retrySettlement: () => unknown } }).__niomaRound16Fixture.retrySettlement()) as never,
  }
  const rawFixture = {
    info: async () => (await fixtureBridge.info()) as Awaited<ReturnType<MainFixture['info']>>,
    kill: async () => (await fixtureBridge.kill()) as Awaited<ReturnType<MainFixture['kill']>>,
    arm: async (n: number) => (await fixtureBridge.arm(n)) as number,
    retry: async () => fixtureBridge.retry(),
  }
  fixture = rawFixture

  await page.evaluate(async () => {
    await window.nioma.agent.setAutoMode('default', true)
    const channels = await window.nioma.channels.list()
    const first = channels[0]
    if (first) await window.nioma.session.setChannel('default', first.id, first.models[0])
  })

  // 1. 工具失败后恢复并完成任务
  const recover = await sendAndWait(page, 'default', 'R17_RECOVER 修复 recover.txt')
  const recoverContent = readFileSync(join(harness.project, 'recover.txt'), 'utf8')
  check(
    'E2E-1-tool-failure-recovery',
    recover.status === 'done' &&
      recover.outcome?.toolFailureCount === 1 &&
      recover.outcome?.unresolvedFailures === 0 &&
      recoverContent === 'alpha\nbeta2\n',
    `status=${recover.status} outcome=${JSON.stringify(recover.outcome)} file=${JSON.stringify(recoverContent)}`,
  )

  // 2. 文件编辑/写入冲突（外部修改后旧版本覆盖被拒，重新读取后恢复）
  const conflict = await sendAndWait(page, 'default', 'R17_CONFLICT 处理文件冲突')
  const conflictContent = readFileSync(join(harness.project, 'conflict.txt'), 'utf8')
  check(
    'E2E-2-file-edit-conflict',
    conflict.outcome?.toolFailureCount === 1 &&
      conflict.outcome?.unresolvedFailures === 0 &&
      conflictContent === 'user-edit\nagent-2\n',
    `outcome=${JSON.stringify(conflict.outcome)} file=${JSON.stringify(conflictContent)} status=${conflict.status}`,
  )

  // 3. 无效参数（真实 Pi 参数校验错误返回可操作恢复提示）
  const invalid = await sendAndWait(page, 'default', 'R17_INVALID 测试无效参数')
  const invalidOutput = (invalid.steps ?? []).map((s) => s.output ?? '').join('\n')
  check(
    'E2E-3-invalid-arguments',
    (invalid.outcome?.unresolvedFailures ?? 0) >= 1 && invalidOutput.includes('INVALID_ARGUMENT'),
    `outcome=${JSON.stringify(invalid.outcome)} output=${invalidOutput.slice(0, 200)}`,
  )

  // 4. 测试失败后修复并重新验收
  const verifyFail = await sendAndWait(page, 'default', 'R17_VERIFY_START 写入并等待验收', [
    'R17_VERIFY_FIXTURE:verify2.txt:fixed',
  ])
  const verifyFix = await sendAndWait(page, 'default', 'R17_VERIFY_FIX 修复并重新验收', [
    'R17_VERIFY_FIXTURE:verify2.txt:fixed',
  ])
  const verifyContent = readFileSync(join(harness.project, 'verify2.txt'), 'utf8')
  check(
    'E2E-4-test-fail-fix-reverify',
    verifyFail.outcome?.verification === 'failed' &&
      verifyFail.status === 'failed' &&
      verifyFix.outcome?.verification === 'passed' &&
      verifyFix.status === 'done' &&
      verifyContent === 'fixed\n',
    `fail=${JSON.stringify(verifyFail.outcome)} fix=${JSON.stringify(verifyFix.outcome)} file=${JSON.stringify(verifyContent)}`,
  )

  // 5. 失败工具重复执行：有界阻断且不重复副作用
  const repeat = await sendAndWait(page, 'default', 'R17_REPEAT_FAIL 重复失败工具')
  const repeatOutputs = (repeat.steps ?? []).map((s) => s.output ?? '')
  const repeatContent = readFileSync(join(harness.project, 'repeat-fail.txt'), 'utf8')
  check(
    'E2E-5-repeated-failing-tool-bounded',
    (repeat.outcome?.unresolvedFailures ?? 0) >= 1 &&
      repeatOutputs.some((output) => output.includes('已跳过重复执行')) &&
      repeatContent === 'actual content\n',
    `outcome=${JSON.stringify(repeat.outcome)} skipped=${repeatOutputs.some((o) => o.includes('已跳过重复执行'))} steps=${repeatOutputs.length}`,
  )

  // 6. 无关工具成功但原任务仍失败（不得假称完成）
  const unrelated = await sendAndWait(page, 'default', 'R17_UNRELATED 修改失败后读其他文件')
  const unrelatedUi = await page.locator('.message.assistant').last().innerText().catch(() => '')
  check(
    'E2E-6-unrelated-success-keeps-failure',
    unrelated.text.includes('所有操作都已完成') &&
      (unrelated.outcome?.unresolvedFailures ?? 0) >= 1 &&
      unrelatedUi.includes('未解决失败'),
    `outcome=${JSON.stringify(unrelated.outcome)} ui=${unrelatedUi.slice(0, 160)}`,
  )

  // 7/8. 首轮结算失败且存在排队任务 → 队列不提前派发；自动补偿后继续排队任务且只启动一次
  {
    await fixture.arm(1)
    const before = (await historyOf(page, 'default')).length
    await send(page, 'default', 'R17_QUEUE_FIRST 第一轮结算故障')
    await waitFor('queue gate ready', async () => queueGateRelease !== null, (ready) => ready, 15_000)
    const secondBefore = requestCount('R17_QUEUE_SECOND')
    await page.evaluate(() =>
      window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R17_QUEUE_SECOND 第二条' }),
    )
    queueGateRelease?.()
    queueGateRelease = null
    const pendingSeen = await waitFor(
      'pending recovery seen or settled',
      () => fixture!.info(),
      (info) => info.settlement.pendingRecovery >= 1 || info.settlement.pending.some((p) => p.runId && p.failedSteps.includes('session-log')),
      2500,
    ).catch(() => null)
    // 等自动补偿后第二轮完成
    const afterTurns = await waitFor(
      'second queued turn completed',
      () => historyOf(page, 'default'),
      (turns) => turns.length >= before + 2 && turns.every((t) => t.status !== 'running'),
      12_000,
    )
    const queuedTurns = afterTurns.filter((t) => t.input.includes('R17_QUEUE_SECOND'))
    check(
      'E2E-7-settlement-failure-blocks-queue',
      pendingSeen !== null && queuedTurns.length === 1,
      `pending=${JSON.stringify(pendingSeen?.settlement ?? null)} queuedTurns=${queuedTurns.length}`,
    )
    check(
      'E2E-8-auto-recovery-continues-queue-once',
      queuedTurns.length === 1 &&
        requestCount('R17_QUEUE_SECOND') === 1 &&
        secondBefore === 0,
      `turns=${queuedTurns.length} req=${requestCount('R17_QUEUE_SECOND')}`,
    )
  }

  // 9. 补偿期间用户取消队列 → 补偿成功后不得重新启动已取消任务
  {
    await fixture.arm(2)
    const before = (await historyOf(page, 'default')).length
    await send(page, 'default', 'R17_QUEUE_FIRST 取消测试')
    await waitFor('queue gate ready', async () => queueGateRelease !== null, (ready) => ready, 15_000)
    await page.evaluate(() =>
      window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R17_QUEUE_CANCEL_SECOND 已取消' }),
    )
    queueGateRelease?.()
    queueGateRelease = null
    await waitFor('pending recovery', () => fixture!.info(), (info) => info.settlement.pendingRecovery >= 1, 3000)
    await page.evaluate(() => window.nioma.agent.queueClear({ sessionId: 'default' }))
    const queueAfterClear = await page.evaluate(() => window.nioma.agent.queues())
    await waitFor(
      'compensation settled',
      () => fixture!.info(),
      (info) => info.settlement.pendingRecovery === 0,
      5000,
    )
    await sleep(700)
    const turns = await historyOf(page, 'default')
    check(
      'E2E-9-cancel-during-compensation-wins',
      queueAfterClear.find((q) => q.sessionId === 'default')?.items.length === 0 || queueAfterClear.length === 0,
      `queue=${JSON.stringify(queueAfterClear)}`,
    )
    check(
      'E2E-9-cancelled-queue-not-restarted',
      turns.length === before + 1 &&
        !turns.some((t) => t.input.includes('R17_QUEUE_CANCEL_SECOND')) &&
        requestCount('R17_QUEUE_CANCEL_SECOND') === 0,
      `turns=${turns.length}/${before + 1} cancelledReq=${requestCount('R17_QUEUE_CANCEL_SECOND')}`,
    )
  }

  // 10. 网络异常与重试（HTTP 500 → Pi SDK 自动重试 → 运行进度真实反映重试）
  {
    netAttempts = 0
    const before = (await historyOf(page, 'default')).length
    await send(page, 'default', 'R17_NET 网络重试测试')
    const retryProgress = await waitFor(
      'retry progress',
      () => fixture!.info(),
      (info) => info.progress.some((p) => p.retryCount >= 1),
      6000,
    ).catch(() => null)
    const netTurn = await waitTurn(page, 'default', before, 15_000)
    check(
      'E2E-10-network-retry-progress',
      retryProgress !== null &&
        retryProgress.progress.some((p) => p.retryCount >= 1 && p.currentPhase === 'network-retrying'),
      `progress=${JSON.stringify(retryProgress?.progress ?? null)}`,
    )
    check(
      'E2E-10-network-retry-completes',
      netTurn.status === 'done' && netTurn.text.includes('重试后完成') && netAttempts >= 2,
      `status=${netTurn.status} text=${netTurn.text.slice(0, 40)} attempts=${netAttempts}`,
    )
  }

  // 11. 多 Agent 并行修改冲突（两个真实会话同时读写同一文件）
  {
    const session2 = await page.evaluate(async () => {
      const created = await window.nioma.session.create({ mode: 'agent', projectId: 'r17-project' })
      const channels = await window.nioma.channels.list()
      const first = channels[0]
      if (first) await window.nioma.session.setChannel(created.id, first.id, first.models[0])
      await window.nioma.agent.setAutoMode(created.id, true)
      return created.id
    })
    multiReached = 0
    multiWaiters.length = 0
    const beforeA = (await historyOf(page, 'default')).length
    const beforeB = (await historyOf(page, session2)).length
    await page.evaluate(
      async ({ sidB }) => {
        await Promise.all([
          window.nioma.agent.send('R17_MULTI_A 并行修改', 'default', [], [], null, undefined, undefined, undefined),
          window.nioma.agent.send('R17_MULTI_B 并行修改', sidB, [], [], null, undefined, undefined, undefined),
        ])
      },
      { sidB: session2 },
    )
    const turnA = await waitTurn(page, 'default', beforeA, 25_000)
    const turnB = await waitTurn(page, session2, beforeB, 25_000)
    const multiContent = readFileSync(join(harness.project, 'shared-multi.txt'), 'utf8')
    const unresolvedA = turnA.outcome?.unresolvedFailures ?? 0
    const unresolvedB = turnB.outcome?.unresolvedFailures ?? 0
    check(
      'E2E-11-multi-agent-file-conflict',
      (multiContent === 'A-write\n' || multiContent === 'B-write\n') &&
        (unresolvedA === 0) !== (unresolvedB === 0),
      `file=${JSON.stringify(multiContent)} A=${unresolvedA} B=${unresolvedB} statuses=${turnA.status}/${turnB.status}`,
    )
  }

  // 12. 工具执行成功后运行时异常退出（文件保留、不重复执行、可继续）
  {
    const before = (await historyOf(page, 'default')).length
    await send(page, 'default', 'R17_CRASH_WRITE 写入后等待')
    await waitFor(
      'second model request after tool',
      async () => requestCount('R17_CRASH_WRITE') >= 2,
      (ready) => ready,
      15_000,
    )
    const killed = await fixture.kill()
    crashWriteRelease?.()
    crashWriteRelease = null
    const crashTurn = await waitTurn(page, 'default', before, 15_000)
    const file = join(harness.project, 'crash-after-tool.txt')
    const content = existsSync(file) ? readFileSync(file, 'utf8') : ''
    await waitFor('runtime idle', () => fixture!.info(), (info) => info.activeRunIds.length === 0, 10_000)
    check(
      'E2E-12-tool-success-then-runtime-crash',
      killed.killed &&
        content === 'after-tool\n' &&
        crashTurn.status === 'failed' &&
        crashTurn.text.includes('运行时异常退出'),
      `killed=${killed.killed} content=${JSON.stringify(content)} status=${crashTurn.status} text=${crashTurn.text.slice(0, 60)}`,
    )
    const next = await sendAndWait(page, 'default', 'R17_OK 崩溃后继续')
    check(
      'E2E-12-next-turn-works',
      next.status === 'done' && next.text.includes('正常继续完成'),
      `status=${next.status} text=${next.text.slice(0, 40)}`,
    )
  }
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  queueGateRelease?.()
  crashWriteRelease?.()
  for (const release of multiWaiters.splice(0)) release()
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
if (outPath) {
  writeFileSync(outPath, JSON.stringify(summary, null, 2))
}
console.log(JSON.stringify(summary, null, 2))
if (failed.length > 0) process.exitCode = 1
