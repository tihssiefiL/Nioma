import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  createHostRequest,
  createRuntimeResponse,
  describeError,
  isRuntimeRequest,
  isRuntimeResponse,
  type AgentChannel,
  type AgentContext,
  type AgentGrant,
  type ApprovalAnswer,
  type AskUserAnswer,
  type SessionMode,
  type HostMethod,
  type HostPayloadMap,
  type RuntimeEvent,
  type RuntimeAttachment,
  type RuntimeRequest,
  type RuntimeResponse,
  type ToolStep,
  type Usage,
  type WebSearchResult,
} from '@nioma/protocol'
import type { AgentSession } from '@earendil-works/pi-coding-agent'
import { toReal, type WorkspaceGrant } from '../main/services/workspace'
import { getConfigDir } from '../main/config-paths'
import { compactToolInput, summarizeToolResult } from '../main/services/tool-events'
import { DsmlStreamFilter, stripDsmlBlocks, tidyStrippedText } from '../main/services/dsml-guard'
import { createToolGuard, withSpill } from '../main/services/tool-governance'
import { buildPrompt } from '../main/services/prompt-context'
import { SkillStore } from '../main/services/skill-store'
import { createSkillTool } from '../main/services/granted-skill'
import { createWebSearchTool } from '../main/services/granted-web-search'
import { createAskUserTool } from '../main/services/granted-ask-user'
import { ProcessRegistry, processRegistryPath } from '../main/services/process-registry'
import { appendAudit } from '../main/services/audit-log'

interface BootstrapMessage {
  type: 'bootstrap'
  bootId: string
}

interface ActiveRun {
  session: AgentSession
  cancelled: boolean
}

export interface AgentRunOptions {
  grants: AgentGrant[]
  attachments?: RuntimeAttachment[]
  context?: AgentContext
  /** Chat mode runs with an empty tool allowlist (pure conversation). */
  mode?: SessionMode
}

let port: Electron.MessagePortMain | null = null
let activeRun: ActiveRun | null = null

/** Pending reverse-RPC calls to the host (main process). */
const hostPending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
>()
const HOST_REQUEST_TIMEOUT_MS = 45_000
const APPROVAL_TIMEOUT_MS = 120_000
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

function requestHost<M extends HostMethod>(
  method: M,
  payload: HostPayloadMap[M],
  timeoutMs: number = HOST_REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const currentPort = port
  if (!currentPort) return Promise.reject(new Error('Runtime port is not ready'))

  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      hostPending.delete(id)
      reject(new Error(`Host request timed out: ${method}`))
    }, timeoutMs)
    hostPending.set(id, { resolve, reject, timer })
    currentPort.postMessage(createHostRequest(id, method, payload))
  })
}

function handleHostResponse(response: RuntimeResponse): void {
  const pending = hostPending.get(response.id)
  if (!pending) return
  hostPending.delete(response.id)
  clearTimeout(pending.timer)
  if (response.ok) pending.resolve(response.result)
  else pending.reject(new Error(response.error?.message ?? 'Host request failed'))
}

function respond(response: RuntimeResponse): void {
  port?.postMessage(response)
}

function emit(event: RuntimeEvent): void {
  port?.postMessage(event)
}

