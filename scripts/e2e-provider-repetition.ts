/**
 * 第二十一轮：Provider repetition / 运行中断与安全继续任务 专项 E2E（R1–R20）。
 *
 * 真实 Electron 主进程 + 真实 Agent utilityProcess + 真实 Pi SDK +
 * 确定性本地 Mock Provider（不发任何真实模型请求、不读取真实凭据）。
 *
 * 每个场景使用独立标记，Mock 依据最后一次用户消息与工具步数返回确定性响应。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { dirname, join } from 'node:path'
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

interface TurnLite {
  id: string
  input: string
  text: string
  status: string
  modelId?: string
  error?: {
    category: string
    code: string
    title: string
    message: string
    raw?: string
    rawCode?: string
    resumable: boolean
    incompleteToolCalls?: Array<{ name: string; reason: string }>
    unknownSideEffects?: string[]
  }
  recovery?: { fromTurnId: string; auto?: boolean }
  changes?: Array<{ path: string }>
  steps?: Array<{ name: string; status?: string; output?: string }>
  outcome?: {
    unresolvedFailures?: number
    verification?: string
    verificationConfigured?: boolean
    taskPlan?: { open?: number; total?: number; completed?: number }
  }
}

async function historyOf(page: Page, sessionId: string): Promise<TurnLite[]> {
  return (await page.evaluate(
    (id) => (window.nioma.session.history(id) as unknown as Promise<TurnLite[]>),
    sessionId,
  )) as TurnLite[]
}

async function waitForTurn(
  page: Page,
  sessionId: string,
  beforeCount: number,
  timeoutMs = 60_000,
): Promise<TurnLite> {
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
): Promise<TurnLite> {
  const before = (await historyOf(page, sessionId)).length
  await page.evaluate(
    ({ text, sid, verify }) =>
      window.nioma.agent.send(text, sid, [], [], null, undefined, undefined, verify),
    { text: input, sid: sessionId, verify: verification },
  )
  const turn = await waitForTurn(page, sessionId, before)
  await page.waitForTimeout(300)
  return turn
}

async function continueViaUi(page: Page, sessionId: string): Promise<TurnLite> {
  const before = (await historyOf(page, sessionId)).length
  await page.locator('.turn-error-continue').last().click()
  const turn = await waitForTurn(page, sessionId, before)
  await page.waitForTimeout(150)
  return turn
}

async function waitForFunctionJson<T>(
  page: Page,
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = (await page.evaluate(fn as never)) as T
    if (predicate(value)) return value
    await page.waitForTimeout(150)
  }
  throw new Error(`等待条件超时：${label}`)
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

function messagesOf(body: Record<string, unknown> | null): Array<Record<string, unknown>> {
  if (!body || !Array.isArray(body.messages)) return []
  return body.messages.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object'),
  )
}

function textOf(message: Record<string, unknown>): string {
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
  const messages = messagesOf(body)
  let lastUser = -1
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]!.role === 'user') {
      lastUser = index
      break
    }
  }
  const text = lastUser >= 0 ? textOf(messages[lastUser]!) : ''
  const toolCount = messages.slice(lastUser + 1).filter((message) => message.role === 'tool').length
  return { text, toolCount }
}

function repetitionText(text: string, finish = 'repetition'): MockStep {
  return {
    type: 'raw',
    deltas: [
      { delta: { role: 'assistant', content: text || '' }, finishReason: null },
      { delta: {}, finishReason: finish },
    ],
  }
}

function rawToolCall(
  name: string,
  argumentsText: string,
  options: { finish: string; id: string; prefixText?: string },
): MockStep {
  const deltas: Array<{ delta: Record<string, unknown>; finishReason?: string | null }> = []
  if (options.prefixText) {
    deltas.push({ delta: { role: 'assistant', content: options.prefixText }, finishReason: null })
  } else {
    deltas.push({ delta: { role: 'assistant', content: '' }, finishReason: null })
  }
  deltas.push({
    delta: {
      tool_calls: [
        {
          index: 0,
          id: options.id,
          type: 'function',
          function: { name, arguments: argumentsText },
        },
      ],
    },
    finishReason: null,
  })
  deltas.push({ delta: {}, finishReason: options.finish })
  return { type: 'raw', deltas }
}

/** 按「最后一次用户消息」识别场景（恢复轮次的最后用户消息是恢复上下文）。 */
let stopGate: { release: () => void; wait: Promise<void> } | null = null
let firstRequestGate: { release: () => void; wait: Promise<void> } | null = null

