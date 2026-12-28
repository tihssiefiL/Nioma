/**
 * 第十九轮：上下文与长期记忆专项真实 Electron 集成验收。
 *
 * 隔离临时 home / 临时项目 A 与 B；真实 Electron + Agent utilityProcess +
 * 真实 Pi SDK + 本地确定性 Mock Provider；不调用真实模型、不读真实用户数据。
 *
 * 用法：bun run scripts/e2e-context-memory.ts [--out <file>]
 */
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { prepareHarness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { createMockModel } from './lib/agent-eval/mock-model'
import type { MockResponder, MockStep } from './lib/agent-eval/types'

interface E2ECheck { id: string; passed: boolean; detail: string }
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
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('\n')
  }
  return ''
}
function lastUserInfo(body: Record<string, unknown> | null): { text: string; toolCount: number } {
  const messages = body && Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  let lastUser = -1
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'user') { lastUser = i; break }
  }
  const text = lastUser >= 0 ? messageText(messages[lastUser]!) : ''
  const toolCount = messages.slice(lastUser + 1).filter((m) => m.role === 'tool').length
  return { text, toolCount }
}
function systemText(body: Record<string, unknown> | null): string {
  const messages = body && Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  return messages.filter((m) => m.role === 'system' || m.role === 'developer').map(messageText).join('\n')
}
function extractIds(body: Record<string, unknown> | null): string[] {
  try {
    const text = body ? JSON.stringify(body) : ''
    const anchor = text.lastIndexOf('已建立')
    const scope = anchor >= 0 ? text.slice(anchor) : text
    return [...scope.matchAll(/id：([0-9a-fA-F-]{8,})/g)].map((m) => m[1]!)
  } catch { return [] }
}
function isSummaryRequest(bodyText: string): boolean {
  return bodyText.includes('context summarization assistant') || bodyText.includes('<conversation>')
}

const outArgIndex = process.argv.indexOf('--out')
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined

const PROJECT_A_ID = 'r19-project-a'
const PROJECT_B_ID = 'r19-project-b'
const harness = prepareHarness({
  prefix: 'r19-ctx-mem',
  noCredentials: true,
  projectId: PROJECT_A_ID,
  projectFiles: { 'big.txt': 'LONG_OUTPUT_MARK\n' + '超长工具输出内容'.repeat(1800) },
  extraProjects: [{ id: PROJECT_B_ID, name: '项目 B', files: { 'b.txt': 'B\n' } }],
  ready: { selector: '.composer-send' },
})

const M = {
  projectA: 'E2E_PROJECT_A_MEMORY：项目 A 使用 Bun 与 Vitest',
  projectB: 'E2E_PROJECT_B_MEMORY：项目 B 使用 npm 与 Jest',
  sessionPrivate: 'E2E_SESSION_PRIVATE：会话私有临时要求',
  tempUpdateOld: 'E2E_TEMP_UPDATE_OLD 旧文案',
  tempUpdateNew: 'E2E_TEMP_UPDATE_NEW 新文案',
  tempDelete: 'E2E_TEMP_DELETE 待删除记忆',
}

/**
 * 当前用户输入（去掉运行时追加的 <task-continuity>/<memory> 等提醒块）。
 * 提醒块里包含历史目标文本（如 E2E_PLAN_CREATE），如果直接对整段文本做
 * includes 匹配，会错误命中上一个场景的分支（第二十轮 Electron 验收发现）。
 */
function currentInputText(text: string): string {
  return text
    .replace(/<task-continuity>[\s\S]*?<\/task-continuity>/g, ' ')
    .replace(/<unresolved-tool-failures>[\s\S]*?<\/unresolved-tool-failures>/g, ' ')
    .replace(/<memory>[\s\S]*?<\/memory>/g, ' ')
    .trim()
}

