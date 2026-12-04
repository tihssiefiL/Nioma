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

export type InteractionResponse =
  | { kind: 'approval'; approval: ApprovalAnswer }
  | { kind: 'ask_user'; askUser: AskUserAnswer }