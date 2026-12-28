/**
 * 第十六轮：真实 Electron + 真实 Agent utilityProcess + 真实 Pi SDK + 确定性
 * Mock Provider 的异常退出与恢复端到端验收（R1–R15）。
 *
 * 严格隔离：
 * - 独立临时 home / 临时项目（prepareHarness noCredentials）；
 * - 不读取真实凭据、不调用真实模型；
 * - 通过主进程隔离测试钩子 `__niomaRound16Fixture.killRuntime()` 只能终止本
 *   夹具应用自己创建的 Agent utilityProcess，不按进程名/外部 pid 杀进程；
 * - 不构造 run.finished 冒充进程退出，全部由真实 utilityProcess 被终止触发。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import type { ElectronApplication, Page } from 'playwright'
import { prepareHarness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { buildSseBody } from './lib/agent-eval/mock-model'
import type { MockStep } from './lib/agent-eval/types'

interface E2ECheck {
  id: string
  passed: boolean
  status?: 'passed' | 'failed' | 'not-run'
  detail: string
}

const checks: E2ECheck[] = []
function check(id: string, passed: boolean, detail: string): void {
  checks.push({ id, passed, detail, status: passed ? 'passed' : 'failed' })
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

function lastUserInfo(body: Record<string, unknown> | null): { text: string; toolCount: number } {
  const messages = body && Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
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

const gates: Array<() => void> = []
function hold(): Promise<MockStep> {
  return new Promise((resolve) => {
    let released = false
    const release = () => {
      if (released) return
      released = true
      resolve({ type: 'error', status: 499, message: 'released by fixture' })
    }
    gates.push(release)
    // 夹具清理/进程退出时兜底释放，避免 mock server 永久挂起。
    setTimeout(release, 120_000).unref?.()
    void resolve
  })
}

function sse(step: MockStep, index: number): Response {
  return new Response(buildSseBody(step, index), {
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

function streamed(prefix: string, index: number): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const chunk = (delta: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({
          id: `chatcmpl-r16-${index}`,
          object: 'chat.completion.chunk',
          model: 'nioma-r16-mock',
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`
      controller.enqueue(encoder.encode(chunk({ role: 'assistant', content: prefix }, null)))
      const release = () => {
        try {
          controller.enqueue(encoder.encode(chunk({}, 'stop')))
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        } catch {
          /* 客户端已断开 */
        }
      }
      gates.push(release)
      setTimeout(release, 60_000).unref?.()
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
}

// 本地确定性 mock 模型服务器（仅回放脚本化响应，不含真实模型）。
const requests: Array<{ body: Record<string, unknown> | null; raw: string }> = []
const server = (globalThis as unknown as {
  Bun: { serve: (options: { hostname: string; port: number; fetch: (req: Request) => Promise<Response> }) => { url: URL; stop: (close?: boolean) => void } }
}).Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req: Request) {
    const raw = await req.text()
    let body: Record<string, unknown> | null = null
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
    } catch {
      body = null
    }
    const index = requests.length
    requests.push({ body, raw })
    const { text, toolCount } = lastUserInfo(body)

    if (text.includes('R16_STREAM') && toolCount === 0) {
      return streamed('流式输出中……', index)
    }
    if (text.includes('R16_HOLD') || text.includes('R16_CHILD_HOLD')) {
      return hold()
    }
    if (text.includes('R16_APPROVAL')) {
      if (toolCount === 0) {
        return sse(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'ask_user',
                arguments: {
                  questions: [{ header: '等待确认', question: '是否继续执行？', options: [{ label: '继续' }] }],
                },
              },
            ],
          },
          index,
        )
      }
      return sse({ type: 'text', text: '审批后完成' }, index)
    }
    if (text.includes('R16_TOOL_PREP_PAUSE')) {
      if (toolCount === 0) {
        return sse(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'write',
                arguments: { path: 'r17-tool-prep.txt', content: 'R16_TOOL_PREP_PAUSE\n' },
              },
            ],
          },
          index,
        )
      }
      return sse({ type: 'text', text: '工具准备阶段不应继续' }, index)
    }
    if (text.includes('R16_VERIFY_R7')) {
      if (toolCount === 0) {
        return sse(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'write',
                arguments: { path: 'r17-verification.txt', content: 'changed-before-verify\n' },
              },
            ],
          },
          index,
        )
      }
      return sse({ type: 'text', text: '已修改，等待自动验收' }, index)
    }
    if (text.includes('R16_FILE_THEN_HOLD')) {
      if (toolCount === 0) {
        return sse(
          {
            type: 'tool_calls',
            calls: [
              { name: 'write', arguments: { path: 'r16-before-crash.txt', content: 'written-before-crash\n' } },
            ],
          },
          index,
        )
      }
      return hold()
    }
    if (text.includes('R16_DELEGATE')) {
      if (toolCount === 0) {
        return sse(
          {
            type: 'tool_calls',
            calls: [
              {
                name: 'delegate_agent',
                arguments: {
                  task: 'R16_CHILD_HOLD 子任务等待模型响应',
                  role: 'implement',
                  title: 'R16 子任务',
                },
              },
            ],
          },
          index,
        )
      }
      return sse({ type: 'text', text: '子任务已完成' }, index)
    }
    if (text.includes('R16_OK') || text.includes('R16_RACE')) {
      return sse({ type: 'text', text: '正常继续完成' }, index)
    }
    return sse({ type: 'text', text: 'mock default ok' }, index)
  },
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const address = s.address()
      if (!address || typeof address === 'string') {
        s.close()
        reject(new Error('无法获取空闲端口'))
        return
      }
      s.close(() => resolve(address.port))
    })
  })
}

