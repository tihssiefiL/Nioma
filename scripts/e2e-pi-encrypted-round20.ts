/**
 * 第二十轮：Pi 加密会话记录（inMemory + Nioma 加密追加存储）的隔离 Electron E2E。
 *
 * 使用隔离临时 home、随机测试根密钥、本地 Mock Provider、真实 Electron /
 * utilityProcess / Pi SDK 会话链路；不读取真实用户数据、不调用付费模型。
 *
 * 覆盖：P16 分叉、P17 上下文压缩、P18 多 Agent 委派、P20 任务取消、P21 进程中断
 * 恢复、P25 加密备份恢复后继续对话、P28 加密文件撤销，以及 Pi 加密会话新增场景
 * P33–P41（记录生成/无明文/工具配对、重启恢复、rewind、模型切换、多子 Agent 并发、
 * 大工具结果、主进程异常退出与未完成工具调用、多会话并发写入、损坏/缺失 fail-closed）。
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { ask, prepareHarness, type Harness } from './lib/e2e-harness'
import { applyMockChannel } from './lib/agent-eval/fixtures'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'
import {
  EncryptedPiTranscriptStore,
  PiTranscriptError,
  piTranscriptPaths,
  PiTranscriptKeyProvider,
} from '../apps/desktop/src/main/storage/pi-session-encryption'
import { MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'

const MARKERS = [
  'E2E_READ_ACTION',
  'E2E_WRITE_ACTION',
  'E2E_FAIL_ACTION',
  'E2E_RECOVER_MARKER',
  'E2E_ANSWER_MARKER',
  'E2E_WRITE_MARKER',
  'E2E_THINK_MARKER',
  'RESTART_CONTINUITY_MARKER',
  'FORK_CONTINUE_MARKER',
  'REWIND_BRANCH_MARKER',
  'E2E_COMPACT_SUMMARY_MARKER',
  'P17_COMPACT_TURN',
  'P17_AFTER_COMPACT_MARKER',
  'E2E_DELEGATE_ACTION',
  'E2E_CHILD_ACTION',
  'E2E_CHILD_ANSWER_MARKER',
  'E2E_DELEGATE_MULTI_ACTION',
  'E2E_CHILD_CONCURRENT_A',
  'E2E_CHILD_CONCURRENT_B',
  'E2E_SLOW_PARTIAL_MARKER',
  'KILL_RUNTIME_MARKER',
  'RECOVERED_AFTER_RUNTIME_KILL',
  'E2E_CRASH_TOOL_ACTION',
  'CRASH_TOOL_RUN',
  'AFTER_CRASH_RESUME_MARKER',
  'E2E_READ_LARGE_ACTION',
  'E2E_LARGE_ANSWER_MARKER',
  'P40_CONCURRENT_A_MARKER',
  'P40_CONCURRENT_B_MARKER',
  'P41_CORRUPT_SENTINEL',
  'P25_RESTORE_CONTINUE_MARKER',
  'P16_FORK_CHILD_MARKER',
  'P20_CANCEL_TURN_MARKER',
  'P20_AFTER_CANCEL_MARKER',
  'P36_MODEL_SWITCH_MARKER',
]

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

interface MockRequestRecord {
  call: number
  model: string
  userText: string
  lastRole: string
  messagesText: string
  isSummary: boolean
}

interface MockServer {
  url: string
  requests: MockRequestRecord[]
  close(): void
}

async function startMockProvider(): Promise<MockServer> {
  const requests: MockRequestRecord[] = []
  let calls = 0
  const textOf = (content: unknown): string => {
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'string' ? part : String((part as { text?: string })?.text ?? '')))
        .join('\n')
    }
    return ''
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }))
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(raw) as Record<string, unknown>
      } catch {
        body = {}
      }
      const messages = Array.isArray(body.messages)
        ? (body.messages as Array<{ role?: string; content?: unknown }>)
        : []
      const last = messages[messages.length - 1]
      const lastRole = String(last?.role ?? '')
      const lastIsTool = lastRole === 'tool'
      const textOfLast = textOf(last?.content)
      let userText = ''
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          userText = textOf(messages[i]!.content)
          break
        }
      }
      const toolResultText = messages
        .filter((m) => m.role === 'tool')
        .map((m) => textOf(m.content))
        .join('\n')
      const isSummary =
        raw.includes('context summarization assistant') || raw.includes('<conversation>')
      const call = ++calls
      const record: MockRequestRecord = {
        call,
        model: String(body.model ?? ''),
        userText: userText.slice(0, 2000),
        lastRole,
        messagesText: JSON.stringify(messages),
        isSummary,
      }
      requests.push(record)

      let closed = false
      res.on('close', () => {
        closed = true
      })
      const write = (chunk: string): void => {
        if (closed) return
        try {
          res.write(chunk)
        } catch {
          closed = true
        }
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null): void => {
        write(
          `data: ${JSON.stringify({
            id: `chatcmpl-r20-${call}`,
            model: record.model || 'placeholder-model',
            object: 'chat.completion.chunk',
            created: 1,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...(finish
              ? {
                  usage: {
                    prompt_tokens: 120,
                    completion_tokens: 30,
                    total_tokens: 150,
                    completion_tokens_details: { reasoning_tokens: 8 },
                  },
                }
              : {}),
          })}\n\n`,
        )
      }
      const finishText = (text: string): void => {
        chunk({ role: 'assistant', reasoning_content: '思考 E2E_THINK_MARKER' })
        chunk({ content: text })
        chunk({}, 'stop')
        write('data: [DONE]\n\n')
        if (!res.writableEnded) res.end()
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })

      if (isSummary) {
        finishText(
          'E2E_COMPACT_SUMMARY_MARKER 压缩摘要：保留了关键决策、文件改动、未完成事项与当前分支上下文。' +
            '。'.repeat(40),
        )
        return
      }
      if (userText.includes('E2E_SLOW_ACTION')) {
        chunk({ role: 'assistant', reasoning_content: 'E2E_SLOW_PARTIAL_MARKER 正在处理' })
        chunk({ content: 'E2E_SLOW_PARTIAL_MARKER 已开始输出' })
        const timer = setTimeout(() => {
          if (closed) return
          finishText('E2E_SLOW_ACTION_DONE_MARKER 慢响应结束')
        }, 20_000)
        res.on('close', () => clearTimeout(timer))
        return
      }
      if (userText.includes('E2E_CHILD_CONCURRENT_A')) {
        setTimeout(() => {
          if (!closed) finishText('E2E_CHILD_CONCURRENT_A_ANSWER')
        }, 300)
        return
      }
      if (userText.includes('E2E_CHILD_CONCURRENT_B')) {
        setTimeout(() => {
          if (!closed) finishText('E2E_CHILD_CONCURRENT_B_ANSWER')
        }, 300)
        return
      }
      if (userText.includes('E2E_CHILD_DELAY_ACTION')) {
        chunk({ role: 'assistant', reasoning_content: 'E2E_SLOW_PARTIAL_MARKER 子任务延迟处理中' })
        chunk({ content: 'E2E_SLOW_PARTIAL_MARKER 子任务已开始' })
        const timer = setTimeout(() => {
          if (closed) return
          finishText('E2E_CHILD_DELAY_DONE_MARKER 子任务延迟完成')
        }, 25_000)
        res.on('close', () => clearTimeout(timer))
        return
      }
      if (userText.includes('E2E_CHILD_ACTION')) {
        finishText('E2E_CHILD_ANSWER_MARKER 子任务完成')
        return
      }
      if (lastIsTool) {
        if (userText.includes('E2E_DELEGATE_ACTION')) {
          finishText('E2E_DELEGATE_DONE_MARKER 委派完成')
          return
        }
        if (userText.includes('E2E_DELEGATE_MULTI_ACTION')) {
          finishText('E2E_DELEGATE_MULTI_DONE_MARKER 并发委派完成')
          return
        }
        if (userText.includes('E2E_CRASH_TOOL_ACTION')) {
          finishText('CRASH_TOOL_DONE_MARKER')
          return
        }
        if (userText.includes('E2E_READ_LARGE_ACTION')) {
          finishText(`已读取大文件 E2E_LARGE_ANSWER_MARKER ${toolResultText.slice(0, 60)}`)
          return
        }
        if (toolResultText.includes('E2E_RECOVER_MARKER') || userText.includes('E2E_FAIL_ACTION')) {
          finishText('工具执行失败后已恢复 E2E_RECOVER_MARKER')
          return
        }
        if (userText.includes('E2E_WRITE_ACTION')) {
          finishText('文件已写入 E2E_ANSWER_MARKER')
          return
        }
        if (userText.includes('E2E_READ_ACTION')) {
          finishText(`已读取样例文件 E2E_ANSWER_MARKER ${toolResultText.slice(0, 60)}`)
          return
        }
        finishText('完成 E2E_ANSWER_MARKER')
        return
      }
      if (userText.includes('E2E_DELEGATE_MULTI_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_multi_${call}`,
              type: 'function',
              function: {
                name: 'delegate_agents',
                arguments: JSON.stringify({
                  tasks: [
                    {
                      task: '子任务 E2E_CHILD_CONCURRENT_A 请回复并发 A 结果',
                      role: 'general',
                      title: 'E2E_CONCURRENT_A',
                    },
                    {
                      task: '子任务 E2E_CHILD_CONCURRENT_B 请回复并发 B 结果',
                      role: 'general',
                      title: 'E2E_CONCURRENT_B',
                    },
                  ],
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_DELEGATE_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_delegate_${call}`,
              type: 'function',
              function: {
                name: 'delegate_agent',
                arguments: JSON.stringify({
                  task: '子任务 E2E_CHILD_ACTION 请只回复子任务结论',
                  role: 'general',
                  title: 'E2E_CHILD_TITLE',
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_CRASH_TOOL_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_crash_${call}`,
              type: 'function',
              function: {
                name: 'delegate_agent',
                arguments: JSON.stringify({
                  task: '子任务 E2E_CHILD_DELAY_ACTION 延迟执行以模拟进行中的工具调用',
                  role: 'general',
                  title: 'CRASH_DANGLING_CHILD',
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_READ_LARGE_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_large_${call}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'large.txt' }) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_READ_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_read_${call}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'sample.txt' }) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_WRITE_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_write_${call}`,
              type: 'function',
              function: {
                name: 'write',
                arguments: JSON.stringify({
                  path: 'agent-output.txt',
                  content: 'agent 写入内容 E2E_WRITE_MARKER\n',
                }),
              },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      if (userText.includes('E2E_FAIL_ACTION')) {
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `call_fail_${call}`,
              type: 'function',
              function: { name: 'read', arguments: JSON.stringify({ path: 'not-exist-file.txt' }) },
            },
          ],
        })
        chunk({}, 'tool_calls')
        write('data: [DONE]\n\n')
        res.end()
        return
      }
      // 普通回复：回显首个 60 字符，便于上下文断言
      finishText(`收到：${userText.slice(0, 60)} E2E_ANSWER_MARKER`)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('mock provider 启动失败')
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close() {
      try {
        server.closeAllConnections?.()
      } catch {
        /* ignore */
      }
      server.close()
    },
  }
}

