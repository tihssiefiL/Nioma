import type {
  ApprovalAnswer,
  ApprovalPayload,
  AskUserAnswer,
  AskUserPayload,
  AskUserQuestion,
  HostRequest,
  InteractionRequest,
  InteractionSource,
  RemoteInteractionResponse,
  PlanAnswer,
  PlanPayload,
  RemoteApprovalDevice,
  SessionGrant,
  TurnAskAnswer,
} from '@nioma/protocol'
import { AUTO_ALL_SIGNATURE } from '@nioma/protocol'
import type { TurnPlan } from '@nioma/protocol'
import type { RuntimeEvent } from '@nioma/protocol'
import { redactSecrets } from './audit-log'

/** 方案跳过的签名：它不是命令签名，只在列表里占一行。 */
export const PLAN_BYPASS_SIGNATURE = 'plan-bypass'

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
  planTimeoutMs?: number
  now?: () => number
  /**
   * Fired once per interaction when it settles, whatever the outcome.
   *
   * The broker knows the fact (who decided, after how long); persisting it is
   * the host's job, so the broker stays storage-agnostic.
   */
  onSettled?: (record: SettledInteraction) => void
  /**
   * 任务级自动裁决（外部接管的 restricted_auto）：返回答案就不弹层，照常记一条
   * 自动事实；返回 null 走正常流程。权限边界仍由 WorkspaceGrant 把关。
   */
  decide?: (request: HostRequest) => { answer: unknown } | null
}

/** One interaction's outcome, as handed to the persistence hook. */
export interface SettledInteraction {
  sessionId: string
  runId: string
  interactionId: string
  kind: 'approval' | 'ask_user' | 'plan'
  verdict: 'approved' | 'denied' | 'answered' | 'unanswered'
  source: InteractionSource
  tool?: string
  ruleId?: string
  ruleTitle?: string
  /** 方案事实（`kind: 'plan'`）：用户当时审阅的那一版，不只是“批过”。 */
  plan?: TurnPlan
  /** 提问事实（`kind: 'ask_user'`）：问题与用户的选择配对保存。 */
  answers?: TurnAskAnswer[]
  /** 远程交互来源设备（`source: 'remote'`）。 */
  remoteDevice?: RemoteApprovalDevice
  /** Time the dialog was open before it settled. */
  waitedMs?: number
  at: number
}

interface PendingInteraction {
  request: InteractionRequest
  sessionId: string
  runId: string
  timer: ReturnType<typeof setTimeout>
  resolve: (value: unknown) => void
  /** When the dialog was raised; basis for `waitedMs`. */
  openedAt: number
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000
const DEFAULT_ASK_USER_TIMEOUT_MS = 600_000
/** 方案审批不催：用户可能在读代码判断这份计划是否可行。 */
const DEFAULT_PLAN_TIMEOUT_MS = 900_000

export class InteractionBroker {
  private readonly pending = new Map<string, PendingInteraction>()
  /**
   * sessionId → signature → 授权记录。值带上人话信息（规则、命令、时刻），
   * 而不是只存签名：用户要能在事后看见、并逐条撤回自己给过什么。
   */
  private readonly allowed = new Map<string, Map<string, SessionGrant>>()
  /** sessionId → 用户说过“本会话不用再提交方案”的时刻。仅内存，随会话关闭消失。 */
  private readonly planBypassed = new Map<string, number>()
  /**
   * sessionId → 开启“完全自动模式”的时刻（开启的时刻，不是每次自动批准的时刻）。
   *
   * 只存在内存：这是一个“本会话别再问我”的承诺，不能变成一个重启后仍生效的配置。
   * 记录时刻是为了让它出现在授权清单里、能被逐条撤销。
   */
  private readonly autoMode = new Map<string, number>()
  private readonly emit: (event: RuntimeEvent) => void
  private readonly approvalTimeoutMs: number
  private readonly askUserTimeoutMs: number
  private readonly planTimeoutMs: number
  private readonly now: () => number
  private readonly onSettled: ((record: SettledInteraction) => void) | undefined
  private readonly decide: ((request: HostRequest) => { answer: unknown } | null) | undefined

