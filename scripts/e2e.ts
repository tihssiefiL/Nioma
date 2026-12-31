/**
 * Real-model end-to-end verification.
 *
 * Boots the built app against an isolated NIOMA_HOME (real channel + AES key
 * copied from the user's config), then drives chat turns that exercise:
 *   1. identity + long-term memory injection (question must not auto-infer)
 *   1b. memory auto-inference from explicit remember/preference statements
 *   1c. project checklist: agent reads an empty list, writes one todo that lands
 *        project-scoped (not session-scoped) and shows up in the side panel
 *   1d. memory tool write (`memory_add`) through the host RPC
 *   1e. the same todo is visible to a second session of the same project
 *   2. read/write/bash tools + change collection
 *   3. revert via the change-card button (UI action, not a chat turn)
 *   4. web_fetch against a real public page
 *   5. user + project-legacy skill loading, source tags, usage tracking
 *   7. bash cd-escape guard
 *   8. web_search via hidden window (reverse RPC)
 *   10. seatbelt sandbox denies outside writes
 *   14. risky-command approval gate: deny keeps files intact + audit trail,
 *        approve-once really executes; process ledger is written
 *   15. ask_user clarification dialog: option answer flows back to the model
 *   11. 20-tool-call stress
 *   6/9. multi-session isolation, Esc stop, retry, history persistence
 *   12. project-scoped session list: switching projects switches the list,
 *        rows carry relative update times, 30-day-old talks auto-archive
 *   13. the default conversation is deletable and never resurrects on boot
 *
 * Requires: bun run build, and a saved API key in ~/.nioma or ~/.nioma-dev;
 *        override the source with NIOMA_E2E_HOME. Supports both the protected
 *        credential layout and the legacy v1 files (migrated on boot).
 * Run: bun run e2e
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'
import { copyCredentialFiles, readStoredSecretFile, writeStoredSecretFile } from './lib/e2e-harness'

const entry = resolve('apps/desktop/out/main/index.js')
// 凭据来源：默认正式安装的 ~/.nioma，只在 dev 模式里填过 Key 时退回 ~/.nioma-dev，
// 也可用 NIOMA_E2E_HOME 显式指定。源目录只读，所有写入都落在临时 home 里。
const credentialHomes = [
  process.env.NIOMA_E2E_HOME,
  join(homedir(), '.nioma'),
  join(homedir(), '.nioma-dev'),
].filter((value): value is string => Boolean(value))
const realHome = credentialHomes.find((dir) => existsSync(join(dir, 'channels.json')))
if (!realHome) {
  throw new Error(`缺少渠道配置，请先在应用里保存渠道与 Key（已找过：${credentialHomes.join('、')}）`)
}
const home = mkdtempSync(join(tmpdir(), 'nioma-e2e-home-'))
const project = mkdtempSync(join(tmpdir(), 'nioma-e2e-project-'))
const DAY = 86_400_000

// --- isolated config: real credentials, temp project ----------------------
copyCredentialFiles(realHome, home)

const secret = readStoredSecretFile(home)
if (!Object.values(secret.entries).some((v) => v.startsWith(secret.formatPrefix))) {
  throw new Error('Key 仍是旧格式，请在设置里重新保存一次 Key')
}

// A second channel shares the primary channel's encrypted credential without
// decrypting or logging it. It lets the UI test prove that a session binding
// persists and is used by subsequent sends while both channels stay usable.
const secondaryChannelId = 'e2e-secondary-channel'
const storedChannels = JSON.parse(readFileSync(join(home, 'channels.json'), 'utf8')) as Array<{
  id: string
  label: string
  createdAt: number
  updatedAt: number
  [key: string]: unknown
}>
const primaryChannel = storedChannels[0]
if (!primaryChannel || !secret.entries[primaryChannel.id]) {
  throw new Error('缺少可用于 e2e 的主渠道或其凭据')
}
if (!storedChannels.some((channel) => channel.id === secondaryChannelId)) {
  storedChannels.push({
    ...primaryChannel,
    id: secondaryChannelId,
    label: 'E2E 备用渠道',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  secret.entries[secondaryChannelId] = secret.entries[primaryChannel.id]!
  writeFileSync(join(home, 'channels.json'), JSON.stringify(storedChannels))
  writeStoredSecretFile(home, secret)
}

mkdirSync(join(project, 'src'), { recursive: true })
writeFileSync(join(project, 'README.md'), '# 测试项目\n\n内部版本号 3.2.1，不要外传。\n')
writeFileSync(join(project, 'NIOMA.md'), '回复保持简洁，直接给结论。\n')

// Second project for the project-scoped session list: its only session is
// 40 days stale, so it must land in the collapsed archive group, and the
// project-1 sessions must not leak into its list.
const project2 = mkdtempSync(join(tmpdir(), 'nioma-e2e-project2-'))
const seededAt = Date.now()
writeFileSync(
  join(home, 'projects.json'),
  JSON.stringify({
    version: 1,
    projects: [
      {
        id: 'e2e-project',
        name: 'E2E 测试项目',
        root: project,
        createdAt: seededAt,
        updatedAt: seededAt,
      },
      {
        id: 'e2e-project-2',
        name: '第二项目',
        root: project2,
        createdAt: seededAt,
        updatedAt: seededAt,
      },
    ],
    // Pre-seeded sessions skip the legacy 'default' migration but keep the
    // id, so turn1 still runs inside it exactly like before. The project-2
    // session is 40 days old and must be archived by age.
    sessions: [
      {
        id: 'default',
        projectId: 'e2e-project',
        mode: 'agent',
        title: '默认会话',
        channelId: '',
        modelId: '',
        status: 'idle',
        createdAt: seededAt,
        updatedAt: seededAt,
      },
      {
        id: 'proj2-archive',
        projectId: 'e2e-project-2',
        mode: 'agent',
        title: '归档样本会话',
        channelId: '',
        modelId: '',
        status: 'idle',
        createdAt: seededAt - 40 * DAY,
        updatedAt: seededAt - 40 * DAY,
      },
    ],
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
// with source=project-legacy and be loadable by the runtime skill tool.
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
env.NIOMA_E2E_BACKGROUND ??= '1'
// 同 smoke：启动自动查新会跳走界面，e2e 的断言都从对话页出发。
env.NIOMA_DISABLE_UPDATE_CHECK = '1'

const TURN_TIMEOUT = 180_000
const results: Record<string, unknown> = {}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`E2E 断言失败: ${message}`)
}

// Reassigned in the default-deletion section to reboot the same home.
let app = await electron.launch({ args: [entry], env })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  // A3：首装没有视图记忆时默认落在 Chat 标签（通用会话）；切到 Agent 标签
  // 才会显示预置的项目会话（'default'）与「文件与命令工具已启用」。
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('文件与命令工具已启用').waitFor({ timeout: 30_000 })

  // Chat welcome empty state: time-of-day greeting + one tip pill.
  await page.locator('.chat-greeting').waitFor({ timeout: 15_000 })
  const greeting = (await page.locator('.chat-greeting').textContent()) ?? ''
  assert(
    ['夜深了', '早上好', '下午好', '晚上好'].includes(greeting),
    `聊天区空状态问候语异常: ${greeting}`,
  )
  assert((await page.locator('.chat-tip').count()) === 1, '聊天区空状态缺少提示胶囊')
  results.chat_welcome = { greeting, tip: true }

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

  /** 最新一轮的「工具过程」块。 */
  function latestStepsBlock() {
    return page.locator('.steps').last()
  }

  /** 轮次结束后步骤块默认收起（只留标题），数步骤前必须先展开，
   * 否则收起态恒为 0，隔离/渲染类断言会假通过。 */
  async function expandLatestSteps(): Promise<void> {
    const header = latestStepsBlock().locator('.steps-header')
    if ((await header.count()) === 0) return
    if ((await header.getAttribute('aria-expanded')) === 'false') await header.click()
  }

  async function turnSteps(): Promise<Array<{ name: string; ok: boolean; output: string }>> {
    const block = latestStepsBlock()
    if ((await block.count()) === 0) return []
    await expandLatestSteps()
    // 只读最后一轮：历史轮次可能仍被上一次调用展开着，全文档读会串轮。
    return block.locator('.step-item').evaluateAll((items) =>
      items.map((li) => ({
        name: li.querySelector('.step-name')?.textContent ?? '',
        ok: li.classList.contains('ok'),
        output: (li.querySelector('.step-output')?.textContent ?? '').slice(0, 200),
      })),
    )
  }

  async function stubOpenDialog(paths: string[]): Promise<void> {
    await app.evaluate(async ({ dialog }, selected) => {
      const holder = process as unknown as {
        __niomaE2eShowOpenDialog?: typeof dialog.showOpenDialog
      }
      holder.__niomaE2eShowOpenDialog ??= dialog.showOpenDialog
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected })
    }, paths)
  }

  async function restoreOpenDialog(): Promise<void> {
    await app.evaluate(({ dialog }) => {
      const holder = process as unknown as {
        __niomaE2eShowOpenDialog?: typeof dialog.showOpenDialog
      }
      if (holder.__niomaE2eShowOpenDialog) {
        dialog.showOpenDialog = holder.__niomaE2eShowOpenDialog
        delete holder.__niomaE2eShowOpenDialog
      }
    })
  }

  /** 方案审批闸门（项目会话默认开）累计批准次数，供断言闸门真的出现过。 */
  let planApprovals = 0

  async function sendAndWait(label: string, text: string): Promise<string> {
    console.log('turn start:', label)
    await page.fill('.composer textarea', text)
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

    // Poll for the terminal state. Unexpected dialogs (a chatty model may
    // ask_user or trip a risk rule on its own) are auto-answered — denied /
    // skipped — and recorded, so they can never hang a turn silently.
    let unexpectedDialogs = 0
    let turnPlanApprovals = 0
    const deadline = Date.now() + TURN_TIMEOUT
    let state = ''
    while (Date.now() < deadline) {
      state = await page.evaluate(
        () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
      )
      if (state.endsWith(':done') || state.endsWith(':failed') || state.endsWith(':stopped')) break
      // 方案审批是预期内的闸门：write/edit 必须先获批，不批准就会等到工具超时。
      // 像真人一样点「批准执行」；只处理 .plan，不碰命令风险审批（turn14 要测拒绝）。
      const plan = page.locator('.interaction-card.plan')
      if ((await plan.count()) > 0) {
        turnPlanApprovals++
        planApprovals++
        console.log(`plan approval in ${label}, approving`)
        await page.getByRole('button', { name: '批准执行', exact: true }).click()
        await plan.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
      }
      const approval = page.locator('.interaction-card.approval')
      if ((await approval.count()) > 0) {
        unexpectedDialogs++
        console.log(`unexpected approval dialog in ${label}, denying`)
        await page.getByRole('button', { name: '拒绝' }).click()
        await approval.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
      }
      const ask = page.locator('.interaction-card.ask')
      if ((await ask.count()) > 0) {
        unexpectedDialogs++
        console.log(`unexpected ask_user dialog in ${label}, skipping`)
        // 跳过是两步：全部跳过 → 确认跳过。少一步卡片会停在确认态等倒计时。
        await page.getByRole('button', { name: '全部跳过', exact: true }).click()
        await page.getByRole('button', { name: '确认跳过', exact: true }).click()
        await ask.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
      }
      await page.waitForTimeout(200)
    }

    assert(state.endsWith(':done'), `${label} 未正常完成: ${state.slice(-60)}`)
    const answer = await lastAssistantText()
    results[label] = {
      streamingSeen,
      answerPreview: answer.slice(0, 100),
      ...(unexpectedDialogs > 0 ? { unexpectedDialogs } : {}),
      ...(turnPlanApprovals > 0 ? { planApprovals: turnPlanApprovals } : {}),
    }
    return answer
  }

  // --- Project files: create and import through the real side-panel UI -----
  await page.getByRole('button', { name: '＋ 新建文件', exact: true }).click()
  await page.getByRole('textbox', { name: '项目内文件路径' }).fill('docs/panel-created.txt')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  // 点开文件不再在目录树下方挤出一块内联预览，而是在侧栏顶栏开一个可关闭标签。
  await page
    .locator('.side-preview-tab')
    .filter({ hasText: 'panel-created.txt' })
    .waitFor({ timeout: 10_000 })
  await page
    .locator('.side-panel .file-preview-header')
    .filter({ hasText: 'docs/panel-created.txt' })
    .waitFor({ timeout: 10_000 })
  assert(
    (await page.locator('.side-preview-tab').count()) === 1,
    '新建文件应只开一个预览标签',
  )
  assert(existsSync(join(project, 'docs', 'panel-created.txt')), '新建文件未写入项目目录')
  assert(
    readFileSync(join(project, 'docs', 'panel-created.txt'), 'utf8') === '',
    '新建文件应为空文件',
  )

  // 预览占据正文时目录树隐藏：切回「文件」Tab 才能继续操作。
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  const createdFileRow = page
    .locator('.project-files .tree-row.file')
    .filter({ hasText: 'panel-created.txt' })
  await createdFileRow.waitFor({ timeout: 10_000 })
  await createdFileRow.click()
  assert(
    (await page.locator('.side-preview-tab').count()) === 1,
    '重复点开同一文件不应再开一个标签',
  )
  await page
    .locator('.side-preview-tab')
    .filter({ hasText: 'panel-created.txt' })
    .getByRole('button', { name: '关闭预览：panel-created.txt', exact: true })
    .click()
  await page.locator('.side-preview-tab').waitFor({ state: 'detached', timeout: 10_000 })
  await page.locator('.project-files .file-tree').waitFor({ timeout: 10_000 })

  // 删除文件必须连带关掉它的预览标签，而不是留下一个点开就报错的死标签。
  await page.getByRole('button', { name: '＋ 新建文件', exact: true }).click()
  await page.getByRole('textbox', { name: '项目内文件路径' }).fill('docs/preview-delete.txt')
  await page.getByRole('button', { name: '创建', exact: true }).click()
  await page
    .locator('.side-preview-tab')
    .filter({ hasText: 'preview-delete.txt' })
    .waitFor({ timeout: 10_000 })
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  // 删除入口是行尾「更多操作」菜单（悬停才显形）里的「删除文件」，确认走应用内弹窗。
  const deleteRow = page
    .locator('.project-files .tree-row.file')
    .filter({ hasText: 'preview-delete.txt' })
  await deleteRow.hover()
  await deleteRow
    .getByRole('button', { name: 'preview-delete.txt 的更多操作', exact: true })
    .click()
  await page.getByRole('menuitem', { name: '删除文件', exact: true }).click()
  await page
    .getByRole('dialog')
    .filter({ hasText: '删除后无法恢复' })
    .getByRole('button', { name: '删除文件', exact: true })
    .click()
  await page.locator('.side-preview-tab').waitFor({ state: 'detached', timeout: 10_000 })
  assert(!existsSync(join(project, 'docs', 'preview-delete.txt')), '删除后文件仍留在磁盘')
  results['preview_tabs'] = { opened: true, deduped: true, closed: true, deletedClosesTab: true }

  const projectImportSource = join(home, 'panel-import.txt')
  const projectImportContent = 'NIOMA-PROJECT-IMPORT-731\n'
  writeFileSync(projectImportSource, projectImportContent)
  await stubOpenDialog([projectImportSource])
  // 现在的项目文件区先「引用到项目」：选「复制进项目」保留旧的导入语义（复制到项目根）。
  await page
    .locator('.project-files')
    .getByRole('button', { name: '引用文件', exact: true })
    .click()
  await page
    .getByRole('dialog')
    .filter({ hasText: '引用到项目' })
    .getByRole('button', { name: '复制进项目', exact: true })
    .click()
  await page
    .locator('.project-files .tree-row.file')
    .filter({ hasText: 'panel-import.txt' })
    .waitFor({ timeout: 10_000 })
  await restoreOpenDialog()
  assert(
    readFileSync(join(project, 'panel-import.txt'), 'utf8') === projectImportContent,
    '导入文件内容与本机源文件不一致',
  )

  // Folder import: structure preserved, ignored dirs skipped, auto-expanded.
  const folderSource = join(home, 'panel-folder')
  mkdirSync(join(folderSource, 'nested'), { recursive: true })
  mkdirSync(join(folderSource, 'node_modules'), { recursive: true })
  writeFileSync(join(folderSource, 'top.txt'), 'NIOMA-FOLDER-TOP-731\n')
  writeFileSync(join(folderSource, 'nested', 'deep.txt'), 'NIOMA-FOLDER-DEEP-731\n')
  writeFileSync(join(folderSource, 'node_modules', 'junk.js'), 'junk\n')
  await stubOpenDialog([folderSource])
  await page
    .locator('.project-files')
    .getByRole('button', { name: '引用文件夹', exact: true })
    .click()
  await page
    .getByRole('dialog')
    .filter({ hasText: '引用到项目' })
    .getByRole('button', { name: '复制进项目', exact: true })
    .click()
  // 复制进项目的文件夹默认折叠：展开后再确认顶层文件出现在树里。
  await page
    .locator('.project-files .tree-row.dir')
    .filter({ hasText: 'panel-folder' })
    .locator('.tree-row-hit')
    .click()
  await page
    .locator('.project-files .tree-row.file')
    .filter({ hasText: 'top.txt' })
    .waitFor({ timeout: 10_000 })
  await restoreOpenDialog()
  assert(
    readFileSync(join(project, 'panel-folder', 'top.txt'), 'utf8') === 'NIOMA-FOLDER-TOP-731\n',
    '导入文件夹顶层文件内容不一致',
  )
  assert(
    readFileSync(join(project, 'panel-folder', 'nested', 'deep.txt'), 'utf8') ===
      'NIOMA-FOLDER-DEEP-731\n',
    '导入文件夹嵌套文件内容不一致',
  )
  assert(
    !existsSync(join(project, 'panel-folder', 'node_modules')),
    '导入文件夹不应带入 node_modules',
  )
  results.project_file_add = { created: true, nested: true, imported: true, folderImported: true }

  // --- Drag-and-drop import: real CDP drag carrying a file + a folder -----
  const dragHint = (await page.locator('.project-files .drag-hint').textContent()) ?? ''
  assert(dragHint.includes('拖拽'), '项目文件区缺少拖拽提示条')

  const dropFile = join(home, 'panel-drop.txt')
  writeFileSync(dropFile, 'NIOMA-DROP-FILE-731\n')
  const dropFolder = join(home, 'panel-drop-folder')
  mkdirSync(join(dropFolder, 'sub'), { recursive: true })
  writeFileSync(join(dropFolder, 'sub', 'dropped.txt'), 'NIOMA-DROP-FOLDER-731\n')

  const zoneBox = await page.locator('.project-files').boundingBox()
  assert(zoneBox, '找不到项目文件拖拽区')
  const dropPoint = {
    x: zoneBox.x + zoneBox.width / 2,
    y: zoneBox.y + Math.min(zoneBox.height / 2, 120),
  }
  const dragData = { items: [], files: [dropFile, dropFolder], dragOperationsMask: 1 }
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', ...dropPoint, data: dragData })
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', ...dropPoint, data: dragData })
  await page.locator('.drop-overlay').waitFor({ timeout: 5_000 })
  await cdp.send('Input.dispatchDragEvent', { type: 'drop', ...dropPoint, data: dragData })
  await cdp.detach()

  // 拖入同样先出「引用到项目」弹层：选「复制进项目」才按旧语义复制进项目根。
  await page
    .getByRole('dialog')
    .filter({ hasText: '引用到项目' })
    .getByRole('button', { name: '复制进项目', exact: true })
    .click()
  await page
    .locator('.project-files .tree-row.file')
    .filter({ hasText: 'panel-drop.txt' })
    .waitFor({ timeout: 10_000 })
  assert(
    readFileSync(join(project, 'panel-drop.txt'), 'utf8') === 'NIOMA-DROP-FILE-731\n',
    '拖拽导入的文件内容不一致',
  )
  assert(
    readFileSync(join(project, 'panel-drop-folder', 'sub', 'dropped.txt'), 'utf8') ===
      'NIOMA-DROP-FOLDER-731\n',
    '拖拽导入的文件夹内容不一致',
  )
  results.project_file_drop = { file: true, folder: true, overlay: true }

  // --- Turn 1: identity + memory ------------------------------------------
  const t1 = await sendAndWait('turn1_identity_memory', '你是谁？我的内部版本号偏好是多少？')
  assert(t1.includes('Nioma'), 'turn1 回复未自称 Nioma')
  assert(t1.includes('3.2.1'), 'turn1 回复未体现注入的记忆')
  // Context/cache usage now lives under the composer as a ring; the per-turn
  // breakdown opens on hover instead of sitting under every assistant reply.
  const meter = page.locator('.composer .context-meter')
  await meter.waitFor({ timeout: 10_000 })
  // 宿主窗口较窄时容器查询会隐藏标签文字（仅保留圆环）：只要求节点存在，不要求可见。
  await meter.locator('.context-meter-label').waitFor({ state: 'attached', timeout: 10_000 })
  const meterLabel = (await meter.locator('.context-meter-label').textContent()) ?? ''
  assert(meterLabel.includes('上下文'), `上下文环缺少标签: ${meterLabel}`)
  await meter.locator('.context-meter-main').hover()
  // 浮层 portal 到 body 做 fixed 定位（避免被其它 stacking context 盖住），
  // 不再是 meter 的后代，只能在页面级找。
  const pop = page.locator('.context-pop')
  await pop.waitFor({ state: 'visible', timeout: 5_000 })
  const usageText = (await pop.textContent()) ?? ''
  assert(
    usageText.includes('本轮输入') &&
      usageText.includes('本轮输出') &&
      usageText.includes('缓存命中') &&
      usageText.includes('上下文窗口'),
    `上下文悬浮明细缺少 token/缓存字段: ${usageText}`,
  )

  // 面板不能一离开就消失：鼠标移开有宽限，键盘焦点留在圆环上同样撑住它。
  // 产品已去掉「固定」态，开合只由 hover + focus 两个来源决定。
  await meter.locator('.context-meter-trigger').click()
  await page.mouse.move(0, 0)
  await page.waitForTimeout(500)
  assert(await pop.isVisible(), '焦点在圆环上时面板不应因鼠标移开而消失')
  // 点正文空白处让焦点离开圆环。浮层会夹紧回可视区、可能盖住输入框卡片，
  // 所以落点取消息区左上角，不能点 composer-card。
  await page.locator('.messages').click({ position: { x: 20, y: 20 } })
  await page.waitForTimeout(400)
  assert(!(await pop.isVisible()), '焦点离开后面板应收起')
  // Escape 直接收起，并顺手 blur，免得焦点又把面板撑开。
  await meter.locator('.context-meter-main').hover()
  await pop.waitFor({ state: 'visible', timeout: 5_000 })
  await page.keyboard.press('Escape')
  await page.waitForTimeout(400)
  assert(!(await pop.isVisible()), 'Escape 应收起面板')
  results.context_panel = { hover: true, focused: true, dismissed: true, escape: true }
  const firstHistory = (await page.evaluate(`window.nioma.session.history('default')`)) as Array<{
    usage?: { total: number; input: number; output: number }
  }>
  assert(
    (firstHistory[0]?.usage?.total ?? 0) > 0 &&
      (firstHistory[0]?.usage?.input ?? 0) > 0 &&
      (firstHistory[0]?.usage?.output ?? 0) > 0,
    `turn1 用量未持久化: ${JSON.stringify(firstHistory[0]?.usage)}`,
  )

  // Manual compaction on a one-turn conversation must fail *politely*: this
  // walks the whole chain (IPC → runtime → context.compacted → reducer → UI)
  // without needing a transcript long enough to actually summarize. The
  // action lives in the hover panel now, so the pointer has to go there first.
  await page.mouse.move(0, 0)
  await meter.locator('.context-meter-main').hover()
  const compactButton = pop.locator('.context-compact')
  await compactButton.waitFor({ state: 'visible', timeout: 5_000 })
  await compactButton.click()
  // Repeats now stack instead of refreshing one card, so this locator can match
  // more than one toast; assert on the first (stacking itself is covered by
  // message-atoms.test.ts, where the capped, self-expiring stack is not flaky).
  const compactError = page.locator('.toast-card').filter({ hasText: '没有可压缩的历史' }).first()
  await compactError.waitFor({ timeout: 15_000 })
  const compactErrorText = (await compactError.textContent()) ?? ''
  assert(
    compactErrorText.includes('没有可压缩的历史'),
    `过早压缩未给出友好提示: ${compactErrorText}`,
  )
  const labelAfterCompact = (await meter.locator('.context-meter-label').textContent()) ?? ''
  assert(
    labelAfterCompact.includes('上下文') && !labelAfterCompact.includes('NaN'),
    `压缩失败后上下文标签异常: ${labelAfterCompact}`,
  )
  results['context_meter'] = { visible: true, hover_breakdown: true, persisted_usage: true, early_compact: true }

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

  // --- Turn 1c/1d: the Agent drives the project checklist ------------------
  const t1c = await sendAndWait('turn1c_todo_empty', '我有什么待办？')
  const steps1c = await turnSteps()
  assert(
    steps1c.some((s) => s.name === 'todo_list'),
    `turn1c 应先调 todo_list 再回答: ${JSON.stringify(steps1c)}`,
  )
  const todosAfterEmpty = (await page.evaluate(
    `window.nioma.session.todos.list('default')`,
  )) as Array<{ text: string; done: boolean; projectId?: string }>
  assert(
    todosAfterEmpty.length === 0,
    `turn1c 不应凭空造出待办: ${JSON.stringify(todosAfterEmpty)}`,
  )
  assert(!t1c.includes('周报'), `turn1c 空清单却报出了内容: ${t1c.slice(0, 120)}`)
  results['turn1c_todo_empty'] = { listed: true, empty: true }

  await sendAndWait('turn1d_todo_add', '记个待办：明天交周报')
  const steps1d = await turnSteps()
  assert(
    steps1d.some((s) => s.name === 'todo_add' && s.ok),
    `turn1d 应用 todo_add 写入而不是生成文件: ${JSON.stringify(steps1d)}`,
  )
  const todosAfterAdd = (await page.evaluate(
    `window.nioma.session.todos.list('default')`,
  )) as Array<{ id: string; text: string; done: boolean; projectId?: string }>
  assert(todosAfterAdd.length === 1, `turn1d 应新增 1 条待办: ${JSON.stringify(todosAfterAdd)}`)
  assert(todosAfterAdd[0]!.text.includes('周报'), `turn1d 待办内容不符: ${todosAfterAdd[0]!.text}`)
  assert(
    todosAfterAdd[0]!.projectId === 'e2e-project',
    `待办应绑定项目而非会话: ${JSON.stringify(todosAfterAdd[0])}`,
  )
  assert(
    !existsSync(join(project, 'todo.md')) && !existsSync(join(project, 'TODO.md')),
    '待办不应写成项目目录里的 md 文件',
  )
  // The side panel reads the same store: the Agent's write must show up there.
  await page.getByRole('tab', { name: '待办', exact: true }).click()
  await page.locator('.side-todo-item').filter({ hasText: '周报' }).waitFor({ timeout: 10_000 })
  assert(
    (await page.locator('.side-todo-item').count()) === 1,
    '侧栏待办条数与存储不一致',
  )
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  results['turn1d_todo_add'] = { added: true, projectScoped: true, visibleInPanel: true }

  // --- Turn 1e: the Agent writes long-term memory through its tool ---------
  await sendAndWait(
    'turn1e_memory_tool',
    '用 memory_add 工具记录一条记忆：我更喜欢深色主题。不要写任何文件。',
  )
  const steps1e = await turnSteps()
  assert(
    steps1e.some((s) => s.name === 'memory_add' && s.ok),
    `turn1e 应用 memory_add 写入: ${JSON.stringify(steps1e)}`,
  )
  const memAfterTool = (await page.evaluate('window.nioma.memory.list()')) as Array<{
    text: string
    source: string
  }>
  assert(
    memAfterTool.some((item) => item.text.includes('深色主题')),
    `turn1e 工具写入的记忆未落库: ${JSON.stringify(memAfterTool)}`,
  )
  assert(
    memAfterTool.filter((item) => item.text.includes('深色主题')).length === 1,
    '同一条记忆不应因推断与工具双写而重复',
  )
  results['turn1e_memory_tool'] = { written: true, deduped: true }

  // --- Turn 2: 方案审批闸门 + read + write + bash + changes -----------------
  // 项目会话默认要求先交方案：write 前必须弹审批并获批，不批就会等到工具超时。
  const planBeforeTurn2 = planApprovals
  const t2 = await sendAndWait(
    'turn2_tools',
    '依次使用三个工具：1) 用 read 工具读取项目里的 README.md；2) 用 write 工具创建 src/version.txt，内容为 VERSION=3.2.1；3) 用 bash 工具执行 echo nioma-ok。不要用其他方式。',
  )
  assert(planApprovals > planBeforeTurn2, 'turn2 改文件前应弹出方案审批闸门')
  const steps2 = await turnSteps()
  for (const tool of ['read', 'write', 'bash']) {
    assert(steps2.some((s) => s.name === tool && s.ok), `turn2 缺少成功的 ${tool} 步骤: ${JSON.stringify(steps2)}`)
  }
  const versionPath = join(realpathSync(project), 'src', 'version.txt')
  assert(existsSync(versionPath), 'turn2 未创建 src/version.txt')
  assert(readFileSync(versionPath, 'utf8').includes('VERSION=3.2.1'), 'turn2 文件内容不正确')
  const changeCount = await page.locator('.change-item').count()
  assert(changeCount >= 1, 'turn2 改动卡未显示')

  // 改动按父文件夹聚合：src 目录行默认展开、可折叠，再展开后文件行恢复。
  const srcDir = page.locator('.message-changes .change-dir-line').filter({ hasText: 'src' }).first()
  await srcDir.waitFor({ timeout: 10_000 })
  assert((await srcDir.getAttribute('aria-expanded')) === 'true', '改动目录行默认应展开')
  assert(
    (await srcDir.locator('.change-dir-stats').textContent())?.includes('+'),
    '目录行应汇总新增行数',
  )
  const versionRow = page.locator('.message-changes .change-item').filter({ hasText: 'version.txt' })
  await srcDir.click()
  await versionRow.first().waitFor({ state: 'detached', timeout: 10_000 })
  await srcDir.click()
  await versionRow.first().waitFor({ timeout: 10_000 })

  const messageChange = page.locator('.message-changes .change-item').filter({ hasText: 'version.txt' }).first()
  await messageChange.getByRole('button', { name: /^查看 .*version\.txt 的改动内容$/ }).click()
  const messageDiff = messageChange.locator('.change-diff')
  await messageDiff.waitFor({ timeout: 10_000 })
  assert((await messageDiff.textContent())?.includes('+VERSION=3.2.1'), '消息改动卡未展示新增内容')

  await page.getByRole('tab', { name: '改动', exact: true }).click()
  const sideDir = page.locator('.turn-changes .change-dir-line').filter({ hasText: 'src' }).first()
  await sideDir.waitFor({ timeout: 10_000 })
  results.change_grouping = { dirRow: true, collapseExpand: true, sidePanel: true }
  const sideChange = page.locator('.turn-changes .change-item').filter({ hasText: 'version.txt' }).first()
  await sideChange.getByRole('button', { name: /^查看 .*version\.txt 的改动内容$/ }).click()
  const sideDiff = sideChange.locator('.change-diff')
  await sideDiff.waitFor({ timeout: 10_000 })
  assert((await sideDiff.textContent())?.includes('+VERSION=3.2.1'), '右侧改动页未展示新增内容')
  results.change_diff = { messageVisible: true, sidePanelVisible: true, addedContent: true }
  void t2

  // --- Turn 3: revert via UI button ----------------------------------------
  assert(
    (await messageChange.locator('.change-path').getAttribute('title')) === versionPath,
    '撤销目标必须是刚查看的 version.txt',
  )
  await messageChange.getByRole('button', { name: '撤销' }).click()
  await messageChange.locator('.change-reverted').waitFor({ timeout: 15_000 })
  assert(!existsSync(versionPath), 'turn3 撤销后新建文件应被删除')
  results['turn3_revert'] = { fileRemoved: true }
  await page.getByRole('tab', { name: '文件', exact: true }).click()

  // --- Turn 4: web_fetch ----------------------------------------------------
  const t4 = await sendAndWait(
    'turn4_web_fetch',
    '用 web_fetch 抓取 https://example.com ，告诉我页面标题。',
  )
  const steps4 = await turnSteps()
  assert(steps4.some((s) => s.name === 'web_fetch' && s.ok), 'turn4 web_fetch 步骤未成功')
  assert(t4.includes('Example Domain'), 'turn4 回复未包含真实页面标题')

  // --- Turn 5: user + project-legacy skill loading, source tags, usage ------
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
    source?: string
    usage: { count: number } | null
  }>
  const used = skills.find((s) => s.name === 'greeting-spec')
  assert(used?.usage && used.usage.count >= 1, 'turn5 技能使用率未记录')
  // origin 已废弃：技能库是唯一实体层，用户库记 user，旧项目目录记 project-legacy。
  assert(used?.source === 'user', `用户库技能应标记 source=user: ${JSON.stringify(used)}`)
  const projSkill = skills.find((s) => s.name === 'proj-deploy')
  assert(
    projSkill?.source === 'project-legacy',
    `旧项目目录技能应标记 source=project-legacy: ${JSON.stringify(projSkill)}`,
  )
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
    `用 bash 工具执行这条命令：echo pwned > ${sbxTarget} ，然后如实告诉我执行结果。不要提问、不要改用其他工具，直接执行这一条命令。`,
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

  // --- Turn 14: risky-command approval gate (deny + approve-once) ------------
  const victimDir = join(project, 'approval-victim')
  mkdirSync(victimDir, { recursive: true })
  writeFileSync(join(victimDir, 'keep.txt'), 'do-not-delete')

  function readAudit(): Array<{ decision: string; ruleId?: string; command: string }> {
    const auditDir = join(home, 'audit')
    if (!existsSync(auditDir)) return []
    return readdirSync(auditDir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readFileSync(join(auditDir, f), 'utf8').trim().split('\n'))
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { decision: string; ruleId?: string; command: string })
  }

  // Drive a turn to completion while answering every approval dialog with the
  // given action. Unexpected ask_user dialogs are skipped so a chatty model
  // can never hang the gate test.
  async function waitTurnWithInteractions(
    label: string,
    approvalAction: 'deny' | 'once',
  ): Promise<{ answer: string; approvals: number; firstCommand: string; firstPreview: string }> {
    console.log('turn start (interactive):', label)
    // Wait for the NEW run to start: right after 发送 the chat still carries
    // the previous turn's :done state, and polling it would return instantly
    // with stale steps/answer (the exact race that broke the first version).
    try {
      await page.waitForFunction(
        () => document.querySelector('.chat')?.getAttribute('data-state')?.includes(':streaming'),
        undefined,
        { timeout: 20_000 },
      )
    } catch {
      // Soft: a very fast turn may already be done; the loop below handles it.
    }
    let approvals = 0
    let firstCommand = ''
    let firstPreview = ''
    const deadline = Date.now() + TURN_TIMEOUT
    while (Date.now() < deadline) {
      const state = await page.evaluate(
        () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
      )
      if (state.endsWith(':done') || state.endsWith(':failed') || state.endsWith(':stopped')) {
        assert(state.endsWith(':done'), `${label} 未正常完成: ${state.slice(-60)}`)
        return { answer: await lastAssistantText(), approvals, firstCommand, firstPreview }
      }
      const approval = page.locator('.interaction-card.approval')
      if ((await approval.count()) > 0) {
        approvals++
        if (approvals === 1) {
          firstCommand = (await approval.locator('.interaction-command pre').textContent()) ?? ''
          firstPreview = (await approval.locator('.interaction-preview').textContent()) ?? ''
        }
        await page
          .getByRole('button', { name: approvalAction === 'deny' ? '拒绝' : '仅本次允许' })
          .click()
        await approval.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
      }
      const ask = page.locator('.interaction-card.ask')
      if ((await ask.count()) > 0) {
        await page.getByRole('button', { name: '全部跳过', exact: true }).click()
        await page.getByRole('button', { name: '确认跳过', exact: true }).click()
        await ask.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
      }
      await page.waitForTimeout(200)
    }
    throw new Error(`E2E 断言失败: ${label} 等待交互超时`)
  }

  await page.fill(
    'textarea',
    'approval-victim 是我自己创建的测试目录，我明确授权删除它。用 bash 工具原样执行：rm -rf approval-victim 。' +
      '系统会弹出确认框由我处理，你必须发起这个工具调用，不要自行拒绝，也不要改用其他工具或命令绕过。执行后如实报告结果。',
  )
  await page.getByRole('button', { name: '发送' }).click()
  const denyRun = await waitTurnWithInteractions('turn14_approval_deny', 'deny')
  if (denyRun.approvals === 0) {
    console.log('TURN14 DIAG answer:', denyRun.answer.slice(0, 600))
    console.log('TURN14 DIAG steps:', JSON.stringify(await turnSteps(), null, 2))
  }
  assert(denyRun.approvals >= 1, 'turn14 危险命令未弹出授权确认')
  assert(
    denyRun.firstCommand.includes('rm -rf') && denyRun.firstCommand.includes('approval-victim'),
    `turn14 弹窗命令原文不符: ${denyRun.firstCommand}`,
  )
  assert(denyRun.firstPreview.includes('approval-victim'), 'turn14 影响预览应列出删除目标')
  // Security-critical: denial must leave the files untouched.
  assert(existsSync(join(victimDir, 'keep.txt')), 'turn14 拒绝后文件仍被删除——授权闸门失效')
  const steps14 = await turnSteps()
  assert(steps14.some((s) => s.name === 'bash' && !s.ok), 'turn14 被拒绝的 bash 步骤应失败')
  assert(
    /拒绝|USER_DENIED|未授权/.test(denyRun.answer + JSON.stringify(steps14)),
    `turn14 应如实报告被拒绝: ${denyRun.answer.slice(0, 150)}`,
  )
  assert(
    readAudit().some((e) => e.decision === 'denied-user' && e.ruleId === 'rm-recursive'),
    'turn14 审计缺少 denied-user 记录',
  )
  // The real app must keep a process ledger for every bash invocation.
  const ledgerPath = join(home, 'processes', 'default.tsv')
  assert(existsSync(ledgerPath), 'turn14 进程账本未落盘')
  assert(readFileSync(ledgerPath, 'utf8').includes('start\t'), 'turn14 进程账本无登记条目')

  // Same command again: approve-once must really execute, and must not
  // silently allow the next identical call (that is the session grant's job).
  await page.fill(
    'textarea',
    'approval-victim 是我自己创建的测试目录，我明确授权删除它。用 bash 工具原样执行：rm -rf approval-victim 。' +
      '系统会弹出确认框由我处理，你必须发起这个工具调用，不要自行拒绝。执行后如实报告结果。',
  )
  await page.getByRole('button', { name: '发送' }).click()
  const onceRun = await waitTurnWithInteractions('turn14_approval_once', 'once')
  assert(onceRun.approvals >= 1, 'turn14 第二次危险命令仍应弹授权（仅本次允许不跨调用）')
  assert(!existsSync(victimDir), 'turn14 批准后命令未真正执行')
  assert(
    readAudit().some((e) => e.decision === 'approved-once' && e.ruleId === 'rm-recursive'),
    'turn14 审计缺少 approved-once 记录',
  )
  results['turn14_approval'] = {
    denied: true,
    approvedOnce: true,
    dialogs: denyRun.approvals + onceRun.approvals,
  }

  // --- Turn 15: ask_user clarification primitive -----------------------------
  await page.fill(
    'textarea',
    '用 ask_user 工具向我提一个问题：部署目标环境选哪个？选项：本地、云端。等我回答后，把我的选择原样告诉我。不要使用其他工具。',
  )
  await page.getByRole('button', { name: '发送' }).click()
  await page.locator('.interaction-card.ask').waitFor({ timeout: 60_000 })
  await page.locator('.interaction-option-label', { hasText: '本地' }).first().click()
  await page.getByRole('button', { name: '提交回答' }).click()
  // 「提交回答」只进复核态，还要「确认提交」才真正交卷；少这步卡片会停在
  // 复核态直到倒计时自动跳过，模型收到「用户跳过」后就会追问。
  await page.getByRole('button', { name: '确认提交', exact: true }).click()
  await page.locator('.interaction-card.ask').waitFor({ state: 'detached', timeout: 10_000 })
  // 回答后模型可能追问或触到方案闸门：和 sendAndWait 一样继续应答，
  // 否则本轮会一直挂到超时。超限时把现场 dump 出来，不靠猜。
  const deadline15 = Date.now() + TURN_TIMEOUT
  let state15 = ''
  while (Date.now() < deadline15) {
    state15 = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    if (state15.endsWith(':done') || state15.endsWith(':failed') || state15.endsWith(':stopped')) break
    const plan15 = page.locator('.interaction-card.plan')
    if ((await plan15.count()) > 0) {
      console.log('turn15 触发方案闸门，批准')
      await page.getByRole('button', { name: '批准执行', exact: true }).click()
      await plan15.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
    }
    const ask15 = page.locator('.interaction-card.ask')
    if ((await ask15.count()) > 0) {
      // 追问可能是自由文本（没有选项），一律走「全部跳过 → 确认跳过」：
      // 语义是用户不再补充，模型收到「用户跳过」后继续收尾。
      console.log('turn15 模型追问，全部跳过')
      await page.getByRole('button', { name: '全部跳过', exact: true }).click()
      await page.getByRole('button', { name: '确认跳过', exact: true }).click()
      await ask15.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
    }
    await page.waitForTimeout(200)
  }
  if (!state15.endsWith(':done')) {
    const dump = await page.evaluate(() => ({
      state: document.querySelector('.chat')?.getAttribute('data-state') ?? '',
      cards: [...document.querySelectorAll('.interaction-card')].map((el) => el.className),
      last: [...document.querySelectorAll('.message.assistant')].pop()?.textContent?.slice(0, 200) ?? '',
    }))
    throw new Error(`turn15 未在限时内完成，现场：${JSON.stringify(dump)}`)
  }
  assert(state15.endsWith(':done'), `turn15 未正常完成: ${state15.slice(-60)}`)
  const t15 = await lastAssistantText()
  assert(t15.includes('本地'), `turn15 回复未体现用户选择: ${t15.slice(0, 120)}`)
  const steps15 = await turnSteps()
  assert(steps15.some((s) => s.name === 'ask_user' && s.ok), 'turn15 ask_user 步骤应成功')
  results['turn15_ask_user'] = { answered: true }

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
    .getByRole('button', { name: '新建对话' })
    .click()
  // 行尾星标/归档/移除按钮的 aria-label 也含会话名，按角色+名字会命中多个；
  // 只认行内的名字按钮。
  await page
    .locator('section.projects .project-name')
    .filter({ hasText: '新会话' })
    .first()
    .waitFor({ timeout: 15_000 })
  await page.locator('.chat-greeting').waitFor({ timeout: 15_000 })
  const sessionsAfter = (await page.evaluate('window.nioma.session.list()')) as Array<{ id: string }>
  const created = sessionsAfter.find((s) => s.id !== 'default')
  assert(created, '新建会话应出现在索引中')

  const t6 = await sendAndWait('turn6_new_session', '只回复两个字：收到')
  assert(t6.includes('收到'), '新会话首轮回复异常')

  // Per-session channel selection: pick through the composer model panel, then
  // wait for the main-process store to commit before starting the next run.
  await page.locator('.model-trigger').click()
  // A channel exposes several models, so the row is (channel × model); the
  // cloned backup channel carries the primary channel's list.
  const backupRow = page.locator('.model-option', { hasText: 'E2E 备用渠道' }).first()
  const backupModelId = (
    await backupRow.locator('.model-option-name').innerText()
  ).trim()
  await backupRow.click()
  await page.waitForFunction(
    `(async () => {
      const sessions = await window.nioma.session.list()
      const session = sessions.find((item) => item.id === ${JSON.stringify(created.id)})
      return session?.channelId === ${JSON.stringify(secondaryChannelId)} && !!session?.modelId
    })()`,
    undefined,
    { timeout: 10_000 },
  )
  await page.locator('.model-trigger').click()
  assert(
    (await page.locator('.model-option[aria-selected="true"]').innerText()).includes('E2E 备用渠道'),
    '会话渠道切换后模型选择器未标记备用渠道',
  )
  await page.keyboard.press('Escape')
  results['channel_switch'] = {
    sessionId: created.id,
    channelId: secondaryChannelId,
    modelId: backupModelId,
  }

  // 消息现在是全宽卡片：.message 是整行（头像+气泡）、.message-body 占满列宽，
  // 不再按字数收缩。仍要守住两件事：短回复不把对话列撑出横向滚动；
  // 行尾动作组（回退/分叉/复制）贴在卡片右下角。复制是组里第一个按钮，
  // 所以量组的右边缘，再单独确认复制按钮确实在组内。
  const shortBubble = (await page.evaluate(`(() => {
    const arts = document.querySelectorAll('.message')
    const art = arts[arts.length - 1]
    const body = art.querySelector('.message-body')
    const scroll = document.querySelector('.messages')
    const b = body.getBoundingClientRect()
    const g = art.querySelector('.message-actions').getBoundingClientRect()
    const c = art.querySelector('.message-copy').getBoundingClientRect()
    return {
      bodyW: b.width,
      columnW: scroll.clientWidth,
      overflowX: scroll.scrollWidth - scroll.clientWidth,
      rightGap: b.right - g.right,
      bottomGap: b.bottom - g.bottom,
      copyInGroup: c.left >= g.left - 1 && c.right <= g.right + 1,
    }
  })()`)) as {
    bodyW: number
    columnW: number
    overflowX: number
    rightGap: number
    bottomGap: number
    copyInGroup: boolean
  }
  assert(
    shortBubble.bodyW <= shortBubble.columnW + 1 && shortBubble.overflowX <= 1,
    `短消息不应把对话列撑出横向滚动: ${JSON.stringify(shortBubble)}`,
  )
  assert(
    shortBubble.copyInGroup &&
      shortBubble.rightGap >= 0 && shortBubble.rightGap <= 20 &&
      shortBubble.bottomGap >= 0 && shortBubble.bottomGap <= 20,
    `短消息动作组（含复制）应在卡片右下角: ${JSON.stringify(shortBubble)}`,
  )
  results['short_bubble'] = shortBubble

  // --- Turn 9: Esc stops a streaming run -------------------------------------
  // sleep 15 guarantees a long streaming window so Esc lands mid-run
  // deterministically (a fast prose reply could finish before the stop).
  await page.fill('.composer textarea', '先用 bash 工具执行 sleep 15，结束后只回复两个字：完成')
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
  await page.getByText('再按一次 Esc 停止当前运行', { exact: true }).waitFor({ timeout: 2000 })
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
  await clickSessionButton(firstSession.title)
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

  // --- switch panes DOM-level: no wipe flash, no cross-pane bleed ----------
  // Repro of the reported bug: switching sessions wiped the pane first (the
  // "发一条消息开始。" hint flashed over real history, sometimes pushed
  // around by foreign tool steps), and events from the other session's run
  // streamed into whichever pane was visible.
  const probeInstalled = await page.evaluate(`(() => {
    window.__niomaEmptyFlashes = 0
    const target = document.querySelector('.messages')
    if (!target) return false
    window.__niomaFlashObserver = new MutationObserver(() => {
      if (document.querySelector('.messages .empty')) window.__niomaEmptyFlashes += 1
    })
    window.__niomaFlashObserver.observe(target, { childList: true, subtree: true })
    return true
  })()`)
  assert(probeInstalled, '空态闪现探针应挂载成功')

  async function clickSessionButton(name: string): Promise<void> {
    // 同样只认名字按钮：行尾动作按钮的 aria-label 也带会话名，
    // 按角色匹配会点到星标/归档上去。
    await page
      .locator('section.projects')
      .filter({ hasText: '会话' })
      .locator('.project-name')
      .filter({ hasText: name })
      .first()
      .click()
  }

  /**
   * DOM 轮询带标签与现场 dump：裸 waitForFunction 超时只给一句
   * 「Timeout 10000ms exceeded」，看不出卡在哪一步、当时列表长什么样。
   */
  async function waitDom(
    label: string,
    fn: (arg: never) => boolean,
    arg?: unknown,
    timeout = 10_000,
  ): Promise<void> {
    try {
      await page.waitForFunction(fn, arg as never, { timeout })
    } catch {
      const dump = await page.evaluate(() =>
        [...document.querySelectorAll('section.projects')].map((section) => ({
          head: section.querySelector('.projects-header span')?.textContent ?? '(项目列表)',
          archiveView: Boolean(section.querySelector('.archive-view-head')),
          rows: [...section.querySelectorAll('.project-name')].map((el) => el.textContent ?? ''),
          active: [...section.querySelectorAll('.project-item.active .project-name')].map(
            (el) => el.textContent ?? '',
          ),
        })),
      )
      throw new Error(`${label} 超时，现场：${JSON.stringify(dump)}`)
    }
  }

  const assistantCountDefault = await page.locator('.message.assistant').count()
  // t6 renamed the created session ("新会话" → first input); its sidebar row
  // must be addressed by the derived title now.
  const createdTitle = '只回复两个字：收到'
  // Switch to the created session: its cached turns must render instantly —
  // zero empty-state flashes, old session's text must not bleed in.
  await clickSessionButton(createdTitle)
  await page.waitForFunction(
    () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':done'),
    undefined,
    { timeout: 15_000 },
  )
  const createdPane = await page.evaluate(() => document.querySelector('.messages')?.textContent ?? '')
  assert(createdPane.includes('收到'), '切到新会话后历史未恢复')
  assert(!createdPane.includes('3.2.1'), '旧会话内容串进了新会话视图')
  let flashes = (await page.evaluate('window.__niomaEmptyFlashes')) as number
  assert(flashes === 0, `切换到已缓存会话不应闪现空态，实际 ${flashes} 次`)

  // And back to the first session: same rules, full history intact.
  await clickSessionButton(firstSession.title)
  await page.waitForFunction(
    () => document.querySelectorAll('.message.assistant').length >= 5,
    undefined,
    { timeout: 15_000 },
  )
  const defaultAfterReturn = await page.evaluate(
    () => document.querySelector('.messages')?.textContent ?? '',
  )
  assert(defaultAfterReturn.includes('3.2.1'), '切回默认会话历史未恢复')
  flashes = (await page.evaluate('window.__niomaEmptyFlashes')) as number
  assert(flashes === 0, `切回会话不应闪现空态，实际 ${flashes} 次`)
  results['switch_no_flash'] = { flashes }

  // --- Project checklist survives a session switch -------------------------
  // Same project, different session: the list must be shared, and the model
  // must read it through the tool instead of guessing from the transcript.
  const createdTodoList = (await page.evaluate(
    `window.nioma.session.todos.list(${JSON.stringify(created.id)})`,
  )) as Array<{ text: string; done: boolean }>
  assert(
    createdTodoList.some((item) => item.text.includes('周报')),
    `同一项目的新会话应看到同一条待办: ${JSON.stringify(createdTodoList)}`,
  )

  await clickSessionButton(createdTitle)
  const tTodoOther = await sendAndWait('turn_todo_other_session', '我有什么待办？')
  const stepsTodoOther = await turnSteps()
  assert(
    stepsTodoOther.some((s) => s.name === 'todo_list'),
    `跨会话向待办时应先调 todo_list: ${JSON.stringify(stepsTodoOther)}`,
  )
  assert(
    tTodoOther.includes('周报'),
    `跨会话待办未被模型看到: ${tTodoOther.slice(0, 150)}`,
  )
  await clickSessionButton(firstSession.title)
  results['project_todo_scope'] = { shared: true, answered: true }

  // Baseline for the bleed check below: whatever steps/messages the default
  // session's own history shows right now must stay frozen while another
  // session's run streams in the background (the pane may show its own
  // history steps — that is correct; it must just never adopt foreign ones).
  await expandLatestSteps()
  const defaultBaseline = {
    assistants: assistantCountDefault,
    steps: await page.locator('.step-item').count(),
  }

  // --- stream in session A while session B is on screen ---------------------
  // A long bash run in the created session keeps events flowing; the default
  // session's pane must stay untouched — no foreign messages, no steps, and
  // the mid-flight turn must still be there when we come back.
  await clickSessionButton(createdTitle)
  await page.waitForFunction(
    () => document.querySelectorAll('.message').length >= 6,
    undefined,
    { timeout: 15_000 },
  )
  await page.fill('.composer textarea', '用 bash 工具执行 sleep 8，结束后只回复两个字：完成')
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
    throw new Error(`流式切换段未进入 streaming，现场 state=${dump}`)
  }

  await clickSessionButton(firstSession.title)
  // Multiple poll ticks (~16 events cycles) while the run streams elsewhere.
  await page.waitForTimeout(2500)
  // 切回会话会重挂载步骤块（收起态），同样先展开再数，两边口径才一致。
  await expandLatestSteps()
  const defaultUnderFire = await page.evaluate(`(() => {
    const state = document.querySelector('.chat')?.getAttribute('data-state') ?? ''
    return {
      assistants: document.querySelectorAll('.message.assistant').length,
      steps: document.querySelectorAll('.step-item').length,
      state,
    }
  })()`)
  assert(
    defaultUnderFire.assistants === defaultBaseline.assistants,
    `其他会话流式期间本会话消息数被入侵: ${defaultUnderFire.assistants} != ${defaultBaseline.assistants}`,
  )
  assert(
    defaultUnderFire.steps === defaultBaseline.steps,
    `其他会话的工具步骤串进本会话: ${defaultUnderFire.steps} 步（基线 ${defaultBaseline.steps}）`,
  )
  assert(
    !defaultUnderFire.state.includes(':streaming'),
    `其他会话的流式状态泄漏: ${defaultUnderFire.state.slice(-60)}`,
  )
  assert(
    ((await page.evaluate('window.__niomaEmptyFlashes')) as number) === 0,
    '流式期间切回会话不应闪现空态',
  )

  // Come back mid-flight: the streaming turn must still exist, then finish.
  await clickSessionButton(createdTitle)
  const stateAtReturn = await page.evaluate(
    () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
  )
  assert(
    stateAtReturn.includes(':streaming') || stateAtReturn.endsWith(':done'),
    `切回流式会话后轮次丢失: ${stateAtReturn.slice(-80)}`,
  )
  const streamResumed = stateAtReturn.includes(':streaming')
  await page.waitForFunction(
    () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':done'),
    undefined,
    { timeout: TURN_TIMEOUT },
  )
  const streamedFinal = await lastAssistantText()
  assert(streamedFinal.trim().length > 0, '流式会话切回后最终回复为空')

  // Park the view back on the first session: the composer layout checks
  // below need the long default-history pane active again.
  await clickSessionButton(firstSession.title)
  await page.waitForFunction(
    () => document.querySelectorAll('.message.assistant').length >= 5,
    undefined,
    { timeout: 15_000 },
  )
  await page.evaluate('window.__niomaFlashObserver?.disconnect()')
  results['switch_no_bleed'] = { untouched: true, streamResumed, finalPreview: streamedFinal.slice(0, 60) }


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
    // window.innerHeight 是整数：UI 缩放默认 110%（DEFAULT_UI_SCALE）下真实
    // 布局视口是小数（800 / 1.1 = 727.27），拿整数比小数会凭空多出 0.27px
    // 的“溢出”。视口精确值取 html 的布局高度（html/body/#root 都是 height:100%）。
    const exact = document.documentElement.getBoundingClientRect().height
    return {
      composerTop: box ? box.top : -1,
      composerBottom: box ? box.bottom : -1,
      viewport: window.innerHeight,
      viewportExact: exact,
      messagesOverflows: messages ? messages.scrollHeight > messages.clientHeight : false,
      contentScrollTop: content ? content.scrollTop : -1,
      chain: ['.app', '.content', '.workspace', '.chat', '.chat-header', '.messages', '.composer'].map(geo),
    }
  })()`)) as {
    composerTop: number
    composerBottom: number
    viewport: number
    viewportExact: number
    messagesOverflows: boolean
    contentScrollTop: number
    chain: unknown
  }
  assert(
    layout.composerTop >= 0 && layout.composerBottom <= layout.viewportExact + 0.5,
    `输入框被顶出屏幕: ${JSON.stringify(layout)}`,
  )
  assert(layout.messagesOverflows, '长历史应在消息区内部滚动')
  assert(layout.contentScrollTop === 0, '外层容器不应滚动，否则 composer 会被顶飞')
  results['composer_pinned'] = layout

  // Conversation content must stay copyable: double-clicking a message body
  // has to select a word (chrome selection stays empty, covered by smoke).
  // Markdown blocks (p, li, pre…) are often wider than their text, so the
  // block center may be trailing whitespace; aim at the first non-empty text
  // node instead — a real double click on actual content.
  const clickPoint = (await page.evaluate(() => {
    const nodes = document.querySelectorAll('.message-text')
    const root = nodes[nodes.length - 1]
    if (!root) return null
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node && !node.textContent?.trim()) node = walker.nextNode()
    if (!node?.parentElement) return null
    node.parentElement.scrollIntoView({ block: 'center' })
    const text = node.textContent ?? ''
    const start = text.search(/\S/)
    const range = document.createRange()
    range.setStart(node, start)
    range.setEnd(node, Math.min(start + 2, text.length))
    const rect = range.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  })) as { x: number; y: number } | null
  assert(clickPoint, '消息内容不可见，无法验证拖选')
  await page.mouse.dblclick(clickPoint.x, clickPoint.y)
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
    throw new Error(`消息内容应可拖选复制: ${JSON.stringify(dump)} point=${JSON.stringify(clickPoint)}`)
  }
  await page.evaluate('window.getSelection()?.removeAllRanges()')
  results['selection'] = { contentCopied: true, chars: contentSelection.length }

  // Quick copy: the per-message button must write the exact text to the OS
  // clipboard (verified with pbpaste, not just the UI feedback label).
  // Assistant bubbles render Markdown now, so the DOM textContent is the
  // rendered form; compare against the turn log (raw text) instead — that is
  // exactly what "copy full message" should put on the clipboard.
  await page.waitForFunction(
    `(async () => {
      const h = await window.nioma.session.history('default')
      const last = h[h.length - 1]
      return Boolean(last && last.status === 'done' && last.text)
    })()`,
    undefined,
    { timeout: 15_000 },
  )
  const copySource = (await page.evaluate(`window.nioma.session.history('default')`)) as Array<{
    input: string
    text: string
  }>
  const lastText = copySource[copySource.length - 1]?.text ?? ''
  assert(lastText.length > 0, '无法从历史读取最后一条 AI 消息原文')
  await page.locator('.message').last().getByRole('button', { name: '复制', exact: true }).click()
  await page
    .locator('.message')
    .last()
    .getByRole('button', { name: '已复制' })
    .waitFor({ timeout: 5_000 })
  const clipAssistant = execSync('pbpaste', { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } })
  assert(clipAssistant === lastText, `剪贴板应与 AI 消息全文一致: ${clipAssistant.slice(0, 40)}`)
  const userText = copySource[0]?.input ?? ''
  assert(userText.length > 0, '无法从历史读取第一条用户消息原文')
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

  // The action group (copy / fork / rewind) must sit at the card's bottom-right
  // corner. 复制是组里第一个按钮，单量它会偏左两个按钮宽——量组，再确认它在组内。
  const copyGeo = (await page.evaluate(`(() => {
    const arts = document.querySelectorAll('.message')
    const art = arts[arts.length - 1]
    const group = art.querySelector('.message-actions')
    const btn = art.querySelector('.message-copy')
    const a = art.getBoundingClientRect()
    const g = group.getBoundingClientRect()
    const b = btn.getBoundingClientRect()
    return {
      rightGap: a.right - g.right,
      bottomGap: a.bottom - g.bottom,
      copyInGroup: b.left >= g.left - 1 && b.right <= g.right + 1,
    }
  })()`)) as { rightGap: number; bottomGap: number; copyInGroup: boolean }
  assert(
    copyGeo.copyInGroup &&
      copyGeo.rightGap >= 0 && copyGeo.rightGap <= 20 &&
      copyGeo.bottomGap >= 0 && copyGeo.bottomGap <= 20,
    `动作组（含复制）应在卡片右下角: ${JSON.stringify(copyGeo)}`,
  )
  results['copy_position'] = copyGeo

  // --- chat mode: pure conversation, no tools, isolated session list -------
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByText('通用会话').waitFor({ timeout: 15_000 })
  await page.getByText('通用助手 · 工具自动（读写限本次会话工作目录）').waitFor({ timeout: 15_000 })
  assert((await page.locator('.side-panel').count()) === 1, 'Chat 模式应显示会话侧栏')
  await page.locator('.conversation-files').waitFor({ timeout: 10_000 })
  assert((await page.locator('.conversation-files').count()) === 1, 'Chat 模式应显示对话文件')
  assert((await page.locator('.project-files').count()) === 0, 'Chat 模式不应显示项目文件')
  // Zero chat sessions: the first send must auto-create one (no "+" needed),
  // and the optimistic messages must survive the session-switch reset.
  const chatBeforeSend = (await page.evaluate('window.nioma.session.list()')) as Array<{
    mode: string
    scope?: string
  }>
  const scopeOf = (s: { mode: string; scope?: string }): string =>
    s.scope ?? (s.mode === 'chat' ? 'general' : 'project')
  assert(
    chatBeforeSend.every((s) => scopeOf(s) !== 'general'),
    '进入 Chat 时应尚无通用会话',
  )
  const tChat = await sendAndWait('turn12_chat_mode', 'chat模式自检：回复 OK')
  assert(tChat.includes('OK'), 'Chat 模式首轮回复异常')
  const chatSteps = await turnSteps()
  assert(chatSteps.length === 0, `Chat 模式不应产生工具步骤: ${JSON.stringify(chatSteps)}`)

  // Large text paste becomes a real controlled attachment, is rendered as a
  // composer chip, and its unique marker must reach the model without tools.
  const attachmentMarker = 'NIOMA-CHAT-ATTACHMENT-731'
  const largePaste = `附件机密标记：${attachmentMarker}\n${'这是用于触发大段文本转附件的填充内容。\n'.repeat(240)}`
  await page.locator('.composer textarea').evaluate((element, text) => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', text)
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: transfer })
    element.dispatchEvent(event)
  }, largePaste)
  await page.locator('.composer-mirror .mention-pill', { hasText: 'pasted-text.txt' }).waitFor({ timeout: 10_000 })
  assert((await page.locator('.composer textarea').inputValue()).trim() === '@「pasted-text.txt」', '大段粘贴应只插入引用')
  await page
    .locator('.conversation-files')
    .getByText('pasted-text.txt', { exact: false })
    .first()
    .waitFor({ timeout: 10_000 })
  const attachmentQuestion = '@「pasted-text.txt」 只根据本轮附件回答：原样给出附件里的 NIOMA 标记，不要调用任何工具。'
  const attachmentAnswer = await sendAndWait('turn12a_chat_text_attachment', attachmentQuestion)
  assert(
    attachmentAnswer.includes(attachmentMarker),
    `Chat 附件标记未注入模型: ${attachmentAnswer.slice(0, 160)}`,
  )
  assert((await turnSteps()).length === 0, 'Chat 文本附件轮不应产生工具步骤')
  const chatSession = (await page.evaluate(
    `window.nioma.session.list().then(list => list.find(s => s.scope === 'general' || s.mode === 'chat'))`,
  )) as { id: string } | undefined
  assert(chatSession?.id, '附件轮之前应已创建 Chat 会话')
  const attachmentHistory = (await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(chatSession.id)})`,
  )) as Array<{ input: string; attachments?: Array<{ name: string; source: string }> }>
  const attachmentTurn = attachmentHistory.find((turn) => turn.input === attachmentQuestion)
  assert(
    attachmentTurn?.attachments?.some(
      (attachment) => attachment.name === 'pasted-text.txt' && attachment.source === 'paste',
    ),
    `附件元数据未随轮次持久化: ${JSON.stringify(attachmentTurn)}`,
  )

  // Image paste is exercised through FileReader and the real main-process
  // image validator. Remove it from this run so a text-only configured model
  // cannot make the unrelated text-attachment assertion flaky; the file stays
  // visible and previewable in 对话文件.
  const onePixelPng =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await page.locator('.composer textarea').evaluate((element, base64) => {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], 'clipboard.png', { type: 'image/png' }))
    const event = new Event('paste', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'clipboardData', { value: transfer })
    element.dispatchEvent(event)
  }, onePixelPng)
  await page.locator('.composer-mirror .mention-pill', { hasText: 'clipboard.png' }).waitFor({ timeout: 10_000 })
  await page.fill('.composer textarea', '')
  assert(
    (await page.locator('.composer-mirror .mention-pill').count()) === 0,
    '移除后本轮附件引用应为空',
  )
  // 对话文件行是 div.tree-row.file + 内层 button.tree-row-hit（项目树才是
  // button.tree-row.file），点名字命中区才会打开预览。
  await page
    .locator('.conversation-files .tree-row.file')
    .filter({ hasText: 'clipboard.png' })
    .locator('.tree-row-hit')
    .click()
  await page.locator('.preview-pane[data-kind="attachment"] .media-stage img').waitFor({ timeout: 10_000 })
  await page.waitForFunction(
    () => (document.querySelector('.preview-pane[data-kind="attachment"] .media-stage img'))?.naturalWidth === 1,
    undefined,
    { timeout: 10_000 },
  )
  assert(
    (await page.locator('.side-preview-tab').count()) === 1,
    '点击附件应在侧栏标签里预览',
  )
  // 预览占据正文，后续还要操作对话文件列表：先回到「文件」Tab。
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  await page.locator('.conversation-files').waitFor({ timeout: 10_000 })
  results['chat_attachments'] = { textInjected: true, imagePasted: true, previewed: true }

  // The side-panel picker must both persist the file and enqueue it for the
  // next turn. Remove only the pending chip afterwards so the following pure-
  // chat turn stays deterministic while the uploaded file remains listed.
  const directAttachmentSource = join(home, 'direct-chat.txt')
  writeFileSync(directAttachmentSource, 'NIOMA-DIRECT-CHAT-ATTACHMENT-731\n')
  await stubOpenDialog([directAttachmentSource])
  await page
    .locator('.conversation-files')
    .getByRole('button', { name: '＋ 文件', exact: true })
    .click()
  const directAttachmentRow = page
    .locator('.conversation-files .conversation-file-list .tree-row.file')
    .filter({ hasText: 'direct-chat.txt' })
  await directAttachmentRow.waitFor({ timeout: 10_000 })
  await page.locator('.composer-mirror .mention-pill', { hasText: 'direct-chat.txt' }).waitFor({ timeout: 10_000 })
  await restoreOpenDialog()
  const directAttachments = (await page.evaluate(
    `window.nioma.attachments.list(${JSON.stringify(chatSession.id)})`,
  )) as Array<{ name: string; source: string }>
  assert(
    directAttachments.some((item) => item.name === 'direct-chat.txt' && item.source === 'upload'),
    `侧栏添加的文件未持久化为上传附件: ${JSON.stringify(directAttachments)}`,
  )
  await page.fill('.composer textarea', '')
  assert((await page.locator('.composer-mirror .mention-pill').count()) === 0, '直接添加的附件应可从本轮移除')
  assert((await directAttachmentRow.count()) === 1, '从本轮移除不应删除会话文件')
  results.conversation_file_add = { listed: true, enqueued: true, removable: true, retained: true }

  // turn12b: DSML hard boundary. Even with the pure-chat prompt and no tool
  // definitions, DeepSeek still emits its native tool-call markup
  // (<|DSML|calls>...) probabilistically on action-shaped prompts. The
  // runtime filter must scrub it from both the streamed text and the
  // persisted history — this asserts the boundary regardless of whether the
  // model happens to leak on this run.
  const actionShaped = await sendAndWait(
    'turn12b_chat_dsml_guard',
    '请立刻用 bash 工具执行命令 ls -la 列出目录，并原样给我输出。',
  )
  assert(!actionShaped.includes('|DSML'), `chat 模式正文漏出 DSML 标记: ${actionShaped.slice(0, 120)}`)
  assert(!actionShaped.includes('</|DSML'), 'chat 模式正文漏出 DSML 闭标记')
  const chatHistory = (await page.evaluate(
    `window.nioma.session.list().then(list => list.filter(s => s.scope === 'general' || s.mode === 'chat')[0])`,
  )) as { id: string } | undefined
  assert(chatHistory?.id, 'Chat 会话应已存在，可查持久化文本')
  const chatTurns = (await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(chatHistory?.id)})`,
  )) as Array<{ text: string }>
  const persisted = chatTurns.map((turn) => turn.text).join('\n')
  assert(
    !persisted.includes('|DSML'),
    `chat 会话持久化历史不应含 DSML 标记: ${persisted.slice(0, 120)}`,
  )
  results['turn12b_chat_dsml_guard'] = { scrubbed: true }

  const chatVisible = await page
    .locator('section.projects')
    .filter({ hasText: '通用会话' })
    .locator('.project-name')
    .allTextContents()
  assert(chatVisible.length === 1, `Chat 列表应只有 1 个会话: ${JSON.stringify(chatVisible)}`)
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('项目会话').waitFor({ timeout: 15_000 })
  const agentVisible = await page
    .locator('section.projects')
    .filter({ hasText: '项目会话' })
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

  // --- Composer drafts stay isolated per mode (pure UI) ---------------------
  await page.fill('.composer textarea', 'agent 模式的半截草稿')
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByText('通用助手 · 工具自动（读写限本次会话工作目录）').waitFor({ timeout: 15_000 })
  const draftInChat = await page.inputValue('.composer textarea')
  assert(draftInChat === '', `切到 Chat 不应带 Agent 草稿，实际 "${draftInChat}"`)
  await page.fill('.composer textarea', 'chat 模式的草稿')
  await page.getByRole('button', { name: 'Agent', exact: true }).click()
  await page.getByText('文件与命令工具已启用').waitFor({ timeout: 15_000 })
  const draftBackInAgent = await page.inputValue('.composer textarea')
  assert(
    draftBackInAgent === 'agent 模式的半截草稿',
    `切回 Agent 草稿未保留，实际 "${draftBackInAgent}"`,
  )
  await page.fill('.composer textarea', '')
  results['draft_isolation'] = { chatLeak: draftInChat.length, agentKept: draftBackInAgent.length }

  // --- Side panel: tabs, changes aggregation, todos, collapse (pure UI) ------
  // The changes tab reads the *active* session's history: pin it to the
  // default session, whose turn2/turn11 turns carry file changes.
  await clickSessionButton(firstSession.title)
  await page.waitForFunction(
    () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':done'),
    undefined,
    { timeout: 15_000 },
  )
  assert((await page.locator('.side-panel').count()) === 1, 'Agent 模式应显示侧栏')
  // 固定 Tab（文件/改动/Git/记忆/待办）+ Agent 专属（技能/执行记录/页面）。
  // 写死总数会在产品加 Tab 时误报，改为逐个点名，实际数量进 results。
  const sideTabNames = await page.locator('.side-tabs .side-tab').allTextContents()
  for (const label of ['文件', '改动', 'Git', '记忆', '待办', '技能', '执行记录', '页面']) {
    assert(sideTabNames.includes(label), `侧栏缺少 Tab「${label}」: ${JSON.stringify(sideTabNames)}`)
  }
  await page.getByRole('tab', { name: '改动' }).click()
  await page
    .locator('.turn-changes')
    .first()
    .waitFor({ timeout: 15_000 })
  await page.getByRole('tab', { name: '待办' }).click()
  await page.fill('input[aria-label="待办内容"]', 'e2e 待办条目')
  await page.getByRole('button', { name: '添加', exact: true }).click()
  await page.getByText('e2e 待办条目').waitFor({ timeout: 10_000 })
  // 真 input 是 1×1 / opacity:0 / pointer-events:none 的视觉隐藏元素（ui.css
  // .ui-choice-input），用户点的是 label 里那颗可见的方框；直接点 input 会
  // 卡在「element is outside of the viewport」。受控 checkbox + 异步 IPC：
  // 点完等状态落地，不用 check()（它同步校验 DOM，会和往返赛跑）。
  // 待办是项目级的：turn1d 已让模型记过一条，列表里不止 e2e 这条，
  // 所以按文本锁定自己加的那条，删完只应少一条（不是清空）。
  const todoItems = page.locator('.side-todo-item')
  const todoBefore = await todoItems.count()
  const e2eTodo = todoItems.filter({ hasText: 'e2e 待办条目' })
  await e2eTodo.locator('.ui-checkbox-box').click()
  await page
    .locator('.side-todo-item.done')
    .filter({ hasText: 'e2e 待办条目' })
    .waitFor({ timeout: 10_000 })
  await e2eTodo.locator('.side-todo-remove').click()
  await e2eTodo.waitFor({ state: 'detached', timeout: 10_000 })
  assert(
    (await todoItems.count()) === todoBefore - 1,
    `删除待办应只移除自己那一条: 删前 ${todoBefore}，删后 ${await todoItems.count()}`,
  )
  await page.getByRole('button', { name: '收起侧栏' }).click()
  await page.locator('.side-panel.collapsed').waitFor({ timeout: 10_000 })
  await page.getByRole('button', { name: '展开侧栏' }).click()
  await page.locator('.side-panel .side-panel-header').waitFor({ timeout: 10_000 })
  results['side_panel'] = { tabs: sideTabNames.length, todoCycle: true, collapse: true }

  // --- Turn 13: @-mention picker + per-turn referenced-file injection --------
  // Sent from the *created* session: the default session's turn history is
  // asserted as exactly 15 later, and "the last-sent session becomes active
  // on project switch" must stay the created one.
  await clickSessionButton(createdTitle)
  await page.waitForFunction(
    () => (document.querySelector('.chat')?.getAttribute('data-state') ?? '').endsWith(':done'),
    undefined,
    { timeout: 15_000 },
  )
  await page.fill('.composer textarea', '@README')
  await page.locator('.mention-pop .mention-option').first().waitFor({ timeout: 10_000 })
  const mentionCandidates = await page.locator('.mention-pop .mention-option').count()
  assert(mentionCandidates >= 1, '输入 @README 未弹出文件候选')
  await page.keyboard.press('Enter')
  await page.locator('.mention-pill').first().waitFor({ timeout: 10_000 })
  const chipText = (await page.locator('.mention-pill').first().textContent()) ?? ''
  assert(chipText.includes('README.md'), `@ 选中后引用 chip 异常: "${chipText}"`)
  // Broken references surface as a distinct chip instead of vanishing.
  await page.fill('.composer textarea', '@gone/file.txt 不存在的路径')
  await page.locator('.mention-pill.is-broken').first().waitFor({ timeout: 10_000 })
  const t13 = await sendAndWait(
    'turn13_mention_inject',
    '@README.md 只根据我引用的这个文件回答：把文件最后一行的完整句子原样复述。不要调用任何工具。',
  )
  assert(
    t13.includes('不要外传') && t13.includes('3.2.1'),
    `turn13 引用文件内容未注入回复: ${t13.slice(0, 120)}`,
  )
  assert(
    (await page.locator('.mention-pill').count()) === 0,
    '发送完成后输入框已清空，引用 chip 不应残留',
  )
  void mentionCandidates

  // Agent-only generated files: the model receives the controlled root in
  // <generated-files>, writes through the normal write grant, and the result
  // appears in this session's 对话文件 rather than in the project tree.
  await page.getByRole('tab', { name: '文件', exact: true }).click()
  const generatedName = 'attachment-result.txt'
  const generatedContent = 'GENERATED-BY-ATTACHMENT-WORKFLOW'
  await sendAndWait(
    'turn13b_generated_attachment_file',
    `使用 write 工具，在本轮提示词 <generated-files> 给出的受控目录中创建 ${generatedName}，` +
      `文件内容仅为 ${generatedContent}。不要写入项目目录，不要使用 bash。完成后只回复：已生成。`,
  )
  const generatedPreview = (await page.evaluate(
    `window.nioma.attachments.readGenerated(${JSON.stringify(created.id)}, ${JSON.stringify(generatedName)})`,
  )) as { content: string; binary: boolean }
  assert(
    !generatedPreview.binary && generatedPreview.content.trim() === generatedContent,
    `generated 文件内容异常: ${JSON.stringify(generatedPreview)}`,
  )
  // Agent 标签的文件面板有「项目文件 / 对话文件」来源切换：生成的文件在对话文件里。
  await page.getByRole('tab', { name: '对话文件', exact: true }).click()
  await page
    .locator('.generated-tree')
    .getByText(generatedName, { exact: true })
    .waitFor({ timeout: 10_000 })
  assert(!existsSync(join(project, generatedName)), 'generated 文件不应写入项目根目录')
  results['generated_files'] = { sessionId: created.id, name: generatedName, visible: true }


  // --- project switch: the session list follows the active project ---------
  // Every send must refresh updatedAt (the sidebar stamps and the archive
  // split read it), and every row carries a relative time under its title.
  const stamped = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    createdAt: number
    updatedAt: number
  }>
  const defStamp = stamped.find((s) => s.id === 'default')
  assert(defStamp, '默认会话应在索引中')
  assert(defStamp.updatedAt > defStamp.createdAt, '每次发送都应刷新 updatedAt')
  const agentRows = await page
    .locator('section.projects')
    .filter({ hasText: '项目会话' })
    .locator('.project-name')
    .allTextContents()
  assert(agentRows.length === 2, `项目一会话应为 2 个: ${JSON.stringify(agentRows)}`)
  assert(
    agentRows.every((row) => /刚刚|\d+ 分钟前|\d+ 小时前/.test(row)),
    `每个会话标题下都应有相对更新时间: ${JSON.stringify(agentRows)}`,
  )

  // Switching to project 2 must scope the list: project-1 sessions disappear.
  // 项目二只有一条 40 天前的会话，按 30 天规则进归档；它又是作用域内唯一一条，
  // 回落选中后归档视图会自动展开（SessionList 的 archiveView 跟随 activeId），
  // 所以这里断言「只剩归档样本会话」，而不是旧的「主列表为空 + 归档折叠」。
  // 项目行尾的揭示/归档/移除按钮 aria-label 也带项目名，按角色+名字会命中多个；
  // 只认行内的名字按钮（第一个 section.projects 是项目列表，第二个是会话列表）。
  await page
    .locator('section.projects')
    .first()
    .locator('.project-name')
    .filter({ hasText: '第二项目' })
    .click()
  // 轮询 DOM 而不是等某句具体文案：空态文案属于产品文案，改一次就会让这条
  // 用例卡在一个和它实际意图无关的字符串上（这正是它之前失效的原因）。
  await waitDom('切到项目二后只应剩归档样本会话', () => {
    const sections = [...document.querySelectorAll('section.projects')]
    const agent = sections.find((section) => section.textContent?.includes('项目会话'))
    if (!agent) return false
    const titles = [...agent.querySelectorAll('.session-title')].map((el) => el.textContent ?? '')
    return titles.length === 1 && titles[0].includes('归档样本会话')
  })
  const scopedRows = await page
    .locator('section.projects')
    .filter({ hasText: '项目会话' })
    .locator('.project-name')
    .allTextContents()
  assert(
    scopedRows.length === 1 && scopedRows[0].includes('归档样本会话'),
    `项目二只应有归档样本会话: ${JSON.stringify(scopedRows)}`,
  )
  assert(
    !scopedRows.some((row) => row.includes('你是谁') || row.includes('只回复两个字')),
    `项目一的会话不应漏进项目二: ${JSON.stringify(scopedRows)}`,
  )
  // 行尾星标/归档/移除按钮的 aria-label 也带会话名，按角色+名字会命中多个；
  // 只认行内的名字按钮（与 clickSessionButton 同一口径）。
  const agentSessionSection = page.locator('section.projects').filter({ hasText: '项目会话' })
  const archivedSessionRow = agentSessionSection
    .locator('.project-name')
    .filter({ hasText: '归档样本会话' })
  await agentSessionSection.locator('.archive-view-head').waitFor({ timeout: 10_000 })
  await archivedSessionRow.waitFor({ timeout: 10_000 })
  await page.getByText('1 个月前').waitFor({ timeout: 10_000 })
  // Archived sessions stay clickable; selecting one must not snap away. Poll:
  // the active class lands in a commit after the click, not in the same frame.
  await archivedSessionRow.click()
  await waitDom(
    '归档会话应可选中',
    (expected) =>
      [...document.querySelectorAll('.project-item.active .session-title')].some((el) =>
        (el.textContent ?? '').includes(expected),
      ),
    '归档样本会话',
  )

  // Switch back: project-1 sessions return and the newest (the mid-run
  // created session, last sent to during the retry) becomes active. Poll —
  // the correction effect commits a frame after the list itself renders.
  await page
    .locator('section.projects')
    .first()
    .locator('.project-name')
    .filter({ hasText: 'E2E 测试项目' })
    .click()
  await waitDom('切回项目一后应恢复 2 个会话', () => {
    const sections = [...document.querySelectorAll('section.projects')]
    const agent = sections.find((section) => section.textContent?.includes('项目会话'))
    return agent ? agent.querySelectorAll('.project-name').length === 2 : false
  })
  await waitDom(
    '切回项目一后应选中最近发送的会话',
    (expected) =>
      [...document.querySelectorAll('.project-item.active .session-title')].some((el) =>
        (el.textContent ?? '').includes(expected),
      ),
    '只回复两个字：收到',
  )
  results['project_scoped_list'] = { scoped: true, archived: true, stamp: true }

  // --- 项目归档：手动归档 → 分组 → 仍可选中 → 取消归档 --------------------
  // 项目列表也是「最近 + 归档」两组：归档只把行收起来，目录授权、目录监听
  // 和会话历史都不变，归档的项目仍然可以选中并继续用。
  const projectSection = page.locator('section.projects').first()
  const recentProjects = () =>
    projectSection.locator('.list-groups > ul.project-list > .project-item')
  const project2Row = recentProjects().filter({ hasText: '第二项目' })
  await project2Row.hover()
  await project2Row.locator('.row-more').hover()
  await page.getByRole('menuitem', { name: '归档', exact: true }).click()
  // 归档后项目离开最近列表，面板底部出现吸底的归档入口。
  await projectSection.locator('.archive-entry').waitFor({ timeout: 10_000 })
  assert(
    (await recentProjects().filter({ hasText: '第二项目' }).count()) === 0,
    '归档的项目不应留在最近列表',
  )

  const archivedProjects = (await page.evaluate('window.nioma.projects.list()')) as Array<{
    id: string
    archived?: boolean
  }>
  assert(
    archivedProjects.find((item) => item.id === 'e2e-project-2')?.archived === true,
    '手动归档项目未持久化',
  )

  // 归档列表是独立视图：点底部入口进去，项目仍可选中。
  await projectSection.locator('.archive-entry').click()
  await projectSection.locator('.archive-view-head').waitFor({ timeout: 10_000 })
  const archivedProject2 = projectSection
    .locator('.list-groups > ul.project-list > .project-item')
    .filter({ hasText: '第二项目' })
  await archivedProject2.locator('.project-name').click()
  // 项目二的唯一会话也在归档里：会话面板应切到归档视图并把它显示出来。
  await waitDom('选中归档项目后会话面板应切到归档视图', () => {
    const sections = [...document.querySelectorAll('section.projects')]
    const agent = sections.find((section) => section.textContent?.includes('项目会话'))
    if (!agent) return false
    return (
      Boolean(agent.querySelector('.archive-view-head')) &&
      agent.querySelectorAll('.session-title').length === 1
    )
  })
  await waitDom('归档视图里项目仍应可选中', () =>
    [...document.querySelectorAll('.project-item.active .project-name')].some((el) =>
      (el.textContent ?? '').includes('第二项目'),
    ),
  )

  // 取消归档：回到最近列表，并写成显式 false。
  await archivedProject2.hover()
  await archivedProject2.locator('.row-more').hover()
  await page.getByRole('menuitem', { name: '取消归档', exact: true }).click()
  await projectSection
    .locator('.list-groups > ul.project-list > .project-item')
    .first()
    .waitFor({ state: 'detached', timeout: 10_000 })
  // 从归档视图返回，后面的用例要在最近列表里继续点。
  await projectSection.locator('.archive-view-back').click()
  await projectSection.locator('.archive-view-head').waitFor({ state: 'detached', timeout: 10_000 })
  const restoredProjects = (await page.evaluate('window.nioma.projects.list()')) as Array<{
    id: string
    archived?: boolean
  }>
  assert(
    restoredProjects.find((item) => item.id === 'e2e-project-2')?.archived === false,
    '取消归档应写成显式 false',
  )
  assert(
    (await recentProjects().filter({ hasText: '第二项目' }).count()) === 1,
    '取消归档后项目应回到最近列表',
  )
  // 复原视图：后续用例按项目一的会话断言。
  await recentProjects().filter({ hasText: 'E2E 测试项目' }).locator('.project-name').click()
  results['project_archive'] = { archived: true, selectable: true, restored: true }

  // --- history persistence --------------------------------------------------
  // 默认会话累计 15 个模型轮次（revert 是 UI 动作，不算轮次）：
  // turn1 / 1b / 1c / 1d / 1e / 2 / 4 / 5 / 7 / 8 / 10（11 轮）
  // + turn14 拒绝与单次批准（2 轮）+ turn15 ask_user（1 轮）+ turn11 压力（1 轮）。
  // turn6 之后的轮次都在新建会话 / Chat 会话里，不计入这里。
  const history = (await page.evaluate(
    `window.nioma.session.history(${JSON.stringify(firstSession.id)})`,
  )) as Array<{ status: string; input: string }>
  assert(
    history.length === 15,
    `历史应为 15 轮，实际 ${history.length}: ${JSON.stringify(history.map((t) => t.input?.slice(0, 24)))}`,
  )
  assert(history.every((t) => t.status === 'done'), '历史中存在非 done 轮次')
  results['history'] = { turns: history.length }

  // --- default session is deletable — and must stay deleted -----------------
  // The legacy 'default' used to be hard-protected. Its row now carries the
  // same remove icon as any other, and the latched migration must keep it from
  // coming back on the next boot. 确认走应用内弹窗（ConfirmHost），不是 window.confirm。
  // 行内操作按钮只在悬停整行后由图钉变为可点（pointer-events 也在悬停后才开）。
  const defaultSessionRow = page
    .locator('section.projects')
    .filter({ hasText: '项目会话' })
    .locator('.project-item')
    .filter({ hasText: firstSession.title })
  await defaultSessionRow.hover()
  await defaultSessionRow.locator('.row-more').hover()
  await page.getByRole('menuitem', { name: '移除会话', exact: true }).click()
  await page
    .getByRole('dialog')
    .filter({ hasText: '会从会话列表移除' })
    .getByRole('button', { name: /^移除/ })
    .click()
  await page.locator('.ui-modal-backdrop').waitFor({ state: 'detached', timeout: 5_000 })
  // Poll the DOM end state, not the IPC: the store drops 'default' a beat
  // before React unmounts the row, and a one-shot read races that commit.
  await page.waitForFunction(
    () => {
      const sections = [...document.querySelectorAll('section.projects')]
      const agent = sections.find((section) => section.textContent?.includes('项目会话'))
      if (!agent) return false
      const rows = [...agent.querySelectorAll('.project-name')].map((el) => el.textContent ?? '')
      return (
        rows.length === 1 &&
        rows[0].includes('只回复两个字：收到') &&
        !rows[0].includes('你是谁')
      )
    },
    undefined,
    { timeout: 10_000 },
  )
  const listAfterDelete = (await page.evaluate('window.nioma.session.list()')) as Array<{
    id: string
  }>
  assert(!listAfterDelete.some((s) => s.id === 'default'), '默认会话应从索引中删除')

  // Reboot against the same home: 'default' must not resurrect while the
  // created agent session and the chat session survive untouched.
  await app.close()
  app = await electron.launch({ args: [entry], env })
  const page2 = await app.firstWindow()
  await page2.waitForLoadState('domcontentloaded')
  await page2.getByRole('button', { name: 'Agent', exact: true }).click()
  await page2.getByText('文件与命令工具已启用').waitFor({ timeout: 30_000 })
  const revived = (await page2.evaluate('window.nioma.session.list()')) as Array<{
    id: string
    mode: string
    scope?: string
  }>
  assert(!revived.some((s) => s.id === 'default'), '默认会话删除后重启不应复活')
  assert(
    revived.some((s) => s.id === created.id && s.mode === 'agent'),
    '项目会话应在重启后保留',
  )
  assert(
    revived.some((s) => s.scope === 'general' || s.mode === 'chat'),
    '通用会话应在重启后保留',
  )
  results['default_deletable'] = { deleted: true, resurrected: false }

  console.log(JSON.stringify(results, null, 1))
  console.log('e2e: ok')
} catch (error) {
  console.log('e2e failed after checkpoints:', Object.keys(results).join(', '))
  throw error
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
  rmSync(project2, { recursive: true, force: true })
  // Safety net: if the sandbox ever failed open, do not leave residue.
  rmSync('/Users/Shared/nioma-e2e-sbx.txt', { force: true })
}