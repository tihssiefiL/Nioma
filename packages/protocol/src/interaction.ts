/**
 * Human-in-the-loop interactions: two distinct primitives that must not be
 * mixed — `approval` is an authorization gate in front of a risky tool call,
 * `ask_user` is a clarification question that gathers missing information.
 */

export interface RiskRuleInfo {
  id: string
  title: string
  reason: string
}

export interface ApprovalPayload {
  sessionId: string
  runId: string
  toolName: string
  /** Exact command text that will run if approved. */
  command: string
  cwd: string
  /**
   * Opaque allowlist key derived from the normalized command + cwd. A
   * "this session" grant only covers this exact signature.
   */
  signature: string
  rule: RiskRuleInfo
  /** Human-readable impact preview: what the command would affect. */
  preview: string[]
  /** How long the dialog waits before auto-denying. */
  timeoutMs: number
  /** Broker-filled absolute deadline (epoch ms) for UI countdowns. */
  expiresAt?: number
}

export type ApprovalDecision = 'once' | 'session' | 'deny'

export type InteractionSource = 'user' | 'session-allowlist' | 'timeout' | 'cancelled'

export interface ApprovalAnswer {
  decision: ApprovalDecision
  source?: InteractionSource
  feedback?: string
}

export interface AskUserOption {
  label: string
  description?: string
}

export interface AskUserQuestion {
  id: string
  /** Short label shown above the question. */
  header: string
  question: string
  options?: AskUserOption[]
  multiple?: boolean
  allowCustom?: boolean
}

export interface AskUserPayload {
  sessionId: string
  runId: string
  questions: AskUserQuestion[]
  timeoutMs: number
  expiresAt?: number
}

export interface AskUserAnswer {
  /** One entry per question, holding selected option labels and/or custom text. */
  answers: string[][]
  source?: InteractionSource
}

/**
 * 一次任务的执行方案：动手改文件之前，先让用户看清要做什么、改哪里、怎么验收。
 *
 * 这是 `approval` 之外的第三种交互，不是 "每个工具问一次"。它与审批共用弹层与
 * 审计，但语义不同：审批问的是“这条命令能不能跑”，方案问的是“这件事这么做行不行”。
 */
export interface PlanPayload {
  sessionId: string
  runId: string
  /** 一句话目标：这次要把什么事做成。 */
  goal: string
  /** 计划步骤，按执行顺序；不要写成实现细节的长篇。 */
  steps: string[]
  /** 预计涉及的文件 / 目录 / 模块。 */
  scope: string[]
  /** 怎么验证做完且没改坏（命令或检查项）。 */
  verification: string[]
  /** 主要风险与回滚方式；没有就省略。 */
  risks?: string[]
  /** How long the dialog waits before auto-rejecting. */
  timeoutMs: number
  /** Broker-filled absolute deadline (epoch ms) for UI countdowns. */
  expiresAt?: number
}

/**
 * 用户的裁决：
 * - `approve` 批准本次方案，当次运行内允许改文件；
 * - `reject` 要求调整，`feedback` 会原样回给模型；
 * - `skip-session` 本会话不再要求方案，直接执行（仍受命令风险审批约束）。
 */
export type PlanDecision = 'approve' | 'reject' | 'skip-session'

export interface PlanAnswer {
  decision: PlanDecision
  /** 批准后的方案 id（等于交互 id），用于溯源；拒绝时没有。 */
  planId?: string
  feedback?: string
  source?: InteractionSource
}

/** One outstanding interaction, as delivered to the renderer. */
export type InteractionRequest =
  | {
      interactionId: string
      kind: 'approval'
      approval: ApprovalPayload
    }
  | {
      interactionId: string
      kind: 'ask_user'
      askUser: AskUserPayload
    }
  | {
      interactionId: string
      kind: 'plan'
      plan: PlanPayload
    }

export type InteractionResponse =
  | { kind: 'approval'; approval: ApprovalAnswer }
  | { kind: 'ask_user'; askUser: AskUserAnswer }
  | { kind: 'plan'; plan: PlanAnswer }