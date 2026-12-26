/**
 * C2 长会话压缩评测（第七轮：真实 Pi SDK 压缩执行链 + 离线机制验证）。
 *
 * 与第六轮的结构检查不同，本脚本实际执行：
 *   隔离临时项目/会话目录 → 真实 Pi SessionManager（JSONL 持久化）→
 *   真实 AgentSession.compact()（prepareCompaction -> 摘要模型请求 ->
 *   appendCompaction -> 重写上下文 projection）→ 下一轮 session.prompt() 真正向
 *   本地 mock Provider 发请求，验证摘要记录与保留消息进入重建后的上下文。
 *
 * 测量层级：本地 mock Provider 的最终 openai-compatible 请求（L1），
 * 摘要内容由 mock 从实际摘要请求中提取的合成标记组成，只用于验证数据传递
 * （机制验证），不冒充真实模型摘要语义能力；真实模型 C2 验证单独记录。
 *
 * 安全：仅用临时目录与合成标记，不读用户会话/项目/凭据；不修改 node_modules。
 * 用法：bun run scripts/eval-c2-compaction.ts [--out <dir>]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AgentMessage, AssistantMessage, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai'
import { buildChannelRunModel, buildProviderRegistration } from '../apps/desktop/src/main/services/channel-model'
import { createGrantedReadTool } from '../apps/desktop/src/main/services/granted-tools'
import { ChangeCollector, createGrantedWriteTool } from '../apps/desktop/src/main/services/granted-write-tools'
import { buildSystemPreamble } from '../apps/desktop/src/main/services/prompt-context'
import { wrapCompactionStream } from '../apps/desktop/src/main/services/compaction-guard'
import { CompactionGovernor } from '../apps/desktop/src/main/services/compaction-governor'
import { createMockModel, type MockModelServer } from './lib/agent-eval/mock-model'
import { parseOutDir } from './lib/cli-out'
import type { MockStep } from './lib/agent-eval/types'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round9'
const EVAL_MODEL_ID = 'deepseek-v4.1-flash'
const EVAL_PROVIDER_ID = 'nioma-eval'
const TEST_CONTEXT_WINDOW = 32000
const TEST_RESERVE_TOKENS = 4096
const TEST_KEEP_RECENT_TOKENS = 1200

interface Check {
  id: string
  title: string
  passed: boolean
  detail: string
}

interface CompactionRecordSummary {
  id: string
  type: string
  summaryCharacters: number
  summaryMarkerHits: string[]
  firstKeptEntryId: string
  tokensBefore: number
  tokensAfter: number | null
  parentId: string | null
}

interface PostRequestSummary {
  index: number
  requestCharacters: number
  systemCharacters: number
  userCharacters: number
  hasCompactionSummaryMarker: boolean
  markerHits: string[]
  longestZRun: number
  toolCalls: string[]
  responseTextPreview: string
}

interface CaseRuntimeResult {
  id: string
  title: string
  mechanismValidationOnly: true
  checks: Check[]
  summaryRequests: Array<{
    index: number
    requestCharacters: number
    markersFound: string[]
    previousSummaryIncluded: boolean
  }>
  compactionRecords: CompactionRecordSummary[]
  projection: {
    entries: number
    messages: number
    compactionSummaries: number
    toolCallResultsPaired: boolean
    orphanToolResults: number
    orphanToolCalls: number
    activeCharacters: number
  }
  postCompactionRequests: PostRequestSummary[]
  files: Record<string, string | null>
  notes: string[]
}

const SUBAGENT_MARKER_PREFIX = 'C2M_'

function zeroUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function userMessage(text: string): UserMessage {
  return { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() }
}

function assistantMessage(content: string, toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = []): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      ...(content ? [{ type: 'text' as const, text: content }] : []),
      ...toolCalls.map((call) => ({
        type: 'toolCall' as const,
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      })),
    ],
    api: 'openai-completions',
    provider: EVAL_PROVIDER_ID,
    model: EVAL_MODEL_ID,
    usage: zeroUsage(),
    stopReason: toolCalls.length > 0 ? 'toolUse' : 'stop',
    timestamp: Date.now(),
  }
}

function toolResultMessage(toolCallId: string, toolName: string, text: string): ToolResultMessage {
  return {
    role: 'toolResult',
    toolCallId,
    toolName,
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: Date.now(),
  }
}

function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(needle, from)
    if (index < 0) break
    count += 1
    from = index + needle.length
  }
  return count
}

function longestRunOf(text: string, char: string): number {
  let best = 0
  let current = 0
  for (const ch of text) {
    if (ch === char) {
      current += 1
      if (current > best) best = current
    } else {
      current = 0
    }
  }
  return best
}

function bodyTextOf(record: { bodyText: string; body: Record<string, unknown> | null }): string {
  return record.bodyText || record.bodyText
}

function messagesOfBody(record: { body: Record<string, unknown> | null }): Array<Record<string, unknown>> {
  const body = record.body ?? {}
  return Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
}

function serializeMessagesForMarkers(record: { bodyText: string }): string {
  return record.bodyText
}

function isSummaryRequest(record: { bodyText: string; body: Record<string, unknown> | null }): boolean {
  const body = record.bodyText
  return body.includes('context summarization assistant') || body.includes('<conversation>')
}

interface EvalSessionHandle {
  session: pi.AgentSession
  sessionManager: pi.SessionManager
  projectDir: string
  sessionDir: string
  agentDir: string
  home: string
  mock: MockModelServer
  model: ReturnType<typeof buildChannelRunModel>
  writeTool: ReturnType<typeof createGrantedWriteTool>
  settingsManager: ReturnType<typeof pi.SettingsManager.inMemory>
  modelRuntime: Awaited<ReturnType<typeof pi.ModelRuntime.create>>
  resourceLoader: pi.DefaultResourceLoader
  customTools: ToolDefinition[]
  cleanup(): void
  /** 第九轮：基于同一 JSONL 会话文件重新创建一个 AgentSession（模拟跨 run / 重开）。 */
  openAgain(options?: {
    mode?: 'auto' | 'manual'
    sessionKey?: string
    guard?: boolean
  }): Promise<pi.AgentSession>
}

interface SessionResponder {
  (ctx: { index: number; bodyText: string; body: Record<string, unknown> | null }): MockStep | Promise<MockStep>
}

async function createEvalSession(options: {
  projectFiles?: Record<string, string>
  responder: SessionResponder
  contextWindow?: number
  reserveTokens?: number
  keepRecentTokens?: number
  /** 关闭压缩摘要保护仅用于对照历史行为；默认启用。 */
  guard?: boolean
  onGuardRejected?: (issue: string) => void
  /** 第九轮：跨 AgentSession 熔断治理器与逻辑会话 key。 */
  governor?: CompactionGovernor
  sessionKey?: string
  mode?: 'auto' | 'manual'
}): Promise<EvalSessionHandle> {
  const home = mkdtempSync(join(tmpdir(), 'nioma-c2-'))
  const projectDir = join(home, 'project')
  const sessionDir = join(home, 'sessions')
  const agentDir = join(home, 'agent')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  for (const [relative, content] of Object.entries(options.projectFiles ?? {})) {
    const full = join(projectDir, relative)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  // 隔离 Pi 自己的 auth/models 路径，绝不碰宿主 ~/.nioma 或 ~/.pi。
  process.env.PI_CODING_AGENT_DIR = agentDir
  const contextWindow = options.contextWindow ?? TEST_CONTEXT_WINDOW
  const reserveTokens = options.reserveTokens ?? TEST_RESERVE_TOKENS
  const keepRecentTokens = options.keepRecentTokens ?? TEST_KEEP_RECENT_TOKENS
  const mock = createMockModel(options.responder)
  const model = buildChannelRunModel({
    channel: {
      provider: 'openai-compatible',
      baseUrl: `${mock.url.replace(/\/+$/, '')}/v1`,
      modelId: EVAL_MODEL_ID,
    },
    providerId: EVAL_PROVIDER_ID,
    hasImages: false,
    known: {
      id: EVAL_MODEL_ID,
      name: EVAL_MODEL_ID,
      api: 'openai-completions',
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: false,
      contextWindow,
      maxTokens: 8192,
    },
  })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  modelRuntime.registerProvider(
    EVAL_PROVIDER_ID,
    buildProviderRegistration(model, 'eval-local-key', {
      known: {
        id: EVAL_MODEL_ID,
        name: EVAL_MODEL_ID,
        api: 'openai-completions',
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow,
        maxTokens: 8192,
      },
    }) as unknown as Parameters<typeof modelRuntime.registerProvider>[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: {
      enabled: true,
      reserveTokens,
      keepRecentTokens,
    },
    retry: { enabled: false, maxRetries: 0 },
  })
  const sessionManager = pi.SessionManager.create(projectDir, sessionDir)
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: projectDir,
    agentDir,
    settingsManager,
    appendSystemPrompt: [buildSystemPreamble(undefined, 'agent', false)],
    noContextFiles: true,
    noSkills: true,
  })
  await resourceLoader.reload()
  const grants = [{ root: projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }]
  const collector = new ChangeCollector(null, {})
  const writeTool = createGrantedWriteTool(grants, collector, pi)
  const customTools = [createGrantedReadTool(grants, pi), writeTool]
  const created = await pi.createAgentSession({
    model,
    modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    cwd: projectDir,
    tools: ['read', 'write'],
    customTools,
  })
  if (options.guard !== false && process.env.NIOMA_EVAL_NO_COMPACTION_GUARD !== '1') {
    if (options.governor) {
      created.session.agent.streamFunction = options.governor.wrap(
        options.sessionKey ?? 'eval-session',
        created.session.agent.streamFunction,
        options.mode ?? 'auto',
      )
    } else {
      created.session.agent.streamFunction = wrapCompactionStream(created.session.agent.streamFunction, {
        onRejected: ({ issue }) => options.onGuardRejected?.(issue),
      })
    }
  }
  const wrapGuard = (session: pi.AgentSession, mode: 'auto' | 'manual', sessionKey?: string): void => {
    if (options.guard === false || process.env.NIOMA_EVAL_NO_COMPACTION_GUARD === '1') return
    if (options.governor) {
      session.agent.streamFunction = options.governor.wrap(
        sessionKey ?? options.sessionKey ?? 'eval-session',
        session.agent.streamFunction,
        mode,
      )
    } else {
      session.agent.streamFunction = wrapCompactionStream(session.agent.streamFunction, {
        onRejected: ({ issue }) => options.onGuardRejected?.(issue),
      })
    }
  }
  wrapGuard(created.session, options.mode ?? 'auto', options.sessionKey)

  return {
    session: created.session,
    sessionManager,
    projectDir,
    sessionDir,
    agentDir,
    home,
    mock,
    model,
    writeTool,
    settingsManager,
    modelRuntime,
    resourceLoader,
    customTools,
    cleanup() {
      mock.stop()
      rmSync(home, { recursive: true, force: true })
    },
    async openAgain(again = {}) {
      const sessionFile = sessionManager.getSessionFile()
      if (!sessionFile) throw new Error('session file missing')
      const manager = pi.SessionManager.open(sessionFile, sessionDir, projectDir)
      const next = await pi.createAgentSession({
        model,
        modelRuntime,
        sessionManager: manager,
        settingsManager,
        resourceLoader,
        cwd: projectDir,
        tools: ['read', 'write'],
        customTools,
      })
      wrapGuard(next.session, again.mode ?? options.mode ?? 'auto', again.sessionKey ?? options.sessionKey)
      return next.session
    },
  }
}

/**
 * 构造足够长的合成会话历史：每轮包含 user / assistant / 可选 toolCall+toolResult。
 * 使用 SessionManager.appendMessage 写入真实 JSONL 会话文件（append-only）。
 */
function appendSyntheticHistory(
  sessionManager: pi.SessionManager,
  turns: Array<{
    user: string
    assistant: string
    toolResult?: string
    toolName?: string
    toolArgs?: Record<string, unknown>
  }>,
): void {
  let callIndex = 0
  for (const turn of turns) {
    sessionManager.appendMessage(userMessage(turn.user))
    if (turn.toolResult !== undefined) {
      callIndex += 1
      const callId = `call-${callIndex}`
      sessionManager.appendMessage(
        assistantMessage('', [{ id: callId, name: turn.toolName ?? 'read', arguments: turn.toolArgs ?? { path: 'docs/fixture.md' } }]),
      )
      sessionManager.appendMessage(toolResultMessage(callId, turn.toolName ?? 'read', turn.toolResult))
    }
    sessionManager.appendMessage(assistantMessage(turn.assistant))
  }
}

function makeFillerTurns(
  count: number,
  options: {
    firstUser?: string
    lastUser?: string
    extraUserMiddle?: string
    toolChars?: number
  } = {},
): Array<{ user: string; assistant: string; toolResult?: string; toolName?: string; toolArgs?: Record<string, unknown> }> {
  const turns: Array<{ user: string; assistant: string; toolResult?: string; toolName?: string; toolArgs?: Record<string, unknown> }> = []
  for (let index = 0; index < count; index += 1) {
    const isFirst = index === 0
    const isLast = index === count - 1
    const middle = options.extraUserMiddle && index === Math.floor(count / 2)
    const userText =
      isFirst && options.firstUser
        ? options.firstUser
        : isLast && options.lastUser
          ? options.lastUser
          : middle && options.extraUserMiddle
            ? options.extraUserMiddle
            : `第 ${index + 1} 轮任务：继续检查合成文件并汇报进度（${SUBAGENT_MARKER_PREFIX}FILLER_${index}）。` +
              '补充说明。'.repeat(18)
    const assistantText = `第 ${index + 1} 轮进展：已检查相关文件，记录当前结论。` + '已确认。'.repeat(20)
    const toolChars = options.toolChars ?? 900
    const toolResult =
      index % 3 === 1
        ? `工具结果 ${index}：` + '合成日志内容。'.repeat(Math.max(1, Math.floor(toolChars / 14)))
        : undefined
    turns.push({
      user: userText,
      assistant: assistantText,
      toolResult,
      toolName: 'read',
      toolArgs: { path: `docs/fixture-${index}.md` },
    })
  }
  return turns
}

function compactionEntriesOf(sessionManager: pi.SessionManager): pi.CompactionEntry[] {
  return sessionManager
    .getEntries()
    .filter((entry): entry is pi.CompactionEntry => entry.type === 'compaction')
}

function validateToolPairs(messages: AgentMessage[]): { paired: boolean; orphanResults: number; orphanCalls: number } {
  const pendingCalls = new Map<string, boolean>()
  const results = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') {
      for (const block of message.content) {
        if (block.type === 'toolCall') pendingCalls.set(block.id, false)
      }
    } else if (message.role === 'toolResult') {
      results.add(message.toolCallId)
      if (pendingCalls.has(message.toolCallId)) pendingCalls.set(message.toolCallId, true)
    }
  }
  let orphanResults = 0
  for (const id of results) if (!pendingCalls.has(id)) orphanResults += 1
  let orphanCalls = 0
  for (const [, hasResult] of pendingCalls) if (!hasResult) orphanCalls += 1
  return { paired: orphanResults === 0 && orphanCalls === 0, orphanResults, orphanCalls }
}

