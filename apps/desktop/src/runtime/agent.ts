import { startHangLog, tracePhase } from '../main/services/hang-log'
import { attachRuntimeBootstrap, type RuntimeProcessLike, type RuntimeSideChannel } from './transport'
import { loadPi } from '../main/services/pi-loader'
import { generalScriptTools } from '../main/services/general-script'
import {
  createEvalTracedStreamFunction,
  type EvalTraceControl,
} from '../main/services/eval-request-trace'
import { ToolLoop } from './tool-loop'
import {
  TurnBudgetTracker,
  parseTurnBudgetLimits,
  type TurnBudgetLimits,
} from './turn-budget'
import { ExecutionTimelineStore, type TimelineRunHandle } from './execution-timeline'
import { LiveUsage } from './live-usage'
import { createTurnBilling, estimateUsageCostCny } from './turn-billing'
import type { BashGovernance } from '../main/services/granted-bash'
import { currentWindowsShell } from '../main/services/windows-agent-shell'
import { UiPrefsStore } from '../main/services/ui-prefs-store'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createEncryptedFileStorage } from '../main/storage/protected-file-storage'
import {
  createHostRequest,
  createRuntimeResponse,
  DELEGATION_DEFAULT_TIMEOUT_MS,
  describeError,
  classifyRunError,
  withPreservedChangesNotice,
  MAX_DELIVERABLES,
  deriveHostDeliverables,
  mergeDeliverables,
  isRuntimeRequest,
  isRuntimeResponse,
  capturePolicyFromSettings,
  DEFAULT_EXECUTION_RECORD_SETTINGS,
  type AgentChannel,
  type ChangedFile,
  type AgentContext,
  type AgentGrant,
  type ExecutionCapturePolicy,
  type AgentToolPolicy,
  type ApprovalAnswer,
  type AskUserAnswer,
  type SessionMode,
  type SessionScope,
  type SessionToolMode,
  type HostMethod,
  type HostPayloadMap,
  type HostResultMap,
  type McpRunPlan,
  type PlanAnswer,
  type RuntimeEvent,
  type RuntimeAttachment,
  type RuntimeRequest,
  type RuntimeResponse,
  type IncompleteToolCall,
  type RunErrorInfo,
  type ToolStep,
  type TurnDeliverable,
  type SessionTaskItem,
  type TimelineRunDelta,
  type Usage,
  type WebSearchResult,
} from '@nioma/protocol'
import { CHANNEL_VENDORS, isProviderType } from '@nioma/protocol'
import { buildRunOptions } from './run-options'
import {
  buildSessionToolset,
  sessionToolFlags,
  shouldRegisterPlanTool,
  stripToolDeclarationsForFinalAnswer,
} from './tool-set'
import {
  buildChannelRunModel,
  buildProviderRegistration,
  registrationApiKey,
} from '../main/services/channel-model'
import type { AgentSession, ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent'
import { assertInsideGrant, markGrantRevoked, toReal, type WorkspaceGrant } from '../main/services/workspace'
import { getConfigDir, getPiAgentDir } from '../main/config-paths'
import { buildMcpRuntimePlan, type McpRuntimePlan } from '../main/services/mcp-plan'
import { compactToolInput, extractText, summarizeToolResult } from '../main/services/tool-events'
import { deriveToolExecutionFacts } from '../main/services/tool-execution-facts'
import { deriveToolVerificationEvidence } from '../main/services/tool-verification-evidence'
import { DsmlStreamFilter, stripDsmlBlocks, tidyStrippedText } from '../main/services/dsml-guard'
import { applyToolPipeline, createToolGuard } from '../main/services/tool-governance'
import { recoveryHintText } from '../main/services/tool-recovery'
import {
  buildRunErrorInfo,
  collectIncompleteToolCalls,
  finalizeInterruptedSteps,
  toolLoopRunError,
} from './run-error-helpers'
import { summarizeTurnOutcome } from '../main/services/completion-outcome'
import { collectEvidenceProbePaths, createAuthorizedEvidenceSnapshot } from '../main/services/file-evidence'
import { createFileCoordination } from '../main/services/file-coordination'
import { runAutomaticVerification, type VerificationOutcome } from '../main/services/turn-verification'
import { assertToolCoverage, buildToolAllowlist } from '../main/services/tool-catalog'

/**
 * 仅隔离测试（非打包 + 隔离 NIOMA_HOME + 显式环境变量）启用的确定性暂停钩子：
 * 用于真实 Electron 进程故障验收 R3/R7/R11。生产环境恒为 false，不改变工具行为。
 */
function crashFixtureHookEnabled(): boolean {
  return (
    process.env.NIOMA_E2E_RUNTIME_CRASH_HOOK === '1' &&
    typeof process.env.NIOMA_HOME === 'string' &&
    process.env.NIOMA_HOME.length > 0
  )
}

function pauseForCrashFixture(markerPath: string): Promise<never> {
  try {
    writeFileSync(markerPath, 'paused', 'utf8')
  } catch {
    // 标记文件写入失败时仍然保持暂停，由超时/进程终止收尾。
  }
  return new Promise<never>(() => undefined)
}
import {
  classifyRunOutcome,
  collectFinalText,
  collectThinking,
  subtractUsage,
  toUsage,
} from '../main/services/turn-summary'
import {
  buildSystemPreambleSections,
  buildTurnPromptParts,
  formatTaskContinuityReminder,
  formatFailureContinuityReminder,
} from '../main/services/prompt-context'
import { ToolFailureTracker } from '../main/services/tool-failure-tracker'
import {
  detectPrematureFinish,
  prematureContinueEnabled,
} from '../main/services/completion-guard'
import { summarizeTaskPlan } from '@nioma/protocol'
import type { PromptAssemblyBasis } from '../main/services/execution-timeline-analysis'
import { isInvalidCompactionSummaryError } from '../main/services/compaction-guard'
import { configureCompaction } from '../main/services/compaction-reserve'
import { compactionGovernor } from '../main/services/compaction-governor'
import { SkillStore } from '../main/services/skill-store'
import { createSkillTool, readSkillDirectoryResource } from '../main/services/granted-skill'
import { createWebSearchTool } from '../main/services/granted-web-search'
import { createPageTools, type PageCaller } from '../main/services/granted-page-tools'
import { createAskUserTool } from '../main/services/granted-ask-user'
import { createMemoryTools } from '../main/services/memory-tools'
import { collectDelegatedDeliverables } from '../main/services/delegation-deliverables'
import { createTodoTools } from '../main/services/todo-tools'
import { createTaskTools } from '../main/services/task-tools'
import { createPlanTool, type ProposedPlan } from '../main/services/plan-tools'
import { createPresentTool } from '../main/services/present-tools'
import { createEnvQueryTool } from '../main/services/env-query'
import {
  createDependencyScanTool,
  createDirectoryAccessTool,
  createProjectHandoffTool,
  createSystemOperationTool,
} from '../main/services/general-tools'
import { BackgroundJobs } from '../main/services/background-jobs'
import { createBackgroundJobTools } from '../main/services/background-job-tools'
import { PersistentShell } from '../main/services/persistent-shell'
import { createShellTools } from '../main/services/persistent-shell-tools'
import { createDelegationTools, validateDelegationOutcomes } from '../main/services/granted-delegation'
import { projectScopeToolPolicy } from '../main/services/child-session-policy'
import { ProcessRegistry, processRegistryPath } from '../main/services/process-registry'
import { appendAudit, configureAuditLogSink } from '../main/services/audit-log'
import { configureTerminalLogSink } from '../main/services/terminal-log'
import { PiTranscriptError } from '../main/storage/pi-session-encryption'
import {
  describeTranscriptError,
  forkPiTranscript,
  openPiTranscriptForCompact,
  openPiTranscriptForContext,
  openPiTranscriptRun,
  type PiTranscriptRunHandle,
  runtimePiTranscriptConfig,
} from './pi-transcript'

/**
 * Nioma owns its Pi runtime home. Pi's own `~/.pi/agent` holds the CLI's
 * settings, skills, crash log and `mcp.json`; letting the Agent process read it
 * would run servers the settings panel never showed and cannot switch off.
 * Set before Pi is loaded, so `getAgentDir()` (and therefore the MCP extension's
 * `mcp.json` lookup) resolves inside Nioma's config dir.
 */
if (!process.env.PI_CODING_AGENT_DIR) {
  process.env.PI_CODING_AGENT_DIR = getPiAgentDir()
}

/**
 * Round 22.2：严格评测隔离环境的零自动重试守卫。
 *
 * 只在隔离评测显式设置 NIOMA_EVAL_STRICT_RETRY=1 且存在隔离 NIOMA_HOME 时启用；
 * 普通 Nioma 用户会话不设置该变量，原有重试与恢复能力保持不变。
 */
const EVAL_RETRY_DIAGNOSTICS_FILE = 'eval-runtime-retry.json'
const EVAL_REQUEST_TRACE_FILE = 'eval-request-trace.jsonl'

function evalStrictRetryEnabled(): boolean {
  return (
    process.env.NIOMA_EVAL_STRICT_RETRY === '1' &&
    typeof process.env.NIOMA_HOME === 'string' &&
    process.env.NIOMA_HOME.length > 0
  )
}

interface EvalRuntimeRetryDiagnostics {
  version: number
  strict: boolean
  ok: boolean
  issues: string[]
  loaded: {
    enabled: boolean
    maxRetries: number
    providerMaxRetries: number | null
    baseDelayMs: number
    maxAgentDelayMs: number
    providerMaxRetryDelayMs: number
  }
  autoRetryStartEvents: number
  autoRetryEndEvents: number
  cacheWarmingMode: string
  sessionsVerified: number
  agentDir: string
  cwd: string
  verifiedAt: number
  refusal?: string
}

function evalRetryDiagnosticsPath(): string {
  return join(getConfigDir(), EVAL_RETRY_DIAGNOSTICS_FILE)
}

function readEvalRetryDiagnostics(): EvalRuntimeRetryDiagnostics | null {
  const file = evalRetryDiagnosticsPath()
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as EvalRuntimeRetryDiagnostics
    }
  } catch {
    // 损坏诊断文件按缺失处理，由本次写入覆盖。
  }
  return null
}