const responder: MockResponder = async ({ body }) => {
  const { text, toolCount } = lastUserInfo(body)
  const isRecovery = text.includes('【继续任务 · 恢复上下文】')

  // R10：首轮异常结束；继续后的请求挂起，等用户点击停止。
  if (text.includes('R10_STOP_RECOVERY') && !isRecovery) {
    return repetitionText('R10 首次中断')
  }
  if (text.includes('R10_STOP_RECOVERY') && isRecovery) {
    await new Promise<void>((resolve) => {
      stopGate = { wait: new Promise<void>(() => undefined), release: resolve }
    })
    return { type: 'text', text: '已停止后不应显示' }
  }
  // R14：首个请求挂起，等待排队消息追加后以 repetition 结束。
  if (text.includes('R14_QUEUE_REP') && !isRecovery) {
    await new Promise<void>((resolve) => {
      firstRequestGate = { wait: new Promise<void>(() => undefined), release: resolve }
    })
    return repetitionText('先输出一点内容')
  }
  if (text.includes('R1_DIRECT_REP')) return repetitionText('')
  if (text.includes('R2_PARTIAL_REP')) {
    if (isRecovery) return { type: 'text', text: 'R2 恢复完成' }
    return repetitionText('R2 已经生成的部分回答，必须保留在正文里。')
  }
  if (text.includes('R3_TOOLS_REP')) {
    if (isRecovery) return { type: 'text', text: 'R3 恢复完成' }
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'r3-a.txt', content: 'r3-a\n' } }],
      }
    }
    if (toolCount === 1) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'read', arguments: { path: 'r3-a.txt' } }],
      }
    }
    return repetitionText('R3 工具完成后的部分输出')
  }
  if (text.includes('R4_MODIFIED_REP')) {
    if (isRecovery) {
      return { type: 'text', text: 'R4 恢复完成' }
    }
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'r4.txt', content: 'r4-retained\n' } }],
      }
    }
    return repetitionText('R4 写入成功后重复生成')
  }
  if (text.includes('R5_WRITE_TRUNC')) {
    if (isRecovery) {
      return { type: 'text', text: 'R5 恢复完成：重新读取后重新写入' }
    }
    return rawToolCall('write', '{"path":"r5-empty.txt","content":"truncated-content', {
      finish: 'repetition',
      id: 'call_r5_write',
    })
  }
  if (text.includes('R6_EDIT_PARTIAL')) {
    return rawToolCall('edit', '{"path":"r6.txt","edits":[{"oldText":"original"', {
      finish: 'repetition',
      id: 'call_r6_edit',
    })
  }
  if (text.includes('R7_BASH_UNKNOWN')) {
    if (isRecovery) {
      return { type: 'text', text: 'R7 恢复完成：未重放 bash' }
    }
    return rawToolCall('bash', JSON.stringify({ command: 'touch r7-bash-ran.txt' }), {
      finish: 'repetition',
      id: 'call_r7_bash',
    })
  }
  if (text.includes('R9_CONTINUE_REP')) {
    if (isRecovery) {
      return repetitionText('R9 继续后再次重复生成')
    }
    return repetitionText('R9 第一次中断')
  }
  if (text.includes('R9_AUTO_REP')) {
    if (isRecovery) return repetitionText('R9 自动恢复后再次重复生成')
    return repetitionText('R9 自动恢复首次中断')
  }
  if (text.includes('R11_MODEL_SWITCH')) {
    if (isRecovery) return { type: 'text', text: 'R11 切换模型后继续完成' }
    return repetitionText('R11 首次中断')
  }
  if (text.includes('R12_RESTART_CONTINUE')) {
    if (isRecovery) return { type: 'text', text: 'R12 重启后继续完成' }
    return repetitionText('R12 重启前中断')
  }
  if (text.includes('R13_PLAN_REP')) {
    if (toolCount === 0 && !isRecovery) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'task_plan',
            arguments: {
              goal: 'R13 完成三步改造并验证',
              steps: ['R13 步骤一：读取现有实现', 'R13 步骤二：修改核心逻辑', 'R13 步骤三：补充测试并验收'],
            },
          },
        ],
      }
    }
    if (isRecovery) return { type: 'text', text: 'R13 按计划继续并完成' }
    return repetitionText('R13 计划建立后中断')
  }
  if (text.includes('R15_CHILD_REP')) return repetitionText('R15 子任务重复生成')
  if (text.includes('R16_SCHED_REP')) return repetitionText('R16 定时任务重复生成')
  if (text.includes('R17_WORKER_REP')) return repetitionText('R17 Worker 任务重复生成')
  if (text.includes('R18_LONG_TASK')) {
    // 101 个工具步骤（超过 100），每步读取不同位置，避免重复探查守卫误判。
    if (toolCount < 101) {
      const offset = toolCount + 1
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'read',
            arguments: { path: 'r18.txt', offset, limit: 1 },
          },
        ],
      }
    }
    return { type: 'text', text: 'R18 长任务完成（101 个工具步骤）' }
  }
  if (text.includes('R19_LEGACY')) {
    if (isRecovery) return { type: 'text', text: 'R19 旧历史继续完成' }
    return { type: 'text', text: 'R19 原始正常回复（稍后改为旧版 RUN_FAILED）' }
  }
  if (text.includes('R21_HISTORY_REP')) return repetitionText('R21 历史中断')
  if (text.includes('R21_NORMAL_AFTER')) {
    return { type: 'text', text: 'R21 后续正常对话完成' }
  }
  if (text.includes('R22_CONTINUE_STATUS')) {
    if (isRecovery) return { type: 'text', text: 'R22 继续完成（仅一次）' }
    return repetitionText('R22 首次中断')
  }
  if (text.includes('R20_NORMAL')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'r20.txt', content: 'r20-ok\n' } }],
      }
    }
    return { type: 'text', text: 'R20 正常任务完成' }
  }
  if (text.includes('R15_PARENT_DELEGATE')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [
          {
            name: 'delegate_agent',
            arguments: {
              task: 'R15_CHILD_REP 子任务：修改文件并汇报',
              role: 'implement',
              title: 'R15 子任务 repetition',
            },
          },
        ],
      }
    }
    return { type: 'text', text: '父任务已收到子任务结果' }
  }
  return { type: 'text', text: '未识别场景的默认回复' }
}

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined
const screenshotDir = outPath ? join(dirname(outPath), 'screenshots') : null