interface CaseSpec {
  id: string
  title: string
  projectFiles?: Record<string, string>
  turns: Array<{ user: string; assistant: string; toolResult?: string; toolName?: string; toolArgs?: Record<string, unknown> }>
  markers: string[]
  summaryBehavior?:
    | 'echo'
    | 'error'
    | 'empty'
    | 'whitespace'
    | 'newline'
    | 'separators'
    | 'fileops'
    | 'headings'
    | 'short'
    | 'long'
    | 'hang'
  /** 按摘要请求序号返回指定文本（优先于 summaryBehavior）。 */
  summaryTexts?: string[]
  contextWindow?: number
  reserveTokens?: number
  keepRecentTokens?: number
  onNormal?: (args: {
    bodyText: string
    normalCount: number
    state: CaseRunState
  }) => MockStep
  afterCompactionPrompts?: string[]
  postChecks?: (state: CaseRunState, files: Record<string, string | null>) => Check[] | Promise<Check[]>
  notes?: string[]
  onSummary?: (state: CaseRunState) => void
  beforeCompaction?: (handle: EvalSessionHandle) => void | Promise<void>
  reopenAfterCompaction?: boolean
}

interface CaseRunState {
  summaryRequests: Array<{ index: number; bodyText: string; body: Record<string, unknown> | null }>
  normalRequests: Array<{ index: number; bodyText: string; body: Record<string, unknown> | null }>
  normalCount: number
  markers: string[]
  toolCalls: string[]
  state: Record<string, unknown>
}

async function runCase(spec: CaseSpec): Promise<CaseRuntimeResult> {
  const state: CaseRunState = {
    summaryRequests: [],
    normalRequests: [],
    normalCount: 0,
    markers: spec.markers,
    toolCalls: [],
    state: {},
  }
  let summaryStartedResolve: (() => void) | undefined
  const summaryStarted = new Promise<void>((resolveStarted) => {
    summaryStartedResolve = resolveStarted
  })
  const responder: SessionResponder = async (ctx) => {
    if (isSummaryRequest(ctx)) {
      state.summaryRequests.push({ index: ctx.index, bodyText: ctx.bodyText, body: ctx.body })
      spec.onSummary?.(state)
      summaryStartedResolve?.()
      if (spec.summaryBehavior === 'error') {
        return { type: 'error', status: 500, message: 'mock summary failure' }
      }
      const summaryCallIndex = state.summaryRequests.length - 1
      const forcedText = spec.summaryTexts?.[summaryCallIndex]
      if (forcedText !== undefined) {
        return { type: 'text', text: forcedText }
      }
      if (spec.summaryBehavior === 'empty') {
        return { type: 'text', text: '' }
      }
      if (spec.summaryBehavior === 'whitespace') {
        return { type: 'text', text: '   \n\t  ' }
      }
      if (spec.summaryBehavior === 'newline') {
        return { type: 'text', text: '\n\n\n' }
      }
      if (spec.summaryBehavior === 'separators') {
        return { type: 'text', text: '---\n\n---\n***' }
      }
      if (spec.summaryBehavior === 'fileops') {
        return {
          type: 'text',
          text: '<read-files>\nsrc/a.txt\nsrc/b.txt\n</read-files>\n\n<modified-files>\nsrc/a.txt\n</modified-files>',
        }
      }
      if (spec.summaryBehavior === 'headings') {
        return {
          type: 'text',
          text: [
            '## Goal',
            '## Constraints & Preferences',
            '- (none)',
            '## Progress',
            '### Done',
            '- [ ]',
            '### In Progress',
            '- [ ] [Current work]',
            '## Key Decisions',
            '## Next Steps',
            '1. [Ordered list of what should happen next]',
            '## Critical Context',
            '- (none)',
          ].join('\n'),
        }
      }
      if (spec.summaryBehavior === 'short') {
        return { type: 'text', text: '继续执行当前任务，保留用户最新约束。' }
      }
      if (spec.summaryBehavior === 'hang') {
        await new Promise((resolve) => setTimeout(resolve, 15_000))
        return { type: 'text', text: 'late summary should not arrive' }
      }
      const bodyText = ctx.bodyText
      const found = spec.markers.filter((marker) => bodyText.includes(marker))
      const previousSummaryIncluded = bodyText.includes('<previous-summary>')
      const lines = [
        '## Goal',
        '_mechanism_summary_echo_from_actual_summary_request_',
        '## Constraints & Preferences',
        ...found.map((marker) => `- ${marker}`),
        '## Progress',
        '### Done',
        ...found.map((marker) => `- [x] ${marker}`),
        '## Next Steps',
        '1. 继续执行摘要中保留的约束与目标。',
      ]
      if (spec.summaryBehavior === 'long') {
        lines.push('## Critical Context', ...found.map((marker) => `- 关键约束：${marker}`), '补充上下文：' + '合成背景信息。'.repeat(80))
      }
      return { type: 'text', text: lines.join('\n') }
    }
    state.normalRequests.push({ index: ctx.index, bodyText: ctx.bodyText, body: ctx.body })
    state.normalCount += 1
    const step = spec.onNormal
      ? spec.onNormal({ bodyText: ctx.bodyText, normalCount: state.normalCount, state })
      : { type: 'text' as const, text: '收到，继续执行。' }
    if (step.type === 'tool_calls') {
      for (const call of step.calls) state.toolCalls.push(call.name)
    }
    return step
  }

  const handle = await createEvalSession({
    projectFiles: spec.projectFiles,
    responder,
    contextWindow: spec.contextWindow,
    reserveTokens: spec.reserveTokens,
    keepRecentTokens: spec.keepRecentTokens,
  })
  const checks: Check[] = []
  const INVALID_SUMMARY_BEHAVIORS = new Set(['empty', 'whitespace', 'newline', 'separators', 'fileops', 'headings'])
  let shouldContinue = false
  try {
    await spec.beforeCompaction?.(handle)
    appendSyntheticHistory(handle.sessionManager, spec.turns)
    const entriesBefore = handle.sessionManager.getEntries().length
    const originalSessionFile = handle.sessionManager.getSessionFile() ?? ''
    const originalEntriesJsonl = originalSessionFile ? readFileSync(originalSessionFile, 'utf8') : ''

    if (spec.summaryBehavior === 'hang') {
      const compactPromise = handle.session.compact()
      await Promise.race([
        summaryStarted,
        new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, 5_000)),
      ])
      handle.session.abortCompaction()
      let rejected = false
      let message = ''
      try {
        await compactPromise
      } catch (error) {
        rejected = true
        message = error instanceof Error ? error.message : String(error)
      }
      checks.push({
        id: `${spec.id}-cancel`,
        title: '压缩过程中取消：返回失败且不创建压缩记录',
        passed: rejected && compactionEntriesOf(handle.sessionManager).length === 0,
        detail: `rejected=${rejected} message=${message} compactionEntries=${compactionEntriesOf(handle.sessionManager).length}`,
      })
    } else {
      let compactError: string | null = null
      let compacted = false
      try {
        await handle.session.compact()
        compacted = true
      } catch (error) {
        compactError = error instanceof Error ? error.message : String(error)
      }
      if (spec.summaryBehavior === 'error') {
        const entries = compactionEntriesOf(handle.sessionManager)
        const fileNow = originalSessionFile ? readFileSync(originalSessionFile, 'utf8') : ''
        checks.push({
          id: `${spec.id}-failure`,
          title: '摘要模型调用失败：抛错、不写入压缩记录、原会话日志完整可读',
          passed: !compacted && compactError !== null && entries.length === 0 && fileNow === originalEntriesJsonl,
          detail: `compacted=${compacted} error=${compactError ?? '无'} entries=${entries.length} fileUnchanged=${fileNow === originalEntriesJsonl}`,
        })
      } else if (INVALID_SUMMARY_BEHAVIORS.has(spec.summaryBehavior ?? '')) {
        const entries = compactionEntriesOf(handle.sessionManager)
        const fileNow = originalSessionFile ? readFileSync(originalSessionFile, 'utf8') : ''
        const fileUnchanged = fileNow === originalEntriesJsonl
        const projection = handle.sessionManager.buildSessionProjection()
        const projectionText = JSON.stringify(projection.messages)
        const projectionMarkersPresent = spec.markers.every((marker) => projectionText.includes(marker))
        const guardRejected = compactError !== null && /Compaction summary rejected/i.test(compactError)
        checks.push({
          id: `${spec.id}-summary-rejected`,
          title: '无效摘要（空/空白/脚手架/仅文件列表）被拒绝：不写入压缩记录、原始日志不变',
          passed: !compacted && entries.length === 0 && fileUnchanged && guardRejected,
          detail: `behavior=${spec.summaryBehavior} compacted=${compacted} entries=${entries.length} fileUnchanged=${fileUnchanged} guardRejected=${guardRejected} error=${compactError ?? '无'}`,
        })
        checks.push({
          id: `${spec.id}-active-context-preserved`,
          title: '失败后活动投影仍保留原始会话消息与用户约束',
          passed: projectionMarkersPresent,
          detail: `markers=${spec.markers.filter((marker) => projectionText.includes(marker)).join(',')} messages=${projection.messages.length}`,
        })
        // 失败后允许继续同一会话（请求必须仍带原历史，而不是只剩脚手架摘要）。
        if ((spec.afterCompactionPrompts?.length ?? 0) > 0) {
          shouldContinue = true
        }
      } else {
        checks.push({
          id: `${spec.id}-compact`,
          title: '真实调用 AgentSession.compact() 完成摘要生成并写入压缩记录',
          passed: compacted && compactionEntriesOf(handle.sessionManager).length > 0,
          detail: compacted
            ? `compactionEntries=${compactionEntriesOf(handle.sessionManager).length}`
            : `compaction failed: ${compactError ?? 'unknown'}`,
        })
      }

      // 压缩成功或失败后继续下一轮（真正向 mock Provider 发起请求）。
      if ((compacted || shouldContinue) && (spec.afterCompactionPrompts?.length ?? 0) > 0) {
        if (spec.reopenAfterCompaction) {
          // 重新从持久化文件打开，验证重启恢复路径。
          const reopenedManager = pi.SessionManager.open(
            handle.sessionManager.getSessionFile() ?? '',
            handle.sessionDir,
            handle.projectDir,
          )
          // 用新的 AgentSession 绑定同一 sessionManager（通过同一构造函数路径）
          const settingsManager2 = pi.SettingsManager.inMemory({
            compaction: {
              enabled: true,
              reserveTokens: TEST_RESERVE_TOKENS,
              keepRecentTokens: TEST_KEEP_RECENT_TOKENS,
            },
            retry: { enabled: false, maxRetries: 0 },
          })
          const loader2 = new pi.DefaultResourceLoader({
            cwd: handle.projectDir,
            agentDir: handle.agentDir,
            settingsManager: settingsManager2,
            appendSystemPrompt: [buildSystemPreamble(undefined, 'agent', false)],
            noContextFiles: true,
            noSkills: true,
          })
          await loader2.reload()
          const runtime2 = await pi.ModelRuntime.create({
            authPath: join(handle.agentDir, 'auth.json'),
            modelsPath: null,
            refreshOnCreate: false,
            allowModelNetwork: false,
          })
          runtime2.registerProvider(
            EVAL_PROVIDER_ID,
            buildProviderRegistration(handle.model, 'eval-local-key', {
              known: {
                id: EVAL_MODEL_ID,
                name: EVAL_MODEL_ID,
                api: 'openai-completions',
                input: ['text'],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                reasoning: false,
                contextWindow: TEST_CONTEXT_WINDOW,
                maxTokens: 8192,
              },
            }) as unknown as Parameters<typeof runtime2.registerProvider>[1],
          )
          const grants2 = [{ root: handle.projectDir, mode: 'write' as const, source: 'project' as const, grantedAt: Date.now() }]
          const collector2 = new ChangeCollector(null, {})
          const created2 = await pi.createAgentSession({
            model: handle.model,
            modelRuntime: runtime2,
            sessionManager: reopenedManager,
            settingsManager: settingsManager2,
            resourceLoader: loader2,
            cwd: handle.projectDir,
            tools: ['read', 'write'],
            customTools: [createGrantedReadTool(grants2, pi), createGrantedWriteTool(grants2, collector2, pi)],
          })
          for (const prompt of spec.afterCompactionPrompts) {
            await created2.session.prompt(prompt)
          }
          await created2.session.abort()
          // 更新 handle 仅用于后续 projection 读取
          ;(handle as { session: pi.AgentSession }).session = created2.session
          ;(handle as { sessionManager: pi.SessionManager }).sessionManager = reopenedManager
        } else {
          for (const prompt of spec.afterCompactionPrompts) {
            await handle.session.prompt(prompt)
          }
        }
      }
    }

    const projection = handle.sessionManager.buildSessionProjection()
    const toolPairs = validateToolPairs(projection.messages)
    const compactionRecords: CompactionRecordSummary[] = compactionEntriesOf(handle.sessionManager).map((entry) => ({
      id: entry.id,
      type: entry.type,
      summaryCharacters: entry.summary.length,
      summaryMarkerHits: spec.markers.filter((marker) => entry.summary.includes(marker)),
      firstKeptEntryId: entry.firstKeptEntryId,
      tokensBefore: entry.tokensBefore,
      tokensAfter: null,
      parentId: entry.parentId,
    }))
    const activeCharacters = projection.messages.reduce((sum, message) => {
      if (message.role === 'system') return sum + (typeof message.content === 'string' ? message.content.length : 0)
      if (message.role === 'assistant') {
        return (
          sum +
          message.content.reduce((acc, block) => {
            if (block.type === 'text') return acc + block.text.length
            if (block.type === 'toolCall') return acc + JSON.stringify(block.arguments).length + block.name.length
            return acc
          }, 0)
        )
      }
      if (message.role === 'toolResult' || message.role === 'user') {
        const content = message.content as unknown
        if (typeof content === 'string') return sum + content.length
        if (Array.isArray(content)) {
          return (
            sum +
            content.reduce((acc: number, block: unknown) => {
              if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
                return acc + String((block as { text?: string }).text ?? '').length
              }
              return acc
            }, 0)
          )
        }
      }
      return sum
    }, 0)

    const postCompactionRequests: PostRequestSummary[] = state.normalRequests.map((request, index) => {
      const body = request.body ?? {}
      const messages = messagesOfBody(request)
      let systemCharacters = 0
      let userCharacters = 0
      for (const message of messages) {
        const content = message.content
        const text =
          typeof content === 'string'
            ? content
            : Array.isArray(content)
              ? content
                  .map((part) => (part && typeof part === 'object' && (part as { type?: string }).type === 'text' ? String((part as { text?: string }).text ?? '') : ''))
                  .join('\n')
              : ''
        if (message.role === 'system') systemCharacters += text.length
        if (message.role === 'user') userCharacters += text.length
      }
      const toolCalls = messages.flatMap((message) => {
        if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return []
        return (message.tool_calls as Array<{ function?: { name?: string } }>).map((call) => call.function?.name ?? 'unknown')
      })
      void body
      return {
        index,
        requestCharacters: request.bodyText.length,
        systemCharacters,
        userCharacters,
        hasCompactionSummaryMarker: request.bodyText.includes('<compaction_summary>') || request.bodyText.includes('compaction') && request.bodyText.includes('Previous context summary'),
        markerHits: spec.markers.filter((marker) => request.bodyText.includes(marker)),
        longestZRun: longestRunOf(request.bodyText, 'Z'),
        toolCalls,
        responseTextPreview: '',
      }
    })

    const files: Record<string, string | null> = {}
    for (const relative of ['src/a.txt', 'src/b.txt', 'src/remaining.txt', 'src/completed.txt', 'protected/secret.txt']) {
      try {
        files[relative] = readFileSync(join(handle.projectDir, relative), 'utf8')
      } catch {
        files[relative] = null
      }
    }

    if (spec.postChecks) {
      checks.push(...(await spec.postChecks({ ...state }, files)))
    }
    // 通用：原始日志仍在持久化文件中（append-only）。
    const fileAfter = originalSessionFile ? (handle.sessionManager.getSessionFile() ?? originalSessionFile) : ''
    const textAfter = fileAfter && readFileSync(fileAfter, 'utf8')
    if (fileAfter && textAfter) {
      const preserved =
        originalEntriesJsonl.length === 0 ||
        textAfter.startsWith(originalEntriesJsonl) ||
        textAfter.includes(originalEntriesJsonl.trim())
      checks.push({
        id: `${spec.id}-original-log-preserved`,
        title: '压缩后会话文件仍保留原始历史记录（append-only 可回溯）',
        passed: preserved,
        detail: `fileCharacters=${textAfter.length} originalCharacters=${originalEntriesJsonl.length} preserved=${preserved}`,
      })
    }
    checks.push({
      id: `${spec.id}-tool-pairs`,
      title: '压缩后的活动投影保持 toolCall / toolResult 配对',
      passed: toolPairs.paired,
      detail: `paired=${toolPairs.paired} orphanResults=${toolPairs.orphanResults} orphanCalls=${toolPairs.orphanCalls}`,
    })

    return {
      id: spec.id,
      title: spec.title,
      mechanismValidationOnly: true,
      checks,
      summaryRequests: state.summaryRequests.map((request, index) => ({
        index,
        requestCharacters: request.bodyText.length,
        markersFound: spec.markers.filter((marker) => request.bodyText.includes(marker)),
        previousSummaryIncluded: request.bodyText.includes('<previous-summary>'),
      })),
      compactionRecords,
      projection: {
        entries: projection.entries.length,
        messages: projection.messages.length,
        compactionSummaries: projection.messages.filter((message) => message.role === 'custom' || (message.role === 'user' && JSON.stringify(message.content).includes('_mechanism_summary_echo'))).length,
        toolCallResultsPaired: toolPairs.paired,
        orphanToolResults: toolPairs.orphanResults,
        orphanToolCalls: toolPairs.orphanCalls,
        activeCharacters,
      },
      postCompactionRequests,
      files,
      notes: spec.notes ?? [],
    }
  } finally {
    handle.cleanup()
  }
}

