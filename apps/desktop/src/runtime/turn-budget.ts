/**
 * 执行预算感知（第二十三轮第一/第三阶段）。
 *
 * 这里只做「感知与收尾策略」，绝不代替宿主/评测预算闸门，也不自动提高或绕过任何
 * 请求/Token/费用/时长上限。目的：在预算接近耗尽或只剩最后一次模型请求时，让
 * 模型停止非关键探索与重复规划，优先给出准确的最终答复；交付物由宿主按真实
 * 文件改动确定性记录，不再要求模型为 `present` 单独消耗最后一次请求。
 */

export interface TurnBudgetLimits {
  /** 本轮最多可发起的模型请求次数（包含已经发起的请求）。 */
  maxRequests?: number
  /** 本轮最多可消耗的输入 Token（含缓存读/写，与预算闸门口径一致）。 */
  maxInputTokens?: number
  /** 本轮最多可消耗的输出 Token。 */
  maxOutputTokens?: number
  /** 本轮最多可消耗的费用（人民币，口径由调用方提供）。 */
  maxCostCny?: number
  /** 本轮最长执行时间（毫秒）。 */
  maxDurationMs?: number
  /** 为收尾预留的请求：自主验证（默认 1）。 */
  reserveVerificationRequests?: number
  /** 为收尾预留的请求：最终答复（默认 1）。 */
  reserveFinalAnswerRequests?: number
}

export interface TurnBudgetUsage {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
  /** 本次请求的估算费用（人民币）；不提供时不臆造费用消耗。 */
  costCny?: number
}

export type TurnBudgetPhase = 'disabled' | 'normal' | 'conserve' | 'final-answer-only' | 'exhausted'

export interface TurnBudgetSnapshot {
  configured: boolean
  phase: TurnBudgetPhase
  usedRequests: number
  remainingRequests: number | null
  maxRequests: number | null
  usedInputTokens: number
  remainingInputTokens: number | null
  maxInputTokens: number | null
  usedOutputTokens: number
  remainingOutputTokens: number | null
  maxOutputTokens: number | null
  usedCostCny: number
  remainingCostCny: number | null
  maxCostCny: number | null
  elapsedMs: number
  remainingDurationMs: number | null
  maxDurationMs: number | null
  /** 基于上一轮真实输入规模预估的下一轮上下文 Token 数。 */
  estimatedNextInputTokens: number | null
  /** 当前请求之后是否还具备发起一次工具后续请求的预算条件。 */
  followupRequestFeasible: boolean
  changedFiles: boolean
  verificationAttempted: boolean
  verificationPassed: boolean
  deliverablesDeclared: boolean
}

export const TURN_BUDGET_ENV = {
  maxRequests: 'NIOMA_TURN_BUDGET_MAX_REQUESTS',
  maxInputTokens: 'NIOMA_TURN_BUDGET_MAX_INPUT_TOKENS',
  maxOutputTokens: 'NIOMA_TURN_BUDGET_MAX_OUTPUT_TOKENS',
  maxCostCny: 'NIOMA_TURN_BUDGET_MAX_COST_CNY',
  maxDurationMs: 'NIOMA_TURN_BUDGET_MAX_DURATION_MS',
  reserveVerificationRequests: 'NIOMA_TURN_BUDGET_RESERVE_VERIFY',
  reserveFinalAnswerRequests: 'NIOMA_TURN_BUDGET_RESERVE_FINAL',
} as const

function nonNegativeNumber(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return undefined
  return value
}

function nonNegativeInteger(raw: string | undefined): number | undefined {
  const value = nonNegativeNumber(raw)
  return value === undefined ? undefined : Math.floor(value)
}

function positiveLimit(raw: string | undefined): number | undefined {
  const value = nonNegativeNumber(raw)
  return value !== undefined && value > 0 ? value : undefined
}

