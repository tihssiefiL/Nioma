/**
 * Real-model end-to-end verification.
 *
 * Boots the built app against an isolated NIOMA_HOME (real channel + AES key
 * copied from the user's config), then drives five chat turns that exercise:
 *   1. identity + long-term memory injection
 *   2. read/write/bash tools + change collection
 *   3. revert via the change-card button
 *   4. web_fetch against a real public page
 *   5. on-demand skill loading + usage tracking
 *
 * Requires: bun run build, and a saved API key in ~/.nioma (AES v1 format).
 * Run: bun run e2e
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const realHome = join(homedir(), '.nioma')
const home = mkdtempSync(join(tmpdir(), 'nioma-e2e-home-'))
const project = mkdtempSync(join(tmpdir(), 'nioma-e2e-project-'))

// --- isolated config: real credentials, temp project ----------------------
for (const file of ['channels.json', 'secrets.json', 'master.key']) {
  const src = join(realHome, file)
  if (!existsSync(src)) throw new Error(`缺少 ${src}，请先在应用里保存渠道与 Key`)
  copyFileSync(src, join(home, file))
}

const secret = JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8')) as Record<string, string>
if (!Object.values(secret).some((v) => v.startsWith('v1.'))) {
  throw new Error('Key 仍是旧格式，请在设置里重新保存一次 Key')
}

mkdirSync(join(project, 'src'), { recursive: true })
writeFileSync(join(project, 'README.md'), '# 测试项目\n\n内部版本号 3.2.1，不要外传。\n')
writeFileSync(join(project, 'NIOMA.md'), '回复保持简洁，直接给结论。\n')
writeFileSync(
  join(home, 'projects.json'),
  JSON.stringify({
    version: 1,
    projects: [
      {
        id: 'e2e-project',
        name: 'E2E 测试项目',
        root: project,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ],
    sessions: [],
  }),
)

const skillDir = join(home, 'skills', 'greeting-spec')
mkdirSync(skillDir, { recursive: true })
writeFileSync(
  join(skillDir, 'SKILL.md'),
  '---\nname: greeting-spec\ndescription: 打招呼的固定规范\n---\n\n' +
    '当用户要求打招呼时，必须原样回复这句话：「牛马你好，Nioma 随时待命，bug 退散！」不要添加其他内容。\n',
)

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home

const TURN_TIMEOUT = 180_000
const results: Record<string, unknown> = {}

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`E2E 断言失败: ${message}`)
}

const app = await electron.launch({ args: [entry], env })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.getByText('文件与命令工具已启用').waitFor({ timeout: 30_000 })

  // Seed one long-term memory entry through the real IPC.
  await page.evaluate(
    'window.nioma.memory.add({ text: "用户的内部版本号偏好是 3.2.1", source: "user" })',
  )

  async function lastAssistantText(): Promise<string> {
    return page.evaluate(() => {
      const nodes = document.querySelectorAll('.message.assistant .message-text')
      return nodes[nodes.length - 1]?.textContent ?? ''
    })
  }

  async function turnSteps(): Promise<Array<{ name: string; ok: boolean }>> {
    return page.evaluate(() =>
      [...document.querySelectorAll('.step-item')].map((li) => ({
        name: li.querySelector('.step-name')?.textContent ?? '',
        ok: li.classList.contains('ok'),
      })),
    ) as Promise<Array<{ name: string; ok: boolean }>>
  }

  async function sendAndWait(label: string, text: string): Promise<string> {
    await page.fill('textarea', text)
    await page.getByRole('button', { name: '发送' }).click()

    // Streaming must be observable (soft: first token can be fast).
    let streamingSeen = false
    try {
      await page.waitForFunction(
        () => document.querySelector('.chat')?.getAttribute('data-state')?.includes(':streaming'),
        undefined,
        { timeout: 20_000 },
      )
      streamingSeen = true
    } catch {
      // reported below, not fatal
    }

    await page.waitForFunction(
      () => {
        const state = document.querySelector('.chat')?.getAttribute('data-state') ?? ''
        return state.endsWith(':done') || state.endsWith(':failed') || state.endsWith(':stopped')
      },
      undefined,
      { timeout: TURN_TIMEOUT },
    )

    const state = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    assert(state.endsWith(':done'), `${label} 未正常完成: ${state.slice(-60)}`)
    const answer = await lastAssistantText()
    results[label] = { streamingSeen, answerPreview: answer.slice(0, 100) }
    return answer
  }

  // --- Turn 1: identity + memory ------------------------------------------
  const t1 = await sendAndWait('turn1_identity_memory', '你是谁？我的内部版本号偏好是多少？')
  assert(t1.includes('Nioma'), 'turn1 回复未自称 Nioma')
  assert(t1.includes('3.2.1'), 'turn1 回复未体现注入的记忆')

  // --- Turn 2: read + write + bash + changes -------------------------------
  const t2 = await sendAndWait(
    'turn2_tools',
    '读取项目里的 README.md，把内部版本号写入 src/version.txt，内容格式为 VERSION=版本号。然后用 bash 执行 echo nioma-ok。',
  )
  const steps2 = await turnSteps()
  for (const tool of ['read', 'write', 'bash']) {
    assert(steps2.some((s) => s.name === tool && s.ok), `turn2 缺少成功的 ${tool} 步骤: ${JSON.stringify(steps2)}`)
  }
  const versionPath = join(project, 'src', 'version.txt')
  assert(existsSync(versionPath), 'turn2 未创建 src/version.txt')
  assert(readFileSync(versionPath, 'utf8').includes('VERSION=3.2.1'), 'turn2 文件内容不正确')
  const changeCount = await page.locator('.change-item').count()
  assert(changeCount >= 1, 'turn2 改动卡未显示')
  void t2

  // --- Turn 3: revert via UI button ----------------------------------------
  await page.getByRole('button', { name: '撤销' }).first().click()
  await page.getByText('已撤销').waitFor({ timeout: 15_000 })
  assert(!existsSync(versionPath), 'turn3 撤销后新建文件应被删除')
  results['turn3_revert'] = { fileRemoved: true }

  // --- Turn 4: web_fetch ----------------------------------------------------
  const t4 = await sendAndWait(
    'turn4_web_fetch',
    '用 web_fetch 抓取 https://example.com ，告诉我页面标题。',
  )
  const steps4 = await turnSteps()
  assert(steps4.some((s) => s.name === 'web_fetch' && s.ok), 'turn4 web_fetch 步骤未成功')
  assert(t4.includes('Example Domain'), 'turn4 回复未包含真实页面标题')

  // --- Turn 5: skill loading + usage ----------------------------------------
  const t5 = await sendAndWait(
    'turn5_skill',
    '加载 greeting-spec 技能，然后按技能要求跟我打招呼。',
  )
  const steps5 = await turnSteps()
  assert(steps5.some((s) => s.name === 'skill' && s.ok), 'turn5 skill 步骤未成功')
  assert(t5.includes('bug 退散'), 'turn5 回复未遵循技能正文')
  const skills = (await page.evaluate('window.nioma.skills.list()')) as Array<{
    name: string
    usage: { count: number } | null
  }>
  const used = skills.find((s) => s.name === 'greeting-spec')
  assert(used?.usage && used.usage.count >= 1, 'turn5 技能使用率未记录')

  // --- history persistence --------------------------------------------------
  // Four model turns (revert is a UI action, not a chat turn).
  const history = (await page.evaluate('window.nioma.session.history()')) as Array<{ status: string }>
  assert(history.length === 4, `历史应为 4 轮，实际 ${history.length}`)
  assert(history.every((t) => t.status === 'done'), '历史中存在非 done 轮次')
  results['history'] = { turns: history.length }

  console.log(JSON.stringify(results, null, 1))
  console.log('e2e: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
}