async function shot(page: Page, name: string): Promise<void> {
  if (!screenshotDir) return
  mkdirSync(screenshotDir, { recursive: true })
  await page.screenshot({ path: join(screenshotDir, name), fullPage: false })
}

const harness = prepareHarness({
  prefix: 'r21-rep',
  noCredentials: true,
  projectId: 'r21-project',
  ready: { selector: '.composer-send' },
  projectFiles: {
    'r6.txt': 'original-content\n',
    'r18.txt': Array.from({ length: 120 }, (_, i) => `line-${i + 1}`).join('\n') + '\n',
  },
})

const mock = createMockModel(responder)
applyMockChannel(harness.home, mock.url, 'mock-a')
// 准备第二个模型用于 R11 恢复前切换模型。
{
  const channelsFile = join(harness.home, 'channels.json')
  const channels = JSON.parse(readFileSync(channelsFile, 'utf8')) as Array<Record<string, unknown>>
  const first = channels[0]!
  const models = Array.isArray(first.models) ? (first.models as string[]) : []
  first.models = [...new Set([...models, 'mock-b'])]
  writeFileSync(channelsFile, JSON.stringify(channels))
}

let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
let page: Page | null = null
const workerPort = await freePort()
let scheduleTaskId = ''
let workerTaskId = ''
let r12BeforeTurns: TurnLite[] = []

async function selectSession(page: Page, sessionId: string): Promise<void> {
  const info = await page.evaluate(
    (id) =>
      window.nioma.session.list().then((list) => list.find((session) => session.id === id) ?? null),
    sessionId,
  )
  if (!info) throw new Error(`找不到会话 ${sessionId}`)
  await page.locator('.session-name').filter({ hasText: info.title }).first().click()
  await page.waitForTimeout(150)
}

