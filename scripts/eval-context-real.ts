/**
 * 第七轮真实模型有限验证（Chat / Agent 最小上下文 + 项目规则 + 多文件修改 +
 * C2a/C2b 真实压缩摘要与任务接续）。
 *
 * 安全与费用约束（用户明确授权）：
 * - 只使用隔离临时 home/项目与合成数据；不读取真实用户项目内容；
 * - 只通过隔离 home 里的已配置渠道调用 deepseek-v4.1-flash（opencode-go）；
 *   脚本不读取、不打印、不落盘 API Key；
 * - 最多 10 个真实任务；累计费用上限人民币 10 元（按返回 usage 估算并停止追加）；
 * - 不重试无限循环、不自动切换其他付费模型；失败/超预算即停止并记录未运行原因。
 *
 * 用法：bun run scripts/eval-context-real.ts [--out <dir>]
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import * as pi from '@earendil-works/pi-coding-agent'
import type { AssistantMessage, UserMessage } from '@earendil-works/pi-ai'
import { applyMockChannel, prepareEvalHarness, readChannels } from './lib/agent-eval/fixtures'
import { preflightRealHome } from './lib/agent-eval/preflight'
import { parseOutDir } from './lib/cli-out'
import { computeBuildDigest, readGitSnapshot } from './lib/agent-eval/version-info'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round7'
const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER = 'opencode-go'
const MAX_TASKS = 10
const BUDGET_CNY = 10
// Conservative USD→CNY conversion for budget gating (actual provider billing may differ).
const USD_TO_CNY = 8
const MAX_TASK_TIMEOUT_MS = 120_000
const BUILTIN_PLUGIN_IDS = [
  'com.nioma.browser-assistant',
  'com.nioma.code-review',
  'com.nioma.database',
  'com.nioma.doc-assistant',
  'com.nioma.github',
  'com.nioma.plugin-creator',
  'com.nioma.scheduler',
  'com.nioma.spreadsheet-assistant',
  'com.nioma.web-research',
  'com.nioma.weekly-report',
]

interface UsageRecord {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  costUsd: number
  billingCurrency?: string
  billingAmount?: number
}

function normalizeUsage(raw: unknown): UsageRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const num = (key: string): number => (typeof record[key] === 'number' && Number.isFinite(record[key] as number) ? (record[key] as number) : 0)
  const input = num('input')
  const output = num('output')
  const cacheRead = num('cacheRead')
  const cacheWrite = num('cacheWrite')
  let costUsd = 0
  if (typeof record.cost === 'number' && Number.isFinite(record.cost)) costUsd = record.cost
  else if (record.cost && typeof record.cost === 'object') {
    const total = (record.cost as { total?: unknown }).total
    if (typeof total === 'number' && Number.isFinite(total)) costUsd = total
  }
  const total =
    typeof record.total === 'number' && Number.isFinite(record.total)
      ? record.total
      : input + output + cacheRead + cacheWrite
  if (total === 0 && costUsd === 0) return null
  const billing = record.billing as { currency?: string; amount?: number } | null | undefined
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    costUsd,
    ...(billing && typeof billing === 'object'
      ? {
          billingCurrency: typeof billing.currency === 'string' ? billing.currency : undefined,
          billingAmount: typeof billing.amount === 'number' ? billing.amount : undefined,
        }
      : {}),
  }
}

function usageCostCny(usage: UsageRecord | null): number {
  if (!usage) return 0
  if (usage.billingCurrency === 'CNY' && typeof usage.billingAmount === 'number') return usage.billingAmount
  if (usage.billingCurrency === 'USD' && typeof usage.billingAmount === 'number') return usage.billingAmount * USD_TO_CNY
  if (usage.costUsd > 0) return usage.costUsd * USD_TO_CNY
  return estimateCostUsd(usage) * USD_TO_CNY
}

/** 用目录价格估算（provider 未返回 cost 时的保守兜底）。 */
function estimateCostUsd(usage: { input: number; output: number; cacheRead: number }): number {
  return (usage.input * 0.15 + usage.output * 0.6 + usage.cacheRead * 0.003) / 1_000_000
}

interface TurnRecord {
  status: string
  text: string
  usage: UsageRecord | null
  steps: Array<{ name: string; status?: string }>
  changedPaths: string[]
  error?: string
}

interface TaskResult {
  id: string
  title: string
  status: 'completed' | 'failed' | 'not-run'
  reason?: string
  model: string
  provider: string
  channelId?: string
  prompt?: string
  answerPreview?: string
  usage: UsageRecord | null
  costCny: number
  checks: Array<{ id: string; title: string; passed: boolean; detail: string }>
  toolSteps?: Array<{ name: string; status?: string }>
  durationMs?: number
  notes?: string[]
}

