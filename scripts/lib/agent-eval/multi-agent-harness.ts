/**
 * M7 多 Agent 离线评测夹具（L2：真实 Pi SDK 运行时 + 真实产品工具 + Mock Provider）。
 *
 * 说明：
 * - 模型响应由本地 Mock Provider 脚本驱动（不调用真实模型），因此本层只证明
 *   调度/工具/权限/取消/汇总机制，不代表真实模型自主委派能力（L3）。
 * - 工具使用产品真实实现：createGrantedReadTool / createGrantedWriteTool /
 *   createGrantedEditTool；子会话由 DelegationService 真实创建与管理，运行在
 *   真实 Pi AgentSession 中（与生产相同的 SDK），通过本地 HTTP Mock Provider 请求。
 * - 延迟由 Mock Provider 注入固定时延，仅用于观察并行区间是否重叠，不代表真实模型速度。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  buildChannelRunModel,
  buildProviderRegistration,
} from '../../../apps/desktop/src/main/services/channel-model'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from '../../../apps/desktop/src/main/services/granted-write-tools'
import { createGrantedReadTool } from '../../../apps/desktop/src/main/services/granted-tools'
import { buildSystemPreamble } from '../../../apps/desktop/src/main/services/prompt-context'
import {
  summarizeTurnOutcome,
  type OutcomeStepLike,
  type TurnOutcomeSummary,
} from '../../../apps/desktop/src/main/services/completion-outcome'
import {
  collectEvidenceProbePaths,
  createAuthorizedEvidenceSnapshot,
} from '../../../apps/desktop/src/main/services/file-evidence'
import { createGrantedBashTool } from '../../../apps/desktop/src/main/services/granted-bash'
import {
  FileWriteCoordinator,
  createFileCoordination,
  type FileCoordination,
} from '../../../apps/desktop/src/main/services/file-coordination'
import type { WorkspaceGrant } from '../../../apps/desktop/src/main/services/workspace'
import type { DelegationRuntime } from '../../../apps/desktop/src/main/services/delegation-service'

const MODEL_ID = 'deepseek-v4.1-flash'
const PROVIDER_ID = 'nioma-r10-multi'

export interface ScriptStep {
  text?: string
  calls?: Array<{ name: string; arguments: Record<string, unknown> }>
  error?: { status?: number; message: string }
  /** 本步额外延迟（毫秒），用于构造超时/慢任务，仅模拟用时。 */
  delayMs?: number
}

export interface MockRequestRecord {
  index: number
  bodyText: string
  tag: string | null
  stepIndex: number
  receivedAt: number
  respondedAt?: number
}

interface ChatMessageLike {
  role?: string
}

function parseBody(raw: string): { messages: ChatMessageLike[] } | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      const messages = (parsed as { messages?: unknown }).messages
      if (Array.isArray(messages)) return { messages: messages as ChatMessageLike[] }
    }
  } catch {
    // ignore
  }
  return null
}

function sseBody(step: ScriptStep, index: number): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r10m-${index}`,
      object: 'chat.completion.chunk',
      model: MODEL_ID,
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) +
    '\n\n'
  if (step.calls && step.calls.length > 0) {
    const toolCalls = step.calls.map((call, callIndex) => ({
      index: callIndex,
      id: `call_r10m_${index}_${callIndex}`,
      type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
    }))
    return chunk({ role: 'assistant', tool_calls: toolCalls }, null) + chunk({}, 'tool_calls') + 'data: [DONE]\n\n'
  }
  return chunk({ role: 'assistant', content: step.text ?? '' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n'
}

export interface ScriptedModel {
  url: string
  requests: MockRequestRecord[]
  /** tag → 脚本步骤；按该会话已出现的 assistant 消息数取步骤。 */
  scripts: Map<string, ScriptStep[]>
  stop(): void
}

export async function startScriptedModel(latencyMs = 30): Promise<ScriptedModel> {
  const scripts = new Map<string, ScriptStep[]>()
  const requests: MockRequestRecord[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const parsed = parseBody(raw)
      const tagMatch = /\[TASK:([\w-]+)\]/.exec(raw)
      const tag = tagMatch ? tagMatch[1]! : null
      const stepIndex = parsed ? parsed.messages.filter((m) => m.role === 'assistant').length : 0
      const record: MockRequestRecord = {
        index: requests.length,
        bodyText: raw,
        tag,
        stepIndex,
        receivedAt: Date.now(),
      }
      requests.push(record)
      const script = tag ? scripts.get(tag) : undefined
      const step = script?.[stepIndex] ??
        scripts.get('default')?.[stepIndex] ?? { text: '已完成。' }
      const respond = (): void => {
        record.respondedAt = Date.now()
        if (step.error) {
          res.writeHead(step.error.status ?? 500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: step.error.message } }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end(sseBody(step, record.index))
      }
      const delay = (step.delayMs ?? 0) + latencyMs
      if (delay > 0) setTimeout(respond, delay)
      else respond()
    })
  })
  const url = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      resolve(`http://127.0.0.1:${port}`)
    })
  })
  return {
    url,
    requests,
    scripts,
    stop() {
      try {
        server.close()
      } catch {
        // ignore
      }
    },
  }
}

