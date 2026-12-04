import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const home = mkdtempSync(join(tmpdir(), 'nioma-smoke-'))

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home

// Seed one skill so discovery and the SkillInfo contract are exercised.
const skillDir = join(home, 'skills', 'smoke-skill')
mkdirSync(skillDir, { recursive: true })
writeFileSync(
  join(skillDir, 'SKILL.md'),
  '---\nname: smoke-skill\ndescription: smoke test skill\n---\n\n# Steps\n1. say hi\n',
)

const app = await electron.launch({ args: [entry], env })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')

  const title = await page.title()
  const pong = await page.evaluate('window.nioma.ping()')
  const runtime = (await page.evaluate('window.nioma.runtimeState()')) as { status?: string }

  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('heading', { name: '模型配置' }).waitFor()
  await page.getByRole('button', { name: '添加渠道' }).click()
  await page.getByLabel('显示名称').fill('Smoke Channel')
  await page.getByLabel('Base URL').fill('https://api.deepseek.com/v1')
  await page.getByLabel('模型 ID').fill('deepseek-chat')
  await page.getByRole('button', { name: '保存' }).click()
  await page.getByText('Smoke Channel').waitFor()

  const missingKey = await page.getByText('未配置 Key').count()

  // Memory IPC round-trip: add -> list -> update -> remove.
  const added = (await page.evaluate(
    'window.nioma.memory.add({ text: "冒烟记忆", source: "user" })',
  )) as { id: string; version: number; confidence: number }
  const listed = (await page.evaluate('window.nioma.memory.list()')) as Array<{ id: string }>
  const updated = (await page.evaluate(
    `window.nioma.memory.update(${JSON.stringify(added.id)}, { text: "冒烟记忆改" })`,
  )) as { version: number; text: string }
  await page.evaluate(`window.nioma.memory.remove(${JSON.stringify(added.id)})`)
  const afterRemove = (await page.evaluate('window.nioma.memory.list()')) as Array<{ id: string }>

  // Skills catalog IPC: seeded skill must be discovered with usage stats shape.
  const skills = (await page.evaluate('window.nioma.skills.list()')) as Array<{
    name: string
    usage: unknown
    stale: boolean
  }>

  // The settings page must render the new panels.
  const memoryHeading = await page.getByRole('heading', { name: '长期记忆' }).count()
  const skillsHeading = await page.getByRole('heading', { name: '技能' }).count()
  await page.getByText('smoke-skill').waitFor()
  const skillItem = await page.getByText('smoke-skill').count()
  const skillUnused = await page.getByText('未使用').count()

  console.log(
    JSON.stringify({
      title,
      pong,
      runtime: runtime.status,
      channel: 'Smoke Channel',
      missingKey,
      memory: {
        addedVersion: added.version,
        confidence: added.confidence,
        listed: listed.length,
        updatedVersion: updated.version,
        afterRemove: afterRemove.length,
      },
      skills: skills.length,
      memoryHeading,
      skillsHeading,
      skillItem,
      skillUnused,
    }),
  )

  if (title !== 'Nioma') throw new Error(`unexpected title: ${title}`)
  if (pong !== 'pong') throw new Error(`unexpected ping result: ${String(pong)}`)
  if (runtime.status !== 'idle') throw new Error(`unexpected runtime state: ${String(runtime.status)}`)
  if (missingKey < 1) throw new Error('channel was saved without key state')
  if (added.version !== 1 || added.confidence !== 1) throw new Error('memory add defaults wrong')
  if (listed.length !== 1) throw new Error('memory list did not return the added item')
  if (updated.version !== 2 || updated.text !== '冒烟记忆改') throw new Error('memory update failed')
  if (afterRemove.length !== 0) throw new Error('memory remove failed')
  if (!Array.isArray(skills)) throw new Error('skills list did not resolve to an array')
  if (skills.length !== 1 || skills[0]?.name !== 'smoke-skill') {
    throw new Error('seeded skill was not discovered')
  }
  if (skills[0]?.usage !== null || skills[0]?.stale !== false) {
    throw new Error('never-used skill must have usage=null and stale=false')
  }
  if (memoryHeading < 1 || skillsHeading < 1) throw new Error('settings panels not rendered')
  if (skillItem < 1 || skillUnused < 1) throw new Error('skill usage not rendered in panel')

  // Shortcuts: Cmd+, toggles settings/chat, Cmd+N creates a session.
  const sessionsBefore = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  await page.keyboard.press('Meta+,')
  await page.getByRole('heading', { name: '模型配置' }).waitFor({ state: 'detached', timeout: 10_000 })
  await page.keyboard.press('Meta+n')
  await page.getByRole('button', { name: '新会话' }).waitFor({ timeout: 10_000 })
  const sessionsAfter = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  if (sessionsAfter.length !== sessionsBefore.length + 1) {
    throw new Error('Cmd+N did not create a session')
  }
  await page.keyboard.press('Meta+,')
  await page.getByRole('heading', { name: '模型配置' }).waitFor({ timeout: 10_000 })
  console.log('shortcuts: ok')

  console.log('smoke: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
}