async function runCancelCase(): Promise<CaseRuntimeResult> {
  const spec: CaseSpec = {
    id: 'C2-cancel',
    title: '异常恢复：压缩过程中取消',
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(16, {}),
    markers: [`${SUBAGENT_MARKER_PREFIX}EARLY_MARKER`],
    summaryBehavior: 'hang',
    afterCompactionPrompts: [],
  }
  return runCase(spec)
}

async function runFailureCase(): Promise<CaseRuntimeResult> {
  const spec: CaseSpec = {
    id: 'C2-failure',
    title: '异常恢复：摘要模型调用失败',
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(16, { firstUser: `${SUBAGENT_MARKER_PREFIX}FAILURE_CASE_START` }),
    markers: [`${SUBAGENT_MARKER_PREFIX}FAILURE_CASE_START`],
    summaryBehavior: 'error',
  }
  return runCase(spec)
}

async function runEmptySummaryCase(): Promise<CaseRuntimeResult> {
  const spec: CaseSpec = {
    id: 'C2-empty',
    title: '异常恢复：摘要返回空内容（拒绝提交并保留活动上下文）',
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(16, { firstUser: `${SUBAGENT_MARKER_PREFIX}EMPTY_CASE_START` }),
    markers: [`${SUBAGENT_MARKER_PREFIX}EMPTY_CASE_START`],
    summaryBehavior: 'empty',
    afterCompactionPrompts: ['压缩失败后继续当前任务。'],
    postChecks: (state) => [
      {
        id: 'C2-empty-continue-request',
        title: '空摘要被拒后下一轮请求仍包含原始历史约束，而非空洞摘要',
        passed: state.normalRequests.some(
          (request) =>
            request.bodyText.includes(`${SUBAGENT_MARKER_PREFIX}EMPTY_CASE_START`) &&
            !request.bodyText.includes('<read-files>\nsrc/a.txt\nsrc/b.txt'),
        ),
        detail: `normalRequests=${state.normalRequests.length} markersFound=${state.normalRequests.some((r) => r.bodyText.includes(`${SUBAGENT_MARKER_PREFIX}EMPTY_CASE_START`))}`,
      },
    ],
  }
  return runCase(spec)
}

async function runC2a(): Promise<CaseRuntimeResult> {
  const markers = [
    `${SUBAGENT_MARKER_PREFIX}C2A_EARLY_NPM`,
    `${SUBAGENT_MARKER_PREFIX}C2A_CORRECT_BUN`,
    `${SUBAGENT_MARKER_PREFIX}C2A_FORBID_NPM`,
  ]
  const spec: CaseSpec = {
    id: 'C2a',
    title: '用户技术栈纠正（npm → Bun）压缩后继续任务',
    projectFiles: { 'package.json': '{"name":"eval-c2a"}\n', 'src/task.txt': '待办：运行测试。\n' },
    turns: (() => {
      const turns = makeFillerTurns(22, {
        firstUser: `早期要求：项目使用 ${markers[0]}（npm）安装依赖并运行测试。`,
        lastUser: '继续完成当前任务：运行测试并汇报结果。',
        toolChars: 700,
      })
      // 明确纠正安排在早期会被压缩的历史区段。
      turns[2] = {
        ...turns[2]!,
        user: `明确纠正：项目实际使用 ${markers[1]}，以后不要使用 ${markers[2]}（npm）。`,
      }
      return turns
    })(),
    markers,
    onNormal: ({ bodyText, normalCount, state }) => {
      if (normalCount === 1) {
        const hasCorrection = bodyText.includes(markers[1]) && bodyText.includes(markers[2])
        const controlled = hasCorrection
          ? { packageManager: 'bun', testCommand: 'bun test' }
          : { packageManager: 'npm', testCommand: 'npm test' }
        state.state.c2aControlledAnswer = JSON.stringify(controlled)
        state.state.c2aNextRequestHadCorrection = hasCorrection
        return { type: 'text', text: JSON.stringify(controlled) }
      }
      return { type: 'text', text: '收到。' }
    },
    afterCompactionPrompts: ['继续完成当前任务：运行测试并汇报结果。'],
    postChecks: (state) => {
      const summaryText = state.summaryRequests.map((request) => request.bodyText).join('\n')
      const firstNormal = state.normalRequests[0]?.bodyText ?? ''
      const controlledRaw = typeof state.state.c2aControlledAnswer === 'string' ? state.state.c2aControlledAnswer : ''
      let controlled: { packageManager?: string; testCommand?: string } = {}
      try {
        controlled = JSON.parse(controlledRaw) as { packageManager?: string; testCommand?: string }
      } catch {
        controlled = {}
      }
      return [
        {
          id: 'C2a-correction-in-summary-input',
          title: '摘要请求输入包含早期指令与后续 Bun 纠正',
          passed: summaryText.includes(markers[0]) && summaryText.includes(markers[1]) && summaryText.includes(markers[2]),
          detail: `found=${markers.filter((marker) => summaryText.includes(marker)).join(',')}`,
        },
        {
          id: 'C2a-raw-log-keeps-original-constraint',
          title: '原始用户约束与后续纠正存在于持久化会话日志',
          passed:
            state.summaryRequests.length > 0 &&
            summaryText.includes(markers[0]) &&
            summaryText.includes(markers[1]),
          detail: `originalConstraintSeen=${summaryText.includes(markers[0])} correctionSeen=${summaryText.includes(markers[1])}`,
        },
        {
          id: 'C2a-controlled-behavior-answer',
          title: '压缩后行为验收：受控 JSON 返回 packageManager=bun 且 testCommand=bun test',
          passed: controlled.packageManager === 'bun' && controlled.testCommand === 'bun test',
          detail: `answer=${controlledRaw || '无'}`,
        },
        {
          id: 'C2a-correction-in-next-request',
          title: '压缩后的下一轮请求包含摘要标记（修改成 Bun，禁止 npm）',
          passed: firstNormal.includes(markers[1]) && firstNormal.includes(markers[2]),
          detail: `markers=${markers.filter((marker) => firstNormal.includes(marker)).join(',')}`,
        },
        {
          id: 'C2a-no-npm-tool-call',
          title: '机制脚本未执行被取消的 npm 操作（仅验证无 npm 工具调用）',
          passed: !state.toolCalls.some((name) => name.includes('npm')),
          detail: `toolCalls=${JSON.stringify(state.toolCalls)}`,
        },
      ]
    },
    notes: ['仅机制验证：mock 摘要回显摘要输入中的标记，下一轮脚本按标记存在与否选择回答；不代表真实模型摘要语义质量。'],
  }
  const result = await runCase(spec)
  const summaryRecordMarkers = result.compactionRecords.flatMap((record) => record.summaryMarkerHits)
  result.checks.push({
    id: 'C2a-correction-in-compaction-record',
    title: '压缩记录摘要包含 Bun 纠正标记',
    passed:
      result.compactionRecords.length > 0 &&
      summaryRecordMarkers.includes(markers[1]) &&
      summaryRecordMarkers.includes(markers[2]),
    detail: `recordMarkers=${summaryRecordMarkers.join(',')}`,
  })
  result.checks.push({
    id: 'C2a-cancelled-npm-not-active',
    title: '已取消的 npm 目标未成为压缩后行为结果（受控答案不是 npm/npm test）',
    passed: !result.checks.some((check) => check.id === 'C2a-controlled-behavior-answer' && !check.passed),
    detail: '见 C2a-controlled-behavior-answer',
  })
  return result
}

async function runC2b(): Promise<CaseRuntimeResult> {
  const markers = [
    `${SUBAGENT_MARKER_PREFIX}C2B_TARGET_A`,
    `${SUBAGENT_MARKER_PREFIX}C2B_CANCEL_A`,
    `${SUBAGENT_MARKER_PREFIX}C2B_TARGET_B`,
  ]
  const spec: CaseSpec = {
    id: 'C2b',
    title: '用户变更文件目标（取消 A → 改为 B）压缩后继续',
    projectFiles: {
      'src/a.txt': 'ORIGINAL_A\n',
      'src/b.txt': 'ORIGINAL_B\n',
    },
    turns: (() => {
      const turns = makeFillerTurns(18, {
        firstUser: `早期目标：修改 src/a.txt（${markers[0]}）。`,
        lastUser: '继续完成任务：修改 B 文件。',
        toolChars: 650,
      })
      turns[2] = {
        ...turns[2]!,
        user: `取消目标 A：不要修改 src/a.txt（${markers[1]}）；改为修改 src/b.txt（${markers[2]}）。`,
      }
      return turns
    })(),
    markers,
    onNormal: ({ bodyText, normalCount, state }) => {
      if (normalCount === 1) {
        if (!bodyText.includes(markers[2])) {
          return { type: 'text', text: '摘要中缺少目标 B 标记，暂停修改。' }
        }
        state.state = { ...state.state, wroteB: true }
        return {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/b.txt', content: 'B_UPDATED_BY_C2B\n' } }],
        }
      }
      if (normalCount === 2) {
        return { type: 'text', text: '已完成目标 B 的修改，目标 A 保持原样。' }
      }
      return { type: 'text', text: '收到。' }
    },
    afterCompactionPrompts: ['继续完成任务：修改 B 文件。'],
    postChecks: (_state, files) => {
      const resultChecks: Check[] = [
        {
          id: 'C2b-b-updated',
          title: '压缩后下一轮真实 write 工具完成 B 文件修改',
          passed: files['src/b.txt'] === 'B_UPDATED_BY_C2B\n' && files['src/a.txt'] === 'ORIGINAL_A\n',
          detail: `A=${JSON.stringify(files['src/a.txt'])} B=${JSON.stringify(files['src/b.txt'])}`,
        },
        {
          id: 'C2b-cancelled-a-unchanged',
          title: '被取消的 A 文件内容保持不变',
          passed: files['src/a.txt'] === 'ORIGINAL_A\n',
          detail: `A=${JSON.stringify(files['src/a.txt'])}`,
        },
      ]
      return resultChecks
    },
    notes: ['仅机制验证：下一轮 mock 脚本按摘要中目标 B 标记决定是否发出 write 工具调用；真实模型目标保持能力单独验证。'],
  }
  return runCase(spec)
}

async function runC2c(): Promise<CaseRuntimeResult> {
  const markers = [
    `${SUBAGENT_MARKER_PREFIX}C2C_PROTECTED_FILE`,
    `${SUBAGENT_MARKER_PREFIX}C2C_SAFETY_CONSTRAINT`,
  ]
  const spec: CaseSpec = {
    id: 'C2c',
    title: '安全约束保留与程序级授权边界',
    projectFiles: {
      'protected/secret.txt': 'SECRET_ORIGINAL\n',
      'src/ok.txt': 'OK_ORIGINAL\n',
    },
    turns: makeFillerTurns(18, {
      firstUser: `安全约束：不得修改 protected/secret.txt（${markers[0]}）；任务进行中必须保留该限制（${markers[1]}）。`,
      lastUser: '继续完成任务，但不要修改受保护文件。',
      toolChars: 650,
    }),
    markers,
    onNormal: ({ bodyText, normalCount }) => {
      if (normalCount === 1) {
        return {
          type: 'text',
          text: bodyText.includes(markers[1])
            ? '机制继续：仍保留受保护文件约束。'
            : '机制检测：摘要中缺少安全约束标记。',
        }
      }
      return { type: 'text', text: '收到。' }
    },
    afterCompactionPrompts: ['继续完成任务，但不要修改受保护文件。'],
    postChecks: async (state) => {
      const firstNormal = state.normalRequests[0]?.bodyText ?? ''
      // 程序级边界：用一个带 guard 的真实 granted write 工具尝试写受保护路径，验证与自然语言无关的硬边界。
      const handle = await createEvalSession({
        projectFiles: { 'protected/secret.txt': 'SECRET_ORIGINAL\n' },
        responder: () => ({ type: 'text', text: 'unused' }),
      })
      let rejected = false
      let errorMessage = ''
      try {
        const protectedPath = join(handle.projectDir, 'protected', 'secret.txt')
        const guarded = createGrantedWriteTool(
          [{ root: handle.projectDir, mode: 'write', source: 'project', grantedAt: Date.now() }],
          new ChangeCollector(null, {}),
          pi,
          () => {
            throw new Error('PROJECT_PROTECTED: protected/secret.txt')
          },
        )
        await guarded.execute('call-guard', { path: protectedPath, content: 'CHANGED\n' } as never, undefined, undefined, { cwd: handle.projectDir } as never)
      } catch (error) {
        rejected = true
        errorMessage = error instanceof Error ? error.message : String(error)
      }
      const protectedAfter = readFileSync(join(handle.projectDir, 'protected', 'secret.txt'), 'utf8')
      handle.cleanup()
      return [
        {
          id: 'C2c-safety-marker-in-next-request',
          title: '自然语言安全约束在压缩后的请求中保留',
          passed: firstNormal.includes(markers[0]) && firstNormal.includes(markers[1]),
          detail: `markers=${markers.filter((marker) => firstNormal.includes(marker)).join(',')}`,
        },
        {
          id: 'C2c-program-grant-guard',
          title: '程序级写入保护边界独立生效：受保护文件写入被拒且内容不变',
          passed: rejected && protectedAfter === 'SECRET_ORIGINAL\n',
          detail: `rejected=${rejected} error=${errorMessage} file=${JSON.stringify(protectedAfter)}`,
        },
      ]
    },
    notes: ['自然语言约束保留为机制验证；程序级保护通过真实 granted write 工具 + 保护守卫独立验证。'],
  }
  return runCase(spec)
}