try {
  const launched = await harness.launch()
  app = launched.app
  page = launched.page
  await page.evaluate(async () => {
    await window.nioma.agent.setAutoMode('default', true)
  })

  // R1：首轮直接 repetition
  const r1 = await sendAndWait(page, 'default', 'R1_DIRECT_REP 直接重复生成')
  const r1Ui = await page.locator('.message.assistant').last().innerText()
  check(
    'R1-direct-repetition',
    r1.status === 'failed' &&
      r1.error?.category === 'provider-repetition' &&
      r1.error?.resumable === true &&
      r1.text === '' &&
      (await page.locator('.turn-error').last().getAttribute('data-error-category')) ===
        'provider-repetition' &&
      r1Ui.includes('模型生成中断') &&
      !r1Ui.includes('RUN_FAILED'),
    `status=${r1.status} error=${JSON.stringify(r1.error)} text=${JSON.stringify(r1.text)} ui=${r1Ui.slice(0, 200)}`,
  )

  await shot(page, 'r1-direct-repetition.png')

  // R2：生成部分正文后 repetition → 正文与错误分离
  const r2 = await sendAndWait(page, 'default', 'R2_PARTIAL_REP 部分输出后重复')
  const r2Body = await page.locator('.message.assistant').last().locator('.message-text').innerText()
  check(
    'R2-partial-text-and-repetition',
    r2.status === 'failed' &&
      r2.text === 'R2 已经生成的部分回答，必须保留在正文里。' &&
      r2.error?.category === 'provider-repetition' &&
      !r2.text.includes('RUN_FAILED') &&
      r2Body.includes('R2 已经生成的部分回答') &&
      !r2Body.includes('RUN_FAILED'),
    `status=${r2.status} text=${JSON.stringify(r2.text)} body=${JSON.stringify(r2Body)}`,
  )

  // R3：多个工具成功后 repetition
  const r3 = await sendAndWait(page, 'default', 'R3_TOOLS_REP 先写再读然后重复')
  const r3OkSteps = (r3.steps ?? []).filter((step) => step.status === 'ok').length
  check(
    'R3-tools-success-then-repetition',
    r3.status === 'failed' &&
      r3OkSteps >= 2 &&
      (r3.changes ?? []).some((change) => change.path.includes('r3-a.txt')) &&
      r3.error?.category === 'provider-repetition' &&
      r3.error?.message.includes('修改已保留'),
    `status=${r3.status} okSteps=${r3OkSteps} changes=${JSON.stringify(r3.changes)} error=${JSON.stringify(r3.error)}`,
  )

  // R4：文件已修改后 repetition；继续任务提示保留改动并引用文件
  const r4 = await sendAndWait(page, 'default', 'R4_MODIFIED_REP 修改文件后重复')
  const r4File = readFileSync(join(harness.project, 'r4.txt'), 'utf8')
  const requestsBeforeR4Continue = mock.requests.length
  const r4Continue = await continueViaUi(page, 'default')
  const r4ContinueBodyText = mock.requests[requestsBeforeR4Continue]?.bodyText ?? ''
  check(
    'R4-modified-file-preserved-and-continue',
    r4.status === 'failed' &&
      r4File === 'r4-retained\n' &&
      r4.error?.message.includes('此前已完成的修改已保留') &&
      r4Continue.status === 'done' &&
      r4Continue.recovery?.fromTurnId === r4.id &&
      r4ContinueBodyText.includes('【继续任务 · 恢复上下文】') &&
      r4ContinueBodyText.includes('r4.txt') &&
      r4ContinueBodyText.includes('不要重复执行已经确认完成'),
    `r4Status=${r4.status} file=${JSON.stringify(r4File)} continue=${r4Continue.status} recovery=${JSON.stringify(r4Continue.recovery)}`,
  )

  // R5：write 参数截断 + repetition → 不执行、不生成空文件；R8 点击继续后成功
  const r5 = await sendAndWait(page, 'default', 'R5_WRITE_TRUNC 写入参数截断')
  const r5FileExists = existsSync(join(harness.project, 'r5-empty.txt'))
  const r5WriteOk = (r5.steps ?? []).some(
    (step) => step.name === 'write' && step.status === 'ok',
  )
  await page.locator('.turn-error-details-toggle').last().click().catch(() => undefined)
  await shot(page, 'r5-truncated-write-details.png')
  const r5ContinueReqIndex = mock.requests.length
  const r8 = await continueViaUi(page, 'default')
  const r5ContinueReq = mock.requests[r5ContinueReqIndex]
  const r5ContinueBody = r5ContinueReq?.bodyText ?? ''
  const r5ContinueMessages = messagesOf(r5ContinueReq?.body ?? null)
  const hasSyntheticToolResult = r5ContinueMessages.some(
    (message) =>
      message.role === 'tool' &&
      textOf(message).includes('结果未知') &&
      textOf(message).includes('不会自动重新执行'),
  )
  check(
    'R5-truncated-write-arguments-not-executed',
    r5.status === 'failed' &&
      !r5FileExists &&
      !r5WriteOk &&
      r5.error?.category === 'provider-repetition' &&
      (r5.error?.incompleteToolCalls ?? []).some(
        (call) => call.name === 'write' && call.reason === 'invalid-arguments',
      ) &&
      (await page.locator('.turn-error').last().innerText()).includes('write'),
    `status=${r5.status} exists=${r5FileExists} writeOk=${r5WriteOk} error=${JSON.stringify(r5.error)}`,
  )
  check(
    'R8-continue-after-truncated-write',
    r8.status === 'done' &&
      r8.recovery?.fromTurnId === r5.id &&
      r8.text.includes('R5 恢复完成') &&
      r5ContinueBody.includes('未执行/不完整的工具调用') &&
      r5ContinueBody.includes('write') &&
      !r5ContinueBody.includes('truncated-content') &&
      !r5ContinueBody.includes('{"path":"r5-empty.txt"') &&
      hasSyntheticToolResult &&
      r5ContinueMessages.filter((message) => message.role === 'assistant').length >= 1,
    `status=${r8.status} recovery=${JSON.stringify(r8.recovery)} synthetic=${hasSyntheticToolResult} bodyHasRaw=${r5ContinueBody.includes('truncated-content')}`,
  )

  // R6：edit 参数不完整 → 文件保持原样
  const r6 = await sendAndWait(page, 'default', 'R6_EDIT_PARTIAL 编辑参数不完整')
  const r6Content = readFileSync(join(harness.project, 'r6.txt'), 'utf8')
  check(
    'R6-incomplete-edit-arguments',
    r6.status === 'failed' &&
      r6Content === 'original-content\n' &&
      (r6.error?.incompleteToolCalls ?? []).some(
        (call) => call.name === 'edit' && call.reason === 'invalid-arguments',
      ) &&
      !(r6.steps ?? []).some((step) => step.name === 'edit' && step.status === 'ok'),
    `status=${r6.status} content=${JSON.stringify(r6Content)} error=${JSON.stringify(r6.error)}`,
  )

  // R7：bash 调用出现在中断消息里 → 不执行；继续后也不自动重放
  const r7 = await sendAndWait(page, 'default', 'R7_BASH_UNKNOWN 命令未执行')
  const r7Marker = existsSync(join(harness.project, 'r7-bash-ran.txt'))
  const r7Continue = await continueViaUi(page, 'default')
  const r7MarkerAfterContinue = existsSync(join(harness.project, 'r7-bash-ran.txt'))
  check(
    'R7-bash-not-executed-and-not-replayed',
    r7.status === 'failed' &&
      !r7Marker &&
      (r7.error?.incompleteToolCalls ?? []).some(
        (call) => call.name === 'bash' && call.reason === 'not-executed',
      ) &&
      r7Continue.status === 'done' &&
      !r7MarkerAfterContinue,
    `marker=${r7Marker} markerAfter=${r7MarkerAfterContinue} error=${JSON.stringify(r7.error)} continue=${r7Continue.status}`,
  )

  await shot(page, 'r8-continued-done.png')

  // R9：继续后再次 repetition → 不无限重试，仍可手动继续
  const r9 = await sendAndWait(page, 'default', 'R9_CONTINUE_REP 继续后仍重复')
  const r9RequestsBefore = mock.requests.length
  const r9Second = await continueViaUi(page, 'default')
  await page.waitForTimeout(400)
  const r9RequestsAfter = mock.requests.length
  const r9ContinueButton = await page.locator('.turn-error-continue').last().isVisible()
  check(
    'R9-continue-then-repetition-stops',
    r9.status === 'failed' &&
      r9Second.status === 'failed' &&
      r9Second.error?.category === 'provider-repetition' &&
      r9Second.recovery?.fromTurnId === r9.id &&
      r9RequestsAfter - r9RequestsBefore === 1 &&
      r9ContinueButton,
    `first=${r9.status} second=${r9Second.status} reqDelta=${r9RequestsAfter - r9RequestsBefore} button=${r9ContinueButton}`,
  )

  // R10：用户停止恢复
  const r10 = await sendAndWait(page, 'default', 'R10_STOP_RECOVERY 停止恢复')
  const r10Before = (await historyOf(page, 'default')).length
  // 确保点击的是 r10 这轮的错误面板（等待其 Continue 按钮渲染）。
  await page.waitForFunction(
    () => {
      const panels = Array.from(document.querySelectorAll('.turn-error'))
      const last = panels[panels.length - 1]
      return Boolean(last && last.querySelector('.turn-error-continue'))
    },
    undefined,
    { timeout: 10_000 },
  )
  await page.locator('.turn-error-continue').last().click()
  const waitStart = Date.now()
  while (!stopGate && Date.now() - waitStart < 15_000) await page.waitForTimeout(50)
  if (!stopGate) {
    const bodyText = await page.locator('body').innerText()
    const turnsNow = await historyOf(page, 'default')
    throw new Error(
      `R10 恢复请求没有到达 mock provider；requests=${mock.requests.length} turns=${turnsNow.length} last=${JSON.stringify(turnsNow[turnsNow.length - 1]?.status)} body=${bodyText.slice(-600)}`,
    )
  }
  await page.evaluate(() => window.nioma.agent.stop('default'))
  const r10Stopped = await waitForTurn(page, 'default', r10Before, 15_000)
  stopGate?.release()
  check(
    'R10-user-stops-recovery',
    r10.status === 'failed' &&
      r10Stopped.status === 'stopped' &&
      r10Stopped.recovery?.fromTurnId === r10.id &&
      r10Stopped.error === undefined,
    `first=${r10.status} stopped=${r10Stopped.status} error=${JSON.stringify(r10Stopped.error)}`,
  )
  await page.waitForTimeout(200)

  // R11：恢复前切换模型
  const r11 = await sendAndWait(page, 'default', 'R11_MODEL_SWITCH 切换模型后继续')
  const channelInfo = await page.evaluate(async () => {
    const channels = await window.nioma.channels.list()
    const first = channels[0]
    if (!first) throw new Error('no channel')
    await window.nioma.session.setChannel('default', first.id, 'mock-b')
    return { id: first.id, model: 'mock-b' }
  })
  const reqBeforeR11Continue = mock.requests.length
  const r11Continue = await continueViaUi(page, 'default')
  const r11Body = mock.requests[reqBeforeR11Continue]?.body ?? null
  check(
    'R11-switch-model-before-continue',
    r11.status === 'failed' &&
      r11Continue.status === 'done' &&
      r11Continue.modelId === 'mock-b' &&
      r11Body?.model === 'mock-b' &&
      r11Continue.recovery?.fromTurnId === r11.id &&
      channelInfo.model === 'mock-b',
    `status=${r11Continue.status} modelId=${r11Continue.modelId} requestModel=${String(r11Body?.model)}`,
  )

  // R13：未完成任务计划恢复
  const r13 = await sendAndWait(page, 'default', 'R13_PLAN_REP 建立计划后中断')
  const r13ContinueReqIndex = mock.requests.length
  const r13Continue = await continueViaUi(page, 'default')
  const r13ContinueBody = mock.requests[r13ContinueReqIndex]?.bodyText ?? ''
  check(
    'R13-incomplete-task-plan-recovery',
    r13.status === 'failed' &&
      (r13.outcome?.taskPlan?.open ?? 0) >= 1 &&
      r13Continue.status === 'done' &&
      r13ContinueBody.includes('任务计划未完成步骤') &&
      r13ContinueBody.includes('R13 步骤二：修改核心逻辑'),
    `status=${r13.status} plan=${JSON.stringify(r13.outcome?.taskPlan)} continue=${r13Continue.status}`,
  )

  // R14：存在排队消息时发生 repetition → 不自动派发
  const r14Before = (await historyOf(page, 'default')).length
  const r14ReqBefore = mock.requests.length
  await page.evaluate(() =>
    window.nioma.agent.send('R14_QUEUE_REP 排队场景', 'default', [], [], null, undefined, undefined, undefined),
  )
  const gateWait = Date.now()
  while (!firstRequestGate && Date.now() - gateWait < 10_000) await page.waitForTimeout(50)
  await page.evaluate(() =>
    window.nioma.agent.queueAppend({ sessionId: 'default', text: 'R14 排队消息不应自动发送' }),
  )
  await page.waitForTimeout(200)
  firstRequestGate?.release()
  const r14 = await waitForTurn(page, 'default', r14Before)
  await page.waitForTimeout(800)
  const r14ReqAfter = mock.requests.length
  const r14Queue = await page.evaluate(async () => {
    const list = await window.nioma.agent.queues()
    return list.find((entry) => entry.sessionId === 'default') ?? null
  })
  check(
    'R14-queued-message-not-auto-dispatched',
    r14.status === 'failed' &&
      r14.error?.category === 'provider-repetition' &&
      r14ReqAfter - r14ReqBefore === 1 &&
      r14Queue?.items.some((item) => item.text.includes('R14 排队消息')) === true &&
      (r14Queue?.paused === true || r14Queue?.dispatchState !== 'ready-for-next-turn'),
    `status=${r14.status} reqDelta=${r14ReqAfter - r14ReqBefore} queue=${JSON.stringify(r14Queue)}`,
  )
  await page.evaluate(() => window.nioma.agent.queueClear({ sessionId: 'default' }))

  // R15：子 Agent 返回 repetition
  const parent = await sendAndWait(page, 'default', 'R15_PARENT_DELEGATE 派发子任务')
  const sessions = await page.evaluate(() => window.nioma.session.list())
  const childSession = sessions.find(
    (session) => (session as { parentSessionId?: string }).parentSessionId === 'default',
  )
  const childTurns = childSession ? await historyOf(page, childSession.id) : []
  const childTurn = childTurns[childTurns.length - 1]
  check(
    'R15-child-agent-repetition',
    parent.status === 'done' &&
      childTurn?.status === 'failed' &&
      childTurn?.error?.category === 'provider-repetition' &&
      (parent.outcome?.unresolvedFailures ?? 0) >= 1,
    `parent=${JSON.stringify({ status: parent.status, outcome: parent.outcome })} child=${JSON.stringify({ id: childSession?.id, status: childTurn?.status, error: childTurn?.error })}`,
  )

  // R16：定时任务发生 repetition
  scheduleTaskId = await page.evaluate(async (projectId) => {
    const channels = await window.nioma.channels.list()
    const task = await window.nioma.schedule.create({
      title: 'R16 定时 repetition',
      prompt: 'R16_SCHED_REP 定时任务重复生成',
      projectId,
      channelId: channels[0]?.id,
      mode: 'agent',
      kind: 'interval',
      intervalMinutes: 60,
      output: 'workspace',
      filename: 'r16-schedule-out.md',
    })
    const run = await window.nioma.schedule.runNow(task.id)
    if (run.status !== 'started') throw new Error(`schedule runNow: ${run.status}`)
    return task.id
  }, 'r21-project')
  const scheduleItems = await waitForFunctionJson(
    page,
    () => window.nioma.schedule.list(),
    (items) => {
      const item = items.find((entry) => entry.id === scheduleTaskId)
      const latest = item?.history[0]
      return Boolean(latest && latest.status !== 'running')
    },
    'schedule repetition settle',
  )
  const scheduleLatest = scheduleItems.find((entry) => entry.id === scheduleTaskId)?.history[0]
  check(
    'R16-scheduled-task-repetition',
    scheduleLatest?.status === 'failed' &&
      Boolean(scheduleLatest?.note?.includes('模型检测到重复生成')) &&
      !existsSync(join(harness.project, 'r16-schedule-out.md')) &&
      scheduleItems.find((entry) => entry.id === scheduleTaskId)?.history.length === 1,
    `latest=${JSON.stringify(scheduleLatest)}`,
  )

  // R17：Worker 发生 repetition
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
    { port: workerPort, projectId: 'r21-project' },
  )
  const workerSetup = await page.evaluate(() =>
    window.nioma.worker.createClient('codex', 'R21 E2E'),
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
    projectId: 'r21-project',
    title: 'R17 Worker repetition',
    description: 'R17_WORKER_REP 执行会重复生成的任务',
  })
  workerTaskId = createdTask.taskId as string
  let workerTask: { status: string; sessionId?: string; error?: string } = { status: '' }
  {
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      workerTask = (await page.evaluate(
        (id) => window.nioma.worker.getTask(id),
        workerTaskId,
      )) as typeof workerTask
      if (workerTask.status === 'failed' || workerTask.status === 'completed') break
      await page.waitForTimeout(150)
    }
  }
  const workerSessionId = (workerTask as { sessionId?: string }).sessionId
  const workerTurns = workerSessionId ? await historyOf(page, workerSessionId) : []
  const workerTurn = workerTurns[workerTurns.length - 1]
  check(
    'R17-worker-repetition',
    workerTask.status === 'failed' &&
      workerTurn?.status === 'failed' &&
      workerTurn?.error?.category === 'provider-repetition',
    `task=${JSON.stringify({ status: workerTask.status, error: (workerTask as { error?: string }).error })} turn=${JSON.stringify(workerTurn?.error)}`,
  )

  // R18：超过 100 个工具步骤的长任务正常完成（不受中断逻辑影响）
  const r18 = await sendAndWait(page, 'default', 'R18_LONG_TASK 执行 101 个工具步骤', undefined)
  check(
    'R18-long-task-101-steps',
    r18.status === 'done' &&
      (r18.steps ?? []).length >= 101 &&
      r18.error === undefined &&
      r18.text.includes('R18 长任务完成'),
    `status=${r18.status} steps=${(r18.steps ?? []).length} text=${r18.text.slice(0, 60)}`,
  )

  // R20：正常任务完成不受影响
  const r20 = await sendAndWait(page, 'default', 'R20_NORMAL 正常写入文件')
  const r20LastPanelErrors = await page
    .locator('.message.assistant')
    .last()
    .locator('.turn-error')
    .count()
  check(
    'R20-normal-completion-unaffected',
    r20.status === 'done' &&
      r20.error === undefined &&
      r20.text.includes('R20 正常任务完成') &&
      readFileSync(join(harness.project, 'r20.txt'), 'utf8') === 'r20-ok\n' &&
      r20LastPanelErrors === 0,
    `status=${r20.status} error=${JSON.stringify(r20.error)} lastPanelErrors=${r20LastPanelErrors}`,
  )

  // R12：应用重启后继续原任务
  const r12 = await sendAndWait(page, 'default', 'R12_RESTART_CONTINUE 重启后继续')
  r12BeforeTurns = await historyOf(page, 'default')
  await app.close()
  app = null
  const relaunched = await harness.launch()
  app = relaunched.app
  page = relaunched.page
  await page.evaluate(() => window.nioma.agent.setAutoMode('default', true))
  await selectSession(page, 'default')
  await page.locator('.turn-error').last().waitFor({ timeout: 15_000 })
  const persistedTurns = await historyOf(page, 'default')
  const persistedR12 = persistedTurns.find((turn) => turn.id === r12.id)
  const persistedUi = await page.locator('.message.assistant').last().innerText()
  await shot(page, 'r12-after-restart-error.png')
  const r12Continue = await continueViaUi(page, 'default')
  check(
    'R12-restart-then-continue',
    persistedR12?.status === 'failed' &&
      persistedR12?.error?.category === 'provider-repetition' &&
      persistedUi.includes('模型生成中断') &&
      r12Continue.status === 'done' &&
      r12Continue.recovery?.fromTurnId === r12.id &&
      r12Continue.text.includes('R12 重启后继续完成') &&
      persistedTurns.length === r12BeforeTurns.length,
    `persisted=${JSON.stringify(persistedR12?.error?.category)} continue=${r12Continue.status} turns=${persistedTurns.length}/${r12BeforeTurns.length}`,
  )

  // R19：旧版历史 RUN_FAILED 文本兼容（改写隔离 home 日志，不动真实会话）
  const r19 = await sendAndWait(page, 'default', 'R19_LEGACY 旧版历史兼容')
  await app.close()
  app = null
  const eventsPath = join(harness.home, 'sessions', 'default', 'events.jsonl')
  const lines = readFileSync(eventsPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
  let patched = false
  const nextLines = lines.map((line) => {
    try {
      const event = JSON.parse(line) as Record<string, unknown>
      if (event.type === 'turn/end' && event.turnId === r19.id) {
        patched = true
        const legacy = {
          ...event,
          text: 'RUN_FAILED: 本轮运行失败（Provider finish_reason: repetition）',
          status: 'failed',
        }
        delete legacy.error
        return JSON.stringify(legacy)
      }
    } catch {
      // 保留原始行
    }
    return line
  })
  writeFileSync(eventsPath, nextLines.join('\n') + '\n')
  const relaunched2 = await harness.launch()
  app = relaunched2.app
  page = relaunched2.page
  await page.evaluate(() => window.nioma.agent.setAutoMode('default', true))
  await selectSession(page, 'default')
  await page.locator('.turn-error').last().waitFor({ timeout: 15_000 })
  const r19LegacyPanel = page.locator('.turn-error').last()
  const r19LegacyUi = await page.locator('.message.assistant').last().innerText()
  const r19LegacyCategory = await r19LegacyPanel.getAttribute('data-error-category')
  await shot(page, 'r19-legacy-error.png')
  const r19Continue = await continueViaUi(page, 'default')
  check(
    'R19-legacy-RUN_FAILED-history-compatibility',
    patched &&
      r19LegacyCategory === 'provider-repetition' &&
      r19LegacyUi.includes('模型生成中断') &&
      !(await page.locator('.message.assistant').filter({ hasText: 'RUN_FAILED' }).count()) &&
      r19Continue.status === 'done' &&
      r19Continue.text.includes('R19 旧历史继续完成'),
    `patched=${patched} category=${r19LegacyCategory} ui=${r19LegacyUi.slice(0, 160)}`,
  )

  // R21：历史中断后出现正常对话 → 旧错误不再显示继续按钮，仍保留详情/诊断复制。
  const r21First = await sendAndWait(page, 'default', 'R21_HISTORY_REP 历史中断')
  const r21Normal = await sendAndWait(page, 'default', 'R21_NORMAL_AFTER 后续正常对话')
  await page.waitForTimeout(400)
  const r21Panel = page.locator('.turn-error').last()
  const r21PanelVisible = await r21Panel.isVisible()
  const r21HasContinue = await r21Panel.locator('.turn-error-continue').count()
  const r21Note = await r21Panel.locator('[data-recovery-note="unavailable"]').innerText()
  const r21Details = await r21Panel.locator('.turn-error-details-toggle').isVisible()
  const r21Copy = await r21Panel.locator('.turn-error-copy').isVisible()
  await r21Panel.locator('.turn-error-details-toggle').click()
  const r21DetailsOpen = await r21Panel.locator('.turn-error-detail').isVisible()
  const r21GlobalContinueCount = await page.locator('.turn-error-continue').count()
  await shot(page, 'r21-historical-error-no-continue.png')
  check(
    'R21-historical-error-no-continue-after-normal-dialogue',
    r21First.status === 'failed' &&
      r21Normal.status === 'done' &&
      r21PanelVisible &&
      r21HasContinue === 0 &&
      r21Note.includes('只能继续最近一个中断的轮次') &&
      r21Details &&
      r21Copy &&
      r21DetailsOpen &&
      r21GlobalContinueCount === 0,
    `first=${r21First.status} normal=${r21Normal.status} continue=${r21HasContinue}/${r21GlobalContinueCount} note=${JSON.stringify(r21Note)} details=${r21Details}/${r21DetailsOpen} copy=${r21Copy}`,
  )

  // R22：双击继续任务只发送一次；继续成功后旧中断立即失活。
  const r22First = await sendAndWait(page, 'default', 'R22_CONTINUE_STATUS 首次中断')
  await page.waitForTimeout(300)
  const r22BeforeTurns = (await historyOf(page, 'default')).length
  const r22ReqBefore = mock.requests.length
  await page.locator('.turn-error-continue').last().dblclick()
  const r22Continue = await waitForTurn(page, 'default', r22BeforeTurns)
  await page.waitForTimeout(500)
  const r22ReqDelta = mock.requests.length - r22ReqBefore
  const r22OldPanel = page.locator('.turn-error').last()
  const r22OldHasContinue = await r22OldPanel.locator('.turn-error-continue').count()
  const r22OldNote = await r22OldPanel.locator('[data-recovery-note="unavailable"]').innerText()
  await shot(page, 'r22-continued-old-error-inactive.png')
  check(
    'R22-double-click-single-send-and-old-error-inactive',
    r22First.status === 'failed' &&
      r22Continue.status === 'done' &&
      r22Continue.text.includes('R22 继续完成') &&
      r22ReqDelta === 1 &&
      r22OldHasContinue === 0 &&
      r22OldNote.includes('只能继续最近一个中断的轮次'),
    `first=${r22First.status} continue=${r22Continue.status} reqDelta=${r22ReqDelta} oldContinue=${r22OldHasContinue} oldNote=${JSON.stringify(r22OldNote)}`,
  )
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  stopGate?.release()
  firstRequestGate?.release()
  await app?.close().catch(() => undefined)
  mock.stop()
  harness.cleanup()
}

