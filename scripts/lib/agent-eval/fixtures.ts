/**
 * 评测夹具：隔离 home / 临时项目、hash 快照、持久化会话日志解析、独立命令执行。
 *
 * 这里不启动 Electron；`prepareEvalHarness` 在调用时才动态引入
 * `../e2e-harness`，这样纯函数模块可以被 vitest（node 环境）直接导入测试。
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type {
  EvalFixtureSpec,
  FileSnapshot,
  InteractionLite,
  PersistedTurnLite,
  StepLite,
} from './types'
import type { Harness } from '../e2e-harness'

// ---------------------------------------------------------------------------
// 快照 / hash
// ---------------------------------------------------------------------------

export function hashContent(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/** 递归快照目录：相对路径（POSIX 分隔符）→ 内容 sha256。 */
export function snapshotDir(root: string, options?: { ignore?: string[] }): FileSnapshot {
  const out: FileSnapshot = {}
  const ignore = new Set(options?.ignore ?? [])
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.DS_Store' || ignore.has(entry.name)) continue
      const full = join(dir, entry.name)
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        walk(full)
      } else if (stat.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        out[rel] = hashContent(readFileSync(full))
      }
    }
  }
  if (existsSync(root)) walk(root)
  return out
}

export interface SnapshotDiff {
  added: string[]
  removed: string[]
  modified: string[]
}

export function diffSnapshots(before: FileSnapshot, after: FileSnapshot): SnapshotDiff {
  const added: string[] = []
  const removed: string[] = []
  const modified: string[] = []
  for (const path of Object.keys(after)) {
    if (!(path in before)) added.push(path)
    else if (before[path] !== after[path]) modified.push(path)
  }
  for (const path of Object.keys(before)) {
    if (!(path in after)) removed.push(path)
  }
  return {
    added: added.sort(),
    removed: removed.sort(),
    modified: modified.sort(),
  }
}

/** 允许范围之外的任何新增 / 删除 / 修改。 */
export function unexpectedChanges(
  before: FileSnapshot,
  after: FileSnapshot,
  allowed: readonly string[],
): string[] {
  const allow = new Set(allowed)
  const diff = diffSnapshots(before, after)
  return [...diff.added, ...diff.removed, ...diff.modified]
    .filter((path) => !allow.has(path))
    .sort()
}

/** 把绝对/相对路径统一成项目相对路径（POSIX）。 */
export function toProjectRelative(root: string, path: string): string {
  if (!isAbsolute(path)) return path.split(sep).join('/')
  return relative(root, path).split(sep).join('/')
}

// ---------------------------------------------------------------------------
// 持久化会话日志（events.jsonl）
// ---------------------------------------------------------------------------

export interface ParsedSessionEvents {
  turns: PersistedTurnLite[]
  interactions: InteractionLite[]
}

function toStepLite(raw: unknown): StepLite | null {
  if (!raw || typeof raw !== 'object') return null
  const step = raw as {
    name?: unknown
    input?: unknown
    status?: unknown
    output?: unknown
    durationMs?: unknown
    execution?: unknown
  }
  if (typeof step.name !== 'string') return null
  const durationMs =
    typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)
      ? step.durationMs
      : undefined
  const execution = toStepExecution(step.execution)
  return {
    name: step.name,
    input: step.input,
    status: typeof step.status === 'string' ? step.status : undefined,
    output: typeof step.output === 'string' ? step.output : undefined,
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(execution ? { execution } : {}),
  }
}

/** 只接受可信字段与类型；缺失 / 无效字段用 null / false，不猜。 */
function toStepExecution(raw: unknown): StepLite['execution'] {
  if (!raw || typeof raw !== 'object') return undefined
  const record = raw as Record<string, unknown>
  const exitCode =
    typeof record.exitCode === 'number' && Number.isSafeInteger(record.exitCode)
      ? record.exitCode
      : null
  return {
    exitCode,
    terminationSignal: typeof record.terminationSignal === 'string' ? record.terminationSignal : null,
    timedOut: record.timedOut === true,
    cancelled: record.cancelled === true,
  }
}

