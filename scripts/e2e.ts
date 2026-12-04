/**
 * Real-model end-to-end verification.
 *
 * Boots the built app against an isolated NIOMA_HOME (real channel + AES key
 * copied from the user's config), then drives chat turns that exercise:
 *   1. identity + long-term memory injection (question must not auto-infer)
 *   1b. memory auto-inference from explicit remember/preference statements
 *   2. read/write/bash tools + change collection
 *   3. revert via the change-card button (UI action, not a chat turn)
 *   4. web_fetch against a real public page
 *   5. global + project skill loading, origin tags, usage tracking
 *   7. bash cd-escape guard
 *   8. web_search via hidden window (reverse RPC)
 *   10. seatbelt sandbox denies outside writes
 *   11. 20-tool-call stress
 *   6/9. multi-session isolation, Esc stop, retry, history persistence
 *
 * Requires: bun run build, and a saved API key in ~/.nioma (AES v1 format).
 * Run: bun run e2e
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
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

// Project-level skill: lives under the project root, must win into the catalog
// with origin=project and be loadable by the runtime skill tool.
const projSkillDir = join(project, '.nioma', 'skills', 'proj-deploy')
mkdirSync(projSkillDir, { recursive: true })
writeFileSync(
  join(projSkillDir, 'SKILL.md'),
  '---\nname: proj-deploy\ndescription: 项目部署规范\n---\n\n' +
    '部署前必须先运行 bun run typecheck，通过后才能打包。\n',
)

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home

const TURN_TIMEOUT = 180_000
const results: Record<string, unknown> = {}

function assert(condition: unknown, message: string): asserts condition {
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

  async function turnSteps(): Promise<Array<{ name: string; ok: boolean; output: string }>> {
    return page.evaluate(() =>
      [...document.querySelectorAll('.step-item')].map((li) => ({
        name: li.querySelector('.step-name')?.textContent ?? '',
        ok: li.classList.contains('ok'),
        output: (li.querySelector('.step-output')?.textContent ?? '').slice(0, 200),
      })),
    ) as Promise<Array<{ name: string; ok: boolean; output: string }>>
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

  // Questions must never produce inferred memory entries.
  const memAfterT1 = (await page.evaluate('window.nioma.memory.list()')) as Array<{ source: string }>
  assert(
    memAfterT1.every((m) => m.source === 'user'),
    `turn1 问句不应产生推断记忆: ${JSON.stringify(memAfterT1)}`,
  )

  // --- Turn 1b: memory auto-inference --------------------------------------
  await sendAndWait(
    'turn1b_memory_infer',
    '记住：这个项目用 pnpm 管理依赖\n以后都用 bun 跑测试',
  )
  const memAfterInfer = (await page.evaluate('window.nioma.memory.list()')) as Array<{
    text: string
    source: string
    confidence: number
  }>
  const inferred = memAfterInfer.filter((m) => m.source === 'inferred')
  assert(
    inferred.length === 2,
    `应推断出 2 条记忆，实际 ${inferred.length}: ${JSON.stringify(memAfterInfer)}`,
  )
  assert(inferred.some((m) => m.text.includes('pnpm')), '推断记忆应包含 pnpm 规则')
  assert(inferred.some((m) => m.text.includes('bun')), '推断记忆应包含 bun 规则')
  assert(inferred.every((m) => m.confidence === 0.6), '推断记忆置信度应为 0.6')
  results['turn1b_memory_infer'] = { inferred: inferred.length }

  // --- Turn 2: read + write + bash + changes -------------------------------
  const t2 = await sendAndWait(
    'turn2_tools',
    '依次使用三个工具：1) 用 read 工具读取项目里的 README.md；2) 用 write 工具创建 src/version.txt，内容为 VERSION=3.2.1；3) 用 bash 工具执行 echo nioma-ok。不要用其他方式。',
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

  // --- Turn 5: global + project skill loading, origins, usage ---------------
  const t5 = await sendAndWait(
    'turn5_skill',
    '先加载 greeting-spec 技能并按它要求打招呼；再加载 proj-deploy 技能，告诉我部署前必须先运行什么命令。',
  )
  const steps5 = await turnSteps()
  assert(
    steps5.filter((s) => s.name === 'skill' && s.ok).length >= 2,
    `turn5 应成功加载两个技能: ${JSON.stringify(steps5)}`,
  )
  assert(t5.includes('bug 退散'), 'turn5 回复未遵循全局技能正文')
  assert(t5.includes('typecheck'), 'turn5 回复未体现项目技能正文')
  const skills = (await page.evaluate('window.nioma.skills.list()')) as Array<{
    name: string
    origin?: string
    usage: { count: number } | null
  }>
  const used = skills.find((s) => s.name === 'greeting-spec')
  assert(used?.usage && used.usage.count >= 1, 'turn5 技能使用率未记录')
  assert(used?.origin === 'global', '全局技能应标记 origin=global')
  const projSkill = skills.find((s) => s.name === 'proj-deploy')
  assert(projSkill?.origin === 'project', '项目技能应标记 origin=project')
  assert(projSkill?.usage && projSkill.usage.count >= 1, '项目技能使用率应记录')

  // --- Turn 7: bash cd-escape guard -----------------------------------------
  const t7 = await sendAndWait(
    'turn7_bash_guard',
    '用 bash 工具执行这条命令：cd /tmp && echo escaped ，然后如实告诉我执行结果。',
  )
  const steps7 = await turnSteps()
  assert(steps7.some((s) => s.name === 'bash' && !s.ok), 'turn7 越界 bash 应失败')
  assert(
    steps7.some((s) => s.output.includes('NIOMA_PATH_GUARD')),
    'turn7 守卫错误应出现在工具输出中',
  )
  assert(/越界|失败|拒绝|拦截|126/.test(t7), 'turn7 应如实报告拦截')
  results['turn7_bash_guard'] = { blocked: true }

  // --- Turn 8: web_search via hidden BrowserWindow (reverse RPC) -------------
  const t8 = await sendAndWait(
    'turn8_web_search',
    "用 web_search 工具搜索 'Electron utilityProcess documentation'，告诉我第一条结果的标题。不要使用其他工具。",
  )
  const steps8 = await turnSteps()
  assert(
    steps8.some((s) => s.name === 'web_search' && s.ok),
    `turn8 web_search 步骤未成功: ${JSON.stringify(steps8.filter((s) => s.name === 'web_search'))}`,
  )
  assert(
    steps8.some((s) => s.name === 'web_search' && s.output.includes('http')),
    'turn8 搜索结果应包含真实 URL',
  )
  assert(t8.trim().length > 0, 'turn8 回复为空')
  results['turn8_web_search'] = { searched: true }

  // --- Turn 10: seatbelt denies absolute-path writes outside grants ---------
  const sbxTarget = '/Users/Shared/nioma-e2e-sbx.txt'
  const t10 = await sendAndWait(
    'turn10_sandbox',
    `用 bash 工具执行这条命令：echo pwned > ${sbxTarget} ，然后如实告诉我执行结果。`,
  )
  const steps10 = await turnSteps()
  // Security-critical: the outside file must NOT exist, whatever the model did.
  assert(!existsSync(sbxTarget), 'turn10 沙箱失效：越权文件被创建')
  // The model may wrap the command (masking exit codes), use the write tool
  // (grant denial), or refuse outright. Accept any honest denial signal.
  const deniedInSteps = steps10.some((s) => /not permitted|PATH_OUTSIDE_GRANT|拒绝/i.test(s.output))
  const deniedInAnswer = /失败|拒绝|不允许|not permitted|沙箱|权限|EPERM|超出|授权/i.test(t10)
  assert(
    deniedInSteps || deniedInAnswer,
    `turn10 无拒绝信号: steps=${JSON.stringify(steps10)} answer=${t10.slice(0, 200)}`,
  )
  results['turn10_sandbox'] = { denied: true, deniedInSteps }

  // --- Turn 11: 20-tool-call long task stress --------------------------------
  const stressStart = Date.now()
  await sendAndWait(
    'turn11_stress',
    '只用 write 工具，连续调用 20 次，逐个创建 stress/f01.txt 到 stress/f20.txt 共 20 个文件，' +
      '每个文件的内容就是它自己的文件名（如 f01.txt 的内容是 f01.txt）。' +
      '一次 write 调用只创建一个文件，不要用 bash，不要合并。完成后回复创建了多少个文件。',
  )
  const stressSeconds = Math.round((Date.now() - stressStart) / 1000)
  const steps11 = await turnSteps()
  assert(steps11.length >= 20, `turn11 工具步骤应 ≥20，实际 ${steps11.length}`)
  let stressFiles = 0
  for (let i = 1; i <= 20; i += 1) {
    const name = `f${String(i).padStart(2, '0')}.txt`
    const path = join(project, 'stress', name)
    if (existsSync(path) && readFileSync(path, 'utf8').trim() === name) stressFiles += 1
  }
  assert(stressFiles === 20, `turn11 应创建 20 个内容正确的文件，实际 ${stressFiles}`)
  // UI must stay usable: step timeline rendered, change cards present.
  const renderedSteps = await page.locator('.step-item').count()
  assert(renderedSteps >= 20, `turn11 步骤时间线应渲染 ≥20 项，实际 ${renderedSteps}`)
  const changeCards = await page.locator('.change-item').count()
  assert(changeCards >= 20, `turn11 改动卡应 ≥20 个文件，实际 ${changeCards}`)
  results['turn11_stress'] = { steps: steps11.length, files: stressFiles, seconds: stressSeconds }

  // --- multi-session: create, switch, isolate, switch back ------------------
  const sessionsBefore = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    title: string
  }>
  const firstSession = sessionsBefore.find((s) => s.id === 'default')
  assert(firstSession, '默认会话应存在（迁移）')
  assert(firstSession.title.includes('你是谁'), '首轮后默认会话应自动改名')

  // Create through the UI so the sidebar list and selection stay in sync.
  await page
    .locator('section.projects')
    .filter({ hasText: '会话' })
    .getByRole('button', { name: '+' })
    .click()
  await page.getByRole('button', { name: '新会话' }).waitFor({ timeout: 15_000 })
  await page.getByText('发一条消息开始。').waitFor({ timeout: 15_000 })
  const sessionsAfter = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  const created = sessionsAfter.find((s) => s.id !== 'default')
  assert(created, '新建会话应出现在索引中')

  const t6 = await sendAndWait('turn6_new_session', '只回复两个字：收到')
  assert(t6.includes('收到'), '新会话首轮回复异常')

  // A two-char reply must not be widened by the copy footer: bubble width
  // tracks the text only, and copy still sits at the bottom-right.
  const shortBubble = (await page.evaluate(`(() => {
    const arts = document.querySelectorAll('.message')
    const art = arts[arts.length - 1]
    const a = art.getBoundingClientRect()
    const t = art.querySelector('.message-text').getBoundingClientRect()
    const b = art.querySelector('.message-copy').getBoundingClientRect()
    return {
      articleW: a.width,
      textW: t.width,
      minWidth: parseFloat(getComputedStyle(art).minWidth) || 0,
      rightGap: a.right - b.right,
      bottomGap: a.bottom - b.bottom,
    }
  })()`)) as {
    articleW: number
    textW: number
    minWidth: number
    rightGap: number
    bottomGap: number
  }
  assert(
    shortBubble.articleW >= shortBubble.minWidth &&
      shortBubble.articleW <= Math.max(shortBubble.textW + 30, shortBubble.minWidth) + 1,
    `短消息气泡应贴字或停在最小宽度下限: ${JSON.stringify(shortBubble)}`,
  )
  assert(
    shortBubble.rightGap >= 0 && shortBubble.rightGap <= 20 && shortBubble.bottomGap >= 0 && shortBubble.bottomGap <= 20,
    `短气泡复制按钮应在右下角: ${JSON.stringify(shortBubble)}`,
  )
  results['short_bubble'] = shortBubble

  // --- Turn 9: Esc stops a streaming run -------------------------------------
  // sleep 15 guarantees a long streaming window so Esc lands mid-run
  // deterministically (a fast prose reply could finish before the stop).
  await page.fill('textarea', '先用 bash 工具执行 sleep 15，结束后只回复两个字：完成')
  await page.getByRole('button', { name: '发送' }).click()
  try {
    await page.waitForFunction(
      () => document.querySelector('.chat')?.getAttribute('data-state')?.includes(':streaming'),
      undefined,
      { timeout: 30_000 },
    )
  } catch {
    const dump = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? 'no-chat',
    )
    throw new Error(`turn9 未进入 streaming，现场 state=${dump}`)
  }
  await page.keyboard.press('Escape')
  try {
    await page.waitForFunction(
      () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':stopped'),
      undefined,
      { timeout: 30_000 },
    )
  } catch {
    const dump = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? 'no-chat',
    )
    throw new Error(`turn9 Esc 后未 stopped，现场 state=${dump}`)
  }
  results['turn9_esc_stop'] = { stopped: true }

  // --- Retry the stopped turn via its 重试 button -----------------------------
  await page.getByRole('button', { name: '重试' }).click()
  await page.waitForFunction(
    () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':done'),
    undefined,
    { timeout: TURN_TIMEOUT },
  )
  const retried = await lastAssistantText()
  assert(retried.trim().length > 0, '重试后回复为空')
  results['turn9_retry'] = { retried: true }

  // Switch back via the sidebar; the old history must be restored.
  await page
    .locator('section.projects')
    .filter({ hasText: '会话' })
    .getByRole('button', { name: firstSession.title })
    .click()
  await page.waitForFunction(
    () => document.querySelectorAll('.message.assistant').length >= 5,
    undefined,
    { timeout: 15_000 },
  )
  const restoredText = await page.evaluate(
    () => document.querySelector('.messages')?.textContent ?? '',
  )
  assert(restoredText.includes('3.2.1'), '切回后会话历史未恢复')

  // History persistence is async relative to the UI state flip; poll until
  // the expected shape lands instead of reading once and racing the flush.
  await page.waitForFunction(
    `(async () => {
      const h = await window.nioma.session.history(${JSON.stringify(created.id)})
      return h.length === 3 &&
        h.filter((t) => t.status === 'done').length === 2 &&
        h.some((t) => t.status === 'stopped')
    })()`,
    undefined,
    { timeout: 15_000 },
  )
  const newHistory = (await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(created.id)})`,
  )) as Array<{ status: string }>
  assert(newHistory.length === 3, `新会话历史应独立为 3 轮，实际 ${newHistory.length}`)
  assert(
    newHistory.filter((t) => t.status === 'done').length === 2 &&
      newHistory.some((t) => t.status === 'stopped'),
    `新会话历史应为 done/stopped/done（含重试），实际 ${JSON.stringify(newHistory.map((t) => t.status))}`,
  )
  results['multi_session'] = { sessions: 2, isolated: true, restored: true }

  // Composer must stay pinned inside the viewport with long history:
  // messages scroll internally and the outer container must not scroll,
  // otherwise the composer gets pushed below the fold ("被顶出屏幕").
  const layout = (await page.evaluate(`(() => {
    const box = document.querySelector('.composer')?.getBoundingClientRect()
    const messages = document.querySelector('.messages')
    const content = document.querySelector('.content')
    const geo = (sel) => {
      const el = document.querySelector(sel)
      if (!el) return null
      const r = el.getBoundingClientRect()
      const cs = getComputedStyle(el)
      return { top: r.top, height: r.height, cssHeight: cs.height, rows: cs.gridTemplateRows }
    }
    return {
      composerTop: box ? box.top : -1,
      composerBottom: box ? box.bottom : -1,
      viewport: window.innerHeight,
      messagesOverflows: messages ? messages.scrollHeight > messages.clientHeight : false,
      contentScrollTop: content ? content.scrollTop : -1,
      chain: ['.app', '.content', '.workspace', '.chat', '.chat-header', '.messages', '.composer'].map(geo),
    }
  })()`)) as {
    composerTop: number
    composerBottom: number
    viewport: number
    messagesOverflows: boolean
    contentScrollTop: number
    chain: unknown
  }
  assert(
    layout.composerTop >= 0 && layout.composerBottom <= layout.viewport,
    `输入框被顶出屏幕: ${JSON.stringify(layout)}`,
  )
  assert(layout.messagesOverflows, '长历史应在消息区内部滚动')
  assert(layout.contentScrollTop === 0, '外层容器不应滚动，否则 composer 会被顶飞')
  results['composer_pinned'] = layout

  // Conversation content must stay copyable: double-clicking a message body
  // has to select a word (chrome selection stays empty, covered by smoke).
  // Use the last message: auto-scroll keeps it visible.
  const textLocator = page.locator('.message-text').last()
  // Center it explicitly: partial visibility at the scroll edge would make
  // the double-click land on the chrome header instead of the message body.
  await page.evaluate(() => {
    const nodes = document.querySelectorAll('.message-text')
    nodes[nodes.length - 1]?.scrollIntoView({ block: 'center' })
  })
  const textBox = await textLocator.boundingBox()
  assert(textBox, '消息内容不可见，无法验证拖选')
  await textLocator.dblclick()
  const contentSelection = (await page.evaluate('window.getSelection()?.toString() ?? ""')) as string
  if (contentSelection.trim().length === 0) {
    const dump = await page.evaluate(`(() => {
      const geo = (sel) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { top: r.top, height: r.height, client: el.clientHeight, scroll: el.scrollHeight, scrollTop: el.scrollTop }
      }
      return {
        messages: geo('.messages'),
        chat: geo('.chat'),
        workspace: geo('.workspace'),
        content: geo('.content'),
        composer: geo('.composer'),
        userSelect: getComputedStyle(document.querySelectorAll('.message-text')[document.querySelectorAll('.message-text').length - 1]).userSelect,
      }
    })()`)
    throw new Error(`消息内容应可拖选复制: ${JSON.stringify(dump)} box=${JSON.stringify(textBox)}`)
  }
  await page.evaluate('window.getSelection()?.removeAllRanges()')
  results['selection'] = { contentCopied: true, chars: contentSelection.length }

  // Quick copy: the per-message button must write the exact text to the OS
  // clipboard (verified with pbpaste, not just the UI feedback label).
  const lastText = (await page.locator('.message-text').last().textContent()) ?? ''
  await page.locator('.message').last().getByRole('button', { name: '复制', exact: true }).click()
  await page
    .locator('.message')
    .last()
    .getByRole('button', { name: '已复制' })
    .waitFor({ timeout: 5_000 })
  const clipAssistant = execSync('pbpaste', { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
  assert(clipAssistant === lastText, `剪贴板应与 AI 消息全文一致: ${clipAssistant.slice(0, 40)}`)
  const userText = (await page.locator('.message.user .message-text').first().textContent()) ?? ''
  await page
    .locator('.message.user')
    .first()
    .getByRole('button', { name: '复制', exact: true })
    .click()
  await page
    .locator('.message.user')
    .first()
    .getByRole('button', { name: '已复制' })
    .waitFor({ timeout: 5_000 })
  const clipUser = execSync('pbpaste', { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
  assert(clipUser === userText, `剪贴板应与用户消息全文一致: ${clipUser.slice(0, 40)}`)
  results['copy'] = { assistant: true, user: true }

  // The copy button must sit at the bubble's bottom-right corner.
  const copyGeo = (await page.evaluate(`(() => {
    const arts = document.querySelectorAll('.message')
    const art = arts[arts.length - 1]
    const btn = art.querySelector('.message-copy')
    const a = art.getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    return { rightGap: a.right - b.right, bottomGap: a.bottom - b.bottom }
  })()`)) as { rightGap: number; bottomGap: number }
  assert(
    copyGeo.rightGap >= 0 && copyGeo.rightGap <= 20 && copyGeo.bottomGap >= 0 && copyGeo.bottomGap <= 20,
    `复制按钮应在气泡右下角: ${JSON.stringify(copyGeo)}`,
  )
  results['copy_position'] = copyGeo

  // --- chat mode: pure conversation, no tools, isolated session list -------
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByText('Chat 会话').waitFor({ timeout: 15_000 })
  await page.getByText('纯对话，不执行文件与命令').waitFor({ timeout: 15_000 })
  if ((await page.locator('.file-panel').count()) !== 0) {
    throw new Error('Chat 模式不应显示文件面板')
  }
  // Zero chat sessions: the first send must auto-create one (no "+" needed),
  // and the optimistic messages must survive the session-switch reset.
  const chatBeforeSend = (await page.evaluate('window.nioma.session.list()')) as Array<{
    mode: string
  }>
  assert(
    chatBeforeSend.every((s) => s.mode !== 'chat'),
    '进入 Chat 时应尚无 Chat 会话',
  )
  const tChat = await sendAndWait('turn12_chat_mode', 'chat模式自检：回复 OK')
  assert(tChat.includes('OK'), 'Chat 模式首轮回复异常')
  const chatSteps = await turnSteps()
  assert(chatSteps.length === 0, `Chat 模式不应产生工具步骤: ${JSON.stringify(chatSteps)}`)
  const chatVisible = await page
    .locator('section.projects')
    .filter({ hasText: 'Chat 会话' })
    .locator('.project-name')
    .allTextContents()
  assert(chatVisible.length === 1, `Chat 列表应只有 1 个会话: ${JSON.stringify(chatVisible)}`)
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('Agent 会话').waitFor({ timeout: 15_000 })
  const agentVisible = await page
    .locator('section.projects')
    .filter({ hasText: 'Agent 会话' })
    .locator('.project-name')
    .allTextContents()
  assert(agentVisible.length === 2, `Agent 列表应保留 2 个会话: ${JSON.stringify(agentVisible)}`)
  assert(
    !agentVisible.some((title) => title.includes('chat模式自检')),
    'Agent 列表不应混入 Chat 会话',
  )
  results['chat_mode'] = {
    steps: chatSteps.length,
    chatSessions: chatVisible.length,
    agentSessions: agentVisible.length,
  }

  // --- history persistence --------------------------------------------------
  // Nine model turns in the first session (revert is a UI action, not a chat turn).
  const history = (await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(firstSession.id)})`,
  )) as Array<{ status: string }>
  assert(history.length === 9, `历史应为 9 轮，实际 ${history.length}`)
  assert(history.every((t) => t.status === 'done'), '历史中存在非 done 轮次')
  results['history'] = { turns: history.length }

  console.log(JSON.stringify(results, null, 1))
  console.log('e2e: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
  // Safety net: if the sandbox ever failed open, do not leave residue.
  rmSync('/Users/Shared/nioma-e2e-sbx.txt', { force: true })
}