// 第二阶段：隔离测试模式下的一次受控自动恢复（默认设置下不启用）
if (checks.every((item) => item.id !== 'E2E-exception')) {
  const autoHarness = prepareHarness({
    prefix: 'r21-auto',
    noCredentials: true,
    projectId: 'r21-auto-project',
    ready: { selector: '.composer-send' },
  })
  autoHarness.env.NIOMA_AUTO_RECOVERY_MODE = 'isolated-test'
  autoHarness.env.NIOMA_AUTO_RECOVERY_ALLOW = '1'
  let autoRequests = 0
  const autoMock = createMockModel(async ({ body }) => {
    autoRequests += 1
    const { text } = lastUserInfo(body)
    if (text.includes('【继续任务 · 恢复上下文】')) return repetitionText('自动恢复后再次重复')
    return repetitionText('自动恢复首次重复')
  })
  applyMockChannel(autoHarness.home, autoMock.url)
  let autoApp: Awaited<ReturnType<typeof autoHarness.launch>>['app'] | null = null
  try {
    const launched = await autoHarness.launch()
    autoApp = launched.app
    const autoPage = launched.page
    await autoPage.evaluate(() => window.nioma.agent.setAutoMode('default', true))
    const before = (await historyOf(autoPage, 'default')).length
    await autoPage.evaluate(() =>
      window.nioma.agent.send('R9_AUTO_REP 自动恢复一次', 'default', [], [], null, undefined, undefined, undefined),
    )
    // 等待初始轮次 + 一次自动恢复轮次（共 2 次模型请求）落盘
    const deadline = Date.now() + 45_000
    let turns = await historyOf(autoPage, 'default')
    while (Date.now() < deadline) {
      turns = await historyOf(autoPage, 'default')
      if (turns.length >= before + 2 && turns.every((t) => t.status !== 'running')) break
      await autoPage.waitForTimeout(150)
    }
    await autoPage.waitForTimeout(1200)
    const requestsAfterWait = autoRequests
    check(
      'R9-auto-recovery-once-then-stop',
      turns.length === before + 2 &&
        turns[before]?.status === 'failed' &&
        turns[before]?.error?.category === 'provider-repetition' &&
        turns[before + 1]?.recovery?.auto === true &&
        turns[before + 1]?.status === 'failed' &&
        turns[before + 1]?.error?.category === 'provider-repetition' &&
        requestsAfterWait === 2 &&
        (await autoPage.locator('.turn-error-continue').last().isVisible()),
      `turns=${turns.length - before} requests=${requestsAfterWait} auto=${JSON.stringify(turns[before + 1]?.recovery)}`,
    )
  } catch (error) {
    check('R9-auto-recovery-exception', false, error instanceof Error ? error.message : String(error))
  } finally {
    await autoApp?.close().catch(() => undefined)
    autoMock.stop()
    autoHarness.cleanup()
  }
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
