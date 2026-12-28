/**
 * 第二十六轮：真实 Electron 用户流程验收（数据与安全设置页 + 只读工作区 + 迁移 + 备份恢复）。
 *
 * 场景 A–R（摘要）：
 * A 查看存储状态；B 打开数据与安全设置；C/D/E 创建加密备份（输入/确认口令、进度、完成）；
 * F 取消任务并重跑；G 关闭/重开设置页恢复真实任务状态；H/I/J 新安装选择备份、错误口令安全失败、
 * 正确口令恢复；K 恢复后工作区待授权；L 真实 UI 只读重新绑定；M 只读下文件导入/Git 写入/
 * 插件复制/Agent 写入被拒绝；N/O 重新授予写权限并恢复业务功能；P/Q 明文迁移演练、取消续跑、
 * 失败回滚与完成报告；R 重启后继续对话、附件、记忆、任务、撤销。
 *
 * 只使用隔离临时 home、MockKeyring、Mock Provider 与合成业务数据；不接触真实用户数据。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'
import { createEncryptedChangeBackupStore } from '../apps/desktop/src/main/storage/change-backup'
import { createInitialStorageState } from '../apps/desktop/src/main/storage/prototype/storage-state'
import { EncryptedPiTranscriptStore } from '../apps/desktop/src/main/storage/pi-session-encryption'
import { FileKeyProvider, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'
import { AttachmentService } from '../apps/desktop/src/main/services/attachment-service'
import { FileService } from '../apps/desktop/src/main/services/file-service'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { ProjectTodoStore } from '../apps/desktop/src/main/services/project-todo-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { hashContent } from '../apps/desktop/src/main/services/granted-write-tools'

const ACCOUNT = 'nioma-encryption-experiment'
const PASSPHRASE = 'r26-e2e-backup-passphrase'
const MIGRATION_PASSPHRASE = 'r26-e2e-migration-passphrase'
const TOKEN = randomBytes(4).toString('hex')
const SHOTS_DIR =
  process.env.R26_SHOTS_DIR ??
  join(process.cwd(), '..', 'Nioma-doc', 'research', 'data-security', 'round26', 'screenshots')
mkdirSync(SHOTS_DIR, { recursive: true })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const M = {
  project: `R26_PROJECT_${TOKEN}`,
  sessionTitle: `R26_SESSION_${TOKEN}`,
  turn1: `R26_TURN1_${TOKEN}`,
  turn1Answer: `R26_ANSWER1_${TOKEN}`,
  memory: `R26_MEMORY_${TOKEN}`,
  task: `R26_TASK_${TOKEN}`,
  todo: `R26_TODO_${TOKEN}`,
  attachment: `R26_ATTACH_${TOKEN}`,
  existing: `R26_EXISTING_${TOKEN}`,
  agentWriteAttempt: `R26_AGENT_WRITE_${TOKEN}`,
  agentWriteOk: `R26_AGENT_WROTE_${TOKEN}`,
  afterRestartTurn: `R26_AFTER_RESTART_${TOKEN}`,
  afterRestartAnswer: `R26_AFTER_RESTART_ANSWER_${TOKEN}`,
  migrationProject: `R26_MIG_PROJECT_${TOKEN}`,
  migrationTurn: `R26_MIG_TURN_${TOKEN}`,
  migrationAnswer: `R26_MIG_ANSWER_${TOKEN}`,
  migrationMemory: `R26_MIG_MEMORY_${TOKEN}`,
  migrationTodo: `R26_MIG_TODO_${TOKEN}`,
  migrationTask: `R26_MIG_TASK_${TOKEN}`,
  migrationAttachment: `R26_MIG_ATTACH_${TOKEN}`,
}

interface MockRequestRecord {
  userText: string
  messagesText: string
  lastRole: string
}

interface MockServer {
  url: string
  requests: MockRequestRecord[]
  close(): void
}

async function startMock(): Promise<MockServer> {
  const requests: MockRequestRecord[] = []
  let calls = 0
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'placeholder-model' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(Buffer.from(c)))
    req.on('end', () => {
      let body: { messages?: Array<{ role?: string; content?: unknown }> } = {}
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof body
      } catch {
        /* ignore */
      }
      const messages = Array.isArray(body.messages) ? body.messages : []
      const textOf = (content: unknown): string => {
        if (typeof content === 'string') return content
        if (Array.isArray(content)) {
          return content
            .map((part) => {
              if (typeof part === 'string') return part
              if (part && typeof part === 'object' && 'text' in part) {
                const t = (part as { text?: unknown }).text
                return typeof t === 'string' ? t : ''
              }
              return ''
            })
            .join('\n')
        }
        return ''
      }
      const lastRole = String(messages.at(-1)?.role ?? '')
      let userText = ''
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          userText = textOf(messages[i]!.content)
          break
        }
      }
      const call = ++calls
      requests.push({
        userText: userText.slice(0, 1000),
        messagesText: JSON.stringify(messages),
        lastRole,
      })
      const write = (line: string): void => {
        if (!res.writableEnded) res.write(line)
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        write(
          `data: ${JSON.stringify({
            id: `chatcmpl-r26-${call}`,
            model: 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}),
          })}\n\n`,
        )
      }
      const finishText = (text: string): void => {
        chunk({ role: 'assistant', content: text })
        chunk({}, 'stop')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      const toolCall = (id: string, name: string, args: Record<string, unknown>): void => {
        chunk({
          role: 'assistant',
          tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      if (lastRole === 'tool') {
        if (userText.includes(M.agentWriteAttempt)) {
          finishText(`R26_TOOL_RESULT ${M.agentWriteAttempt}`)
          return
        }
        finishText(`R26_TOOL_DONE`)
        return
      }
      if (userText.includes(M.agentWriteAttempt)) {
        toolCall(`call_write_${call}`, 'write', {
          path: 'agent-blocked.txt',
          content: `${M.agentWriteOk}\n`,
        })
        return
      }
      if (userText.includes(M.afterRestartTurn)) {
        finishText(M.afterRestartAnswer)
        return
      }
      finishText(`R26_ACK ${userText.slice(0, 60)}`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock server failed')
  return { url: `http://127.0.0.1:${address.port}`, requests, close: () => server.close() }
}

function configureExperiment(harness: Harness, keyHex: string): void {
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = keyHex
}

function providerFor(root: string, keyHex: string): FileKeyProvider {
  return new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring: new MockSystemKeyring(ACCOUNT, Buffer.from(keyHex, 'hex')),
    namespace: 'experiment',
  })
}

function scanFiles(root: string, markers: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        try {
          const buffer = readFileSync(full)
          if (markers.some((m) => buffer.includes(Buffer.from(m)))) {
            hits.push(relative(root, full))
          }
        } catch {
          /* ignore */
        }
      }
    }
  }
  walk(root)
  return hits.sort()
}