export interface PiEnv {
  model: ReturnType<typeof buildChannelRunModel>
  modelRuntime: Awaited<ReturnType<typeof pi.ModelRuntime.create>>
  settingsManager: ReturnType<typeof pi.SettingsManager.inMemory>
  agentDir: string
  systemPreamble: string
}

export async function createPiEnv(baseDir: string, mockUrl: string): Promise<PiEnv> {
  const agentDir = join(baseDir, 'agent')
  mkdirSync(agentDir, { recursive: true })
  process.env.PI_CODING_AGENT_DIR = agentDir
  const known = {
    id: MODEL_ID,
    name: MODEL_ID,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 8192,
  }
  const model = buildChannelRunModel({
    channel: { provider: 'openai-compatible', baseUrl: `${mockUrl}/v1`, modelId: MODEL_ID },
    providerId: PROVIDER_ID,
    hasImages: false,
    known,
  })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  modelRuntime.registerProvider(
    PROVIDER_ID,
    buildProviderRegistration(model, 'eval-local-key', { known }) as unknown as Parameters<
      typeof modelRuntime.registerProvider
    >[1],
  )
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false, maxRetries: 0 },
  })
  return {
    model,
    modelRuntime,
    settingsManager,
    agentDir,
    systemPreamble: buildSystemPreamble(undefined, 'agent', false),
  }
}

interface RawExecTool extends ToolDefinition {
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: unknown; details?: unknown; isError?: boolean }>
}

function extractOutput(content: unknown): string {
  if (Array.isArray(content)) {
    return content
      .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text: unknown }).text) : ''))
      .join('')
  }
  if (typeof content === 'string') return content
  if (content && typeof content === 'object' && 'text' in content) {
    return String((content as { text: unknown }).text)
  }
  return ''
}

export interface RecordedToolset {
  tools: ToolDefinition[]
  names: string[]
  steps: OutcomeStepLike[]
  /** 每次工具执行计数（含失败）。 */
  executions: () => number
}

/** 用产品真实读写工具装配一个可观测的子会话工具集。 */
export function buildRecordedTools(args: {
  projectDir: string
  grants: WorkspaceGrant[]
  enableWrite: boolean
  /** 需要暴露的工具名；缺省按 enableWrite 提供 read/write/edit。 */
  toolNames?: string[]
  /** 额外工具（例如 delegate_agent 递归探针）。 */
  extras?: ToolDefinition[]
  extraNames?: string[]
  /** 共享并发协调器（D2i 同文件并发测试用）。 */
  coordination?: FileCoordination
}): RecordedToolset & { collector: ChangeCollector } {
  const steps: OutcomeStepLike[] = []
  let count = 0
  const record = (tool: ToolDefinition): ToolDefinition => {
    const raw = tool as unknown as RawExecTool
    const wrapped: ToolDefinition = {
      ...tool,
      execute: async (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => {
        count += 1
        try {
          const result = await raw.execute(id, params, signal, onUpdate, ctx ?? { cwd: args.projectDir })
          const text = extractOutput(result.content)
          steps.push({
            name: tool.name,
            status: result.isError ? 'error' : 'ok',
            input: params ?? {},
            output: text,
          })
          return result as never
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          steps.push({ name: tool.name, status: 'error', input: params ?? {}, output: message })
          throw error
        }
      },
    }
    return wrapped
  }
  const requested = args.toolNames ?? [
    'read',
    ...(args.enableWrite ? ['write', 'edit'] : []),
  ]
  const tools: ToolDefinition[] = []
  const names: string[] = []
  const collector = new ChangeCollector()
  for (const name of requested) {
    if (name === 'read') {
      tools.push(record(createGrantedReadTool(args.grants, pi, args.coordination?.tracker)))
      names.push(name)
    } else if (name === 'write' && args.enableWrite) {
      tools.push(record(createGrantedWriteTool(args.grants, collector, pi, undefined, args.coordination)))
      names.push(name)
    } else if (name === 'edit' && args.enableWrite) {
      tools.push(record(createGrantedEditTool(args.grants, collector, pi, undefined, args.coordination)))
      names.push(name)
    } else if (name === 'bash') {
      tools.push(record(createGrantedBashTool(args.grants, pi)))
      names.push(name)
    }
  }
  for (const extra of args.extras ?? []) {
    tools.push(record(extra))
  }
  names.push(...(args.extraNames ?? []))
  return { tools, names, steps, executions: () => count, collector }
}

export async function openScriptedSession(args: {
  env: PiEnv
  projectDir: string
  sessionDir: string
  tools: ToolDefinition[]
  toolNames: string[]
  /** 覆盖默认系统提示（角色/子会话精简提示/项目规则）。 */
  systemPrompt?: string
}): Promise<pi.AgentSession> {
  mkdirSync(args.projectDir, { recursive: true })
  mkdirSync(args.sessionDir, { recursive: true })
  const sessionManager = pi.SessionManager.create(args.projectDir, args.sessionDir)
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: args.projectDir,
    agentDir: args.env.agentDir,
    settingsManager: args.env.settingsManager,
    appendSystemPrompt: [args.systemPrompt ?? args.env.systemPreamble],
    noContextFiles: true,
    noSkills: true,
  })
  await resourceLoader.reload()
  const created = await pi.createAgentSession({
    model: args.env.model,
    modelRuntime: args.env.modelRuntime,
    sessionManager,
    settingsManager: args.env.settingsManager,
    resourceLoader,
    cwd: args.projectDir,
    tools: args.toolNames,
    customTools: args.tools,
  })
  return created.session
}

