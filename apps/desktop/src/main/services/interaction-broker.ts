import type {
  ApprovalAnswer,
  ApprovalPayload,
  AskUserAnswer,
  AskUserPayload,
  HostRequest,
  InteractionRequest,
} from '@nioma/protocol'
import type { RuntimeEvent } from '@nioma/protocol'

/**
 * Main-process broker between the runtime's human-in-the-loop host calls and
 * the renderer dialogs. Owns:
 *   - approval prompts (with per-session "same command" allowlist)
 *   - ask-user question forms
 *   - timeouts (default deny for approvals, empty answers for questions)
 *   - pending requests so a renderer reload can recover the dialog
 */

export interface InteractionBrokerOptions {
  emit: (event: RuntimeEvent) => void
  approvalTimeoutMs?: number
  askUserTimeoutMs?: number
  now?: () => number
}

interface PendingInteraction {
  request: InteractionRequest
  sessionId: string
  runId: string
  timer: ReturnType<typeof setTimeout>
  resolve: (value: unknown) => void
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000
const DEFAULT_ASK_USER_TIMEOUT_MS = 600_000

export class InteractionBroker {
  private readonly pending = new Map<string, PendingInteraction>()
  /** sessionId → signatures the user allowed for the rest of this session. */
  private readonly allowed = new Map<string, Set<string>>()
  private readonly emit: (event: RuntimeEvent) => void
  private readonly approvalTimeoutMs: number
  private readonly askUserTimeoutMs: number
  private readonly now: () => number

  constructor(options: InteractionBrokerOptions) {
    this.emit = options.emit
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.askUserTimeoutMs = options.askUserTimeoutMs ?? DEFAULT_ASK_USER_TIMEOUT_MS
    this.now = options.now ?? Date.now
  }

  async handleHostRequest(request: HostRequest): Promise<unknown> {
    if (request.method === 'approval') {
      return this.requestApproval(request.id, request.payload)
    }
    if (request.method === 'askUser') {
      return this.requestAskUser(request.id, request.payload)
    }
    throw new Error(`InteractionBroker cannot handle host method: ${request.method}`)
  }

  listPending(): InteractionRequest[] {
    return [...this.pending.values()]
      .sort((a, b) => (a.request.kind === 'approval' ? 0 : 1) - (b.request.kind === 'approval' ? 0 : 1))
      .map((entry) => entry.request)
  }

  hasPending(): boolean {
    return this.pending.size > 0
  }

  /**
   * Answer one interaction. Returns false when the id is unknown/expired or
   * the payload is malformed — the renderer can then refresh its pending list.
   */
  respond(interactionId: string, payload: unknown): boolean {
    const pending = this.pending.get(interactionId)
    if (!pending) return false

    if (pending.request.kind === 'approval') {
      const record = (payload ?? {}) as {
        decision?: unknown
        feedback?: unknown
      }
      const decision =
        record.decision === 'once' || record.decision === 'session' || record.decision === 'deny'
          ? record.decision
          : null
      if (!decision) return false

      if (decision === 'session') {
        this.allowForSession(pending.sessionId, pending.request.approval.signature)
      }

      const answer: ApprovalAnswer = {
        decision,
        source: 'user',
        ...(typeof record.feedback === 'string' && record.feedback.trim()
          ? { feedback: record.feedback.trim().slice(0, 1000) }
          : {}),
      }
      this.finish(pending, answer)
      return true
    }

    const record = (payload ?? {}) as { answers?: unknown }
    if (!Array.isArray(record.answers)) return false
    if (!record.answers.every((row) => Array.isArray(row) && row.every((item) => typeof item === 'string'))) {
      return false
    }

    const answer: AskUserAnswer = {
      answers: (record.answers as string[][]).map((row) => row.map((item) => item.slice(0, 2000))),
      source: 'user',
    }
    this.finish(pending, answer)
    return true
  }

  /** Resolve every pending interaction of a run (stop/cancel/finish). */
  cancelRun(runId: string): void {
    for (const pending of [...this.pending.values()]) {
      if (pending.runId !== runId) continue
      this.finish(pending, this.cancelledAnswer(pending))
    }
  }