function writeEvalRetryDiagnostics(next: EvalRuntimeRetryDiagnostics): void {
  try {
    writeFileSync(evalRetryDiagnosticsPath(), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch {
    // 诊断写入失败不改变守卫决策（决策基于已读取的真实设置）。
  }
}

function updateEvalRetryDiagnostics(
  patch: (current: EvalRuntimeRetryDiagnostics | null) => EvalRuntimeRetryDiagnostics | null,
): void {
  const next = patch(readEvalRetryDiagnostics())
  if (next) writeEvalRetryDiagnostics(next)
}

function appendEvalTraceRecord(record: Record<string, unknown>): void {
  try {
    appendFileSync(join(getConfigDir(), EVAL_REQUEST_TRACE_FILE), `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // 追踪日志失败不影响模型链路。
  }
}

/**
 * 在创建 AgentSession 前，用 Pi SettingsManager 实际加载的值校验严格零重试策略。
 * 不一致时立即抛出，绝不带着可自动重试的运行时发起任何模型请求。
 */
interface PiSettingsRetryView {
  getRetrySettings(): { enabled: boolean; maxRetries: number; baseDelayMs: number; maxAgentDelayMs: number }
  getProviderRetrySettings(): { maxRetries?: number; maxRetryDelayMs: number }
  getCacheWarmingMode(): string
}

function verifyStrictEvalRetrySettings(
  settingsManager: PiSettingsRetryView,
  agentDir: string,
  cwd: string,
): void {
  const retry = settingsManager.getRetrySettings()
  const provider = settingsManager.getProviderRetrySettings()
  const issues: string[] = []
  if (retry.enabled !== false) issues.push(`retry.enabled=${String(retry.enabled)}（要求 false）`)
  if (retry.maxRetries !== 0) issues.push(`retry.maxRetries=${String(retry.maxRetries)}（要求 0）`)
  if (provider.maxRetries !== 0) {
    issues.push(`retry.provider.maxRetries=${String(provider.maxRetries)}（要求 0）`)
  }
  const cacheWarmingMode = settingsManager.getCacheWarmingMode()
  if (cacheWarmingMode !== 'off') {
    issues.push(`cacheWarming=${cacheWarmingMode}（要求 off）`)
  }
  const loaded = {
    enabled: retry.enabled,
    maxRetries: retry.maxRetries,
    providerMaxRetries: provider.maxRetries ?? null,
    baseDelayMs: retry.baseDelayMs,
    maxAgentDelayMs: retry.maxAgentDelayMs,
    providerMaxRetryDelayMs: provider.maxRetryDelayMs,
    cacheWarmingMode,
  }
  if (issues.length > 0) {
    const refusal = `EVAL_RETRY_POLICY_MISMATCH: 严格评测要求零自动重试，但 Pi SettingsManager 实际加载为 enabled=${retry.enabled} maxRetries=${retry.maxRetries} provider.maxRetries=${String(provider.maxRetries)}（${issues.join('；')}）；已在发起任何模型请求前拒绝执行`
    updateEvalRetryDiagnostics((current) => ({
      version: 1,
      strict: true,
      ok: false,
      issues,
      loaded,
      autoRetryStartEvents: current?.autoRetryStartEvents ?? 0,
      autoRetryEndEvents: current?.autoRetryEndEvents ?? 0,
      cacheWarmingMode,
      sessionsVerified: current?.sessionsVerified ?? 0,
      agentDir,
      cwd,
      verifiedAt: Date.now(),
      refusal,
    }))
    throw new Error(refusal)
  }
  updateEvalRetryDiagnostics((current) => ({
    version: 1,
    strict: true,
    ok: true,
    issues: [],
    loaded,
    autoRetryStartEvents: current?.autoRetryStartEvents ?? 0,
    autoRetryEndEvents: current?.autoRetryEndEvents ?? 0,
    cacheWarmingMode,
    sessionsVerified: (current?.sessionsVerified ?? 0) + 1,
    agentDir,
    cwd,
    verifiedAt: Date.now(),
  }))
}

interface ActiveRun {
  steer?: (text: string) => Promise<void>
  verification?: AbortController
  /** Null while the session is still being created (cold start). */
  session?: AgentSession
  cancelled: boolean
  /** Owning conversation; a session may only have one run in flight. */
  sessionId: string
  /** 显式生命周期：启动中 / 运行中 / 停止中。 */
  state: 'starting' | 'running' | 'stopping'
  /** 开发模式执行时间线句柄；仅 --nioma-inspect-prompts 时存在。 */
  timeline?: TimelineRunHandle
}

export interface AgentRunOptions {
  interactive?: boolean
  verification?: string[]
  grants: AgentGrant[]
  attachments?: RuntimeAttachment[]
  context?: AgentContext
  /** Chat mode runs with an empty tool allowlist (pure conversation). */
  mode?: SessionMode
  /** 会话范围：general 时只注册可限制权限的工具，不注册任意命令入口。 */
  scope?: SessionScope
  /** 通用会话的工具开关；off 等同于零工具（纯对话）。 */
  tools?: SessionToolMode
  /** 会话要求先交方案：write/edit 在 propose_plan 获批前不可用。 */
  planApproval?: boolean
  /** 本轮额外角色指令，追加进系统提示；缺省不注入。 */
  rolePrompt?: string
  /** 本轮工具策略；只做收窄，不扩权。 */
  toolPolicy?: AgentToolPolicy
  /** 系统提示档位：child 使用子 Agent 精简提示；缺省保持普通提示。 */
  promptProfile?: 'default' | 'child'
  /**
   * 本轮命令白名单：只放行清单里的 bash 命令（独立验收子会话用）。
   *
   * 启用时持久 shell 一并禁用：它整轮共享一个 shell 实例，命令不经 bash 的
   * 校验入口，留着就等于给白名单开了一道后门。
   */
  commandAllowlist?: string[]
  /** MCP servers this run may use; absent means none. */
  mcp?: McpRunPlan
  /** 本轮执行记录的采集策略（来自主进程设置）。 */
  executionRecord?: ExecutionCapturePolicy
  /** Branch position this turn continues from (see `startRun.piStartLeafId`). */
  piStartLeafId?: string | null
  /** Legacy branch position by user-message index. */
  piStartBeforeIndex?: number
  /** 本轮是“继续任务”恢复轮次（来源轮次 / 是否自动恢复）；仅用于标注。 */
  recovery?: { fromTurnId: string; auto?: boolean }
  /** 面向用户显示的输入（与模型提示词分离时使用）。 */
  visibleInput?: string
  /** 本轮执行预算感知限制（只用于提示模型收尾，不改变真实预算闸门）。 */
  turnBudget?: TurnBudgetLimits
}

const encryptedRuntimeLogRouting =
  process.env.NIOMA_ENCRYPTION_EXPERIMENT === '1' &&
  process.env.NIOMA_ENCRYPTION_EXPERIMENT_MODE === 'isolated-test'
if (encryptedRuntimeLogRouting) {
  configureAuditLogSink((entry) => {
    void requestHost('auditLog', { entry: entry as unknown as Record<string, unknown> }).catch(() => undefined)
  })
  configureTerminalLogSink((issue) => {
    void requestHost('terminalLog', { issue: issue as unknown as Record<string, unknown> }).catch(() => undefined)
  })
}

const ENCRYPTED_ATTACHMENT_PREFIX = '/__nioma_encrypted_attachments__/'
function parseEncryptedAttachmentPath(path: string): { sessionId: string; attachmentId: string } | null {
  if (!path.startsWith(ENCRYPTED_ATTACHMENT_PREFIX)) return null
  const rest = path.slice(ENCRYPTED_ATTACHMENT_PREFIX.length).split('/')
  if (rest.length < 2) return null
  const [sessionId, attachmentId] = rest
  if (!sessionId || !attachmentId) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(attachmentId)) return null
  return { sessionId, attachmentId }
}

let port: RuntimeSideChannel | null = null
const timelineStore = new ExecutionTimelineStore({
  onDelta: (delta) => emitExecutionRecord(delta),
})
compactionGovernor.setEvents({
  onRejected: ({ sessionKey, issue }) => {
    console.warn(`[AgentRuntime] compaction summary rejected (${issue}) session=${sessionKey}`)
  },
  onCircuitOpen: ({ sessionKey, skippedCalls }) => {
    console.warn(`[AgentRuntime] compaction summary circuit open, skipped=${skippedCalls} session=${sessionKey}`)
  },
})
/**
 * Runs currently executing, keyed by runId.
 *
 * More than one can be alive: a delegated child session runs in this same
 * process while its parent sits inside a tool call waiting for it. Everything
 * else that used to be global per run (spill dir, backups, process ledger) is
 * already keyed by runId/sessionId, so only the bookkeeping lived here.
 */
const runs = new Map<string, ActiveRun>()
/**
 * 后台作业：进程内存储，跨轮存活。应用退出（shutdown）时统一中止，
 * 不承诺重启后恢复——那需要独立守护进程与输出日志，不在首版范围内。
 */
const backgroundJobs = new BackgroundJobs()
/**
 * 持久 shell：一个会话一条，跨轮存活。应用退出时统一 dispose；
 * 与后台作业一样不跨重启恢复。
 */
const shells = new Map<string, PersistentShell>()
/** Sessions whose transcript is being rewritten by a manual compaction. */
const compacting = new Set<string>()
/**
 * Hard ceiling on concurrent runs. A desktop app has one foreground task plus a
 * handful of children; anything beyond this is a runaway loop, not throughput.
 */
const MAX_CONCURRENT_RUNS = 8

/** Pending reverse-RPC calls to the host (main process). */
const hostPending = new Map<
  string,
  {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout> | null
    timeline?: TimelineRunHandle
  }
>()
const HOST_REQUEST_TIMEOUT_MS = 45_000
const APPROVAL_TIMEOUT_MS = 120_000
/** 方案审批与 ask_user 同量级：读一遍计划需要时间，但不能无限等。 */
const PLAN_TIMEOUT_MS = 900_000
const ASK_USER_TIMEOUT_MS = 600_000

/** One ownership ledger per session; kept for app-exit cleanup. */
const registries = new Map<string, ProcessRegistry>()

function registryFor(sessionId: string): ProcessRegistry {
  const existing = registries.get(sessionId)
  if (existing) return existing

  const registry = new ProcessRegistry(
    processRegistryPath(join(getConfigDir(), 'processes'), sessionId),
  )
  registries.set(sessionId, registry)
  return registry
}

type PiModule = typeof import('@earendil-works/pi-coding-agent')

/** Provider id Nioma registers for the current channel inside Pi's runtime. */
const NIOMA_PROVIDER_ID = 'nioma'

/**
 * Headers a gateway needs on every request. OpenCode Go routes a conversation
 * by the `x-opencode-session` header, which Pi's own provider would have added;
 * Nioma registers its own provider, so it adds the header itself. The header
 * name comes from the vendor table so other gateways stay correct.
 */
function gatewayHeaders(channel: AgentChannel, sessionId: string): Record<string, string> {
  const header = isProviderType(channel.provider)
    ? CHANNEL_VENDORS[channel.provider].sessionHeader
    : undefined
  return header ? { [header]: sessionId } : {}
}

/**
 * Turn one saved channel into a model Pi can run.
 *
 * The channel owns the endpoint and transport: Nioma registers it as its own
 * provider so any OpenAI/Anthropic-compatible URL works, including the ones Pi
 * has no catalog entry for. Pi's built-in catalog still contributes the real
 * context window, cost, modality and per-model quirk flags when the
 * vendor+model happens to be known, which keeps the composer's context ring
 * honest and serves catalogued models the way Pi itself would.
 */
async function resolveModel(
  channel: AgentChannel,
  pi: PiModule,
  hasImages: boolean,
  sessionId: string,
) {
  const modelRuntime = await pi.ModelRuntime.create()
  // Metadata (window/cost/modality) comes from Pi's catalog. Some vendors use a
  // different catalog id than Nioma's vendor id, hence catalogProvider.
  const catalogProvider = isProviderType(channel.provider)
    ? (CHANNEL_VENDORS[channel.provider].catalogProvider ?? channel.provider)
    : undefined
  const known = catalogProvider
    ? modelRuntime.getModel(catalogProvider, channel.modelId)
    : undefined

  const model = buildChannelRunModel({
    channel,
    providerId: NIOMA_PROVIDER_ID,
    ...(known ? { known } : {}),
    hasImages,
  })

  // The registration mirrors Pi's provider config; the catalog passthrough
  // fields are validated by Pi itself, so only the call site needs the cast.
  modelRuntime.registerProvider(
    NIOMA_PROVIDER_ID,
    buildProviderRegistration(model, registrationApiKey(channel) || undefined, {
      headers: gatewayHeaders(channel, sessionId),
      ...(known ? { known } : {}),
    }) as unknown as Parameters<typeof modelRuntime.registerProvider>[1],
  )

  return { model, modelRuntime }
}

/**
 * Register this run's MCP servers with the MCP extension.
 *
 * Servers are registered (not written to `mcp.json`) so the exposure and the
 * server set can change per run: the session's choice decides both, and a
 * disabled server never gets a connection attempt. A rejected registration only
 * costs that one server — the extension loader would otherwise abort the whole
 * session.
 */
function createMcpRegistrar(plan: McpRuntimePlan): ExtensionFactory {
  return (extensionPi) => {
    for (const registration of plan.registrations) {
      try {
        extensionPi.registerMcpServer(
          registration.name,
          // Our shape mirrors Pi's `McpServerConfig`; the stdio/http union is
          // re-validated by Pi on registration.
          registration.config as unknown as Parameters<typeof extensionPi.registerMcpServer>[1],
        )
      } catch (error) {
        console.warn(
          `[AgentRuntime] MCP server "${registration.name}" was not registered:`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
  }
}

/**
 * Pi's resource loader owns the system prompt. Static Nioma framing goes in
 * as an appended section, so the kept transcript holds only real turns.
 *
 * It also owns the extensions, which is where MCP enters: the built-in MCP
 * extension connects the servers the registrar above announces, and nothing is
 * loaded at all when a run uses no MCP server.
 */
async function createContextLoader(
  pi: PiModule,
  cwd: string,
  preamble: string,
  mcp: McpRuntimePlan,
  /** 通用助手：不加载 cwd 向上的 AGENTS.md/CLAUDE.md 与 Pi 自带技能发现。 */
  isolate = false,
  inspect?: ExtensionFactory,
  /** Nioma 已注入的 NIOMA.md 原文：与 AGENTS.md 内容完全相同时不重复注入。 */
  niomaProjectInstructions = '',
) {
  const agentDir = pi.getAgentDir()
  const settingsManager = pi.SettingsManager.create(cwd, agentDir)
  if (evalStrictRetryEnabled()) {
    // 用 Pi 实际加载（全局 + 项目级合并）的值校验，而不是检查配置文件字面内容。
    verifyStrictEvalRetrySettings(settingsManager, agentDir, cwd)
  }

  const extensionFactories: ExtensionFactory[] = []
  if (mcp.registrations.length > 0) {
    extensionFactories.push(pi.createMcpExtension(), createMcpRegistrar(mcp))
    // Auto mode registers servers deferred: their tools stay out of the prompt
    // and become reachable only through `tool_search`, so the extension that
    // registers that tool has to be part of the run as well.
    if (mcp.needsToolSearch) extensionFactories.push(pi.createToolSearchExtension())
  }

  if (inspect) extensionFactories.push(inspect)
  const normalizedInstructions = niomaProjectInstructions.trim()
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    appendSystemPrompt: [preamble],
    // 通用助手的 cwd 在应用数据目录里，不该顺着 cwd 向上读任意目录的
    // AGENTS.md / CLAUDE.md，也不该让 Pi 自己发现 skills：技能目录由宿主
    // 按 scope 显式给（空的就不给）。
    ...(isolate ? { noContextFiles: true, noSkills: true } : {}),
    // Round 24：项目规则去重——完全相同的上下文文件只注入一次；内容与 Nioma
    // 已注入的 NIOMA.md 完全相同时不再由 Pi 重复注入（保留第一条路径说明）。
    ...(isolate
      ? {}
      : {
          agentsFilesOverride: (base: { agentsFiles: Array<{ path: string; content: string }> }) => {
            const seen = new Set<string>()
            const agentsFiles = base.agentsFiles.filter((file) => {
              const content = file.content.trim()
              if (!content) return false
              if (normalizedInstructions && content === normalizedInstructions) return false
              if (seen.has(content)) return false
              seen.add(content)
              return true
            })
            return { agentsFiles }
          },
        }),
    ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
  })
  await resourceLoader.reload()
  return { resourceLoader, settingsManager }
}

const INTERACTION_HOST_METHODS = new Set<HostMethod>([
  'approval',
  'askUser',
  'planApproval',
  'requestDirectoryGrant',
])

type TimelineInteractionKind = 'approval' | 'askUser' | 'planApproval' | 'directoryGrant' | 'other'

function interactionKindOf(method: HostMethod): TimelineInteractionKind {
  if (method === 'approval') return 'approval'
  if (method === 'askUser') return 'askUser'
  if (method === 'planApproval') return 'planApproval'
  if (method === 'requestDirectoryGrant') return 'directoryGrant'
  return 'other'
}

/** 找到交互所属的运行句柄：优先 payload.runId，其次同会话正在进行的一轮。 */
function timelineForInteraction(payload: unknown): TimelineRunHandle | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const record = payload as { runId?: unknown; sessionId?: unknown }
  if (typeof record.runId === 'string') {
    const run = runs.get(record.runId)
    if (run?.timeline) return run.timeline
  }
  if (typeof record.sessionId === 'string') {
    for (const run of runs.values()) {
      if (run.sessionId === record.sessionId && run.timeline) return run.timeline
    }
  }
  return undefined
}

function requestHost<M extends HostMethod>(
  method: M,
  payload: HostPayloadMap[M],
  timeoutMs: number = HOST_REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const currentPort = port
  if (!currentPort) return Promise.reject(new Error('Runtime port is not ready'))

  const id = randomUUID()
  const interaction = INTERACTION_HOST_METHODS.has(method) ? timelineForInteraction(payload) : undefined
  if (interaction) {
    try {
      interaction.interactionStart(id, interactionKindOf(method), payload, Date.now())
    } catch {
      // 时间线采集失败不能影响交互流程。
    }
  }
  return new Promise((resolve, reject) => {
    // timeoutMs <= 0 表示不设 runtime 本地定时器：交互类请求（审批 / 提问 / 方案）
    // 由主进程 broker 统一计时，排队未展示期间不消耗时间，runtime 不能按
    // 「发出时刻 + 超时」提前放弃，否则排在后面的请求会在展示前被误判超时。
    // 主进程 broker 对每条 pending 都保证最终结算（超时默认拒绝 / 取消 / 清理），
    // 这里不需要再叠一层会提前触发的兜底。
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            hostPending.delete(id)
            interaction?.interactionError(id, `等待交互超时（${method}）`, Date.now())
            reject(new Error(`Host request timed out: ${method}`))
          }, timeoutMs)
        : null
    hostPending.set(id, { resolve, reject, timer, ...(interaction ? { timeline: interaction } : {}) })
    currentPort.postMessage(createHostRequest(id, method, payload))
  })
}

function handleHostResponse(response: RuntimeResponse): void {
  const pending = hostPending.get(response.id)
  if (!pending) return
  hostPending.delete(response.id)
  if (pending.timer) clearTimeout(pending.timer)
  if (response.ok) {
    pending.timeline?.interactionEnd(response.id, response.result, Date.now())
    pending.resolve(response.result)
  } else {
    pending.timeline?.interactionError(
      response.id,
      response.error?.message ?? 'Host request failed',
      Date.now(),
    )
    pending.reject(new Error(response.error?.message ?? 'Host request failed'))
  }
}

/** Host methods whose scope is decided by the running session, not the model. */
type SessionBoundHostMethod =
  | 'memoryList'
  | 'memoryAdd'
  | 'memoryUpdate'
  | 'memoryRemove'
  | 'todoList'
  | 'todoAdd'
  | 'todoToggle'
  | 'todoRemove'
  | 'taskList'
  | 'taskPlan'
  | 'taskSetStatus'
  | 'taskClear'
  | 'pageOpen'
  | 'pageObserve'
  | 'pageAct'
  | 'pageExtract'
  | 'pageScreenshot'
  | 'pageFind'
  | 'pageWait'
  | 'pageEvaluate'
  | 'pageClose'
  | 'pageTabs'

/**
 * 按本轮工具策略收窄工具集合。
 *
 * 只减不加：策略是「从默认集合里去掉」，不是「另开一份白名单」。反过来做的话，
 * 一次错误的策略就能给会话发一个它本来不该有的工具，而调用方无从得知
 * 默认集合里本来就有什么。
 *
 * 与 Pi 的 tools 白名单是两个不同的层：这里筛的是**注册到 Pi 的**自定义工具，
 * 白名单是 Pi 侧能不能调用，两者叠加生效。
 */
/**
 * Session-bound host call: memory and todo tools never see a session id, so it
 * is injected here exactly once for every call.
 */
function callSessionHost<M extends SessionBoundHostMethod>(
  sessionId: string,
  method: M,
  payload: Omit<HostPayloadMap[M], 'sessionId'>,
): Promise<HostResultMap[M]> {
  const full = { sessionId, ...payload } as HostPayloadMap[M]
  return requestHost(method, full) as Promise<HostResultMap[M]>
}

/**
 * 页面工具的宿主调用器：每会话单例注入，模型无法指定会话。
 * 本地路径在 runtime 侧过 WorkspaceGrant（与 read 同一套授权，含 realpath），
 * 主进程只负责解析与注册目录 token —— 授权判定不留在 main。
 */
function buildPageCaller(sessionId: string, grants: WorkspaceGrant[]): PageCaller {
  return {
    open: (input) => {
      if (input.path) {
        const grantedPath = assertInsideGrant(input.path, grants).absolute
        return callSessionHost(sessionId, 'pageOpen', { path: grantedPath })
      }
      return callSessionHost(sessionId, 'pageOpen', { url: input.url, viewport: input.viewport })
    },
    observe: (maxElements) => callSessionHost(sessionId, 'pageObserve', { maxElements }),
    act: (input) => callSessionHost(sessionId, 'pageAct', input),
    extract: (input) => callSessionHost(sessionId, 'pageExtract', input),
    screenshot: () => callSessionHost(sessionId, 'pageScreenshot', {}),
    find: (query) => callSessionHost(sessionId, 'pageFind', query),
    waitFor: (condition, timeoutMs) => callSessionHost(sessionId, 'pageWait', { condition, timeoutMs }),
    evaluate: (script) => callSessionHost(sessionId, 'pageEvaluate', { script }),
    close: () => callSessionHost(sessionId, 'pageClose', {}),
    // 标签管理：多标签后 Agent 需要能列出来、切回去。
    tabs: () => callSessionHost(sessionId, 'pageTabs', { action: 'list' }),
    selectTab: (pageId) => callSessionHost(sessionId, 'pageTabs', { action: 'select', pageId }),
    closeTab: (pageId) => callSessionHost(sessionId, 'pageTabs', { action: 'close', pageId }),
  }
}

/** 从工具结果里取产出文件名；只接受单段相对路径，防止越权与路径穿越。 */
function readProducedFile(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null) return undefined
  const details = (result as { details?: unknown }).details
  if (typeof details !== 'object' || details === null) return undefined
  const file = (details as { file?: unknown }).file
  if (typeof file !== 'string' || !file.trim()) return undefined
  const normalized = file.trim()
  if (normalized.includes('..') || normalized.startsWith('/') || normalized.includes('\\')) {
    return undefined
  }
  return normalized
}

function respond(response: RuntimeResponse): void {
  port?.postMessage(response)
}

if (process.argv.includes('--nioma-hang-log')) startHangLog(__dirname, 'agent')

function emit(event: RuntimeEvent): void {
  if (event.type === 'run.finished') {
    tracePhase('finished.send', event.runId, {
      steps: event.steps?.length ?? 0, changes: event.changes?.length ?? 0,
      items: event.deliverables?.length ?? 0, textChars: event.text?.length ?? 0,
      thinkingChars: event.thinking?.length ?? 0,
    })
  }
  port?.postMessage(event)
  if (event.type === 'run.finished') tracePhase('finished.sent', event.runId)
}

/** 执行记录增量走独立消息类型，不进 RuntimeEvent、轮询队列或会话日志。 */
function emitExecutionRecord(delta: TimelineRunDelta): void {
  try {
    port?.postMessage({ kind: 'execution-record', delta })
  } catch {
    // 采集失败不影响正常对话。
  }
}

/** Snapshot Pi's per-run token totals separately from the live context size. */
function collectUsage(session: AgentSession): Usage | undefined {
  try {
    const stats = session.getSessionStats()
    const context = session.getContextUsage() ?? stats.contextUsage
    return toUsage(stats, context)
  } catch {
    // 统计只用于诊断：绝不因为读不到数字就把一轮成功变成失败。
    return undefined
  }
}

/**
 * 本轮消耗 = 结束快照 - 开跑前快照。
 *
 * 缺少基线（会话创建前就失败等）时退回结束快照：那时没有更早的累计值可扣，
 * 如实记录总比丢成 0 好；差值为负（回退分支后累计变小）时 subtractUsage 取 0。
 */
function collectTurnUsage(session: AgentSession, before: Usage | undefined): Usage | undefined {
  const after = collectUsage(session)
  if (!after) return undefined
  return before ? subtractUsage(before, after) : after
}

/**
 * Pi prefixes its compaction failures with an English reason
 * (`Auto-compaction failed: …`). The toast already carries the code and the
 * Chinese message, so the prefix is dropped and only the cause is kept.
 */
function stripCompactionPrefix(message: string): string {
  return message.replace(
    /^(?:Auto-compaction failed|Context overflow recovery failed|Compaction failed):\s*/,
    '',
  )
}

/** True when this session already owns a run in flight (its transcript is live). */
function hasRunForSession(sessionId: string): boolean {
  for (const run of runs.values()) {
    if (run.sessionId === sessionId) return true
  }
  return false
}

function fail(request: RuntimeRequest, code: string, message: string): void {
  respond(createRuntimeResponse(request.id, false, undefined, { code, message }))
}


async function runAgent(
  runId: string,
  sessionId: string,
  input: string,
  channel: AgentChannel,
  options: AgentRunOptions,
  startedAt: number,
): Promise<void> {
  let session: AgentSession | null = null
  let unsubscribe: (() => void) | null = null
  let evalTraceControl: EvalTraceControl | null = null
  let transcript: PiTranscriptRunHandle | null = null
  let transcriptFailure: PiTranscriptError | null = null
  let seq = 0
  let thinkingBuffer = ''
  // 本轮在会话消息里的起点：正常收尾与异常收尾都要用它限定范围，
  // 否则上一轮的回答会被回填成本轮文本（答非所问的根源）。
  let turnBaseline = 0
  // Pi leaf ids bracketing this turn. The end id is what a fork anchors on:
  // "copy up to turn N" is the transcript path ending at this entry.
  let piLeafIdBefore: string | undefined
  let piLeafId: string | undefined
  // 本轮开跑前的会话累计用量快照。Pi 的 stats 是会话累计值，不是单轮值；
  // 收尾时与结束快照相减，turn/end.usage 才是本轮真实消耗。
  let usageBefore: Usage | undefined
  let live: LiveUsage | undefined
  const billing = createTurnBilling(channel)
  // 执行时间线：按主进程下发的策略采集；开关关闭时返回无操作句柄。
  const timelineHandle = timelineStore.startRun({
    sessionId,
    runId,
    startedAt,
    input,
    channel: { provider: channel.provider, modelId: channel.modelId },
    ...(options.mode ? { mode: options.mode } : {}),
    ...(options.scope ? { scope: options.scope } : {}),
    ...(options.planApproval !== undefined ? { planApproval: options.planApproval } : {}),
    capture: options.executionRecord ?? capturePolicyFromSettings(DEFAULT_EXECUTION_RECORD_SETTINGS),
    attachments: (options.attachments ?? []).map((attachment) => ({
      name: attachment.name,
      kind: attachment.kind,
    })),
  }, channel.apiKey)
  const timeline = timelineHandle.enabled ? timelineHandle : undefined
  {
    const activeRun = runs.get(runId)
    if (activeRun) activeRun.timeline = timelineHandle
  }
  function turnUsage(current: AgentSession): Usage | undefined {
    const usage = collectTurnUsage(current, usageBefore)
    if (usage) {
      usage.billing = billing.resolve(usage) ?? null
      Object.assign(usage, live?.breakdown())
    }
    return usage
  }
  const timings: import('@nioma/protocol').ModelTiming[] = []

  // One measurement point for both the success and failure paths, so a failed
  // turn still reports how long it ran instead of showing an empty footer.
  const timing = (): { startedAt: number; finishedAt: number; durationMs: number } => {
    const finishedAt = Date.now()
    return { startedAt, finishedAt, durationMs: Math.max(0, finishedAt - startedAt) }
  }

  const grants: WorkspaceGrant[] = options.grants.map((grant) => ({
    root: grant.root,
    mode: grant.mode,
    source: grant.source ?? 'project',
    grantedAt: Date.now(),
  }))
  // 纵深防御：项目会话不得在没有任何项目/工作区授权的情况下启动（跨安装恢复后
  // 工作区必须先在当前安装重新绑定/授权；通用助手使用自己的 general-workspace）。
  if (
    options.mode === 'agent' &&
    options.scope !== 'general' &&
    !options.grants.some((grant) => grant.source === 'project')
  ) {
    throw new Error('WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，拒绝启动项目会话')
  }

  // 本轮用户消息的组装结果（上下文分段 + 当前输入），请求钩子捕获时用它做来源归因。
  const generatedRoot = options.grants.find(
    (grant) => grant.source === 'session-attachment' && grant.mode === 'write',
  )?.root
  const turnParts = buildTurnPromptParts(
    options.context,
    input,
    options.mode,
    options.attachments ?? [],
    generatedRoot,
  )
  const promptBasis: PromptAssemblyBasis = {
    preambleParts: [],
    turnParts,
    piSystemKnown: false,
    agentRole: options.promptProfile === 'child' ? 'child' : 'main',
  }

  // 通用助手（未绑定项目）与「工具关闭」都在这里定型：注册哪些工具、提示词
  // 说什么，都以这两个布尔量为准，避免提示词与实际注册结果各说一套。
  // 历史纯对话（mode=chat）与显式关闭工具（tools=off）都保持零工具语义；
  // 通用助手工具开启时保留内置浏览器页面工具，但不注册任意命令入口。
  const { general: generalSession, toolsOff } = sessionToolFlags(options)
  // 异常收尾也要保留已完成步骤/文件改动（此前 catch 分支只报状态，会丢失事实）。
  let activeCollector: { finalize(): ChangedFile[] } | null = null
  let activeSteps: Map<string, ToolStep> | null = null

  try {
    const pi = await loadPi()
    const { createAgentSession } = pi
    const { createGrantedReadTool, createGrantedGrepTool, createGrantedFindTool } = await import(
      '../main/services/granted-tools'
    )
    const { createGrantedBashTool, authorizeCommand } = await import('../main/services/granted-bash')
    const { createWebFetchTool } = await import('../main/services/web-fetch')
    const { ChangeCollector, createGrantedWriteTool, createGrantedEditTool } = await import(
      '../main/services/granted-write-tools'
    )
    const typebox = await import('typebox')
    const { resolveChangeBackupStore } = await import('../main/storage/change-backup')
    const changeBackupStore = resolveChangeBackupStore({
      env: process.env,
      configDir: getConfigDir(),
    })
    const collector = new ChangeCollector(
      join(getConfigDir(), 'backups', runId),
      { sessionId, runId },
      { backupStore: changeBackupStore },
    )
    // 并发文件写入保护：本 run 独立观察记录 + 进程内共享协调器（按规范化路径串行化）。
    const fileCoordination = createFileCoordination(runId)
    // 技能目录由宿主按会话解析（全局启用 ∪ 项目引用 ∪ 对话指定）随 context 传入；
    // 运行时只按名读取宿主给定的 location，不再自行扫描磁盘。这里留一个
    // SkillStore 实例仅用于使用统计记账（source+name）。
    const skillUsage = new SkillStore()
    // 运行计划注入的插件技能与技能库技能共用 skill 工具：插件技能的资源在
    // 插件目录内按 location 解析，库内技能继续走 SkillStore。
    const skillCatalog = options.context?.skills ?? []
    const readSkillResource = (name: string, resource: string): string => {
      const meta = skillCatalog.find((item) => item.name === name)
      if (meta?.source === 'plugin') return readSkillDirectoryResource(meta.location, resource)
      return skillUsage.loadResource(name, resource)
    }
    const steps = new Map<string, ToolStep>()
    activeCollector = collector
    activeSteps = steps
    const registry = registryFor(sessionId)

    // Context governance: oversized outputs spill to disk (readable via a
    // system read-grant), and consecutive identical calls get a reminder.
    // 加密实验模式：spill 落在加密实验根目录并复用统一受保护存储加密，
    // 模型 read 工具经虚拟拦截解密读取，不产生明文临时文件。
    const transcriptEnc = runtimePiTranscriptConfig()
    const encryptedSpill =
      transcriptEnc.mode === 'encrypted' && transcriptEnc.provider ? transcriptEnc : null
    const spillDirRoot = encryptedSpill
      ? join(transcriptEnc.rootDir, 'spill')
      : join(getConfigDir(), 'spill')
    const spillStorage = encryptedSpill
      ? createEncryptedFileStorage({
          rootDir: transcriptEnc.rootDir,
          dir: spillDirRoot,
          provider: encryptedSpill.provider!,
          purpose: 'context-spill',
        })
      : null
    const spillRoot = join(spillDirRoot, runId)
    const spillRelative = (path: string): string | null => {
      const rel = relative(spillDirRoot, resolve(path))
      if (!rel || rel.startsWith('..') || rel.startsWith(sep) || rel.startsWith('/') || isAbsolute(rel)) {
        return null
      }
      return rel.split(sep).join('/')
    }
    const spillWriter = spillStorage
      ? (path: string, text: string): void => {
          const rel = spillRelative(path)
          if (!rel) throw new Error('spill 路径越界')
          spillStorage.writeText(rel, text)
        }
      : undefined
    const readGrants: WorkspaceGrant[] = [
      ...grants,
      { root: toReal(spillRoot), mode: 'read', source: 'system', grantedAt: Date.now() },
    ]

    const promptImages = (options.attachments ?? [])
      .filter((attachment) => attachment.kind === 'image' && attachment.data)
      .map((attachment) => ({
        type: 'image' as const,
        data: attachment.data as string,
        mimeType: attachment.mimeType,
      }))

    const { model, modelRuntime } = await resolveModel(
      channel,
      pi,
      promptImages.length > 0,
      sessionId,
    )

    // 读类工具（read / grep / find）可以进引用目录；写类与 bash 不行：
    // `assertInsideGrant` 只看前缀不看 mode，把只读引用交给 bash 等于允许
    // 在外部目录里 rm / git checkout，只读语义就失效了。
    // 方案门禁：本轮已批准的计划 id。空值表示还没有任何方案获批，
    // 此时 write/edit 会被 `withPlanGate` 拦下并提示先提交方案。
    let approvedPlanId: string | undefined
    // 本轮模型声明的交付物：只记账，不参与工具执行。宿主负责与改动对账。
    const deliverables: TurnDeliverable[] = []
    // 子 Agent 回传的真实改动（来自 delegate_* 工具结果中的 delivery.changedFiles）。
    const childDeliverables: TurnDeliverable[] = []
    // 只有宿主要求方案时才拦：用户选了“本会话不用再问”后，宿主以
    // planApproval=false 起跑，这里就不加包装，避免永远拦住写入。
    // 正在执行的 bash 命令 id：命令结束后清空，避免迟到的输出被归到上一条。
    let bashCommandId: string | undefined
    // 持久 shell 同理；它整轮共享一个 shell 实例，命令 id 每轮重建。
    let shellCommandId: string | undefined
    const winShell = process.platform === 'win32' && !toolsOff && !generalSession && grants.length
      ? currentWindowsShell(new UiPrefsStore().get().terminalShell?.win32, () => pi.getShellConfig().shell)
      : undefined
    const governance: BashGovernance = {
      sessionId,
      runId,
      registry,
      audit: appendAudit,
      // 执行记录镜像：命令开始 / 输出 / 结束。前台 bash 与后台作业共用同一个
      // bash 工具，所以两条路径都会出现在同一份执行记录里，不需要各接一次。
      // 命令 id 跟着单次执行走（onCommandStart 返回、回调显式传回）：后台作业
      // 挂起期间会有别的命令执行，共享变量会被覆盖或清空，结束事件必须归对
      // 记录，否则外部停止后这条记录会永远停在「执行中」。
      onCommandStart: (command) => {
        bashCommandId = `cmd-${randomUUID().slice(0, 12)}`
        emit({
          kind: 'event',
          type: 'shell.command.start',
          runId,
          sessionId,
          commandId: bashCommandId,
          command,
          source: 'bash',
          startedAt: Date.now(),
        })
        return bashCommandId
      },
      onCommandOutput: (chunk, commandId) => {
        emit({
          kind: 'event',
          type: 'shell.output',
          runId,
          sessionId,
          chunk,
          ...((commandId ?? bashCommandId) ? { commandId: commandId ?? bashCommandId } : {}),
        })
      },
      onCommandEnd: (info, commandId) => {
        const id = commandId ?? bashCommandId
        if (commandId === undefined) bashCommandId = undefined
        if (!id) return
        emit({
          kind: 'event',
          type: 'shell.command.end',
          runId,
          sessionId,
          commandId: id,
          exitCode: info.exitCode,
          status: info.timedOut ? 'timeout' : info.failed
            ? 'failed'
            : info.cancelled
              ? 'cancelled'
              : info.exitCode === 0
                ? 'ok'
                : 'failed',
          endedAt: Date.now(),
        })
      },
      approve: async ({ command, cwd, assessment, preview, writeScope }) => {
        // A write-scope request is a write grant, not a command-risk verdict,
        // so it carries its own signature (the directory, or the exact files
        // when the directory is a protected one) and lets the session
        // allowlist remember "this path was approved before".
        if (writeScope) {
          const answer = await requestHost(
            'approval',
            {
              sessionId,
              runId,
              toolName: 'bash',
              command,
              cwd,
              signature: `write-scope:${writeScope.literalsOnly ? writeScope.blocked.join(',') : writeScope.root}`,
              rule: {
                id: 'sandbox-write-scope',
                title: '写入授权目录之外',
                reason: writeScope.literalsOnly
                  ? `命令需要写入 ${writeScope.blocked.join('、')}，该位置属于系统目录，只授权这几个文件。`
                  : `命令需要写入 ${writeScope.root}，该目录不在当前授权范围内。`,
              },
              preview,
              timeoutMs: APPROVAL_TIMEOUT_MS,
            },
            0,
          )
          return answer as ApprovalAnswer
        }

        if (!assessment) return { decision: 'deny', source: 'user' }
        const primary = assessment.primary
        if (!primary) return { decision: 'deny', source: 'user' }

        const answer = await requestHost(
          'approval',
          {
            sessionId,
            runId,
            toolName: 'bash',
            command,
            cwd,
            signature: assessment.signature,
            rule: primary.rule,
            preview,
            timeoutMs: APPROVAL_TIMEOUT_MS,
          },
          0,
        )
        return answer as ApprovalAnswer
      },
    }
    // 写入前复核（B1.1）：裁决在主进程按最新项目登记表做出，所以「目录先获
    // 写授权、之后才被导入为项目」也会在落盘前被拒；宿主不可达或应答不完整时
    // 按不能证明安全处理——拒绍，不放行。
    const writeGuard = async (
      paths: readonly string[],
      operation: import('@nioma/protocol').ProtectedWriteOperation,
    ): Promise<void> => {
      const result = (await requestHost('projectWriteCheck', { sessionId, operation, paths: [...paths] })) as {
        allowed?: boolean
        message?: string
      } | null
      if (result && result.allowed === true) return
      throw new Error(
        result?.message ?? describeError('PROJECT_PROTECTED', paths.join('、')),
      )
    }
    // 第十八轮：运行时镜像本次运行内建立/访问的任务计划（来自本轮 task_* 工具的
    // 结构化结果），用于压缩后的任务连续性提醒与受控提前结束续跑。
    // 初始为空：上一轮遗留计划不进入本轮上下文提醒（避免污染新的独立问题）；
    // 跨轮计划仍由系统提示中的会话步骤计划呈现。
    let taskSnapshot: SessionTaskItem[] = []
    // 第十九轮：追踪未解决工具失败（同名工具后续成功则视为已恢复），在每次
    // 模型请求（含多次压缩后）作为有界上下文提醒附加，避免压缩摘要丢失错误证据。
    // 第二十轮 P0：按「工具名 + 调用目标」键控。同名工具操作不同目标时，
    // 后一次成功不能清除另一个目标尚未解决的失败（如 edit A 失败后 edit B 成功）。
    const unresolvedToolFailures = new ToolFailureTracker(8)
    const prematureContinueBudget = prematureContinueEnabled() ? 1 : 0
    let prematureReminderPending: string | undefined
    // 第二十三轮：执行预算感知。只读环境变量/显式选项，不修改真实请求预算；
    // 未配置时不注入任何提示，普通会话行为保持不变。
    const turnBudget = new TurnBudgetTracker(
      options.turnBudget ?? parseTurnBudgetLimits(process.env),
    )
    const baseTools = [
      createGrantedReadTool(readGrants, pi, fileCoordination.tracker, {
        readFile: async (path) => {
          if (spillStorage) {
            const rel = spillRelative(path)
            if (rel) return Buffer.from(spillStorage.readText(rel), 'utf8')
          }
          const virtual = parseEncryptedAttachmentPath(path)
          if (!virtual) return null
          const result = await requestHost('attachmentRead', virtual)
          const payload = result as { data?: unknown }
          if (typeof payload?.data !== 'string') throw new Error('附件读取失败')
          return Buffer.from(payload.data, 'base64')
        },
        access: async (path) => {
          if (spillStorage) {
            const rel = spillRelative(path)
            if (rel) {
              try {
                return spillStorage.exists(rel)
              } catch {
                return false
              }
            }
          }
          const virtual = parseEncryptedAttachmentPath(path)
          if (!virtual) return null
          await requestHost('attachmentRead', virtual)
          return true
        },
      }),
      createGrantedGrepTool(readGrants, pi),
      createGrantedFindTool(readGrants, pi),
      createGrantedWriteTool(grants, collector, pi, writeGuard, fileCoordination),
      createGrantedEditTool(grants, collector, pi, writeGuard, fileCoordination),
      createGrantedBashTool(grants, pi, governance, options.commandAllowlist, winShell),
      createAskUserTool(pi, typebox, {
        ask: async (questions) => {
          const answer = (await requestHost(
            'askUser',
            { sessionId, runId, questions, timeoutMs: ASK_USER_TIMEOUT_MS },
            0,
          )) as AskUserAnswer
          // Pass the source through: the tool has to tell "user answered",
          // "user skipped" and "user was away" apart.
          return {
            answers: Array.isArray(answer?.answers) ? answer.answers : [],
            ...(answer?.source ? { source: answer.source } : {}),
          }
        },
      }),
      createSkillTool(
        skillCatalog,
        (source, name) => skillUsage.recordUsage(source, name),
        pi,
        typebox,
        readSkillResource,
      ),
      createWebFetchTool(pi, typebox),
      createWebSearchTool(pi, typebox, async (query, maxResults) => {
        const result = await requestHost('webSearch', { query, maxResults })
        return Array.isArray(result) ? (result as WebSearchResult[]) : []
      }),
      // 通用助手的结构化环境查询：固定探测项与固定参数，不接受任意命令。
      ...(generalSession ? [createEnvQueryTool(pi, typebox)] : []),
      ...(generalSession && !options.commandAllowlist ? generalScriptTools(pi, typebox, grants) : []),
      // 通用助手的受控能力：申请临时目录授权（模型只能发起请求）、受控系统操作
      // （固定参数 + 审批）、依赖清单只读解析。三者都经宿主执行，模型拿不到
      // 任何直接权限；工具关闭（toolsOff）时整组不注册。
      ...(generalSession
        ? [
            createDirectoryAccessTool(pi, typebox, {
              request: async (input) => {
                const result = (await requestHost(
                  'requestDirectoryGrant',
                  { sessionId, runId, ...input },
                  // 等待用户确认：比宿主超时多留一点余量，让宿主先答。
                  200_000,
                )) as {
                  decision: 'approved' | 'denied' | 'cancelled' | 'timeout'
                  grants: import('@nioma/protocol').DirectoryGrantInfo[]
                  message?: string
                }
                return result
              },
            }),
            createSystemOperationTool(pi, typebox, {
              run: async (input) => {
                const result = (await requestHost(
                  'systemOperation',
                  { sessionId, runId, ...input },
                  // 安装可能很久：宿主内部有超时与停止，这里只留 RPC 余量。
                  900_000,
                )) as import('@nioma/protocol').SystemOperationResult
                return result
              },
            }),
            createDependencyScanTool(pi, typebox, {
              run: async (input) => {
                const result = (await requestHost(
                  'dependencyScan',
                  { sessionId, runId, ...input },
                  120_000,
                )) as import('@nioma/protocol').DependencyScanResult
                return result
              },
            }),
            createProjectHandoffTool(pi, typebox, {
              run: async (input) => {
                const result = (await requestHost(
                  'projectHandoff',
                  { sessionId, ...input },
                  30_000,
                )) as import('@nioma/protocol').ProjectHandoffRecordResult
                return result
              },
            }),
          ]
        : []),
      // 页面能力：浏览器只能在主进程，工具这里只做校验与格式化，
      // 会话归属由 callSessionHost 注入，模型拿不到 sessionId。
      ...createPageTools(pi, typebox, buildPageCaller(sessionId, readGrants)) as ToolDefinition[],
      // Long-term memory and the project checklist live in the host, exactly
      // like the panel does; these tools are the Agent's only honest way in.
      ...createMemoryTools(pi, typebox, {
        // runId 由运行时闭包注入（模型工具参数看不到它）：主进程按这一轮推导的
        // 写入上限决定可写作用域，模型不能伪造，也不能跨轮残留。
        call: <M extends SessionBoundHostMethod>(
          method: M,
          payload: Omit<HostPayloadMap[M], 'sessionId'>,
        ) =>
          callSessionHost(sessionId, method, {
            ...payload,
            ...(method.startsWith('memory') ? { runId } : {}),
          } as Omit<HostPayloadMap[M], 'sessionId'>),
      }),
      ...createTodoTools(pi, typebox, {
        call: <M extends SessionBoundHostMethod>(
          method: M,
          payload: Omit<HostPayloadMap[M], 'sessionId'>,
        ) => callSessionHost(sessionId, method, payload),
      }),
      // 会话任务进度：与输入框上方的步骤 chip 是同一份数据，作用域是本会话。
      ...createTaskTools(pi, typebox, {
        call: <M extends SessionBoundHostMethod>(
          method: M,
          payload: Omit<HostPayloadMap[M], 'sessionId'>,
        ) => {
          // 第十八轮：计划绑定当前运行与用户目标；taskList 标记本轮访问了该计划。
          const bound = { ...payload } as Record<string, unknown>
          if (method === 'taskPlan') {
            bound.runId = runId
            bound.goal = input.slice(0, 2000)
          } else if (method === 'taskSetStatus') {
            bound.runId = runId
            bound.turnId = runId
          } else if (method === 'taskList') {
            // 只读查看不接管：宿主仅在 mode='resume' / resumeFrom 时绑定本轮。
            bound.runId = runId
            if (payload && (payload as { mode?: unknown }).mode === 'resume') bound.mode = 'resume'
            if (payload && typeof (payload as { resumeFrom?: unknown }).resumeFrom === 'string') {
              bound.mode = 'resume'
              bound.goal = input.slice(0, 2000)
            }
          } else if (method === 'taskClear') {
            bound.runId = runId
          }
          const pending = callSessionHost(
            sessionId,
            method,
            bound as Omit<HostPayloadMap[M], 'sessionId'>,
          )
          // 运行时镜像最新计划（含本轮通过 task_plan/status 的更新），用于上下文连续性
          // 提醒与（仅隔离测试启用的）有界提前结束续跑。
          if (
            method === 'taskPlan' ||
            (method === 'taskList' && (bound.mode === 'resume' || typeof bound.resumeFrom === 'string'))
          ) {
            return pending.then((response) => {
              // 恢复被拒绝（跨项目/子会话/目标已有计划）时 items 为空，绝不能把
              // 本轮快照清空，也不能把拒绝当作已接管。
              const resume = (response as { resume?: { ok?: unknown } }).resume
              if (resume && resume.ok === false) return response
              const items = (response as { items?: unknown }).items
              if (Array.isArray(items)) taskSnapshot = items as typeof taskSnapshot
              return response
            }) as typeof pending
          }
          if (method === 'taskSetStatus') {
            return pending.then((response) => {
              const items = (response as { items?: unknown }).items
              if (Array.isArray(items)) taskSnapshot = items as typeof taskSnapshot
              return response
            }) as typeof pending
          }
          if (method === 'taskClear') {
            return pending.then((response) => {
              taskSnapshot = []
              return response
            }) as typeof pending
          }
          return pending
        },
      }),
      // 子会话派发：真正的子会话由宿主创建并运行，这里只阻塞等结果。
      // 多等一分钟，让宿主的超时先到、能如实报"超时并已中止"而不是丢一个
      // RPC 超时给模型。
      ...createDelegationTools(pi, typebox, {
        delegate: async (items) => {
          const response = await requestHost(
            'delegateAgents',
            { sessionId, runId, items },
            DELEGATION_DEFAULT_TIMEOUT_MS + 60_000,
          )
          const results = (response as { results?: unknown } | null)?.results
          return validateDelegationOutcomes(results, items.length)
        },
      }),
      // 方案审批：改文件前先把“要做什么”交给用户点头。批准结果只影响本轮，
      // 用户下一次发消息时重新征询（除非选了“本会话不用再问”）。
      // 未启用方案审批时完全不暴露该工具：避免模型把一轮请求浪费在必然被跳过的方案上。
      ...(shouldRegisterPlanTool({
        mode: options.mode,
        scope: options.scope,
        tools: options.tools,
        planApproval: options.planApproval,
      })
        ? [
            createPlanTool(pi, typebox, {
              required: () => options.planApproval === true,
              request: async (plan: ProposedPlan) => {
                const answer = (await requestHost(
                  'planApproval',
                  { sessionId, runId, ...plan, timeoutMs: PLAN_TIMEOUT_MS },
                  0,
                )) as PlanAnswer
                return answer ?? { decision: 'reject', source: 'cancelled' }
              },
              onApproved: (planId) => {
                approvedPlanId = planId
              },
            }),
          ]
        : []),
      // 交付声明：不写文件，只把“这次交付了什么”记进本轮记录。
      createPresentTool(pi, typebox, {
        onPresent: (items) => {
          for (const item of items) {
            const existing = deliverables.find((entry) => entry.path === item.path)
            if (existing) {
              existing.note = item.note
              continue
            }
            if (deliverables.length >= MAX_DELIVERABLES) break
            deliverables.push(item)
          }
          return deliverables.map((item) => ({ ...item }))
        },
      }),
    ]

    // 只读项目工作区：项目根只有 read 授权时必须同时移除写类与命令类工具。
    // 光给 `mode: 'read'` 的 grant 不够：`assertInsideGrant` 只看路径前缀不看 mode，
    // bash/terminal 可以在只读目录里直接写入；这里按最终工具策略统一拦下。
    const effectiveToolPolicy = projectScopeToolPolicy(grants, options.toolPolicy)

    // 先完成全部工具注册（含后台作业、持久 shell），再统一做最终权限过滤。
    // 通用会话不注册禁止的 Shell / 后台作业工具；即使未来有工具在过滤后被追加，
    // 也会在这里的最终过滤里被拦下。
    const toolset = buildSessionToolset(
      {
        base: baseTools,
        background: (bashTool) =>
          createBackgroundJobTools(pi, typebox, {
          store: backgroundJobs,
          sessionId,
          newId: () => `job-${randomUUID().slice(0, 8)}`,
          run: async (command, signal, onChunk) => {
            // Pi 的 bash 以“累计快照 + 节流”回调输出，所以只追加新增的后缀；
            // 快照变短（截断/重排）时重置游标，避免把旧内容重复写进作业。
            let seen = 0
            const outcome = await bashTool.execute(
              `bg-${randomUUID().slice(0, 8)}`,
              { command } as never,
              signal,
              (update) => {
                const text = extractText(update?.content)
                if (!text) return
                if (text.length > seen) {
                  onChunk(text.slice(seen))
                  seen = text.length
                } else if (text.length < seen) {
                  seen = text.length
                }
              },
              undefined as never,
            )
            if (outcome.isError) {
              throw new Error(extractText(outcome.content) || '命令执行失败')
            }
            // The settled snapshot may hold a wider window than the last
            // throttled update; append whatever the stream had not delivered.
            const finalText = extractText(outcome.content)
            if (finalText.length > seen) onChunk(finalText.slice(seen))
          },
        }),
        shell: () =>
          createShellTools(pi, typebox, {
        context: { shell: winShell?.label ?? 'bash', sessionId, runId },
        authorize: winShell ? (command, cwd) => authorizeCommand(command, cwd, grants,
          governance, winShell.kind === 'powershell') : undefined,
        root: () => options.grants[0]?.root ?? '.',
        // 命令边界由工具自己报：shell 实例跨轮复用，不能把监听器存在实例上。
        onCommandStart: (command) => {
          shellCommandId = `cmd-${randomUUID().slice(0, 12)}`
          emit({
            kind: 'event',
            type: 'shell.command.start',
            runId,
            sessionId,
            commandId: shellCommandId,
            command,
            source: 'shell',
            startedAt: Date.now(),
          })
        },
        onCommandEnd: (info) => {
          const commandId = shellCommandId
          shellCommandId = undefined
          if (!commandId) return
          emit({
            kind: 'event',
            type: 'shell.command.end',
            runId,
            sessionId,
            commandId,
            exitCode: info.exitCode,
            status: info.failed
              ? 'failed'
              : info.timedOut
                ? 'timeout'
                : info.cancelled
                  ? 'cancelled'
                  : info.exitCode === 0
                    ? 'ok'
                    : 'failed',
            endedAt: Date.now(),
            ...(info.cwd ? { cwd: info.cwd } : {}),
          })
        },
        shell: () => {
          // 每轮绑定一次：shell 实例跨轮复用，但展示事件要带当轮的 runId。
          const listener = (chunk: string): void => {
            emit({
              kind: 'event',
              type: 'shell.output',
              runId,
              sessionId,
              chunk,
              ...(shellCommandId ? { commandId: shellCommandId } : {}),
            })
          }
          const existing = shells.get(sessionId)
          if (existing && existing.matchesShell(winShell?.file)) {
            existing.setOutputListener(listener)
            return existing
          }
          existing?.dispose()
          if (winShell?.kind === 'unavailable') throw new Error(winShell.label)
          const shell = new PersistentShell({
            shellFile: winShell?.file,
            powershell: winShell?.kind === 'powershell',
            root: options.grants[0]?.root ?? '.',
            writeRoots: options.grants
              .filter((grant) => grant.mode === 'write')
              .map((grant) => toReal(grant.root)),
            allowedRoots: options.grants.map((grant) => toReal(grant.root)),
            // pi 已经在这里加载好了；由它解析 shell 路径，persistent-shell
            // 自己不去静态加载 pi。
            resolveShell: () => pi.getShellConfig().shell,
          })
          shell.setOutputListener(listener)
          shells.set(sessionId, shell)
          return shell
        },
      }),
      },
      {
        mode: options.mode,
        scope: options.scope,
        tools: options.tools,
        toolPolicy: effectiveToolPolicy,
        commandAllowlist: options.commandAllowlist,
      },
    )
    const effectiveTools = toolset.effective

    // Resume this conversation's Pi transcript so earlier turns stay in
    // context; the static Nioma framing rides the system prompt instead of
    // being re-sent inside every user turn.
    const cwd = options.grants[0]?.root ?? '.'
    // 明文模式：与既有文件型 transcript 行为一致；隔离加密实验模式：由内存
    // SessionManager + Nioma 加密追加存储接管（不写明文 JSONL）。
    const opened = openPiTranscriptRun({ pi, sessionId, cwd })
    transcript = opened
    const sessionManager = opened.manager
    // A rewound conversation continues from the recorded branch point instead of
    // the transcript's last entry; a normal turn leaves the leaf alone.
    if (options.piStartBeforeIndex !== undefined) {
      applyContinueLeaf(
        sessionManager as unknown as PiSessionTree,
        resolveContinueLeaf(sessionManager as unknown as PiSessionTree, {
          beforeIndex: options.piStartBeforeIndex,
        }),
      )
    } else if (options.piStartLeafId !== undefined) {
      applyContinueLeaf(sessionManager as unknown as PiSessionTree, options.piStartLeafId)
    }
    piLeafIdBefore = sessionManager.getLeafId() ?? undefined
    // 应用异常退出后可能留下未配对的工具调用：只在上下文补一条“结果未知且未
    // 自动重试”的合成 toolResult，绝不重放有副作用的工具，也不改写已有历史。
    const toolRecovery = opened.recoverUnfinishedTools()
    if (toolRecovery.syntheticResults > 0) {
      console.warn(
        `[AgentRuntime] 恢复未完成的工具调用 ${toolRecovery.syntheticResults} 个（未自动重试）：` +
          toolRecovery.calls.map((call) => `${call.name}#${call.id}`).join(', '),
      )
    }
    if (opened.failure) throw opened.failure
    // 不变量：方案门禁开启时，解锁门禁的 propose_plan 必须对模型可见。
    // 门禁在 applyToolPipeline 里套在 write/edit 上，而工具可见性由白名单
    // 过滤决定——两者来源不同，白名单漏掉 propose_plan 的症状是子会话
    // 反复收到 PLAN_REQUIRED 却没有任何解锁途径（真实故障：计划 JSON 的
    // allowedTools 不含它）。这里启动即报错，不静默跑一个注定卡死的会话。
    if (
      !toolsOff &&
      options.planApproval === true &&
      effectiveTools.some((tool) => tool.name === 'write' || tool.name === 'edit')
    ) {
      const visible = new Set(effectiveTools.map((tool) => tool.name))
      if (!visible.has('propose_plan')) {
        throw new Error(
          'planApproval 开启但工具白名单过滤掉了 propose_plan，write/edit 将被门禁拦住且无法解锁。' +
            '检查本次运行的 toolPolicy.allow（子会话场景见 child-session-policy 的 withPlanGateTools）。',
        )
      }
    }
    const mcp = buildMcpRuntimePlan(toolsOff ? undefined : options.mcp)
    const preambleSections = buildSystemPreambleSections(
      options.context,
      options.mode,
      options.planApproval === true,
      options.rolePrompt,
      {
        scope: options.scope,
        tools: options.tools,
        ...(options.promptProfile ? { profile: options.promptProfile } : {}),
        toolNames: new Set(effectiveTools.map((tool) => tool.name)),
      },
    )
    const shellNote = winShell?.kind === 'powershell'
      ? '\nWindows：bash、bash_background、shell_run 工具实际使用 ' + winShell.label +
        '，请使用 PowerShell 语法，避免 && 和 Bash 命令。可用 Get-Command mvn.cmd 和 mvn.cmd -v 检查 Maven。'
      : winShell ? '\nWindows 命令环境：' + winShell.label : ''
    if (shellNote) {
      preambleSections.push({ category: 'nioma_base', label: 'Windows 命令环境', text: shellNote })
    }
    promptBasis.preambleParts = preambleSections
    const preamble = preambleSections.map((section) => section.text).join('\n\n')
    const loop = new ToolLoop(input)
    let compactionActive = false
    timeline?.setModelContext(model.contextWindow)
    const { resourceLoader, settingsManager } = await createContextLoader(
      pi,
      cwd,
      preamble,
      mcp,
      generalSession,
      extension => {
        extension.on('context', event => {
          const messages = loop.context(event.messages)
          const extras: string[] = []
          if (prematureReminderPending) {
            extras.push(prematureReminderPending)
            prematureReminderPending = undefined
          }
          const continuity = formatTaskContinuityReminder(taskSnapshot)
          if (continuity) extras.push(continuity)
          const failureReminder = formatFailureContinuityReminder(unresolvedToolFailures.entries())
          if (failureReminder) extras.push(failureReminder)
          const budgetReminder = turnBudget.formatReminder()
          if (budgetReminder) extras.push(budgetReminder)
          if (extras.length === 0) return { messages }
          // 附加到最后一条用户消息而不是新增消息：保持「最后一条用户消息」仍是
          // 用户原话（含原始需求标记），不累积消息条数；只在发往模型的上下文生效，
          // 不写入会话历史，也不当作系统指令。
          const extraText = extras.join('\n\n')
          let userIndex = -1
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (messages[i]?.role === 'user') {
              userIndex = i
              break
            }
          }
          if (userIndex < 0) return { messages }
          return {
            messages: messages.map((message, index) => {
              if (index !== userIndex) return message
              const content = (message as { content?: unknown }).content
              if (typeof content === 'string') {
                return { ...message, content: `${content}\n\n${extraText}` } as never
              }
              if (Array.isArray(content)) {
                return {
                  ...message,
                  content: [...content, { type: 'text', text: extraText }],
                } as never
              }
              return message
            }),
          }
        })
        // 稳定工具失败语义（第十七轮 P0）：参数校验失败、工具名不存在等在 Pi 进入
        // 工具 execute 前就返回的错误绕过 custom tool guard，这里在 tool_result 统一
        // 追回简洁结构化恢复建议（已有 [恢复建议] 的不重复追加）。
        extension.on('tool_result', (event) => {
          try {
            const text = extractText(event.content ?? [])
            // 只清除「同一工具 + 同一目标」的失败；同名工具其他目标的失败证据保留。
            unresolvedToolFailures.apply({
              toolName: event.toolName,
              input: event.input,
              isError: event.isError,
              message: text,
            })
            if (!event.isError) return undefined
            if (text.includes('[恢复建议]')) return undefined
            const hint = recoveryHintText(event.toolName, text, { input: event.input })
            return { content: [...(event.content ?? []), { type: 'text' as const, text: hint }] }
          } catch {
            return undefined
          }
        })
        // 参数校验失败/工具名不存在等 Pi 在进入工具 execute 前直接返回的错误不经过
        // afterToolCall，这里在最终 toolResult 消息写入上下文前补充简洁恢复建议，
        // 保证模型收到可执行错误语义（已有 [恢复建议] 的不重复追加）。
        extension.on('message_end', (event) => {
          const message = event.message as unknown as {
            role?: string
            isError?: boolean
            toolName?: string
            content?: unknown
          }
          if (message?.role !== 'toolResult' || message.isError !== true) return undefined
          try {
            const content = Array.isArray(message.content) ? message.content : []
            const text = extractText(content as never)
            if (text.includes('[恢复建议]')) return undefined
            const hint = recoveryHintText(message.toolName ?? '', text)
            return {
              message: {
                ...(message as object),
                content: [...content, { type: 'text' as const, text: hint }],
              } as never,
            }
          } catch {
            return undefined
          }
        })
        // 预算感知始终注册（不依赖 --nioma-inspect-prompts 的时间线开关）：
        // 按实际发出的 Provider 请求计数（含压缩摘要请求），与外部预算闸门一致。
        // 当预算只够最后一次请求时，直接移除工具声明，保证模型产出最终答复而不是
        // 为了 present 或额外验证再发起会被预算闸门拦截的后续请求。
        extension.on('before_provider_request', event => {
          const snapshot = turnBudget.snapshot()
          const withholdTools = turnBudget.shouldWithholdToolsForNextRequest()
          if (evalTraceControl) {
            evalTraceControl.requestHints = {
              finalAnswerOnly: snapshot.phase === 'final-answer-only',
              toolsWithheld: withholdTools,
              remainingRequests: snapshot.remainingRequests,
            }
          }
          turnBudget.onRequestStarted()
          if (!withholdTools) return undefined
          return stripToolDeclarationsForFinalAnswer(event.payload)
        })
        if (!timeline) return
        extension.on('before_agent_start', event => {
          try {
            const systemOptions = event.systemPromptOptions
            promptBasis.piSystemKnown = true
            promptBasis.contextFiles = (systemOptions.contextFiles ?? []).map(file => ({
              path: file.path,
              content: file.content,
            }))
            promptBasis.skillNames = (systemOptions.skills ?? []).map(skill => skill.name)
            if (systemOptions.sections && Object.keys(systemOptions.sections).length > 0) {
              promptBasis.customSections = { ...systemOptions.sections }
            }
          } catch {
            // 时间线采集失败不能影响正常对话。
          }
        })
        extension.on('before_provider_request', event => {
          try {
            // 压缩摘要请求由 Pi 直接在会话外完成，没有 message_end 响应可配对；
            // 记录在压缩事件里，不影响按轮次编号的模型请求列表。
            if (compactionActive) return
            timeline.captureRequest(event.payload, channel.apiKey, promptBasis)
          } catch {
            // 时间线采集失败不能影响正常对话。
          }
        })
        extension.on('after_provider_response', event => {
          try {
            timeline.httpResponse(event.status, Date.now())
          } catch {
            // ignore
          }
        })
      },
      options.context?.projectInstructions ?? '',
    )
    timeline?.contextBuilt({
      toolNames: effectiveTools.map(tool => tool.name),
      skillNames: (options.context?.skills ?? []).map(skill => skill.name),
      memoryCount: options.context?.memory?.length ?? 0,
      todoCount: options.context?.todos?.length ?? 0,
      taskCount: options.context?.tasks?.length ?? 0,
      hasProjectInstructions: Boolean(options.context?.projectInstructions?.trim()),
      pluginCount: options.context?.pluginConfigs?.length ?? 0,
      ...(options.context?.sessionFiles
        ? { contextFiles: options.context.sessionFiles.map(file => file.path) }
        : {}),
      toolsOff,
      ...(options.mcp ? { mcpMode: options.mcp.mode } : {}),
      preambleChars: preamble.length,
      turnContextChars: turnParts.context.reduce((sum, part) => sum + part.text.length, 0),
    })

    const customTools = (() => {
      const piped = applyToolPipeline(effectiveTools, {
        spillRoot,
        ...(spillWriter ? { spillWriter } : {}),
        planApproval: options.planApproval === true,
        approvedPlan: () => approvedPlanId,
        guard: createToolGuard(
          effectiveTools.some(tool => tool.name === 'task_set_status') &&
          effectiveTools.some(tool => tool.name === 'task_list')
            ? options.context?.tasks ?? []
            : undefined,
        ),
      })
      if (!crashFixtureHookEnabled()) return piped
      // R3：模型已返回 tool_calls、具体工具尚未执行前的确定性暂停点（仅隔离测试）。
      // 命中测试夹具标记时写入暂停标记并保持挂起，不产生任何工具副作用。
      const markerRoot = options.grants[0]?.root ?? '.'
      return piped.map((tool): ToolDefinition => ({
        ...tool,
        async execute(toolCallId, args, signal, onUpdate, ctx) {
          let argsText = ''
          try {
            argsText = JSON.stringify(args ?? {})
          } catch {
            argsText = ''
          }
          if (argsText.includes('R16_TOOL_PREP_PAUSE')) {
            return pauseForCrashFixture(join(markerRoot, '.nioma-r17-tool-prep-paused'))
          }
          return tool.execute(toolCallId, args, signal, onUpdate, ctx)
        },
      }))
    })()
    configureCompaction(settingsManager, model)
    const created = await createAgentSession({
      model,
      modelRuntime,
      sessionManager,
      resourceLoader,
      settingsManager,
      cwd,
      // 显式白名单：只有下面注册的自定义工具可以运行。没有这一条，Pi 会启用
      // 它自己的 read/bash/edit/write，绕过 WorkspaceGrant 检查。纯对话模式为空。
      //
      // 白名单由 rawTools 派生，不再手写第二份清单：漏项的症状是「模型完全
      // 看不到某个工具」且没有任何报错，靠人记很容易出错。
      tools:
        toolsOff
          ? []
          : buildToolAllowlist(
              (() => {
                // 覆盖校验看的是**注册**集合，不是过滤后的集合：白名单收窄
                // 不应该把「某个工具没注册」这个错误掩盖成「本轮不需要」。
                // 通用助手刻意只注册一个子集，不适用这份完整清单。
                if (!generalSession) {
                  assertToolCoverage(
                    toolset.registered.map((tool) => tool.name),
                    { planApproval: options.planApproval === true },
                  )
                }
                return effectiveTools.map((tool) => tool.name)
              })(),
              // `mcp__` entries make Pi filter MCP tools by this allowlist, so
              // only the chosen servers' tools are reachable (auto mode adds
              // `tool_search`, which loads deferred tools on demand).
              [...mcp.toolEntries].sort((a, b) => a.localeCompare(b, 'en')),
            ),
      customTools,
    })

    session = created.session
    // 加密会话记录：订阅会话事件，在微任务中增量同步新增 entries（不重写历史）。
    transcript?.attachSession(session)
    // 在 Pi 已持久化本批所有结果后停止，不中断并行工具，也不额外发起模型请求。
    let remainingPrematureBudget = prematureContinueBudget
    const finishTurn = session.agent.finishTurn
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finishTurn?.(turn, signal)
      if (!signal?.aborted) loop.observe(turn)
      if (loop.stopped) return { action: 'end' }
      if (decision?.action === 'end') return decision
      // 第十八轮 P0：默认关闭的有界提前结束续跑（仅隔离测试开关启用，最多 1 次）。
      // 只依据结构化计划证据；用户停止/取消/循环治理终止时不续跑，不额外修改需求。
      if (
        remainingPrematureBudget > 0 &&
        !signal?.aborted &&
        !runs.get(runId)?.cancelled &&
        !compactionActive
      ) {
        try {
          const list = (await callSessionHost(sessionId, 'taskList', {})) as {
            items?: SessionTaskItem[]
          }
          if (Array.isArray(list.items)) taskSnapshot = list.items
          const summary = summarizeTaskPlan(taskSnapshot)
          const finding = detectPrematureFinish({ status: 'done', taskPlan: summary })
          if (finding.premature && finding.reminder) {
            remainingPrematureBudget -= 1
            prematureReminderPending = finding.reminder
            return { action: 'continue' }
          }
        } catch {
          // 查询失败不影响正常结束流程。
        }
      }
      return decision ?? undefined
    }
    // 摘要模型返回空/脚手架内容时，Pi 默认仍会提交压缩记录。这里在摘要响应
    // 进入 SDK 的 appendCompaction 之前校验；无效则保持原活动历史不变。
    // 跨 AgentSession 的失败治理：状态按逻辑会话 ID 保存在 governor 中。
    session.agent.streamFunction = compactionGovernor.wrap(sessionId, session.agent.streamFunction, 'auto')
    if (evalStrictRetryEnabled()) {
      const isChild = options.promptProfile === 'child'
      evalTraceControl = {
        sessionId,
        agentId: isChild ? sessionId : 'main',
        ownership: isChild ? 'child' : 'main',
        runId,
        strictZeroRetry: true,
        traceFile: join(getConfigDir(), EVAL_REQUEST_TRACE_FILE),
      }
      session.agent.streamFunction = createEvalTracedStreamFunction(
        session.agent.streamFunction as unknown as Parameters<typeof createEvalTracedStreamFunction>[0],
        evalTraceControl,
      ) as unknown as typeof session.agent.streamFunction
    }
    const active = runs.get(runId)
    if (active) {
      active.session = session
      active.state = active.cancelled ? 'stopping' : 'running'
    }
    turnBaseline = session.messages.length
    // 必须在 prompt 之前取基线；compaction 也可能产生用量，基线越早越完整。
    usageBefore = collectUsage(session)
    void billing.loadCurrency()
    const initialTokens = usageBefore?.context?.tokens || Math.ceil(session.systemPrompt.length / 4)
    const meter = new LiveUsage(model.contextWindow, initialTokens, usage => {
      emit({ kind: 'event', type: 'run.usage', runId, sessionId, usage })
    })
    live = meter

    // The host owns the extension lifecycle: `session_start` — the event that
    // makes the MCP extension read its registry and connect this run's servers —
    // only fires when the host binds the extensions. Runs without extensions
    // stay unbound, so nothing about a plain agent/chat turn changes.
    if (timeline || mcp.registrations.length > 0) {
      await created.session.bindExtensions({
        mode: 'print',
        onError: (failure) => {
          console.warn(
            `[AgentRuntime] extension ${failure.extensionPath} failed on ${failure.event}:`,
            failure.error,
          )
        },
      })
    }

    // Chat mode registers no tools, yet the model still leaks its native
    // tool-call markup (DSML) probabilistically on action-shaped prompts.
    // Prompt copy manages the tendency; this filter is the hard boundary.
    const dsmlFilter = toolsOff ? new DsmlStreamFilter() : null

    // Pi 每次模型调用前都会发 turn_start，包括工具返回后的下一次调用。
    let started: number | undefined
    let first: number | undefined
    const toolArgsById = new Map<string, unknown>()
    // 结果汇总需要的原始工具参数（step.input 为界面/日志做了 compact，会丢失
    // edit 的 oldText/newText、write 的 content、bash 的 cwd 等恢复证据；
    // 这里只在进程内保留到本轮结束用于 summarizeTurnOutcome，不进入日志/事件）。
    const outcomeArgsById = new Map<string, unknown>()
    const outcomeInputTools = new Set(['edit', 'write', 'read', 'bash', 'shell_run'])
    unsubscribe = session.subscribe((event) => {
      if (evalTraceControl && event.type === 'auto_retry_start') {
        evalTraceControl.autoRetryPending = true
        updateEvalRetryDiagnostics((current) =>
          current ? { ...current, autoRetryStartEvents: current.autoRetryStartEvents + 1 } : null,
        )
        appendEvalTraceRecord({
          type: 'auto-retry-event',
          at: Date.now(),
          phase: 'start',
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
        })
      }
      if (evalTraceControl && event.type === 'auto_retry_end') {
        updateEvalRetryDiagnostics((current) =>
          current ? { ...current, autoRetryEndEvents: current.autoRetryEndEvents + 1 } : null,
        )
        appendEvalTraceRecord({
          type: 'auto-retry-event',
          at: Date.now(),
          phase: 'end',
          attempt: event.attempt,
          success: event.success,
        })
      }
      if (event.type === 'message_end') {
        const message = event.message
        if (message.role === 'assistant') meter.finish(message)
        if (message.role === 'user' || message.role === 'toolResult') {
          meter.append(pi.estimateTokens(message), message.role === 'toolResult')
        }
      }
      if (event.type === 'message_update') {
        const part = event.assistantMessageEvent
        if (part.type === 'text_delta' || part.type === 'thinking_delta' || part.type === 'toolcall_delta') {
          meter.delta(part.type, part.delta.length, performance.now())
          if (part.delta) {
            const at = Date.now()
            if (part.type === 'thinking_delta') timeline?.thinkingDelta(part.delta, at)
            else timeline?.markFirstToken(at)
          }
        }
      }
      if (event.type === 'turn_start') {
        meter.start()
        started = performance.now()
        first = undefined
      } else if (event.type === 'message_update' && first === undefined) {
        const part = event.assistantMessageEvent
        if ((part.type === 'text_delta' || part.type === 'thinking_delta' ||
          part.type === 'toolcall_delta') && part.delta) first = performance.now()
      } else if (event.type === 'message_end' && event.message.role === 'assistant') {
        const assistant = event.message
        const { stopReason, usage } = assistant
        if (stopReason === 'stop') tracePhase('model.stop', runId)
        turnBudget.onUsage(
          usage
            ? {
                input: usage.input,
                output: usage.output,
                cacheRead: usage.cacheRead,
                cacheWrite: usage.cacheWrite,
                reasoning: usage.reasoning,
                costCny: estimateUsageCostCny({
                  modelId: assistant.model,
                  input: usage.input ?? 0,
                  cacheRead: usage.cacheRead ?? 0,
                  cacheWrite: usage.cacheWrite ?? 0,
                  output: usage.output ?? 0,
                }),
              }
            : usage,
        )
        billing.record(usage, assistant.timestamp)
        if (started !== undefined && first !== undefined &&
          stopReason !== 'error' && stopReason !== 'aborted') {
          timings.push({
            firstTokenMs: first - started,
            durationMs: performance.now() - started,
            output: usage.output,
          })
        }
        started = undefined
        try {
          let text = ''
          let thinking = ''
          const toolCalls: Array<{ id: string; name: string; arguments: unknown }> = []
          for (const part of assistant.content) {
            if (part.type === 'text') text += part.text
            else if (part.type === 'thinking') {
              if (!part.redacted && part.thinking) thinking += part.thinking
            } else if (part.type === 'toolCall') {
              toolCalls.push({ id: part.id, name: part.name, arguments: part.arguments })
            }
          }
          timeline?.completeResponse(
            {
              text,
              thinking,
              toolCalls,
              ...(stopReason ? { stopReason } : {}),
              ...(assistant.errorMessage ? { errorMessage: assistant.errorMessage } : {}),
              usage,
              provider: assistant.provider,
              model: assistant.model,
              ...(assistant.responseModel ? { responseModel: assistant.responseModel } : {}),
              ...(assistant.responseId ? { responseId: assistant.responseId } : {}),
              ...(assistant.durationMs !== undefined ? { durationMs: assistant.durationMs } : {}),
            },
            Date.now(),
          )
        } catch {
          // 时间线采集失败不影响主流程。
        }
      }
      // Automatic compaction only: the manual button runs through
      // compactSession(), which has its own session and reports its own
      // `context.compacted`. Pi pauses the run here to summarize, so the
      // renderer needs both edges to show (and lock) the compaction state.
      if (event.type === 'compaction_start') {
        compactionActive = true
        timeline?.compactionStart(event.reason, Date.now())
        emit({ kind: 'event', type: 'context.compacting', runId, sessionId, reason: event.reason })
        return
      }

      if (event.type === 'compaction_end') {
        compactionActive = false
        const result = event.result
        const compactOk = result !== undefined && !event.aborted && !event.errorMessage
        if (result?.estimatedTokensAfter != null && !event.aborted && !event.errorMessage) {
          meter.compact(result.estimatedTokensAfter)
        }
        try {
          timeline?.compactionEnd(
            {
              ok: compactOk,
              auto: true,
              reason: event.reason,
              ...(event.aborted ? { aborted: true } : {}),
              ...(event.errorMessage ? { error: stripCompactionPrefix(event.errorMessage) } : {}),
              ...(result
                ? { tokensBefore: result.tokensBefore, tokensAfter: result.estimatedTokensAfter, summary: result.summary }
                : {}),
              ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
            },
            Date.now(),
          )
        } catch {
          // ignore
        }
        emit({
          kind: 'event',
          type: 'context.compacted',
          runId,
          sessionId,
          ok: result !== undefined && !event.aborted && !event.errorMessage,
          auto: true,
          reason: event.reason,
          ...(event.aborted ? { aborted: true } : {}),
          ...(event.errorMessage
            ? (() => {
                const detail = stripCompactionPrefix(event.errorMessage)
                const circuitOpen = /circuit open/i.test(detail)
                return {
                  error: describeError(
                    circuitOpen
                      ? 'COMPACT_CIRCUIT_OPEN'
                      : isInvalidCompactionSummaryError(detail)
                        ? 'COMPACT_SUMMARY_INVALID'
                        : 'COMPACT_FAILED',
                    /circuit open|Compaction summary/i.test(detail) ? undefined : detail,
                  ),
                }
              })()
            : {}),
          ...(result
            ? { tokensBefore: result.tokensBefore, tokensAfter: result.estimatedTokensAfter }
            : {}),
          ...(model.contextWindow > 0 ? { contextWindow: model.contextWindow } : {}),
        })
        return
      }

      if (event.type === 'auto_retry_start') {
        timeline?.retryStart(
          {
            attempt: event.attempt,
            maxAttempts: event.maxAttempts,
            delayMs: event.delayMs,
            errorMessage: event.errorMessage,
          },
          Date.now(),
        )
        // 把 Pi SDK 的自动重试桥接为主进程运行进度事件（不引入第二套重试）。
        emit({
          kind: 'event',
          type: 'run.retry',
          runId,
          sessionId,
          phase: 'start',
          attempt: event.attempt,
          maxAttempts: event.maxAttempts,
          delayMs: event.delayMs,
          errorMessage: event.errorMessage,
        })
      }
      if (event.type === 'auto_retry_end') {
        timeline?.retryEnd(
          {
            success: event.success,
            attempt: event.attempt,
            ...(event.finalError ? { finalError: event.finalError } : {}),
          },
          Date.now(),
        )
        emit({
          kind: 'event',
          type: 'run.retry',
          runId,
          sessionId,
          phase: 'end',
          attempt: event.attempt,
          success: event.success,
          ...(event.finalError ? { finalError: event.finalError } : {}),
        })
      }

      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        const rawDelta = event.assistantMessageEvent.delta
        // Swallowed markup yields empty deltas; skip them instead of shipping
        // no-op events over the wire.
        const text = dsmlFilter ? dsmlFilter.push(rawDelta) : rawDelta
        if (!text) return
        emit({
          kind: 'event',
          type: 'run.delta',
          runId,
          sessionId,
          seq: seq++,
          delta: { type: 'text', text },
        })
        return
      }

      // Reasoning arrives ahead of (and between) answer segments. It rides the
      // same sequence counter as text so the renderer can keep arrival order,
      // and is buffered here so a run that never exposes its blocks in the
      // transcript still reports what the user actually saw streaming.
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'thinking_delta') {
        const text = event.assistantMessageEvent.delta
        if (!text) return
        thinkingBuffer += text
        emit({
          kind: 'event',
          type: 'run.delta',
          runId,
          sessionId,
          seq: seq++,
          delta: { type: 'thinking', text },
        })
        return
      }

      if (event.type === 'tool_execution_start') {
        const step: ToolStep = {
          id: event.toolCallId,
          name: event.toolName,
          input: compactToolInput(event.toolName, event.args),
          status: 'running',
        }
        steps.set(step.id, step)
        toolArgsById.set(event.toolCallId, event.args)
        if (outcomeInputTools.has(event.toolName)) {
          outcomeArgsById.set(event.toolCallId, event.args)
        }
        timeline?.toolStart(event.toolCallId, event.toolName, event.args, Date.now())
        emit({ kind: 'event', type: 'run.tool', runId, sessionId, step })
        return
      }

      if (event.type === 'tool_execution_end') {
        const previous = steps.get(event.toolCallId)
        // 工具可在 details.file 里声明产出文件（目前是 page_screenshot）；
        // 只认字符串，其他形状一律忽略，不让渲染层拿到不可信路径。
        const producedFile = readProducedFile(event.result)
        // 第五轮 P1：命令类工具的可信结构化执行事实（退出码 / 超时 / 取消）。
        const execution = deriveToolExecutionFacts(event.toolName, event.result)
        // Round 23.7：在命令摘要截断/输出截断前提取结构化验证证据（不保存原始命令或脚本正文）。
        const verification = deriveToolVerificationEvidence({
          toolName: event.toolName,
          args: toolArgsById.get(event.toolCallId),
          result: event.result,
          ...(execution ? { execution } : {}),
          succeeded: !event.isError,
        })
        const rawOutput = summarizeToolResult(event.result)
        // 稳定失败语义同样进入步骤输出（校验错误绕过 guard 时也带结构化恢复建议）。
        const annotatedOutput =
          event.isError && !rawOutput.includes('[恢复建议]')
            ? `${rawOutput}${recoveryHintText(event.toolName, rawOutput, {
                input: toolArgsById.get(event.toolCallId),
                ...(execution?.exitCode !== undefined && execution?.exitCode !== null
                  ? { exitCode: execution.exitCode }
                  : {}),
              })}`
            : rawOutput
        if (
          !event.isError &&
          (event.toolName === 'delegate_agent' || event.toolName === 'delegate_agents')
        ) {
          childDeliverables.push(...collectDelegatedDeliverables(event.result))
        }
        turnBudget.onToolExecuted(
          event.toolName,
          toolArgsById.get(event.toolCallId),
          event.isError,
        )
        const step: ToolStep = {
          id: event.toolCallId,
          name: event.toolName,
          input: previous?.input ?? compactToolInput(event.toolName, undefined),
          status: event.isError ? 'error' : 'ok',
          output: annotatedOutput,
          durationMs: event.durationMs,
          ...(producedFile ? { file: producedFile } : {}),
          ...(execution ? { execution } : {}),
          ...(verification ? { verification } : {}),
        }
        steps.set(step.id, step)
        emit({ kind: 'event', type: 'run.tool', runId, sessionId, step })
        try {
          timeline?.toolEnd(
            event.toolCallId,
            event.toolName,
            toolArgsById.get(event.toolCallId) ?? previous?.input ?? {},
            {
              isError: event.isError,
              ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              ...(step.output ? { outputSummary: step.output } : {}),
              result: event.result,
              ...(execution ? { execution } : {}),
              ...(producedFile ? { producedFile } : {}),
            },
            Date.now(),
          )
        } catch {
          // 时间线采集失败不影响工具执行。
        }
        toolArgsById.delete(event.toolCallId)

        // 改动增量随步骤一起出：写/编辑工具刚落的文件带真实增删行数与 diff，
        // 流式阶段的面板不必等到轮次结束才有内容。没有实际变化时为空数组，
        // 于是非写类工具（bash/read/grep…）不会产生多余事件。
        const delta = collector.takeDelta()
        if (delta.length > 0) {
          try {
            timeline?.fileChanged(delta)
          } catch {
            // ignore
          }
          emit({ kind: 'event', type: 'run.change', runId, sessionId, changes: delta })
        }
      }
    })

    // Remember where this turn's messages begin: reasoning may be split across
    // several assistant messages (one per tool-call segment).
    // 冷启动期间按下的停止：正式调用模型前再次检查取消意图，已取消就不发起模型请求。
    if (runs.get(runId)?.cancelled) {
      // 取消发生在发起模型请求之前：仍要把已写入的会话记录落到确认点。
      transcript?.flushTurn()
      const earlyTiming = timing()
      const earlyUsage = session ? turnUsage(session) : undefined
      timeline?.finish({
        status: 'stopped',
        finishedAt: earlyTiming.finishedAt,
        ...(earlyUsage ? { usage: earlyUsage } : {}),
      })
      emit({
        kind: 'event',
        type: 'run.finished',
        runId,
        sessionId,
        status: 'stopped',
        text: '',
        changes: collector.finalize(),
        steps: [...steps.values()],
        ...earlyTiming,
      })
      return
    }

    const recordStep = (step: ToolStep) => {
      steps.set(step.id, step)
      emit({ kind: 'event', type: 'run.tool', runId, sessionId, step })
    }
    const current = session
    if (active && options.interactive) {
      active.steer = async (text) => {
        if (!current.isStreaming || active.cancelled) throw new Error('当前阶段不能追加，请改用排队')
        await current.steer(text)
        loop.steer(text)
        if (!active.steer || active.cancelled) throw new Error('本轮已结束，请检查后重新发送')
        recordStep({ id: randomUUID(), name: '追加指令', input: { text }, status: 'ok', output: '已提交给运行中的 Agent' })
      }
    }
    const baseline = turnBaseline
    tracePhase('prompt.begin', runId)
    await session.prompt(turnParts.full, { images: promptImages })
    // 本轮消息/工具结果写入确认点（checkpoint + fsync + 锚点）必须发生在
    // 报告本轮成功之前；失败则进入 catch 并如实标记 failed，不报告成功。
    tracePhase('transcript.begin', runId)
    transcript?.flushTurn()
    tracePhase('transcript.end', runId)

    if (active) active.steer = undefined
    const cancelled = runs.get(runId)?.cancelled ?? false
    // Final text is the canonical record (UI restore + session log); scrub
    // it too so a mid-stream leak never reaches persistence even when the
    // streamed fragments were already filtered.
    // 只取本轮（baseline 之后）的回复：getLastAssistantText 会扫全会话，
    // 异常收尾时把上一轮的回答回填进本轮，读起来就是答非所问。
    const rawFinalText = collectFinalText(session.messages, baseline) ?? ''
    const interrupted = loop.stopped && !cancelled
    // 有效助手正文与运行错误分离：中断轮次只保留已经生成的部分回答，
    // 不再把 `RUN_FAILED: ...` 这类技术错误塞进助手正文。
    const finalText = dsmlFilter ? tidyStrippedText(stripDsmlBlocks(rawFinalText)) : rawFinalText
    const outcome = classifyRunOutcome(session.messages, baseline, cancelled)
    tracePhase('diff.begin', runId)
    const changes = collector.finalize()
    tracePhase('diff.end', runId, { files: changes.length })
    const checks: string[] = []
    let status: typeof outcome.status = interrupted ? 'failed' : outcome.status
    let verificationOutcome: VerificationOutcome = 'not-run'
    const configuredVerification = (options.verification?.length ?? 0) > 0
    // 用户交互轮保持原语义（有变更才自动验收）；宿主显式配置验收命令的子会话
    // （如 verify 角色 / 验收子会话）即使没有文件变更也必须真实执行验收。
    const shouldRunVerification =
      options.mode === 'agent' &&
      status === 'done' &&
      ((options.interactive === true && changes.length > 0) ||
        (options.interactive !== true && configuredVerification))
    if (active && shouldRunVerification) {
      // 自动验收是宿主发起的真实验收：使用未经模型重复/无进展治理包装的原始
      // bash 工具，避免模型此前重复过同一命令导致验收被“无进展短路”跳过。
      const bash = effectiveTools.find(tool => tool.name === 'bash')
      active.verification = new AbortController()
      const pendingSteps = new Map<string, ToolStep>()
      tracePhase('verification.begin', runId)
      const verification = await runAutomaticVerification({
        commands: options.verification ?? [],
        // 本轮运行被取消，或运行控制器已进入取消状态，都意味着用户要求停止。
        isCancelled: () => Boolean(active.cancelled || runs.get(runId)?.cancelled),
        createSignal: () => active.verification?.signal ?? new AbortController().signal,
        newStepId: () => randomUUID(),
        onStepStart: (command, _index, id) => {
          const step: ToolStep = { id, name: '自动验收', input: { command }, status: 'running' }
          pendingSteps.set(id, step)
          recordStep(step)
        },
        onStepFinish: ({ id, outcome: stepOutcome, output, durationMs }) => {
          const step = pendingSteps.get(id)
          if (!step) return
          pendingSteps.delete(id)
          recordStep({
            ...step,
            status: stepOutcome === 'passed' ? 'ok' : 'error',
            durationMs,
            output,
          })
        },
        execute: async (command, signal, id) => {
          if (crashFixtureHookEnabled() && command.includes('R16_VERIFY_PAUSE')) {
            // R7：自动验收阶段确定性暂停（受控本地验收夹具；此处不调用真实 Bash
            // 执行命令，只保持挂起供外部故障注入终止 utilityProcess）。
            return pauseForCrashFixture(join(options.grants[0]?.root ?? '.', '.nioma-r17-verification-paused'))
          }
          if (crashFixtureHookEnabled() && command.startsWith('R17_VERIFY_FIXTURE:')) {
            // 受控本地验收测试夹具（仅隔离测试模式）：不调用真实 Bash/sandbox，
            // 按文件内容判断通过/失败，验证验收编排与运行状态一致性。
            const [, relPath = '', expected = ''] = command.split(':')
            try {
              const content = (await import('node:fs')).readFileSync(
                join(options.grants[0]?.root ?? '.', relPath),
                'utf8',
              )
              const ok = content.includes(expected)
              return { ok, output: ok ? `FIXTURE PASS (${relPath})` : `FIXTURE FAIL (${relPath})` }
            } catch (error) {
              return { ok: false, output: `FIXTURE ERROR: ${error instanceof Error ? error.message : String(error)}` }
            }
          }
          if (!bash) throw new Error('当前会话未授权命令工具')
          const result = await bash.execute(id, { command } as never, signal, undefined, undefined as never)
          const output = summarizeToolResult(result)
          return { ok: !result.isError, output }
        },
      })
      tracePhase('verification.end', runId)
      checks.push(...verification.checks)
      verificationOutcome = verification.verification
      if (verification.runStatus) status = verification.runStatus
      if (active.cancelled) status = 'stopped'
    }
    tracePhase('summary.begin', runId)
    const reasoning = collectThinking(session.messages, baseline, thinkingBuffer)
    piLeafId = sessionManager.getLeafId() ?? undefined
    const finalUsage = turnUsage(session)
    const finishTiming = timing()
    timeline?.finish({
      status,
      finishedAt: finishTiming.finishedAt,
      loopWarnings: loop.warnings,
      loopStopped: interrupted,
      ...(finalUsage ? { usage: finalUsage } : {}),
    })
    // 第二十一轮：结构化错误（独立于助手正文）+ 中断时的步骤收口。
    const finishedSteps = finalizeInterruptedSteps(steps)
    let runError: RunErrorInfo | undefined
    if (interrupted) {
      runError = toolLoopRunError()
    } else if (outcome.status === 'failed' && !cancelled) {
      runError = buildRunErrorInfo({
        ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        ...(outcome.rawStopReason ? { rawStopReason: outcome.rawStopReason } : {}),
      })
    }
    if (runError) {
      const incompleteToolCalls = collectIncompleteToolCalls(session.messages, baseline)
      runError = withPreservedChangesNotice(
        {
          ...runError,
          ...(incompleteToolCalls.length > 0 ? { incompleteToolCalls } : {}),
          ...(finishedSteps.unknownSideEffects.length > 0
            ? { unknownSideEffects: finishedSteps.unknownSideEffects }
            : {}),
        },
        { changedFiles: changes.length },
      )
    }
    // 结果汇总只使用「授权受限 + 任务 cwd 解析」的异步快照：未授权路径不会被读取，
    // 结果汇总阶段不再产生任何直接文件 I/O（见 file-evidence.ts）。
    const outcomeSteps = finishedSteps.steps.map((step) => {
      const rawInput = outcomeArgsById.get(step.id)
      return rawInput !== undefined ? { ...step, input: rawInput } : step
    })
    const outcomeCwd = options.grants[0]?.root ?? '.'
    const evidenceSnapshot = await createAuthorizedEvidenceSnapshot({
      grants: readGrants,
      cwd: outcomeCwd,
      paths: collectEvidenceProbePaths(outcomeSteps),
    })
    const turnOutcome = summarizeTurnOutcome(outcomeSteps, {
      verification: verificationOutcome,
      verificationConfigured: configuredVerification,
      cwd: outcomeCwd,
      probe: evidenceSnapshot.probe,
    })
    const budgetSnapshot = turnBudget.snapshot()
    const verificationEvidence: 'passed' | 'failed' | 'not-run' =
      verificationOutcome === 'passed' || budgetSnapshot.verificationPassed
        ? 'passed'
        : verificationOutcome !== 'not-run' || budgetSnapshot.verificationAttempted
          ? 'failed'
          : 'not-run'
    const hostDeliverables = deriveHostDeliverables(changes, {
      excludePaths: deliverables.map((item) => item.path),
      verification: verificationEvidence,
    })
    const finalDeliverables = mergeDeliverables(deliverables, [
      ...hostDeliverables,
      ...childDeliverables,
    ])
    emit({
      kind: 'event',
      type: 'run.finished',
      runId,
      sessionId,
      status,
      text: checks.length
        ? [finalText, '自动验收（按配置顺序）：' + checks.join('、')].filter(Boolean).join('\n\n')
        : finalText,
      changes,
      steps: finishedSteps.steps,
      ...(runError ? { error: runError } : {}),
      ...(finalDeliverables.length > 0
        ? { deliverables: finalDeliverables.map((item) => ({ ...item })) }
        : {}),
      timings,
      usage: finalUsage,
      ...(reasoning.thinking ? { thinking: reasoning.thinking } : {}),
      ...(reasoning.redacted ? { thinkingRedacted: true } : {}),
      ...(piLeafId ? { piLeafId } : {}),
      ...(piLeafIdBefore ? { piLeafIdBefore } : {}),
      outcome: turnOutcome,
      ...finishTiming,
    })
  } catch (error) {
    const cancelled = runs.get(runId)?.cancelled ?? false
    tracePhase('run.failed', runId)
    // 异步同步失败可能已记录在 transcript.failure；这里再尝试最后一次提交，
    // 任一失败都必须让本轮报告 failed（即使同时被取消，也不能报告成功）。
    let persistenceFailure: PiTranscriptError | null = transcript?.failure ?? null
    try {
      transcript?.flushTurn()
    } catch (flushError) {
      const mapped =
        flushError instanceof PiTranscriptError
          ? flushError
          : new PiTranscriptError(
              'PI_TRANSCRIPT_WRITE_FAILED',
              flushError instanceof Error ? flushError.message : String(flushError),
            )
      if (!persistenceFailure) persistenceFailure = mapped
    }
    const baseMessage =
      error instanceof PiTranscriptError
        ? describeTranscriptError(error)
        : error instanceof Error
          ? error.message
          : String(error)
    const message = persistenceFailure ? describeTranscriptError(persistenceFailure) : baseMessage
    if (!cancelled || persistenceFailure) {
      console.error('[AgentRuntime] run failed:', message)
    }

    // A failure with no output used to leave an empty bubble labelled 失败,
    // which hides the reason (bad channel, unknown gateway model, no key…).
    // Surface it in the turn itself; streamed partial text already shown by
    // the renderer wins over it.
    const partial = cancelled ? '' : (session ? (collectFinalText(session.messages, turnBaseline) ?? '') : '')
    // 技术错误不再作为助手正文；有效正文（若有）保留，错误走结构化 error 字段。
    const failureText = cancelled || !partial.trim() ? undefined : partial
    const finalStatus = persistenceFailure ? 'failed' : cancelled ? 'stopped' : 'failed'
    let failedChanges: ChangedFile[] = []
    try {
      failedChanges = activeCollector?.finalize() ?? []
    } catch {
      failedChanges = []
    }
    const failedSteps = activeSteps ? finalizeInterruptedSteps(activeSteps) : { steps: [], unknownSideEffects: [] }
    let failedError: RunErrorInfo | undefined
    if (!cancelled || persistenceFailure) {
      failedError = buildRunErrorInfo({ errorMessage: message, thrown: true })
      const incompleteToolCalls = session
        ? collectIncompleteToolCalls(session.messages, turnBaseline)
        : []
      failedError = withPreservedChangesNotice(
        {
          ...failedError,
          ...(incompleteToolCalls.length > 0 ? { incompleteToolCalls } : {}),
          ...(failedSteps.unknownSideEffects.length > 0
            ? { unknownSideEffects: failedSteps.unknownSideEffects }
            : {}),
        },
        { changedFiles: failedChanges.length },
      )
    }
    if (!cancelled || persistenceFailure) timeline?.error(message, Date.now())
    const failedUsage = session ? turnUsage(session) : undefined
    const failedTiming = timing()
    timeline?.finish({
      status: finalStatus,
      finishedAt: failedTiming.finishedAt,
      ...(failedUsage ? { usage: failedUsage } : {}),
    })
    emit({
      kind: 'event',
      type: 'run.finished',
      runId,
      sessionId,
      status: finalStatus,
      ...(failureText ? { text: failureText } : {}),
      changes: failedChanges,
      steps: failedSteps.steps,
      ...(failedError ? { error: failedError } : {}),
      ...(thinkingBuffer.trim() ? { thinking: thinkingBuffer.trim() } : {}),
      timings,
      usage: failedUsage,
      ...(session ? { piLeafId: session.sessionManager.getLeafId() ?? undefined } : {}),
      ...(piLeafIdBefore ? { piLeafIdBefore } : {}),
      ...failedTiming,
    })
  } finally {
    unsubscribe?.()
    session?.dispose()
    transcript?.closeQuietly()
    runs.delete(runId)
  }
}

