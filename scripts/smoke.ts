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

  // --- First-run onboarding: no channels seeded, wizard must appear ---------
  await page.getByRole('heading', { name: '欢迎使用 Nioma' }).waitFor({ timeout: 15_000 })
  await page.getByText('第 1 / 3 步').waitFor()

  // Step 1: configure the channel through the shared form.
  await page.getByLabel('显示名称').fill('Smoke Channel')
  await page.getByLabel('Base URL').fill('https://api.deepseek.com/v1')
  await page.getByLabel('模型 ID').fill('deepseek-chat')
  await page.getByRole('button', { name: '保存' }).click()

  // Step 2: project import uses a native dialog (not drivable here) -> skip.
  await page.getByText('第 2 / 3 步').waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: '跳过' }).click()

  // Step 3: finish; the chat workspace must replace the wizard.
  await page.getByText('第 3 / 3 步').waitFor({ timeout: 15_000 })
  await page.getByRole('button', { name: '开始对话' }).click()
  await page.getByText('文件与命令工具已启用').waitFor({ timeout: 15_000 })
  const onboardingGone = (await page.getByRole('heading', { name: '欢迎使用 Nioma' }).count()) === 0

  // Mode switch: Agent sessions require a bound project; Chat works without.
  await page.getByRole('button', { name: 'Agent', exact: true }).waitFor({ timeout: 10_000 })
  const thumbAgent = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transform',
  )) as string
  const sessionsBeforeBlock = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
  }>
  await page.keyboard.press('Meta+n')
  await page.getByText('Agent 会话必须绑定项目').waitFor({ timeout: 10_000 })
  const agentBlocked = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  if (agentBlocked.length !== sessionsBeforeBlock.length) {
    throw new Error('Agent mode must not create sessions without a project')
  }
  // Zero projects: the agent session list must point at the importer.
  await page.getByText('还没有项目：在上方「项目」区点 + 导入目录。').waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByText('Chat 会话').waitFor({ timeout: 10_000 })
  // The mode thumb must actually slide (animated transform), not snap.
  // Wait for the travel to land: reading mid-transition can catch the start.
  await page.waitForFunction(
    () => {
      const t = getComputedStyle(document.querySelector('.mode-thumb')).transform
      const m = /matrix\(([^)]+)\)/.exec(t)
      return m ? Number(m[1].split(',')[4]) > 0 : false
    },
    undefined,
    { timeout: 5_000 },
  )
  const thumbChat = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transform',
  )) as string
  const thumbDuration = (await page.evaluate(
    'getComputedStyle(document.querySelector(".mode-thumb")).transitionDuration',
  )) as string
  if (thumbChat === thumbAgent) throw new Error(`mode thumb did not move: ${thumbAgent}`)
  if (thumbDuration === '0s') throw new Error('mode thumb must animate, transitionDuration=0s')
  await page.keyboard.press('Meta+n')
  await page.waitForFunction(
    async () => (await window.nioma.session.list()).some((session) => session.mode === 'chat'),
    undefined,
    { timeout: 10_000 },
  )
  const chatSession = (await page.evaluate('window.nioma.session.list()')) as Array<{ mode: string }>
  if (chatSession.filter((session) => session.mode === 'chat').length !== 1) {
    throw new Error('Chat mode must create exactly one chat session')
  }
  await page.locator('.side-panel:not(.collapsed)').waitFor({ timeout: 10_000 })
  await page.locator('.conversation-files').waitFor({ timeout: 10_000 })
  if ((await page.locator('.project-files').count()) !== 0) {
    throw new Error('Chat mode must show conversation files without project files')
  }

  // Hidden title bar: the drag strip and chat header must be window-drag
  // regions while interactive controls stay clickable.
  const regions = (await page.evaluate(`(() => {
    const region = (sel) => getComputedStyle(document.querySelector(sel)).webkitAppRegion
    return {
      strip: region('.titlebar-drag'),
      header: region('.chat-header'),
      modeButton: region('.mode-switch .mode'),
    }
  })()`)) as { strip: string; header: string; modeButton: string }
  if (regions.strip !== 'drag' || regions.header !== 'drag') {
    throw new Error(`titlebar drag regions missing: ${JSON.stringify(regions)}`)
  }
  if (regions.modeButton === 'drag') throw new Error('mode buttons must stay clickable (no-drag)')
  await page.screenshot({ path: '.temp/titlebar-check.png' })

  // System-wide summon hotkey must be registered and hinted in the sidebar.
  const shortcut = (await page.evaluate('window.nioma.shortcutState()')) as {
    accelerator: string
    registered: boolean
  }
  await page.getByText('全局唤起: ⌥Space').waitFor({ timeout: 10_000 })

  // Chrome text must not be drag-selectable; form fields stay selectable.
  const selectStyles = (await page.evaluate(`(() => {
    const cs = (sel) => getComputedStyle(document.querySelector(sel)).userSelect
    return { brand: cs('.brand'), send: cs('.composer-actions button'), textarea: cs('textarea') }
  })()`)) as { brand: string; send: string; textarea: string }
  const brandBox = await page.locator('.brand').boundingBox()
  if (!brandBox) throw new Error('brand not visible for selection test')
  await page.mouse.move(brandBox.x + 4, brandBox.y + brandBox.height / 2)
  await page.mouse.down()
  await page.mouse.move(brandBox.x + brandBox.width - 4, brandBox.y + brandBox.height / 2, { steps: 8 })
  await page.mouse.up()
  const chromeSelection = (await page.evaluate('window.getSelection()?.toString() ?? ""')) as string
  await page.locator('.brand span').last().dblclick()
  const chromeDblclick = (await page.evaluate('window.getSelection()?.toString() ?? ""')) as string
  await page.evaluate('window.getSelection()?.removeAllRanges()')

  // Settings is a dedicated page opened from the sidebar gear.
  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor()

  // Theme switching must repaint CSS variables immediately.
  await page.getByRole('radiogroup', { name: '主题' }).waitFor()
  await page.getByRole('radio', { name: /浅色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  const lightBg = (await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')) as string
  await page.getByRole('radio', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
  const darkBg = (await page.evaluate('getComputedStyle(document.documentElement).backgroundColor')) as string
  await page.getByRole('radio', { name: /跟随系统/ }).click()
  await page.waitForFunction(() => ['dark', 'light'].includes(document.documentElement.dataset.theme ?? ''))
  // Keep dark for the rest of the smoke run.
  await page.getByRole('radio', { name: /深色/ }).click()
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')

  // The channel section shows the channel created during onboarding.
  await page.getByRole('button', { name: '模型渠道', exact: true }).click()
  await page.getByRole('heading', { name: '模型配置' }).waitFor()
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

  // The settings page sections render their panels.
  await page.getByRole('button', { name: '长期记忆', exact: true }).click()
  const memoryHeading = await page.getByRole('heading', { name: '长期记忆' }).count()
  await page.getByRole('button', { name: '技能', exact: true }).click()
  await page.getByRole('heading', { name: '技能' }).waitFor()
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
      onboarding: { steps: 3, finished: onboardingGone },
      shortcut,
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
      theme: { lightBg, darkBg },
      selection: { ...selectStyles, chromeDrag: chromeSelection, chromeDblclick },
    }),
  )

  if (title !== 'Nioma') throw new Error(`unexpected title: ${title}`)
  if (pong !== 'pong') throw new Error(`unexpected ping result: ${String(pong)}`)
  if (runtime.status !== 'idle') throw new Error(`unexpected runtime state: ${String(runtime.status)}`)
  if (!onboardingGone) throw new Error('onboarding wizard did not finish')
  if (!shortcut.registered || shortcut.accelerator !== 'Alt+Space') {
    throw new Error(`summon hotkey not registered: ${JSON.stringify(shortcut)}`)
  }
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
  if (lightBg !== 'rgb(245, 246, 248)' || darkBg !== 'rgb(15, 17, 21)') {
    throw new Error(`theme switch did not repaint: light=${lightBg} dark=${darkBg}`)
  }
  if (selectStyles.brand !== 'none' || selectStyles.send !== 'none') {
    throw new Error(`chrome text is drag-selectable: ${JSON.stringify(selectStyles)}`)
  }
  if (selectStyles.textarea !== 'text') throw new Error('textarea must stay selectable')
  if (chromeSelection !== '') throw new Error(`chrome drag selected text: ${chromeSelection}`)
  if (chromeDblclick !== '') throw new Error(`chrome dblclick selected text: ${chromeDblclick}`)

  // Shortcuts: Cmd+, toggles settings/chat, Cmd+N creates a session.
  const sessionsBefore = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    mode: string
  }>
  const chatBefore = sessionsBefore.filter((session) => session.mode === 'chat').length
  await page.keyboard.press('Meta+,')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ state: 'detached', timeout: 10_000 })
  await page.keyboard.press('Meta+n')
  // Count list items, not button names: two untitled sessions both read
  // '新会话' and would trip strict-mode locator resolution.
  await page.waitForFunction(
    (expected) => {
      const sections = [...document.querySelectorAll('section.projects')]
      const chat = sections.find((section) => section.textContent?.includes('Chat 会话'))
      return chat ? chat.querySelectorAll('.project-name').length === expected : false
    },
    chatBefore + 1,
    { timeout: 10_000 },
  ).catch(async () => {
    const dump = await page.evaluate(`(async () => ({
      list: await window.nioma.session.list(),
      sections: [...document.querySelectorAll('section.projects')].map((s) => s.textContent),
      view: document.querySelector('.settings-page') ? 'settings' : 'chat',
    }))()`)
    throw new Error(`shortcut list wait failed: ${JSON.stringify(dump)} expected=${chatBefore + 1}`)
  })
  const sessionsAfter = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  if (sessionsAfter.length !== sessionsBefore.length + 1) {
    throw new Error('Cmd+N did not create a session')
  }
  await page.keyboard.press('Meta+,')
  await page.getByRole('heading', { name: '设置', exact: true }).waitFor({ timeout: 10_000 })
  console.log('shortcuts: ok')

  console.log('smoke: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
}
