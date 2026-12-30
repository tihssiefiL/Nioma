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
  /** Broker-filled absolute deadline (epoch ms) while this dialog is on screen. */
  expiresAt?: number
  /** Broker-filled remaining budget (ms); frozen while queued or paused. */
  remainingMs?: number
  /**
   * 一次性审批：跳过完全自动模式、任务级自动裁决与会话级允许列表，
   * 且「本会话」答复按「仅本次」处理。系统操作（安装 / 启动服务）必须用它，
   * 禁止自动同意、记住全部或重放。
   */
  noAuto?: boolean
}

export type ApprovalDecision = 'once' | 'session' | 'deny'

/**
 * 一条会话级授权：用户在审批里选了“本会话”之后留下的记录。
 *
 * 授权只活在主进程内存里，随会话删除或应用退出消失。把列表交回给用户，
 * 是因为“允许过一次、以后都不问”必须是可见且能撤回的，不能只留在弹窗那一瞬。
 */
export type SessionGrantKind = 'command' | 'write-scope' | 'plan-bypass' | 'auto-all'

/**
 * “完全自动模式”在授权清单里的签名。它不是命令签名，只占一行：
 * 用户要能从同一个清单里撤销它，而不是只能想起来「我好像开过」。
 */
export const AUTO_ALL_SIGNATURE = 'auto-all'

export interface SessionGrant {
  sessionId: string
  /** 允许列表键：命令签名、`write-scope:<路径>` 或 `plan-bypass`。 */
  signature: string
  kind: SessionGrantKind
  /** 展示用：已脱敏的命令片段，或获准写入的路径。 */
  detail: string
  /** 命令授权时的执行目录。 */
  cwd?: string
  /** 触发这条授权的人话规则名。 */
  ruleTitle: string
  /** 授权时刻（epoch ms），列表按它倒序。 */
  grantedAt: number
}

export type InteractionSource =
  | 'user'
  | 'controller'
  | 'session-allowlist'
  | 'timeout'
  | 'cancelled'
  | 'auto'
  | 'remote'

/** 远程审批的来源设备（id 与名称；身份由请求签名与桌面设备表校验）。 */
export interface RemoteApprovalDevice {
  id: string
  name: string
}

export interface ApprovalAnswer {
  decision: ApprovalDecision
  source?: InteractionSource
  feedback?: string
  /** 仅 source 为 remote 时存在：哪台已配对设备做出的决议。 */
  remoteDevice?: RemoteApprovalDevice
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
  remainingMs?: number
}

export interface AskUserAnswer {
  /** One entry per question, holding selected option labels and/or custom text. */
  answers: string[][]
  source?: InteractionSource
  /** 仅 source 为 remote 时存在：哪台已配对设备做出的回应。 */
  remoteDevice?: RemoteApprovalDevice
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
  /** Broker-filled absolute deadline (epoch ms) while this dialog is on screen. */
  expiresAt?: number
  /** Broker-filled remaining budget (ms); frozen while queued or paused. */
  remainingMs?: number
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
  /** 仅 source 为 remote 时存在：哪台已配对设备做出的回应。 */
  remoteDevice?: RemoteApprovalDevice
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

/**
 * 一条待处理交互的权威计时状态（主进程 broker 持有，渲染层只读）。
 *
 * 同一时刻最多只有一条 `active`：排队与切走后的请求不计时，剩余时间冻结在
 * `remainingMs`。真正展示后由主进程 starts/resumes 计时并给出 `expiresAt`。
 */
export interface InteractionTiming {
  interactionId: string
  active: boolean
  /** 仅 active 时存在：绝对截止时间（epoch ms）。 */
  expiresAt?: number
  /** active 时为此刻剩余毫秒；暂停/排队时为冻结的剩余毫秒。 */
  remainingMs: number
  timeoutMs: number
}

/** `agent:activate` 的结果：主进程确认激活了哪一条，并回传全部待处理项的权威计时。 */
export interface InteractionActivationResult {
  activeId: string | null
  timings: InteractionTiming[]
}