  constructor(options: InteractionBrokerOptions) {
    this.emit = options.emit
    this.decide = options.decide
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
    this.askUserTimeoutMs = options.askUserTimeoutMs ?? DEFAULT_ASK_USER_TIMEOUT_MS
    this.planTimeoutMs = options.planTimeoutMs ?? DEFAULT_PLAN_TIMEOUT_MS
    this.now = options.now ?? Date.now
    this.onSettled = options.onSettled
  }

  async handleHostRequest(request: HostRequest): Promise<unknown> {
    if (request.method === 'approval') {
      // 一次性审批（系统操作）：跳过完全自动模式与任务级自动裁决，必须由用户
      // 本人当场确认；也不走会话级允许列表（见 requestApproval）。
      if (request.payload.noAuto) return this.requestApproval(request.id, request.payload)
      // 完全自动：不建弹层，但照样落一条“自动批准”的事实，不然审计里会出现
      // 一条没有任何授权记录的高风险命令。
      if (this.isAutoMode(request.payload.sessionId)) {
        const answer: ApprovalAnswer = { decision: 'once', source: 'auto' }
        this.reportAuto({
          interactionId: request.id,
          kind: 'approval',
          approval: request.payload,
        }, answer)
        return answer
      }
      const auto = this.autoDecide(request)
      if (auto) return auto.answer
      return this.requestApproval(request.id, request.payload)
    }
    if (request.method === 'askUser') {
      // 全自动下“想问你”的实际含义是“想停下来确认”，而没人可问：回答“用户跳过”，
      // 工具本来就把这一结局与“用户答过”区分开，Agent 会按默认判断继续。
      if (this.isAutoMode(request.payload.sessionId)) {
        const answer: AskUserAnswer = { answers: [], source: 'auto' }
        this.reportAuto({
          interactionId: request.id,
          kind: 'ask_user',
          askUser: request.payload,
        }, answer)
        return answer
      }
      const auto = this.autoDecide(request)
      if (auto) return auto.answer
      return this.requestAskUser(request.id, request.payload)
    }
    if (request.method === 'planApproval') {
      if (this.isAutoMode(request.payload.sessionId)) {
        const answer: PlanAnswer = { decision: 'approve', planId: request.id, source: 'auto' }
        this.reportAuto({
          interactionId: request.id,
          kind: 'plan',
          plan: request.payload,
        }, answer)
        return answer
      }
      const auto = this.autoDecide(request)
      if (auto) return auto.answer
      return this.requestPlan(request.id, request.payload)
    }
    throw new Error(`InteractionBroker cannot handle host method: ${request.method}`)
  }

  /** 任务级自动裁决（如外部接管的 restricted_auto）：命中就不弹层，只落一条自动事实。 */
  private autoDecide(request: HostRequest): { answer: unknown } | null {
    const decided = this.decide?.(request)
    if (!decided) return null
    // 方案门禁靠 answer.planId 解锁（plan-tools 只在带 planId 时登记已批准）。
    // 自动路径没有 pending 交互，必须在这里补上，否则 write 会一直 PLAN_REQUIRED。
    if (request.method === 'planApproval') {
      const raw = decided.answer
      if (
        raw &&
        typeof raw === 'object' &&
        ((raw as { decision?: unknown }).decision === 'approve' ||
          (raw as { decision?: unknown }).decision === 'skip-session') &&
        !(raw as { planId?: unknown }).planId
      ) {
        const normalized = { ...(raw as Record<string, unknown>), planId: request.id }
        this.reportDecided(request, normalized)
        return { answer: normalized }
      }
    }
    this.reportDecided(request, decided.answer)
    return decided
  }

  /** 任务级策略自动裁决的事后审计：与完全自动模式同形，但由策略而非用户授权触发。 */
  private reportDecided(request: HostRequest, answer: unknown): void {
    let interaction: InteractionRequest
    if (request.method === 'approval') {
      interaction = {
        interactionId: request.id,
        kind: 'approval',
        approval: request.payload as ApprovalPayload,
      }
    } else if (request.method === 'planApproval') {
      interaction = {
        interactionId: request.id,
        kind: 'plan',
        plan: request.payload as PlanPayload,
      }
    } else if (request.method === 'askUser') {
      interaction = {
        interactionId: request.id,
        kind: 'ask_user',
        askUser: request.payload as AskUserPayload,
      }
    } else {
      return
    }
    this.reportSettled(
      interaction,
      answer as ApprovalAnswer | AskUserAnswer | PlanAnswer,
      this.now(),
    )
  }