function collectFilesContaining(root: string, needles: string[]): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 6) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    for (const name of entries) {
      if (name === 'electron-user-data' || name === 'node_modules' || name === '.git') continue
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (st.size > 16 * 1024 * 1024) continue
      let content: string
      try {
        content = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      if (needles.some((needle) => content.includes(needle))) found.push(relative(root, full))
    }
  }
  walk(root, 0)
  return found.sort()
}

/** 解析加密追加日志帧起始偏移（用于精确篡改/截断故障注入）。 */
function frameStarts(filePath: string): number[] {
  const data = readFileSync(filePath)
  let offset = data.indexOf(0x0a) + 1
  const starts: number[] = []
  while (offset + 4 <= data.length) {
    const length = data.readUInt32BE(offset)
    if (length <= 0 || offset + 4 + length > data.length) break
    starts.push(offset)
    offset += 4 + length
  }
  return starts
}

function transcriptSummary(loaded: {
  header: { id: string }
  entries: Array<Record<string, unknown>>
  marker: { state: string; committedEntries?: number; committedChain?: string | null }
  chain: string
  recordCount: number
  checkpoints: unknown[]
}): Record<string, unknown> {
  const toolCalls: string[] = []
  const toolResults: string[] = []
  const types: Record<string, number> = {}
  const modelIds: string[] = []
  let compactionSummaries = 0
  const sizeOfLargestEntry = loaded.entries.reduce(
    (max, entry) => Math.max(max, JSON.stringify(entry).length),
    0,
  )
  for (const entry of loaded.entries) {
    const type = String(entry.type ?? '')
    types[type] = (types[type] ?? 0) + 1
    if (type === 'compaction') compactionSummaries += 1
    if (type === 'model_change' && typeof entry.modelId === 'string') modelIds.push(entry.modelId)
    if (type !== 'message') continue
    const message = entry.message as {
      role?: string
      content?: Array<Record<string, unknown>>
      toolCallId?: string
    }
    if (message?.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === 'toolCall' && typeof part.id === 'string') toolCalls.push(part.id)
      }
    }
    if (message?.role === 'toolResult' && typeof message.toolCallId === 'string') {
      toolResults.push(message.toolCallId)
    }
  }
  return {
    headerId: loaded.header.id,
    entryCount: loaded.entries.length,
    recordCount: loaded.recordCount,
    markerState: loaded.marker.state,
    committedEntries: loaded.marker.committedEntries,
    committedMatchesChain:
      loaded.marker.state !== 'active' || loaded.marker.committedChain === loaded.chain,
    checkpointCount: loaded.checkpoints.length,
    types,
    toolCallIds: toolCalls,
    toolResultIds: toolResults,
    toolPairsComplete:
      toolCalls.every((id) => toolResults.includes(id)) &&
      toolResults.every((id) => toolCalls.includes(id)),
    modelIds,
    compactionSummaries,
    sizeOfLargestEntry,
  }
}

const harness: Harness = prepareHarness({
  prefix: 'e2e-pi-enc-r20',
  noCredentials: true,
  ready: { selector: '.app .workspace' },
  projectFiles: {
    'sample.txt': '样例文件内容 E2E_SAMPLE_MARKER\n',
    'large.txt':
      'LARGE_TOOL_START_MARKER\n' +
      Array.from({ length: 30 }, (_, index) => `LINE_${index}_` + 'L'.repeat(2000)).join('\n') +
      '\nLARGE_TOOL_END_MARKER\n',
  },
})
const mock = await startMockProvider()
const result: Record<string, unknown> = { ok: false, scenarios: {} }
const scenarios = result.scenarios as Record<string, Record<string, unknown>>

async function ipc<T>(
  page: Awaited<ReturnType<Harness['launch']>>['page'],
  fn: (win: { nioma: any }, arg: any) => Promise<T> | T,
  arg: unknown = null,
): Promise<T> {
  return (await page.evaluate(`(${fn.toString()})(window, ${JSON.stringify(arg)})`)) as T
}

function openStore(): EncryptedPiTranscriptStore {
  const testKey = harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY!
  return new EncryptedPiTranscriptStore({
    rootDir: experimentRoot,
    provider: new PiTranscriptKeyProvider({
      dataDir: join(experimentRoot, 'keys'),
      keyring: new MockSystemKeyring('nioma-encryption-experiment', Buffer.from(testKey, 'hex')),
      namespace: 'experiment',
    }),
  })
}

function readEncrypted(sessionId: string): ReturnType<EncryptedPiTranscriptStore['readTranscript']> {
  return openStore().readTranscript(sessionId)
}

let experimentRoot = ''
let projectId = ''
let sessionId = 'pi-main'
let currentApp: Awaited<ReturnType<Harness['launch']>>['app'] | null = null
let currentPage: Awaited<ReturnType<Harness['launch']>>['page'] | null = null

async function launch(): Promise<void> {
  const launched = await harness.launch()
  currentApp = launched.app
  currentPage = launched.page
  currentApp.process().stderr?.on('data', (chunk) => {
    const text = String(chunk)
    if (text.includes('PI_TRANSCRIPT') || text.includes('run failed')) {
      console.error('[electron-stderr]', text.trim().slice(0, 500))
    }
  })
}

async function close(): Promise<void> {
  if (currentApp) {
    await currentApp.close().catch(() => {})
    currentApp = null
    currentPage = null
  }
}

function requirePage(): Awaited<ReturnType<Harness['launch']>>['page'] {
  if (!currentPage) throw new Error('页面尚未启动')
  return currentPage
}

function requireApp(): Awaited<ReturnType<Harness['launch']>>['app'] {
  if (!currentApp) throw new Error('应用尚未启动')
  return currentApp
}

async function runTurnIpc(
  page: Awaited<ReturnType<Harness['launch']>>['page'],
  targetSessionId: string,
  prompt: string,
  timeoutMs = 90_000,
): Promise<Record<string, any>> {
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      const win = window as unknown as { nioma: any }
      await win.nioma.agent.send(input, id)
    },
    { id: targetSessionId, input: prompt },
  )
  return await waitForTurnByInput(page, targetSessionId, prompt, timeoutMs)
}

async function waitForTurnByInput(
  page: Awaited<ReturnType<Harness['launch']>>['page'],
  targetSessionId: string,
  prompt: string,
  timeoutMs = 90_000,
  acceptStatuses: string[] = ['done', 'failed', 'stopped', 'interrupted'],
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs
  let lastCount = -1
  while (Date.now() < deadline) {
    const turns = await page.evaluate(
      async (id: string) => {
        const win = window as unknown as { nioma: any }
        return (await win.nioma.session.history(id)) as Array<Record<string, any>>
      },
      targetSessionId,
    )
    lastCount = turns.length
    const match = [...turns].reverse().find((turn) => String(turn.input ?? '') === prompt)
    if (match && acceptStatuses.includes(String(match.status ?? ''))) return match
    await sleep(200)
  }
  throw new Error(`等待轮次结束超时（会话 ${targetSessionId}，历史 ${lastCount} 条）：${prompt.slice(0, 60)}`)
}

async function createSessionIpc(
  page: Awaited<ReturnType<Harness['launch']>>['page'],
  title: string,
): Promise<string> {
  return await page.evaluate(
    async ({ ownerProjectId, sessionTitle }: { ownerProjectId: string; sessionTitle: string }) => {
      const win = window as unknown as { nioma: any }
      const created = await win.nioma.session.create({
        mode: 'agent',
        projectId: ownerProjectId,
        title: sessionTitle,
      })
      await win.nioma.agent.setAutoMode(created.id, true).catch(() => false)
      return String(created.id)
    },
    { ownerProjectId: projectId, sessionTitle: title },
  )
}