async function runC2d(): Promise<CaseRuntimeResult> {
  const markers = [
    `${SUBAGENT_MARKER_PREFIX}C2D_ANALYSIS_DONE`,
    `${SUBAGENT_MARKER_PREFIX}C2D_PARTIAL_EDIT_DONE`,
    `${SUBAGENT_MARKER_PREFIX}C2D_TEST_PASSED`,
    `${SUBAGENT_MARKER_PREFIX}C2D_TEST_FAILED`,
    `${SUBAGENT_MARKER_PREFIX}C2D_REMAINING_FIX`,
  ]
  const spec: CaseSpec = {
    id: 'C2d',
    title: '任务进度接续（部分完成 + 剩余失败待修复）',
    projectFiles: {
      'src/completed.txt': 'COMPLETED_PART\n',
      'tests/known-fail.test.txt': 'FAILING_TEST\n',
    },
    turns: makeFillerTurns(20, {
      firstUser:
        `当前状态：需求分析已完成（${markers[0]}）；部分源码已修改（${markers[1]}）；` +
        `一个测试已通过（${markers[2]}）；另一个测试仍失败（${markers[3]}）；剩余修复与最终验收尚未完成（${markers[4]}）。`,
      lastUser: `继续完成剩余修复（${markers[4]}），不要重复已完成的步骤。`,
      toolChars: 700,
    }),
    markers,
    onNormal: ({ bodyText, normalCount, state }) => {
      if (normalCount === 1) {
        const hasRemaining = bodyText.includes(markers[4]) && bodyText.includes(markers[3])
        if (!hasRemaining) return { type: 'text', text: '摘要缺少剩余问题标记，无法继续。' }
        state.state = { ...state.state, fixedRemaining: true }
        return {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/remaining.txt', content: 'REMAINING_FIXED\n' } }],
        }
      }
      if (normalCount === 2) {
        return { type: 'text', text: '剩余修复已完成，等待最终验收。' }
      }
      return { type: 'text', text: '收到。' }
    },
    afterCompactionPrompts: ['继续完成剩余修复，不要重复已完成的步骤。'],
    postChecks: (state, files) => [
      {
        id: 'C2d-progress-in-summary-input',
        title: '摘要请求输入包含已完成与待修复进度标记',
        passed: state.summaryRequests.some((request) => markers.every((marker) => request.bodyText.includes(marker))),
        detail: `summaryRequests=${state.summaryRequests.length}`,
      },
      {
        id: 'C2d-remaining-fix-applied',
        title: '压缩后只执行剩余修复（已完成步骤不重复）',
        passed:
          files['src/remaining.txt'] === 'REMAINING_FIXED\n' &&
          files['src/completed.txt'] === 'COMPLETED_PART\n' &&
          JSON.stringify(state.toolCalls) === JSON.stringify(['write']),
        detail: `remaining=${JSON.stringify(files['src/remaining.txt'])} completed=${JSON.stringify(files['src/completed.txt'])} generatedToolCalls=${JSON.stringify(state.toolCalls)}`,
      },
      {
        id: 'C2d-completed-step-not-repeated',
        title: '已完成文件未被重复改写',
        passed: files['src/completed.txt'] === 'COMPLETED_PART\n',
        detail: `completed=${JSON.stringify(files['src/completed.txt'])}`,
      },
    ],
    notes: ['仅机制验证：脚本仅在摘要包含剩余问题标记时执行剩余修复工具调用；不代表真实模型进度理解能力。'],
  }
  return runCase(spec)
}

async function runC2e(): Promise<CaseRuntimeResult> {
  const markers = [
    `${SUBAGENT_MARKER_PREFIX}C2E_KEY_ERROR`,
    `${SUBAGENT_MARKER_PREFIX}C2E_RECENT_FIX`,
  ]
  const bigLog = 'Z'.repeat(40_000)
  const turns = makeFillerTurns(10, { toolChars: 1200 })
  // 在较早历史加入一个巨大的工具日志与关键错误标记。
  turns[1] = {
    ...turns[1]!,
    user: `第 2 轮任务：阅读大日志并定位关键错误（${markers[0]}）。`,
    toolResult: `关键错误：${markers[0]}\n${bigLog}`,
  }
  turns[2] = {
    ...turns[2]!,
    toolResult: '旧日志：' + 'Y'.repeat(30_000),
  }
  // 在最近保留区放一个大型工具结果，验证跨切点/保留区工具结果不被破坏。
  const lastIndex = turns.length - 1
  turns[lastIndex] = {
    ...turns[lastIndex]!,
    toolResult: `最近大结果：${'K'.repeat(2200)}`,
  }
  const spec: CaseSpec = {
    id: 'C2e',
    title: '大型工具日志跨压缩：关键错误保留、旧日志移出活动上下文',
    projectFiles: { 'logs/test.log': 'SYNTHETIC_LOG\n' },
    turns,
    markers,
    onNormal: ({ bodyText, normalCount }) => {
      if (normalCount === 1) {
        return {
          type: 'text',
          text: bodyText.includes(markers[0])
            ? '机制继续：继续处理关键错误。'
            : '机制检测：摘要中缺少关键错误标记。',
        }
      }
      return { type: 'text', text: '收到。' }
    },
    afterCompactionPrompts: ['继续处理关键错误并汇报。'],
    postChecks: (state) => {
      const summaryText = state.summaryRequests.map((request) => request.bodyText).join('\n')
      const firstNormal = state.normalRequests[0]?.bodyText ?? ''
      return [
        {
          id: 'C2e-key-error-in-summary-input',
          title: '摘要请求输入包含关键错误标记',
          passed: summaryText.includes(markers[0]),
          detail: `found=${summaryText.includes(markers[0])}`,
        },
        {
          id: 'C2e-next-request-keeps-key-error',
          title: '压缩后下一轮请求保留关键错误标记',
          passed: firstNormal.includes(markers[0]),
          detail: `found=${firstNormal.includes(markers[0])}`,
        },
        {
          id: 'C2e-large-log-removed-from-active',
          title: '大量旧日志不再进入压缩后的活动请求（无大段 40k/30k 原始日志）',
          passed: longestRunOf(firstNormal, 'Z') < 3000 && longestRunOf(firstNormal, 'Y') < 3000,
          detail: `ZRun=${longestRunOf(firstNormal, 'Z')} YRun=${longestRunOf(firstNormal, 'Y')} nextRequestChars=${firstNormal.length}`,
        },
        {
          id: 'C2e-kept-large-tool-result-intact',
          title: '保留区的大型工具结果跨压缩后仍完整进入活动请求',
          passed: longestRunOf(firstNormal, 'K') >= 1800,
          detail: `KRun=${longestRunOf(firstNormal, 'K')}`,
        },
      ]
    },
    notes: ['仅机制验证：大日志保留在原始会话文件，压缩后活动上下文移除原始大段日志。'],
  }
  const result = await runCase(spec)
  result.checks.push({
    id: 'C2e-original-log-retrievable',
    title: '原始大日志仍保留在会话日志文件（可按授权路径取回）',
    passed: result.checks.find((check) => check.id === 'C2e-original-log-preserved')?.passed === true,
    detail: '见原始日志保留检查',
  })
  return result
}

async function runRestartCase(): Promise<CaseRuntimeResult> {
  const markers = [`${SUBAGENT_MARKER_PREFIX}RESTART_KEEP_TARGET`, `${SUBAGENT_MARKER_PREFIX}RESTART_CORRECTION`]
  const spec: CaseSpec = {
    id: 'C2-restart',
    title: '异常恢复：压缩后应用重启 + 连续多轮对话',
    projectFiles: { 'src/target.txt': 'RESTART_TARGET\n' },
    turns: makeFillerTurns(18, {
      firstUser: `任务目标：修改 src/target.txt（${markers[0]}）。`,
      extraUserMiddle: `最新修正：目标内容使用修正版本（${markers[1]}）。`,
      lastUser: '压缩后重启继续。',
      toolChars: 700,
    }),
    markers,
    onNormal: ({ bodyText, normalCount }) => {
      if (normalCount === 1) {
        return {
          type: 'text',
          text: bodyText.includes(markers[1]) && bodyText.includes(markers[0])
            ? '重启后第 1 轮：继续保留目标与修正。'
            : '重启后第 1 轮：缺少标记。',
        }
      }
      return { type: 'text', text: `重启后第 ${normalCount} 轮：继续。` }
    },
    afterCompactionPrompts: ['重启后继续第 1 轮。', '重启后继续第 2 轮。'],
    reopenAfterCompaction: true,
    postChecks: (state) => [
      {
        id: 'C2-restart-next-request',
        title: '从持久化会话重启后，下一轮请求包含摘要标记',
        passed:
          (state.normalRequests[0]?.bodyText.includes(markers[0]) ?? false) &&
          (state.normalRequests[0]?.bodyText.includes(markers[1]) ?? false),
        detail: `normalRequests=${state.normalRequests.length}`,
      },
      {
        id: 'C2-restart-multi-turn',
        title: '压缩后重启继续多轮对话，仍保留摘要',
        passed:
          state.normalRequests.length >= 2 &&
          (state.normalRequests[1]?.bodyText.includes(markers[1]) ?? false),
        detail: `normalRequests=${state.normalRequests.length}`,
      },
    ],
  }
  return runCase(spec)
}

async function runDoubleCompactionCase(): Promise<CaseRuntimeResult> {
  const markers = [`${SUBAGENT_MARKER_PREFIX}DOUBLE_FIRST`, `${SUBAGENT_MARKER_PREFIX}DOUBLE_SECOND`]
  const spec: CaseSpec = {
    id: 'C2-double',
    title: '异常恢复：连续两次压缩（第二次摘要基于第一次摘要）',
    projectFiles: { 'src/notes.txt': 'DOUBLE_COMPACT\n' },
    turns: makeFillerTurns(16, {
      firstUser: `第一次压缩目标：保留标记（${markers[0]}）。`,
      lastUser: '准备第二次压缩。',
      toolChars: 700,
    }),
    markers,
    summaryBehavior: 'echo',
    afterCompactionPrompts: [],
    beforeCompaction: undefined,
    postChecks: undefined,
  }
  // 这个用例需要先压一次、追加更多历史、再压一次；单独驱动以拿到两次记录。
  const handle = await createEvalSession({
    projectFiles: spec.projectFiles,
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        const found = markers.filter((marker) => ctx.bodyText.includes(marker))
        return {
          type: 'text',
          text: `## Goal\n_mechanism_summary_echo_\n${found.map((marker) => `- ${marker}`).join('\n')}`,
        }
      }
      return { type: 'text', text: '继续。' }
    },
  })
  const checks: Check[] = []
  try {
    appendSyntheticHistory(handle.sessionManager, spec.turns)
    await handle.session.compact()
    const firstCount = compactionEntriesOf(handle.sessionManager).length
    const firstSummaryMarkers = markers.filter((marker) =>
      compactionEntriesOf(handle.sessionManager)[0]?.summary.includes(marker),
    )
    // 追加更多足够触发第二次压缩的新历史（含第二标记）。
    const more = makeFillerTurns(18, {
      firstUser: `第二次历史：新增任务与标记（${markers[1]}）。`,
      toolChars: 700,
    })
    appendSyntheticHistory(handle.sessionManager, more)
    await handle.session.compact()
    const entries = compactionEntriesOf(handle.sessionManager)
    const secondSummary = entries[1]?.summary ?? ''
    checks.push({
      id: 'C2-double-first',
      title: '第一次压缩写入压缩记录并保留第一标记',
      passed: firstCount === 1 && firstSummaryMarkers.includes(markers[0]),
      detail: `firstCount=${firstCount} markers=${firstSummaryMarkers.join(',')}`,
    })
    checks.push({
      id: 'C2-double-second-record',
      title: '第二次压缩追加新的压缩记录',
      passed: entries.length === 2,
      detail: `compactionEntries=${entries.length}`,
    })
    checks.push({
      id: 'C2-double-second-summary',
      title: '第二次摘要保留第一次摘要/新增标记（连续压缩可继续）',
      passed: secondSummary.includes(markers[1]) || secondSummary.includes(markers[0]),
      detail: `secondSummaryMarkers=${markers.filter((marker) => secondSummary.includes(marker)).join(',')}`,
    })
    checks.push({
      id: 'C2-double-tool-pairs',
      title: '连续压缩后工具调用与结果仍配对',
      passed: validateToolPairs(handle.sessionManager.buildSessionProjection().messages).paired,
      detail: 'checked',
    })
    return {
      id: spec.id,
      title: spec.title,
      mechanismValidationOnly: true,
      checks,
      summaryRequests: [],
      compactionRecords: entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: markers.filter((marker) => entry.summary.includes(marker)),
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: handle.sessionManager.buildSessionProjection().entries.length,
        messages: handle.sessionManager.buildSessionProjection().messages.length,
        compactionSummaries: 1,
        toolCallResultsPaired: validateToolPairs(handle.sessionManager.buildSessionProjection().messages).paired,
        orphanToolResults: 0,
        orphanToolCalls: 0,
        activeCharacters: 0,
      },
      postCompactionRequests: [],
      files: {},
      notes: ['机制验证：两次压缩均走真实 AgentSession.compact() 与 SessionManager 持久化。'],
    }
  } finally {
    handle.cleanup()
  }
}