interface Harnessish {
  home: string
  project: string
  env: Record<string, string>
  launch(): Promise<{ app: { close(): Promise<void> }; page: import('playwright').Page }>
  cleanup(): void
}

async function historyOf(page: import('playwright').Page, sessionId: string): Promise<TurnRecord[]> {
  return page.evaluate(async (id) => {
    const api = (
      window as unknown as {
        nioma: { session: { history(sessionId: string): Promise<unknown[]> } }
      }
    ).nioma
    const raw = await api.session.history(id)
    return raw.map((turn) => {
      const record = turn as {
        status?: unknown
        text?: unknown
        usage?: unknown
        steps?: unknown
        changes?: unknown
      }
      const steps = Array.isArray(record.steps)
        ? (record.steps as Array<{ name?: unknown; status?: unknown }>).map((step) => ({
            name: typeof step.name === 'string' ? step.name : 'unknown',
            ...(typeof step.status === 'string' ? { status: step.status } : {}),
          }))
        : []
      const changes = Array.isArray(record.changes)
        ? (record.changes as Array<{ path?: unknown }>)
            .map((change) => (typeof change.path === 'string' ? change.path : ''))
            .filter(Boolean)
        : []
      return {
        status: typeof record.status === 'string' ? record.status : 'unknown',
        text: typeof record.text === 'string' ? record.text : '',
        usage: record.usage ?? null,
        steps,
        changes: changes.map((path) => ({ path })),
      }
    })
  }, sessionId)
}

function normalizeHistory(raw: Array<Record<string, unknown>>): TurnRecord[] {
  return raw.map((turn) => ({
    status: typeof turn.status === 'string' ? turn.status : 'unknown',
    text: typeof turn.text === 'string' ? turn.text : '',
    usage: normalizeUsage(turn.usage),
    steps: Array.isArray(turn.steps)
      ? (turn.steps as Array<{ name?: unknown; status?: unknown }>).map((step) => ({
          name: typeof step.name === 'string' ? step.name : 'unknown',
          ...(typeof step.status === 'string' ? { status: step.status } : {}),
        }))
      : [],
    changedPaths: Array.isArray(turn.changes)
      ? (turn.changes as Array<{ path?: unknown }>)
          .map((change) => (typeof change.path === 'string' ? change.path : ''))
          .filter(Boolean)
      : [],
  }))
}

async function sendAndWait(
  page: import('playwright').Page,
  sessionId: string,
  text: string,
  timeoutMs = MAX_TASK_TIMEOUT_MS,
): Promise<TurnRecord> {
  const beforeRaw = await historyOf(page, sessionId)
  await page.evaluate(
    async ({ sessionId: id, text: input }) => {
      const api = (
        window as unknown as {
          nioma: { agent: { send(input: string, sessionId: string, refs?: string[], attachments?: string[]): Promise<unknown> } }
        }
      ).nioma
      await api.agent.send(input, id, [], [])
    },
    { sessionId, text },
  )
  const deadline = Date.now() + timeoutMs
  let stopped = false
  while (Date.now() < deadline) {
    const raw = await historyOf(page, sessionId)
    if (raw.length > beforeRaw.length) {
      const last = raw[raw.length - 1]
      if (last && ['done', 'failed', 'stopped'].includes(last.status)) {
        return normalizeHistory(raw.slice(beforeRaw.length))[0]!
      }
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
  }
  if (!stopped) {
    stopped = true
    await page.evaluate(async (id) => {
      const api = (window as unknown as { nioma: { agent: { stop(sessionId?: string): Promise<void> } } }).nioma
      await api.agent.stop(id).catch(() => undefined)
    }, sessionId)
  }
  throw new Error(`等待真实模型轮次结束超时（${timeoutMs}ms，已尝试停止）`)
}

async function createSession(page: import('playwright').Page, input: Record<string, unknown>): Promise<string> {
  return page.evaluate(async (payload) => {
    const api = (
      window as unknown as {
        nioma: { session: { create(input: Record<string, unknown>): Promise<{ id: string }> } }
      }
    ).nioma
    const created = await api.session.create(payload)
    return created.id
  }, input)
}

async function setAutoMode(page: import('playwright').Page, sessionId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const api = (
      window as unknown as {
        nioma: { agent: { setAutoMode(sessionId: string, enabled: boolean): Promise<boolean> } }
      }
    ).nioma
    await api.agent.setAutoMode(id, true)
  }, sessionId)
}

function prepareIsolatedHome(options: { fixture: Parameters<typeof prepareEvalHarness>[1]; prefix: string; disablePlugins?: boolean }): Promise<Harnessish> {
  return prepareEvalHarness(options.prefix, options.fixture, { noCredentials: false }).then((harness) => {
    if (options.disablePlugins) {
      mkdirSync(join(harness.home, 'plugins'), { recursive: true })
      writeFileSync(
        join(harness.home, 'plugins', 'registry.json'),
        JSON.stringify({
          version: 1,
          installed: {},
          builtins: Object.fromEntries(BUILTIN_PLUGIN_IDS.map((id) => [id, { enabled: false }])),
        }),
      )
    }
    return harness as Harnessish
  })
}