/**
 * Read the session's current context occupancy from its persisted transcript.
 * No model call: Pi estimates from the last assistant usage plus trailing
 * messages, so this is safe to hit on every session switch. The system prompt
 * is irrelevant here (only the model's window and the message list matter),
 * so this opens the transcript without building a resource loader.
 */
async function readContext(payload: {
  sessionId: string
  channel: AgentChannel
  cwd?: string
}): Promise<{ context?: Usage['context'] }> {
  const pi = await loadPi()
  const { createAgentSession } = pi
  const cwd = payload.cwd ?? '.'
  // 加密实验模式下从加密记录恢复到内存会话（只读，不写回）；明文模式沿用文件。
  const opened = openPiTranscriptForContext({ pi, sessionId: payload.sessionId, cwd })
  if (!opened) return {}
  try {
    const { model, modelRuntime } = await resolveModel(payload.channel, pi, false, payload.sessionId)
    const created = await createAgentSession({
      model,
      modelRuntime,
      sessionManager: opened.manager,
      cwd,
      tools: [],
      customTools: [],
    })
    try {
      const usage = created.session.getContextUsage()
      return usage
        ? {
            context: {
              tokens: usage.tokens,
              contextWindow: usage.contextWindow,
              percent: usage.percent,
            },
          }
        : {}
    } finally {
      created.session.dispose()
    }
  } finally {
    opened.close()
  }
}