  /**
   * 完全自动模式下的一次“没有弹层也有人答了”：只记审计，不入 pending。
   *
   * `waitedMs` 为 0 —— 这里确实等了 0 毫秒，它不是“审批很快”的估计值。
   */
  private reportAuto(
    request: InteractionRequest,
    answer: ApprovalAnswer | AskUserAnswer | PlanAnswer,
  ): void {
    this.reportSettled(request, answer, this.now())
  }

  /**
   * 本会话是否已被告知“不用再提交方案”。
   *
   * 只存在内存：重启后重新要求一次方案，比把一个永久的“别再问我”写进配置安全。
   */
  isPlanBypassed(sessionId: string): boolean {
    return this.planBypassed.has(sessionId)
  }

  /**
   * 本会话是否处于“完全自动模式”。
   *
   * 开启后审批、方案门禁与 Agent 提问都不再弹层：审批按“单次批准”回答、
   * 方案直接批准、提问回答“用户跳过”。WorkspaceGrant 不被绕过——没拿到授权的
   * 路径依然写不进去，全自动只取消“问人”，不取消边界。
   */
  isAutoMode(sessionId: string): boolean {
    return this.autoMode.has(sessionId)
  }

  /**
   * 开关本会话的完全自动模式。返回开关后的状态。
   *
   * 关掉时要清掉已排队的交互吗？不清：那些弹层是开启前就已经在等的请求，
   * 用户关开关的动作不该悄悄替它们做决定。
   */
  setAutoMode(sessionId: string, enabled: boolean): boolean {
    if (!sessionId) return false
    if (!enabled) {
      this.autoMode.delete(sessionId)
      return false
    }
    this.autoMode.set(sessionId, this.now())
    return true
  }

  /**
   * 本会话现存的授权，新的在前。方案跳过占一条（`plan-bypass`）。
   *
   * 只读快照：调用方拿到的是副本，改它不会影响允许列表。
   */
  listGrants(sessionId: string): SessionGrant[] {
    const grants = [...(this.allowed.get(sessionId)?.values() ?? [])].map((grant) => ({ ...grant }))
    const bypassedAt = this.planBypassed.get(sessionId)
    if (bypassedAt !== undefined) {
      grants.push({
        sessionId,
        signature: PLAN_BYPASS_SIGNATURE,
        kind: 'plan-bypass',
        detail: '本会话不再要求先提交执行方案',
        ruleTitle: '执行方案门禁',
        grantedAt: bypassedAt,
      })
    }
    const autoAt = this.autoMode.get(sessionId)
    if (autoAt !== undefined) {
      grants.push({
        sessionId,
        signature: AUTO_ALL_SIGNATURE,
        kind: 'auto-all',
        detail: '本会话不再询问任何审批：命令、写入范围、执行方案与 Agent 提问全部自动通过',
        ruleTitle: '完全自动模式',
        grantedAt: autoAt,
      })
    }
    return grants.sort((a, b) => b.grantedAt - a.grantedAt)
  }

  /**
   * 撤回一条会话授权。返回是否真的删掉了。
   *
   * 只改变“下一次还问不问”：已经跑完的命令和已批准的方案不会因此回滚，
   * 正在等待回答的弹窗也不受影响。
   */
  revokeGrant(sessionId: string, signature: string): boolean {
    if (signature === PLAN_BYPASS_SIGNATURE) return this.planBypassed.delete(sessionId)
    if (signature === AUTO_ALL_SIGNATURE) return this.autoMode.delete(sessionId)
    const grants = this.allowed.get(sessionId)
    if (!grants?.delete(signature)) return false
    if (grants.size === 0) this.allowed.delete(sessionId)
    return true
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

      // 一次性审批不允许「本会话」：按仅本次处理，不写会话级允许列表。
      const effectiveDecision =
        decision === 'session' && pending.request.approval.noAuto ? 'once' : decision
      if (effectiveDecision === 'session') {
        this.allowForSession(
          pending.sessionId,
          grantFromApproval(pending.request.approval, this.now()),
        )
      }

      const answer: ApprovalAnswer = {
        decision: effectiveDecision,
        source: 'user',
        ...(typeof record.feedback === 'string' && record.feedback.trim()
          ? { feedback: record.feedback.trim().slice(0, 1000) }
          : {}),
      }
      this.finish(pending, answer)
      return true
    }