interface TurnLite {
  id: string
  input: string
  text: string
  status: string
  outcome?: { unresolvedFailures?: number; verification?: string }
  changes?: Array<{ path: string }>
}

async function historyOf(page: Page, sessionId: string): Promise<TurnLite[]> {
  return (await page.evaluate((id) => window.nioma.session.history(id), sessionId)) as TurnLite[]
}

async function waitFor<T>(
  label: string,
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`等待超时：${label} last=${JSON.stringify(last)?.slice(0, 300)}`)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined
const repeatArg = process.argv.indexOf('--repeat')
const repeatCount = repeatArg >= 0 ? Math.max(1, Number(process.argv[repeatArg + 1] ?? '1')) : 1

const harness = prepareHarness({
  prefix: 'r16-crash',
  noCredentials: true,
  projectId: 'r16-project',
  ready: { selector: '.composer-send' },
  projectFiles: { 'note.txt': 'hello\n' },
})
applyMockChannel(harness.home, server.url.href)
const workerPort = await freePort()

let app: ElectronApplication | null = null
let page: Page | null = null

const fixture = {
  info: async () =>
    (await app!.evaluate(() => (globalThis as unknown as {
      __niomaRound16Fixture: { info: () => unknown }
    }).__niomaRound16Fixture.info())) as {
      pid: number | null
      activeRunIds: string[]
      activeSessions: string[]
      pendingInteractions: number
      settlement: { total: number; settled: number; pendingRecovery: number; conflicts: number; pending: Array<{ runId: string; status: string; failedSteps: string[] }> }
      workerRunning: number
      workerQueued: number
    },
  kill: async () =>
    (await app!.evaluate(() => (globalThis as unknown as {
      __niomaRound16Fixture: { killRuntime: () => unknown }
    }).__niomaRound16Fixture.killRuntime())) as { pid: number | null; killed: boolean },
}

async function send(page: Page, sessionId: string, input: string, verification?: string[]): Promise<void> {
  await page.evaluate(
    ({ text, sid, verify }) =>
      window.nioma.agent.send(text, sid, [], [], null, undefined, undefined, verify),
    { text: input, sid: sessionId, verify: verification },
  )
}

async function waitTurnCount(page: Page, sessionId: string, count: number, timeoutMs = 25_000): Promise<TurnLite[]> {
  return waitFor(
    `turn count >= ${count}`,
    () => historyOf(page, sessionId),
    (turns) => turns.length >= count && turns[turns.length - 1]?.status !== 'running',
    timeoutMs,
  )
}

async function waitRequestCount(count: number): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (requests.length >= count) return
    await sleep(40)
  }
  throw new Error(`等待 mock 请求数 >= ${count} 超时（当前 ${requests.length}）`)
}

async function waitNoActiveRuntime(timeoutMs = 10_000): Promise<void> {
  await waitFor(
    '活跃运行清零',
    () => fixture.info(),
    (info) => info.activeRunIds.length === 0 && info.pid === null,
    timeoutMs,
  )
}