/**
 * Manual compaction: summarize older turns into one entry Pi keeps in the
 * append-only transcript. Original messages stay on disk (nothing is deleted),
 * they are just no longer projected into the next prompt.
 *
 * The summary is an LLM call, so this reports through `context.compacted`
 * instead of holding the request open.
 */
async function compactSession(payload: {
  sessionId: string
  channel: AgentChannel
  cwd?: string
}): Promise<void> {
  const { sessionId, channel } = payload
  const runId = randomUUID()
  const manualTimeline = timelineStore?.latestRunHandle(sessionId)
  let session: AgentSession | null = null
  let compactTranscript: ReturnType<typeof openPiTranscriptForCompact> = null
  compacting.add(sessionId)
  manualTimeline?.compactionStart('manual', Date.now())

  try {
    const pi = await loadPi()
    const { createAgentSession } = pi
    const cwd = payload.cwd ?? '.'
    if (crashFixtureHookEnabled() && existsSync(join(cwd, '.nioma-r17-compact-pause-armed'))) {
      // R11：上下文压缩窗口确定性暂停（隔离测试夹具，不执行真实压缩/模型调用）。
      await pauseForCrashFixture(join(cwd, '.nioma-r17-compaction-paused'))
    }
    // 加密实验模式：从加密记录恢复到内存会话，压缩成功后再增量回写；明文模式沿用文件会话
    compactTranscript = openPiTranscriptForCompact({ pi, sessionId, cwd })
    if (!compactTranscript) {
      // No transcript yet: nothing has been said that could be summarized.
      manualTimeline?.compactionEnd(
        { ok: false, aborted: true, auto: false, reason: 'manual', error: describeError('COMPACT_NOTHING') },
        Date.now(),
      )
      emit({
        kind: 'event',
        type: 'context.compacted',
        runId,
        sessionId,
        ok: false,
        error: describeError('COMPACT_NOTHING'),
      })
      return
    }

    const { model, modelRuntime } = await resolveModel(channel, pi, false, sessionId)
    // The summary call runs on Pi's own summarization prompt, not ours, so
    // this session needs neither tools nor the Nioma preamble.
    const sessionManager = compactTranscript.manager
    const created = await createAgentSession({
      model,
      modelRuntime,
      sessionManager,
      cwd,
      tools: [],
      customTools: [],
    })
    session = created.session
    // 手动压缩是用户的显式恢复路径：绕过熔断并清零失败计数。
    session.agent.streamFunction = compactionGovernor.wrap(sessionId, session.agent.streamFunction, 'manual')

    const result = await session.compact()
    // 先持久化压缩记录（含 checkpoint/锚点），成功后才向界面报告压缩成功。
    compactTranscript.commitAfterCompact()
    const usage = collectUsage(session)
    manualTimeline?.compactionEnd(
      {
        ok: true,
        auto: false,
        reason: 'manual',
        summary: result.summary,
        tokensBefore: result.tokensBefore,
        tokensAfter: result.estimatedTokensAfter,
        ...(usage?.context?.contextWindow ? { contextWindow: usage.context.contextWindow } : {}),
      },
      Date.now(),
    )
    emit({
      kind: 'event',
      type: 'context.compacted',
      runId,
      sessionId,
      ok: true,
      tokensBefore: result.tokensBefore,
      tokensAfter: result.estimatedTokensAfter,
      contextWindow: usage?.context?.contextWindow,
      usage,
    })
  } catch (error) {
    const message =
      error instanceof PiTranscriptError
        ? describeTranscriptError(error)
        : error instanceof Error
          ? error.message
          : String(error)
    console.error('[AgentRuntime] compaction failed:', message)
    // Pi refuses two ways, both normal early/again cases rather than failures:
    // "Nothing to compact (session too small)" and "Already compacted" (the
    // newest entry is already a summary). Give each its own friendly code
    // instead of leaking the English reason through COMPACT_FAILED.
    const failure = error instanceof PiTranscriptError
      ? describeTranscriptError(error)
      : /circuit open/i.test(message)
      ? describeError('COMPACT_CIRCUIT_OPEN')
      : isInvalidCompactionSummaryError(message)
        ? describeError('COMPACT_SUMMARY_INVALID')
        : /already compacted/i.test(message)
        ? describeError('COMPACT_ALREADY')
        : /nothing to compact/i.test(message)
          ? describeError('COMPACT_NOTHING')
          : describeError('COMPACT_FAILED', message)
    manualTimeline?.compactionEnd(
      {
        ok: false,
        auto: false,
        reason: 'manual',
        error: message,
      },
      Date.now(),
    )
    emit({
      kind: 'event',
      type: 'context.compacted',
      runId,
      sessionId,
      ok: false,
      error: failure,
    })
  } finally {
    compactTranscript?.close()
    session?.dispose()
    compacting.delete(sessionId)
  }
}