    if (pending.request.kind === 'plan') {
      const record = (payload ?? {}) as { decision?: unknown; feedback?: unknown }
      const decision =
        record.decision === 'approve' ||
        record.decision === 'reject' ||
        record.decision === 'skip-session'
          ? record.decision
          : null
      if (!decision) return false

      // “本会话不用再问”只需记住事实，不用改配置：重启后重新征询一次。
      if (decision === 'skip-session') this.planBypassed.set(pending.sessionId, this.now())

      const answer: PlanAnswer = {
        decision,
        ...(decision === 'approve' ? { planId: pending.request.interactionId } : {}),
        // 跳过方案等价于本会话默许，记录来源时与审批的 allowlist 保持一致。
        source: decision === 'skip-session' ? 'session-allowlist' : 'user',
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

  /**
   * 远程交互回应（审批 / 提问 / 方案）：只接受已在等待的同类交互，
   * 不改写交互内容，也不授予本会话授权；来源记为 remote + 设备。
   * 返回是否真的裁决了一条待处理交互（项已失效/已由另一端处理时返回 false）。
   */
  respondRemoteInteraction(
    interactionId: string,
    response: RemoteInteractionResponse,
    device: RemoteApprovalDevice,
  ): boolean {
    const pending = this.pending.get(interactionId)
    if (!pending || !response || pending.request.kind !== response.kind) return false
    if (response.kind === 'approval') {
      if (response.decision !== 'approve' && response.decision !== 'deny') return false
      const answer: ApprovalAnswer = {
        decision: response.decision === 'approve' ? 'once' : 'deny',
        source: 'remote',
        remoteDevice: { id: device.id, name: device.name },
      }
      this.finish(pending, answer)
      return true
    }
    if (response.kind === 'plan') {
      if (response.decision !== 'approve' && response.decision !== 'reject') return false
      const feedback = typeof response.feedback === 'string' ? response.feedback.trim().slice(0, 1000) : ''
      const answer: PlanAnswer = {
        decision: response.decision,
        ...(response.decision === 'approve' ? { planId: pending.request.interactionId } : {}),
        source: 'remote',
        remoteDevice: { id: device.id, name: device.name },
        ...(feedback ? { feedback } : {}),
      }
      this.finish(pending, answer)
      return true
    }
    const rows = response.answers
    if (
      !Array.isArray(rows) ||
      !rows.every((row) => Array.isArray(row) && row.every((item) => typeof item === 'string'))
    ) {
      return false
    }
    const answer: AskUserAnswer = {
      answers: rows.map((row) => row.map((item) => item.slice(0, 2000))),
      source: 'remote',
      remoteDevice: { id: device.id, name: device.name },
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
    this.planBypassed.delete(sessionId)
    this.autoMode.delete(sessionId)
    for (const pending of [...this.pending.values()]) {
      if (pending.sessionId === sessionId) {
        this.finish(pending, this.cancelledAnswer(pending))
      }
    }
  }

  private requestApproval(id: string, payload: ApprovalPayload): Promise<ApprovalAnswer> {
    if (!payload.noAuto && this.isAllowed(payload.sessionId, payload.signature)) {
      // No dialog was raised, but the decision still happened: record it, or the
      // audit trail would show a command running with no recorded authorization.
      this.reportAllowlisted(id, payload)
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
        const answer: ApprovalAnswer = { decision: 'deny', source: 'timeout' }
        this.reportSettled(request, answer, this.now())
        resolveAnswer(answer)
      }, timeoutMs)

      this.pending.set(id, {
        request,
        sessionId: payload.sessionId,
        runId: payload.runId,
        timer,
        openedAt: this.now(),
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
        const answer: AskUserAnswer = { answers: [], source: 'timeout' }
        this.reportSettled(request, answer, this.now())
        resolveAnswer(answer)
      }, timeoutMs)

      this.pending.set(id, {
        request,
        sessionId: payload.sessionId,
        runId: payload.runId,
        timer,
        openedAt: this.now(),
        resolve: (value) => resolveAnswer(value as AskUserAnswer),
      })
      this.emitRequested(request)
    })
  }