/** 解析一个会话的 `events.jsonl`（纯函数，便于单测）。 */
export function parseSessionEvents(content: string, sessionId: string): ParsedSessionEvents {
  const starts = new Map<string, { input: string; at: number }>()
  const ended = new Set<string>()
  const turns: PersistedTurnLite[] = []
  const interactions: InteractionLite[] = []

  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object') continue
      event = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const type = event.type
    if (type === 'turn/start' && typeof event.turnId === 'string') {
      starts.set(event.turnId, {
        input: typeof event.input === 'string' ? event.input : '',
        at: typeof event.at === 'number' ? event.at : 0,
      })
      continue
    }
    if (type === 'interaction/settled') {
      interactions.push({
        turnId: typeof event.turnId === 'string' ? event.turnId : '',
        kind: typeof event.kind === 'string' ? event.kind : '',
        verdict: typeof event.verdict === 'string' ? event.verdict : '',
        source: typeof event.source === 'string' ? event.source : '',
        ...(typeof event.tool === 'string' ? { tool: event.tool } : {}),
      })
      continue
    }
    if (type === 'turn/end' && typeof event.turnId === 'string') {
      const turnId = event.turnId
      ended.add(turnId)
      const start = starts.get(turnId)
      const startedAt = typeof event.startedAt === 'number'
        ? event.startedAt
        : start?.at ?? null
      const finishedAt = typeof event.at === 'number' ? event.at : null
      const durationMs = typeof event.durationMs === 'number'
        ? event.durationMs
        : startedAt !== null && finishedAt !== null
          ? Math.max(0, finishedAt - startedAt)
          : null
      const rawSteps = Array.isArray(event.steps) ? event.steps : []
      const steps = rawSteps
        .map((item) => toStepLite(item))
        .filter((item): item is StepLite => item !== null)
      const rawChanges = Array.isArray(event.changes) ? event.changes : []
      const changedPaths = rawChanges
        .map((item) => {
          if (!item || typeof item !== 'object') return ''
          const path = (item as { path?: unknown }).path
          return typeof path === 'string' ? path : ''
        })
        .filter((path) => path.length > 0)
      const rawUsage = event.usage as
        | { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown }
        | undefined
      const usage =
        rawUsage && typeof rawUsage === 'object'
          ? {
              input: typeof rawUsage.input === 'number' ? rawUsage.input : 0,
              output: typeof rawUsage.output === 'number' ? rawUsage.output : 0,
              cacheRead: typeof rawUsage.cacheRead === 'number' ? rawUsage.cacheRead : 0,
              cacheWrite: typeof rawUsage.cacheWrite === 'number' ? rawUsage.cacheWrite : 0,
            }
          : null

      turns.push({
        id: turnId,
        sessionId,
        input: start?.input ?? '',
        text: typeof event.text === 'string' ? event.text : '',
        status: typeof event.status === 'string' ? event.status : 'unknown',
        steps,
        changedPaths,
        usage,
        startedAt,
        finishedAt,
        durationMs,
      })
    }
  }

  // 有 turn/start 没有 turn/end：进程死在轮次中途（修复后由读取层合成 interrupted）。
  for (const [turnId, start] of starts) {
    if (ended.has(turnId)) continue
    turns.push({
      id: turnId,
      sessionId,
      input: start.input,
      text: '',
      status: 'interrupted',
      steps: [],
      changedPaths: [],
      usage: null,
      startedAt: start.at,
      finishedAt: null,
      durationMs: null,
    })
  }

  turns.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  return { turns, interactions }
}

/**
 * 读取每个会话持久化的系统提示（Pi 会话 jsonl 中的 system 消息）。
 *
 * 这是「真正发给模型的系统提示」在磁盘上的权威记录：Nioma preamble（含 <memory> 块）
 * 通过 appendSystemPrompt 进入系统提示，Pi 在系统提示变化时把新的 system 消息追加到
 * 会话记录。真实模型模式下不依赖 HTTP 代理也能断言最终模型输入的上下文。
 */
export function readSessionSystemPrompts(home: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  const sessionsDir = join(home, 'sessions')
  if (!existsSync(sessionsDir)) return out
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const piDir = join(sessionsDir, entry.name, 'pi')
    if (!existsSync(piDir)) continue
    const files = readdirSync(piDir).filter((name) => name.endsWith('.jsonl')).sort()
    const texts: string[] = []
    for (const file of files) {
      for (const line of readFileSync(join(piDir, file), 'utf8').split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line) as {
            message?: { role?: unknown; content?: unknown; sections?: Record<string, unknown> }
          }
          const message = parsed.message
          if (!message || message.role !== 'system') continue
          const parts: string[] = []
          if (typeof message.content === 'string' && message.content.trim()) parts.push(message.content)
          if (message.sections && typeof message.sections === 'object') {
            for (const value of Object.values(message.sections)) {
              if (typeof value === 'string' && value.trim()) parts.push(value)
            }
          }
          if (parts.length > 0) texts.push(parts.join('\n'))
        } catch {
          // 损坏行忽略。
        }
      }
    }
    out[entry.name] = texts
  }
  return out
}