export interface ChildRunRecord {
  childRunId: string
  sessionId: string
  startedAt: number
  finishedAt: number | null
  status: 'running' | 'done' | 'failed' | 'stopped'
  readOnly: boolean
  steps: OutcomeStepLike[]
  executions: number
  verification?: TurnOutcomeSummary['verification']
  /** 子会话最终文字输出（评测核对结论用）。 */
  text?: string
}

/**
 * 真实 Pi SDK 子会话运行时适配器：实现 DelegationRuntime，供 DelegationService 驱动。
 *
 * 每个子会话使用独立 Pi SessionManager + 真实产品工具；完成时把 run.finished
 * （含结构化 outcome）回传给 DelegationService.handleRunFinished，与生产消息流一致。
 */
export class OfflineDelegationRuntime implements DelegationRuntime {
  readonly runs = new Map<string, ChildRunRecord>()
  private readonly sessions = new Map<string, { session: pi.AgentSession; record: ChildRunRecord }>()
  private readonly timeouts = new Map<string, ReturnType<typeof setTimeout>>()
  private seq = 0
  private service: { handleRunFinished(event: {
    runId: string
    sessionId: string
    status: string
    text?: string
    outcome?: TurnOutcomeSummary
    changes?: Array<{ path: string }>
  }): void } | null = null
  /** 子会话工具中可观察到的最大并发执行数。 */
  maxConcurrent = 0
  private active = 0

  constructor(
    private readonly options: {
      env: PiEnv
      store: {
        getSession: (id: string) => { projectId: string; childWriteScope?: string } | undefined
      }
      getProjectRoot: (projectId: string) => string
      sessionRoot: string
      /** 额外在每个子会话注册的工具（如递归委派探针）。 */
      extraTools?: (childSessionId: string) => { tools: ToolDefinition[]; names: string[] }
      timeoutMs?: number
    },
  ) {
    this.coordinator = new FileWriteCoordinator()
  }

  /** 进程内共享文件写协调器（同文件并发测试）。 */
  readonly coordinator: FileWriteCoordinator

  attach(service: OfflineDelegationRuntime['service']): void {
    this.service = service
  }

  async startRun(input: {
    sessionId: string
    input: string
    grants?: Array<{ root: string; mode: string; source: string; grantedAt?: number }>
    context?: unknown
    rolePrompt?: string
    promptProfile?: 'default' | 'child'
    toolPolicy?: { allow?: string[]; deny?: string[] }
    commandAllowlist?: string[]
    verification?: string[]
  }): Promise<{ runId: string }> {
    const runId = `child-run-${++this.seq}`
    const session = this.options.store.getSession(input.sessionId)
    const projectRoot = session ? this.options.getProjectRoot(session.projectId) : this.options.sessionRoot
    const grants: WorkspaceGrant[] = (input.grants ?? []).map((grant) => ({
      root: grant.root,
      mode: grant.mode === 'read' ? 'read' : 'write',
      source: grant.source as WorkspaceGrant['source'],
      grantedAt: grant.grantedAt ?? Date.now(),
    }))
    const readOnly = session?.childWriteScope === 'readonly'
    const extras = this.options.extraTools?.(input.sessionId)
    const candidates = ['read', ...(readOnly ? [] : ['write', 'edit']), ...(readOnly ? [] : ['bash'])]
    const allow = input.toolPolicy?.allow ? new Set(input.toolPolicy.allow) : null
    const deny = new Set(input.toolPolicy?.deny ?? [])
    const requested = candidates.filter(
      (name) => (allow === null || allow.has(name)) && !deny.has(name),
    )
    const coordination = createFileCoordination(runId, this.coordinator)
    const toolset = buildRecordedTools({
      projectDir: projectRoot,
      grants,
      enableWrite: !readOnly,
      toolNames: requested,
      coordination,
      ...(extras ? { extras: extras.tools, extraNames: extras.names } : {}),
    })
    const toolNames = [...requested, ...(extras?.names ?? [])]
    const record: ChildRunRecord = {
      childRunId: runId,
      sessionId: input.sessionId,
      startedAt: Date.now(),
      finishedAt: null,
      status: 'running',
      readOnly,
      steps: toolset.steps,
      executions: 0,
    }
    this.runs.set(runId, record)
    this.active += 1
    this.maxConcurrent = Math.max(this.maxConcurrent, this.active)
    const context = input.context as import('@nioma/protocol').AgentContext | undefined
    const systemPrompt = buildSystemPreamble(
      context,
      'agent',
      false,
      input.rolePrompt,
      {
        ...(input.promptProfile ? { profile: input.promptProfile } : {}),
        toolNames: new Set(toolNames),
      },
    )
    void this.runChild(runId, input, toolset, projectRoot, grants, systemPrompt, toolNames)
    return { runId }
  }