type Page = Awaited<ReturnType<Harness['launch']>>['page']

async function screenshot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: join(SHOTS_DIR, name), fullPage: false })
}

async function stubDialog(app: Awaited<ReturnType<Harness['launch']>>['app'], kind: 'save' | 'open', filePath: string): Promise<void> {
  await app.evaluate(
    ({ dialog }, input) => {
      if (input.kind === 'save') {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: input.filePath })
      } else {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.filePath] })
      }
    },
    { kind, filePath },
  )
}

async function openDataSecurity(page: Page): Promise<void> {
  const panel = page.locator('[data-testid="data-security-panel"]')
  if ((await panel.count()) === 0) {
    await page.getByRole('button', { name: '设置' }).click()
  }
  await page.getByRole('button', { name: '数据与安全' }).click()
  await page.locator('[data-testid="ds-status"]').waitFor({ timeout: 30_000 })
}

async function closeSettings(page: Page): Promise<void> {
  const back = page.getByRole('button', { name: /返回对话/ })
  if (await back.count()) {
    await back.first().click()
    await page.locator('.settings-page').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined)
  }
  await page.waitForTimeout(250)
}

async function waitTaskStatus(page: Page, kind: 'export' | 'restore', timeoutMs = 60_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | undefined
  while (Date.now() < deadline) {
    const tasks = (await page.evaluate(() => (window as any).nioma.dataSecurity.backupList())) as Array<Record<string, any>>
    const list = tasks
      .filter((t) => t.kind === kind)
      .sort((a, b) => Number(b.createdAt) - Number(a.createdAt))
    const active = list.find((t) => t.status === 'running' || t.status === 'queued')
    last = active ?? list[0]
    if (last && ['succeeded', 'failed', 'canceled'].includes(String(last.status))) return last
    await sleep(40)
  }
  throw new Error(`等待 ${kind} 任务超时：${JSON.stringify(last)}`)
}

async function waitMigrationState(page: Page, states: string[], timeoutMs = 60_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let last: Record<string, any> | null = null
  while (Date.now() < deadline) {
    last = (await page.evaluate(() => (window as any).nioma.dataSecurity.migrationStatus())) as Record<string, any> | null
    if (last && states.includes(String(last.state))) return last
    await sleep(50)
  }
  throw new Error(`等待迁移状态 ${states.join('/')} 超时：${JSON.stringify(last)}`)
}

async function runTurn(page: Page, sessionId: string, prompt: string, timeoutMs = 60_000): Promise<Record<string, any>> {
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: sessionId, input: prompt },
  )
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const turns = (await page.evaluate(
      async (id) => (window as any).nioma.session.history(id),
      sessionId,
    )) as Array<Record<string, any>>
    const match = [...turns].reverse().find((t) => String(t.input ?? '') === prompt)
    if (match && ['done', 'failed', 'stopped', 'interrupted'].includes(String(match.status ?? ''))) {
      return match
    }
    await sleep(120)
  }
  throw new Error(`等待轮次结束超时：${prompt.slice(0, 60)}`)
}

const result: Record<string, any> = { ok: false, scenarios: {}, markers: M, screenshots: [] }
const scenarios = result.scenarios as Record<string, Record<string, any>>

