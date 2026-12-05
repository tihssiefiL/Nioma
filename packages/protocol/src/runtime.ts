import type { AgentChannel, AgentContext, AgentGrant, ChangedFile } from './agent'
import type { RuntimeAttachment } from './attachment'
import type { InteractionRequest } from './interaction'
import type { SessionMode } from './project'

export const RUNTIME_PROTOCOL_VERSION = 1

export type RuntimeMethod =
  | 'handshake'
  | 'startRun'
  | 'cancelRun'
  | 'respondTool'
  | 'getState'
  | 'shutdown'

export type TurnStatus = 'running' | 'done' | 'stopped' | 'failed'
export type ToolStatus = 'running' | 'ok' | 'error'

export interface ToolCall {
  id: string
  name: string
  input: unknown
}

/** A single tool invocation shown in the run's step timeline. */
export interface ToolStep {
  id: string
  name: string
  input: unknown
  status: ToolStatus
  output?: string
  durationMs?: number
}

export interface ContextUsage {
  /** Current context tokens; null immediately after compaction when unknown. */
  tokens: number | null
  contextWindow: number
  /** Percentage of the model context window; null when tokens is unknown. */
  percent: number | null
}

/** Token/cost totals for one Nioma run, plus the latest context snapshot. */
export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
  cost?: number
  context?: ContextUsage
}

export interface RuntimePayloadMap {
  handshake: { protocolVersion: number; clientId: string }
  startRun: {
    sessionId: string
    input: string
    channel: AgentChannel
    grants: AgentGrant[]
    attachments?: RuntimeAttachment[]
    context?: AgentContext
    /** Chat runs get an empty tool allowlist; agent runs get the granted tools. */
    mode?: SessionMode
  }
  cancelRun: { runId: string }
  respondTool: { runId: string; callId: string; approved: boolean }
  getState: { sessionId?: string }
  shutdown: Record<string, never>
}

export type RuntimeRequest = {
  [M in RuntimeMethod]: {
    kind: 'request'
    id: string
    method: M
    payload: RuntimePayloadMap[M]
  }
}[RuntimeMethod]

export interface RuntimeResponse {
  kind: 'response'
  id: string
  ok: boolean
  result?: unknown
  error?: {
    code: string
    message: string
    retryable?: boolean
  }
}

/** Every runtime event carries the sessionId it belongs to, so the renderer
 * can route updates to the right conversation pane even while runs are
 * mid-flight and the user is switching sessions/projects. */
export type RuntimeEvent =
  | { kind: 'event'; type: 'run.started'; runId: string; sessionId: string }
  | {
      kind: 'event'
      type: 'interaction.requested'
      runId: string
      sessionId: string
      interaction: InteractionRequest
    }
  | {
      kind: 'event'
      type: 'interaction.resolved'
      runId: string
      sessionId: string
      interactionId: string
    }
  | {
      kind: 'event'
      type: 'run.delta'
      runId: string
      sessionId: string
      seq: number
      delta: { type: 'text'; text: string }
    }
  | { kind: 'event'; type: 'run.tool'; runId: string; sessionId: string; step: ToolStep }
  | {
      kind: 'event'
      type: 'run.finished'
      runId: string
      sessionId: string
      status: TurnStatus
      text?: string
      changes?: ChangedFile[]
      steps?: ToolStep[]
      usage?: Usage
    }

export function createRuntimeRequest<M extends RuntimeMethod>(
  id: string,
  method: M,
  payload: RuntimePayloadMap[M],
): RuntimeRequest {
  return { kind: 'request', id, method, payload } as RuntimeRequest
}

export function createRuntimeResponse(
  id: string,
  ok: boolean,
  result?: unknown,
  error?: RuntimeResponse['error'],
): RuntimeResponse {
  return { kind: 'response', id, ok, result, error }
}

export function isRuntimeRequest(value: unknown): value is RuntimeRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'request' && typeof record.id === 'string' && typeof record.method === 'string'
}

export function isRuntimeResponse(value: unknown): value is RuntimeResponse {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'response' && typeof record.id === 'string' && typeof record.ok === 'boolean'
}

export function isRuntimeEvent(value: unknown): value is RuntimeEvent {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return record.kind === 'event' && typeof record.type === 'string' && typeof record.runId === 'string'
}