/**
 * Split one conversation's transcript at a leaf into a new session directory.
 *
 * Pi's SessionManager lives in this process — the main process never loads the
 * package — so the copy happens here. `open` points the manager at the target
 * directory, which is where `createBranchedSession` writes the new file, and the
 * new header records the source transcript as `parentSession`.
 *
 * Returns `{}` when there is nothing to copy (no transcript yet, or no leaf), so
 * the caller decides whether that is an error.
 */
/**
 * Which Pi entry a branch continues from.
 *
 * - `beforeIndex`: structural fallback for turns logged before leaf ids existed
 *   (Pi keeps one user message per turn) → the parent of that message;
 * - `leafId`: an explicit entry, or `null` for "before the first entry";
 * - neither: the transcript's current leaf.
 */
function resolveContinueLeaf(
  manager: PiSessionTree,
  target: { leafId?: string | null; beforeIndex?: number },
): string | null {
  if (target.beforeIndex !== undefined) {
    const users = manager
      .getEntries()
      .filter(
        (entry) =>
          entry.type === 'message' &&
          (entry as { message?: { role?: string } }).message?.role === 'user',
      )
    const owner = users[target.beforeIndex]
    // No such message → the branch point is the end of the transcript.
    return owner ? owner.parentId : manager.getLeafId()
  }
  if (target.leafId !== undefined) return target.leafId
  return manager.getLeafId()
}