/** 从环境变量读取通用预算配置；缺省表示未启用预算感知，不改变普通会话行为。 */
export function parseTurnBudgetLimits(
  env: Record<string, string | undefined> = process.env,
): TurnBudgetLimits | undefined {
  const maxRequests = positiveLimit(env[TURN_BUDGET_ENV.maxRequests])
  const maxInputTokens = positiveLimit(env[TURN_BUDGET_ENV.maxInputTokens])
  const maxOutputTokens = positiveLimit(env[TURN_BUDGET_ENV.maxOutputTokens])
  const maxCostCny = positiveLimit(env[TURN_BUDGET_ENV.maxCostCny])
  const maxDurationMs = positiveLimit(env[TURN_BUDGET_ENV.maxDurationMs])
  if (
    maxRequests === undefined &&
    maxInputTokens === undefined &&
    maxOutputTokens === undefined &&
    maxCostCny === undefined &&
    maxDurationMs === undefined
  ) {
    return undefined
  }
  const reserveVerificationRequests = nonNegativeInteger(env[TURN_BUDGET_ENV.reserveVerificationRequests])
  const reserveFinalAnswerRequests = nonNegativeInteger(env[TURN_BUDGET_ENV.reserveFinalAnswerRequests])
  return {
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(maxCostCny !== undefined ? { maxCostCny } : {}),
    ...(maxDurationMs !== undefined ? { maxDurationMs } : {}),
    ...(reserveVerificationRequests !== undefined ? { reserveVerificationRequests } : {}),
    ...(reserveFinalAnswerRequests !== undefined ? { reserveFinalAnswerRequests } : {}),
  }
}

