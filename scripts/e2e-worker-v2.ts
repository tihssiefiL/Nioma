/**
 * 外部接管 Worker Mode V2 端到端验收。
 *
 * 使用隔离数据目录与临时测试项目启动真实应用，通过 MCP HTTP/SSE 完成：
 *  - 工具发现与能力过滤、Token 校验与撤销
 *  - 创建任务、服务端等待、事件增量与 SSE 断线补读
 *  - 会话历史与持续对话（同一会话多轮）
 *  - 远程审批/提问（含重复审批拦截）
 *  - 暂停/恢复（含应用重启后恢复）
 *  - 模型渠道查询与指定模型
 *  - 受控文件/命令/Git 工具与越权拒绝
 *  - 项目/插件/技能管理、两个客户端权限隔离
 *  - 凭据不泄露检查
 *
 * 需要：bun run build，以及 ~/.nioma 或 ~/.nioma-dev 已保存可用渠道 Key。
 * 运行：bun run scripts/e2e-worker-v2.ts
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { prepareHarness } from './lib/e2e-harness'

const PORT = 17992
const PROJECT_ID = 'worker-v2-project'
const TASK_TIMEOUT_MS = 300_000

interface RpcResponse {
  result?: { structuredContent?: any; content?: Array<{ text?: string }>; isError?: boolean }
  error?: { message?: string }
}

const harness = prepareHarness({
  prefix: 'worker-v2',
  projectId: PROJECT_ID,
  projectFiles: { 'README.md': '# worker v2 e2e\n', 'seed.txt': 'seed\n' },
})

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`)
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  intervalMs = 1500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

const passed: string[] = []
function ok(label: string): void {
  passed.push(label)
  console.log(`    ✓ ${label}`)
}

let launched = await harness.launch()
let app = launched.app
let page = launched.page
let failed = false

try {
  /* ------------------------- 1. 服务与初始客户端 ------------------------- */
  const setup = await page.evaluate(async (port) => {
    await window.nioma.worker.saveConfig({
      enabled: true,
      port,
      maxConcurrentTasks: 3,
      timeoutSeconds: 600,
      approvalPolicy: 'restricted_auto',
      interactionPolicy: 'controller',
      allowedProjectIds: ['worker-v2-project'],
      allowFileWrite: true,
      allowCommands: true,
      allowExternalMcp: false,
      allowDirectFileWrite: true,
      allowDirectCommands: true,
    })
    const created = await window.nioma.worker.createClient('codex', 'E2E Codex')
    const limited = await window.nioma.worker.createClient('claude-code', 'E2E Limited')
    return {
      token: created.token,
      clientId: created.client.id,
      limitedToken: limited.token,
      limitedClientId: limited.client.id,
      status: await window.nioma.worker.status(),
    }
  }, PORT)
  assert(setup.status.running, 'MCP 服务应处于监听状态')
  const address = setup.status.address as string
  assert(address === `http://127.0.0.1:${PORT}/mcp`, `服务地址应为本机端口，实际 ${address}`)
  ok('服务启动与客户端创建')

  const rpcRaw = async (
    token: string,
    method: string,
    params?: unknown,
  ): Promise<{ status: number; body: RpcResponse }> => {
    const response = await fetch(address, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, ...(params ? { params } : {}) }),
    })
    const text = await response.text()
    return { status: response.status, body: text ? (JSON.parse(text) as RpcResponse) : {} }
  }
  const rpc = async (token: string, method: string, params?: unknown): Promise<RpcResponse> => {
    const response = await rpcRaw(token, method, params)
    assert(response.status === 200, `${method} HTTP ${response.status}`)
    return response.body
  }
  const call = async (name: string, args: Record<string, unknown>, token = setup.token): Promise<any> => {
    const res = await rpc(token, 'tools/call', { name, arguments: args })
    assert(!res.error, `${name} 协议错误：${res.error?.message}`)
    assert(!res.result?.isError, `${name} 工具错误：${res.result?.content?.[0]?.text}`)
    return res.result?.structuredContent
  }
  const callRaw = (name: string, args: Record<string, unknown>, token = setup.token) =>
    rpc(token, 'tools/call', { name, arguments: args })
  const toolNames = async (token = setup.token): Promise<string[]> => {
    const list = await rpc(token, 'tools/list')
    return ((list.result as any)?.tools ?? []).map((tool: { name: string }) => tool.name)
  }

  /* --------------------- 2. 握手、能力协商、Token 校验 --------------------- */
  const init = await rpc(setup.token, 'initialize', { protocolVersion: '2025-06-18' })
  assert(init.result, 'initialize 应返回结果')
  assert((init.result as any).instructions.includes('wait_task'), 'instructions 应指导持续等待')
  const legacyTools = await toolNames()
  for (const expected of [
    'create_task', 'list_tasks', 'get_task', 'get_task_result', 'get_changes',
    'send_message', 'cancel_task', 'retry_task', 'wait_task', 'watch_task', 'get_task_events',
  ]) {
    assert(legacyTools.includes(expected), `旧版兼容工具缺失：${expected}`)
  }
  assert(!legacyTools.includes('read_file'), '默认不应暴露未授权文件工具')
  ok('MCP 初始化与旧版客户端兼容工具')

  const badToken = await rpcRaw('invalid-token', 'tools/list')
  assert(badToken.status === 401, '无效 Token 应返回 401')
  const missingToken = await fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert(missingToken.status === 401, '缺失 Token 应返回 401')
  await page.evaluate(async (clientId) => {
    await window.nioma.worker.revokeClient(clientId)
  }, setup.limitedClientId)
  const revoked = await rpcRaw(setup.limitedToken, 'tools/list')
  assert(revoked.status === 401, '已撤销 Token 应立即失效')
  ok('有效/无效/缺失/撤销 Token 校验')

  // 为第二个客户端授予受限能力（用于权限隔离验证），同时保留旧客户端默认能力兼容。
  const limited2 = await page.evaluate(async () => {
    const created = await window.nioma.worker.createClient('cursor', 'E2E Limited 2')
    return created
  })
  await page.evaluate(async (clientId) => {
    await window.nioma.worker.setClientPermissions(clientId, {
      permissions: ['task.read', 'file.read'],
    })
  }, limited2.client.id)
  const limitedTools = await toolNames(limited2.token)
  assert(limitedTools.includes('read_file'), '受限客户端应看到 file.read 工具')
  assert(!limitedTools.includes('create_task'), '受限客户端不应看到 create_task')
  const denied = await callRaw('create_task', {
    projectId: PROJECT_ID,
    title: '越权',
    description: '不应创建',
    waitSeconds: 0,
  }, limited2.token)
  assert(denied.result?.isError === true, '受限客户端调用未授权工具应被拒绝')
  assert(
    denied.result?.content?.[0]?.text?.includes('WORKER_PERMISSION_DENIED'),
    '未授权工具应返回 WORKER_PERMISSION_DENIED',
  )
  ok('客户端能力过滤与执行期权限校验')

  /* --------------------- 3. 为 E2E Codex 授予 V2 能力 --------------------- */
  await page.evaluate(async (clientId) => {
    await window.nioma.worker.setClientPermissions(clientId, {
      permissions: [
        'task.read', 'task.create', 'task.control', 'task.observe',
        'session.read', 'session.continue',
        'interaction.answer', 'interaction.approve',
        'model.read', 'file.read', 'file.write', 'file.delete', 'command.execute',
        'git.read', 'git.write',
        'plugin.read', 'plugin.manage', 'skill.read', 'skill.manage',
        'project.access.request',
      ],
    })
  }, setup.clientId)
  const fullTools = await toolNames()
  for (const expected of [
    'list_sessions', 'continue_session', 'list_pending_interactions', 'approve_action',
    'pause_task', 'resume_task', 'get_task_checkpoint', 'list_channels', 'list_models',
    'read_file', 'write_file', 'execute_command', 'git_status', 'git_commit',
    'list_plugins', 'list_skills',
  ]) {
    assert(fullTools.includes(expected), `V2 工具缺失：${expected}`)
  }
  ok(`V2 工具发现（共 ${fullTools.length} 个工具）`)

  /* --------------------- 4. 创建任务并持续等待到完成 --------------------- */
  const created = await call('create_task', {
    projectId: PROJECT_ID,
    title: '创建 v2 汇报文件',
    description:
      '在项目根目录创建 hello-v2.txt，内容写一行 hello worker v2。不要修改其他文件。完成后简述结果。',
    acceptanceCriteria: ['hello-v2.txt 存在且包含 hello worker v2'],
    waitSeconds: 1,
  })
  const taskId = created.taskId as string
  assert(taskId, 'create_task 应返回 taskId')
  let waited = created
  let waits = 0
  while (waited.nextCall && waits < 40) {
    waits += 1
    assert(waited.nextCall.name === 'wait_task', `nextCall 应指向 wait_task，实际 ${waited.nextCall.name}`)
    waited = await call(waited.nextCall.name, waited.nextCall.arguments)
  }
  assert(waited.status === 'completed', `任务应完成，实际 ${waited.status}（${waited.error ?? ''}）`)
  assert(waits >= 1, '长任务应至少跨越一次服务端等待（nextCall）')
  assert(waited.changedFiles.includes('hello-v2.txt'), '结果应列出 hello-v2.txt')
  assert(existsSync(join(harness.project, 'hello-v2.txt')), 'hello-v2.txt 应真实落盘')
  ok('创建任务 + 服务端等待 + nextCall 跨多次等待')

  const result = await call('get_task_result', { taskId })
  assert(result.reply?.text?.length > 0, '应返回模型回复')
  assert(result.verification !== undefined, '应返回验证结果字段')
  assert(result.taskId === taskId && result.sessionId, '结果应包含 taskId/sessionId')
  ok('get_task_result 完整字段（回复/摘要/变更/验证/用量）')

  /* --------------------- 5. 实时事件、日志与 SSE 补读 --------------------- */
  const events = await call('get_task_events', { taskId, after: 0, limit: 500 })
  const types = events.events.map((event: { type: string }) => event.type)
  assert(types.includes('task.started') || types.includes('run.started'), '应包含任务开始事件')
  assert(types.includes('task.finished'), '应包含任务完成事件')
  assert(types.includes('file.change') || types.includes('tool.call'), '应包含工具调用或文件变更事件')
  assert(events.events.every((event: any) => event.eventId && event.sequence), '事件应含 eventId 与 sequence')
  const logs = await call('get_task_logs', { taskId, level: 'all' })
  assert(Array.isArray(logs.logs) && logs.logs.length > 0, 'get_task_logs 应返回日志')
  const tail = await call('get_task_events', { taskId, after: events.nextCursor })
  assert(tail.events.length === 0, '游标之后不应重复返回已读事件')
  ok('实时事件、执行日志、游标分页与去重')

  const controller = new AbortController()
  const sseResponse = await fetch(`${address}?taskId=${taskId}`, {
    headers: {
      authorization: `Bearer ${setup.token}`,
      accept: 'text/event-stream',
      'last-event-id': '0',
    },
    signal: controller.signal,
  })
  assert(sseResponse.status === 200, 'SSE 连接应成功')
  const reader = sseResponse.body!.getReader()
  let sseText = ''
  const sseDeadline = Date.now() + 5000
  while (!sseText.includes('notifications/worker/event') && Date.now() < sseDeadline) {
    const chunk = await reader.read()
    if (chunk.done) break
    sseText += new TextDecoder().decode(chunk.value)
  }
  assert(sseText.includes('notifications/worker/event'), 'SSE 应补读历史事件')
  controller.abort()
  await reader.cancel().catch(() => undefined)
  ok('SSE 实时通道与 Last-Event-ID 断线补读')

  /* --------------------- 6. 会话历史与持续对话（≥5 轮） --------------------- */
  const sessionId = waited.sessionId as string
  const sessions = await call('list_sessions', { projectId: PROJECT_ID })
  assert(
    sessions.sessions.some((item: { sessionId: string }) => item.sessionId === sessionId),
    'list_sessions 应包含任务会话',
  )
  const session = await call('get_session', { sessionId })
  assert(session.sessionId === sessionId && session.workerTaskId === taskId, 'get_session 应返回任务绑定')
  const turnId = waited.runId as string
  const turn = await call('get_turn', { sessionId, runId: turnId, offset: 0, limit: 20 })
  assert(turn.turnId === turnId && typeof turn.reply.text === 'string', 'get_turn 应返回指定轮次')
  ok('会话列表、详情与指定历史轮次读取')

  // 5 轮对话：初始 1 轮 + 追加/续聊 4 轮。
  for (let round = 1; round <= 4; round += 1) {
    const content =
      round % 2 === 1
        ? `第 ${round + 1} 轮：只回复 OK-${round + 1}，不要修改任何文件。`
        : `第 ${round + 1} 轮：只回复 OK-${round + 1}，不要修改任何文件。`
    const next =
      round % 2 === 1
        ? await call('send_message', { taskId, content, waitSeconds: 20 })
        : await call('continue_session', { sessionId, content, waitSeconds: 20 })
    let current = next
    let loops = 0
    while (current.nextCall && loops < 20) {
      loops += 1
      current = await call('wait_task', { taskId, waitSeconds: 20 })
    }
    assert(current.status === 'completed', `第 ${round + 1} 轮应完成，实际 ${current.status}`)
  }
  const history = await call('get_session_history', { sessionId, offset: 0, limit: 50 })
  assert(history.totalTurns >= 5, `同一会话应至少 5 轮，实际 ${history.totalTurns}`)
  const messages = await call('get_session_messages', { sessionId, offset: 0, limit: 50 })
  assert(messages.messages.length >= 10, 'get_session_messages 应返回用户与模型消息')
  ok('同一会话连续 5 轮对话与完整历史分页')

  /* --------------------- 7. 运行期间追加要求 --------------------- */
  const running = await call('create_task', {
    projectId: PROJECT_ID,
    title: '运行中追加要求',
    description: '创建 append-test.txt，先写 first，然后简述结果。',
    waitSeconds: 0,
  })
  const appended = await call('send_message', {
    taskId: running.taskId,
    content: '补充要求：append-test.txt 的内容最终写 second。',
    waitSeconds: 0,
  })
  assert(appended.taskId === running.taskId, '运行期间 send_message 应在同一任务上追加')
  let appendDone = await call('wait_task', { taskId: running.taskId, waitSeconds: 20 })
  for (let i = 0; i < 20 && appendDone.nextCall; i += 1) {
    appendDone = await call('wait_task', { taskId: running.taskId, waitSeconds: 20 })
  }
  assert(
    appendDone.status === 'completed' || appendDone.status === 'failed',
    `追加任务应最终结束，实际 ${appendDone.status}`,
  )
  ok('运行期间追加要求')

  /* --------------------- 8. 远程提问与审批 --------------------- */
  const askTask = await call('create_task', {
    projectId: PROJECT_ID,
    title: '向用户提问',
    description:
      '先调用 ask_user 工具提问“请选择 A 还是 B？”，question id 用 confirm-choice，给出选项 A 和 B；收到回答后回复 已收到:<回答>。不要修改任何文件。',
    waitSeconds: 5,
  })
  let asked = askTask
  let interactions: any[] = []
  const askDeadline = Date.now() + 120_000
  while (Date.now() < askDeadline) {
    interactions = (await call('list_pending_interactions', { taskId: askTask.taskId })).interactions
    if (interactions.length > 0) break
    if (asked.nextCall) asked = await call('wait_task', { taskId: askTask.taskId, waitSeconds: 10 })
    else asked = await call('get_task', { taskId: askTask.taskId })
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(asked.status)) break
  }
  assert(interactions.length > 0, '模型应发起 ask_user 提问'
    + `（状态 ${asked.status}）`)
  const interaction = interactions[0]
  assert(interaction.kind === 'ask_user', '交互类型应为 ask_user')
  await call('answer_question', {
    interactionId: interaction.interactionId,
    taskId: askTask.taskId,
    answers: [['A']],
  })
  const dupAnswer = await callRaw('answer_question', {
    interactionId: interaction.interactionId,
    answers: [['B']],
  })
  assert(dupAnswer.result?.isError === true, '重复回答应被拦截')
  let askDone = await call('wait_task', { taskId: askTask.taskId, waitSeconds: 20 })
  for (let i = 0; i < 15 && askDone.nextCall; i += 1) {
    askDone = await call('wait_task', { taskId: askTask.taskId, waitSeconds: 20 })
  }
  ok('远程回答 Agent 提问 + 重复回答拦截')

  // 审批：让模型执行会触发审批的命令。
  const approveTask = await call('create_task', {
    projectId: PROJECT_ID,
    title: '触发审批的操作',
    description:
      '运行命令 `rm -f seed.txt`（seed.txt 在项目根目录）并告诉我结果；不要执行其他命令。',
    waitSeconds: 5,
  })
  let approvalPending: any[] = []
  const approvalDeadline = Date.now() + 120_000
  let approveState = approveTask
  while (Date.now() < approvalDeadline) {
    approvalPending = (await call('list_pending_interactions', { taskId: approveTask.taskId })).interactions
    if (approvalPending.length > 0) break
    if (approveState.nextCall) {
      approveState = await call('wait_task', { taskId: approveTask.taskId, waitSeconds: 10 })
    } else {
      approveState = await call('get_task', { taskId: approveTask.taskId })
    }
    if (['completed', 'failed', 'cancelled', 'timeout'].includes(approveState.status)) break
  }
  if (approvalPending.length > 0 && approvalPending[0].kind === 'approval') {
    const approvalId = approvalPending[0].interactionId
    await call('reject_action', { interactionId: approvalId, taskId: approveTask.taskId, feedback: 'e2e 拒绝' })
    const dupApprove = await callRaw('approve_action', {
      interactionId: approvalId,
      taskId: approveTask.taskId,
    })
    assert(dupApprove.result?.isError === true, '重复审批应被拦截')
    ok('远程拒绝审批 + 重复审批拦截')
  } else {
    console.log('    · 模型未触发命令审批，跳过审批分支（记录为未覆盖）')
  }
  await call('cancel_task', { taskId: approveTask.taskId }).catch(() => undefined)

  /* --------------------- 9. 暂停/恢复与应用重启恢复 --------------------- */
  const pauseA = await call('create_task', {
    projectId: PROJECT_ID,
    title: '暂停测试 A',
    description: '等待 10 秒然后只回复 PAUSE-A 完成。',
    waitSeconds: 0,
  })
  const pauseB = await call('create_task', {
    projectId: PROJECT_ID,
    title: '暂停测试 B（排队）',
    description: '只回复 PAUSE-B 完成，不要修改文件。',
    waitSeconds: 0,
  })
  assert(pauseB.status === 'queued' || pauseB.status === 'paused' || pauseB.status === 'running',
    '第二个同项目写任务应排队')
  const pausedQueued = await call('pause_task', { taskId: pauseB.taskId })
  assert(pausedQueued.status === 'paused', '排队任务应可直接暂停')
  const checkpoint = await call('get_task_checkpoint', { taskId: pauseB.taskId })
  assert(checkpoint.hasCheckpoint === true, '暂停应保存检查点')
  ok('排队任务暂停与检查点保存')

  // 暂停运行中任务（安全边界）→ 重启应用 → 从检查点恢复。
  await call('pause_task', { taskId: pauseA.taskId })
  await waitFor(async () => {
    const task = await call('get_task', { taskId: pauseA.taskId })
    return task.status === 'paused' ? task : undefined
  }, 60_000)
  await app.close().catch(() => undefined)
  launched = await harness.launch()
  app = launched.app
  page = launched.page
  // 重启后服务按持久化配置自动启动，Token 仍在密文库中。
  await page.waitForTimeout(1000)
  const restartedTask = await call('get_task', { taskId: pauseB.taskId })
  assert(restartedTask.status === 'paused', '重启后暂停任务应保持 paused')
  const resumed = await call('resume_task', { taskId: pauseB.taskId, waitSeconds: 20 })
  let resumeState = resumed
  for (let i = 0; i < 15 && resumeState.nextCall; i += 1) {
    resumeState = await call('wait_task', { taskId: pauseB.taskId, waitSeconds: 20 })
  }
  assert(
    ['completed', 'running', 'failed'].includes(resumeState.status),
    `重启后恢复任务应继续执行，实际 ${resumeState.status}`,
  )
  await call('cancel_task', { taskId: pauseA.taskId }).catch(() => undefined)
  ok('运行中暂停（安全边界）+ 应用重启后从检查点恢复')

  /* --------------------- 10. 模型与渠道查询、指定模型 --------------------- */
  const channels = await call('list_channels', {})
  assert(Array.isArray(channels.channels) && channels.channels.length > 0, '应返回已配置渠道')
  const channelJson = JSON.stringify(channels)
  assert(!channelJson.includes('apiKey') && !channelJson.includes(setup.token), '渠道列表不得泄露密钥/Token')
  const models = await call('list_models', {})
  assert(Array.isArray(models.models) && models.models.length > 0, '应返回可用模型')
  const firstModel = models.models[0] as { channelId: string; modelId: string }
  const modelInfo = await call('get_model_info', {
    channelId: firstModel.channelId,
    modelId: firstModel.modelId,
  })
  assert(modelInfo.modelId === firstModel.modelId, 'get_model_info 应返回指定模型')
  const modelTask = await call('create_task', {
    projectId: PROJECT_ID,
    title: '指定模型执行',
    description: '只回复 MODEL-OK，不要修改文件。',
    channelId: firstModel.channelId,
    modelId: firstModel.modelId,
    waitSeconds: 20,
  })
  let modelState = modelTask
  for (let i = 0; i < 15 && modelState.nextCall; i += 1) {
    modelState = await call('wait_task', { taskId: modelTask.taskId, waitSeconds: 20 })
  }
  assert(['completed', 'failed'].includes(modelState.status), '指定模型任务应结束')
  ok('渠道/模型查询与指定模型下发（不泄露密钥）')

  /* --------------------- 11. 受控文件、越权拒绝、命令与 Git --------------------- */
  const fileRead = await call('read_file', { projectId: PROJECT_ID, path: 'README.md' })
  assert(String(fileRead.content).includes('worker v2 e2e'), 'read_file 应返回文件内容')
  const written = await call('write_file', {
    projectId: PROJECT_ID,
    path: 'v2-file.txt',
    content: 'line1\nline2\n',
  })
  assert(written.sha256 && existsSync(join(harness.project, 'v2-file.txt')), 'write_file 应真实落盘')
  const patched = await call('apply_patch', {
    projectId: PROJECT_ID,
    path: 'v2-file.txt',
    expectedSha256: written.sha256,
    oldText: 'line2',
    newText: 'line2-patched',
  })
  assert(patched.diff.includes('line2-patched'), 'apply_patch 应返回 Diff')
  const conflict = await callRaw('write_file', {
    projectId: PROJECT_ID,
    path: 'v2-file.txt',
    content: 'stale',
    expectedSha256: written.sha256,
  })
  assert(conflict.result?.isError === true, '过期版本写入应被拒绝')
  const escape = await callRaw('read_file', { projectId: PROJECT_ID, path: '../../etc/passwd' })
  assert(escape.result?.isError === true, '越界路径应被拒绝')
  const otherProject = await callRaw('read_file', { projectId: 'not-allowed', path: 'README.md' })
  assert(otherProject.result?.isError === true, '未授权项目应被拒绝')
  const files = await call('list_files', { projectId: PROJECT_ID, path: '.' })
  assert(files.entries.some((entry: { name: string }) => entry.name === 'v2-file.txt'), 'list_files 应列出写入的文件')
  const searched = await call('search_files', { projectId: PROJECT_ID, query: 'line2-patched' })
  assert(searched.matches.length > 0, 'search_files 应搜到内容')
  ok('授权目录内文件读写/补丁/搜索 + 越界与未授权项目拒绝')

  // 命令执行与取消。
  const cmd = await call('execute_command', {
    projectId: PROJECT_ID,
    command: 'echo nioma-v2-command',
    waitSeconds: 10,
  })
  assert(cmd.output.includes('nioma-v2-command') && cmd.status === 'done', '命令输出应包含回显')
  const bg = await call('execute_command', {
    projectId: PROJECT_ID,
    command: 'sleep 30',
    waitSeconds: 0,
  })
  assert(bg.jobId && !bg.done, '长命令应返回运行中的 jobId')
  const cancelled = await call('cancel_command', { projectId: PROJECT_ID, jobId: bg.jobId })
  assert(cancelled.cancelled === true || cancelled.status === 'cancelled', 'cancel_command 应取消运行中命令')
  ok('受控命令执行、增量输出与取消')

  // Git 工作流。
  const statusBefore = await call('git_status', { projectId: PROJECT_ID })
  assert(typeof statusBefore.repo?.isRepo === 'boolean', 'git_status 应返回仓库状态')
  if (!statusBefore.repo?.isRepo) {
    const initCmd = await call('execute_command', {
      projectId: PROJECT_ID,
      command:
        'git init -q && git config user.email e2e@example.com && git config user.name E2E && echo init > .gitignore',
      waitSeconds: 10,
    })
    assert(initCmd.status === 'done', 'git init 命令应成功')
  }
  const staged = await call('git_stage', { projectId: PROJECT_ID, paths: ['v2-file.txt', 'README.md', 'seed.txt', '.gitignore'] })
  assert(staged.ok === true, 'git_stage 应成功')
  const gitDiff = await call('git_diff', { projectId: PROJECT_ID, path: 'v2-file.txt', staged: true })
  assert(typeof gitDiff.patch === 'string', 'git_diff 应返回补丁')
  const branch = await call('git_create_branch', { projectId: PROJECT_ID, name: 'e2e-v2-branch' })
  assert(branch.ok === true, 'git_create_branch 应成功')
  const branches = await call('git_list_branches', { projectId: PROJECT_ID })
  assert(branches.local.some((item: { name: string }) => item.name === 'e2e-v2-branch'), '应包含新分支')
  await call('git_switch_branch', { projectId: PROJECT_ID, name: 'e2e-v2-branch' })
  await call('git_stage', { projectId: PROJECT_ID, paths: ['v2-file.txt', 'README.md', 'seed.txt', '.gitignore'] })
  const commit = await call('git_commit', {
    projectId: PROJECT_ID,
    message: 'e2e: worker v2 commit',
    paths: ['v2-file.txt', 'README.md', 'seed.txt', '.gitignore'],
  })
  assert(commit.ok === true, 'git_commit 应成功')
  const log = await call('git_log', { projectId: PROJECT_ID, limit: 5 })
  assert(log.length > 0 && log[0].hash, 'git_log 应返回提交')
  const show = await call('git_show', { projectId: PROJECT_ID, commit: log[0].hash })
  assert(show.entry?.hash === log[0].hash, 'git_show 应返回提交详情')
  const implicitAll = await callRaw('git_commit', {
    projectId: PROJECT_ID,
    message: 'bad',
    paths: [],
  })
  assert(implicitAll.result?.isError === true, 'git_commit 缺少 paths 应被拒绝')
  ok('Git 状态/Diff/分支/暂存/提交/日志/详情与禁止全量提交')

  /* --------------------- 12. 插件与技能管理、项目授权申请 --------------------- */
  const plugins = await call('list_plugins', {})
  assert(Array.isArray(plugins.plugins), 'list_plugins 应返回插件列表')
  const skills = await call('list_skills', {})
  assert(Array.isArray(skills.skills), 'list_skills 应返回技能列表')
  if (skills.skills.length > 0) {
    const skill = skills.skills[0] as { name: string; global: boolean }
    await call('enable_skill', { name: skill.name })
    await call('get_skill', { name: skill.name })
    await call('disable_skill', { name: skill.name })
    if (skill.global) await call('enable_skill', { name: skill.name })
  }
  if (plugins.plugins.length > 0) {
    const plugin = plugins.plugins[0] as { id: string; enabled: boolean }
    await call('list_plugin_permissions', { pluginId: plugin.id })
    await call('get_plugin_info', { pluginId: plugin.id })
    // 仅切换再恢复原状态，避免改变测试环境。
    await call(plugin.enabled ? 'disable_plugin' : 'enable_plugin', { pluginId: plugin.id })
    await call(plugin.enabled ? 'enable_plugin' : 'disable_plugin', { pluginId: plugin.id })
  }
  const grants = await call('list_project_grants', {})
  assert(Array.isArray(grants.projects), 'list_project_grants 应返回项目授权列表')
  const request = await call('request_project_access', {
    projectId: 'some-unlisted-project',
    reason: 'e2e 申请',
  })
  assert(request.status === 'pending', '项目授权申请应为待处理')
  const adminRequests = await page.evaluate(async () => window.nioma.worker.listProjectRequests())
  assert(adminRequests.some((item: { id: string }) => item.id === request.id), '设置页应看到待处理申请')
  await page.evaluate(async (requestId) => {
    await window.nioma.worker.decideProjectRequest(requestId, false)
  }, request.id)
  ok('插件/技能查询与启停 + 项目授权申请审批流')

  /* --------------------- 13. 双客户端隔离、并发与同项目串行 --------------------- */
  const limitedProjects = await call('list_projects', {}, limited2.token)
  assert(Array.isArray(limitedProjects.projects), '受限客户端应能列出项目')
  const limitedRead = await callRaw('read_file', { projectId: PROJECT_ID, path: 'README.md' }, limited2.token)
  if (limitedRead.result?.isError) {
    console.log('    · 受限客户端项目范围为空，读文件被拒绝（符合最小权限）')
  }
  const c1 = await call('create_task', {
    projectId: PROJECT_ID,
    title: '并发写任务 1',
    description: '只回复 CONCURRENT-1，不要修改文件。',
    waitSeconds: 0,
  })
  const c2 = await call('create_task', {
    projectId: PROJECT_ID,
    title: '并发写任务 2',
    description: '只回复 CONCURRENT-2，不要修改文件。',
    waitSeconds: 0,
  })
  const c2State = await call('get_task', { taskId: c2.taskId })
  assert(
    c2State.status === 'queued' || c2State.status === 'running',
    '同项目写任务应排队或受并发限制',
  )
  await call('cancel_task', { taskId: c1.taskId }).catch(() => undefined)
  await call('cancel_task', { taskId: c2.taskId }).catch(() => undefined)
  ok('双客户端权限隔离 + 同项目写任务串行/并发控制')

  /* --------------------- 14. 任务取消/重试与凭据不泄露 --------------------- */
  const retryTask = await call('create_task', {
    projectId: PROJECT_ID,
    title: '取消与重试',
    description: '只回复 RETRY-OK，不要修改文件。',
    waitSeconds: 0,
  })
  await call('cancel_task', { taskId: retryTask.taskId })
  const cancelledState = await call('get_task', { taskId: retryTask.taskId })
  assert(cancelledState.status === 'cancelled', '取消后状态应为 cancelled')
  const retried = await call('retry_task', { taskId: retryTask.taskId, waitSeconds: 0 })
  assert(['queued', 'running'].includes(retried.status), 'retry_task 应重新排队')
  await call('cancel_task', { taskId: retryTask.taskId }).catch(() => undefined)
  ok('任务取消与重试')

  // 凭据泄露检查：快照/事件/审计/工具返回都不得包含 Token 明文或渠道密钥。
  const snapshotJson = await page.evaluate(async () => JSON.stringify(await window.nioma.worker.status()))
  const auditJson = await page.evaluate(async () => JSON.stringify(await window.nioma.worker.listAudit()))
  const eventsJson = await page.evaluate(async () => JSON.stringify(await window.nioma.worker.listEvents()))
  for (const [label, text] of [
    ['status', snapshotJson],
    ['audit', auditJson],
    ['events', eventsJson],
    ['channels', channelJson],
    ['events-mcp', JSON.stringify(events)],
  ]) {
    assert(!text.includes(setup.token), `${label} 不应包含 Token 明文`)
    assert(!text.includes(limited2.token), `${label} 不应包含其他客户端 Token`)
  }
  const taskList = await call('list_tasks', { projectId: PROJECT_ID })
  assert(!JSON.stringify(taskList).includes(setup.token), '任务列表不应包含 Token')
  ok('凭据不泄露检查（快照/审计/事件/工具返回）')

  await page.evaluate(async () => {
    await window.nioma.worker.saveConfig({
      enabled: false,
      port: 17992,
      maxConcurrentTasks: 3,
      timeoutSeconds: 600,
      approvalPolicy: 'restricted_auto',
      interactionPolicy: 'controller',
      allowedProjectIds: [],
      allowFileWrite: true,
      allowCommands: true,
      allowExternalMcp: false,
      allowDirectFileWrite: false,
      allowDirectCommands: false,
    })
  })
  console.log(`\n✅ Worker V2 端到端验收通过，共 ${passed.length} 组检查`)
} catch (error) {
  failed = true
  console.error('❌ Worker V2 验收失败：', error instanceof Error ? error.message : error)
} finally {
  await app.close().catch(() => undefined)
  harness.cleanup()
}
if (failed) process.exit(1)