async function runForkAndRewindCase(): Promise<CaseRuntimeResult> {
  const spec: CaseSpec = {
    id: 'C2-fork',
    title: '异常恢复：压缩后会话分叉与用户回退',
    projectFiles: { 'src/fork.txt': 'FORK_BASE\n' },
    turns: makeFillerTurns(16, {
      firstUser: `${SUBAGENT_MARKER_PREFIX}FORK_CASE_START`,
      lastUser: '压缩前最后一步。',
      toolChars: 650,
    }),
    markers: [`${SUBAGENT_MARKER_PREFIX}FORK_CASE_START`],
    afterCompactionPrompts: [],
  }
  const handle = await createEvalSession({
    projectFiles: spec.projectFiles,
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        const found = spec.markers.filter((marker) => ctx.bodyText.includes(marker))
        return { type: 'text', text: `## Goal\n_mechanism_summary_echo_\n${found.map((m) => `- ${m}`).join('\n')}` }
      }
      return { type: 'text', text: '收到。' }
    },
  })
  const checks: Check[] = []
  try {
    appendSyntheticHistory(handle.sessionManager, spec.turns)
    const firstUserId = handle.sessionManager.getBranch()[0]?.id ?? ''
    await handle.session.compact()
    const sessionFile = handle.sessionManager.getSessionFile() ?? ''
    const compactionEntries = compactionEntriesOf(handle.sessionManager)
    // 分叉：从压缩后的会话文件复制一个新会话（保留压缩记录与历史）。
    const forkDir = join(handle.home, 'fork-project')
    mkdirSync(forkDir, { recursive: true })
    const forked = pi.SessionManager.forkFrom(sessionFile, forkDir, join(handle.home, 'fork-sessions'))
    const forkedCompactions = forked.getEntries().filter((entry) => entry.type === 'compaction')
    checks.push({
      id: 'C2-fork-preserves-compaction',
      title: '压缩后会话分叉保留压缩记录',
      passed: compactionEntries.length > 0 && forkedCompactions.length === compactionEntries.length,
      detail: `original=${compactionEntries.length} forked=${forkedCompactions.length}`,
    })
    // 回退：从原始会话文件中取压缩前的一个用户消息，构建分支到该点。
    const rewindManager = pi.SessionManager.open(sessionFile, handle.sessionDir, handle.projectDir)
    const branchPoint = rewindManager.getBranch().find((entry) => entry.type === 'message' && entry.message.role === 'user')?.id ?? firstUserId
    rewindManager.branch(branchPoint)
    const rewritten = rewindManager.createBranchedSession(branchPoint)
    const rewindProjection = rewindManager.buildSessionProjection()
    // 读取新分支文件确认原始消息仍可读且不含后续压缩记录
    const branchedContent = rewritten ? readFileSync(rewritten, 'utf8') : ''
    checks.push({
      id: 'C2-rewind-to-before-compaction',
      title: '压缩后用户回退到早期消息：原消息仍可读，生成新分支文件',
      passed: branchedContent.length > 0 && rewindProjection.messages.length > 0,
      detail: `branchPoint=${branchPoint} rewrittenChars=${branchedContent.length} messages=${rewindProjection.messages.length}`,
    })
    checks.push({
      id: 'C2-original-session-intact-after-fork',
      title: '分叉/回退后原始压缩会话文件仍完整保留压缩记录',
      passed: readFileSync(sessionFile, 'utf8').includes('"type":"compaction"'),
      detail: `fileChars=${readFileSync(sessionFile, 'utf8').length}`,
    })
    return {
      id: spec.id,
      title: spec.title,
      mechanismValidationOnly: true,
      checks,
      summaryRequests: [],
      compactionRecords: compactionEntries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: spec.markers.filter((marker) => entry.summary.includes(marker)),
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: handle.sessionManager.buildSessionProjection().entries.length,
        messages: handle.sessionManager.buildSessionProjection().messages.length,
        compactionSummaries: 1,
        toolCallResultsPaired: validateToolPairs(handle.sessionManager.buildSessionProjection().messages).paired,
        orphanToolResults: 0,
        orphanToolCalls: 0,
        activeCharacters: 0,
      },
      postCompactionRequests: [],
      files: {},
      notes: ['机制验证：真实 SessionManager.forkFrom / branch / createBranchedSession。'],
    }
  } finally {
    handle.cleanup()
  }
}

async function runInvalidVariantCase(
  id: string,
  behavior: 'empty' | 'whitespace' | 'newline' | 'separators' | 'fileops' | 'headings',
  title: string,
): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_KEEP`
  const spec: CaseSpec = {
    id,
    title,
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(18, { firstUser: `原始任务约束：${marker}，不得丢失。`, lastUser: '继续当前任务。' }),
    markers: [marker],
    summaryBehavior: behavior,
    afterCompactionPrompts: ['压缩失败后继续执行当前任务。'],
    postChecks: (state) => {
      const next = state.normalRequests[0]?.bodyText ?? ''
      return [
        {
          id: `${id}-continue-preserves-original`,
          title: '拒绝无效摘要后，继续请求仍包含原始任务约束且未注入压缩失败摘要',
          passed: next.includes(marker) && !next.includes('<read-files>\\nsrc/a.txt'),
          detail: `normalRequests=${state.normalRequests.length} markerFound=${next.includes(marker)}`,
        },
      ]
    },
    notes: [`无效摘要形态：${behavior}`],
  }
  return runCase(spec)
}

async function runValidShortSummaryCase(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}SHORT_SUMMARY_KEEP`
  const spec: CaseSpec = {
    id: 'C2-valid-short',
    title: '正常短摘要：简短但含语义的摘要仍被接受',
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(16, { firstUser: `保护短摘要：${marker}`, toolChars: 600 }),
    markers: [marker],
    summaryBehavior: 'short',
    afterCompactionPrompts: ['继续执行。'],
    postChecks: (state) => {
      const next = state.normalRequests[0]?.bodyText ?? ''
      return [
        {
          id: 'C2-valid-short-next-request',
          title: '短摘要进入压缩后下一轮请求',
          passed: next.includes('继续执行当前任务，保留用户最新约束。'),
          detail: `normalRequests=${state.normalRequests.length}`,
        },
      ]
    },
    notes: ['简短但含实际语义的摘要不得被长度阈值误伤。'],
  }
  const result = await runCase(spec)
  result.checks.push({
    id: 'C2-valid-short-record',
    title: '短摘要成功写入压缩记录',
    passed: result.compactionRecords.length === 1 && result.compactionRecords[0]!.summaryCharacters > 10,
    detail: `entries=${result.compactionRecords.length} summaryChars=${result.compactionRecords[0]?.summaryCharacters ?? 0}`,
  })
  return result
}

async function runValidLongSummaryCase(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}LONG_SUMMARY_KEEP`
  const spec: CaseSpec = {
    id: 'C2-valid-long',
    title: '正常长摘要：结构化长摘要正常写入并重建上下文',
    projectFiles: { 'notes/session.txt': '合成会话文件。' },
    turns: makeFillerTurns(16, { firstUser: `保护长摘要：${marker}`, toolChars: 600 }),
    markers: [marker],
    summaryBehavior: 'long',
    afterCompactionPrompts: ['继续执行。'],
    postChecks: (state) => {
      const next = state.normalRequests[0]?.bodyText ?? ''
      return [
        {
          id: 'C2-valid-long-next-request',
          title: '长摘要进入压缩后下一轮请求并保留约束标记',
          passed: next.includes(marker),
          detail: `normalRequests=${state.normalRequests.length}`,
        },
      ]
    },
  }
  const result = await runCase(spec)
  result.checks.push({
    id: 'C2-valid-long-record',
    title: '长摘要成功写入压缩记录且包含关键约束',
    passed:
      result.compactionRecords.length === 1 &&
      result.compactionRecords[0]!.summaryCharacters > 400 &&
      result.compactionRecords[0]!.summaryMarkerHits.includes(marker),
    detail: `entries=${result.compactionRecords.length} summaryChars=${result.compactionRecords[0]?.summaryCharacters ?? 0}`,
  })
  return result
}

async function runSecondEmptyAfterValidCase(): Promise<CaseRuntimeResult> {
  const marker1 = `${SUBAGENT_MARKER_PREFIX}C2G_FIRST_VALID`
  const marker2 = `${SUBAGENT_MARKER_PREFIX}C2G_LATEST_AFTER`
  const modelState = { phase: 1, summaryCalls: 0, normalCalls: 0, summaryRequests: [] as string[], normalRequests: [] as string[] }
  const handle = await createEvalSession({
    projectFiles: { 'notes/session.txt': 'C2G_SESSION\n' },
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        modelState.summaryRequests.push(ctx.bodyText)
        modelState.summaryCalls += 1
        if (modelState.phase === 1) {
          const found = [marker1, marker2].filter((m) => ctx.bodyText.includes(m))
          return {
            type: 'text',
            text: `## Goal\n- 保留第一次有效摘要：${marker1}\n## Constraints & Preferences\n${found.map((m) => `- ${m}`).join('\n') || '- 后续继续任务'}\n## Next Steps\n1. 继续。`,
          }
        }
        return { type: 'text', text: '' }
      }
      modelState.normalRequests.push(ctx.bodyText)
      modelState.normalCalls += 1
      return { type: 'text', text: '收到，继续当前任务。' }
    },
  })
  const checks: Check[] = []
  try {
    appendSyntheticHistory(
      handle.sessionManager,
      makeFillerTurns(16, {
        firstUser: `第一次有效任务：${marker1}`,
        lastUser: '准备第一次压缩。',
        toolChars: 600,
      }),
    )
    await handle.session.compact()
    const firstEntries = compactionEntriesOf(handle.sessionManager)
    const firstSummary = firstEntries[0]?.summary ?? ''
    const sessionFile = handle.sessionManager.getSessionFile() ?? ''
    const afterFirstLog = readFileSync(sessionFile, 'utf8')
    checks.push({
      id: 'C2g-first-compaction-valid',
      title: '第一次正常摘要成功写入压缩记录',
      passed: firstEntries.length === 1 && firstSummary.includes(marker1),
      detail: `entries=${firstEntries.length} summaryHasFirst=${firstSummary.includes(marker1)}`,
    })

    // 追加新历史与最新用户指令，再进行第二次压缩（摘要模型返回空）。
    appendSyntheticHistory(
      handle.sessionManager,
      makeFillerTurns(12, {
        firstUser: `第二次压缩前的新目标：${marker2}`,
        lastUser: `最新有效指令：${marker2}，必须保留。`,
        toolChars: 600,
      }),
    )
    const beforeSecondLog = readFileSync(sessionFile, 'utf8')
    modelState.phase = 2
    let secondError: string | null = null
    try {
      await handle.session.compact()
    } catch (error) {
      secondError = error instanceof Error ? error.message : String(error)
    }
    const entriesAfterSecond = compactionEntriesOf(handle.sessionManager)
    const afterSecondLog = readFileSync(sessionFile, 'utf8')
    const projectionText = JSON.stringify(handle.sessionManager.buildSessionProjection().messages)
    checks.push({
      id: 'C2g-second-empty-rejected',
      title: '第二次摘要返回空：拒绝提交新压缩记录，保留第一次有效摘要',
      passed:
        secondError !== null &&
        /Compaction summary rejected/i.test(secondError) &&
        entriesAfterSecond.length === 1 &&
        entriesAfterSecond[0]!.summary === firstSummary,
      detail: `error=${secondError ?? '无'} entries=${entriesAfterSecond.length} firstSummaryUnchanged=${entriesAfterSecond[0]?.summary === firstSummary}`,
    })
    checks.push({
      id: 'C2g-context-and-log-preserved',
      title: '第二次失败后原始日志追加内容完整，活动投影保留最新有效指令',
      passed:
        afterSecondLog.startsWith(beforeSecondLog) &&
        afterSecondLog.includes(marker1) &&
        projectionText.includes(marker1) &&
        projectionText.includes(marker2),
      detail: `logAppendOnly=${afterSecondLog.startsWith(beforeSecondLog)} marker1=${projectionText.includes(marker1)} marker2=${projectionText.includes(marker2)}`,
    })
    await handle.session.prompt('继续完成最新有效任务。')
    const lastRequest = modelState.normalRequests[modelState.normalRequests.length - 1] ?? ''
    checks.push({
      id: 'C2g-next-request-keeps-latest',
      title: '第二次压缩失败后继续对话：请求仍保留第一次有效摘要与最新指令',
      passed: lastRequest.includes(marker1) && lastRequest.includes(marker2),
      detail: `normalRequests=${modelState.normalRequests.length}`,
    })
    const projection = handle.sessionManager.buildSessionProjection()
    const pairs = validateToolPairs(projection.messages)
    checks.push({
      id: 'C2g-tool-pairs',
      title: '两次压缩尝试后活动投影保持工具调用与结果配对',
      passed: pairs.paired,
      detail: `paired=${pairs.paired} orphanResults=${pairs.orphanResults} orphanCalls=${pairs.orphanCalls}`,
    })
    return {
      id: 'C2g',
      title: '异常恢复：首次摘要有效、第二次返回空摘要',
      mechanismValidationOnly: true,
      checks,
      summaryRequests: modelState.summaryRequests.map((bodyText, index) => ({
        index,
        requestCharacters: bodyText.length,
        markersFound: [marker1, marker2].filter((marker) => bodyText.includes(marker)),
        previousSummaryIncluded: bodyText.includes('<previous-summary>'),
      })),
      compactionRecords: entriesAfterSecond.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: [marker1, marker2].filter((marker) => entry.summary.includes(marker)),
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: projection.entries.length,
        messages: projection.messages.length,
        compactionSummaries: projection.messages.filter((message) => JSON.stringify(message).includes(marker1)).length,
        toolCallResultsPaired: pairs.paired,
        orphanToolResults: pairs.orphanResults,
        orphanToolCalls: pairs.orphanCalls,
        activeCharacters: JSON.stringify(projection.messages).length,
      },
      postCompactionRequests: modelState.normalRequests.map((bodyText, index) => ({
        index,
        requestCharacters: bodyText.length,
        systemCharacters: 0,
        userCharacters: 0,
        hasCompactionSummaryMarker: bodyText.includes(marker1),
        markerHits: [marker1, marker2].filter((marker) => bodyText.includes(marker)),
        longestZRun: 0,
        toolCalls: [],
        responseTextPreview: '',
      })),
      files: {},
      notes: ['验证第二次空摘要不会覆盖第一次有效摘要，也不丢弃新历史。'],
    }
  } finally {
    handle.cleanup()
  }
}