/** Snapshot Pi's per-run token totals separately from the live context size. */
function collectUsage(session: AgentSession): Usage | undefined {
  try {
    const stats = session.getSessionStats()
    const context = session.getContextUsage() ?? stats.contextUsage
    return {
      ...stats.tokens,
      cost: stats.cost,
      ...(context
        ? {
            context: {
              tokens: context.tokens,
              contextWindow: context.contextWindow,
              percent: context.percent,
            },
          }
        : {}),
    }
  } catch {
    // Statistics are diagnostic only; never turn a completed run into a failure.
    return undefined
  }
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
): Promise<void> {
  let session: AgentSession | null = null
  let unsubscribe: (() => void) | null = null
  let seq = 0

  const grants: WorkspaceGrant[] = options.grants.map((grant) => ({
    root: grant.root,
    mode: grant.mode,
    source: grant.source ?? 'project',
    grantedAt: Date.now(),
  }))

  try {
    const pi = await import('@earendil-works/pi-coding-agent')
    const { createAgentSession, ModelRuntime, SessionManager } = pi
    const { createGrantedReadTool, createGrantedGrepTool, createGrantedFindTool } = await import(
      '../main/services/granted-tools'
    )
    const { createGrantedBashTool } = await import('../main/services/granted-bash')
    const { createWebFetchTool } = await import('../main/services/web-fetch')
    const { ChangeCollector, createGrantedWriteTool, createGrantedEditTool } = await import(
      '../main/services/granted-write-tools'
    )
    const typebox = await import('typebox')
    const collector = new ChangeCollector(join(getConfigDir(), 'backups', runId))
    const skillStore = new SkillStore().withProjects(
      options.grants
        .filter((grant) => (grant.source ?? 'project') === 'project')
        .map((grant) => grant.root),
    )
    const steps = new Map<string, ToolStep>()
    const registry = registryFor(sessionId)

    // Context governance: oversized outputs spill to disk (readable via a
    // system read-grant), and consecutive identical calls get a reminder.
    // History compaction itself is handled by Pi's built-in threshold logic.
    const spillRoot = join(getConfigDir(), 'spill', runId)
    const guard = createToolGuard()
    const readGrants: WorkspaceGrant[] = [
      ...grants,
      { root: toReal(spillRoot), mode: 'read', source: 'system', grantedAt: Date.now() },
    ]

    const modelRuntime = await ModelRuntime.create()
    await modelRuntime.setRuntimeApiKey(channel.provider, channel.apiKey)

    const builtin = modelRuntime.getModel(channel.provider, channel.modelId)
    const api =
      builtin?.api ??
      (channel.provider === 'anthropic' ? 'anthropic-messages' : 'openai-completions')
    const promptImages = (options.attachments ?? [])
      .filter((attachment) => attachment.kind === 'image' && attachment.data)
      .map((attachment) => ({
        type: 'image' as const,
        data: attachment.data as string,
        mimeType: attachment.mimeType,
      }))

    const model = builtin
      ? { ...builtin, baseUrl: channel.baseUrl }
      : {
          id: channel.modelId,
          name: channel.modelId,
          api,
          provider: channel.provider,
          baseUrl: channel.baseUrl,
          // Unknown OpenAI-compatible models have no local capability
          // metadata. Advertise image input only when this run actually has
          // images; the provider remains the final authority on support.
          input: (promptImages.length > 0 ? ['text', 'image'] : ['text']) as Array<'text' | 'image'>,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          reasoning: false,
          contextWindow: 128_000,
          maxTokens: 8_192,
        }

    const rawTools = [
      createGrantedReadTool(readGrants, pi),
      createGrantedGrepTool(grants, pi),
      createGrantedFindTool(grants, pi),
      createGrantedWriteTool(grants, collector, pi),
      createGrantedEditTool(grants, collector, pi),
      createGrantedBashTool(grants, pi, {
        sessionId,
        runId,
        registry,
        audit: appendAudit,
        approve: async ({ command, cwd, assessment, preview }) => {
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
            APPROVAL_TIMEOUT_MS + 15_000,
          )
          return answer as ApprovalAnswer
        },
      }),
      createAskUserTool(pi, typebox, {
        ask: async (questions) => {
          const answer = (await requestHost(
            'askUser',
            { sessionId, runId, questions, timeoutMs: ASK_USER_TIMEOUT_MS },
            ASK_USER_TIMEOUT_MS + 15_000,
          )) as AskUserAnswer
          return Array.isArray(answer?.answers) ? answer.answers : []
        },
      }),
      createSkillTool(skillStore, pi, typebox),
      createWebFetchTool(pi, typebox),
      createWebSearchTool(pi, typebox, async (query, maxResults) => {
        const result = await requestHost('webSearch', { query, maxResults })
        return Array.isArray(result) ? (result as WebSearchResult[]) : []
      }),
    ]

    const created = await createAgentSession({
      model,
      modelRuntime,
      sessionManager: SessionManager.inMemory(),
      cwd: options.grants[0]?.root ?? '.',
      // Explicit allowlist: only the granted custom tools below may run.
      // Without this, Pi enables its own built-in read/bash/edit/write,
      // which would bypass WorkspaceGrant checks. Chat mode gets none.
      tools:
        options.mode === 'chat'
          ? []
          : [
              'read',
              'grep',
              'find',
              'write',
              'edit',
              'bash',
              'ask_user',
              'skill',
              'web_fetch',
              'web_search',
            ],
      customTools: options.mode === 'chat' ? [] : rawTools.map((tool) => guard(withSpill(tool, spillRoot))),
    })

    session = created.session
    activeRun = { session, cancelled: false }

    // Chat mode registers no tools, yet the model still leaks its native
    // tool-call markup (DSML) probabilistically on action-shaped prompts.
    // Prompt copy manages the tendency; this filter is the hard boundary.
    const dsmlFilter = options.mode === 'chat' ? new DsmlStreamFilter() : null

    unsubscribe = session.subscribe((event) => {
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

      if (event.type === 'tool_execution_start') {
        const step: ToolStep = {
          id: event.toolCallId,
          name: event.toolName,
          input: compactToolInput(event.toolName, event.args),
          status: 'running',
        }
        steps.set(step.id, step)
        emit({ kind: 'event', type: 'run.tool', runId, sessionId, step })
        return
      }

      if (event.type === 'tool_execution_end') {
        const previous = steps.get(event.toolCallId)
        const step: ToolStep = {
          id: event.toolCallId,
          name: event.toolName,
          input: previous?.input ?? compactToolInput(event.toolName, undefined),
          status: event.isError ? 'error' : 'ok',
          output: summarizeToolResult(event.result),
          durationMs: event.durationMs,
        }
        steps.set(step.id, step)
        emit({ kind: 'event', type: 'run.tool', runId, sessionId, step })
      }
    })

    await session.prompt(
      buildPrompt(
        options.context,
        input,
        options.mode,
        options.attachments ?? [],
        options.grants.find(
          (grant) => grant.source === 'session-attachment' && grant.mode === 'write',
        )?.root,
      ),
      { images: promptImages },
    )

    const cancelled = activeRun?.cancelled ?? false
    // Final text is the canonical record (UI restore + session log); scrub
    // it too so a mid-stream leak never reaches persistence even when the
    // streamed fragments were already filtered.
    const finalText = session.getLastAssistantText() ?? ''
    emit({
      kind: 'event',
      type: 'run.finished',
      runId,
      sessionId,
      status: cancelled ? 'stopped' : 'done',
      text: dsmlFilter ? tidyStrippedText(stripDsmlBlocks(finalText)) : finalText,
      changes: collector.finalize(),
      steps: [...steps.values()],
      usage: collectUsage(session),
    })
  } catch (error) {
    const cancelled = activeRun?.cancelled ?? false
    if (!cancelled) {
      console.error(
        '[AgentRuntime] run failed:',
        error instanceof Error ? error.message : String(error),
      )
    }

    emit({
      kind: 'event',
      type: 'run.finished',
      runId,
      sessionId,
      status: cancelled ? 'stopped' : 'failed',
      usage: session ? collectUsage(session) : undefined,
    })
  } finally {
    unsubscribe?.()
    session?.dispose()
    activeRun = null
  }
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
          status: activeRun ? 'running' : 'idle',
          pid: process.pid,
        }),
      )
      break

    case 'startRun': {
      if (activeRun) {
        fail(request, 'RUN_IN_PROGRESS', describeError('RUN_IN_PROGRESS'))
        break
      }

      const runId = randomUUID()
      respond(createRuntimeResponse(request.id, true, { runId }))
      emit({
        kind: 'event',
        type: 'run.started',
        runId,
        sessionId: request.payload.sessionId,
      })
      void runAgent(runId, request.payload.sessionId, request.payload.input, request.payload.channel, {
        grants: request.payload.grants,
        attachments: request.payload.attachments,
        context: request.payload.context,
        mode: request.payload.mode,
      })
      break
    }

    case 'cancelRun': {
      if (activeRun) {
        activeRun.cancelled = true
        void activeRun.session.abort()
      }
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break
    }

    case 'respondTool':
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break

    case 'shutdown': {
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

process.parentPort.on('message', (event: Electron.MessageEvent) => {
  const data = event.data as BootstrapMessage | undefined
  if (data?.type !== 'bootstrap') return

  const nextPort = event.ports[0]
  if (!nextPort) return

  port = nextPort
  nextPort.on('message', (messageEvent: Electron.MessageEvent) => {
    const value: unknown = messageEvent.data
    if (isRuntimeRequest(value)) handleRequest(value)
    else if (isRuntimeResponse(value)) handleHostResponse(value)
  })
  nextPort.start()

  nextPort.postMessage({
    kind: 'event',
    type: 'runtime.ready',
    runId: 'runtime',
  })
})