  private requestPlan(id: string, payload: PlanPayload): Promise<PlanAnswer> {
    const timeoutMs = this.timeoutFor(payload.timeoutMs, this.planTimeoutMs)
    const request: InteractionRequest = {
      interactionId: id,
      kind: 'plan',
      plan: {
        ...payload,
        timeoutMs,
        expiresAt: this.now() + timeoutMs,
      },
    }

    return new Promise<PlanAnswer>((resolveAnswer) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        this.emitResolved(request)
        // 超时视为“没有批准”：不把沉默当成同意。
        const answer: PlanAnswer = { decision: 'reject', source: 'timeout' }
        this.reportSettled(request, answer, this.now())
        resolveAnswer(answer)
      }, timeoutMs)

      this.pending.set(id, {
        request,
        sessionId: payload.sessionId,
        runId: payload.runId,
        timer,
        openedAt: this.now(),
        resolve: (value) => resolveAnswer(value as PlanAnswer),
      })
      this.emitRequested(request)
    })
  }

  /** The allowlist answered instead of the user: same fact, different source. */
  private reportAllowlisted(interactionId: string, payload: ApprovalPayload): void {
    if (!this.onSettled) return
    try {
      this.onSettled({
        sessionId: payload.sessionId,
        runId: payload.runId,
        interactionId,
        kind: 'approval',
        verdict: 'approved',
        source: 'session-allowlist',
        tool: payload.toolName,
        ruleId: payload.rule.id,
        ruleTitle: payload.rule.title,
        waitedMs: 0,
        at: this.now(),
      })
    } catch {
      // Best effort only.
    }
  }

  private finish(
    pending: PendingInteraction,
    answer: ApprovalAnswer | AskUserAnswer | PlanAnswer,
  ): void {
    if (!this.pending.has(pending.request.interactionId)) return
    clearTimeout(pending.timer)
    this.pending.delete(pending.request.interactionId)
    this.emitResolved(pending.request)
    this.reportSettled(pending.request, answer, pending.openedAt)
    pending.resolve(answer)
  }

  /**
   * Tell the host how this interaction ended. Never throws: an audit failure
   * must not turn into a failed tool call.
   */  private reportSettled(
    request: InteractionRequest,
    answer: ApprovalAnswer | AskUserAnswer | PlanAnswer,
    openedAt: number,
  ): void {
    if (!this.onSettled) return
    const at = this.now()
    const source: InteractionSource = answer.source ?? 'user'

    if (request.kind === 'approval') {
      const approvalAnswer = answer as ApprovalAnswer
      const decision = approvalAnswer.decision
      try {
        this.onSettled({
          sessionId: request.approval.sessionId,
          runId: request.approval.runId,
          interactionId: request.interactionId,
          kind: 'approval',
          verdict: decision === 'deny' ? 'denied' : 'approved',
          source,
          tool: request.approval.toolName,
          ruleId: request.approval.rule.id,
          ruleTitle: request.approval.rule.title,
          ...(approvalAnswer.remoteDevice ? { remoteDevice: approvalAnswer.remoteDevice } : {}),
          waitedMs: Math.max(0, at - openedAt),
          at,
        })
      } catch {
        // Best effort only.
      }
      return
    }

    if (request.kind === 'plan') {
      const decision = (answer as PlanAnswer).decision
      const approved = decision === 'approve' || decision === 'skip-session'
      try {
        this.onSettled({
          sessionId: request.plan.sessionId,
          runId: request.plan.runId,
          interactionId: request.interactionId,
          kind: 'plan',
          verdict: approved ? 'approved' : 'denied',
          source,
          plan: toTurnPlan(request.plan),
          ...((answer as PlanAnswer).remoteDevice ? { remoteDevice: (answer as PlanAnswer).remoteDevice } : {}),
          waitedMs: Math.max(0, at - openedAt),
          at,
        })
      } catch {
        // Best effort only.
      }
      return
    }

    const answered = ((answer as AskUserAnswer).answers ?? []).some((row) => row.length > 0)
    try {
      this.onSettled({
        sessionId: request.askUser.sessionId,
        runId: request.askUser.runId,
        interactionId: request.interactionId,
        kind: 'ask_user',
        verdict: answered ? 'answered' : 'unanswered',
        source,
        answers: toTurnAskAnswers(
          request.askUser.questions,
          (answer as AskUserAnswer).answers ?? [],
        ),
        ...((answer as AskUserAnswer).remoteDevice
          ? { remoteDevice: (answer as AskUserAnswer).remoteDevice }
          : {}),
        waitedMs: Math.max(0, at - openedAt),
        at,
      })
    } catch {
      // Best effort only.
    }
  }

  private cancelledAnswer(pending: PendingInteraction): ApprovalAnswer | AskUserAnswer | PlanAnswer {
    if (pending.request.kind === 'plan') {
      // 被中断不是拒绝：记录来源，但门禁已经随这一轮结束了。
      return { decision: 'reject', source: 'cancelled' }
    }
    return pending.request.kind === 'approval'
      ? { decision: 'deny', source: 'cancelled' }
      : { answers: [], source: 'cancelled' }
  }

  private emitRequested(request: InteractionRequest): void {
    const { sessionId, runId } = interactionScope(request)
    this.emit({
      kind: 'event',
      type: 'interaction.requested',
      runId,
      sessionId,
      interaction: request,
    })
  }

  private emitResolved(request: InteractionRequest): void {
    const { sessionId, runId } = interactionScope(request)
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

  private allowForSession(sessionId: string, grant: SessionGrant): void {
    const grants = this.allowed.get(sessionId) ?? new Map<string, SessionGrant>()
    grants.set(grant.signature, grant)
    this.allowed.set(sessionId, grants)
  }

  private isAllowed(sessionId: string, signature: string): boolean {
    return this.allowed.get(sessionId)?.has(signature) ?? false
  }
}
/** One request's session/run, whatever kind it is. */
function interactionScope(request: InteractionRequest): { sessionId: string; runId: string } {
  if (request.kind === 'approval') {
    return { sessionId: request.approval.sessionId, runId: request.approval.runId }
  }
  if (request.kind === 'plan') {
    return { sessionId: request.plan.sessionId, runId: request.plan.runId }
  }
  return { sessionId: request.askUser.sessionId, runId: request.askUser.runId }
}