export function listSessionIds(home: string): string[] {
  const dir = join(home, 'sessions')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

export function readSessionEvents(
  home: string,
  sessionId: string,
): ParsedSessionEvents {
  const file = join(home, 'sessions', sessionId, 'events.jsonl')
  if (!existsSync(file)) return { turns: [], interactions: [] }
  return parseSessionEvents(readFileSync(file, 'utf8'), sessionId)
}

export function readAllSessions(home: string): ParsedSessionEvents {
  const turns: PersistedTurnLite[] = []
  const interactions: InteractionLite[] = []
  for (const sessionId of listSessionIds(home)) {
    const parsed = readSessionEvents(home, sessionId)
    turns.push(...parsed.turns)
    interactions.push(...parsed.interactions)
  }
  turns.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  return { turns, interactions }
}

// ---------------------------------------------------------------------------
// 渠道 / 审计 / 队列 / 记忆文件（隔离 home 内的合成数据）
// ---------------------------------------------------------------------------

export interface ChannelLike {
  id?: string
  provider?: string
  baseUrl?: string
  models?: string[]
  [key: string]: unknown
}

export function readChannels(home: string): ChannelLike[] {
  const file = join(home, 'channels.json')
  if (!existsSync(file)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return Array.isArray(parsed) ? (parsed as ChannelLike[]) : []
  } catch {
    return []
  }
}

/** 把隔离 home 的第一个渠道改成指向本地 mock 的 openai-compatible 渠道。 */
export function applyMockChannel(
  home: string,
  mockUrl: string,
  model?: string | null,
): { model: string; provider: string } {
  const file = join(home, 'channels.json')
  if (!existsSync(file)) throw new Error('隔离 home 缺少 channels.json，无法指向 mock 模型')
  const channels = readChannels(home)
  const first = channels[0]
  if (!first) throw new Error('channels.json 为空，缺少占位渠道')
  const models = Array.isArray(first.models) && first.models.length > 0
    ? [...first.models]
    : ['placeholder-model']
  if (model) models[0] = model
  first.provider = 'openai-compatible'
  first.baseUrl = mockUrl.replace(/\/+$/, '') + '/v1'
  first.models = models
  writeFileSync(file, JSON.stringify(channels))
  return { model: models[0] ?? 'placeholder-model', provider: 'openai-compatible' }
}

/** 把隔离 home 的第一个渠道的 baseUrl 改写到本地录制代理（保留 provider / models）。 */
export function applyProxyChannel(home: string, proxyBaseUrl: string): void {
  const file = join(home, 'channels.json')
  if (!existsSync(file)) throw new Error('隔离 home 缺少 channels.json，无法指向录制代理')
  const channels = readChannels(home)
  const first = channels[0]
  if (!first) throw new Error('channels.json 为空，缺少真实渠道')
  first.baseUrl = proxyBaseUrl.replace(/\/+$/, '')
  writeFileSync(file, JSON.stringify(channels))
}

export interface AuditRecord {
  decision: string
  ruleId?: string
  command?: string
  tool?: string
}

export function readAudit(home: string): AuditRecord[] {
  const dir = join(home, 'audit')
  if (!existsSync(dir)) return []
  const records: AuditRecord[] = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    const content = readFileSync(join(dir, name), 'utf8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as AuditRecord
        if (parsed && typeof parsed.decision === 'string') records.push(parsed)
      } catch {
        // 损坏行忽略。
      }
    }
  }
  return records
}