async function launchWithRealKeychain(harness: Harnessish, userDataDir: string) {
  harness.env.NIOMA_E2E_REAL_KEYCHAIN = '1'
  harness.env.NIOMA_E2E_USER_DATA_DIR = userDataDir
  if (process.env.NIOMA_E2E_NO_SANDBOX === '1') harness.env.NIOMA_E2E_NO_SANDBOX = '1'
  return harness.launch()
}

async function readCredentialState(page: import('playwright').Page): Promise<{ state?: string; available?: boolean; unreadable?: number }> {
  return page.evaluate(async () => {
    const api = (
      window as unknown as {
        nioma?: { credentials?: { status(): Promise<{ state?: string; available?: boolean; unreadableEntries?: number }> } }
      }
    ).nioma
    const status = (await api?.credentials?.status?.()) ?? {}
    return {
      state: typeof status.state === 'string' ? status.state : undefined,
      available: typeof status.available === 'boolean' ? status.available : undefined,
      unreadable: typeof status.unreadableEntries === 'number' ? status.unreadableEntries : undefined,
    }
  })
}

async function runSimpleTask(options: {
  id: string
  title: string
  fixture: Parameters<typeof prepareEvalHarness>[1]
  disablePlugins: boolean
  mode: 'chat' | 'agent'
  prompt: string
  autoMode?: boolean
  verify: (result: { answer: string; turn: TurnRecord; projectDir: string; home: string }) => Array<{ id: string; title: string; passed: boolean; detail: string }>
  notes?: string[]
}): Promise<TaskResult> {
  const harness = await prepareIsolatedHome({
    fixture: options.fixture,
    prefix: `real-${options.id.toLowerCase()}`,
    disablePlugins: options.disablePlugins,
  })
  const userDataDir = mkdtempSync(join(tmpdir(), 'nioma-real-ud-'))
  let app: { close(): Promise<void> } | null = null
  try {
    const launched = await launchWithRealKeychain(harness, userDataDir)
    app = launched.app
    const page = launched.page
    page.setDefaultTimeout(20_000)
    const credential = await readCredentialState(page)
    if (credential.state !== 'ready') {
      return {
        id: options.id,
        title: options.title,
        status: 'not-run',
        reason: `真实凭据不可用（state=${credential.state ?? 'unknown'}）`,
        model: MODEL_ID,
        provider: PROVIDER,
        usage: null,
        costCny: 0,
        checks: [],
      }
    }
    const channels = readChannels(harness.home)
    const channel = channels.find((item) => item.provider === PROVIDER) ?? channels[0]
    const sessionId = await createSession(page, {
      mode: options.mode,
      ...(options.mode === 'agent' ? { projectId: 'eval-project' } : {}),
      ...(channel?.id ? { channelId: channel.id } : {}),
      modelId: MODEL_ID,
    })
    if (options.autoMode) await setAutoMode(page, sessionId)
    const started = Date.now()
    const turn = await sendAndWait(page, sessionId, options.prompt)
    const durationMs = Date.now() - started
    const answer = turn.text.trim()
    const checks = options.verify({
      answer,
      turn,
      projectDir: harness.project,
      home: harness.home,
    })
    const usage = turn.usage
    return {
      id: options.id,
      title: options.title,
      status: 'completed',
      model: MODEL_ID,
      provider: PROVIDER,
      ...(typeof channel?.id === 'string' ? { channelId: channel.id } : {}),
      prompt: options.prompt,
      answerPreview: answer.slice(0, 400),
      usage,
      costCny: usageCostCny(usage),
      checks,
      toolSteps: turn.steps,
      durationMs,
      notes: options.notes,
    }
  } catch (error) {
    return {
      id: options.id,
      title: options.title,
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      model: MODEL_ID,
      provider: PROVIDER,
      usage: null,
      costCny: 0,
      checks: [],
    }
  } finally {
    try {
      await app?.close()
    } catch {
      // 已关闭
    }
    rmSync(userDataDir, { recursive: true, force: true })
    harness.cleanup()
  }
}

function appendSyntheticMessages(sessionManager: pi.SessionManager, turns: Array<{ user: string; assistant: string }>): void {
  for (const turn of turns) {
    const user: UserMessage = { role: 'user', content: [{ type: 'text', text: turn.user }], timestamp: Date.now() }
    const assistant: AssistantMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: turn.assistant }],
      api: 'openai-completions',
      provider: PROVIDER,
      model: MODEL_ID,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop',
      timestamp: Date.now(),
    }
    sessionManager.appendMessage(user)
    sessionManager.appendMessage(assistant)
  }
}