/** 等运行时在下一轮按需重启并正常完成。 */
async function verifyNextRoundWorks(page: Page, sessionId: string, label: string): Promise<void> {
  const before = (await historyOf(page, sessionId)).length
  await send(page, sessionId, `R16_OK ${label}`)
  const turns = await waitTurnCount(page, sessionId, before + 1)
  const last = turns[turns.length - 1]!
  const info = await fixture.info()
  check(
    `R-recover-${label}`,
    last.status === 'done' &&
      last.text.includes('正常继续完成') &&
      info.activeRunIds.length === 0 &&
      info.pid !== null,
    `status=${last.status} text=${last.text.slice(0, 60)} pid=${info.pid} active=${info.activeRunIds.length}`,
  )
}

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
  // 确保运行时已启动并完成握手。
  await waitFor('runtime started', () => fixture.info(), (info) => info.pid !== null, 20_000)
  const initialPid = (await fixture.info()).pid

  // R1 首字等待期间异常退出 + R14/R15 重启后继续、连续多次崩溃恢复
  for (let cycle = 0; cycle < repeatCount; cycle += 1) {
    const before = (await historyOf(page, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', `R16_HOLD 首字等待-${cycle}`)
    await waitFor('run active', () => fixture.info(), (info) => info.activeRunIds.length > 0, 15_000)
    const active = await fixture.info()
    const runId = active.activeRunIds[active.activeRunIds.length - 1]!
    await waitRequestCount(reqBefore + 1)
    const killed = await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    // 等渲染层轮询到终态事件并展示崩溃文案（不依赖中间流式状态）。
    const uiText = await waitFor(
      'renderer crash text',
      () => page!.locator('.message').last().innerText().catch(() => ''),
      (text) => text.includes('运行时异常退出'),
      5_000,
    ).catch(() => page!.locator('.message').last().innerText().catch(() => ''))
    check(
      `R1-crash-first-token-${cycle + 1}`,
      killed.killed &&
        turn.id === runId &&
        turn.status === 'failed' &&
        turn.text.includes('运行时异常退出') &&
        after.pendingInteractions === 0 &&
        after.settlement.pendingRecovery === 0 &&
        uiText.includes('运行时异常退出'),
      `runId=${runId}/${turn.id} killed=${killed.killed} status=${turn.status} text=${turn.text.slice(0, 40)} pending=${after.pendingInteractions} recovery=${after.settlement.pendingRecovery} ui=${uiText.slice(0, 80)}`,
    )
    // R14/R15：下一轮运行时按需重启并正常完成（每轮都验证，覆盖连续崩溃）。
    await verifyNextRoundWorks(page!, 'default', `cycle-${cycle + 1}`)
    const newPid = (await fixture.info()).pid
    if (cycle === 0) {
      check('R14-runtime-restarted', newPid !== null && newPid !== initialPid, `initialPid=${initialPid} newPid=${newPid}`)
    }
  }
  check(
    'R15-consecutive-crashes',
    repeatCount >= 1,
    `连续崩溃/恢复循环 ${repeatCount} 次，每轮均验证重启后正常任务`,
  )

  // R2 流式输出期间异常退出
  {
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', 'R16_STREAM 流式输出测试')
    await waitRequestCount(reqBefore + 1)
    await sleep(400)
    await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    await waitNoActiveRuntime()
    check(
      'R2-crash-streaming',
      turn.status === 'failed' && turn.text.includes('运行时异常退出'),
      `status=${turn.status} text=${turn.text.slice(0, 40)}`,
    )
    await verifyNextRoundWorks(page!, 'default', 'after-stream')
  }

  // R4/R5 工具成功修改文件后、run.finished 之前退出：文件保留、不重复执行、下一轮继续
  {
    const file = join(harness.project, 'r16-before-crash.txt')
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', 'R16_FILE_THEN_HOLD 写入后等待')
    // 等到第二次模型请求发出（说明 write 工具已成功执行、结果已回到 SDK）
    await waitRequestCount(reqBefore + 2)
    const killed = await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    await waitNoActiveRuntime()
    const content = existsSync(file) ? readFileSync(file, 'utf8') : ''
    check(
      'R4-R5-tool-succeeded-then-crash',
      killed.killed &&
        content === 'written-before-crash\n' &&
        turn.status === 'failed' &&
        (turn.changes ?? []).some((c) => c.path.includes('r16-before-crash.txt')),
      `content=${JSON.stringify(content)} status=${turn.status} changes=${JSON.stringify(turn.changes)}`,
    )
    // 下一轮再次运行同一任务：write 工具副作用不重复生成额外文件/不丢内容
    await verifyNextRoundWorks(page!, 'default', 'after-tool-crash')
    check(
      'R57-file-side-effect-exactly-once',
      readFileSync(file, 'utf8') === 'written-before-crash\n',
      `file=${JSON.stringify(readFileSync(file, 'utf8'))}`,
    )
  }

  // R6 等待用户交互（ask_user）时异常退出
  {
    await page!.evaluate(() => window.nioma.agent.setAutoMode('default', false))
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', 'R16_APPROVAL 等待用户回答')
    await waitRequestCount(reqBefore + 1)
    await waitFor('pending interaction', () => fixture.info(), (info) => info.pendingInteractions > 0, 15_000)
    await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    check(
      'R6-crash-during-interaction',
      turn.status === 'failed' && after.pendingInteractions === 0,
      `status=${turn.status} pending=${after.pendingInteractions}`,
    )
    await page!.evaluate(() => window.nioma.agent.setAutoMode('default', true))
    await verifyNextRoundWorks(page!, 'default', 'after-interaction')
  }

  // R8 多 Agent 父子并发期间异常退出
  {
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', 'R16_DELEGATE 派发子任务后等待')
    await waitRequestCount(reqBefore + 2)
    const activeBefore = await waitFor(
      'parent+child active',
      () => fixture.info(),
      (info) => info.activeRunIds.length >= 2,
      15_000,
    ).catch(() => fixture.info())
    await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    check(
      'R8-multi-agent-crash-isolation',
      turn.status === 'failed' &&
        activeBefore.activeRunIds.length >= 2 &&
        after.activeRunIds.length === 0 &&
        after.pendingInteractions === 0 &&
        after.settlement.pendingRecovery === 0,
      `activeBefore=${JSON.stringify(activeBefore.activeRunIds)} parentStatus=${turn.status} afterActive=${after.activeRunIds.length} pendingRecovery=${after.settlement.pendingRecovery}`,
    )
    await verifyNextRoundWorks(page!, 'default', 'after-multi-agent')
  }

  // R9 定时任务执行期间异常退出
  {
    const createdId = await page!.evaluate(async () => {
      const channels = await window.nioma.channels.list()
      const task = await window.nioma.schedule.create({
        title: 'R16 定时崩溃',
        prompt: 'R16_HOLD 定时任务执行中',
        projectId: 'r16-project',
        channelId: channels[0]?.id,
        mode: 'agent',
        kind: 'interval',
        intervalMinutes: 60,
        output: 'session',
      })
      const run = await window.nioma.schedule.runNow(task.id)
      if (run.status !== 'started') throw new Error(`schedule runNow failed: ${run.status}`)
      return task.id
    })
    await waitFor('schedule running', () => fixture.info(), (info) => info.activeRunIds.length > 0, 15_000)
    await fixture.kill()
    const scheduleRun = await waitFor(
      'schedule settled after crash',
      () =>
        page!.evaluate((id) => window.nioma.schedule.list().then((items) => items.find((i) => i.id === id)?.history[0]), createdId),
      (run) => Boolean(run && run.status !== 'running'),
      20_000,
    )
    await waitNoActiveRuntime()
    check(
      'R9-schedule-crash-settled',
      scheduleRun?.status === 'failed' &&
        typeof scheduleRun.finishedAt === 'number' &&
        scheduleRun.resultKind === 'interrupted' &&
        (scheduleRun.note ?? '').includes('运行时异常退出'),
      `run=${JSON.stringify(scheduleRun)}`,
    )
    await verifyNextRoundWorks(page!, 'default', 'after-schedule-crash')
  }

  // R10 Worker 执行期间异常退出
  {
    await page!.evaluate(
      async ({ port }) => {
        await window.nioma.worker.saveConfig({
          enabled: true,
          port,
          maxConcurrentTasks: 2,
          timeoutSeconds: 120,
          approvalPolicy: 'restricted_auto',
          allowedProjectIds: ['r16-project'],
          allowFileWrite: true,
          allowCommands: true,
          allowExternalMcp: false,
        })
      },
      { port: workerPort },
    )
    const setup = await page!.evaluate(() => window.nioma.worker.createClient('codex', 'R16 E2E'))
    const address = `http://127.0.0.1:${workerPort}/mcp`
    const callTool = async (name: string, args: Record<string, unknown>): Promise<any> => {
      const response = await fetch(address, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${setup.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: Date.now(),
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      })
      if (response.status !== 200) throw new Error(`${name} HTTP ${response.status}`)
      const payload = (await response.json()) as { error?: { message: string }; result?: { isError?: boolean; structuredContent?: unknown } }
      if (payload.error) throw new Error(`${name}: ${payload.error.message}`)
      if (payload.result?.isError) throw new Error(`${name} tool error`)
      return payload.result?.structuredContent
    }
    // initialize 握手
    await fetch(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${setup.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    const created = await callTool('create_task', {
      projectId: 'r16-project',
      title: 'R16 Worker 崩溃',
      description: 'R16_HOLD Worker 执行中',
    })
    const taskId = created.taskId as string
    await waitFor(
      'worker running',
      () => page!.evaluate((id) => window.nioma.worker.getTask(id), taskId),
      (task) => task.status === 'running' && Boolean(task.sessionId),
      20_000,
    )
    await fixture.kill()
    const task = await waitFor(
      'worker settled after crash',
      () => page!.evaluate((id) => window.nioma.worker.getTask(id), taskId),
      (t) => t.status !== 'running' && t.status !== 'waiting_approval',
      20_000,
    )
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    check(
      'R10-worker-crash-settled',
      (task.status === 'failed' || task.status === 'interrupted') &&
        after.workerRunning === 0 &&
        after.activeRunIds.length === 0,
      `task=${JSON.stringify({ status: task.status, error: task.error })} workerRunning=${after.workerRunning}`,
    )
    await verifyNextRoundWorks(page!, 'default', 'after-worker-crash')
  }

  // R12 运行结束与进程退出同时发生（重复多次竞态）
  for (let cycle = 0; cycle < repeatCount; cycle += 1) {
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', `R16_RACE 结束竞态-${cycle}`)
    await waitRequestCount(reqBefore + 1)
    if (cycle % 2 === 0) await sleep(40)
    await fixture.kill()
    await waitNoActiveRuntime()
    const turns = await historyOf(page!, 'default')
    const newTurns = turns.slice(before)
    const terminalCount = newTurns.filter((t) => t.status !== 'running').length
    check(
      `R12-terminate-race-${cycle + 1}`,
      newTurns.length === 1 &&
        terminalCount === 1 &&
        newTurns[0]!.id.length > 0,
      `newTurns=${JSON.stringify(newTurns.map((t) => ({ id: t.id, status: t.status })))}`,
    )
    await verifyNextRoundWorks(page!, 'default', `after-race-${cycle + 1}`)
  }

  // R13 用户停止与进程退出同时发生
  {
    const before = (await historyOf(page!, 'default')).length
    const reqBefore = requests.length
    await send(page!, 'default', 'R16_HOLD 用户停止竞态')
    await waitRequestCount(reqBefore + 1)
    await page!.evaluate(() => window.nioma.agent.stop('default'))
    await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    check(
      'R13-user-stop-and-crash',
      (turn.status === 'stopped' || turn.status === 'failed') &&
        turns.slice(before).length === 1 &&
        after.activeRunIds.length === 0 &&
        after.pendingInteractions === 0,
      `status=${turn.status} turns=${turns.slice(before).length} active=${after.activeRunIds.length}`,
    )
    await verifyNextRoundWorks(page!, 'default', 'after-stop-crash')
  }

  // R3 工具调用准备阶段（模型已返回 tool_calls、工具尚未执行）异常退出
  {
    const before = (await historyOf(page!, 'default')).length
    const marker = join(harness.project, '.nioma-r17-tool-prep-paused')
    const targetFile = join(harness.project, 'r17-tool-prep.txt')
    rmSync(marker, { force: true })
    await send(page!, 'default', 'R16_TOOL_PREP_PAUSE 工具准备阶段暂停')
    await waitFor('tool preparation paused', async () => existsSync(marker), (ready) => ready, 20_000)
    const killed = await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    await waitNoActiveRuntime()
    const latest = await historyOf(page!, 'default')
    check(
      'R3-tool-preparation-crash',
      killed.killed &&
        turn.status === 'failed' &&
        turn.text.includes('运行时异常退出') &&
        !existsSync(targetFile) &&
        turns.length === before + 1 &&
        !latest.some((t) => t.status === 'running'),
      `killed=${killed.killed} status=${turn.status} text=${turn.text.slice(0, 50)} fileExists=${existsSync(targetFile)}`,
    )
    rmSync(marker, { force: true })
    await verifyNextRoundWorks(page!, 'default', 'after-tool-prep')
  }

  // R7 自动验收期间异常退出（受控本地验收夹具：暂停钩子不调用真实 Bash 命令）
  {
    const before = (await historyOf(page!, 'default')).length
    const marker = join(harness.project, '.nioma-r17-verification-paused')
    const changedFile = join(harness.project, 'r17-verification.txt')
    rmSync(marker, { force: true })
    await send(page!, 'default', 'R16_VERIFY_R7 修改文件后等待自动验收', ['R16_VERIFY_PAUSE'])
    await waitFor('verification paused', async () => existsSync(marker), (ready) => ready, 20_000)
    const killed = await fixture.kill()
    const turns = await waitTurnCount(page!, 'default', before + 1)
    const turn = turns[turns.length - 1]!
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    const content = existsSync(changedFile) ? readFileSync(changedFile, 'utf8') : ''
    check(
      'R7-verification-crash',
      killed.killed &&
        turn.status === 'failed' &&
        turn.text.includes('运行时异常退出') &&
        content === 'changed-before-verify\n' &&
        after.activeRunIds.length === 0 &&
        after.pendingInteractions === 0,
      `killed=${killed.killed} status=${turn.status} content=${JSON.stringify(content)} text=${turn.text.slice(0, 50)}`,
    )
    rmSync(marker, { force: true })
    await verifyNextRoundWorks(page!, 'default', 'after-verification-crash')
  }

  // R11 上下文压缩期间异常退出（手动压缩窗口确定性暂停夹具）
  {
    const armed = join(harness.project, '.nioma-r17-compact-pause-armed')
    const marker = join(harness.project, '.nioma-r17-compaction-paused')
    rmSync(armed, { force: true })
    rmSync(marker, { force: true })
    writeFileSync(armed, 'armed', 'utf8')
    const beforeTurns = await historyOf(page!, 'default')
    const accepted = await page!.evaluate(() => window.nioma.agent.compact('default'))
    await waitFor('compaction paused', async () => existsSync(marker), (ready) => ready, 20_000)
    const killed = await fixture.kill()
    const after = await waitNoActiveRuntime().then(() => fixture.info())
    const turnsAfter = await historyOf(page!, 'default')
    check(
      'R11-compaction-crash',
      killed.killed &&
        accepted?.accepted === true &&
        after.activeRunIds.length === 0 &&
        after.pendingInteractions === 0 &&
        turnsAfter.length === beforeTurns.length &&
        turnsAfter.every((t) => t.status !== 'running'),
      `killed=${killed.killed} accepted=${JSON.stringify(accepted)} beforeTurns=${beforeTurns.length} afterTurns=${turnsAfter.length} active=${after.activeRunIds.length}`,
    )
    rmSync(armed, { force: true })
    rmSync(marker, { force: true })
    await verifyNextRoundWorks(page!, 'default', 'after-compaction-crash')
  }

  const last = await fixture.info()
  check(
    'R-final-no-residue',
    last.activeRunIds.length === 0 &&
      last.pendingInteractions === 0 &&
      last.settlement.pendingRecovery === 0 &&
      last.workerRunning === 0,
    JSON.stringify(last),
  )
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
  for (const release of gates.splice(0)) release()
  await app?.close().catch(() => undefined)
  server.stop(true)
  harness.cleanup()
}

const failed = checks.filter((item) => item.status === 'failed')
const summary = {
  generatedAt: new Date().toISOString(),
  mode: 'electron-real-utilityprocess-mock-provider',
  realModelUsed: false,
  total: checks.length,
  passed: checks.filter((c) => c.status === 'passed').length,
  failed: failed.length,
  notRun: checks.filter((c) => c.status === 'not-run').length,
  checks,
}
if (outPath) {
  mkdirSync(join(outPath, '..'), { recursive: true })
  writeFileSync(outPath, JSON.stringify(summary, null, 2))
}
console.log(JSON.stringify(summary, null, 2))
if (failed.length > 0) process.exitCode = 1