const responder: MockResponder = async ({ body, bodyText }): Promise<MockStep> => {
  if (isSummaryRequest(bodyText)) {
    return {
      type: 'text',
      text: '## 目标\n- 保留当前任务目标与未完成步骤（E2E_SUMMARY_MARK）\n## 约束\n- 保留项目约定与工具调用配对',
    }
  }
  const { text: rawText, toolCount } = lastUserInfo(body)
  const text = currentInputText(rawText)
  const ids = extractIds(body)
  if (text.includes('E2E_CHILD_TASK')) return { type: 'text', text: '子任务已完成' }
  if (text.includes('E2E_DELEGATE_PARENT')) {
    if (toolCount === 0) {
      return {
        type: 'tool_calls',
        calls: [{ name: 'delegate_agents', arguments: { tasks: [{ task: 'E2E_CHILD_TASK 子任务', title: '子任务', expectedOutput: '摘要' }] } }],
      }
    }
    return { type: 'text', text: '父任务完成' }
  }
  if (text.includes('E2E_PLAN_CREATE')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'task_plan', arguments: { steps: ['步骤一', '步骤二 E2E_REMAIN_STEP'] } }] }
    if (toolCount === 1) return { type: 'tool_calls', calls: [{ name: 'task_set_status', arguments: { id: ids[0], status: 'completed' } }] }
    return { type: 'text', text: '第一步完成，第二步待继续' }
  }
  if (text.includes('E2E_PROGRESS_VIEW')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'task_list', arguments: {} }] }
    return { type: 'text', text: '当前进度：第一步已完成，第二步待继续。' }
  }
  if (text.includes('E2E_CONTINUE_PLAN')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'task_list', arguments: { mode: 'resume' } }] }
    if (toolCount === 1) return { type: 'tool_calls', calls: [{ name: 'task_set_status', arguments: { id: ids[1], status: 'completed' } }] }
    return { type: 'text', text: '已继续并完成剩余步骤' }
  }
  if (text.includes('E2E_READ_BIG')) {
    if (toolCount === 0) return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'big.txt' } }] }
    return { type: 'text', text: '已读取超长文件' }
  }
  return { type: 'text', text: 'E2E 模拟回复完成' }
}

const mock = createMockModel(responder)
applyMockChannel(harness.home, mock.url)

interface TurnLite {
  id: string
  input: string
  text: string
  status: string
  outcome?: { taskPlan?: { total: number; completed: number; open: number; goal?: string } }
}
async function historyOf(page: Page, sessionId: string): Promise<TurnLite[]> {
  return (await page.evaluate((id) => window.nioma.session.history(id), sessionId)) as TurnLite[]
}
async function waitFor<T>(label: string, fn: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 45_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await fn()
    if (predicate(last)) return last
    await sleep(80)
  }
  throw new Error(`等待超时：${label} last=${JSON.stringify(last)?.slice(0, 300)} mockReqs=${mock.requests.length}`)
}
async function send(page: Page, sessionId: string, input: string): Promise<void> {
  await page.evaluate(
    ({ text, sid }) => window.nioma.agent.send(text, sid, [], [], null, undefined, undefined, undefined),
    { text: input, sid: sessionId },
  )
}
async function sendAndWait(page: Page, sessionId: string, input: string): Promise<TurnLite> {
  const before = (await historyOf(page, sessionId)).length
  await send(page, sessionId, input)
  const turn = await waitFor(
    `turn ${sessionId} +1`,
    async () => {
      const turns = await historyOf(page, sessionId)
      return { count: turns.length, last: turns[turns.length - 1] }
    },
    (v) => v.count > before && v.last !== undefined && v.last.status !== 'running',
  )
  await sleep(150)
  return turn.last!
}
function requestsFor(marker: string): Array<{ bodyText: string; body: Record<string, unknown> | null }> {
  return mock.requests.filter((r) => lastUserInfo(r.body).text.includes(marker))
}
function lastRequestFor(marker: string) {
  const reqs = requestsFor(marker)
  const last = reqs[reqs.length - 1]
  if (!last) throw new Error(`没有捕获到 ${marker} 的请求`)
  return last
}