const VERIFICATION_COMMAND_PATTERN =
  /(?:^|[\s;&|])(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?(?:test|check|typecheck|lint|build)\b|(?:^|[\s;&|])(?:vitest|jest|pytest|mocha|tsc)\b|--noEmit/

/** 最终答复至少需要保留的输出 Token 估算。 */
const MIN_FINAL_ANSWER_OUTPUT_TOKENS = 256
/** 时间预算至少给最终答复保留的余量。 */
const MIN_FINAL_ANSWER_TIME_MS = 1500

function commandOf(name: string, input: unknown): string {
  if (name !== 'bash' && name !== 'shell_run' && name !== 'bash_background') return ''
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  const record = input as { command?: unknown; cmd?: unknown }
  if (typeof record.command === 'string') return record.command
  if (typeof record.cmd === 'string') return record.cmd
  return ''
}

function isVerificationCommand(name: string, input: unknown): boolean {
  const command = commandOf(name, input)
  return command.length > 0 && VERIFICATION_COMMAND_PATTERN.test(command)
}

function roundCny(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000
}

export interface TurnBudgetTrackerOptions {
  /** 测试可注入时钟；缺省使用 Date.now。 */
  now?: () => number
}

export class TurnBudgetTracker {
  private readonly maxRequests: number | null
  private readonly maxInputTokens: number | null
  private readonly maxOutputTokens: number | null
  private readonly maxCostCny: number | null
  private readonly maxDurationMs: number | null
  private readonly reserveVerification: number
  private readonly reserveFinal: number
  private readonly now: () => number
  private readonly startedAt: number
  private usedRequests = 0
  private usedInputTokens = 0
  private usedOutputTokens = 0
  private usedCostCny = 0
  private lastRequestInputTokens: number | null = null
  private lastRequestCostCny: number | null = null
  private lastRequestDurationMs: number | null = null
  private requestStartedAt: number | null = null
  private changedFiles = false
  private verificationAttempted = false
  private verificationPassed = false
  private deliverablesDeclared = false

  constructor(
    private readonly limits?: TurnBudgetLimits,
    options: TurnBudgetTrackerOptions = {},
  ) {
    this.maxRequests = limits?.maxRequests ?? null
    this.maxInputTokens = limits?.maxInputTokens ?? null
    this.maxOutputTokens = limits?.maxOutputTokens ?? null
    this.maxCostCny = limits?.maxCostCny ?? null
    this.maxDurationMs = limits?.maxDurationMs ?? null
    this.reserveVerification = limits?.reserveVerificationRequests ?? 1
    this.reserveFinal = limits?.reserveFinalAnswerRequests ?? 1
    this.now = options.now ?? Date.now
    this.startedAt = this.now()
  }

  /** 在一次模型请求真正发出前调用（包含压缩摘要等所有 Provider 请求）。 */
  onRequestStarted(): void {
    this.usedRequests += 1
    this.requestStartedAt = this.now()
  }

  /** 收到一条 assistant 消息的 usage 后累加（input 统计口径含缓存读/写）。 */
  onUsage(usage: TurnBudgetUsage | undefined | null): void {
    if (!usage) return
    const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    const normalizedInput = Math.max(0, input)
    this.usedInputTokens += normalizedInput
    this.usedOutputTokens += Math.max(0, usage.output ?? 0)
    if (normalizedInput > 0) this.lastRequestInputTokens = normalizedInput
    if (typeof usage.costCny === 'number' && Number.isFinite(usage.costCny) && usage.costCny >= 0) {
      this.usedCostCny = roundCny(this.usedCostCny + usage.costCny)
      this.lastRequestCostCny = usage.costCny
    }
    if (this.requestStartedAt !== null) {
      this.lastRequestDurationMs = Math.max(0, this.now() - this.requestStartedAt)
      this.requestStartedAt = null
    }
  }

  /** 记录一次工具执行结果，用于判断「已改代码但尚未验证」与是否已声明交付物。 */
  onToolExecuted(name: string, input: unknown, isError: boolean): void {
    if (!isError && name === 'present') {
      this.deliverablesDeclared = true
      return
    }
    if (!isError && (name === 'write' || name === 'edit')) {
      this.changedFiles = true
      // 代码再次修改后，之前的验证不再代表最新代码。
      this.verificationAttempted = false
      this.verificationPassed = false
      return
    }
    if (isVerificationCommand(name, input)) {
      this.verificationAttempted = true
      this.verificationPassed = !isError
    }
  }

  snapshot(): TurnBudgetSnapshot {
    const configured =
      this.maxRequests !== null ||
      this.maxInputTokens !== null ||
      this.maxOutputTokens !== null ||
      this.maxCostCny !== null ||
      this.maxDurationMs !== null
    const elapsedMs = Math.max(0, this.now() - this.startedAt)
    const remainingRequests =
      this.maxRequests !== null ? Math.max(0, this.maxRequests - this.usedRequests) : null
    const remainingInputTokens =
      this.maxInputTokens !== null ? Math.max(0, this.maxInputTokens - this.usedInputTokens) : null
    const remainingOutputTokens =
      this.maxOutputTokens !== null ? Math.max(0, this.maxOutputTokens - this.usedOutputTokens) : null
    const remainingCostCny =
      this.maxCostCny !== null ? roundCny(Math.max(0, this.maxCostCny - this.usedCostCny)) : null
    const remainingDurationMs =
      this.maxDurationMs !== null ? Math.max(0, this.maxDurationMs - elapsedMs) : null
    // 下一轮上下文 ≈ 上一轮输入 + 新增输出/工具结果余量（保守 5% + 256）。
    const estimatedNextInputTokens =
      this.lastRequestInputTokens === null
        ? null
        : Math.ceil(this.lastRequestInputTokens * 1.05) + 256

    let followupRequestFeasible = true
    if (configured) {
      // 当前请求会消耗一次请求额度；工具调用后的后续请求至少还要一次。
      if (remainingRequests !== null && remainingRequests < 2) followupRequestFeasible = false
      if (
        remainingInputTokens !== null &&
        estimatedNextInputTokens !== null &&
        remainingInputTokens < estimatedNextInputTokens * 2
      ) {
        followupRequestFeasible = false
      }
      if (
        remainingOutputTokens !== null &&
        remainingOutputTokens < MIN_FINAL_ANSWER_OUTPUT_TOKENS
      ) {
        followupRequestFeasible = false
      }
      if (
        remainingCostCny !== null &&
        this.lastRequestCostCny !== null &&
        this.lastRequestCostCny > 0 &&
        remainingCostCny < this.lastRequestCostCny * 2
      ) {
        followupRequestFeasible = false
      }
      if (
        remainingDurationMs !== null &&
        (remainingDurationMs < MIN_FINAL_ANSWER_TIME_MS ||
          (this.lastRequestDurationMs !== null &&
            remainingDurationMs < this.lastRequestDurationMs * 2 + MIN_FINAL_ANSWER_TIME_MS))
      ) {
        followupRequestFeasible = false
      }
    }

    let phase: TurnBudgetPhase = 'disabled'
    if (configured) {
      const tokensExhausted =
        (remainingInputTokens !== null && remainingInputTokens <= 0) ||
        (remainingOutputTokens !== null && remainingOutputTokens <= 0)
      const costExhausted = remainingCostCny !== null && remainingCostCny <= 0
      const timeExhausted = remainingDurationMs !== null && remainingDurationMs <= 0
      if ((remainingRequests !== null && remainingRequests <= 0) || tokensExhausted || costExhausted || timeExhausted) {
        phase = 'exhausted'
      } else if (
        (remainingRequests !== null && remainingRequests <= 1) ||
        (remainingRequests !== null && !followupRequestFeasible)
      ) {
        phase = 'final-answer-only'
      } else if (
        (remainingRequests !== null && remainingRequests <= this.reserveVerification + this.reserveFinal) ||
        (remainingInputTokens !== null &&
          this.maxInputTokens !== null &&
          remainingInputTokens <= Math.max(1000, Math.floor(this.maxInputTokens * 0.15))) ||
        (remainingInputTokens !== null &&
          estimatedNextInputTokens !== null &&
          remainingInputTokens <= estimatedNextInputTokens * 2) ||
        (remainingOutputTokens !== null && remainingOutputTokens <= 1000) ||
        (remainingCostCny !== null && this.maxCostCny !== null && remainingCostCny <= this.maxCostCny * 0.2) ||
        (remainingDurationMs !== null &&
          this.maxDurationMs !== null &&
          remainingDurationMs <= Math.max(MIN_FINAL_ANSWER_TIME_MS, this.maxDurationMs * 0.2)) ||
        !followupRequestFeasible
      ) {
        phase = 'conserve'
      } else {
        phase = 'normal'
      }
    }
    return {
      configured,
      phase,
      usedRequests: this.usedRequests,
      remainingRequests,
      maxRequests: this.maxRequests,
      usedInputTokens: this.usedInputTokens,
      remainingInputTokens,
      maxInputTokens: this.maxInputTokens,
      usedOutputTokens: this.usedOutputTokens,
      remainingOutputTokens,
      maxOutputTokens: this.maxOutputTokens,
      usedCostCny: this.usedCostCny,
      remainingCostCny,
      maxCostCny: this.maxCostCny,
      elapsedMs,
      remainingDurationMs,
      maxDurationMs: this.maxDurationMs,
      estimatedNextInputTokens,
      followupRequestFeasible,
      changedFiles: this.changedFiles,
      verificationAttempted: this.verificationAttempted,
      verificationPassed: this.verificationPassed,
      deliverablesDeclared: this.deliverablesDeclared,
    }
  }

  /**
   * 下一次模型请求是否应当隐藏工具声明。
   *
   * 预算已经不足以支撑「当前工具调用 + 后续最终答复」时，最后一条请求必须只
   * 产出最终回答；这里隐藏工具声明，而不是只在提示里“请求”模型别调用工具。
   * 未配置预算时恒为 false，普通会话行为不变。
   */
  shouldWithholdToolsForNextRequest(): boolean {
    const snapshot = this.snapshot()
    if (!snapshot.configured) return false
    if (snapshot.phase === 'exhausted') return true
    if (snapshot.phase === 'final-answer-only') return true
    return snapshot.phase === 'conserve' && !snapshot.followupRequestFeasible
  }

  /** 生成附加到当前模型上下文的预算与收尾提醒；未配置预算时返回 undefined。 */
  formatReminder(): string | undefined {
    const s = this.snapshot()
    if (!s.configured) return undefined
    const parts: string[] = []
    const metrics: string[] = []
    if (s.remainingRequests !== null) {
      metrics.push(`剩余模型请求 ${s.remainingRequests} 次（含本次）`)
    }
    if (s.remainingInputTokens !== null) {
      metrics.push(`剩余输入 Token 约 ${s.remainingInputTokens}`)
    }
    if (s.remainingOutputTokens !== null) {
      metrics.push(`剩余输出 Token 约 ${s.remainingOutputTokens}`)
    }
    if (s.remainingCostCny !== null) {
      metrics.push(`剩余费用约 ¥${s.remainingCostCny.toFixed(4)}`)
    }
    if (s.remainingDurationMs !== null) {
      metrics.push(`剩余时间约 ${Math.round(s.remainingDurationMs / 1000)} 秒`)
    }
    if (s.estimatedNextInputTokens !== null) {
      metrics.push(`下一轮预估上下文约 ${s.estimatedNextInputTokens} Token`)
    }
    if (metrics.length > 0) parts.push(`[执行预算] ${metrics.join('；')}。`)

    if (s.phase === 'final-answer-only') {
      parts.push(
        '这是最后一次可发起模型请求的机会：不要再调用任何工具，直接基于已有证据给出准确的最终答复；' +
          '如果仍有未完成工作或未运行的验证，必须如实说明剩余问题，不得声称已完成或已验证通过。',
      )
      if (s.changedFiles) {
        if (!s.verificationAttempted) {
          parts.push('代码已修改但尚未运行验证：在最终答复中明确说明验证未执行。')
        } else if (s.verificationPassed) {
          parts.push('已有最近一次成功验证证据：请基于该证据说明；交付物由宿主按真实改动记录，不要为 present 单独调用工具。')
        } else {
          parts.push('最近一次验证未通过：如实说明失败情况，不得把失败写成通过。')
        }
      }
      if (!s.deliverablesDeclared) {
        parts.push('交付物清单由宿主按真实文件改动生成；如用户明确要求交付说明，请在最终答复中说明。')
      }
    } else if (s.phase === 'conserve') {
      parts.push('预算接近上限：停止非关键探索、重复读取和重复规划；')
      if (!s.followupRequestFeasible) {
        parts.push('剩余预算不足以支撑工具调用后的后续请求：不要再为声明交付物或额外验证消耗请求，优先直接给出最终答复。')
      }
      if (s.changedFiles && !s.verificationAttempted) {
        parts.push(
          '当前已修改代码但尚未运行验证命令：下一次请求只运行必要的项目验证，' +
            '并保留最后一次请求给出最终答复，不要把仅写入代码当作完成。',
        )
      } else if (s.changedFiles && s.verificationPassed) {
        parts.push('已验证通过：若无其它必要修改，请尽快给出最终答复，保留剩余请求空间。')
      } else if (s.changedFiles) {
        parts.push('最近一次验证未通过：优先修复或如实说明阻塞，并保留最后一次请求给出最终答复。')
      } else {
        parts.push(
          '尚未完成必要修改：请直接完成修改，并保留最后一次请求给出最终答复；' +
            '如果之后无法验证，在最终答复中如实说明。',
        )
      }
    } else if (s.phase === 'exhausted') {
      parts.push(
        '模型请求预算已耗尽，不会再有新的模型请求：仅基于已有证据收尾，如实说明未验证或未完成的部分，不得伪造验证结果。',
      )
    }
    return parts.join(' ')
  }
}

export function createTurnBudgetTracker(limits?: TurnBudgetLimits): TurnBudgetTracker {
  return new TurnBudgetTracker(limits)
}
