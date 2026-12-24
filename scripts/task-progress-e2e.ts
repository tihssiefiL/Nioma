/**
 * 会话任务进度的端到端验证（真实模型，只发一轮）。
 *
 * 验证链路：
 *   1. 多步骤需求 -> 模型调 task_plan -> 输入框上方出现 chip
 *   2. 模型推进步骤 -> chip 的 N/M 跟着变
 *   3. run 进行中从渲染层清空计划 -> 主进程拒绝（运行期守卫）
 *   4. 项目待办不受影响（执行步骤不会被写进项目清单）
 *
 * 成立的前提：runtime 的 `createAgentSession({ tools })` 白名单里必须含四个
 * task 工具名——customTools 只注册不够，不在白名单里会被 Pi 过滤，模型根本看不到。
 * 这个 bug 就是被本脚本抓到的，别把这段断言删了。
 *
 * 用真实渠道（复制 ~/.nioma 的 channels/secrets/master.key），只发一轮请求。
 * 运行：bun run build && bun run e2e:tasks
 */
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const realHome = join(homedir(), '.nioma')
const home = mkdtempSync(join(tmpdir(), 'nioma-task-probe-'))
const project = mkdtempSync(join(tmpdir(), 'nioma-task-proj-'))

for (const file of ['channels.json', 'secrets.json', 'master.key']) {
  copyFileSync(join(realHome, file), join(home, file))
}

writeFileSync(join(project, 'README.md'), '# 探针项目\n\n用来验证会话任务进度。\n')

const seededAt = Date.now()
writeFileSync(
  join(home, 'projects.json'),
  JSON.stringify({
    version: 1,
    projects: [
      { id: 'probe-project', name: '探针项目', root: project, createdAt: seededAt, updatedAt: seededAt },
    ],
    sessions: [
      {
        id: 'probe-session',
        projectId: 'probe-project',
        mode: 'agent',
        title: '步骤探针',
        channelId: '',
        modelId: '',
        status: 'idle',
        createdAt: seededAt,
        updatedAt: seededAt,
      },
    ],
  }),
)

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
env.NIOMA_HOME = home
env.NIOMA_DISABLE_UPDATE_CHECK = '1'

const TURN_TIMEOUT = 240_000
const summary: Record<string, unknown> = {}
let app = await electron.launch({ args: [entry], env })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // A3：首装默认在 Chat 标签；切到 Agent 标签才回到预置的项目会话（步骤工具只在项目会话注册）。
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('文件与命令工具已启用').waitFor({ timeout: 30_000 })

  const prompt =
    '这个任务分三步完成：第一步创建 notes.txt 并写入一行 hello；' +
    '第二步把 world 追加成第二行；第三步把文件读回来确认两行都在。' +
    '开工之前必须先调用 task_plan 把这三步列出来，然后每完成一步立刻用 task_set_status 把该步置为 completed。'

  await page.fill('.composer textarea', prompt)
  await page.getByRole('button', { name: '发送' }).click()

  // 运行中：chip 应出现，且从渲染层改结构必须被主进程拒绝。
  await page.waitForFunction(
    () => document.querySelector('.chat')?.getAttribute('data-state')?.includes('running') ||
      document.querySelector('.chat')?.getAttribute('data-state')?.includes('streaming'),
    undefined,
    { timeout: 30_000 },
  )

  let guardError = ''
  try {
    await page.evaluate(`window.nioma.session.tasks.clear('probe-session')`)
  } catch (cause) {
    guardError = cause instanceof Error ? cause.message : String(cause)
  }
  summary.runningGuard = guardError.slice(0, 120)

  // 等本轮结束。
  const deadline = Date.now() + TURN_TIMEOUT
  let state = ''
  while (Date.now() < deadline) {
    state = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    if (state.endsWith(':done') || state.endsWith(':failed') || state.endsWith(':stopped')) break
    const approval = page.locator('.interaction-card.approval')
    if ((await approval.count()) > 0) await page.getByRole('button', { name: '拒绝' }).click()
    const ask = page.locator('.interaction-card.ask')
    if ((await ask.count()) > 0) await page.getByRole('button', { name: '跳过' }).click()
    await page.waitForTimeout(200)
  }
  summary.finalState = state

  const items = (await page.evaluate(`window.nioma.session.tasks.list('probe-session')`)) as Array<{
    text: string
    status: string
  }>
  summary.steps = items.map((item) => `${item.status}:${item.text}`)
  summary.total = items.length
  summary.completed = items.filter((item) => item.status === 'completed').length

  summary.chip = {
    visible: (await page.locator('.task-progress').count()) === 1,
    countText: (await page.locator('.task-progress-count').count())
      ? (await page.locator('.task-progress-count').innerText()).trim()
      : null,
    currentText: (await page.locator('.task-progress-current').count())
      ? (await page.locator('.task-progress-current').innerText()).trim()
      : null,
  }

  summary.projectTodos = (await page.evaluate(
    `window.nioma.session.todos.list('probe-session')`,
  )) as unknown[]

  const history = (await page.evaluate(
    `window.nioma.session.history('probe-session')`,
  )) as Array<{ text: string; steps?: Array<{ tool?: string; name?: string; label?: string }> }>
  const last = history[history.length - 1]
  summary.toolNames = (last?.steps ?? []).map((step) => step.tool ?? step.name ?? step.label ?? '?')
  summary.answer = (last?.text ?? '').slice(0, 400)

  await page.screenshot({ path: '.temp/task-progress-e2e.png' })
  console.log('probe:', JSON.stringify(summary, null, 2))
} finally {
  await app.close()
}