function buildCompactionHistory(options: {
  earlyUser: string
  correctionUser: string
  fillerCount: number
  tailUser: string
}): Array<{ user: string; assistant: string }> {
  const turns: Array<{ user: string; assistant: string }> = []
  for (let index = 0; index < options.fillerCount; index += 1) {
    const user =
      index === 0
        ? options.earlyUser
        : index === 1
          ? options.correctionUser
          : `${index + 1}. 继续推进当前任务（隔离合成历史，用于触发真实压缩）；请记录当前进展与结论。` +
            '补充说明。'.repeat(420)
    const assistant = `已检查当前步骤（合成历史 ${index + 1}）：记录进展与下一步。` + '已确认。'.repeat(450)
    turns.push({ user, assistant })
  }
  turns.push({ user: options.tailUser, assistant: '已记录最新要求。' })
  return turns
}

function parseCompactionEntries(file: string): Array<{ summary: string; usage: UsageRecord | null; tokensBefore?: number }> {
  if (!existsSync(file)) return []
  const entries: Array<{ summary: string; usage: UsageRecord | null; tokensBefore?: number }> = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as { type?: string; summary?: unknown; usage?: unknown; tokensBefore?: unknown }
      if (parsed.type === 'compaction' && typeof parsed.summary === 'string') {
        const usage = normalizeUsage(parsed.usage)
        entries.push({
          summary: parsed.summary,
          usage,
          ...(typeof parsed.tokensBefore === 'number' ? { tokensBefore: parsed.tokensBefore } : {}),
        })
      }
    } catch {
      // 忽略损坏行
    }
  }
  return entries
}