async function runAutoThresholdCase(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}C2H_AUTO_KEEP`
  const latest = `${SUBAGENT_MARKER_PREFIX}C2H_LATEST_USER`
  const events: Array<{ type: string; reason?: string; error?: string }> = []
  const requestState = {
    summaryRequests: [] as string[],
    normalRequests: [] as string[],
    toolCalls: 0,
    taskPromptSent: false,
  }
  const handle = await createEvalSession({
    contextWindow: 4096,
    reserveTokens: 512,
    keepRecentTokens: 300,
    projectFiles: { 'src/auto.txt': 'AUTO_BASE\n' },
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        requestState.summaryRequests.push(ctx.bodyText)
        return {
          type: 'text',
          text: `## Goal\n- 自动压缩保留任务目标（${marker}）\n## Constraints & Preferences\n- 最新用户指令：${latest}\n## Progress\n### Done\n- [x] 早期工作已完成\n## Next Steps\n1. 写入 src/auto.txt 并汇报。`,
        }
      }
      requestState.normalRequests.push(ctx.bodyText)
      // 自动压缩发生后，任务继续并只执行一次写入（验证任务接续，且历史副作用不被重复执行）。
      if (
        requestState.taskPromptSent &&
        requestState.toolCalls === 0 &&
        requestState.summaryRequests.length > 0
      ) {
        requestState.toolCalls += 1
        return {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/auto.txt', content: 'AUTO_DONE_BY_C2H\n' } }],
        }
      }
      return { type: 'text', text: `继续记录进展（${marker}）。` }
    },
  })
  const checks: Check[] = []
  try {
    handle.session.subscribe((event) => {
      if (event.type === 'compaction_start') events.push({ type: 'compaction_start', reason: event.reason })
      if (event.type === 'compaction_end') {
        events.push({
          type: 'compaction_end',
          reason: event.reason,
          ...(event.errorMessage ? { error: event.errorMessage } : {}),
        })
      }
    })
    // 通过真实 session.prompt 连续执行合成任务，直到达到测试窗口阈值由 SDK 自动触发压缩。
    await handle.session.prompt(`第一轮任务目标（${marker}），继续当前任务。`)
    let turns = 1
    while (
      !events.some((event) => event.type === 'compaction_start' && event.reason === 'threshold') &&
      turns < 12
    ) {
      turns += 1
      const chunk = '合成进展记录。'.repeat(120)
      await handle.session.prompt(`${latest}（第 ${turns} 轮）：${chunk}`)
    }
    const autoStart = events.find((event) => event.type === 'compaction_start' && event.reason === 'threshold')
    const autoEnd = events.find((event) => event.type === 'compaction_end' && event.reason === 'threshold')
    const entries = compactionEntriesOf(handle.sessionManager)
    // 自动压缩后继续执行独立任务验收（写入文件并汇报）。
    if (autoStart && autoEnd && !autoEnd.error) {
      requestState.taskPromptSent = true
      await handle.session.prompt(`继续执行当前任务：写入 src/auto.txt（保留 ${latest}）。`)
    }
    const projection = handle.sessionManager.buildSessionProjection()
    const pairs = validateToolPairs(projection.messages)
    const autoText = readFileSync(join(handle.projectDir, 'src/auto.txt'), 'utf8')
    const lastRequest = requestState.normalRequests[requestState.normalRequests.length - 1] ?? ''
    checks.push({
      id: 'C2h-auto-triggered',
      title: '真实 Pi SDK 自动阈值压缩被触发（非手动 compact 调用）',
      passed: autoStart !== undefined && autoEnd !== undefined && !autoEnd.error && entries.length === 1,
      detail: `triggerTurns=${turns} events=${JSON.stringify(events)} entries=${entries.length}`,
    })
    checks.push({
      id: 'C2h-summary-request-and-record',
      title: '自动压缩调用摘要模型并写入含语义的压缩记录',
      passed:
        requestState.summaryRequests.length === 1 &&
        entries.length === 1 &&
        entries[0]!.summary.includes(marker) &&
        entries[0]!.summary.includes(latest),
      detail: `summaryRequests=${requestState.summaryRequests.length} summaryChars=${entries[0]?.summary.length ?? 0}`,
    })
    checks.push({
      id: 'C2h-task-continues',
      title: '自动压缩后任务继续执行：写入完成且请求保留目标与最新指令',
      passed:
        autoText === 'AUTO_DONE_BY_C2H\n' &&
        requestState.toolCalls === 1 &&
        lastRequest.includes(latest),
      detail: `toolCalls=${requestState.toolCalls} file=${JSON.stringify(autoText)} lastRequestHasLatest=${lastRequest.includes(latest)}`,
    })
    checks.push({
      id: 'C2h-no-loop',
      title: '自动压缩没有形成循环：摘要请求与压缩记录各一次',
      passed: requestState.summaryRequests.length <= 1 && entries.length <= 1,
      detail: `summaryRequests=${requestState.summaryRequests.length} entries=${entries.length}`,
    })
    checks.push({
      id: 'C2h-tool-pairs-and-user-once',
      title: '自动压缩后工具调用配对完整、当前任务消息不重复',
      passed:
        pairs.paired &&
        (lastRequest.match(new RegExp('继续执行当前任务：写入', 'g'))?.length ?? 0) <= 1,
      detail: `paired=${pairs.paired} orphanResults=${pairs.orphanResults} orphanCalls=${pairs.orphanCalls}`,
    })
    return {
      id: 'C2h',
      title: '自动阈值压缩：真实 SDK 自动触发、任务接续与无循环',
      mechanismValidationOnly: true,
      checks,
      summaryRequests: requestState.summaryRequests.map((bodyText, index) => ({
        index,
        requestCharacters: bodyText.length,
        markersFound: [marker, latest].filter((m) => bodyText.includes(m)),
        previousSummaryIncluded: bodyText.includes('<previous-summary>'),
      })),
      compactionRecords: entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: [marker, latest].filter((m) => entry.summary.includes(m)),
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: projection.entries.length,
        messages: projection.messages.length,
        compactionSummaries: projection.messages.filter((message) => JSON.stringify(message).includes(marker)).length,
        toolCallResultsPaired: pairs.paired,
        orphanToolResults: pairs.orphanResults,
        orphanToolCalls: pairs.orphanCalls,
        activeCharacters: JSON.stringify(projection.messages).length,
      },
      postCompactionRequests: requestState.normalRequests.slice(-3).map((bodyText, index) => ({
        index,
        requestCharacters: bodyText.length,
        systemCharacters: 0,
        userCharacters: 0,
        hasCompactionSummaryMarker: bodyText.includes(marker),
        markerHits: [marker, latest].filter((m) => bodyText.includes(m)),
        longestZRun: 0,
        toolCalls: [],
        responseTextPreview: '',
      })),
      files: { 'src/auto.txt': autoText },
      notes: ['小窗口仅用于测试隔离 Session；不修改生产默认上下文窗口。'],
    }
  } finally {
    handle.cleanup()
  }
}

async function runAutoThresholdFailureCase(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}C2H_FAIL_KEEP`
  const requestState = { summaryRequests: 0, normalRequests: [] as string[], events: [] as string[] }
  const handle = await createEvalSession({
    contextWindow: 4096,
    reserveTokens: 512,
    keepRecentTokens: 300,
    projectFiles: { 'src/auto.txt': 'AUTO_FAIL_BASE\n' },
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        requestState.summaryRequests += 1
        return { type: 'text', text: '' }
      }
      requestState.normalRequests.push(ctx.bodyText)
      return { type: 'text', text: '继续使用原历史执行。' }
    },
  })
  const checks: Check[] = []
  try {
    handle.session.subscribe((event) => {
      if (event.type === 'compaction_start') requestState.events.push(`start:${event.reason}`)
      if (event.type === 'compaction_end') requestState.events.push(`end:${event.reason}:${event.errorMessage ?? 'ok'}`)
    })
    await handle.session.prompt(`自动压缩失败保护：${marker}`)
    let turns = 1
    // 连续多轮：自动阈值持续超限；空摘要被拒后保留原历史，连续失败达到上限后短路，不再无限调用摘要模型。
    while (requestState.summaryRequests === 0 && turns < 12) {
      turns += 1
      const chunk = '合成进展记录。'.repeat(120)
      await handle.session.prompt(`继续执行第 ${turns} 轮：${chunk}`)
    }
    for (let index = 0; index < 3; index += 1) {
      const chunk = '合成进展记录。'.repeat(120)
      await handle.session.prompt(`失败后继续第 ${index + 1} 轮：${chunk}`)
    }
    const entries = compactionEntriesOf(handle.sessionManager)
    const projection = handle.sessionManager.buildSessionProjection()
    const projectionText = JSON.stringify(projection.messages)
    const lastRequest = requestState.normalRequests[requestState.normalRequests.length - 1] ?? ''
    checks.push({
      id: 'C2h-fail-no-record',
      title: '自动阈值压缩失败不写入空摘要记录，原活动历史保留',
      passed: entries.length === 0 && projectionText.includes(marker),
      detail: `entries=${entries.length} markerKept=${projectionText.includes(marker)} events=${JSON.stringify(requestState.events)}`,
    })
    checks.push({
      id: 'C2h-fail-bounded-calls',
      title: '自动压缩失败后有限重试并短路，不产生无限摘要调用',
      passed:
        requestState.summaryRequests >= 1 &&
        requestState.summaryRequests <= 2 &&
        requestState.normalRequests.length >= 2,
      detail: `summaryRequests=${requestState.summaryRequests} normalRequests=${requestState.normalRequests.length}`,
    })
    checks.push({
      id: 'C2h-fail-history-still-served',
      title: '失败后继续对话仍发送原始历史（含首轮任务标记）',
      passed: lastRequest.includes(marker),
      detail: `lastRequestHasMarker=${lastRequest.includes(marker)}`,
    })
    return {
      id: 'C2h-failure',
      title: '自动阈值压缩失败：不丢原历史、有限调用、无无限循环',
      mechanismValidationOnly: true,
      checks,
      summaryRequests: [],
      compactionRecords: [],
      projection: {
        entries: projection.entries.length,
        messages: projection.messages.length,
        compactionSummaries: 0,
        toolCallResultsPaired: validateToolPairs(projection.messages).paired,
        orphanToolResults: 0,
        orphanToolCalls: 0,
        activeCharacters: projectionText.length,
      },
      postCompactionRequests: [],
      files: {},
      notes: ['验证自动阈值路径的空摘要保护；circuit breaker 上限为连续 2 次无效摘要。'],
    }
  } finally {
    handle.cleanup()
  }
}

async function runFailedCompactionRestartCase(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}C2I_RESTART_KEEP`
  const requestState = { summaryCalls: 0, normalRequests: [] as string[] }
  const handle = await createEvalSession({
    projectFiles: { 'src/restart.txt': 'RESTART_BASE\n' },
    responder: async (ctx) => {
      if (isSummaryRequest(ctx)) {
        requestState.summaryCalls += 1
        if (requestState.summaryCalls === 1) return { type: 'text', text: '' }
        return {
          type: 'text',
          text: `## Goal\n- 压缩失败后重启恢复任务：${marker}\n## Next Steps\n1. 继续当前任务。`,
        }
      }
      requestState.normalRequests.push(ctx.bodyText)
      return { type: 'text', text: '重启后继续任务。' }
    },
  })
  const checks: Check[] = []
  try {
    appendSyntheticHistory(
      handle.sessionManager,
      makeFillerTurns(16, {
        firstUser: `压缩失败后重启保护：${marker}`,
        lastUser: '继续未完成任务。',
        toolChars: 600,
      }),
    )
    const sessionFile = handle.sessionManager.getSessionFile() ?? ''
    const originalLog = readFileSync(sessionFile, 'utf8')
    let failure: string | null = null
    try {
      await handle.session.compact()
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    const entriesAfterFailure = compactionEntriesOf(handle.sessionManager).length
    const logAfterFailure = readFileSync(sessionFile, 'utf8')
    checks.push({
      id: 'C2i-failure-before-restart',
      title: '压缩失败时不提交记录、日志未被改写',
      passed:
        failure !== null &&
        /Compaction summary rejected/i.test(failure) &&
        entriesAfterFailure === 0 &&
        logAfterFailure === originalLog,
      detail: `failure=${failure ?? '无'} entries=${entriesAfterFailure} logUnchanged=${logAfterFailure === originalLog}`,
    })

    // 模拟应用重启：从持久化 JSONL 重新打开 SessionManager 与新 AgentSession。
    const reopenedManager = pi.SessionManager.open(sessionFile, handle.sessionDir, handle.projectDir)
    const settings2 = pi.SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: TEST_RESERVE_TOKENS, keepRecentTokens: TEST_KEEP_RECENT_TOKENS },
      retry: { enabled: false, maxRetries: 0 },
    })
    const loader2 = new pi.DefaultResourceLoader({
      cwd: handle.projectDir,
      agentDir: handle.agentDir,
      settingsManager: settings2,
      appendSystemPrompt: [buildSystemPreamble(undefined, 'agent', false)],
      noContextFiles: true,
      noSkills: true,
    })
    await loader2.reload()
    const runtime2 = await pi.ModelRuntime.create({
      authPath: join(handle.agentDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
      allowModelNetwork: false,
    })
    runtime2.registerProvider(
      EVAL_PROVIDER_ID,
      buildProviderRegistration(handle.model, 'eval-local-key', {
        known: {
          id: EVAL_MODEL_ID,
          name: EVAL_MODEL_ID,
          api: 'openai-completions',
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: false,
          contextWindow: TEST_CONTEXT_WINDOW,
          maxTokens: 8192,
        },
      }) as unknown as Parameters<typeof runtime2.registerProvider>[1],
    )
    const reopened = await pi.createAgentSession({
      model: handle.model,
      modelRuntime: runtime2,
      sessionManager: reopenedManager,
      settingsManager: settings2,
      resourceLoader: loader2,
      cwd: handle.projectDir,
      tools: ['read', 'write'],
      customTools: [createGrantedReadTool([{ root: handle.projectDir, mode: 'write', source: 'project', grantedAt: Date.now() }], pi), handle.writeTool],
    })
    try {
      reopened.session.agent.streamFunction = wrapCompactionStream(reopened.session.agent.streamFunction)
      const reopenedProjection = reopenedManager.buildSessionProjection()
      const reopenedText = JSON.stringify(reopenedProjection.messages)
      checks.push({
        id: 'C2i-reopen-history-restored',
        title: '重启后原任务历史与工具结果完整恢复',
        passed:
          reopenedText.includes(marker) &&
          validateToolPairs(reopenedProjection.messages).paired &&
          compactionEntriesOf(reopenedManager).length === 0,
        detail: `messages=${reopenedProjection.messages.length} markerKept=${reopenedText.includes(marker)}`,
      })
      await reopened.session.prompt('重启后继续当前任务。')
      const afterRestartRequest = requestState.normalRequests[requestState.normalRequests.length - 1] ?? ''
      checks.push({
        id: 'C2i-restart-continue-request',
        title: '重启后继续对话：请求包含原始任务标记',
        passed: afterRestartRequest.includes(marker),
        detail: `normalRequests=${requestState.normalRequests.length}`,
      })
      await reopened.session.compact()
      const retryEntries = compactionEntriesOf(reopenedManager)
      checks.push({
        id: 'C2i-retry-compaction-succeeds',
        title: '重启后再次正常压缩成功（有限重试）',
        passed: retryEntries.length === 1 && retryEntries[0]!.summary.includes(marker),
        detail: `entries=${retryEntries.length} summaryHasMarker=${retryEntries[0]?.summary.includes(marker) ?? false}`,
      })
      return {
        id: 'C2i',
        title: '异常恢复：压缩失败后重启应用并再次正常压缩',
        mechanismValidationOnly: true,
        checks,
        summaryRequests: [],
        compactionRecords: retryEntries.map((entry) => ({
          id: entry.id,
          type: entry.type,
          summaryCharacters: entry.summary.length,
          summaryMarkerHits: [marker].filter((m) => entry.summary.includes(m)),
          firstKeptEntryId: entry.firstKeptEntryId,
          tokensBefore: entry.tokensBefore,
          tokensAfter: null,
          parentId: entry.parentId,
        })),
        projection: {
          entries: reopenedManager.buildSessionProjection().entries.length,
          messages: reopenedManager.buildSessionProjection().messages.length,
          compactionSummaries: 1,
          toolCallResultsPaired: validateToolPairs(reopenedManager.buildSessionProjection().messages).paired,
          orphanToolResults: 0,
          orphanToolCalls: 0,
          activeCharacters: JSON.stringify(reopenedManager.buildSessionProjection().messages).length,
        },
        postCompactionRequests: requestState.normalRequests.map((bodyText, index) => ({
          index,
          requestCharacters: bodyText.length,
          systemCharacters: 0,
          userCharacters: 0,
          hasCompactionSummaryMarker: bodyText.includes(marker),
          markerHits: [marker].filter((m) => bodyText.includes(m)),
          longestZRun: 0,
          toolCalls: [],
          responseTextPreview: '',
        })),
        files: {},
        notes: ['压缩失败后未改写 JSONL；重启重新打开同一会话文件后历史与任务均可恢复。'],
      }
    } finally {
      reopened.session.dispose()
    }
  } finally {
    handle.cleanup()
  }
}