let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
let page: Page | null = null
let projectBId = PROJECT_B_ID

try {
  let launched = await harness.launch()
  app = launched.app
  page = launched.page

  // 基础配置：默认模式 + mock 渠道
  const channelId = await page.evaluate(async () => {
    await window.nioma.agent.setAutoMode('default', true)
    const channels = await window.nioma.channels.list()
    const first = channels[0]
    if (first) await window.nioma.session.setChannel('default', first.id, first.models[0])
    return first?.id ?? ''
  })

  // 1. 新建项目记忆（项目 A 与会话私有）
  await page.evaluate(async (mem) => {
    await window.nioma.memory.add({ text: mem.projectA, source: 'user', scope: 'project', sessionId: 'default' })
    await window.nioma.memory.add({ text: mem.sessionPrivate, source: 'user', scope: 'session', sessionId: 'default' })
    await window.nioma.memory.add({ text: mem.tempUpdateOld, source: 'user', scope: 'project', sessionId: 'default' })
    await window.nioma.memory.add({ text: mem.tempDelete, source: 'user', scope: 'project', sessionId: 'default' })
  }, M)
  const listed = await page.evaluate(() => window.nioma.memory.list('default'))
  check('E2E-CM1-create-memory', listed.some((m) => m.text.includes('E2E_PROJECT_A_MEMORY')) && listed.some((m) => m.text.includes('E2E_SESSION_PRIVATE')), `count=${listed.length}`)

  // 2. 新建同项目会话 B，不同会话读取项目记忆但不能看到会话私有记忆
  const sessionB = (await page.evaluate(
    async ({ projectId, channel }) => {
      const created = await window.nioma.session.create({ mode: 'agent', projectId, channelId: channel })
      await window.nioma.session.setChannel(created.id, channel, undefined)
      return created
    },
    { projectId: PROJECT_A_ID, channel: channelId },
  )) as { id: string }
  // 5 次重复关键场景：同项目跨会话读取项目记忆、隔离会话私有记忆
  for (let i = 0; i < 5; i += 1) {
    await sendAndWait(page, sessionB.id, `E2E_REPEAT_${i} 读取项目记忆`)
  }
  const repeatOk = Array.from({ length: 5 }, (_, i) => {
    const req = lastRequestFor(`E2E_REPEAT_${i}`)
    const sys = systemText(req.body)
    return sys.includes('E2E_PROJECT_A_MEMORY') && !sys.includes('E2E_SESSION_PRIVATE')
  })
  check('E2E-CM2-cross-session-memory-repeat5', repeatOk.every(Boolean), JSON.stringify(repeatOk))

  // 3. 项目切换与隔离：创建项目 B 会话并写入 B 项目记忆
  const sessionBProject = (await page.evaluate(
    async ({ projectId, channel }) => {
      const created = await window.nioma.session.create({ mode: 'agent', projectId, channelId: channel })
      await window.nioma.session.setChannel(created.id, channel, undefined)
      await window.nioma.memory.add({ text: 'E2E_PROJECT_B_MEMORY：项目 B 使用 npm 与 Jest', source: 'user', scope: 'project', sessionId: created.id })
      return created
    },
    { projectId: projectBId, channel: channelId },
  )) as { id: string }
  await sendAndWait(page, sessionBProject.id, 'E2E_PROJECT_ISOLATION_B 项目 B 提问')
  {
    const req = lastRequestFor('E2E_PROJECT_ISOLATION_B')
    const sys = systemText(req.body)
    check(
      'E2E-CM3-project-isolation',
      sys.includes('E2E_PROJECT_B_MEMORY') && !sys.includes('E2E_PROJECT_A_MEMORY') && !sys.includes('E2E_SESSION_PRIVATE'),
      `hasB=${sys.includes('E2E_PROJECT_B_MEMORY')} hasA=${sys.includes('E2E_PROJECT_A_MEMORY')}`,
    )
  }

  // 4. 更新记忆：新文本生效、旧文本不再出现在系统上下文
  {
    const items = (await page.evaluate(() => window.nioma.memory.list('default'))) as Array<{ id: string; text: string }>
    const target = items.find((m) => m.text.includes('E2E_TEMP_UPDATE_OLD'))!
    await page.evaluate((id) => window.nioma.memory.update(id, { text: 'E2E_TEMP_UPDATE_NEW 新文案', confirmed: true }), target.id)
    await sendAndWait(page, 'default', 'E2E_AFTER_UPDATE 检查更新后的记忆')
    const req = lastRequestFor('E2E_AFTER_UPDATE')
    const sys = systemText(req.body)
    check(
      'E2E-CM4-update-memory',
      sys.includes('E2E_TEMP_UPDATE_NEW') && !sys.includes('E2E_TEMP_UPDATE_OLD'),
      `new=${sys.includes('E2E_TEMP_UPDATE_NEW')} old=${sys.includes('E2E_TEMP_UPDATE_OLD')}`,
    )
  }

  // 5. 删除记忆：删除后不再注入
  {
    const items = (await page.evaluate(() => window.nioma.memory.list('default'))) as Array<{ id: string; text: string }>
    const target = items.find((m) => m.text.includes('E2E_TEMP_DELETE'))!
    await page.evaluate((id) => window.nioma.memory.remove(id), target.id)
    await sendAndWait(page, 'default', 'E2E_AFTER_DELETE 检查删除后的记忆')
    const req = lastRequestFor('E2E_AFTER_DELETE')
    const sys = systemText(req.body)
    check('E2E-CM5-delete-memory', !sys.includes('E2E_TEMP_DELETE'), `present=${sys.includes('E2E_TEMP_DELETE')}`)
  }

  // 6. 禁用记忆：停止注入；重新启用恢复
  {
    const statusOff = await page.evaluate(() => window.nioma.memory.setEnabled(false))
    await sendAndWait(page, 'default', 'E2E_WHILE_DISABLED 检查禁用记忆')
    const req = lastRequestFor('E2E_WHILE_DISABLED')
    const sys = systemText(req.body)
    const statusOn = await page.evaluate(() => window.nioma.memory.setEnabled(true))
    await sendAndWait(page, 'default', 'E2E_AFTER_ENABLE 检查重新启用记忆')
    const sysAfter = systemText(lastRequestFor('E2E_AFTER_ENABLE').body)
    check(
      'E2E-CM6-disable-enable-memory',
      statusOff.enabled === false && statusOn.enabled === true && !sys.includes('<memory>') && !sys.includes('E2E_PROJECT_A_MEMORY') && sysAfter.includes('E2E_PROJECT_A_MEMORY'),
      `off=${statusOff.enabled} on=${statusOn.enabled} disabledHasMemory=${sys.includes('<memory>')} reenabled=${sysAfter.includes('E2E_PROJECT_A_MEMORY')}`,
    )
  }

  // 7. 任务计划查看不接管 vs 明确继续
  {
    await sendAndWait(page, 'default', 'E2E_PLAN_CREATE 建立两步计划')
    const planView = await sendAndWait(page, 'default', 'E2E_PROGRESS_VIEW 当前进度如何？')
    const tasksAfterView = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    const continueTurn = await sendAndWait(page, 'default', 'E2E_CONTINUE_PLAN 继续之前的任务')
    const tasksAfterContinue = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    // 第十九轮 P0 语义：mode=view（缺省）只读不接管，把旧计划绑定到本轮；
    // 因此查看轮次的 outcome 不包含 taskPlan（不污染本轮结算），验收改为检查
    // 查看前后的计划状态不变，以及显式 resume 轮次才完成剩余步骤。
    check(
      'E2E-CM7-plan-view-vs-continue',
      planView.status === 'done' &&
        !planView.outcome?.taskPlan &&
        tasksAfterView.length === 2 &&
        tasksAfterView.filter((t) => t.status === 'completed').length === 1 &&
        tasksAfterView.filter((t) => t.status !== 'completed').length === 1 &&
        continueTurn.outcome?.taskPlan?.completed === 2 &&
        tasksAfterContinue.every((t) => t.status === 'completed'),
      `viewStatus=${planView.status} viewBoundPlan=${Boolean(planView.outcome?.taskPlan)} completedAfterView=${tasksAfterView.filter((t) => t.status === 'completed').length} continueCompleted=${continueTurn.outcome?.taskPlan?.completed}`,
    )
  }

  // 8. 超长工具输出 + 连续多次压缩 + 未完成任务保留
  {
    await sendAndWait(page, 'default', 'E2E_COMPACT_GOAL 保留原始目标并读取超长文件')
    await sendAndWait(page, 'default', 'E2E_READ_BIG 读取 big.txt 超长输出')
    const accepted: boolean[] = []
    for (let i = 0; i < 3; i += 1) {
      await sendAndWait(page, 'default', `E2E_FILLER_${i} 压缩前补充一轮上下文 ${'补充说明'.repeat(60)}`)
      const res = (await page.evaluate(() => window.nioma.agent.compact('default'))) as { accepted: boolean }
      accepted.push(res.accepted)
      await sleep(350)
    }
    await sendAndWait(page, 'default', 'E2E_AFTER_COMPACT 压缩后继续任务')
    const req = lastRequestFor('E2E_AFTER_COMPACT')
    const bodyText = req.bodyText
    check(
      'E2E-CM8-long-tool-and-compactions',
      accepted.some(Boolean) && bodyText.includes('E2E_COMPACT_GOAL') && bodyText.includes('E2E_REMAIN_STEP'),
      `accepted=${JSON.stringify(accepted)} hasGoal=${bodyText.includes('E2E_COMPACT_GOAL')} hasStep=${bodyText.includes('E2E_REMAIN_STEP')}`,
    )
  }

  // 9. 子 Agent 上下文隔离
  {
    await sendAndWait(page, 'default', 'E2E_DELEGATE_PARENT 派发子任务')
    const childReq = mock.requests.find((r) => lastUserInfo(r.body).text.includes('E2E_CHILD_TASK'))
    const parentReq = lastRequestFor('E2E_DELEGATE_PARENT')
    const childSys = childReq ? systemText(childReq.body) : ''
    const parentSys = systemText(parentReq.body)
    check(
      'E2E-CM9-child-context-isolation',
      Boolean(childReq) &&
        childSys.includes('E2E_PROJECT_A_MEMORY') &&
        !childSys.includes('E2E_SESSION_PRIVATE') &&
        parentSys.includes('E2E_SESSION_PRIVATE') &&
        !childSys.includes('E2E_PROJECT_B_MEMORY'),
      `childProject=${childSys.includes('E2E_PROJECT_A_MEMORY')} childPrivate=${childSys.includes('E2E_SESSION_PRIVATE')} parentPrivate=${parentSys.includes('E2E_SESSION_PRIVATE')}`,
    )
  }

  // 10. 多项目并发运行隔离
  {
    const beforeA = (await historyOf(page, 'default')).length
    const beforeB = (await historyOf(page, sessionBProject.id)).length
    await Promise.all([
      send(page, 'default', 'E2E_CONCURRENT_A 项目 A 并发请求'),
      send(page, sessionBProject.id, 'E2E_CONCURRENT_B 项目 B 并发请求'),
    ])
    await waitFor('concurrent A', () => historyOf(page, 'default'), (t) => t.length > beforeA && t.at(-1)?.status !== 'running')
    await waitFor('concurrent B', () => historyOf(page, sessionBProject.id), (t) => t.length > beforeB && t.at(-1)?.status !== 'running')
    const sysA = systemText(lastRequestFor('E2E_CONCURRENT_A').body)
    const sysB = systemText(lastRequestFor('E2E_CONCURRENT_B').body)
    check(
      'E2E-CM10-multi-project-concurrency',
      sysA.includes('E2E_PROJECT_A_MEMORY') && !sysA.includes('E2E_PROJECT_B_MEMORY') && sysB.includes('E2E_PROJECT_B_MEMORY') && !sysB.includes('E2E_PROJECT_A_MEMORY'),
      `A=${sysA.includes('E2E_PROJECT_A_MEMORY')} B=${sysB.includes('E2E_PROJECT_B_MEMORY')}`,
    )
  }

  // 11. 应用重启恢复：历史、任务计划、记忆持久化，重启后可继续
  {
    const historyBefore = (await historyOf(page, 'default')).length
    const tasksBefore = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    const memoryBefore = await page.evaluate(() => window.nioma.memory.list('default'))
    await app.close()
    app = null
    launched = await harness.launch()
    app = launched.app
    page = launched.page
    const historyAfter = (await historyOf(page, 'default')).length
    const tasksAfter = await page.evaluate(() => window.nioma.session.tasks.list('default'))
    const memoryAfter = await page.evaluate(() => window.nioma.memory.list('default'))
    await page.evaluate(async () => {
      const channels = await window.nioma.channels.list()
      const first = channels[0]
      if (first) await window.nioma.session.setChannel('default', first.id, first.models[0])
      await window.nioma.agent.setAutoMode('default', true)
    })
    await sendAndWait(page, 'default', 'E2E_AFTER_RESTART 应用重启后继续任务')
    const sys = systemText(lastRequestFor('E2E_AFTER_RESTART').body)
    check(
      'E2E-CM11-app-restart-recovery',
      historyAfter >= historyBefore &&
        tasksAfter.length === tasksBefore.length &&
        memoryAfter.some((m) => m.text.includes('E2E_PROJECT_A_MEMORY')) &&
        sys.includes('E2E_PROJECT_A_MEMORY') &&
        sys.includes('E2E_PLAN_CREATE'),
      `history=${historyBefore}/${historyAfter} tasks=${tasksAfter.length} memory=${memoryAfter.length} hasGoal=${sys.includes('E2E_PLAN_CREATE')}`,
    )
  }

  // 12. 最终实际模型请求内容验证（工具调用配对与记忆/任务上下文同时存在）
  {
    const req = lastRequestFor('E2E_AFTER_RESTART')
    const messages = (req.body?.messages ?? []) as Array<Record<string, unknown>>
    const toolCallIds = new Set<string>()
    const toolResultIds = new Set<string>()
    for (const m of messages) {
      if (Array.isArray(m.tool_calls)) {
        for (const c of m.tool_calls) {
          const id = (c as { id?: unknown }).id
          if (typeof id === 'string') toolCallIds.add(id)
        }
      }
      if (m.role === 'tool' && typeof m.tool_call_id === 'string') toolResultIds.add(m.tool_call_id)
    }
    const paired = [...toolResultIds].every((id) => toolCallIds.has(id)) && [...toolCallIds].every((id) => toolResultIds.has(id))
    const sys = systemText(req.body)
    check(
      'E2E-CM12-final-request-content',
      paired && sys.includes('E2E_PROJECT_A_MEMORY') && sys.includes('E2E_REMAIN_STEP'),
      `paired=${paired} hasMemory=${sys.includes('E2E_PROJECT_A_MEMORY')} hasPlan=${sys.includes('E2E_REMAIN_STEP')}`,
    )
  }
} catch (error) {
  check('E2E-exception', false, error instanceof Error ? error.stack ?? error.message : String(error))
} finally {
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
void readFileSync
void join