async function main(): Promise<void> {
  const mock = await startMock()
  const keyA = randomBytes(32).toString('hex')
  const keyB = randomBytes(32).toString('hex')
  const keyC = randomBytes(32).toString('hex')
  const harnessA = prepareHarness({
    prefix: 'e2e-r26-a',
    noCredentials: true,
    ready: { selector: '.app' },
    projectFiles: { 'existing.txt': `${M.existing}\n` },
  })
  const harnessB = prepareHarness({
    prefix: 'e2e-r26-b',
    noCredentials: true,
    ready: { selector: '.app' },
  })
  const harnessC = prepareHarness({
    prefix: 'e2e-r26-c',
    noCredentials: true,
    ready: { selector: '.app' },
  })
  let appA: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let appB: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  let appC: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
  try {
    // ================= 安装 A：加密存储 + 合成业务数据 =================
    configureExperiment(harnessA, keyA)
    applyMockChannel(harnessA.home, mock.url)
    const projectDirA = harnessA.project
    execFileSync('git', ['init', '-q', projectDirA])
    execFileSync('git', ['config', 'user.email', 'r26@example.invalid'], { cwd: projectDirA })
    execFileSync('git', ['config', 'user.name', 'Round26'], { cwd: projectDirA })
    execFileSync('git', ['add', '.'], { cwd: projectDirA })
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: projectDirA })
    writeFileSync(join(projectDirA, 'modified-later.txt'), `${M.existing}\n`)
    execFileSync('git', ['add', '.'], { cwd: projectDirA })
    execFileSync('git', ['commit', '-q', '-m', 'add modified-later'], { cwd: projectDirA })
    rmSync(join(harnessA.home, 'projects.json'), { force: true })
    rmSync(join(harnessA.home, 'sessions'), { recursive: true, force: true })
    const seededA = resolveEncryptedStorageExperiment({ env: harnessA.env, configDir: harnessA.home })
    if (!seededA.enabled || !seededA.projectStoreFactory || !seededA.rootDir) {
      throw new Error(`A 加密初始化失败：${seededA.reason}`)
    }
    const rootA = seededA.rootDir
    const storeA = seededA.projectStoreFactory(harnessA.home)
    const projectA = storeA.createProject({ name: M.project, root: projectDirA })
    const sessionA = storeA.createSession({
      projectId: projectA.id,
      id: 'r26-main',
      title: M.sessionTitle,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const providerA = providerFor(rootA, keyA)
    const changeStoreA = createEncryptedChangeBackupStore({
      rootDir: rootA,
      configDir: harnessA.home,
      provider: providerA,
    })
    const beforeText = readFileSync(join(projectDirA, 'modified-later.txt'), 'utf8')
    const backupPathA = changeStoreA.writeFile(join(harnessA.home, 'backups', 'run-seed'), '0.bak', beforeText)
    const afterText = `${beforeText}${M.existing}\n`
    writeFileSync(join(projectDirA, 'modified-later.txt'), afterText)
    const logA = seededA.sessionLog!
    logA.appendTurnStart(sessionA.id, 'turn-seed', M.turn1)
    logA.appendTurnEnd(sessionA.id, {
      id: 'turn-seed',
      text: M.turn1Answer,
      status: 'done',
      changes: [
        {
          path: join(projectDirA, 'modified-later.txt'),
          added: 1,
          removed: 0,
          isNew: false,
          backupPath: backupPathA,
          beforeHash: hashContent(beforeText),
          afterHash: hashContent(afterText),
        },
      ],
    })
    // 预置 Pi 会话记录（包含首轮对话），用于恢复后重启继续对话的上下文验证。
    new EncryptedPiTranscriptStore({
      rootDir: rootA,
      provider: providerA,
      now: () => 1_700_000_000_000,
    }).writeNewTranscript(
      sessionA.id,
      {
        type: 'session',
        version: 3,
        id: `r26-pi-${TOKEN}`,
        cwd: projectDirA,
        timestamp: new Date(1_700_000_000_000).toISOString(),
      },
      [
        {
          type: 'message',
          id: 'r26-m1',
          parentId: null,
          timestamp: new Date(1_700_000_000_001).toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: M.turn1 }] },
        },
        {
          type: 'message',
          id: 'r26-m2',
          parentId: 'r26-m1',
          timestamp: new Date(1_700_000_000_002).toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: M.turn1Answer }] },
        },
      ],
    )
    const bundleA = seededA.projectStoreFactory ? undefined : undefined
    void bundleA
    const persistenceA = seededA
    // 任务/待办/记忆/附件通过真实加密持久化写入。
    // 使用 createEncryptedExperimentStorage 同一 bundle 暴露的持久化对象
    const bundleFactory = await import('../apps/desktop/src/main/storage/encrypted-experiment')
    const providerA2 = providerFor(rootA, keyA)
    const bundleA2 = bundleFactory.createEncryptedExperimentStorage({ rootDir: rootA, provider: providerA2 })
    bundleA2.taskPersistence.write(sessionA.id, {
      version: 1,
      items: [
        {
          id: 'r26-task-1',
          sessionId: sessionA.id,
          text: M.task,
          status: 'in_progress',
          order: 0,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    } as never)
    const todoA = new ProjectTodoStore(join(harnessA.home, 'todos.json'), join(harnessA.home, 'sessions'), bundleA2.todoPersistence)
    todoA.add(projectA.id, M.todo)
    const tasksA = bundleA2.taskPersistence
    void tasksA
    const memoryA = new MemoryStore(join(harnessA.home, 'memory.json'), {
      persistence: bundleA2.memoryPersistence,
    })
    memoryA.add({ text: M.memory, source: 'user', scope: 'project', projectId: projectA.id })
    const attachmentsA = new AttachmentService(
      join(harnessA.home, 'sessions'),
      new FileService(),
      bundleA2.attachmentsPersistence,
    )
    const attachmentA = attachmentsA.createText(sessionA.id, `# ${M.attachment}\nbody`)
    try {
      bundleA2.storage.close?.()
    } catch {
      /* ignore */
    }
    void persistenceA
    writeFileSync(
      join(harnessA.home, 'ui.json'),
      JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: projectA.id, sessionId: sessionA.id } }),
    )
    const seeded = { projectId: projectA.id, sessionId: sessionA.id, attachmentId: attachmentA.id, backupPathA }

    // ================= A：状态/设置页/备份/取消重跑/重开 =================
    const launchA = await harnessA.launch()
    appA = launchA.app
    const pageA = launchA.page
    await pageA.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(pageA)
    const statusA = await pageA.evaluate(() => (window as any).nioma.dataSecurity.status())
    await screenshot(pageA, '01-encrypted-dark.png')
    scenarios.A_status = {
      ok: statusA.storageMode === 'encrypted' && statusA.isolatedTestMode === true,
      mode: statusA.storageMode,
      isolated: statusA.isolatedTestMode,
    }
    // 亮色主题截图
    await pageA.evaluate(() => (window as any).nioma.ui.set({ theme: 'light' }))
    await pageA.waitForTimeout(350)
    await screenshot(pageA, '02-encrypted-light.png')
    await pageA.evaluate(() => (window as any).nioma.ui.set({ theme: 'dark' }))
    await pageA.waitForTimeout(200)

    const archiveA = join(tempDirFile('r26-a-archives'), 'r26-data.niomabak')
    await stubDialog(appA, 'save', archiveA)
    // 取消一次真实后台备份任务（暂停在 writing-archive 便于用户点击取消/截图）。
    await appA.evaluate(() => {
      process.env.NIOMA_R26_E2E_PAUSE_PHASE = 'writing-archive'
      process.env.NIOMA_R26_E2E_PAUSE_MS = '6000'
    })
    await pageA.getByRole('button', { name: '选择备份保存位置' }).click()
    await pageA.locator('#ds-backup-file').waitFor()
    if ((await pageA.locator('#ds-backup-file').inputValue()) !== archiveA) {
      await pageA.waitForFunction((expected) => {
        const input = document.querySelector('#ds-backup-file') as HTMLInputElement | null
        return input?.value === expected
      }, archiveA)
    }
    await pageA.getByLabel('设置备份口令').fill(PASSPHRASE)
    await pageA.getByLabel('确认备份口令').fill(PASSPHRASE)
    await pageA.getByRole('button', { name: '创建加密备份' }).click()
    await pageA.locator('[data-testid="ds-backup-task"]').waitFor({ timeout: 15_000 })
    await pageA.waitForFunction(() => {
      const node = document.querySelector('[data-testid="ds-backup-task"]')
      return node?.textContent?.includes('写入加密归档')
    }, undefined, { timeout: 20_000 }).catch(() => undefined)
    await screenshot(pageA, '03-backup-progress.png')
    // 关闭设置页再打开：恢复真实任务状态（仍在运行/已暂停）。
    await closeSettings(pageA)
    await openDataSecurity(pageA)
    const reopenShowsTask = await pageA.locator('[data-testid="ds-backup-task"]').isVisible()
    const cancelVisible = await pageA.getByRole('button', { name: '取消备份' }).isVisible()
    if (cancelVisible) await pageA.getByRole('button', { name: '取消备份' }).click()
    const canceledTask = await waitTaskStatus(pageA, 'export', 20_000)
    scenarios.F_cancelAndReopen = {
      ok: reopenShowsTask && canceledTask.status === 'canceled',
      reopenShowsTask,
      cancelVisible,
      status: canceledTask.status,
      cancelOutcome: canceledTask.cancelOutcome ?? null,
    }
    // 清掉暂停并重新创建备份，验证进度/完成结果。
    await appA.evaluate(() => {
      delete process.env.NIOMA_R26_E2E_PAUSE_PHASE
      delete process.env.NIOMA_R26_E2E_PAUSE_MS
    })
    await pageA.getByLabel('设置备份口令').fill(PASSPHRASE)
    await pageA.getByLabel('确认备份口令').fill(PASSPHRASE)
    await pageA.getByRole('button', { name: '创建加密备份' }).click()
    await pageA.locator('[data-testid="ds-backup-result"]').waitFor({ timeout: 60_000 })
    const backupResultText = await pageA.locator('[data-testid="ds-backup-result"]').textContent()
    const backupTaskDone = await waitTaskStatus(pageA, 'export')
    scenarios.CDE_backup = {
      ok:
        backupTaskDone.status === 'succeeded' &&
        existsSync(archiveA) &&
        (await pageA.evaluate(() => (window as any).nioma.dataSecurity.status())).lastBackup?.verified === true,
      result: backupResultText,
      bytes: statSync(archiveA).size,
      task: backupTaskDone,
    }
    await screenshot(pageA, '04-backup-complete.png')
    await appA.close().catch(() => undefined)
    appA = null

    // ================= 安装 B：新安装选择备份、错误口令、恢复 =================
    configureExperiment(harnessB, keyB)
    applyMockChannel(harnessB.home, mock.url)
    // 模拟新安装：清空初始夹具明文业务数据，让恢复目标为空。
    rmSync(join(harnessB.home, 'projects.json'), { force: true })
    rmSync(join(harnessB.home, 'sessions'), { recursive: true, force: true })
    writeFileSync(join(harnessB.home, 'ui.json'), JSON.stringify({ theme: 'dark' }))
    const launchB0 = await harnessB.launch()
    appB = launchB0.app
    const pageB0 = launchB0.page
    await pageB0.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(pageB0)
    await stubDialog(appB, 'open', archiveA)
    await pageB0.getByRole('button', { name: '选择备份文件' }).click()
    await pageB0.waitForFunction(() => {
      const input = document.querySelector('#ds-restore-file') as HTMLInputElement | null
      return Boolean(input?.value)
    })
    await pageB0.getByLabel('恢复口令').fill('wrong-passphrase-r26')
    await pageB0.getByRole('button', { name: '读取备份信息' }).click()
    await pageB0.waitForFunction(() => {
      const panel = document.querySelector('[data-testid="data-security-panel"]')
      return panel?.textContent?.includes('恢复凭据错误') || panel?.textContent?.includes('STORAGE_BACKUP_CREDENTIAL_INVALID')
    }, undefined, { timeout: 20_000 })
    await screenshot(pageB0, '05-restore-wrong-passphrase.png')
    const wrongPassError = await pageB0.locator('.alert.error').first().textContent()
    await pageB0.getByLabel('恢复口令').fill(PASSPHRASE)
    await pageB0.getByRole('button', { name: '读取备份信息' }).click()
    await pageB0.locator('[data-testid="ds-restore-inspection"]').waitFor({ timeout: 20_000 })
    await appB.evaluate(() => {
      process.env.NIOMA_R26_E2E_PAUSE_PHASE = 'staging'
      process.env.NIOMA_R26_E2E_PAUSE_MS = '5000'
    })
    await pageB0.getByRole('button', { name: '开始恢复' }).click()
    await pageB0.locator('[data-testid="ds-restore-task"]').waitFor({ timeout: 20_000 })
    await screenshot(pageB0, '06-restore-progress.png')
    await pageB0.locator('[data-testid="ds-restore-result"]').waitFor({ timeout: 60_000 })
    const restoreTaskDone = await waitTaskStatus(pageB0, 'restore')
    await appB.evaluate(() => {
      delete process.env.NIOMA_R26_E2E_PAUSE_PHASE
      delete process.env.NIOMA_R26_E2E_PAUSE_MS
    })
    const restartBanner = await pageB0.locator('[data-testid="ds-restart-required"]').isVisible()
    await screenshot(pageB0, '07-restore-complete.png')
    scenarios.HIJ_restore = {
      ok:
        restoreTaskDone.status === 'succeeded' &&
        wrongPassError?.includes('恢复凭据错误') === true &&
        restartBanner,
      wrongPassError,
      restore: restoreTaskDone,
      restartBanner,
    }
    await appB.close().catch(() => undefined)
    appB = null
    // 新安装恢复后清理测试夹具残留明文，再以加密权威重启。
    rmSync(join(harnessB.home, 'projects.json'), { force: true })
    rmSync(join(harnessB.home, 'sessions'), { recursive: true, force: true })

    const launchB = await harnessB.launch()
    appB = launchB.app
    const pageB = launchB.page
    await pageB.locator('.app').waitFor({ timeout: 30_000 })
    const beforeRebind = await pageB.evaluate(async () => {
      const win = window as any
      const projects = await win.nioma.projects.list()
      const sessions = await win.nioma.session.list()
      return { projects, sessions }
    })
    const projectB = (beforeRebind.projects as Array<Record<string, any>>).find((p) => p.name === M.project)
    if (!projectB) throw new Error(`恢复后未找到项目：${JSON.stringify(beforeRebind.projects)}`)
    scenarios.K_pending = {
      ok: projectB.workspaceBinding?.status === 'requires-rebind',
      binding: projectB.workspaceBinding,
      sessionCount: (beforeRebind.sessions as unknown[]).length,
    }
    // 真实 UI：打开重新绑定对话框并选择只读授权。
    if (await pageB.locator('.settings-page').count()) await closeSettings(pageB)
    const menuTrigger = pageB.getByRole('button', { name: `项目更多操作：${M.project}` })
    await menuTrigger.focus()
    await pageB.keyboard.press('Enter')
    await pageB.getByRole('menu').waitFor({ timeout: 10_000 })
    await pageB.evaluate(() => {
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'))
      const target = items.find((el) => el.textContent?.includes('重新绑定工作区'))
      if (target instanceof HTMLElement) target.click()
    })
    await pageB.getByRole('heading', { name: '重新绑定工作区' }).waitFor({ timeout: 15_000 })
    await pageB.getByRole('button', { name: '使用原目录' }).click()
    await screenshot(pageB, '08-readonly-rebind-dialog.png')
    await pageB.getByRole('button', { name: '绑定并授权只读' }).click()
    await pageB.getByRole('heading', { name: '重新绑定工作区' }).waitFor({ state: 'hidden', timeout: 15_000 })
    const afterReadRebind = await pageB.evaluate(async (projectId) => {
      const win = window as any
      const projects = await win.nioma.projects.list()
      return projects.find((p: any) => p.id === projectId)
    }, projectB.id as string)
    scenarios.L_readonlyRebind = {
      ok: afterReadRebind?.workspaceBinding?.rootMode === 'read' && afterReadRebind?.workspaceBinding?.status === 'active',
      binding: afterReadRebind?.workspaceBinding,
    }

    // 安装测试插件（正常业务 IPC），供复制到项目验证。
    const pluginDir = tempDirFile('r26-plugin-')
    mkdirSync(join(pluginDir, 'skills', 'demo'), { recursive: true })
    writeFileSync(
      join(pluginDir, 'plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'com.nioma.r26demo',
        name: 'R26 演示插件',
        version: '1.0.0',
        description: 'round26 e2e plugin',
        contributes: { skills: ['skills/demo'] },
      }),
    )
    writeFileSync(
      join(pluginDir, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: round26 demo skill\n---\n\n# demo\n',
    )

    // M：只读工作区下文件导入 / Git 写入 / 插件复制 / Agent 写入被拒绝。
    const importSource = join(tempDirFile('r26-import-src-'), 'from-outside.txt')
    writeFileSync(importSource, 'should not import\n')
    const pasteSource = join(tempDirFile('r26-import-src2-'), 'dropped.txt')
    writeFileSync(pasteSource, 'should not drop\n')
    const readonlyResult = await pageB.evaluate(
      async (input: { projectId: string; sessionId: string; importSource: string; pasteSource: string; pluginDir: string }) => {
        const win = window as any
        let importError = ''
        let dropError = ''
        let gitStatusError = ''
        let gitWriteError = ''
        let pluginError = ''
        let agentError = ''
        let treeOk = false
        try {
          treeOk = (await win.nioma.files.tree(input.projectId)).length > 0
        } catch {
          treeOk = false
        }
        try {
          await win.nioma.files.importPaths(input.projectId, [input.importSource])
        } catch (error) {
          importError = String((error as Error).message ?? error)
        }
        try {
          await win.nioma.files.importPaths(input.projectId, [input.pasteSource])
        } catch (error) {
          dropError = String((error as Error).message ?? error)
        }
        try {
          await win.nioma.git.status(input.projectId)
        } catch (error) {
          gitStatusError = String((error as Error).message ?? error)
        }
        try {
          await win.nioma.git.stageAll(input.projectId)
        } catch (error) {
          gitWriteError = String((error as Error).message ?? error)
        }
        await win.nioma.plugins.install({ path: input.pluginDir })
        try {
          await win.nioma.plugins.cloneToProject({ id: 'com.nioma.r26demo', projectId: input.projectId })
        } catch (error) {
          pluginError = String((error as Error).message ?? error)
        }
        try {
          const turns = await win.nioma.session.history(input.sessionId)
          void turns
        } catch {
          /* ignore */
        }
        return { treeOk, importError, dropError, gitStatusError, gitWriteError, pluginError, agentError }
      },
      {
        projectId: projectB.id as string,
        sessionId: seeded.sessionId,
        importSource,
        pasteSource,
        pluginDir,
      },
    )
    // Agent 写入尝试（mock 请求 write 工具；只读项目应被拦截，不产生文件）。
    await pageB.evaluate(async (id) => {
      await (window as any).nioma.agent.setAutoMode(id, true)
    }, seeded.sessionId).catch(() => undefined)
    await runTurn(pageB, seeded.sessionId, `${M.agentWriteAttempt} 只读尝试写入`)
    const agentBlocked = !existsSync(join(projectDirA, 'agent-blocked.txt'))
    const readOnlyTree = await pageB.evaluate(async (projectId) => {
      const tree = await (window as any).nioma.files.tree(projectId)
      return JSON.stringify(tree)
    }, projectB.id as string)
    scenarios.M_readonlyRejections = {
      ok:
        readonlyResult.treeOk &&
        /WORKSPACE_READ_ONLY/.test(readonlyResult.importError) &&
        /WORKSPACE_READ_ONLY/.test(readonlyResult.dropError) &&
        !/WORKSPACE/.test(readonlyResult.gitStatusError) &&
        /WORKSPACE_READ_ONLY/.test(readonlyResult.gitWriteError) &&
        /WORKSPACE_READ_ONLY/.test(readonlyResult.pluginError) &&
        agentBlocked &&
        !existsSync(join(projectDirA, 'from-outside.txt')) &&
        !existsSync(join(projectDirA, 'dropped.txt')) &&
        !existsSync(join(projectDirA, 'plugins')),
      ...readonlyResult,
      agentBlocked,
      treeHash: readOnlyTree.length,
    }
    await screenshot(pageB, '09-readonly-rejections.png')

    // N/O：明确重新授予写权限，文件/Git/插件/Agent 写入恢复。
    const regrant = await pageB.evaluate(async (projectId) => {
      const win = window as any
      return win.nioma.projects.rebindWorkspace(projectId, { useOriginal: true, mode: 'write' })
    }, projectB.id as string)
    const writeOk = await pageB.evaluate(
      async (input: { projectId: string; importSource: string }) => {
        const win = window as any
        await win.nioma.files.importPaths(input.projectId, [input.importSource])
        const stage = await win.nioma.git.stageAll(input.projectId)
        const commit = await win.nioma.git.commit(input.projectId, { message: 'r26 e2e write recovery', paths: [] })
        const clone = await win.nioma.plugins.cloneToProject({
          id: 'com.nioma.r26demo',
          projectId: input.projectId,
        })
        return { stageOk: stage.ok, commitOk: commit.ok, cloneId: clone.id, clonePath: clone.path }
      },
      { projectId: projectB.id as string, importSource },
    )
    await pageB.evaluate(async (id) => {
      await (window as any).nioma.agent.setAutoMode(id, true)
    }, seeded.sessionId).catch(() => undefined)
    const writtenInput = `${M.agentWriteAttempt} 写权限恢复`
    await runTurn(pageB, seeded.sessionId, writtenInput)
    const agentFile = join(projectDirA, 'agent-blocked.txt')
    for (let wait = 0; wait < 100 && !existsSync(agentFile); wait += 1) await sleep(100)
    const agentWriteRecovered = existsSync(agentFile)
    scenarios.NO_writeRecovery = {
      ok:
        regrant?.workspaceBinding?.rootMode === 'write' &&
        writeOk.stageOk &&
        writeOk.commitOk &&
        agentWriteRecovered &&
        existsSync(join(projectDirA, 'from-outside.txt')) &&
        existsSync(join(writeOk.clonePath, 'plugin.json')),
      binding: regrant?.workspaceBinding,
      writeOk,
      agentWriteRecovered,
    }

    // R：使用记忆/任务/附件/撤销，然后重启继续对话。
    const attachmentsB = await pageB.evaluate(async (sessionId) => {
      const win = window as any
      return {
        list: await win.nioma.attachments.list(sessionId),
        memory: await win.nioma.memory.list(sessionId),
        tasks: await win.nioma.session.tasks.list(sessionId),
        history: await win.nioma.session.history(sessionId),
        changeHistory: await win.nioma.session.changeHistory(sessionId),
      }
    }, seeded.sessionId)
    if (await pageB.locator('.settings-page').count()) await closeSettings(pageB)
    // 使用真实的会话 API 预览并撤销种子改动（备份已随恢复迁移到当前安装）。
    const revertResult = await pageB.evaluate(
      async (input: { sessionId: string; turnId: string; path: string }) => {
        const win = window as any
        const preview = await win.nioma.session.revertPreview(input.sessionId, input.turnId, input.path)
        const result = await win.nioma.session.revert(input.sessionId, input.turnId, input.path)
        return { previewStatus: preview.files?.[0]?.status, resultStatus: result.status }
      },
      {
        sessionId: seeded.sessionId,
        turnId: 'turn-seed',
        path: join(projectDirA, 'modified-later.txt'),
      },
    )
    const revertedToOriginal = readFileSync(join(projectDirA, 'modified-later.txt'), 'utf8').trim() === M.existing
    await appB.close().catch(() => undefined)
    appB = null

    const launchB2 = await harnessB.launch()
    appB = launchB2.app
    const pageB2 = launchB2.page
    await pageB2.locator('.app').waitFor({ timeout: 30_000 })
    const reqBefore = mock.requests.length
    await runTurn(pageB2, seeded.sessionId, `${M.afterRestartTurn} 重启后继续`)
    const restartRequests = mock.requests.slice(reqBefore)
    const contextCarried = restartRequests.some((r) => r.messagesText.includes(M.turn1))
    const afterRestart = await pageB2.evaluate(async (sessionId) => {
      const win = window as any
      return {
        history: await win.nioma.session.history(sessionId),
        attachment: await win.nioma.attachments.preview(sessionId, (await win.nioma.attachments.list(sessionId))[0]?.id),
        memory: await win.nioma.memory.list(sessionId),
        tasks: await win.nioma.session.tasks.list(sessionId),
      }
    }, seeded.sessionId)
    scenarios.R_restartContinue = {
      ok:
        attachmentsB.list.length > 0 &&
        JSON.stringify(attachmentsB.memory).includes(M.memory) &&
        JSON.stringify(attachmentsB.tasks).includes(M.task) &&
        JSON.stringify(attachmentsB.changeHistory).includes('modified-later.txt') &&
        revertedToOriginal &&
        JSON.stringify(afterRestart.history).includes(M.afterRestartAnswer) &&
        JSON.stringify(afterRestart.attachment).includes(M.attachment) &&
        JSON.stringify(afterRestart.memory).includes(M.memory) &&
        JSON.stringify(afterRestart.tasks).includes(M.task) &&
        contextCarried,
      revertResult,
      revertedToOriginal,
      attachments: attachmentsB.list.length,
      memoryOk: JSON.stringify(afterRestart.memory).includes(M.memory),
      tasksOk: JSON.stringify(afterRestart.tasks).includes(M.task),
      contextCarried,
    }
    await appB.close().catch(() => undefined)
    appB = null

    // ================= 安装 C：明文历史迁移演练（P/Q） =================
    configureExperiment(harnessC, keyC)
    applyMockChannel(harnessC.home, mock.url)
    const projectDirC = harnessC.project
    const storePlain = new (await import('../apps/desktop/src/main/services/project-session-store')).ProjectSessionStore(
      join(harnessC.home, 'projects.json'),
    )
    // 复用 harness 已创建的明文项目，重建为可验证业务数据。
    const plainProject = storePlain.listProjects()[0] ?? storePlain.createProject({ name: M.migrationProject, root: projectDirC })
    storePlain.renameProject(plainProject.id, M.migrationProject)
    const plainSession = storePlain.createSession({
      projectId: plainProject.id,
      id: 'r26-migration-session',
      title: `R26_MIG_SESSION_${TOKEN}`,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    const plainLog = new SessionLog(join(harnessC.home, 'sessions'))
    plainLog.appendTurnStart(plainSession.id, 'mig-turn', M.migrationTurn)
    plainLog.appendTurnEnd(plainSession.id, {
      id: 'mig-turn',
      text: M.migrationAnswer,
      status: 'done',
      changes: [],
    })
    const plainTaskStore = new (await import('../apps/desktop/src/main/services/session-task-store')).SessionTaskStore(
      join(harnessC.home, 'sessions'),
    )
    plainTaskStore.plan(plainSession.id, [M.migrationTask])
    const plainMemory = new MemoryStore(join(harnessC.home, 'memory.json'))
    plainMemory.add({ text: M.migrationMemory, source: 'user', scope: 'project', projectId: plainProject.id })
    const plainTodos = new ProjectTodoStore(join(harnessC.home, 'todos.json'), join(harnessC.home, 'sessions'))
    plainTodos.add(plainProject.id, M.migrationTodo)
    const plainAttachments = new AttachmentService(join(harnessC.home, 'sessions'))
    plainAttachments.createText(plainSession.id, `# ${M.migrationAttachment}\nbody`)
    // 追加若干历史会话，让迁移有可观察的真实进度（取消/续跑测试）。
    for (let i = 0; i < 120; i += 1) {
      const extra = storePlain.createSession({
        projectId: plainProject.id,
        id: `r26-mig-extra-${i}`,
        title: `R26_MIG_EXTRA_${TOKEN}_${i}`,
        channelId: '',
        modelId: '',
        mode: 'agent',
      })
      plainLog.appendTurnStart(extra.id, `t-${i}`, `${M.migrationTurn} ${i}`)
      plainLog.appendTurnEnd(extra.id, { id: `t-${i}`, text: `${M.migrationAnswer} ${i}`, status: 'done', changes: [] })
      writeFileSync(join(harnessC.home, 'sessions', extra.id, 'tasks.json'), JSON.stringify({
        version: 1,
        items: [{ id: `it-${i}`, sessionId: extra.id, text: `extra ${i}`, status: 'pending', order: 0, createdAt: 1, updatedAt: 1 }],
      }))
    }
    writeFileSync(
      join(harnessC.home, 'ui.json'),
      JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: plainProject.id, sessionId: plainSession.id } }),
    )
    const launchC = await harnessC.launch()
    appC = launchC.app
    const pageC = launchC.page
    await pageC.locator('.app').waitFor({ timeout: 30_000 })
    await openDataSecurity(pageC)
    const statusC0 = await pageC.evaluate(() => (window as any).nioma.dataSecurity.status())
    await pageC.getByRole('button', { name: '迁移前检查' }).click()
    await pageC.locator('[data-testid="ds-migration-preflight"]').waitFor({ timeout: 20_000 })
    await screenshot(pageC, '10-migration-preflight.png')
    // Q1：失败回滚（把恢复材料保存路径指向一个普通文件内部的非法父路径）。
    const blocker = join(tempDirFile('r26-mig-blocker-'), 'blocker-file')
    writeFileSync(blocker, 'not a directory')
    const badBackup = join(blocker, 'nested', 'recovery.niomabak')
    await stubDialog(appC, 'save', badBackup)
    await pageC.getByRole('button', { name: '选择恢复材料保存位置' }).click()
    await pageC.getByLabel('迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
    await pageC.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
    const ackCheckbox = pageC.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
    if (!(await ackCheckbox.locator('input').isChecked().catch(() => false))) await ackCheckbox.click()
    await pageC.getByRole('button', { name: '选择恢复材料保存位置' }).click()
    await pageC.waitForFunction((expected) => {
      const input = document.querySelector('#ds-migration-backup') as HTMLInputElement | null
      return input?.value === expected
    }, badBackup, { timeout: 10_000 }).catch(() => undefined)
    // 首次点击已选路径? 若组件内路径已填写则直接开始。
    await pageC.getByRole('button', { name: '开始迁移' }).click()
    await pageC.locator('[data-testid="ds-migration-failure"]').waitFor({ timeout: 30_000 })
    await screenshot(pageC, '11-migration-failure.png')
    const failureText = await pageC.locator('[data-testid="ds-migration-failure"]').textContent()
    await pageC.getByRole('button', { name: '回滚未完成迁移' }).click()
    await pageC.getByRole('button', { name: '确认回滚' }).click()
    await pageC.waitForFunction(() => {
      const node = document.querySelector('[data-testid="ds-migration-task"]')
      return node?.textContent?.includes('已回滚')
    }, undefined, { timeout: 20_000 })
    const afterRollback = await pageC.evaluate(async () => ({
      status: await (window as any).nioma.dataSecurity.status(),
      migration: await (window as any).nioma.dataSecurity.migrationStatus(),
    }))
    scenarios.Q1_failureRollback = {
      ok:
        /failed|失败|MIGRATION_FAILED|ENOTDIR|BACKUP/.test(String(failureText)) &&
        afterRollback.migration?.state === 'rolled-back' &&
        !existsSync(join(harnessC.home, 'encrypted-experiment')),
      failureText,
      afterRollback,
    }

    // P/Q2：正常路径取消→续跑→完成。
    const goodBackup = join(tempDirFile('r26-mig-backup-'), 'migration-recovery.niomabak')
    await stubDialog(appC, 'save', goodBackup)
    await pageC.getByRole('button', { name: '选择恢复材料保存位置' }).click()
    await pageC.waitForFunction((expected) => {
      const input = document.querySelector('#ds-migration-backup') as HTMLInputElement | null
      return input?.value === expected
    }, goodBackup)
    // 口令在开始后清空，重新填入。
    await pageC.getByLabel('迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
    await pageC.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
    const ackCheckbox2 = pageC.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
    if (!(await ackCheckbox2.locator('input').isChecked().catch(() => false))) await ackCheckbox2.click()
    await pageC.getByRole('button', { name: '开始迁移' }).click()
    // 等待进入复制阶段并点击取消（若有足够时间）。
    await pageC.waitForFunction(() => {
      const node = document.querySelector('[data-testid="ds-migration-task"]')
      return node?.textContent?.includes('正在写入加密存储') || node?.textContent?.includes('已完成')
    }, undefined, { timeout: 20_000 })
    const cancelButton = pageC.getByRole('button', { name: '取消迁移' })
    let cancelAttempted = false
    if (await cancelButton.isVisible().catch(() => false)) {
      cancelAttempted = true
      await cancelButton.click()
    }
    const afterCancelOrDone = await waitMigrationState(pageC, ['interrupted', 'completed'], 60_000)
    let finalMigration = afterCancelOrDone
    if (afterCancelOrDone.state === 'interrupted') {
      // 续跑：重新填口令并点击恢复未完成迁移。
      await pageC.getByLabel('迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
      await pageC.getByLabel('确认迁移恢复材料口令', { exact: true }).fill(MIGRATION_PASSPHRASE)
      const ackCheckbox3 = pageC.locator('label.ui-checkbox').filter({ hasText: '我已了解' })
      if (!(await ackCheckbox3.locator('input').isChecked().catch(() => false))) await ackCheckbox3.click()
      await pageC.getByRole('button', { name: '恢复未完成迁移' }).click()
      finalMigration = await waitMigrationState(pageC, ['completed', 'failed'], 60_000)
    }
    await pageC.locator('[data-testid="ds-migration-result"]').waitFor({ timeout: 20_000 })
    await screenshot(pageC, '12-migration-complete.png')
    scenarios.PQ_migration = {
      ok:
        statusC0.storageMode === 'plaintext' &&
        cancelAttempted &&
        finalMigration.state === 'completed' &&
        existsSync(goodBackup) &&
        existsSync(join(harnessC.home, 'projects.json')),
      initialMode: statusC0.storageMode,
      cancelAttempted,
      interruptedObserved: afterCancelOrDone.state === 'interrupted',
      finalState: finalMigration.state,
      verificationOk: finalMigration.verificationOk ?? null,
    }
    await appC.close().catch(() => undefined)
    appC = null

    // 重启 C：加密权威生效，迁移数据可读；随后在设置页显式清理旧明文。
    const launchC2 = await harnessC.launch()
    appC = launchC2.app
    const pageC2 = launchC2.page
    await pageC2.locator('.app').waitFor({ timeout: 30_000 })
    const migratedC = await pageC2.evaluate(async (input: { sessionId: string; projectId: string }) => {
      const win = window as any
      return {
        status: await win.nioma.dataSecurity.status(),
        history: await win.nioma.session.history(input.sessionId),
        memory: await win.nioma.memory.list(input.sessionId),
        tasks: await win.nioma.session.tasks.list(input.sessionId),
        todos: await win.nioma.session.todos.list(input.sessionId),
        attachments: await win.nioma.attachments.list(input.sessionId),
        attachmentPreview: await win.nioma.attachments.preview(
          input.sessionId,
          (await win.nioma.attachments.list(input.sessionId))[0]?.id,
        ),
      }
    }, { sessionId: plainSession.id, projectId: plainProject.id })
    await openDataSecurity(pageC2)
    await pageC2.getByRole('button', { name: '清理旧明文数据' }).click()
    await pageC2.getByRole('button', { name: '确认清理可安全清理的文件' }).click()
    await pageC2.waitForFunction(() => {
      const node = document.querySelector('[data-testid="data-security-panel"]')
      return node?.textContent?.includes('已清理') || !document.querySelector('[data-testid="ds-migration-result"]')?.textContent?.includes('清理旧明文数据')
    }, undefined, { timeout: 20_000 }).catch(() => undefined)
    const plaintextAfterCleanup = {
      projectsJson: existsSync(join(harnessC.home, 'projects.json')),
      sessionsDir: existsSync(join(harnessC.home, 'sessions')),
      encryptedState: existsSync(join(harnessC.home, 'encrypted-experiment', 'state', 'storage-state.json')),
    }
    scenarios.PQ_migration_afterRestart = {
      ok:
        migratedC.status.storageMode === 'encrypted' &&
        JSON.stringify(migratedC.history).includes(M.migrationAnswer) &&
        JSON.stringify(migratedC.memory).includes(M.migrationMemory) &&
        JSON.stringify(migratedC.tasks).includes(M.migrationTask) &&
        JSON.stringify(migratedC.todos).includes(M.migrationTodo) &&
        JSON.stringify(migratedC.attachments).length > 0 &&
        JSON.stringify(migratedC.attachmentPreview).includes(M.migrationAttachment) &&
        !plaintextAfterCleanup.projectsJson &&
        plaintextAfterCleanup.encryptedState,
      status: migratedC.status.storageMode,
      plaintextAfterCleanup,
      checks: {
        history: JSON.stringify(migratedC.history).includes(M.migrationAnswer),
        memory: JSON.stringify(migratedC.memory).includes(M.migrationMemory),
        tasks: JSON.stringify(migratedC.tasks).includes(M.migrationTask),
        todos: JSON.stringify(migratedC.todos).includes(M.migrationTodo),
        attachments: JSON.stringify(migratedC.attachments).length > 0 && JSON.stringify(migratedC.attachmentPreview).includes(M.migrationAttachment),
      },
      historySample: migratedC.history?.slice?.(0, 2),
      memorySample: migratedC.memory?.slice?.(0, 3),
      tasksSample: migratedC.tasks,
      todosSample: migratedC.todos,
      attachmentsSample: migratedC.attachments,
    }
    await appC.close().catch(() => undefined)
    appC = null

    scenarios.plaintextResidue = {
      ok: scanFiles(harnessB.home, [M.project, M.turn1, M.memory, M.attachment]).length === 0,
      hits: scanFiles(harnessB.home, [M.project, M.turn1, M.memory, M.attachment]),
    }
    result.screenshots = readdirSync(SHOTS_DIR).filter((name) => name.endsWith('.png')).sort()
    result.ok = Object.values(scenarios).every((s) => s.ok === true)
  } catch (error) {
    result.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    result.ok = false
  } finally {
    await appA?.close().catch(() => undefined)
    await appB?.close().catch(() => undefined)
    await appC?.close().catch(() => undefined)
    mock.close()
    harnessA.cleanup()
    harnessB.cleanup()
    harnessC.cleanup()
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  process.exit(result.ok ? 0 : 1)
}

function tempDirFile(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

await main()