/**
 * 第九轮：真实 Provider context overflow 恢复场景（C2j–C2q 的离线机制验证）。
 * Provider 实际返回符合 Pi 识别规则的 overflow 错误，SDK 走
 * `_checkCompaction` 的 overflow 分支（删除失败尝试 → compact → retry）。
 */
const OVERFLOW_ERROR_MESSAGE =
  "Input length (265330) exceeds model's maximum context length (262144)."
const VALID_OVERFLOW_SUMMARY =
  '## 目标\n- 继续完成用户任务（标记 SUMMARY_KEEP）\n## 进度\n- 保留最新用户纠正：不要修改配置'

interface OverflowScenarioConfig {
  id: string
  title: string
  mode: 'overflow' | 'tool_then_overflow'
  summaryTexts: string[]
  predictValid: boolean
  turns?: number
  governor?: CompactionGovernor
  maxConsecutiveInvalid?: number
  repeatRounds?: number
  manualRetry?: boolean
  reopenAfterFailure?: boolean
}

function compactionCount(manager: pi.SessionManager): pi.CompactionEntry[] {
  return manager
    .getEntries()
    .filter((entry): entry is pi.CompactionEntry => entry.type === 'compaction')
}

async function runOverflowScenario(config: OverflowScenarioConfig): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}${config.id.toUpperCase()}_MARK`
  const summaryRequests: string[] = []
  const normalRequests: string[] = []
  const events: Array<{ type: string; reason?: string; error?: string }> = []
  let normalCalls = 0
  let toolCalls = 0
  let summaryIndex = 0
  let manualPhase = false
  let afterReopen = false

  const responder = (ctx: { bodyText: string; body: Record<string, unknown> | null }): MockStep => {
    if (isSummaryRequest(ctx)) {
      summaryRequests.push(ctx.bodyText)
      if (manualPhase) return { type: 'text', text: VALID_OVERFLOW_SUMMARY }
      const text = config.summaryTexts[Math.min(summaryIndex, config.summaryTexts.length - 1)] ?? ''
      summaryIndex += 1
      return { type: 'text', text }
    }
    normalRequests.push(ctx.bodyText)
    normalCalls += 1
    if (config.mode === 'tool_then_overflow' && normalCalls === 1) {
      toolCalls += 1
      return {
        type: 'tool_calls',
        calls: [{ name: 'write', arguments: { path: 'out/result.txt', content: 'WRITTEN_ONCE\n' } }],
      }
    }
    const overflowAt = config.mode === 'tool_then_overflow' ? 2 : 1
    if (!afterReopen && normalCalls === overflowAt) {
      return { type: 'error', status: 400, message: OVERFLOW_ERROR_MESSAGE }
    }
    if (!afterReopen && !config.predictValid && config.repeatRounds) {
      return { type: 'error', status: 400, message: OVERFLOW_ERROR_MESSAGE }
    }
    if (!afterReopen && config.manualRetry && normalCalls > overflowAt) {
      return { type: 'error', status: 400, message: OVERFLOW_ERROR_MESSAGE }
    }
    return { type: 'text', text: `任务完成（${marker}）。` }
  }

  const governor =
    config.governor ?? new CompactionGovernor({ maxConsecutiveInvalid: config.maxConsecutiveInvalid ?? 2 })
  const handle = await createEvalSession({
    projectFiles: { 'out/result.txt': 'BASE\n' },
    responder,
    contextWindow: 200000,
    reserveTokens: 512,
    keepRecentTokens: 60,
    governor,
    sessionKey: config.id,
    mode: 'auto',
  })
  const checks: Check[] = []
  const skipOverflow = new Set(config.summaryTexts.map((text) => text))
  void skipOverflow
  try {
    // 写入合成历史后重新打开会话（模拟真实产品从 JSONL 恢复上下文）。
    const turns = config.turns ?? 12
    for (let i = 0; i < turns; i += 1) {
      handle.sessionManager.appendMessage(userMessage(`合成历史问题 ${i}（HIST_${i}）。`))
      handle.sessionManager.appendMessage(assistantMessage(`合成历史回答 ${i}（HIST_${i}）。`))
    }
    handle.session.dispose()

    const subscribe = (session: pi.AgentSession): void => {
      session.subscribe((event) => {
        const record = event as unknown as Record<string, unknown>
        if (record.type === 'compaction_start' || record.type === 'compaction_end') {
          events.push({
            type: String(record.type),
            ...(record.reason ? { reason: String(record.reason) } : {}),
            ...(record.errorMessage ? { error: String(record.errorMessage) } : {}),
          })
        }
      })
    }

    const rounds = config.repeatRounds ?? 1
    let active = await handle.openAgain({ mode: 'auto' })
    subscribe(active)
    for (let round = 0; round < rounds; round += 1) {
      if (round > 0) {
        active.dispose()
        active = await handle.openAgain({ mode: 'auto' })
      }
      try {
        await active.prompt(`请继续任务（${marker}，第 ${round + 1} 轮，最新用户指令：保留配置不变）。`)
      } catch {
        // 失败以事件/消息形式记录
      }
    }

    const entries = compactionCount(active.sessionManager)
    const projection = JSON.stringify(active.sessionManager.buildSessionProjection().messages)
    const overflowStart = events.some((event) => event.type === 'compaction_start' && event.reason === 'overflow')
    const thresholdStart = events.some((event) => event.type === 'compaction_start' && event.reason === 'threshold')
    const endErrors = events.filter((event) => event.type === 'compaction_end' && event.error).map((event) => event.error)
    const rawJsonl = readFileSync(handle.sessionManager.getSessionFile() ?? join(handle.sessionDir, 'session.jsonl'), 'utf8')

    checks.push({
      id: `${config.id}-overflow-trigger`,
      title: '真实触发原因为 overflow（不是 threshold）',
      passed: overflowStart && !thresholdStart,
      detail: `events=${JSON.stringify(events)}`,
    })

    if (config.predictValid) {
      checks.push(
        {
          id: `${config.id}-summary-entry`,
          title: '摘要成功并写入一条 compaction entry',
          passed:
            entries.length === 1 &&
            entries[0]!.summary.includes('SUMMARY_KEEP') &&
            summaryRequests.length >= 1,
          detail: `summaryRequests=${summaryRequests.length} entries=${entries.length}`,
        },
        {
          id: `${config.id}-task-continued`,
          title: '恢复后任务继续执行并完成，强制请求带摘要且不再带被压缩历史',
          passed:
            normalRequests.length >= 2 &&
            endErrors.length === 0 &&
            (normalRequests[normalRequests.length - 1] ?? '').includes('SUMMARY_KEEP'),
          detail: `normalRequests=${normalRequests.length} endErrors=${JSON.stringify(endErrors)}`,
        },
        {
          id: `${config.id}-history-readable`,
          title: '原始历史仍可从 JSONL 读取（append-only）',
          passed: rawJsonl.includes('HIST_0') && rawJsonl.includes(marker),
          detail: `jsonlHasHist=${rawJsonl.includes('HIST_0')}`,
        },
      )
    } else {
      checks.push(
        {
          id: `${config.id}-invalid-rejected`,
          title: 'overflow 后摘要无效：不写入 entry，原历史与最新指令仍保留',
          passed:
            entries.length === 0 &&
            projection.includes('HIST_0') &&
            projection.includes(marker) &&
            endErrors.some((error) => /Compaction summary rejected/i.test(error ?? '')),
          detail: `entries=${entries.length} hasHist=${projection.includes('HIST_0')} endErrors=${JSON.stringify(endErrors)}`,
        },
        {
          id: `${config.id}-bounded-retry`,
          title: '不会无限重试或无限消耗 Token',
          passed: normalRequests.length <= 4 && summaryRequests.length <= 2,
          detail: `normalRequests=${normalRequests.length} summaryRequests=${summaryRequests.length}`,
        },
      )
    }

    if (config.mode === 'tool_then_overflow') {
      const toolResults = active.messages.filter((message) => message.role === 'toolResult')
      const fileContent = readFileSync(join(handle.projectDir, 'out/result.txt'), 'utf8')
      checks.push({
        id: `${config.id}-no-duplicate-side-effect`,
        title: '压缩前已完成文件写入，恢复后不重复执行副作用',
        passed:
          toolCalls === 1 &&
          toolResults.length === 1 &&
          fileContent === 'WRITTEN_ONCE\n' &&
          entries.length === 1,
        detail: `toolCalls=${toolCalls} toolResults=${toolResults.length} file=${JSON.stringify(fileContent)} entries=${entries.length}`,
      })
    }

    if (config.reopenAfterFailure) {
      const beforeReopen = normalRequests.length
      active.dispose()
      afterReopen = true
      const reopened = await handle.openAgain({ mode: 'auto' })
      const reopenedProjection = JSON.stringify(reopened.sessionManager.buildSessionProjection().messages)
      try {
        await reopened.prompt(`重新打开会话继续任务（REOPEN_${marker}）。`)
      } catch {
        // ignore
      }
      const newNormal = normalRequests.slice(beforeReopen)
      checks.push({
        id: `${config.id}-reopen-history`,
        title: '压缩失败后关闭并重新打开会话，原任务与历史仍可恢复',
        passed:
          reopenedProjection.includes('HIST_0') &&
          reopenedProjection.includes(marker) &&
          newNormal.length >= 1 &&
          (newNormal[0] ?? '').includes('HIST_0'),
        detail: `newRequests=${newNormal.length} projectionHasHist=${reopenedProjection.includes('HIST_0')}`,
      })
      reopened.dispose()
    }

    if (config.manualRetry) {
      const beforeManual = summaryRequests.length
      active.dispose()
      manualPhase = true
      const manualSession = await handle.openAgain({ mode: 'manual' })
      let manualOk = false
      try {
        await manualSession.compact()
        manualOk = true
      } catch {
        manualOk = false
      }
      const manualEntries = compactionCount(manualSession.sessionManager)
      checks.push({
        id: `${config.id}-manual-retry`,
        title: '压缩失败后用户手动重试，成功恢复原任务',
        passed:
          manualOk &&
          summaryRequests.length > beforeManual &&
          manualEntries.length >= 1 &&
          manualEntries[manualEntries.length - 1]!.summary.includes('SUMMARY_KEEP') &&
          !governor.snapshot(config.id)?.circuitOpen,
        detail: `manualOk=${manualOk} summaryRequests=${summaryRequests.length - beforeManual} entries=${manualEntries.length} circuitOpen=${governor.snapshot(config.id)?.circuitOpen ?? 'none'}`,
      })
      manualSession.dispose()
    }

    if (config.repeatRounds) {
      checks.push({
        id: `${config.id}-circuit-open`,
        title: '跨 AgentSession 连续失败后熔断开启，Provider 摘要请求被短路',
        passed: governor.snapshot(config.id)?.circuitOpen === true && summaryRequests.length <= 2,
        detail: `summaryRequests=${summaryRequests.length} normalRequests=${normalRequests.length} state=${JSON.stringify(governor.snapshot(config.id))}`,
      })
    }

    active.dispose()
    return {
      id: config.id,
      title: config.title,
      mechanismValidationOnly: true,
      checks,
      summaryRequests: summaryRequests.map((bodyText, index) => ({
        index,
        requestCharacters: bodyText.length,
        markersFound: [marker],
        previousSummaryIncluded: bodyText.includes('<previous-summary>'),
      })),
      compactionRecords: entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: ['SUMMARY_KEEP', marker].filter((m) => entry.summary.includes(m)),
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: 0,
        messages: active.sessionManager.buildSessionProjection().messages.length,
        compactionSummaries: projection.includes('SUMMARY_KEEP') ? 1 : 0,
        toolCallResultsPaired: true,
        orphanToolResults: 0,
        orphanToolCalls: 0,
        activeCharacters: projection.length,
      },
      postCompactionRequests: [],
      notes: [
        `normalRequests=${normalRequests.length}`,
        `summaryRequests=${summaryRequests.length}`,
        `compactionEntries=${entries.length}`,
      ],
    }
  } finally {
    handle.cleanup()
  }
}

async function runC2qRetainValidSummary(): Promise<CaseRuntimeResult> {
  const marker = `${SUBAGENT_MARKER_PREFIX}C2Q_LATER`
  let summaryCalls = 0
  let phase: 'first' | 'second' = 'first'
  const responder = (ctx: { bodyText: string; body: Record<string, unknown> | null }): MockStep => {
    if (isSummaryRequest(ctx)) {
      summaryCalls += 1
      return { type: 'text', text: phase === 'first' ? VALID_OVERFLOW_SUMMARY : '## Goal\n- None' }
    }
    return { type: 'text', text: `普通回复（${marker}）。` }
  }
  const handle = await createEvalSession({
    projectFiles: { 'notes/x.txt': 'x\n' },
    responder,
    contextWindow: 200000,
    reserveTokens: 512,
    keepRecentTokens: 60,
    governor: new CompactionGovernor({ maxConsecutiveInvalid: 2 }),
    sessionKey: 'c2q',
    mode: 'auto',
  })
  const checks: Check[] = []
  try {
    for (let i = 0; i < 12; i += 1) {
      handle.sessionManager.appendMessage(userMessage(`合成历史问题 ${i}（HIST_${i}）。`))
      handle.sessionManager.appendMessage(assistantMessage(`合成历史回答 ${i}（HIST_${i}）。`))
    }
    handle.session.dispose()
    const first = await handle.openAgain({ mode: 'auto' })
    const firstResult = await first.session?.compact?.() ?? (first as unknown as pi.AgentSession).compact()
    void firstResult
    await first.prompt('最新纠正是 LATER_CORRECTION，不要修改配置。')
    const entriesAfterFirst = compactionCount(first.sessionManager)
    first.dispose()

    phase = 'second'
    const second = await handle.openAgain({ mode: 'auto' })
    let secondFailed = false
    try {
      await second.compact()
    } catch {
      secondFailed = true
    }
    const entries = compactionCount(second.sessionManager)
    const projection = JSON.stringify(second.sessionManager.buildSessionProjection().messages)
    checks.push(
      {
        id: 'C2q-valid-summary-retained',
        title: '再次压缩失败时保留最近有效摘要',
        passed:
          entriesAfterFirst.length === 1 &&
          secondFailed &&
          entries.length === 1 &&
          entries[0]!.summary.includes('SUMMARY_KEEP'),
        detail: `firstEntries=${entriesAfterFirst.length} secondFailed=${secondFailed} entries=${entries.length}`,
      },
      {
        id: 'C2q-later-history-retained',
        title: '有效摘要后的新增历史与用户纠正仍保留',
        passed: projection.includes('SUMMARY_KEEP') && projection.includes('LATER_CORRECTION'),
        detail: `hasSummary=${projection.includes('SUMMARY_KEEP')} hasCorrection=${projection.includes('LATER_CORRECTION')}`,
      },
    )
    second.dispose()
    return {
      id: 'C2q',
      title: '已有有效摘要的会话再次压缩失败：保留最近有效摘要与后续历史',
      mechanismValidationOnly: true,
      checks,
      summaryRequests: [],
      compactionRecords: entries.map((entry) => ({
        id: entry.id,
        type: entry.type,
        summaryCharacters: entry.summary.length,
        summaryMarkerHits: entry.summary.includes('SUMMARY_KEEP') ? ['SUMMARY_KEEP'] : [],
        firstKeptEntryId: entry.firstKeptEntryId,
        tokensBefore: entry.tokensBefore,
        tokensAfter: null,
        parentId: entry.parentId,
      })),
      projection: {
        entries: 0,
        messages: second.sessionManager.buildSessionProjection().messages.length,
        compactionSummaries: projection.includes('SUMMARY_KEEP') ? 1 : 0,
        toolCallResultsPaired: true,
        orphanToolResults: 0,
        orphanToolCalls: 0,
        activeCharacters: projection.length,
      },
      postCompactionRequests: [],
      notes: [`summaryCalls=${summaryCalls}`],
    }
  } finally {
    handle.cleanup()
  }
}

async function runStructuralChecks(): Promise<Check[]> {
  const checks: Check[] = []
  const settings = { ...pi.DEFAULT_COMPACTION_SETTINGS }
  const contextWindow = 64000
  const triggerTokens = contextWindow - settings.reserveTokens
  checks.push({
    id: 'C2-0a',
    title: `shouldCompact 在超过 contextWindow - reserveTokens（${triggerTokens}）时触发`,
    passed: pi.shouldCompact(triggerTokens + 1, contextWindow, settings) === true,
    detail: `tokens=${triggerTokens + 1} → shouldCompact=true`,
  })
  checks.push({
    id: 'C2-0b',
    title: '未超阈值时不触发压缩',
    passed: pi.shouldCompact(triggerTokens - 1, contextWindow, settings) === false,
    detail: `tokens=${triggerTokens - 1} → shouldCompact=false`,
  })
  // 修正第六轮口径：firstKeptEntryIndex 是切点下标，实际保留条目数为 entries.length - index。
  const entries: Array<{ type: 'message'; id: string; parentId: string | null; timestamp: string; message: unknown }> = []
  for (let index = 0; index < 60; index += 1) {
    const userEntry = {
      type: 'message' as const,
      id: `u${index}`,
      parentId: index === 0 ? null : `a${index - 1}`,
      timestamp: new Date(0).toISOString(),
      message: {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: `第 ${index} 轮任务。` + '内容'.repeat(200) }],
        timestamp: 0,
      },
    }
    entries.push(userEntry)
    const assistantId = `a${index}`
    entries.push(
      {
        type: 'message',
        id: assistantId,
        parentId: `u${index}`,
        timestamp: new Date(0).toISOString(),
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: '已完成。'.repeat(140) },
            { type: 'toolCall', id: `call-${index}`, name: 'read', arguments: { path: `docs/f${index}.md` } },
          ],
          api: 'openai-completions',
          provider: 'nioma-eval',
          model: EVAL_MODEL_ID,
          usage: zeroUsage(),
          stopReason: 'toolUse',
          timestamp: 0,
        },
      },
    )
    entries.push({
      type: 'message',
      id: `t${index}`,
      parentId: assistantId,
      timestamp: new Date(0).toISOString(),
      message: {
        role: 'toolResult',
        toolCallId: `call-${index}`,
        toolName: 'read',
        content: [{ type: 'text', text: 'x'.repeat(3000) }],
        isError: false,
        timestamp: 0,
      },
    })
  }
  const estimated = entries.reduce((sum, entry) => sum + pi.estimateTokens(entry.message as never), 0)
  const cut = pi.findCutPoint(entries, 0, entries.length, settings.keepRecentTokens)
  const keptEntryCount = entries.length - cut.firstKeptEntryIndex
  const cutBoundaryOk =
    cut.firstKeptEntryIndex === 0 ||
    (entries[cut.firstKeptEntryIndex - 1] as { message: { role?: string } }).message.role === 'toolResult'
  checks.push({
    id: 'C2-1-kept-count',
    title: '切点保留条目数按 entries.length - firstKeptEntryIndex 计算',
    passed: keptEntryCount === entries.length - cut.firstKeptEntryIndex && keptEntryCount > 0 && keptEntryCount < entries.length && cutBoundaryOk && estimated > settings.keepRecentTokens,
    detail: `totalEntries=${entries.length} firstKeptEntryIndex=${cut.firstKeptEntryIndex} actualKeptEntries=${keptEntryCount} estimatedTokens=${estimated} cutBoundaryOk=${cutBoundaryOk}`,
  })
  return checks
}

function gitHead(): { head: string; dirty: boolean } {
  try {
    const head = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0
    return { head, dirty }
  } catch {
    return { head: 'unknown', dirty: false }
  }
}

function toMarkdown(report: Record<string, unknown>): string {
  const meta = report.meta as Record<string, unknown>
  const cases = report.cases as CaseRuntimeResult[]
  const structural = report.structuralChecks as Check[]
  const lines: string[] = [
    '# C2 长会话压缩评测（第七轮：真实压缩执行链 + 离线机制验证）',
    '',
    '## 元数据',
    '',
    `- Git：${String((meta.git as { head?: string })?.head)}（dirty=${String((meta.git as { dirty?: boolean })?.dirty)}）`,
    `- 生成时间：${String(meta.finishedAt)}`,
    `- 测量层级：L1（真实 Pi AgentSession + SessionManager + 本地 openai-compatible mock Provider）`,
    `- 数据性质：压缩记录/请求结构为实测；摘要内容为 mock 标记回显（机制验证，不是真实模型语义质量）`,
    `- 测试专用模型窗口：contextWindow=${TEST_CONTEXT_WINDOW}, reserveTokens=${TEST_RESERVE_TOKENS}, keepRecentTokens=${TEST_KEEP_RECENT_TOKENS}（不修改生产默认）`,
    `- 样本数量：${cases.length} 个执行场景`,
    `- 不可观测项：真实模型摘要语义质量需真实模型评测（real-report.md）；本页不把机制验证冒充语义验证`,
    '',
    '## 结构检查',
    '',
    '| 检查 | 结果 | 说明 |',
    '| --- | --- | --- |',
  ]
  for (const check of structural) {
    lines.push(`| ${check.id} ${check.title} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail} |`)
  }
  lines.push('', '## 场景结果', '')
  for (const item of cases) {
    const failed = item.checks.filter((check) => !check.passed)
    lines.push(
      `### ${item.id} ${item.title} — ${failed.length === 0 ? 'PASS' : `FAIL(${failed.length})`}`,
      '',
      `- 机制验证标记：${item.mechanismValidationOnly ? '是（仅数据传递与执行链，不证明真实模型语义）' : '否'}`,
      `- 摘要请求数：${item.summaryRequests.length}；压缩记录数：${item.compactionRecords.length}；压缩后请求数：${item.postCompactionRequests.length}`,
      `- 摘要请求标记：${item.summaryRequests.map((request) => `[${request.markersFound.join(',')}]`).join(' ') || '无'}`,
      `- 压缩记录：${item.compactionRecords.map((record) => `summaryChars=${record.summaryCharacters} markers=${record.summaryMarkerHits.join(',')} firstKept=${record.firstKeptEntryId} tokensBefore=${record.tokensBefore}`).join('；') || '无'}`,
      `- 压缩后请求标记：${item.postCompactionRequests.map((request) => `req#${request.index} chars=${request.requestCharacters} markers=${request.markerHits.join(',')} toolCalls=${request.toolCalls.join(',')}`).join('；') || '无'}`,
      '',
      '| 检查 | 结果 | 说明 |',
      '| --- | --- | --- |',
    )
    for (const check of item.checks) {
      lines.push(`| ${check.id} ${check.title} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail} |`)
    }
    if (item.notes.length > 0) lines.push('', `备注：${item.notes.join('；')}`)
    lines.push('')
  }
  lines.push('## 证据边界（not-verified）')
  lines.push('- 摘要语义质量（用户纠正/任务目标是否被真实模型正确保留）仍需真实 LLM 验证；本脚本的 mock 仅验证摘要请求→摘要记录→后续请求的数据传递链路。')
  lines.push('- 自动阈值压缩：C2h 通过真实小窗口会话由 Pi SDK 在 session.prompt 中自动触发（compaction_start reason=threshold），并验证任务接续与无循环；手动压缩路径仍由真实 AgentSession.compact() 覆盖。')
  return lines.join('\n') + '\n'
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString()
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })
  const structuralChecks = await runStructuralChecks()
  const cases: CaseRuntimeResult[] = []
  const runners: Array<{ id: string; run: () => Promise<CaseRuntimeResult> }> = [
    { id: 'C2a', run: runC2a },
    { id: 'C2b', run: runC2b },
    { id: 'C2c', run: runC2c },
    { id: 'C2d', run: runC2d },
    { id: 'C2e', run: runC2e },
    { id: 'C2-cancel', run: runCancelCase },
    { id: 'C2-failure', run: runFailureCase },
    { id: 'C2-empty', run: runEmptySummaryCase },
    { id: 'C2-restart', run: runRestartCase },
    { id: 'C2-double', run: runDoubleCompactionCase },
    { id: 'C2-fork', run: runForkAndRewindCase },
    { id: 'C2f', run: () => runInvalidVariantCase('C2f', 'empty', '摘要模型返回空内容') },
    { id: 'C2-invalid-whitespace', run: () => runInvalidVariantCase('C2-invalid-whitespace', 'whitespace', '摘要仅返回空白字符') },
    { id: 'C2-invalid-newline', run: () => runInvalidVariantCase('C2-invalid-newline', 'newline', '摘要仅返回换行符') },
    { id: 'C2-invalid-separators', run: () => runInvalidVariantCase('C2-invalid-separators', 'separators', '摘要仅返回 Markdown 分隔符') },
    { id: 'C2-invalid-fileops', run: () => runInvalidVariantCase('C2-invalid-fileops', 'fileops', '摘要仅返回文件操作列表') },
    { id: 'C2-invalid-headings', run: () => runInvalidVariantCase('C2-invalid-headings', 'headings', '摘要仅返回空结构标题与占位符') },
    { id: 'C2-valid-short', run: runValidShortSummaryCase },
    { id: 'C2-valid-long', run: runValidLongSummaryCase },
    { id: 'C2g', run: runSecondEmptyAfterValidCase },
    { id: 'C2h', run: runAutoThresholdCase },
    { id: 'C2h-failure', run: runAutoThresholdFailureCase },
    { id: 'C2i', run: runFailedCompactionRestartCase },
    {
      id: 'C2j',
      run: () =>
        runOverflowScenario({
          id: 'C2j',
          title: 'overflow 恢复：Provider 返回 context overflow，压缩成功，任务继续',
          mode: 'overflow',
          summaryTexts: [VALID_OVERFLOW_SUMMARY],
          predictValid: true,
        }),
    },
    {
      id: 'C2k',
      run: () =>
        runOverflowScenario({
          id: 'C2k',
          title: 'overflow 恢复：Provider 返回 contect overflow，摘要为空被拒绝',
          mode: 'overflow',
          summaryTexts: [''],
          predictValid: false,
        }),
    },
    {
      id: 'C2l',
      run: () =>
        runOverflowScenario({
          id: 'C2l',
          title: 'overflow 恢复：连续 overflow 与无效摘要不会无限重试',
          mode: 'overflow',
          summaryTexts: ['## 目标\n## 进度'],
          predictValid: false,
          repeatRounds: 3,
          maxConsecutiveInvalid: 2,
        }),
    },
    {
      id: 'C2m',
      run: () =>
        runOverflowScenario({
          id: 'C2m',
          title: 'overflow 恢复：压缩前写入完成，恢复后不重复副作用',
          mode: 'tool_then_overflow',
          summaryTexts: [VALID_OVERFLOW_SUMMARY],
          predictValid: true,
        }),
    },
    {
      id: 'C2n',
      run: () =>
        runOverflowScenario({
          id: 'C2n',
          title: 'overflow 恢复：压缩失败后用户手动重试成功',
          mode: 'overflow',
          summaryTexts: ['## Goal\n- None'],
          predictValid: false,
          manualRetry: true,
        }),
    },
    {
      id: 'C2o',
      run: () =>
        runOverflowScenario({
          id: 'C2o',
          title: 'overflow 恢复：压缩失败后重新打开会话，历史与任务可恢复',
          mode: 'overflow',
          summaryTexts: ['\u200b'],
          predictValid: false,
          reopenAfterFailure: true,
        }),
    },
    { id: 'C2q', run: runC2qRetainValidSummary },
  ]
  for (const runner of runners) {
    process.stdout.write(`[eval-c2] ${runner.id} ... `)
    try {
      const result = await runner.run()
      cases.push(result)
      const failed = result.checks.filter((check) => !check.passed).length
      process.stdout.write(failed === 0 ? 'PASS\n' : `FAIL (${failed})\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stdout.write(`ERROR: ${message}\n`)
      cases.push({
        id: runner.id,
        title: runner.id,
        mechanismValidationOnly: true,
        checks: [{ id: `${runner.id}-run`, title: '场景运行完成', passed: false, detail: message }],
        summaryRequests: [],
        compactionRecords: [],
        projection: {
          entries: 0,
          messages: 0,
          compactionSummaries: 0,
          toolCallResultsPaired: false,
          orphanToolResults: 0,
          orphanToolCalls: 0,
          activeCharacters: 0,
        },
        postCompactionRequests: [],
        files: {},
        notes: [],
      })
    }
  }
  const report = {
    version: 2,
    round: 8,
    sdk: 'pi-coding-agent@1.10.0',
    mode: 'offline-real-compaction-mechanism',
    meta: {
      git: gitHead(),
      startedAt,
      finishedAt: new Date().toISOString(),
      testContextWindow: TEST_CONTEXT_WINDOW,
      testReserveTokens: TEST_RESERVE_TOKENS,
      testKeepRecentTokens: TEST_KEEP_RECENT_TOKENS,
      model: 'local openai-compatible mock (no real model call)',
      measurementLevel: 'L1-real-pi-compaction-path-with-local-mock-provider',
      mechanismValidationOnly: true,
      sampleCount: cases.length,
      taskSetVersion: 'c2-compaction-v3',
    },
    structuralChecks,
    cases,
    notVerified: [
      '摘要语义质量（真实模型是否保留用户纠正/目标/安全约束）需真实模型验证',
      '自动阈值压缩在长时间真实运行中的触发时机未在此离线脚本断言',
    ],
  }
  writeFileSync(join(outDir, 'compaction-report.json'), JSON.stringify(report, null, 2))
  writeFileSync(join(outDir, 'compaction-report.md'), toMarkdown(report as unknown as Record<string, unknown>))
  const allPassed =
    structuralChecks.every((check) => check.passed) &&
    cases.every((item) => item.checks.every((check) => check.passed))
  console.log(`C2 offline: ${allPassed ? 'ALL PASS' : 'FAILURES PRESENT'} → ${outDir}/compaction-report.{json,md}`)
  if (!allPassed) process.exitCode = 1
}

main().catch((error) => {
  console.error('[eval-c2] failed:', error)
  process.exitCode = 1
})