/** The slice of Pi's SessionManager this module needs to walk a transcript. */
interface PiSessionTree {
  getEntries(): Array<{ id: string; parentId: string | null; type: string }>
  getLeafId(): string | null
  getEntry(id: string): { id: string } | undefined
  branch(entryId: string): void
  resetLeaf(): void
}

/**
 * Point the session at a branch position before appending this turn.
 *
 * A missing entry means the transcript was replaced or trimmed by hand; the run
 * then continues at the current leaf instead of failing a whole turn over it.
 */
function applyContinueLeaf(manager: PiSessionTree, leaf: string | null): void {
  if (leaf === null) {
    manager.resetLeaf()
    return
  }
  if (manager.getEntry(leaf)) manager.branch(leaf)
}

async function forkSessionTranscript(payload: {
  sessionId: string
  targetSessionId: string
  leafId?: string
  beforeIndex?: number
  cwd?: string
}): Promise<{ file?: string; transcript?: 'encrypted' }> {
  const pi = await loadPi()
  // 明文模式：Pi 文件模式 createBranchedSession 写新文件；隔离加密模式：内存
  // 模式分叉后由 Nioma 写入目标会话的加密记录（不产生明文 JSONL）。
  return forkPiTranscript({
    pi,
    sessionId: payload.sessionId,
    targetSessionId: payload.targetSessionId,
    ...(payload.leafId ? { leafId: payload.leafId } : {}),
    ...(payload.beforeIndex !== undefined ? { beforeIndex: payload.beforeIndex } : {}),
    ...(payload.cwd ? { cwd: payload.cwd } : {}),
  })
}