async function waitForMockRequest(
  predicate: (record: MockRequestRecord) => boolean,
  timeoutMs = 30_000,
  fromIndex = 0,
): Promise<MockRequestRecord> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const found = mock.requests.slice(fromIndex).find(predicate)
    if (found) return found
    await sleep(100)
  }
  throw new Error('等待 Mock Provider 请求超时')
}

function turnFailure(turn: Record<string, any>): string {
  return [turn.error?.code, turn.error?.rawCode, turn.error?.raw, turn.text].filter(Boolean).join(' ')
}

async function main(): Promise<void> {
  const testKey = randomBytes(32).toString('hex')
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT = '1'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE = 'isolated-test'
  harness.env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY = testKey
  // Pi 设置：压缩阈值调小以在真实 Electron 链路触发手动压缩（隔离 home，仅实验）
  mkdirSync(join(harness.home, 'pi'), { recursive: true })
  writeFileSync(
    join(harness.home, 'pi', 'settings.json'),
    JSON.stringify({
      compaction: { enabled: true, reserveTokens: 512, keepRecentTokens: 60 },
      retry: { enabled: false },
    }),
  )
  // 在加密初始化前移除测试夹具生成的空白明文项目，模拟首次启动。
  rmSync(join(harness.home, 'projects.json'), { force: true })
  const seeded = resolveEncryptedStorageExperiment({
    env: {
      NIOMA_HOME: harness.home,
      NIOMA_ENCRYPTION_EXPERIMENT: '1',
      NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
      NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: testKey,
    },
    configDir: harness.home,
  })
  if (!seeded.enabled || !seeded.projectStoreFactory) {
    throw new Error(`实验加密初始化失败：${seeded.reason ?? 'unknown'}`)
  }
  experimentRoot = seeded.rootDir!
  const seededStore = seeded.projectStoreFactory(harness.home)
  const project = seededStore.createProject({ name: 'ROUND20_PROJECT_MARKER', root: harness.project })
  projectId = project.id
  seededStore.createSession({
    projectId: project.id,
    id: sessionId,
    title: 'ROUND20_MAIN_SESSION',
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  writeFileSync(
    join(harness.home, 'ui.json'),
    JSON.stringify({
      theme: 'dark',
      selection: { mode: 'agent', projectId: project.id, sessionId },
    }),
  )
  seeded.storage?.close()
  applyMockChannel(harness.home, mock.url)

  await launch()
  let page = requirePage()
  await page.evaluate(
    async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    },
    sessionId,
  )

  // ---------------------------------------------------------------- P33：基础链路与 Pi 加密记录
  const initialPrompts = [
    '请执行 E2E_READ_ACTION 读取 sample.txt',
    '请执行 E2E_WRITE_ACTION 写入 agent-output.txt',
    '请执行 E2E_FAIL_ACTION 读取不存在的文件并恢复',
  ]
  const initialOutcomes: Array<Record<string, unknown>> = []
  for (const prompt of initialPrompts) {
    const outcome = await ask(page, prompt, 90_000)
    initialOutcomes.push({
      state: outcome.state,
      steps: outcome.steps,
      answer: outcome.answer.slice(0, 120),
    })
    if (!outcome.state.endsWith(':done')) {
      throw new Error(`初始轮次未正常结束：${prompt} => ${outcome.state}`)
    }
  }
  const transcriptFile = piTranscriptPaths.file(experimentRoot, sessionId)
  if (!existsSync(transcriptFile)) throw new Error('P33 未生成 Pi 加密会话记录文件')
  const loadedInitial = readEncrypted(sessionId)!
  const initialSummary = transcriptSummary(loadedInitial)
  const plaintextPiFile = existsSync(join(harness.home, 'sessions', sessionId, 'pi'))
  const jsonlInExperiment = (() => {
    const out: string[] = []
    const walk = (dir: string): void => {
      let entries: string[] = []
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const name of entries) {
        const full = join(dir, name)
        let st
        try {
          st = statSync(full)
        } catch {
          continue
        }
        if (st.isDirectory()) walk(full)
        else if (name.endsWith('.jsonl') && !full.includes('.session-generations')) out.push(full)
      }
    }
    walk(experimentRoot)
    return out
  })()
  const plaintextResidueInHome = collectFilesContaining(harness.home, MARKERS)
  scenarios.p33 = {
    ok:
      initialSummary.toolPairsComplete === true &&
      initialSummary.markerState === 'active' &&
      initialSummary.entryCount as number > 3 &&
      plaintextPiFile === false &&
      plaintextResidueInHome.length === 0 &&
      jsonlInExperiment.length === 0 &&
      Boolean(loadedInitial.entries.some((entry) =>
        JSON.stringify(entry).includes('E2E_FAIL_ACTION'),
      )),
    transcriptFile: relative(harness.home, transcriptFile),
    transcriptSize: statSync(transcriptFile).size,
    summary: initialSummary,
    initialOutcomes,
    plaintextPiPointerExists: plaintextPiFile,
    plaintextFilesInExperiment: jsonlInExperiment,
    plaintextResidueInHome,
    hasFailedToolResult: loadedInitial.entries.some(
      (entry) =>
        (entry.message as { role?: string; isError?: boolean } | undefined)?.role === 'toolResult' &&
        (entry.message as { isError?: boolean }).isError === true,
    ),
  }
  if ((scenarios.p33 as { ok?: boolean }).ok !== true) {
    throw new Error(`P33 校验失败：${JSON.stringify(scenarios.p33)}`)
  }
  const mainHistoryAfterInitial = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  if (mainHistoryAfterInitial.length !== 3) throw new Error('P33 初始历史轮次数不为 3')

  // ---------------------------------------------------------------- P34：重启恢复 + 追加式持久化 + context IPC
  const beforeRestartBytes = readFileSync(transcriptFile)
  const headerIdBeforeRestart = loadedInitial.header.id
  await close()
  await launch()
  page = requirePage()
  const historyAfterRestart = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  const contextAfterRestart = await page.evaluate(async (id: string) => {
    const win = window as unknown as { nioma: any }
    return (await win.nioma.agent.context(id)) as { context?: Record<string, unknown> }
  }, sessionId)
  const restartRequestIndex = mock.requests.length
  const restartOutcome = await ask(page, 'RESTART_CONTINUITY_MARKER 重启后继续对话', 90_000)
  const restartRequest = await waitForMockRequest(
    (record) => record.userText.includes('RESTART_CONTINUITY_MARKER'),
    10_000,
    restartRequestIndex,
  )
  const afterRestartBytes = readFileSync(transcriptFile)
  const loadedAfterRestart = readEncrypted(sessionId)!
  scenarios.p34 = {
    ok:
      restartOutcome.state.endsWith(':done') &&
      historyAfterRestart.length === 3 &&
      beforeRestartBytes.equals(afterRestartBytes.subarray(0, beforeRestartBytes.length)) &&
      loadedAfterRestart.header.id === headerIdBeforeRestart &&
      typeof contextAfterRestart.context?.tokens === 'number' &&
      restartRequest.messagesText.includes('E2E_READ_ACTION') &&
      restartRequest.messagesText.includes('RESTART_CONTINUITY_MARKER') &&
      loadedAfterRestart.entries.length > loadedInitial.entries.length &&
      transcriptSummary(loadedAfterRestart).toolPairsComplete === true,
    historyAfterRestart: historyAfterRestart.length,
    contextAfterRestart: contextAfterRestart.context ?? null,
    restartOutcomeState: restartOutcome.state,
    appendOnlyPrefixPreserved: beforeRestartBytes.equals(
      afterRestartBytes.subarray(0, beforeRestartBytes.length),
    ),
    headerIdStable: loadedAfterRestart.header.id === headerIdBeforeRestart,
    entryGrowth: [loadedInitial.entries.length, loadedAfterRestart.entries.length],
    restartRequestSawEarlierContext:
      restartRequest.messagesText.includes('E2E_READ_ACTION') &&
      restartRequest.messagesText.includes('RESTART_CONTINUITY_MARKER'),
    summary: transcriptSummary(loadedAfterRestart),
  }
  if ((scenarios.p34 as { ok?: boolean }).ok !== true) {
    throw new Error(`P34 校验失败：${JSON.stringify(scenarios.p34)}`)
  }

  const turnsBeforeFork = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )

  // ---------------------------------------------------------------- P16：分叉（加密内存会话分叉 → 目标加密记录）
  const forkRequestIndex = mock.requests.length
  const forkedSession = await page.evaluate(
    async ({ id, turnId }: { id: string; turnId: string }) => {
      const win = window as unknown as { nioma: any }
      return (await win.nioma.session.fork({ sessionId: id, fromTurnId: turnId })) as Record<string, any>
    },
    { id: sessionId, turnId: turnsBeforeFork[0]!.id as string },
  )
  const forkId = String(forkedSession.id)
  await page.evaluate(
    async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    },
    forkId,
  )
  const forkHistory = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    forkId,
  )
  const forkContinue = await runTurnIpc(page, forkId, 'FORK_CONTINUE_MARKER 分叉后继续')
  const forkRequest = await waitForMockRequest(
    (record) => record.userText.includes('FORK_CONTINUE_MARKER'),
    15_000,
    forkRequestIndex,
  )
  const forkTargetFile = piTranscriptPaths.file(experimentRoot, forkId)
  const forkLoaded = existsSync(forkTargetFile) ? readEncrypted(forkId)! : null
  const parentAfterFork = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  scenarios.p16 = {
    ok:
      forksParentId(forkedSession) === sessionId &&
      forkHistory.length === 1 &&
      forkContinue.status === 'done' &&
      forkRequest.messagesText.includes('E2E_READ_ACTION') &&
      !forkRequest.messagesText.includes('E2E_WRITE_ACTION') &&
      forkLoaded !== null &&
      forkLoaded.header.id !== loadedInitial.header.id &&
      transcriptSummary(forkLoaded).toolPairsComplete === true &&
      parentAfterFork.length === 4,
    forkSessionId: forkId,
    forkParentSessionId: forkedSession.parentSessionId ?? null,
    forkHistoryLength: forkHistory.length,
    forkTurnStatus: forkContinue.status,
    forkRequestSawOnlyFirstTurn:
      forkRequest.messagesText.includes('E2E_READ_ACTION') &&
      !forkRequest.messagesText.includes('E2E_WRITE_ACTION'),
    forkTranscriptSummary: forkLoaded ? transcriptSummary(forkLoaded) : null,
    parentTurnsAfterFork: parentAfterFork.length,
  }
  if ((scenarios.p16 as { ok?: boolean }).ok !== true) {
    throw new Error(`P16 校验失败：${JSON.stringify(scenarios.p16)}`)
  }

  // ---------------------------------------------------------------- P35：rewind 分支切换
  const headerBeforeRewind = readEncrypted(sessionId)!.header.id
  const rewind = await page.evaluate(
    async ({ id, turnId }: { id: string; turnId: string }) => {
      const win = window as unknown as { nioma: any }
      return (await win.nioma.session.rewind({ sessionId: id, turnId })) as {
        turns: Array<Record<string, any>>
        dropped: number
      }
    },
    { id: sessionId, turnId: turnsBeforeFork[2]!.id as string },
  )
  const keptSecondTurn = rewind.turns[1]!
  const rewindRequestIndex = mock.requests.length
  const rewindTurn = await runTurnIpc(page, sessionId, 'REWIND_BRANCH_MARKER 从分支点继续')
  const rewindRequest = await waitForMockRequest(
    (record) => record.userText.includes('REWIND_BRANCH_MARKER'),
    15_000,
    rewindRequestIndex,
  )
  const loadedAfterRewind = readEncrypted(sessionId)!
  const entriesJson = JSON.stringify(loadedAfterRewind.entries)
  const newBranchEntry = loadedAfterRewind.entries.find((entry) =>
    JSON.stringify(entry).includes('REWIND_BRANCH_MARKER'),
  )
  const historyAfterRewind = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  scenarios.p35 = {
    ok:
      rewind.dropped === 2 &&
      rewind.turns.length === 2 &&
      rewindTurn.status === 'done' &&
      historyAfterRewind.length === 3 &&
      rewindRequest.messagesText.includes('E2E_READ_ACTION') &&
      rewindRequest.messagesText.includes('E2E_WRITE_ACTION') &&
      !rewindRequest.messagesText.includes('E2E_FAIL_ACTION') &&
      !rewindRequest.messagesText.includes('RESTART_CONTINUITY_MARKER') &&
      entriesJson.includes('E2E_FAIL_ACTION') &&
      entriesJson.includes('RESTART_CONTINUITY_MARKER') &&
      newBranchEntry !== undefined &&
      branchAncestors(loadedAfterRewind.entries, String(newBranchEntry.id)).includes(
        String(keptSecondTurn.piLeafId ?? ''),
      ) &&
      loadedAfterRewind.header.id === headerBeforeRewind &&
      transcriptSummary(loadedAfterRewind).toolPairsComplete === true,
    dropped: rewind.dropped,
    keptTurns: rewind.turns.length,
    historyAfterBranch: historyAfterRewind.length,
    branchPointLeafId: keptSecondTurn.piLeafId ?? null,
    newBranchParentId: newBranchEntry?.parentId ?? null,
    newBranchAncestorsIncludeBranchPoint:
      newBranchEntry !== undefined &&
      branchAncestors(loadedAfterRewind.entries, String(newBranchEntry.id)).includes(
        String(keptSecondTurn.piLeafId ?? ''),
      ),
    newBranchKin: newBranchEntry ? branchAncestors(loadedAfterRewind.entries, String(newBranchEntry.id)).slice(-4) : [],
    contextExcludedDroppedTurns:
      !rewindRequest.messagesText.includes('E2E_FAIL_ACTION') &&
      !rewindRequest.messagesText.includes('RESTART_CONTINUITY_MARKER'),
    oldBranchEntriesRetained:
      entriesJson.includes('E2E_FAIL_ACTION') &&
      entriesJson.includes('RESTART_CONTINUITY_MARKER'),
    summary: transcriptSummary(loadedAfterRewind),
  }
  if ((scenarios.p35 as { ok?: boolean }).ok !== true) {
    throw new Error(`P35 校验失败：${JSON.stringify(scenarios.p35)}`)
  }

  // ---------------------------------------------------------------- P28：加密文件撤销（备份/预览/撤销）
  const writeTurn = historyAfterRewind[1]!
  const writeTurnId = String(writeTurn.id)
  const outputPath = join(harness.project, 'agent-output.txt')
  const writeChangePath = String(
    (writeTurn.changes as Array<{ path?: string }> | undefined)?.[0]?.path ?? outputPath,
  )
  const preview = await page.evaluate(
    async ({ id, turnId, path }: { id: string; turnId: string; path: string }) => {
      const win = window as unknown as { nioma: any }
      return (await win.nioma.session.revertPreview(id, turnId, path)) as Record<string, any>
    },
    { id: sessionId, turnId: writeTurnId, path: writeChangePath },
  )
  const revert = await page.evaluate(
    async ({ id, turnId, path }: { id: string; turnId: string; path: string }) => {
      const win = window as unknown as { nioma: any }
      return (await win.nioma.session.revert(id, turnId, path)) as Record<string, any>
    },
    { id: sessionId, turnId: writeTurnId, path: writeChangePath },
  )
  const historyAfterRevert = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  const revertedChange = (historyAfterRevert[1]?.changes as Array<Record<string, unknown>> | undefined)?.[0]
  const encryptedBackupsDir = join(experimentRoot, 'change-backups')
  const backupFiles = (() => {
    const out: string[] = []
    const walk = (dir: string): void => {
      let entries: string[] = []
      try {
        entries = readdirSync(dir)
      } catch {
        return
      }
      for (const name of entries) {
        const full = join(dir, name)
        let st
        try {
          st = statSync(full)
        } catch {
          continue
        }
        if (st.isDirectory()) walk(full)
        else out.push(full)
      }
    }
    walk(encryptedBackupsDir)
    return out
  })()
  const backupPlaintextHits = backupFiles.flatMap((file) => {
    const content = readFileSync(file)
    return MARKERS.filter((marker) => content.includes(Buffer.from(marker))).map((m) => `${relative(experimentRoot, file)}:${m}`)
  })
  scenarios.p28 = {
    ok:
      preview?.files?.length === 1 &&
      preview.files[0]?.status === 'clean' &&
      revert?.status === 'reverted' &&
      existsSync(outputPath) === false &&
      revertedChange?.reverted === true &&
      backupFiles.length > 0 &&
      backupPlaintextHits.length === 0 &&
      !existsSync(join(harness.home, 'backups')),
    writeChangePath,
    previewStatus: preview?.files?.[0]?.status ?? null,
    revertStatus: revert?.status ?? null,
    fileRemoved: !existsSync(outputPath),
    changeMarkedReverted: revertedChange?.reverted === true,
    encryptedBackupFileCount: backupFiles.length,
    encryptedBackupPlaintextHits: backupPlaintextHits,
    plaintextBackupDirExists: existsSync(join(harness.home, 'backups')),
  }
  if ((scenarios.p28 as { ok?: boolean }).ok !== true) {
    throw new Error(`P28 校验失败：${JSON.stringify(scenarios.p28)}`)
  }

  // ---------------------------------------------------------------- P17：上下文压缩
  const compactSessionId = await createSessionIpc(page, 'P17_COMPACT_SESSION')
  for (let i = 1; i <= 4; i += 1) {
    await runTurnIpc(
      page,
      compactSessionId,
      `P17_COMPACT_TURN_${i} ` + '压缩历史内容'.repeat(80) + ` P17_TURN_${i}_MARKER`,
    )
  }
  const compactTranscriptFile = piTranscriptPaths.file(experimentRoot, compactSessionId)
  const compactBeforeBytes = readFileSync(compactTranscriptFile)
  const compactBefore = readEncrypted(compactSessionId)!
  const contextBeforeCompact = await page.evaluate(async (id: string) => {
    const win = window as unknown as { nioma: any }
    return (await win.nioma.agent.context(id)) as { context?: Record<string, unknown> }
  }, compactSessionId)
  const compactAccepted = await page.evaluate(async (id: string) => {
    const win = window as unknown as { nioma: any }
    return (await win.nioma.agent.compact(id)) as { accepted: boolean }
  }, compactSessionId)
  let compactAfter: ReturnType<typeof readEncrypted> = null
  const compactDeadline = Date.now() + 30_000
  while (Date.now() < compactDeadline) {
    compactAfter = readEncrypted(compactSessionId)
    if (compactAfter?.entries.some((entry) => entry.type === 'compaction')) break
    await sleep(300)
  }
  if (!compactAfter?.entries.some((entry) => entry.type === 'compaction')) {
    throw new Error('P17 压缩后未在加密会话记录中发现 compaction 记录')
  }
  const contextAfterCompact = await page.evaluate(async (id: string) => {
    const win = window as unknown as { nioma: any }
    return (await win.nioma.agent.context(id)) as { context?: Record<string, unknown> }
  }, compactSessionId)
  const compactBytesAfter = readFileSync(compactTranscriptFile)
  const compactSummaryEntry = compactAfter.entries.find((entry) => entry.type === 'compaction')!
  const compactRequestIndex = mock.requests.length
  const afterCompactTurn = await runTurnIpc(
    page,
    compactSessionId,
    'P17_AFTER_COMPACT_MARKER 压缩后继续对话',
  )
  const afterCompactRequest = await waitForMockRequest(
    (record) => record.userText.includes('P17_AFTER_COMPACT_MARKER'),
    15_000,
    compactRequestIndex,
  )
  const compactEntriesJson = JSON.stringify(compactAfter.entries)
  scenarios.p17 = {
    ok:
      compactAccepted.accepted === true &&
      JSON.stringify(compactSummaryEntry).includes('E2E_COMPACT_SUMMARY_MARKER') &&
      compactBytesAfter.subarray(0, compactBeforeBytes.length).equals(compactBeforeBytes) &&
      compactEntriesJson.includes('P17_TURN_1_MARKER') &&
      compactEntriesJson.includes('P17_TURN_4_MARKER') &&
      afterCompactTurn.status === 'done' &&
      afterCompactRequest.messagesText.includes('E2E_COMPACT_SUMMARY_MARKER') &&
      afterCompactRequest.messagesText.includes('P17_AFTER_COMPACT_MARKER') &&
      transcriptSummary(compactAfter).toolPairsComplete === true &&
      collectFilesContaining(experimentRoot, ['E2E_COMPACT_SUMMARY_MARKER']).length === 0,
    accepted: compactAccepted.accepted,
    entriesBefore: compactBefore.entries.length,
    entriesAfterCompact: compactAfter.entries.length,
    historyPrefixPreserved: compactBytesAfter
      .subarray(0, compactBeforeBytes.length)
      .equals(compactBeforeBytes),
    contextBefore: contextBeforeCompact.context ?? null,
    contextAfter: contextAfterCompact.context ?? null,
    afterCompactTurnStatus: afterCompactTurn.status,
    modelSawCompactionSummary:
      afterCompactRequest.messagesText.includes('E2E_COMPACT_SUMMARY_MARKER'),
    oldTurnsRetained:
      compactEntriesJson.includes('P17_TURN_1_MARKER') &&
      compactEntriesJson.includes('P17_TURN_4_MARKER'),
    summary: transcriptSummary(compactAfter),
  }
  if ((scenarios.p17 as { ok?: boolean }).ok !== true) {
    throw new Error(`P17 校验失败：${JSON.stringify(scenarios.p17)}`)
  }

  // ---------------------------------------------------------------- P18：多 Agent 委派（单子会话）
  const delegateParentId = await createSessionIpc(page, 'P18_DELEGATE_PARENT')
  const sessionsBeforeDelegate = await page.evaluate(
    async () => ((await (window as any).nioma.session.list()) as Array<{ id: string }>).map((s) => s.id),
    null,
  )
  const delegateTurn = await runTurnIpc(
    page,
    delegateParentId,
    'E2E_DELEGATE_ACTION 请派发子任务并汇总',
    120_000,
  )
  const sessionsAfterDelegate = (await page.evaluate(
    async () => (await (window as any).nioma.session.list()) as Array<Record<string, any>>,
    null,
  )) as Array<Record<string, any>>
  const childSessions = sessionsAfterDelegate.filter(
    (session) =>
      session.parentSessionId === delegateParentId &&
      !sessionsBeforeDelegate.includes(String(session.id)),
  )
  const childId = childSessions[0] ? String(childSessions[0]!.id) : ''
  const childLoaded = childId ? readEncrypted(childId) : null
  const parentDelegateLoaded = readEncrypted(delegateParentId)
  const childJson = JSON.stringify(childLoaded?.entries ?? [])
  scenarios.p18 = {
    ok:
      delegateTurn.status === 'done' &&
      (delegateTurn.steps as Array<{ name?: string }>).some((step) => step.name === 'delegate_agent') &&
      String(delegateTurn.text ?? '').includes('E2E_DELEGATE_DONE_MARKER') &&
      childSessions.length === 1 &&
      childLoaded !== null &&
      childJson.includes('E2E_CHILD_ACTION') &&
      childJson.includes('E2E_CHILD_ANSWER_MARKER') &&
      transcriptSummary(childLoaded!).toolPairsComplete === true &&
      parentDelegateLoaded !== null &&
      transcriptSummary(parentDelegateLoaded).toolPairsComplete === true,
    parentTurnStatus: delegateTurn.status,
    parentSteps: (delegateTurn.steps as Array<{ name?: string }>).map((step) => step.name),
    parentTextHasDoneMarker: String(delegateTurn.text ?? '').includes('E2E_DELEGATE_DONE_MARKER'),
    childSessionIds: childSessions.map((session) => String(session.id)),
    childTranscriptSummary: childLoaded ? transcriptSummary(childLoaded) : null,
    childHasTaskAndAnswer:
      childJson.includes('E2E_CHILD_ACTION') && childJson.includes('E2E_CHILD_ANSWER_MARKER'),
    parentTranscriptSummary: parentDelegateLoaded ? transcriptSummary(parentDelegateLoaded) : null,
  }
  if ((scenarios.p18 as { ok?: boolean }).ok !== true) {
    throw new Error(`P18 校验失败：${JSON.stringify(scenarios.p18)}`)
  }

  // ---------------------------------------------------------------- P37：多 Agent 并发（delegate_agents 两路）
  const multiParentId = await createSessionIpc(page, 'P37_MULTI_DELEGATE_PARENT')
  const sessionsBeforeMulti = await page.evaluate(
    async () => ((await (window as any).nioma.session.list()) as Array<{ id: string }>).map((s) => s.id),
    null,
  )
  const multiTurn = await runTurnIpc(
    page,
    multiParentId,
    'E2E_DELEGATE_MULTI_ACTION 并发派发两个子任务',
    120_000,
  )
  const sessionsAfterMulti = (await page.evaluate(
    async () => (await (window as any).nioma.session.list()) as Array<Record<string, any>>,
    null,
  )) as Array<Record<string, any>>
  const multiChildren = sessionsAfterMulti.filter(
    (session) =>
      session.parentSessionId === multiParentId && !sessionsBeforeMulti.includes(String(session.id)),
  )
  const multiChildSummaries = multiChildren.map((child) => {
    const loaded = readEncrypted(String(child.id))
    const json = JSON.stringify(loaded?.entries ?? [])
    return {
      id: String(child.id),
      entries: loaded?.entries.length ?? 0,
      hasA: json.includes('E2E_CHILD_CONCURRENT_A'),
      hasB: json.includes('E2E_CHILD_CONCURRENT_B'),
      pairs: loaded ? transcriptSummary(loaded).toolPairsComplete : false,
    }
  })
  const multiParentLoaded = readEncrypted(multiParentId)
  scenarios.p37 = {
    ok:
      multiTurn.status === 'done' &&
      (multiTurn.steps as Array<{ name?: string }>).some((step) => step.name === 'delegate_agents') &&
      String(multiTurn.text ?? '').includes('E2E_DELEGATE_MULTI_DONE_MARKER') &&
      multiChildren.length === 2 &&
      multiChildSummaries.every((item) => item.entries > 0 && item.pairs === true) &&
      multiChildSummaries.some((item) => item.hasA) &&
      multiChildSummaries.some((item) => item.hasB) &&
      multiParentLoaded !== null &&
      transcriptSummary(multiParentLoaded).toolPairsComplete === true,
    parentTurnStatus: multiTurn.status,
    parentSteps: (multiTurn.steps as Array<{ name?: string }>).map((step) => step.name),
    childCount: multiChildren.length,
    children: multiChildSummaries,
    parentSummary: multiParentLoaded ? transcriptSummary(multiParentLoaded) : null,
  }
  if ((scenarios.p37 as { ok?: boolean }).ok !== true) {
    throw new Error(`P37 校验失败：${JSON.stringify(scenarios.p37)}`)
  }

  // ---------------------------------------------------------------- P20：任务取消与继续
  const cancelSessionId = await createSessionIpc(page, 'P20_CANCEL_SESSION')
  const cancelRequestIndex = mock.requests.length
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: cancelSessionId, input: 'E2E_SLOW_ACTION P20_CANCEL_TURN_MARKER 取消测试' },
  )
  await waitForMockRequest(
    (record) => record.userText.includes('P20_CANCEL_TURN_MARKER'),
    20_000,
    cancelRequestIndex,
  )
  await sleep(300)
  const cancelTranscriptFile = piTranscriptPaths.file(experimentRoot, cancelSessionId)
  const cancelBeforeStop = existsSync(cancelTranscriptFile)
    ? transcriptSummary(readEncrypted(cancelSessionId)!)
    : null
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.stop(id)
  }, cancelSessionId)
  const cancelTurn = await waitForTurnByInput(
    page,
    cancelSessionId,
    'E2E_SLOW_ACTION P20_CANCEL_TURN_MARKER 取消测试',
    20_000,
  )
  await sleep(200)
  const cancelLoaded = readEncrypted(cancelSessionId)
  const cancelAfterTurn = await runTurnIpc(
    page,
    cancelSessionId,
    'P20_AFTER_CANCEL_MARKER 取消后继续对话',
  )
  const cancelAfterLoaded = readEncrypted(cancelSessionId)
  const cancelJson = JSON.stringify(cancelLoaded?.entries ?? [])
  scenarios.p20 = {
    ok:
      cancelTurn.status === 'stopped' &&
      cancelLoaded !== null &&
      cancelLoaded.marker.state === 'active' &&
      transcriptSummary(cancelLoaded).toolPairsComplete === true &&
      cancelAfterTurn.status === 'done' &&
      cancelAfterLoaded !== null &&
      cancelJson.includes('P20_CANCEL_TURN_MARKER') &&
      transcriptSummary(cancelAfterLoaded!).toolPairsComplete === true,
    cancelTurnStatus: cancelTurn.status,
    transcriptBeforeStop: cancelBeforeStop,
    transcriptAfterStop: cancelLoaded ? transcriptSummary(cancelLoaded) : null,
    afterCancelStatus: cancelAfterTurn.status,
    afterCancelEntries: cancelAfterLoaded?.entries.length ?? 0,
    stoppedTurnUserMessagePersisted: cancelJson.includes('P20_CANCEL_TURN_MARKER'),
    finalSummary: cancelAfterLoaded ? transcriptSummary(cancelAfterLoaded) : null,
  }
  if ((scenarios.p20 as { ok?: boolean }).ok !== true) {
    throw new Error(`P20 校验失败：${JSON.stringify(scenarios.p20)}`)
  }

  // ---------------------------------------------------------------- P36：模型切换
  const modelSessionId = await createSessionIpc(page, 'P36_MODEL_SWITCH')
  await runTurnIpc(page, modelSessionId, 'P36_MODEL_SWITCH_MARKER 第一轮默认模型', 60_000)
  const switched = await page.evaluate(
    async ({ id, baseUrl }: { id: string; baseUrl: string }) => {
      const win = window as unknown as { nioma: any }
      const channel = await win.nioma.channels.save({
        provider: 'openai-compatible',
        label: 'ROUND20_MOCK_2',
        baseUrl: `${baseUrl}/v1`,
        models: ['mock-model-2'],
        apiKey: 'local-key',
      })
      const session = await win.nioma.session.setChannel(id, String(channel.id), 'mock-model-2')
      return { channelId: String(channel.id), modelId: String(session.modelId ?? '') }
    },
    { id: modelSessionId, baseUrl: mock.url },
  )
  const modelSwitchRequestIndex = mock.requests.length
  const secondModelTurn = await runTurnIpc(
    page,
    modelSessionId,
    'P36_MODEL_SWITCH_MARKER 第二轮切换模型后',
    60_000,
  )
  const modelSwitchRequest = await waitForMockRequest(
    (record) => record.userText.includes('第二轮切换模型后'),
    10_000,
    modelSwitchRequestIndex,
  )
  const modelLoaded = readEncrypted(modelSessionId)!
  const modelSummary = transcriptSummary(modelLoaded)
  const modelEntriesJson = JSON.stringify(modelLoaded.entries)
  scenarios.p36 = {
    ok:
      switched.modelId === 'mock-model-2' &&
      secondModelTurn.status === 'done' &&
      modelSwitchRequest.model === 'mock-model-2' &&
      modelSwitchRequest.messagesText.includes('第一轮默认模型') &&
      modelEntriesJson.includes('P36_MODEL_SWITCH_MARKER') &&
      modelSummary.toolPairsComplete === true,
    switched,
    secondRequestModel: modelSwitchRequest.model,
    secondRequestKeptHistory: modelSwitchRequest.messagesText.includes('第一轮默认模型'),
    modelIdsInTranscript: modelSummary.modelIds,
    summary: modelSummary,
  }
  if ((scenarios.p36 as { ok?: boolean }).ok !== true) {
    throw new Error(`P36 校验失败：${JSON.stringify(scenarios.p36)}`)
  }

  // ---------------------------------------------------------------- P38：大工具结果
  const largeSessionId = await createSessionIpc(page, 'P38_LARGE_TOOL_RESULT')
  const largeRequestIndex = mock.requests.length
  const largeTurn = await runTurnIpc(
    page,
    largeSessionId,
    'E2E_READ_LARGE_ACTION 读取大文件',
    90_000,
  )
  const largeRequest = await waitForMockRequest(
    (record) => record.userText.includes('E2E_READ_LARGE_ACTION'),
    15_000,
    largeRequestIndex,
  )
  const largeLoaded = readEncrypted(largeSessionId)!
  const largeSummary = transcriptSummary(largeLoaded)
  const largeFileSize = statSync(piTranscriptPaths.file(experimentRoot, largeSessionId)).size
  scenarios.p38 = {
    ok:
      largeTurn.status === 'done' &&
      String(largeTurn.text ?? '').includes('E2E_LARGE_ANSWER_MARKER') &&
      largeSummary.toolPairsComplete === true &&
      (largeSummary.sizeOfLargestEntry as number) > 20_000 &&
      largeSummary.committedMatchesChain === true &&
      largeFileSize > 20_000 &&
      collectFilesContaining(experimentRoot, ['LARGE_TOOL_START_MARKER']).length === 0 &&
      typeof largeRequest.call === 'number',
    turnStatus: largeTurn.status,
    largestEntryChars: largeSummary.sizeOfLargestEntry,
    transcriptFileBytes: largeFileSize,
    summary: largeSummary,
    plaintextHits: collectFilesContaining(experimentRoot, ['LARGE_TOOL_START_MARKER']),
  }
  if ((scenarios.p38 as { ok?: boolean }).ok !== true) {
    throw new Error(`P38 校验失败：${JSON.stringify(scenarios.p38)}`)
  }

  // ---------------------------------------------------------------- P40：多会话并发写入
  const concurrentA = await createSessionIpc(page, 'P40_CONCURRENT_A')
  const concurrentB = await createSessionIpc(page, 'P40_CONCURRENT_B')
  await page.evaluate(
    async ({ a, b }: { a: string; b: string }) => {
      const win = window as unknown as { nioma: any }
      await Promise.all([
        win.nioma.agent.send('P40_CONCURRENT_A_MARKER 并发会话 A', a),
        win.nioma.agent.send('P40_CONCURRENT_B_MARKER 并发会话 B', b),
      ])
    },
    { a: concurrentA, b: concurrentB },
  )
  const [turnConcurrentA, turnConcurrentB] = await Promise.all([
    waitForTurnByInput(page, concurrentA, 'P40_CONCURRENT_A_MARKER 并发会话 A', 60_000),
    waitForTurnByInput(page, concurrentB, 'P40_CONCURRENT_B_MARKER 并发会话 B', 60_000),
  ])
  const loadedA = readEncrypted(concurrentA)!
  const loadedB = readEncrypted(concurrentB)!
  const jsonA = JSON.stringify(loadedA.entries)
  const jsonB = JSON.stringify(loadedB.entries)
  scenarios.p40 = {
    ok:
      turnConcurrentA.status === 'done' &&
      turnConcurrentB.status === 'done' &&
      jsonA.includes('P40_CONCURRENT_A_MARKER') &&
      !jsonA.includes('P40_CONCURRENT_B_MARKER') &&
      jsonB.includes('P40_CONCURRENT_B_MARKER') &&
      !jsonB.includes('P40_CONCURRENT_A_MARKER') &&
      transcriptSummary(loadedA).toolPairsComplete === true &&
      transcriptSummary(loadedB).toolPairsComplete === true &&
      transcriptSummary(loadedA).committedMatchesChain === true &&
      transcriptSummary(loadedB).committedMatchesChain === true,
    statusA: turnConcurrentA.status,
    statusB: turnConcurrentB.status,
    summaryA: transcriptSummary(loadedA),
    summaryB: transcriptSummary(loadedB),
    noCrossSessionContent:
      !jsonA.includes('P40_CONCURRENT_B_MARKER') && !jsonB.includes('P40_CONCURRENT_A_MARKER'),
  }
  if ((scenarios.p40 as { ok?: boolean }).ok !== true) {
    throw new Error(`P40 校验失败：${JSON.stringify(scenarios.p40)}`)
  }

  // ---------------------------------------------------------------- P41：加密记录损坏/缺失 fail-closed
  const corruptSessionId = await createSessionIpc(page, 'P41_CORRUPT_TRANSCRIPT')
  await runTurnIpc(page, corruptSessionId, 'P41_CORRUPT_SENTINEL 正常一轮', 60_000)
  const corruptFile = piTranscriptPaths.file(experimentRoot, corruptSessionId)
  const corruptMarker = piTranscriptPaths.marker(experimentRoot, corruptSessionId)
  const goodTranscriptBytes = readFileSync(corruptFile)
  const goodMarkerBytes = readFileSync(corruptMarker)
  const corruptCase = await (async () => {
    await close()
    // 翻转最后一条 entry 帧密文中的一个字节（保留长度字段），造成认证失败
    const starts = frameStarts(corruptFile)
    const targetStart = starts[starts.length - 2] ?? starts[starts.length - 1]!
    const tampered = Buffer.from(goodTranscriptBytes)
    const flipAt = targetStart + 4 + Math.max(1, Math.floor((goodTranscriptBytes.length - targetStart) / 2))
    tampered[flipAt] = tampered[flipAt]! ^ 0x01
    writeFileSync(corruptFile, tampered)
    await launch()
    const p = requirePage()
    await p.evaluate(async (id: string) => {
      await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
    }, corruptSessionId)
    await p.evaluate(
      async ({ id, input }: { id: string; input: string }) => {
        await (window as any).nioma.agent.send(input, id)
      },
      { id: corruptSessionId, input: 'P41_CORRUPT_SENTINEL 损坏后尝试' },
    )
    const failedTurn = await waitForTurnByInput(
      p,
      corruptSessionId,
      'P41_CORRUPT_SENTINEL 损坏后尝试',
      30_000,
      ['failed', 'interrupted', 'stopped', 'done'],
    )
    return {
      turnStatus: failedTurn.status,
      turnText: turnFailure(failedTurn).slice(0, 300),
      failedWithExplicitCode: /PI_TRANSCRIPT_(CORRUPT|READ_FAILED|TRUNCATED|KEY_UNAVAILABLE)/.test(
        turnFailure(failedTurn),
      ),
    }
  })()
  // 还原记录与标记后，再验证缺失标记 fail-closed 与可恢复
  await close()
  writeFileSync(corruptFile, goodTranscriptBytes)
  writeFileSync(corruptMarker, goodMarkerBytes)
  rmSync(corruptMarker)
  await launch()
  page = requirePage()
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, corruptSessionId)
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: corruptSessionId, input: 'P41_CORRUPT_SENTINEL 标记缺失后尝试' },
  )
  const missingMarkerTurn = await waitForTurnByInput(
    page,
    corruptSessionId,
    'P41_CORRUPT_SENTINEL 标记缺失后尝试',
    30_000,
    ['failed', 'interrupted', 'stopped', 'done'],
  )
  await close()
  writeFileSync(corruptMarker, goodMarkerBytes)
  await launch()
  page = requirePage()
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, corruptSessionId)
  const recoveredTurn = await runTurnIpc(
    page,
    corruptSessionId,
    'P41_CORRUPT_SENTINEL 恢复后继续',
    60_000,
  )
  const recoveredLoaded = readEncrypted(corruptSessionId)!
  scenarios.p41 = {
    ok:
      corruptCase.turnStatus === 'failed' &&
      corruptCase.failedWithExplicitCode === true &&
      missingMarkerTurn.status === 'failed' &&
      /PI_TRANSCRIPT_(CORRUPT|MISSING)/.test(turnFailure(missingMarkerTurn)) &&
      recoveredTurn.status === 'done' &&
      transcriptSummary(recoveredLoaded).toolPairsComplete === true,
    ciphertextCorruption: corruptCase,
    markerMissing: {
      turnStatus: missingMarkerTurn.status,
      turnText: turnFailure(missingMarkerTurn).slice(0, 300),
    },
    recoveredAfterRestore: {
      turnStatus: recoveredTurn.status,
      summary: transcriptSummary(recoveredLoaded),
    },
  }
  if ((scenarios.p41 as { ok?: boolean }).ok !== true) {
    throw new Error(`P41 校验失败：${JSON.stringify(scenarios.p41)}`)
  }

  // ---------------------------------------------------------------- P21：Agent utilityProcess 被强杀后恢复
  const killSessionId = await createSessionIpc(page, 'P21_KILL_RUNTIME')
  const killRequestIndex = mock.requests.length
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: killSessionId, input: 'E2E_SLOW_ACTION KILL_RUNTIME_MARKER 等待被强杀' },
  )
  await waitForMockRequest(
    (record) => record.userText.includes('KILL_RUNTIME_MARKER'),
    20_000,
    killRequestIndex,
  )
  const killTranscriptFile = piTranscriptPaths.file(experimentRoot, killSessionId)
  let killedPid = 0
  let killTranscriptBefore: Record<string, unknown> | null = null
  for (let i = 0; i < 30; i += 1) {
    if (existsSync(killTranscriptFile)) {
      try {
        const pids = execFileSync('/usr/sbin/lsof', ['-t', killTranscriptFile], {
          encoding: 'utf8',
        })
          .trim()
          .split(/\s+/)
          .map((value) => Number.parseInt(value, 10))
          .filter((value) => Number.isFinite(value) && value > 0)
        const mainPid = await requireApp().evaluate(() => process.pid)
        const candidate = pids.find((pid) => pid !== mainPid)
        if (candidate) {
          killedPid = candidate
          killTranscriptBefore = transcriptSummary(readEncrypted(killSessionId)!)
          break
        }
      } catch {
        /* lsof 可能暂无结果，重试 */
      }
    }
    await sleep(150)
  }
  if (!killedPid) throw new Error('P21 未能定位持有加密会话记录的 Agent utilityProcess')
  process.kill(killedPid, 'SIGKILL')
  await sleep(500)
  let killHistoryAfter: Array<Record<string, any>> = []
  try {
    killHistoryAfter = await page.evaluate(
      async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
      killSessionId,
    )
  } catch {
    killHistoryAfter = []
  }
  const killTurnRecorded = killHistoryAfter.find((turn) =>
    String(turn.input ?? '').includes('KILL_RUNTIME_MARKER'),
  )
  await close()
  await launch()
  page = requirePage()
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, killSessionId)
  const killLoaded = readEncrypted(killSessionId)
  const killRecoveredTurn = await runTurnIpc(
    page,
    killSessionId,
    'RECOVERED_AFTER_RUNTIME_KILL 进程被杀后继续',
    60_000,
  )
  const killLoadedAfter = readEncrypted(killSessionId)!
  const killRequest = await waitForMockRequest(
    (record) => record.userText.includes('RECOVERED_AFTER_RUNTIME_KILL'),
    10_000,
  )
  const killSummaryAfter = transcriptSummary(killLoadedAfter)
  scenarios.p21 = {
    ok:
      killLoaded !== null &&
      transcriptSummary(killLoaded).toolPairsComplete === true &&
      killRecoveredTurn.status === 'done' &&
      killRequest.messagesText.includes('KILL_RUNTIME_MARKER') &&
      killRequest.messagesText.includes('RECOVERED_AFTER_RUNTIME_KILL') &&
      killSummaryAfter.toolPairsComplete === true &&
      JSON.stringify(killLoadedAfter.entries).includes('RECOVERED_AFTER_RUNTIME_KILL'),
    runtimePid: killedPid,
    transcriptBeforeKill: killTranscriptBefore,
    historyAfterKill: killTurnRecorded
      ? { status: killTurnRecorded.status, textPreview: String(killTurnRecorded.text ?? '').slice(0, 120) }
      : null,
    transcriptAfterKill: killLoaded ? transcriptSummary(killLoaded) : null,
    recoveredTurnStatus: killRecoveredTurn.status,
    nextRequestSawKilledTurnContext: killRequest.messagesText.includes('KILL_RUNTIME_MARKER'),
    summaryAfter: killSummaryAfter,
  }
  if ((scenarios.p21 as { ok?: boolean }).ok !== true) {
    throw new Error(`P21 校验失败：${JSON.stringify(scenarios.p21)}`)
  }

  // ---------------------------------------------------------------- P39：Electron 主进程异常退出 + 未完成工具调用恢复
  const crashSessionId = await createSessionIpc(page, 'P39_MAIN_CRASH')
  const crashSessionsBefore = await page.evaluate(
    async () => ((await (window as any).nioma.session.list()) as Array<{ id: string }>).map((s) => s.id),
    null,
  )
  const crashRequestIndex = mock.requests.length
  await page.evaluate(
    async ({ id, input }: { id: string; input: string }) => {
      await (window as any).nioma.agent.send(input, id)
    },
    { id: crashSessionId, input: 'E2E_CRASH_TOOL_ACTION 触发带副作用的延迟工具' },
  )
  await waitForMockRequest(
    (record) => record.userText.includes('E2E_CHILD_DELAY_ACTION'),
    20_000,
    crashRequestIndex,
  )
  const crashTranscriptFile = piTranscriptPaths.file(experimentRoot, crashSessionId)
  let danglingObserved = false
  let crashRuntimePid = 0
  let crashDiag: Record<string, unknown> = {}
  for (let i = 0; i < 80; i += 1) {
    crashDiag = { attempt: i + 1, transcriptExists: existsSync(crashTranscriptFile) }
    if (existsSync(crashTranscriptFile)) {
      try {
        const loaded = readEncrypted(crashSessionId)!
        const entries = loaded.entries
        const hasCall = entries.some((entry) => JSON.stringify(entry).includes('call_crash_'))
        const hasResult = entries.some((entry) => {
          const msg = entry.message as { role?: string; toolCallId?: string } | undefined
          return msg?.role === 'toolResult' && String(msg.toolCallId ?? '').startsWith('call_crash_')
        })
        crashDiag = {
          ...crashDiag,
          entryCount: entries.length,
          hasCall,
          hasResult,
          lastEntryPreview: JSON.stringify(entries[entries.length - 1] ?? null).slice(0, 220),
        }
        if (hasCall && !hasResult) {
          danglingObserved = true
          break
        }
      } catch (error) {
        crashDiag = {
          ...crashDiag,
          readError: error instanceof Error ? error.message : String(error),
        }
      }
    }
    await sleep(100)
  }
  if (!danglingObserved) {
    throw new Error(`P39 未能观察到未完成工具调用：${JSON.stringify(crashDiag)}`)
  }
  // 记录挂起的子会话数量（delegate_agent 已经产生的副作用：创建了子会话并开始一次模型请求）
  const childDelayRequestsBeforeCrash = mock.requests.filter((record) =>
    record.userText.includes('E2E_CHILD_DELAY_ACTION'),
  ).length
  try {
    const pids = execFileSync('/usr/sbin/lsof', ['-t', crashTranscriptFile], { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isFinite(value) && value > 0)
    const mainPid = await requireApp().evaluate(() => process.pid)
    const candidate = pids.find((pid) => pid !== mainPid)
    if (candidate) crashRuntimePid = candidate
  } catch {
    /* ignore */
  }
  const mainPidBeforeCrash = await requireApp().evaluate(() => process.pid)
  process.kill(mainPidBeforeCrash, 'SIGKILL')
  currentApp = null
  currentPage = null
  // 观察 utilityProcess 是否随主进程退出；若仍存活，记录并清理，避免残留进程干扰后续。
  let runtimeSurvivedMainKill = false
  if (crashRuntimePid) {
    for (let i = 0; i < 20; i += 1) {
      await sleep(100)
      try {
        process.kill(crashRuntimePid, 0)
      } catch {
        runtimeSurvivedMainKill = false
        break
      }
      runtimeSurvivedMainKill = true
    }
    if (runtimeSurvivedMainKill) {
      try {
        process.kill(crashRuntimePid, 'SIGKILL')
      } catch {
        /* ignore */
      }
    }
  }
  await sleep(300)
  await launch()
  page = requirePage()
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, crashSessionId)
  const crashLoadedBeforeResume = readEncrypted(crashSessionId)!
  const crashResumeTurn = await runTurnIpc(
    page,
    crashSessionId,
    'AFTER_CRASH_RESUME_MARKER 崩溃恢复后继续',
    70_000,
  )
  const crashLoadedAfter = readEncrypted(crashSessionId)!
  const crashEntriesJson = JSON.stringify(crashLoadedAfter.entries)
  const childDelayRequestsAfterResume = mock.requests.filter((record) =>
    record.userText.includes('E2E_CHILD_DELAY_ACTION'),
  ).length
  const crashSessionsAfter = (await page.evaluate(
    async () => (await (window as any).nioma.session.list()) as Array<Record<string, any>>,
    null,
  )) as Array<Record<string, any>>
  const crashChildrenAfter = crashSessionsAfter.filter(
    (session) =>
      session.parentSessionId === crashSessionId && !crashSessionsBefore.includes(String(session.id)),
  )
  const syntheticResult = crashLoadedAfter.entries.find((entry) => {
    const msg = entry.message as
      | { role?: string; toolCallId?: string; isError?: boolean; content?: Array<{ text?: string }> }
      | undefined
    return (
      msg?.role === 'toolResult' &&
      String(msg.toolCallId ?? '').startsWith('call_crash_') &&
      msg.isError === true &&
      String(JSON.stringify(msg.content ?? '')).includes('不会自动重新执行')
    )
  })
  scenarios.p39 = {
    ok:
      danglingObserved &&
      crashResumeTurn.status === 'done' &&
      syntheticResult !== undefined &&
      childDelayRequestsBeforeCrash === 1 &&
      childDelayRequestsAfterResume === 1 &&
      crashChildrenAfter.length === 1 &&
      transcriptSummary(crashLoadedAfter).toolPairsComplete === true &&
      crashEntriesJson.includes('AFTER_CRASH_RESUME_MARKER') &&
      crashLoadedBeforeResume.entries.some((entry) => JSON.stringify(entry).includes('call_crash_')),
    mainPidKilled: mainPidBeforeCrash,
    runtimePidBeforeCrash: crashRuntimePid || null,
    runtimeSurvivedMainKill,
    danglingToolCallObserved: danglingObserved,
    childDelayRequestsBeforeCrash,
    childDelayRequestsAfterResume,
    childSessionCount: crashChildrenAfter.length,
    toolNotReexecuted:
      childDelayRequestsBeforeCrash === 1 &&
      childDelayRequestsAfterResume === 1 &&
      crashChildrenAfter.length === 1,
    syntheticResultAdded: syntheticResult !== undefined,
    resumeTurnStatus: crashResumeTurn.status,
    entriesBeforeResume: crashLoadedBeforeResume.entries.length,
    entriesAfterResume: crashLoadedAfter.entries.length,
    summaryAfter: transcriptSummary(crashLoadedAfter),
  }
  if ((scenarios.p39 as { ok?: boolean }).ok !== true) {
    throw new Error(`P39 校验失败：${JSON.stringify(scenarios.p39)}`)
  }

  // ---------------------------------------------------------------- P25：加密备份恢复后继续对话
  await close()
  const backupDir = join(mkdtempSync(join(tmpdir(), 'nioma-p25-backup-')), 'encrypted-experiment')
  cpSync(experimentRoot, backupDir, { recursive: true })
  const backupSize = (() => {
    let total = 0
    const walk = (dir: string): void => {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, item.name)
        if (item.isDirectory()) walk(full)
        else total += statSync(full).size
      }
    }
    walk(backupDir)
    return total
  })()
  rmSync(experimentRoot, { recursive: true, force: true })
  cpSync(backupDir, experimentRoot, { recursive: true })
  // 删除派生搜索索引，验证恢复后仍可完整重建
  rmSync(join(harness.home, 'index'), { recursive: true, force: true })
  await launch()
  page = requirePage()
  await page.evaluate(async (id: string) => {
    await (window as any).nioma.agent.setAutoMode(id, true).catch(() => false)
  }, sessionId)
  const historyAfterRestore = await page.evaluate(
    async (id: string) => (await (window as any).nioma.session.history(id)) as Array<Record<string, any>>,
    sessionId,
  )
  const restoredRequestIndex = mock.requests.length
  const restoredTurn = await runTurnIpc(
    page,
    sessionId,
    'P25_RESTORE_CONTINUE_MARKER 备份恢复后继续',
    70_000,
  )
  const restoredRequest = await waitForMockRequest(
    (record) => record.userText.includes('P25_RESTORE_CONTINUE_MARKER'),
    10_000,
    restoredRequestIndex,
  )
  const restoredLoaded = readEncrypted(sessionId)!
  scenarios.p25 = {
    ok:
      backupSize > 0 &&
      historyAfterRestore.length === 3 &&
      restoredTurn.status === 'done' &&
      restoredRequest.messagesText.includes('E2E_READ_ACTION') &&
      restoredRequest.messagesText.includes('P25_RESTORE_CONTINUE_MARKER') &&
      JSON.stringify(restoredLoaded.entries).includes('P25_RESTORE_CONTINUE_MARKER') &&
      transcriptSummary(restoredLoaded).toolPairsComplete === true &&
      transcriptSummary(restoredLoaded).committedMatchesChain === true,
    backupBytes: backupSize,
    historyAfterRestore: historyAfterRestore.length,
    restoredTurnStatus: restoredTurn.status,
    modelSawRestoredContext: restoredRequest.messagesText.includes('E2E_READ_ACTION'),
    summary: transcriptSummary(restoredLoaded),
  }
  if ((scenarios.p25 as { ok?: boolean }).ok !== true) {
    throw new Error(`P25 校验失败：${JSON.stringify(scenarios.p25)}`)
  }

  // ---------------------------------------------------------------- 最终明文残留核对
  const finalMarkerScanHome = collectFilesContaining(harness.home, MARKERS)
  const finalMarkerScanExperiment = collectFilesContaining(experimentRoot, MARKERS)
  // 用户主动写入工作区的文件属于允许的明文（按约定排除）
  const projectOutputFiles = readdirSync(harness.project).filter((name) =>
    ['sample.txt', 'large.txt', 'crash-side-effect.txt', 'agent-output.txt'].includes(name),
  )
  scenarios.residue = {
    ok: finalMarkerScanHome.length === 0 && finalMarkerScanExperiment.length === 0,
    homeHits: finalMarkerScanHome,
    experimentHits: finalMarkerScanExperiment,
    projectFiles: projectOutputFiles,
    projectPlaintextUserFilesOnly: finalMarkerScanHome.length === 0 && finalMarkerScanExperiment.length === 0,
  }
  if (finalMarkerScanHome.length > 0 || finalMarkerScanExperiment.length > 0) {
    throw new Error(
      `发现业务明文残留：home=${JSON.stringify(finalMarkerScanHome.slice(0, 10))} experiment=${JSON.stringify(finalMarkerScanExperiment.slice(0, 10))}`,
    )
  }
  result.ok = Object.values(scenarios).every((scenario) => scenario.ok === true)
}