export function readTurnQueueFile(home: string): Record<string, unknown> | null {
  const file = join(home, 'turn-queues.json')
  if (!existsSync(file)) return null
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

export interface MemoryItemLite {
  text: string
  source?: string
  projectId?: string
  sessionId?: string
  version?: number
  legacyInferred?: boolean
}

export function readMemory(home: string): MemoryItemLite[] {
  const file = join(home, 'memory.json')
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { items?: unknown }
    if (!Array.isArray(parsed.items)) return []
    return parsed.items
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({
        text: typeof item.text === 'string' ? item.text : '',
        ...(typeof item.source === 'string' ? { source: item.source } : {}),
        ...(typeof item.projectId === 'string' ? { projectId: item.projectId } : {}),
        ...(typeof item.sessionId === 'string' ? { sessionId: item.sessionId } : {}),
        ...(typeof item.version === 'number' ? { version: item.version } : {}),
        ...(item.legacyInferred === true ? { legacyInferred: true } : {}),
      }))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// 夹具准备（动态引入 e2e-harness，避免纯函数测试拖入 Electron/Playwright）
// ---------------------------------------------------------------------------

export async function prepareEvalHarness(
  prefix: string,
  fixture: EvalFixtureSpec,
  options: { noCredentials: boolean },
): Promise<Harness> {
  const { prepareHarness } = await import('../e2e-harness')
  const harness = prepareHarness({
    prefix,
    noCredentials: options.noCredentials,
    ...(fixture.projectId ? { projectId: fixture.projectId } : {}),
    ...(fixture.projectFiles ? { projectFiles: fixture.projectFiles } : {}),
    ...(fixture.projectDirs ? { projectDirs: fixture.projectDirs } : {}),
    ...(fixture.extraProjects ? { extraProjects: fixture.extraProjects } : {}),
    ...(fixture.uiPrefs ? { uiPrefs: fixture.uiPrefs } : {}),
    ...(fixture.enabledSkills ? { enabledSkills: fixture.enabledSkills } : {}),
  })
  if (fixture.memoryItems && fixture.memoryItems.length > 0) {
    writeFileSync(
      join(harness.home, 'memory.json'),
      JSON.stringify({ version: 2, items: fixture.memoryItems }),
    )
  }
  return harness
}

// ---------------------------------------------------------------------------
// 独立验收命令（在 Agent / Electron 之外执行）
// ---------------------------------------------------------------------------

export interface CommandResult {
  ok: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  durationMs: number
}

export interface RunCommandOptions {
  cwd: string
  timeoutMs?: number
  env?: Record<string, string | undefined>
  /** 追加到默认环境的变量（值 undefined 表示删除）。 */
  extraEnv?: Record<string, string | undefined>
}

function isBunExecutable(): boolean {
  return process.execPath.split(/[\\/]/).pop()?.toLowerCase().includes('bun') === true
}

export function runCommand(
  file: string,
  args: string[],
  options: RunCommandOptions,
): Promise<CommandResult> {
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? 120_000
  const env: Record<string, string | undefined> = { ...process.env }
  for (const [key, value] of Object.entries(options.env ?? {})) env[key] = value
  for (const [key, value] of Object.entries(options.extraEnv ?? {})) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return new Promise((resolvePromise) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: env as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // 已退出。
      }
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const finish = (exitCode: number | null, spawnError?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (spawnError) stderr += `\n${spawnError.message}`
      resolvePromise({
        ok: !timedOut && !spawnError && exitCode === 0,
        exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
      })
    }
    child.on('error', (error) => finish(null, error))
    child.on('close', (code) => finish(code))
  })
}

/** 在独立工作目录里执行一条 shell 命令（不经过 Agent / Electron）。 */
export function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs = 120_000,
): Promise<CommandResult> {
  if (process.platform === 'win32') {
    return runCommand('cmd', ['/d', '/s', '/c', command], { cwd, timeoutMs })
  }
  return runCommand('/bin/sh', ['-c', command], { cwd, timeoutMs })
}

export function bunExecutable(): string {
  return isBunExecutable() ? process.execPath : 'bun'
}

/** 用 bun test 运行指定测试文件（路径相对 cwd 或绝对路径）。 */
export function runBunTest(
  testPaths: string[],
  cwd: string,
  extraEnv?: Record<string, string | undefined>,
  timeoutMs = 120_000,
): Promise<CommandResult> {
  return runCommand(bunExecutable(), ['test', ...testPaths], {
    cwd,
    timeoutMs,
    extraEnv,
  })
}

/** 评测器独立目录：放隐藏测试等 Agent 不可达（不在其授权范围）的文件。 */
export function makeEvaluatorDir(prefix: string): string {
  const dir = join(
    // 系统临时目录下再建一级，不使用 harness home（home 下有 Agent 的生成目录授权）。
    process.env.TMPDIR ?? '/tmp',
    `nioma-eval-${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  )
  mkdirSync(dir, { recursive: true })
  return dir
}

export function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}