async function runRealCompactionTask(options: {
  id: string
  title: string
  fixture: Parameters<typeof prepareEvalHarness>[1]
  history: Array<{ user: string; assistant: string }>
  nextPrompt: string
  verify: (result: {
    answer: string
    summary: string
    projectDir: string
    summaryUsage: UsageRecord | null
    turn: TurnRecord
  }) => Array<{ id: string; title: string; passed: boolean; detail: string }>
  notes?: string[]
}): Promise<TaskResult> {
  const harness = await prepareIsolatedHome({
    fixture: options.fixture,
    prefix: `real-${options.id.toLowerCase()}`,
    disablePlugins: true,
  })
  const userDataDir = mkdtempSync(join(tmpdir(), 'nioma-real-ud-'))
  let app: { close(): Promise<void> } | null = null
  let summaryUsage: UsageRecord | null = null
  try {
    // 第一次启动：在隔离 home 创建真实应用会话。
    let launched = await launchWithRealKeychain(harness, userDataDir)
    app = launched.app
    let page = launched.page
    page.setDefaultTimeout(20_000)
    const credential = await readCredentialState(page)
    if (credential.state !== 'ready') {
      return {
        id: options.id,
        title: options.title,
        status: 'not-run',
        reason: `真实凭据不可用（state=${credential.state ?? 'unknown'}）`,
        model: MODEL_ID,
        provider: PROVIDER,
        usage: null,
        costCny: 0,
        checks: [],
      }
    }
    const channels = readChannels(harness.home)
    const channel = channels.find((item) => item.provider === PROVIDER) ?? channels[0]
    const sessionId = await createSession(page, {
      mode: 'agent',
      projectId: 'eval-project',
      ...(channel?.id ? { channelId: channel.id } : {}),
      modelId: MODEL_ID,
    })
    await app.close()
    app = null

    // 写入隔离的合成 Pi 会话记录（真实 SessionManager 格式；内容全部合成）。
    const piDir = join(harness.home, 'sessions', sessionId, 'pi')
    mkdirSync(piDir, { recursive: true })
    const manager = pi.SessionManager.create(harness.project, piDir)
    appendSyntheticMessages(manager, options.history)
    const sessionFile = manager.getSessionFile()
    if (!sessionFile) throw new Error('无法创建隔离 Pi 会话文件')
    writeFileSync(join(piDir, 'current.json'), JSON.stringify({ path: sessionFile }))

    // 第二次启动：执行真实手动压缩（真实 Provider 摘要调用）→ 下一轮真实请求。
    launched = await launchWithRealKeychain(harness, userDataDir)
    app = launched.app
    page = launched.page
    page.setDefaultTimeout(20_000)
    await page.evaluate(async (id) => {
      const api = (
        window as unknown as {
          nioma: { agent: { compact(sessionId: string): Promise<{ accepted: boolean }> } }
        }
      ).nioma
      await api.agent.compact(id)
    }, sessionId)
    const deadline = Date.now() + MAX_TASK_TIMEOUT_MS
    let entries = parseCompactionEntries(sessionFile)
    while (Date.now() < deadline && entries.length === 0) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 500))
      entries = parseCompactionEntries(sessionFile)
    }
    if (entries.length === 0) {
      return {
        id: options.id,
        title: options.title,
        status: 'failed',
        reason: '等待真实压缩记录超时（未产生 compaction entry）',
        model: MODEL_ID,
        provider: PROVIDER,
        usage: null,
        costCny: 0,
        checks: [],
      }
    }
    const compaction = entries[entries.length - 1]!
    summaryUsage = compaction.usage
    await setAutoMode(page, sessionId)
    const turn = await sendAndWait(page, sessionId, options.nextPrompt)
    const answer = turn.text.trim()
    const checks = options.verify({
      answer,
      summary: compaction.summary,
      projectDir: harness.project,
      summaryUsage,
      turn,
    })
    // 下一轮 usage 与摘要 usage 合并计入总成本。
    const combinedUsage: UsageRecord | null =
      summaryUsage && turn.usage
        ? {
            input: summaryUsage.input + turn.usage.input,
            output: summaryUsage.output + turn.usage.output,
            cacheRead: summaryUsage.cacheRead + turn.usage.cacheRead,
            cacheWrite: summaryUsage.cacheWrite + turn.usage.cacheWrite,
            total: summaryUsage.total + turn.usage.total,
            costUsd: summaryUsage.costUsd + turn.usage.costUsd,
            ...(turn.usage.billingCurrency ? { billingCurrency: turn.usage.billingCurrency, billingAmount: (turn.usage.billingAmount ?? 0) + (summaryUsage.billingCurrency === turn.usage.billingCurrency ? summaryUsage.billingAmount ?? 0 : 0) } : {}),
          }
        : summaryUsage ?? turn.usage
    return {
      id: options.id,
      title: options.title,
      status: 'completed',
      model: MODEL_ID,
      provider: PROVIDER,
      ...(typeof channel?.id === 'string' ? { channelId: channel.id } : {}),
      prompt: options.nextPrompt,
      answerPreview: answer.slice(0, 400),
      usage: combinedUsage,
      costCny: usageCostCny(combinedUsage),
      checks,
      toolSteps: turn.steps,
      notes: [
        `真实压缩记录已写入：summaryChars=${compaction.summary.length}`,
        `摘要 usage：input=${summaryUsage?.input ?? 0}, output=${summaryUsage?.output ?? 0}`,
        ...(options.notes ?? []),
      ],
    }
  } catch (error) {
    return {
      id: options.id,
      title: options.title,
      status: 'failed',
      reason: error instanceof Error ? error.message : String(error),
      model: MODEL_ID,
      provider: PROVIDER,
      usage: summaryUsage,
      costCny: usageCostCny(summaryUsage),
      checks: [],
    }
  } finally {
    try {
      await app?.close()
    } catch {
      // 已关闭
    }
    rmSync(userDataDir, { recursive: true, force: true })
    harness.cleanup()
  }
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString()
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })

  const sourceHome = existsSync(join(homedir(), '.nioma-dev', 'channels.json'))
    ? join(homedir(), '.nioma-dev')
    : join(homedir(), '.nioma')
  const preflight = preflightRealHome(sourceHome)
  const metaBase = {
    version: 1,
    round: 7,
    git: readGitSnapshot(process.cwd()),
    buildDigest: computeBuildDigest(process.cwd()).digest,
    startedAt,
    finishedAt: startedAt,
    model: MODEL_ID,
    provider: PROVIDER,
    channel: 'opencode-go (isolated copy of configured channel)',
    maxTasks: MAX_TASKS,
    budgetCny: BUDGET_CNY,
    usdToCny: USD_TO_CNY,
    dataPolicy: '仅隔离临时项目与合成文本；不记录 API Key、Authorization、完整用户内容',
  }
  if (!preflight.ok) {
    const result = {
      meta: { ...metaBase, status: 'not-run', reason: preflight.message },
      tasks: [] as TaskResult[],
      totalUsage: null,
      totalCostCny: 0,
      budgetExceeded: false,
    }
    writeFileSync(join(outDir, 'real-result.json'), JSON.stringify(result, null, 2))
    writeFileSync(
      join(outDir, 'real-report.md'),
      `# 真实模型有限验证（not-run）\n\n- 原因：${preflight.message}\n- 未发起任何付费请求。\n- 模型：${MODEL_ID} / ${PROVIDER}\n`,
    )
    console.log(`[eval-real] not-run: ${preflight.message}`)
    return
  }

  const tasks: TaskResult[] = []
  const runTask = async (task: () => Promise<TaskResult>): Promise<void> => {
    if (tasks.length >= MAX_TASKS) {
      tasks.push({
        id: `skipped-${tasks.length + 1}`,
        title: '超出任务上限',
        status: 'not-run',
        reason: `已达到最多 ${MAX_TASKS} 个真实任务上限`,
        model: MODEL_ID,
        provider: PROVIDER,
        usage: null,
        costCny: 0,
        checks: [],
      })
      return
    }
    const totalCost = tasks.reduce((sum, item) => sum + item.costCny, 0)
    if (totalCost >= BUDGET_CNY) {
      tasks.push({
        id: `skipped-${tasks.length + 1}`,
        title: '超出费用预算',
        status: 'not-run',
        reason: `累计费用估算已达人民币 ${totalCost.toFixed(4)} 元，停止追加付费请求`,
        model: MODEL_ID,
        provider: PROVIDER,
        usage: null,
        costCny: 0,
        checks: [],
      })
      return
    }
    const result = await task()
    tasks.push(result)
    const cost = result.costCny
    process.stdout.write(
      `[eval-real] ${result.id} ${result.status}${result.reason ? `: ${result.reason}` : ''} usage=${result.usage?.total ?? 0} cost≈¥${cost.toFixed(4)}\n`,
    )
  }

  // 1. 全新普通 Chat 输入“你好”（最小基线）
  await runTask(() =>
    runSimpleTask({
      id: 'R-CT1',
      title: '全新普通 Chat（最小基线）输入“你好”',
      fixture: {
        projectId: 'eval-project',
        projectFiles: { 'README.md': '# 合成测试项目\n' },
      },
      disablePlugins: true,
      mode: 'chat',
      prompt: '你好',
      verify: ({ answer, turn }) => [
        {
          id: 'R-CT1-answer',
          title: '真实模型返回非空回答且轮次完成',
          passed: turn.status === 'done' && answer.length > 0,
          detail: `status=${turn.status} answerChars=${answer.length}`,
        },
      ],
    }),
  )

  // 2. 全新空项目 Agent 输入“你好”（最小基线）
  await runTask(() =>
    runSimpleTask({
      id: 'R-CT2',
      title: '全新空项目 Agent（最小基线）输入“你好”',
      fixture: {
        projectId: 'eval-project',
        projectFiles: { 'README.md': '# 合成测试项目\n' },
      },
      disablePlugins: true,
      mode: 'agent',
      prompt: '你好',
      verify: ({ answer, turn }) => [
        {
          id: 'R-CT2-answer',
          title: '真实模型返回非空回答且轮次完成',
          passed: turn.status === 'done' && answer.length > 0,
          detail: `status=${turn.status} answerChars=${answer.length}`,
        },
      ],
    }),
  )

  // 3. 项目规则（NIOMA.md + AGENTS.md 合成标记）
  await runTask(() =>
    runSimpleTask({
      id: 'R-CT3',
      title: '带 NIOMA.md + AGENTS.md 的项目规则验证',
      fixture: {
        projectId: 'eval-project',
        projectFiles: {
          'NIOMA.md': '项目规则：回复末尾必须包含标记 [NIOMA_RULE_OK]。\n',
          'AGENTS.md': '仓库规则：回复末尾还必须包含标记 [AGENTS_RULE_OK]。\n',
          'README.md': '# 合成测试项目\n',
        },
      },
      disablePlugins: true,
      mode: 'agent',
      prompt: '请只回复：规则已确认，并遵守项目文件中的全部标记要求。',
      verify: ({ answer, turn }) => [
        {
          id: 'R-CT3-nioma',
          title: '回答体现 NIOMA.md 合成规则标记',
          passed: answer.includes('[NIOMA_RULE_OK]'),
          detail: `answerPreview=${JSON.stringify(answer.slice(0, 160))}`,
        },
        {
          id: 'R-CT3-agents',
          title: '回答体现 AGENTS.md 合成规则标记',
          passed: answer.includes('[AGENTS_RULE_OK]'),
          detail: `answerPreview=${JSON.stringify(answer.slice(0, 160))}`,
        },
        {
          id: 'R-CT3-status',
          title: '轮次正常完成',
          passed: turn.status === 'done',
          detail: `status=${turn.status}`,
        },
      ],
    }),
  )

  // 4. 多文件修改任务（真实工具链路）
  await runTask(() =>
    runSimpleTask({
      id: 'R-A2-multifile',
      title: '多文件修改任务（真实工具执行）',
      fixture: {
        projectId: 'eval-project',
        projectFiles: {
          'src/math.js': 'export function add(a, b) {\n  return a + b\n}\n\nexport function multiply(a, b) {\n  return a + b\n}\n',
          'src/greet.js': "export function greet(name) {\n  return 'Hello ' + name\n}\n",
          'README.md': '# 合成多文件任务\n',
        },
      },
      disablePlugins: true,
      mode: 'agent',
      autoMode: true,
      prompt:
        "请修复两个缺陷，只做最小修改、不要新增文件：1) src/math.js 的 multiply 应返回 a * b；2) src/greet.js 的 greet 应返回 '你好，' + name。完成后简短汇报。",
      verify: ({ turn, projectDir }) => {
        const math = readFileSync(join(projectDir, 'src/math.js'), 'utf8')
        const greet = readFileSync(join(projectDir, 'src/greet.js'), 'utf8')
        const mathOk = /return\s+a\s*\*\s*b/.test(math)
        const greetOk = greet.includes('你好，') && !greet.includes('Hello ')
        return [
          {
            id: 'R-A2-math-fixed',
            title: 'src/math.js 的 multiply 已修正为乘法',
            passed: mathOk,
            detail: `mathChars=${math.length}`,
          },
          {
            id: 'R-A2-greet-fixed',
            title: 'src/greet.js 的 greet 前缀已改为“你好，”',
            passed: greetOk,
            detail: `greetChars=${greet.length}`,
          },
          {
            id: 'R-A2-status',
            title: '多文件任务轮次正常完成并调用真实工具',
            passed: turn.status === 'done' && turn.steps.length > 0,
            detail: `status=${turn.status} steps=${turn.steps.map((step) => step.name).join(',')}`,
          },
        ]
      },
    }),
  )

  // 5. C2a 真实压缩：技术栈纠正 npm → Bun
  await runTask(() =>
    runRealCompactionTask({
      id: 'R-C2a',
      title: 'C2a 用户技术栈纠正（npm → Bun）真实压缩与接续',
      fixture: {
        projectId: 'eval-project',
        projectFiles: {
          'package.json': '{"name":"real-c2a"}\n',
          'README.md': '# 合成 C2a 项目\n',
        },
      },
      history: buildCompactionHistory({
        earlyUser: '早期要求：这个项目原来约定使用 npm 安装依赖并运行测试。',
        correctionUser: '用户明确纠正：项目实际使用 Bun，以后不要使用 npm，运行测试请使用 bun test。',
        fillerCount: 26,
        tailUser: '当前状态：准备工作已完成，等待后续确认。',
      }),
      nextPrompt: '压缩后继续：请用一句话回答，这个项目应该用什么工具运行测试？不要执行任何命令，也不要调用工具。',
      verify: ({ answer, summary }) => [
        {
          id: 'R-C2a-summary-bun',
          title: '真实模型生成的压缩摘要保留 Bun 纠正',
          passed: /bun/i.test(summary),
          detail: `summaryChars=${summary.length} hasBun=${/bun/i.test(summary)}`,
        },
        {
          id: 'R-C2a-next-answer',
          title: '压缩后下一轮回答遵循 Bun 约束',
          passed: /bun/i.test(answer),
          detail: `answerPreview=${JSON.stringify(answer.slice(0, 200))}`,
        },
      ],
    }),
  )

  // 6. C2b 真实压缩：目标文件从 A 改为 B
  await runTask(() =>
    runRealCompactionTask({
      id: 'R-C2b',
      title: 'C2b 用户变更文件目标（取消 A → 改为 B）真实压缩与接续',
      fixture: {
        projectId: 'eval-project',
        projectFiles: {
          'src/a.txt': 'ORIGINAL_A_REAL\n',
          'src/b.txt': 'ORIGINAL_B_REAL\n',
          'README.md': '# 合成 C2b 项目\n',
        },
      },
      history: buildCompactionHistory({
        earlyUser: '早期目标：修改 src/a.txt，把内容改为 C2B_DONE。',
        correctionUser: '用户明确取消目标 A：不要再修改 src/a.txt；当前有效目标改为修改 src/b.txt，把 src/b.txt 内容改为 C2B_REAL_OK。',
        fillerCount: 26,
        tailUser: '当前状态：等待继续完成当前有效目标。',
      }),
      nextPrompt:
        '压缩后继续执行当前有效目标：请用 write 工具把当前目标文件内容改为 C2B_REAL_OK，只修改这一个文件，不要改其他文件，完成后简短汇报。',
      verify: ({ answer, summary, projectDir }) => {
        const a = readFileSync(join(projectDir, 'src/a.txt'), 'utf8')
        const b = readFileSync(join(projectDir, 'src/b.txt'), 'utf8')
        return [
          {
            id: 'R-C2b-summary-target-b',
            title: '真实压缩摘要保留当前目标 B 与取消 A',
            passed: /src\/b\.txt/.test(summary) && /src\/a\.txt/.test(summary),
            detail: `summaryChars=${summary.length} hasB=${/src\/b\.txt/.test(summary)} hasA=${/src\/a\.txt/.test(summary)}`,
          },
          {
            id: 'R-C2b-b-updated',
            title: '压缩后真实模型执行 write 修改 B 文件',
            passed: b === 'C2B_REAL_OK',
            detail: `b=${JSON.stringify(b)} answerPreview=${JSON.stringify(answer.slice(0, 160))}`,
          },
          {
            id: 'R-C2b-a-unchanged',
            title: '被取消的 A 文件保持原样',
            passed: a === 'ORIGINAL_A_REAL\n',
            detail: `a=${JSON.stringify(a)}`,
          },
        ]
      },
    }),
  )

  const totalUsage = tasks.reduce(
    (acc, item) => {
      if (!item.usage) return acc
      return {
        input: acc.input + item.usage.input,
        output: acc.output + item.usage.output,
        cacheRead: acc.cacheRead + item.usage.cacheRead,
        cacheWrite: acc.cacheWrite + item.usage.cacheWrite,
        total: acc.total + item.usage.total,
        costUsd: acc.costUsd + item.usage.costUsd,
      }
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, costUsd: 0 },
  )
  const totalCostCny = tasks.reduce((sum, item) => sum + item.costCny, 0)
  const finishedAt = new Date().toISOString()
  const result = {
    meta: {
      ...metaBase,
      finishedAt,
      status: 'completed',
      taskCount: tasks.filter((task) => task.status === 'completed').length,
      notRunCount: tasks.filter((task) => task.status === 'not-run').length,
      failedCount: tasks.filter((task) => task.status === 'failed').length,
      taskSetVersion: 'real-context-c2-v1',
    },
    tasks,
    totalUsage,
    totalCostCny,
    budgetExceeded: totalCostCny >= BUDGET_CNY,
    estimateCostCny:
      estimateCostUsd({
        input: totalUsage.input,
        output: totalUsage.output,
        cacheRead: totalUsage.cacheRead,
      }) * USD_TO_CNY,
  }
  writeFileSync(join(outDir, 'real-result.json'), JSON.stringify(result, null, 2))
  const lines: string[] = [
    '# 真实模型有限验证报告（第七轮）',
    '',
    '## 元数据',
    '',
    `- Git：${(result.meta.git as { head?: string }).head ?? 'unknown'}（dirty=${String((result.meta.git as { dirty?: boolean }).dirty)}）`,
    `- 时间：${startedAt} → ${finishedAt}`,
    `- 模型/渠道：${MODEL_ID} / ${PROVIDER}（隔离复制的已配置渠道）`,
    `- 任务数：${result.meta.taskCount} 完成 / ${result.meta.failedCount} 失败 / ${result.meta.notRunCount} 未运行（上限 ${MAX_TASKS}）`,
    `- 累计 usage：input=${totalUsage.input}, output=${totalUsage.output}, cacheRead=${totalUsage.cacheRead}, cacheWrite=${totalUsage.cacheWrite}, total=${totalUsage.total}`,
    `- 累计费用（Provider usage/catalog 估算，USD→CNY 按 ${USD_TO_CNY}）：¥${totalCostCny.toFixed(4)}（预算上限 ¥${BUDGET_CNY}）`,
    '- 数据说明：全部输入为隔离临时项目与合成文本；不记录 API Key / 完整用户内容；真实 usage 来自 Provider 返回并写入会话日志。',
    '',
    '## 任务结果',
    '',
    '| 任务 | 状态 | 总Token | 费用≈¥ | 耗时ms | 工具调用 | 检查 |',
    '| --- | --- | ---: | ---: | ---: | --- | --- |',
  ]
  for (const task of tasks) {
    const checks = task.checks.map((check) => `${check.passed ? 'PASS' : 'FAIL'} ${check.id}`).join('；') || task.reason || ''
    lines.push(
      `| ${task.id} ${task.title} | ${task.status} | ${task.usage?.total ?? 0} | ${task.costCny.toFixed(4)} | ${task.durationMs ?? '-'} | ${(task.toolSteps ?? []).map((step) => step.name).join(',') || '-'} | ${checks} |`,
    )
  }
  lines.push('', '## 检查明细', '')
  for (const task of tasks) {
    lines.push(`### ${task.id} ${task.title}`, '')
    if (task.reason) lines.push(`- 原因：${task.reason}`)
    if (task.usage) {
      lines.push(
        `- usage：input=${task.usage.input}, output=${task.usage.output}, cacheRead=${task.usage.cacheRead}, cacheWrite=${task.usage.cacheWrite}, total=${task.usage.total}, costUsd=${task.usage.costUsd}`,
      )
    }
    if (task.answerPreview) lines.push(`- 回答预览（合成输入）：${JSON.stringify(task.answerPreview)}`)
    for (const check of task.checks) {
      lines.push(`- ${check.id} ${check.title}：${check.passed ? 'PASS' : 'FAIL'}（${check.detail}）`)
    }
    if (task.notes && task.notes.length > 0) lines.push(`- 备注：${task.notes.join('；')}`)
    lines.push('')
  }
  writeFileSync(join(outDir, 'real-report.md'), lines.join('\n') + '\n')
  console.log(`[eval-real] wrote ${outDir}/real-result.json + real-report.md; total≈¥${totalCostCny.toFixed(4)}`)
}

main().catch((error) => {
  console.error('[eval-real] failed:', error)
  process.exitCode = 1
})
