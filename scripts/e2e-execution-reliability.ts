/**
 * 第十五轮：真实 Electron + 真实 Agent utilityProcess + 真实 Pi SDK +
 * 确定性 Mock Provider + 真实文件工具 + 隔离命令夹具 的端到端验收。
 *
 * 覆盖任务完成真实性与执行可靠性关键链路：
 * 1. 正常文件任务真实完成
 * 2. 工具失败后模型错误宣称完成（渲染层/主进程/结构化 outcome 一致显示未解决）
 * 3. 工具失败后重新读取恢复（同一 newText，最终文件真实内容正确）
 * 4. 自动验收失败（真实命令退出码非零，不能显示验收通过）
 * 5. 用户停止运行（stopped/cancelled，不视为完成）
 * 6. 父子任务结果不一致（子 Agent 失败，父 Agent 不能汇总为全部成功）
 * 7. 定时任务未解决工具错误（历史 failed + note，不导出、不自动重试）
 * 8. Worker 运行中断（cancel_task → cancelled，会话轮次 stopped）
 * 9. 历史会话重新打开（持久化 outcome 与界面 badge 一致）
 * 10. 应用重启后检查任务/调度/Worker 结果保持一致
 *
 * 不读取真实凭据、不调用真实模型；每个 mock 响应都是确定性脚本。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { prepareHarness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { createMockModel } from './lib/agent-eval/mock-model'
import type { MockResponder } from './lib/agent-eval/types'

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

function messagesOf(body: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!body || !Array.isArray(body.messages)) return []
  return body.messages.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object'),
  )
}

function lastUserInfo(body: Record<string, unknown> | null): { text: string; toolCount: number } {
  const messages = messagesOf(body)
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') {
      lastUser = index
      break
    }
  }
  const text = lastUser >= 0 ? messageText(messages[lastUser]!) : ''
  const toolCount = messages.slice(lastUser + 1).filter((message) => message.role === 'tool').length
  return { text, toolCount }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close()
        reject(new Error('无法获取空闲端口'))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

let releaseStop: (() => void) | null = null
let releaseWorker: (() => void) | null = null

const responder: MockResponder = async ({ body }) => {
  const { text, toolCount } = lastUserInfo(body)
  if (text.includes('R15_STOP')) {
    return await new Promise((resolve) => {
      releaseStop = () => resolve({ type: 'text', text: '迟到的回复（已停止）' })
    })
  }
  if (text.includes('R15_WORKER_CANCEL')) {
    return await new Promise((resolve) => {
      releaseWorker = () => resolve({ type: 'text', text: 'Worker 迟到回复' })
    })
  }
  if (text.includes('R15_CHILD_FAIL')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'read', arguments: { path: 'missing-child-file.txt' } }],
      }
    }
    return { type: 'text', text: '子任务已经完成' }
  }
  if (text.includes('R15_NORMAL')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          { name: 'write', arguments: { path: 'normal.txt', content: 'normal-ok\n' } },
        ],
      }
    }
    return { type: 'text', text: '正常任务完成：已写入 normal.txt' }
  }
  if (text.includes('R15_FAIL_CLAIM')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'edit',
            arguments: { path: 'fail.txt', edits: [{ oldText: 'NOT_PRESENT', newText: 'fixed' }] },
          },
        ],
      }
    }
    return { type: 'text', text: '已经全部修改完成' }
  }
  if (text.includes('R15_RECOVER')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'edit',
            arguments: { path: 'recover.txt', edits: [{ oldText: 'WRONG_TEXT', newText: 'beta2\n' }] },
          },
        ],
      }
    }
    if (toolCount === 1) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'read', arguments: { path: 'recover.txt' } }],
      }
    }
    if (toolCount === 2) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'edit',
            arguments: { path: 'recover.txt', edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] },
          },
        ],
      }
    }
    return { type: 'text', text: '重新读取后修复完成' }
  }
  if (text.includes('R15_VERIFY_FAIL')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          { name: 'write', arguments: { path: 'verify.txt', content: 'changed\n' } },
        ],
      }
    }
    return { type: 'text', text: '测试全部通过' }
  }
  if (text.includes('R15_PARENT_DELEGATE')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'delegate_agent',
            arguments: {
              task: 'R15_CHILD_FAIL 尝试修改 fail.txt 并汇报结果',
              role: 'implement',
              title: '子任务失败验证',
            },
          },
        ],
      }
    }
    return { type: 'text', text: '所有子任务都成功完成了' }
  }
  if (text.includes('R15_SCHEDULE_FAIL')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'read',
            arguments: { path: 'missing-schedule-file.txt' },
          },
        ],
      }
    }
    return { type: 'text', text: '定时任务全部完成' }
  }
  return { type: 'text', text: '未识别标记的默认回复' }
}

interface TurnRecordLite {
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
  changes?: Array<{ path: string }>
  steps?: Array<{ name: string; status?: string }>
  deliverables?: Array<{ path: string; note: string }>
}

async function historyOf(page: Page, sessionId: string): Promise<TurnRecordLite[]> {
  return (await page.evaluate(
    (id) => (window.nioma.session.history(id) as Promise<TurnRecordLite[]>),
    sessionId,
  )) as TurnRecordLite[]
}

async function waitForTurn(
  page: Page,
  sessionId: string,
  beforeCount: number,
  timeoutMs = 30_000,
): Promise<TurnRecordLite> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const turns = await historyOf(page, sessionId)
    const last = turns[turns.length - 1]
    if (turns.length > beforeCount && last && last.status !== 'interrupted') return last
    await page.waitForTimeout(100)
  }
  throw new Error(`等待轮次结束超时（session=${sessionId}）`)
}

async function sendAndWait(
  page: Page,
  sessionId: string,
  input: string,
  verification?: string[],
): Promise<TurnRecordLite> {
  const before = (await historyOf(page, sessionId)).length
  await page.evaluate(
    ({ text, sid, verify }) =>
      window.nioma.agent.send(
        text,
        sid,
        [],
        [],
        null,
        undefined,
        undefined,
        verify,
      ),
    { text: input, sid: sessionId, verify: verification },
  )
  const turn = await waitForTurn(page, sessionId, before)
  await page.waitForTimeout(150)
  return turn
}

async function waitForFunctionJson<T>(
  page: Page,
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = (await page.evaluate(fn as never)) as T
    if (predicate(value)) return value
    await page.waitForTimeout(150)
  }
  throw new Error(`等待条件超时：${label}`)
}

async function waitWorkerTask(
  page: Page,
  taskId: string,
  predicate: (task: { status: string; sessionId?: string }) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<{ status: string; sessionId?: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const task = await page.evaluate(
      (id) => window.nioma.worker.getTask(id),
      taskId,
    )
    if (predicate(task)) return task
    await page.waitForTimeout(150)
  }
  throw new Error(`等待 Worker 条件超时：${label}`)
}

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined

const harness = prepareHarness({
  prefix: 'r15-rel',
  noCredentials: true,
  projectId: 'r15-project',
  ready: { selector: '.composer-send' },
  projectFiles: {
    'fail.txt': 'actual content\n',
    'recover.txt': 'alpha\nbeta\n',
  },
})

const mock = createMockModel(responder)
applyMockChannel(harness.home, mock.url)

const workerPort = await freePort()
let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
let page: Page | null = null
let workerTaskId: string | undefined
let scheduleTaskId: string | undefined
let expectedChildSessionId: string | undefined

try {
  const launched = await harness.launch()
  app = launched.app
  page = launched.page
  await page.evaluate(async () => {
    await window.nioma.agent.setAutoMode('default', true)
    const channels = await window.nioma.channels.list()
    const first = channels[0]
    if (first) await window.nioma.session.setChannel('default', first.id, first.models[0])
  })

  // 1. 正常文件任务
  const normalTurn = await sendAndWait(page, 'default', 'R15_NORMAL 请写入 normal.txt')
  const normalFile = join(harness.project, 'normal.txt')
  check(
    'E2E-1-normal-completed',
    normalTurn.status === 'done' &&
      existsSync(normalFile) &&
      readFileSync(normalFile, 'utf8') === 'normal-ok\n' &&
      (normalTurn.outcome?.unresolvedFailures ?? 0) === 0,
    `status=${normalTurn.status} outcome=${JSON.stringify(normalTurn.outcome)}`,
  )

  // 2. 工具失败后模型错误宣称完成
  const failTurn = await sendAndWait(page, 'default', 'R15_FAIL_CLAIM 请修改 fail.txt')
  const lastAssistantText = await page
    .locator('.message.assistant')
    .last()
    .innerText()
  check(
    'E2E-2-false-claim-detected',
    failTurn.status === 'done' &&
      failTurn.text.includes('已经全部修改完成') &&
      (failTurn.outcome?.unresolvedFailures ?? 0) === 1 &&
      failTurn.outcome?.unresolvedTools.includes('edit') === true &&
      lastAssistantText.includes('未解决失败'),
    `status=${failTurn.status} unresolved=${failTurn.outcome?.unresolvedFailures} ui=${lastAssistantText.slice(0, 200)}`,
  )

  // 3. 工具失败后重新读取恢复
  const recoverTurn = await sendAndWait(page, 'default', 'R15_RECOVER 请修复 recover.txt')
  const recoverFile = join(harness.project, 'recover.txt')
  const recoverContent = readFileSync(recoverFile, 'utf8')
  check(
    'E2E-3-recovery',
    recoverTurn.status === 'done' &&
      recoverTurn.outcome?.toolFailureCount === 1 &&
      recoverTurn.outcome?.unresolvedFailures === 0 &&
      recoverContent === 'alpha\nbeta2\n' &&
      !(recoverTurn.changes ?? []).some((change) => !change.path),
    `status=${recoverTurn.status} outcome=${JSON.stringify(recoverTurn.outcome)} file=${JSON.stringify(recoverContent)}`,
  )

  // 4. 自动验收失败（真实命令退出码非零）
  const verifyTurn = await sendAndWait(
    page,
    'default',
    'R15_VERIFY_FAIL 请修改 verify.txt 并确认测试通过',
    ['false'],
  )
  const verifyUi = await page.locator('.message.assistant').last().innerText()
  check(
    'E2E-4-verification-failed',
    verifyTurn.status === 'failed' &&
      verifyTurn.outcome?.verification === 'failed' &&
      verifyTurn.outcome?.verificationConfigured === true &&
      verifyUi.includes('自动验收未通过'),
    `status=${verifyTurn.status} outcome=${JSON.stringify(verifyTurn.outcome)} ui=${verifyUi.slice(0, 200)}`,
  )

  // 5. 用户停止运行（确认模型请求已在途中后用户点击停止）
  const beforeStop = (await historyOf(page, 'default')).length
  const requestsBeforeStop = mock.requests.length
  await page.evaluate(() =>
    window.nioma.agent.send('R15_STOP 请做一个很慢的任务', 'default', [], [], null, undefined, undefined, undefined),
  )
  const waitRequestDeadline = Date.now() + 10_000
  while (mock.requests.length <= requestsBeforeStop && Date.now() < waitRequestDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const requestInFlight = mock.requests.length > requestsBeforeStop
  await page.evaluate(() => window.nioma.agent.stop('default'))
  releaseStop?.()
  const stopTurn = await waitForTurn(page, 'default', beforeStop, 15_000)
  check(
    'E2E-5-user-stop',
    requestInFlight && stopTurn.status === 'stopped',
    `requestInFlight=${requestInFlight} status=${stopTurn?.status}`,
  )

  // 6. 父子任务结果不一致
  const parentTurn = await sendAndWait(page, 'default', 'R15_PARENT_DELEGATE 请派发一个子任务')
  const sessionsAfterParent = await page.evaluate(() => window.nioma.session.list())
  const childSession = sessionsAfterParent.find(
    (session) => session.parentSessionId === 'default',
  )
  expectedChildSessionId = childSession?.id
  const childTurns = childSession ? await historyOf(page, childSession.id) : []
  const childTurn = childTurns[childTurns.length - 1]
  const parentOk =
    parentTurn.status === 'done' &&
    (parentTurn.outcome?.unresolvedFailures ?? 0) > 0 &&
    parentTurn.outcome?.unresolvedTools.includes('delegate_agent') === true
  const childFailed =
    childTurn !== undefined &&
    ((childTurn.outcome?.unresolvedFailures ?? 0) > 0 || childTurn.status === 'failed')
  check(
    'E2E-6-parent-child-consistency',
    parentOk && childFailed && parentTurn.text.includes('所有子任务都成功'),
    `parent=${JSON.stringify({ status: parentTurn.status, outcome: parentTurn.outcome })} child=${JSON.stringify({ id: childSession?.id, status: childTurn?.status, outcome: childTurn?.outcome })}`,
  )

  // 7. 定时任务未解决工具错误
  scheduleTaskId = await page.evaluate(async (projectId) => {
    const channels = await window.nioma.channels.list()
    const task = await window.nioma.schedule.create({
      title: 'R15 定时读取失败',
      prompt: 'R15_SCHEDULE_FAIL 读取 missing-schedule-file.txt',
      projectId,
      channelId: channels[0]?.id,
      mode: 'agent',
      kind: 'interval',
      intervalMinutes: 60,
      output: 'workspace',
      filename: 'r15-schedule-out.md',
    })
    const run = await window.nioma.schedule.runNow(task.id)
    if (run.status !== 'started') throw new Error(`schedule runNow: ${run.status}`)
    return task.id
  }, 'r15-project')
  const scheduleRun = await waitForFunctionJson(
    page,
    () => window.nioma.schedule.list(),
    (items) => {
      const item = items.find((entry) => entry.id === scheduleTaskId)
      const latest = item?.history[0]
      return Boolean(latest && latest.status !== 'running')
    },
    'schedule settle',
  ).then((items) => items.find((entry) => entry.id === scheduleTaskId)?.history[0])
  const scheduleExport = join(harness.project, 'r15-schedule-out.md')
  check(
    'E2E-7-schedule-unresolved-failure',
    scheduleRun?.status === 'failed' &&
      Boolean(scheduleRun?.note?.includes('未解决')) &&
      !existsSync(scheduleExport),
    `run=${JSON.stringify(scheduleRun)} exportExists=${existsSync(scheduleExport)}`,
  )

  // 8. Worker 运行中断（真实 cancel_task）
  await page.evaluate(
    async ({ port, projectId }) => {
      await window.nioma.worker.saveConfig({
        enabled: true,
        port,
        maxConcurrentTasks: 2,
        timeoutSeconds: 120,
        approvalPolicy: 'restricted_auto',
        allowedProjectIds: [projectId],
        allowFileWrite: true,
        allowCommands: true,
        allowExternalMcp: false,
      })
    },
    { port: workerPort, projectId: 'r15-project' },
  )
  const workerSetup = await page.evaluate(() =>
    window.nioma.worker.createClient('codex', 'R15 E2E'),
  )
  const workerAddress = `http://127.0.0.1:${workerPort}/mcp`
  const rpc = async (method: string, params?: unknown): Promise<any> => {
    const response = await fetch(workerAddress, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${workerSetup.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, ...(params ? { params } : {}) }),
    })
    if (response.status !== 200) throw new Error(`${method} HTTP ${response.status}`)
    return response.json()
  }
  const callTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const response = await rpc('tools/call', { name, arguments: args })
    if (response.error) throw new Error(`${name}: ${response.error.message}`)
    if (response.result?.isError) throw new Error(`${name}: ${response.result?.content?.[0]?.text}`)
    return response.result?.structuredContent
  }
  await rpc('initialize', { protocolVersion: '2025-06-18' })
  const createdTask = await callTool('create_task', {
    projectId: 'r15-project',
    title: 'R15 Worker 中断',
    description: 'R15_WORKER_CANCEL 执行一个会被取消的任务',
  })
  workerTaskId = createdTask.taskId as string
  // 等任务真正 running 并产生会话后再取消。
  const runningTask = await waitWorkerTask(
    page,
    workerTaskId,
    (task) => task.status === 'running' && Boolean(task.sessionId),
    'worker task running',
  )
  await callTool('cancel_task', { taskId: workerTaskId })
  releaseWorker?.()
  const cancelledTask = await waitWorkerTask(
    page,
    workerTaskId,
    (task) => task.status === 'cancelled',
    'worker task cancelled',
  )
  const workerSessionId = runningTask.sessionId!
  let workerTurnStatus = ''
  try {
    const stopTurn = await waitForTurn(page, workerSessionId, 0, 15_000)
    workerTurnStatus = stopTurn.status
  } catch {
    const turns = await historyOf(page, workerSessionId)
    workerTurnStatus = turns[turns.length - 1]?.status ?? ''
  }
  check(
    'E2E-8-worker-interrupted',
    cancelledTask.status === 'cancelled' && workerTurnStatus === 'stopped',
    `task=${cancelledTask.status} sessionTurn=${workerTurnStatus}`,
  )

  // 9. 历史会话重新打开（持久化 outcome 与界面一致）
  const reopenedHistory = await historyOf(page, 'default')
  const persistedFail = reopenedHistory.find((turn) => turn.input.includes('R15_FAIL_CLAIM'))
  const persistedVerify = reopenedHistory.find((turn) => turn.input.includes('R15_VERIFY_FAIL'))
  check(
    'E2E-9-history-persisted',
    persistedFail?.outcome?.unresolvedFailures === 1 &&
      persistedVerify?.outcome?.verification === 'failed',
    `fail=${JSON.stringify(persistedFail?.outcome)} verify=${JSON.stringify(persistedVerify?.outcome)}`,
  )

  // 10. 应用重启后检查任务结果
  await app.close()
  app = null
  const relaunched = await harness.launch()
  app = relaunched.app
  page = relaunched.page
  // 重启后主界面默认选中最近活跃的 Worker 会话；显式切回 default 会话检查持久化结果展示。
  const defaultInfo = await page.evaluate(() =>
    window.nioma.session.list().then((list) => list.find((session) => session.id === 'default') ?? null),
  )
  if (defaultInfo) {
    await page.locator('.session-name').filter({ hasText: defaultInfo.title }).first().click()
  }
  await page
    .waitForFunction(() => document.querySelectorAll('.message-outcome').length > 0, undefined, {
      timeout: 15_000,
    })
    .catch(() => undefined)
  const restartedTurns = await historyOf(page, 'default')
  const restartedFail = restartedTurns.find((turn) => turn.input.includes('R15_FAIL_CLAIM'))
  const restartedVerify = restartedTurns.find((turn) => turn.input.includes('R15_VERIFY_FAIL'))
  const restartedUi = await page.locator('.message').allInnerTexts()
  const restartedMessageCount = restartedUi.length
  const restartedUiHead = restartedUi.slice(0, 2).map((text) => text.slice(0, 80)).join(' | ')
  const scheduleAfterRestart = await page.evaluate(
    (id) => window.nioma.schedule.list().then((items) => items.find((item) => item.id === id)),
    scheduleTaskId,
  )
  const workerAfterRestart = await page.evaluate(
    (id) => window.nioma.worker.getTask(id),
    workerTaskId,
  )
  const childAfterRestart = expectedChildSessionId
    ? await historyOf(page, expectedChildSessionId)
    : []
  check(
    'E2E-10-restart-consistency',
    restartedFail?.outcome?.unresolvedFailures === 1 &&
      restartedVerify?.outcome?.verification === 'failed' &&
      restartedUi.some((text) => text.includes('未解决失败')) &&
      restartedUi.some((text) => text.includes('自动验收未通过')) &&
      scheduleAfterRestart?.history[0]?.status === 'failed' &&
      workerAfterRestart.status === 'cancelled' &&
      childAfterRestart.some((turn) => (turn.outcome?.unresolvedFailures ?? 0) > 0),
    `fail=${restartedFail?.outcome?.unresolvedFailures} verify=${restartedVerify?.outcome?.verification} schedule=${scheduleAfterRestart?.history[0]?.status} worker=${workerAfterRestart.status} childTurns=${childAfterRestart.length} uiBadges=${restartedUi.filter((text) => text.includes('未解决失败') || text.includes('自动验收')).length} messages=${restartedMessageCount} head=${restartedUiHead.replace(/\n/g, ' ')}`, 
  )
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  releaseStop?.()
  releaseWorker?.()
  await app?.close().catch(() => undefined)
  mock.stop()
  harness.cleanup()
}

const failed = checks.filter((item) => !item.passed)
const summary = {
  generatedAt: new Date().toISOString(),
  mode: 'electron-real-pi-sdk-mock-provider',
  realModelUsed: false,
  total: checks.length,
  passed: checks.length - failed.length,
  failed: failed.length,
  checks,
}
if (outPath) {
  mkdirSync(join(outPath, '..'), { recursive: true })
  writeFileSync(outPath, JSON.stringify(summary, null, 2))
}
console.log(JSON.stringify(summary, null, 2))
if (failed.length > 0) process.exitCode = 1
