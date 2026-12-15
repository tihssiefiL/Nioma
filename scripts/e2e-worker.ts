/**
 * 外部接管（Worker Mode）端到端验收。
 *
 * 启动真实应用（隔离 home + 真实渠道凭据），在渲染层通过 window.nioma.worker
 * 启用服务、生成 Token，然后以纯 MCP JSON-RPC 客户端（fetch）完成：
 *   1. initialize / tools/list
 *   2. create_task 下发一个写文件任务
 *   3. 轮询 get_task 直到终态
 *   4. get_task_result / get_changes 校验摘要、变更文件与真实落盘文件
 *   5. send_message 追加返工要求，开启第二次尝试并完成
 *
 * 需要：bun run build，以及 ~/.nioma 或 ~/.nioma-dev 里已保存渠道 Key。
 * 运行：bun run scripts/e2e-worker.ts
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareHarness } from './lib/e2e-harness'

const PORT = 17991
const PROJECT_ID = 'worker-project'
const TASK_TIMEOUT_MS = 300_000

interface RpcResponse {
  result?: { structuredContent?: any; content?: Array<{ text?: string }>; isError?: boolean }
  error?: { message?: string }
}

const harness = prepareHarness({
  prefix: 'worker',
  projectFiles: { 'README.md': '# worker e2e\n' },
})

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`)
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  intervalMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('等待超时')
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

const { app, page } = await harness.launch()
let failed = false
try {
  // 1. 渲染层通过 preload API 启用服务并生成 Token。
  const setup = await page.evaluate(async (port) => {
    await window.nioma.worker.saveConfig({
      enabled: true,
      port,
      maxConcurrentTasks: 3,
      timeoutSeconds: 600,
      approvalPolicy: 'restricted_auto',
      allowedProjectIds: ['worker-project'],
      allowFileWrite: true,
      allowCommands: true,
      allowExternalMcp: false,
    })
    const created = await window.nioma.worker.createClient('codex', 'E2E Codex')
    return { token: created.token, status: await window.nioma.worker.status() }
  }, PORT)
  assert(setup.status.running, 'MCP 服务应处于监听状态')
  const address = setup.status.address as string
  assert(address === `http://127.0.0.1:${PORT}/mcp`, `地址应为本机端口，实际 ${address}`)
  console.log('    服务地址:', address)

  const rpc = async (method: string, params?: unknown): Promise<RpcResponse> => {
    const response = await fetch(address, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${setup.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: Date.now(), method, ...(params ? { params } : {}) }),
    })
    assert(response.status === 200, `${method} HTTP ${response.status}`)
    return (await response.json()) as RpcResponse
  }
  const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
    const res = await rpc('tools/call', { name, arguments: args })
    assert(!res.error, `${name} 协议错误：${res.error?.message}`)
    assert(!res.result?.isError, `${name} 工具错误：${res.result?.content?.[0]?.text}`)
    return res.result?.structuredContent
  }

  // 2. 握手与工具清单
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert(init.result, 'initialize 应返回结果')
  const tools = await rpc('tools/list')
  const names = ((tools.result as any)?.tools ?? []).map((tool: { name: string }) => tool.name)
  for (const expected of ['create_task', 'get_task', 'get_task_result', 'get_changes', 'send_message', 'cancel_task']) {
    assert(names.includes(expected), `工具清单缺 ${expected}`)
  }
  console.log('    工具:', names.join(', '))

  // 3. 下发任务并等待完成
  const created = await call('create_task', {
    projectId: PROJECT_ID,
    title: '创建 hello 文件',
    description:
      '在当前项目根目录创建 hello.txt，内容写一行 hello worker。不要修改其他文件。完成后简述结果。',
    acceptanceCriteria: ['hello.txt 存在且包含 hello worker'],
  })
  const taskId = created.taskId as string
  console.log('    任务:', taskId)
  assert(taskId, 'create_task 应返回 taskId')

  let lastStatus = ''
  const terminal = await waitFor(async () => {
    const task = await call('get_task', { taskId })
    if (task.status !== lastStatus) {
      lastStatus = task.status
      console.log('    状态:', task.status)
    }
    return task.status === 'completed' || task.status === 'failed' || task.status === 'timeout'
      ? task
      : undefined
  }, TASK_TIMEOUT_MS)
  assert(terminal.status === 'completed', `任务应完成，实际 ${terminal.status}（${terminal.error ?? ''}）`)

  // 4. 结果与真实文件
  const result = await call('get_task_result', { taskId })
  assert(result.changedFiles.includes('hello.txt'), `变更文件应含 hello.txt，实际 ${JSON.stringify(result.changedFiles)}`)
  const changes = await call('get_changes', { taskId })
  assert(Array.isArray(changes.files) && changes.files.length > 0, 'get_changes 应返回文件详情')
  const target = join(harness.project, 'hello.txt')
  assert(existsSync(target), 'hello.txt 应真实落盘')
  assert(readFileSync(target, 'utf8').includes('hello worker'), 'hello.txt 内容应包含 hello worker')
  console.log('    结果:', result.summary?.slice(0, 120).replace(/\n/g, ' '))

  // 5. 返工：追加要求 → 第二次尝试
  await call('send_message', { taskId, content: '把 hello.txt 的内容改写成 hello worker v2。' })
  const rework = await waitFor(async () => {
    const task = await call('get_task', { taskId })
    return task.status === 'completed' && task.attempt >= 2 ? task : undefined
  }, TASK_TIMEOUT_MS)
  assert(rework.attempt >= 2, '应执行第二次尝试')
  assert(readFileSync(target, 'utf8').includes('hello worker v2'), '返工后文件应更新为 v2')
  console.log('    返工完成，尝试次数:', rework.attempt)

  // 6. 会话标记：外部任务会话带 workerTaskId
  const session = await page.evaluate(async (sid) => {
    const sessions = await window.nioma.session.list()
    return sessions.find((item) => item.id === sid) ?? null
  }, terminal.sessionId)
  assert(session?.workerTaskId === taskId, '任务会话应带 workerTaskId 标记')

  await page.evaluate(async () => {
    await window.nioma.worker.saveConfig({
      enabled: false,
      port: 17991,
      maxConcurrentTasks: 3,
      timeoutSeconds: 600,
      approvalPolicy: 'restricted_auto',
      allowedProjectIds: [],
      allowFileWrite: true,
      allowCommands: true,
      allowExternalMcp: false,
    })
  })
  console.log('✅ 外部接管端到端验收通过')
} catch (error) {
  failed = true
  console.error('❌ 外部接管验收失败：', error instanceof Error ? error.message : error)
} finally {
  await app.close().catch(() => undefined)
  harness.cleanup()
}
if (failed) process.exit(1)