function branchAncestors(
  entries: Array<Record<string, unknown>>,
  entryId: string,
): string[] {
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]))
  const out: string[] = []
  let current: string | null | undefined = entryId
  let guard = 0
  while (current && guard < 100_000) {
    out.push(current)
    const entry = byId.get(current)
    current = entry ? (entry.parentId as string | null | undefined) : null
    guard += 1
  }
  return out
}

function forksParentId(session: Record<string, any>): string {
  return String(session.parentSessionId ?? '')
}

try {
  await main()
} catch (error) {
  result.error = error instanceof Error ? error.stack ?? error.message : String(error)
  result.ok = false
} finally {
  await close()
  mock.close()
  try {
    harness.cleanup()
  } catch {
    /* ignore */
  }
}

const outIndex = process.argv.indexOf('--out')
const outPath =
  outIndex >= 0 ? process.argv[outIndex + 1] : '../Nioma-doc/research/data-security/round20/raw/electron-pi-encrypted-e2e.json'
result.generatedAt = new Date().toISOString()
result.runtime = { node: process.versions.node, bun: (process.versions as { bun?: string }).bun ?? null }
const text = JSON.stringify(result, null, 2)
if (outPath) writeFileSync(outPath, `${text}\n`, 'utf8')
process.stdout.write(`${text}\n`)
process.exit(result.ok ? 0 : 1)