/**
 * Turn an approval payload into the record the grant list shows.
 *
 * The signature stays the allowlist key; `detail` is only for humans, so it is
 * redacted and bounded here instead of trusting the command text downstream.
 */
function grantFromApproval(payload: ApprovalPayload, grantedAt: number): SessionGrant {
  const writeScope = payload.rule.id === 'sandbox-write-scope'
  return {
    sessionId: payload.sessionId,
    signature: payload.signature,
    kind: writeScope ? 'write-scope' : 'command',
    detail: writeScope
      ? payload.signature.replace(/^write-scope:/, '')
      : redactSecrets(payload.command).slice(0, 200),
    ...(payload.cwd ? { cwd: payload.cwd } : {}),
    ruleTitle: payload.rule.title,
    grantedAt,
  }
}

/**
 * Snapshot of the plan the user actually saw, bounded before it reaches the log.
 *
 * The dialog enforces the same bounds, but the log must not trust the payload:
 * a hand-written host request could otherwise write an unbounded blob into
 * `events.jsonl`, which is read whole on every session open.
 */
/**
 * Pair each question with what the user picked, bounded like the plan snapshot.
 *
 * The answers array is indexed by question position (the dialog submits one row
 * per question), so a row without a matching question is dropped rather than
 * silently attached to the wrong one.
 */
function toTurnAskAnswers(
  questions: AskUserQuestion[],
  answers: string[][],
): TurnAskAnswer[] {
  return questions.map((question, index) => ({
    header: String(question.header ?? '').slice(0, 200),
    question: String(question.question ?? '').slice(0, 500),
    picks: (answers[index] ?? [])
      .map((pick) => String(pick).slice(0, 300))
      .filter((pick) => pick.length > 0)
      .slice(0, 10),
  }))
}

function toTurnPlan(payload: PlanPayload): TurnPlan {
  const lines = (value: string[] | undefined, limit: number, maxChars: number): string[] | undefined => {
    if (!Array.isArray(value) || value.length === 0) return undefined
    return value.slice(0, limit).map((line) => String(line).slice(0, maxChars))
  }
  const steps = lines(payload.steps, 20, 300) ?? []
  const scope = lines(payload.scope, 20, 200)
  const verification = lines(payload.verification, 10, 300)
  const risks = lines(payload.risks, 10, 300)
  return {
    goal: String(payload.goal ?? '').slice(0, 500),
    steps,
    ...(scope ? { scope } : {}),
    ...(verification ? { verification } : {}),
    ...(risks ? { risks } : {}),
  }
}