  cancelAll(): void {
    for (const pending of [...this.pending.values()]) {
      this.finish(pending, this.cancelledAnswer(pending))
    }
  }

  /** Session deletion: drop its allowlist so nothing survives the session. */
  clearSession(sessionId: string): void {
    this.allowed.delete(sessionId)
    for (const pending of [...this.pending.values()]) {
      if (pending.sessionId === sessionId) {
        this.finish(pending, this.cancelledAnswer(pending))
      }
    }
  }

  private requestApproval(id: string, payload: ApprovalPayload): Promise<ApprovalAnswer> {
    if (this.isAllowed(payload.sessionId, payload.signature)) {
      return Promise.resolve({ decision: 'once', source: 'session-allowlist' })
    }

    const timeoutMs = this.timeoutFor(payload.timeoutMs, this.approvalTimeoutMs)
    const request: InteractionRequest = {
      interactionId: id,
      kind: 'approval',
      approval: {
        ...payload,
        timeoutMs,
        expiresAt: this.now() + timeoutMs,
      },
    }

    return new Promise<ApprovalAnswer>((resolveAnswer) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.emitResolved(request)
        resolveAnswer({ decision: 'deny', source: 'timeout' })
      }, timeoutMs)

      this.pending.set(id, {
        request,
        sessionId: payload.sessionId,
        runId: payload.runId,
        timer,
        resolve: (value) => resolveAnswer(value as ApprovalAnswer),
      })
      this.emitRequested(request)
    })
  }

  private requestAskUser(id: string, payload: AskUserPayload): Promise<AskUserAnswer> {
    const timeoutMs = this.timeoutFor(payload.timeoutMs, this.askUserTimeoutMs)
    const request: InteractionRequest = {
      interactionId: id,
      kind: 'ask_user',
      askUser: {
        ...payload,
        timeoutMs,
        expiresAt: this.now() + timeoutMs,
      },
    }

    return new Promise<AskUserAnswer>((resolveAnswer) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.emitResolved(request)
        resolveAnswer({ answers: [], source: 'timeout' })
      }, timeoutMs)

      this.pending.set(id, {
        request,
        sessionId: payload.sessionId,
        runId: payload.runId,
        timer,
        resolve: (value) => resolveAnswer(value as AskUserAnswer),
      })
      this.emitRequested(request)
    })
  }

  private finish(pending: PendingInteraction, answer: ApprovalAnswer | AskUserAnswer): void {
    if (!this.pending.has(pending.request.interactionId)) return
    clearTimeout(pending.timer)
    this.pending.delete(pending.request.interactionId)
    this.emitResolved(pending.request)
    pending.resolve(answer)
  }

  private cancelledAnswer(pending: PendingInteraction): ApprovalAnswer | AskUserAnswer {
    return pending.request.kind === 'approval'
      ? { decision: 'deny', source: 'cancelled' }
      : { answers: [], source: 'cancelled' }
  }

  private emitRequested(request: InteractionRequest): void {
    const sessionId =
      request.kind === 'approval' ? request.approval.sessionId : request.askUser.sessionId
    const runId = request.kind === 'approval' ? request.approval.runId : request.askUser.runId
    this.emit({
      kind: 'event',
      type: 'interaction.requested',
      runId,
      sessionId,
      interaction: request,
    })
  }

  private emitResolved(request: InteractionRequest): void {
    const sessionId =
      request.kind === 'approval' ? request.approval.sessionId : request.askUser.sessionId
    const runId = request.kind === 'approval' ? request.approval.runId : request.askUser.runId
    this.emit({
      kind: 'event',
      type: 'interaction.resolved',
      runId,
      sessionId,
      interactionId: request.interactionId,
    })
  }

  private timeoutFor(requested: number, fallback: number): number {
    return Number.isFinite(requested) && requested > 0 ? Math.min(requested, fallback) : fallback
  }

  private allowForSession(sessionId: string, signature: string): void {
    const set = this.allowed.get(sessionId) ?? new Set<string>()
    set.add(signature)
    this.allowed.set(sessionId, set)
  }

  private isAllowed(sessionId: string, signature: string): boolean {
    return this.allowed.get(sessionId)?.has(signature) ?? false
  }
}