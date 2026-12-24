/** Cold-start verification of the packaged app: real model turn from asar. */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const exe = resolve('apps/desktop/release/mac-arm64/Nioma.app/Contents/MacOS/Nioma')
if (!existsSync(exe)) throw new Error('打包产物不存在，先跑 bun run dist:mac')

const realHome = join(homedir(), '.nioma')
const home = mkdtempSync(join(tmpdir(), 'nioma-cold-home-'))
const project = mkdtempSync(join(tmpdir(), 'nioma-cold-project-'))

for (const file of ['channels.json', 'secrets.json', 'master.key']) {
  copyFileSync(join(realHome, file), join(home, file))
}
writeFileSync(join(project, 'README.md'), '# 冷启动测试\n')
writeFileSync(
  join(home, 'projects.json'),
  JSON.stringify({
    version: 1,
    projects: [{ id: 'cold', name: '冷启动', root: project, createdAt: Date.now(), updatedAt: Date.now() }],
    sessions: [],
  }),
)

const env: Record<string, string> = {}
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
env.NIOMA_HOME = home
env.NIOMA_DISABLE_UPDATE_CHECK = '1'

const app = await electron.launch({ executablePath: exe, env })
try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  const title = await page.title()
  const pong = await page.evaluate('window.nioma.ping()')
  const runtime = (await page.evaluate('window.nioma.runtimeState()')) as { status: string; pid: number }
  // 首装无视图记忆：默认落在 Chat 标签（通用助手），零项目也能直接对话。
  await page.getByText('通用助手 · 工具自动（读写限本次会话工作目录）').waitFor({ timeout: 30_000 })

  await page.fill('textarea', '只回复两个字：收到')
  await page.getByRole('button', { name: '发送' }).click()
  await page.waitForFunction(
    () => {
      const s = document.querySelector('.chat')?.getAttribute('data-state') ?? ''
      return s.endsWith(':done') || s.endsWith(':failed') || s.endsWith(':stopped')
    },
    undefined,
    { timeout: 180_000 },
  )
  const state = await page.evaluate(() => document.querySelector('.chat')?.getAttribute('data-state') ?? '')
  const answer = await page.evaluate(() => {
    const nodes = document.querySelectorAll('.message.assistant .message-text')
    return nodes[nodes.length - 1]?.textContent ?? ''
  })
  console.log(JSON.stringify({ title, pong, runtime, state: state.slice(-40), answer }, null, 1))
  if (title !== 'Nioma' || pong !== 'pong') throw new Error('基础 IPC 异常')
  if (runtime.status !== 'idle' || !runtime.pid) throw new Error('runtime 未启动')
  if (!state.endsWith(':done') || !answer.includes('收到')) throw new Error('打包后模型链路异常')
  console.log('cold-start: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}