  private async runChild(
    runId: string,
    input: { sessionId: string; input: string },
    toolset: RecordedToolset & { collector: ChangeCollector },
    projectRoot: string,
    grants: WorkspaceGrant[],
    systemPrompt: string,
    toolNames: string[],
  ): Promise<void> {
    const record = this.runs.get(runId)!
    let text = ''
    let status: 'done' | 'failed' | 'stopped' = 'done'
    try {
      const sessionDir = join(this.options.sessionRoot, 'runs', runId)
      const session = await openScriptedSession({
        env: this.options.env,
        projectDir: projectRoot,
        sessionDir,
        tools: toolset.tools,
        toolNames,
        systemPrompt,
      })
      this.sessions.set(runId, { session, record })
      if (record.status === 'stopped') {
        void session.abort()
      } else {
        const timeoutMs = this.options.timeoutMs ?? 30_000
        const timer = setTimeout(() => {
          if (record.status === 'running') {
            record.status = 'stopped'
            void session.abort()
          }
        }, timeoutMs)
        this.timeouts.set(runId, timer)
        await session.prompt(input.input)
        clearTimeout(timer)
        this.timeouts.delete(runId)
        if (record.status !== 'stopped') {
          const messages = session.messages
          const last = [...messages].reverse().find((message) => message.role === 'assistant')
          if (last) {
            const content = last.content
            text = Array.isArray(content)
              ? content.map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text: unknown }).text) : '')).join('')
              : ''
            const stopReason = (last as unknown as { stopReason?: string }).stopReason
            const errorMessage = (last as unknown as { errorMessage?: string }).errorMessage
            if (stopReason === 'error') {
              status = 'failed'
              text = errorMessage || text || '模型请求失败'
            }
          }
        }
      }
    } catch (error) {
      status = record.status === 'stopped' ? 'stopped' : 'failed'
      if (status !== 'stopped') {
        text = error instanceof Error ? error.message : String(error)
      }
    } finally {
      record.finishedAt = Date.now()
      record.executions = toolset.executions()
      if (record.status === 'running') record.status = status
      this.active -= 1
      this.sessions.delete(runId)
      const snapshot = await createAuthorizedEvidenceSnapshot({
        grants,
        cwd: projectRoot,
        paths: collectEvidenceProbePaths(toolset.steps),
      })
      const outcome = summarizeTurnOutcome(toolset.steps, {
        probe: snapshot.probe,
        cwd: projectRoot,
      })
      record.verification = outcome.verification
      record.text = text
      const changes = toolset.collector.finalize().map((change) => ({ path: change.path }))
      this.service?.handleRunFinished({
        runId,
        sessionId: input.sessionId,
        status: record.status,
        text,
        outcome,
        changes,
      })
    }
  }

  async cancelRun(runId: string): Promise<void> {
    const record = this.runs.get(runId)
    if (!record) return
    record.status = 'stopped'
    const timer = this.timeouts.get(runId)
    if (timer) {
      clearTimeout(timer)
      this.timeouts.delete(runId)
    }
    const entry = this.sessions.get(runId)
    if (entry) await entry.session.abort().catch(() => undefined)
  }
}

/** 供 L2 场景创建隔离项目/会话的轻量辅助。 */
export function makeTempProject(files: Record<string, string>): string {
  // macOS 上 /var 是指向 /private/var 的软链接：项目授权根已规范化为 real path，
  // 夹具 cwd 必须使用同一真实路径，否则写工具的字面授权检查会把临时项目判成越界。
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-r10-multi-')))
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

export function cleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

export function listDirSafe(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}