function handleRequest(request: RuntimeRequest): void {
  switch (request.method) {
    case 'handshake':
      respond(
        createRuntimeResponse(request.id, true, {
          protocolVersion: 1,
          pid: process.pid,
        }),
      )
      break

    case 'getState':
      respond(
        createRuntimeResponse(request.id, true, {
          status: runs.size > 0 ? 'running' : 'idle',
          pid: process.pid,
        }),
      )
      break

    case 'listJobs': {
      const jobs = backgroundJobs.forSessions(new Set(request.payload.sessionIds))
      respond(createRuntimeResponse(request.id, true, jobs))
      break
    }
    case 'cancelJob': {
      const { id, sessionId } = request.payload
      if (!backgroundJobs.cancel(id, sessionId)) fail(request, 'RUN_FAILED', '后台作业已不存在')
      else respond(createRuntimeResponse(request.id, true, { ok: true }))
      break
    }
    case 'getResources': {
      // 只报数字，不报命令与输出：诊断摘要不该携带用户内容。
      const jobs = backgroundJobs.stats()
      const memory = process.memoryUsage()
      respond(
        createRuntimeResponse(request.id, true, {
          backgroundJobs: jobs,
          shells: shells.size,
          activeRuns: runs.size,
          pendingHostRequests: hostPending.size,
          processRegistries: registries.size,
          memory: {
            rss: memory.rss,
            heapTotal: memory.heapTotal,
            heapUsed: memory.heapUsed,
            external: memory.external,
            arrayBuffers: memory.arrayBuffers,
          },
        }),
      )
      return
    }

    case 'inspectPrompt':
      respond(createRuntimeResponse(request.id, true, timelineStore?.inspectPrompt(request.payload) ?? { requests: [] }))
      break

    case 'getExecutionTimeline':
      respond(createRuntimeResponse(request.id, true, timelineStore?.snapshot(request.payload) ?? null))
      break

    case 'getTimelineEvent':
      respond(createRuntimeResponse(request.id, true, timelineStore?.eventDetail(request.payload) ?? null))
      break

    case 'getTimelineRequest':
      respond(createRuntimeResponse(request.id, true, timelineStore?.requestDetail(request.payload) ?? null))
      break

    case 'getTimelineDiff': {
      try {
        respond(createRuntimeResponse(request.id, true, timelineStore?.diff(request.payload) ?? null))
      } catch (error) {
        respond(
          createRuntimeResponse(request.id, false, undefined, {
            code: 'TIMELINE_ERROR',
            message: error instanceof Error ? error.message : '请求对比失败',
          }),
        )
      }
      break
    }

    case 'setExecutionPolicy': {
      timelineStore.applyPolicy(request.payload.policy)
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break
    }

    case 'getContext':
      void readContext(request.payload).then(
        (result) => respond(createRuntimeResponse(request.id, true, result)),
        (error: unknown) =>
          fail(
            request,
            'CONTEXT_UNAVAILABLE',
            describeError(
              'CONTEXT_UNAVAILABLE',
              error instanceof Error ? error.message : String(error),
            ),
          ),
      )
      break

    case 'compactContext': {
      // Compaction summarizes through the model: never race a run on the same
      // transcript (a different session's run is unrelated).
      if (hasRunForSession(request.payload.sessionId)) {
        fail(request, 'RUN_IN_PROGRESS', describeError('RUN_IN_PROGRESS'))
        break
      }
      if (compacting.has(request.payload.sessionId)) {
        fail(request, 'COMPACT_IN_PROGRESS', describeError('COMPACT_IN_PROGRESS'))
        break
      }
      respond(createRuntimeResponse(request.id, true, { accepted: true }))
      void compactSession(request.payload)
      break
    }

    case 'startRun': {
      // Concurrency is allowed (a parent waiting on children must not block
      // them), but a runaway fan-out is not.
      if (runs.size >= MAX_CONCURRENT_RUNS) {
        fail(request, 'RUN_LIMIT_REACHED', describeError('RUN_LIMIT_REACHED'))
        break
      }
      // The same session cannot have two runs appending to one transcript, and
      // a compaction rewrites it.
      if (hasRunForSession(request.payload.sessionId)) {
        fail(request, 'RUN_IN_PROGRESS', describeError('RUN_IN_PROGRESS'))
        break
      }
      if (compacting.has(request.payload.sessionId)) {
        fail(request, 'COMPACT_IN_PROGRESS', describeError('COMPACT_IN_PROGRESS'))
        break
      }

      const runId = randomUUID()
      const startedAt = Date.now()
      // 同步登记「启动中」：创建会话是异步的，这期间到达的停止必须找得到它。
      runs.set(runId, { cancelled: false, sessionId: request.payload.sessionId, state: 'starting' })
      respond(createRuntimeResponse(request.id, true, { runId }))
      emit({
        kind: 'event',
        type: 'run.started',
        ...(request.payload.scheduledInput ? { scheduledInput: request.payload.scheduledInput } : {}),
        ...(request.payload.source ? { source: request.payload.source } : {}),
        ...(request.payload.sourceLabel ? { sourceLabel: request.payload.sourceLabel } : {}),
        ...(request.payload.visibleInput ? { visibleInput: request.payload.visibleInput } : {}),
        ...(request.payload.recovery ? { recovery: request.payload.recovery } : {}),
        runId,
        sessionId: request.payload.sessionId,
        startedAt,
        // 模型随轮次回显：会话中途换模型时，渲染层按每条回答标注而不是按会话。
        ...(request.payload.channel.modelId
          ? { modelId: request.payload.channel.modelId }
          : {}),
      })
      void runAgent(
        runId,
        request.payload.sessionId,
        request.payload.input,
        request.payload.channel,
        buildRunOptions(request.payload),
        startedAt,
      )
      break
    }

    case 'revokeGrants': {
      // 用户撤销临时授权（或关闭工具 / 轮次结束）：把 grantId 记进运行时的
      // 已撤销集合，正在执行的旧工具调用也会被 assertInsideGrant 拒绝。
      for (const grantId of request.payload.grantIds) markGrantRevoked(grantId)
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break
    }

    case 'steerRun': {
      const { runId, sessionId, text } = request.payload
      const run = runs.get(runId)
      if (!run?.steer || run.sessionId !== sessionId || run.cancelled) {
        fail(request, 'RUN_FAILED', '当前阶段不能追加，请改用排队')
        break
      }
      void run.steer(text).then(
        () => respond(createRuntimeResponse(request.id, true, { ok: true })),
        error => fail(request, 'RUN_FAILED', error instanceof Error ? error.message : '追加失败'),
      )
      break
    }
    case 'cancelRun': {
      const run = runs.get(request.payload.runId)
      if (run) {
        run.cancelled = true
        run.timeline?.cancel(Date.now())
        run.verification?.abort()
        // 启动中的任务还没有 session：只记住取消意图，创建完成后由 runAgent 收尾。
        if (run.session) {
          run.state = 'stopping'
          void run.session.abort()
        }
      }
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break
    }

    case 'respondTool':
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break

    case 'forkSession': {
      // The copy reads one transcript: a run appending to it, or a compaction
      // rewriting it, would produce a torn file.
      if (hasRunForSession(request.payload.sessionId)) {
        fail(request, 'RUN_IN_PROGRESS', describeError('RUN_IN_PROGRESS'))
        break
      }
      if (compacting.has(request.payload.sessionId)) {
        fail(request, 'COMPACT_IN_PROGRESS', describeError('COMPACT_IN_PROGRESS'))
        break
      }
      void forkSessionTranscript(request.payload).then(
        (result) => respond(createRuntimeResponse(request.id, true, result)),
        (error: unknown) =>
          fail(
            request,
            'FORK_COPY_FAILED',
            describeError(
              'FORK_COPY_FAILED',
              error instanceof Error ? error.message : String(error),
            ),
          ),
      )
      break
    }

    case 'releaseSession': {
      const { sessionId } = request.payload
      // 删会话不能顺手杀掉正在运行的轮次或压缩；主进程保证非运行态才调用，这里再防御一次。
      if (hasRunForSession(sessionId) || compacting.has(sessionId)) {
        fail(request, 'RUN_IN_PROGRESS', describeError('RUN_IN_PROGRESS'))
        break
      }
      const shell = shells.get(sessionId)
      if (shell) {
        shell.dispose()
        shells.delete(sessionId)
      }
      const registry = registries.get(sessionId)
      registries.delete(sessionId)
      const cancelledJobs = backgroundJobs.cancelSession(sessionId)
      if (registry) {
        void registry
          .shutdownAll()
          .catch(() => undefined)
          .finally(() => {
            respond(
              createRuntimeResponse(request.id, true, {
                released: true,
                shell: Boolean(shell),
                processes: true,
                cancelledJobs,
              }),
            )
          })
      } else {
        respond(
          createRuntimeResponse(request.id, true, {
            released: true,
            shell: Boolean(shell),
            processes: false,
            cancelledJobs,
          }),
        )
      }
      break
    }

    case 'shutdown': {
      // 后台作业的进程组也要收干净：它们不属于任何一轮，不能靠 run 结束回收。
      backgroundJobs.cancelAll()
      for (const shell of shells.values()) shell.dispose()
      shells.clear()
      // Reap only process groups recorded in our own ledgers, then exit.
      const ledgers = [...registries.values()]
      void Promise.all(ledgers.map((registry) => registry.shutdownAll()))
        .catch(() => undefined)
        .finally(() => {
          respond(createRuntimeResponse(request.id, true, { ok: true }))
          setTimeout(() => process.exit(0), 10)
        })
      break
    }
  }
}

const attached = attachRuntimeBootstrap(process as unknown as RuntimeProcessLike, (nextPort) => {
  port = nextPort
  nextPort.onMessage((value) => {
    if (isRuntimeRequest(value)) handleRequest(value)
    else if (isRuntimeResponse(value)) handleHostResponse(value)
  })

  nextPort.postMessage({
    kind: 'event',
    type: 'runtime.ready',
    runId: 'runtime',
  })
})
if (!attached) console.error('[AgentRuntime] no runtime transport available')
// 独立 Node 宿主（child_process.fork）异常退出（如被 SIGKILL）时 IPC 通道断开：
// 运行时立即退出，避免成为孤儿进程继续占用内存与模型连接。
if (typeof process.on === 'function' && typeof process.send === 'function') {
  process.on('disconnect', () => {
    process.exit(0)
  })
}
