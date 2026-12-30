/**
 * 执行预算感知（第二十三轮第一阶段）。
 *
 * 这里只做「感知与提示」，绝不代替宿主/评测预算闸门，也不自动提高或绕过任何
 * 请求/Token 上限。目的：在剩余请求接近耗尽时，让模型提前停止非关键探索与重复
 * 规划，为「自主验证」与「最终答复」保留执行空间，并如实报告验证状态。
 */

export interface TurnBudgetLimits {
  /** 本轮最多可发起的模型请求次数（包含已经发起的请求）。 */
  maxRequests?: number
  /** 本轮最多可消耗的输入 Token（含缓存读/写，与预算闸门口径一致）。 */
  maxInputTokens?: number
  /** 本轮最多可消耗的输出 Token。 */
  maxOutputTokens?: number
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
  changedFiles: boolean
  verificationAttempted: boolean
  verificationPassed: boolean
}

export const TURN_BUDGET_ENV = {
  maxRequests: 'NIOMA_TURN_BUDGET_MAX_REQUESTS',
  maxInputTokens: 'NIOMA_TURN_BUDGET_MAX_INPUT_TOKENS',
  maxOutputTokens: 'NIOMA_TURN_BUDGET_MAX_OUTPUT_TOKENS',
  reserveVerificationRequests: 'NIOMA_TURN_BUDGET_RESERVE_VERIFY',
  reserveFinalAnswerRequests: 'NIOMA_TURN_BUDGET_RESERVE_FINAL',
} as const

function positiveInteger(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

function positiveLimit(raw: string | undefined): number | undefined {
  const value = positiveInteger(raw)
  return value !== undefined && value > 0 ? value : undefined
}

/** 从环境变量读取通用预算配置；缺省表示未启用预算感知，不改变普通会话行为。 */
export function parseTurnBudgetLimits(
  env: Record<string, string | undefined> = process.env,
): TurnBudgetLimits | undefined {
  const maxRequests = positiveLimit(env[TURN_BUDGET_ENV.maxRequests])
  const maxInputTokens = positiveLimit(env[TURN_BUDGET_ENV.maxInputTokens])
  const maxOutputTokens = positiveLimit(env[TURN_BUDGET_ENV.maxOutputTokens])
  if (
    maxRequests === undefined &&
    maxInputTokens === undefined &&
    maxOutputTokens === undefined
  ) {
    return undefined
  }
  const reserveVerificationRequests = positiveInteger(env[TURN_BUDGET_ENV.reserveVerificationRequests])
  const reserveFinalAnswerRequests = positiveInteger(env[TURN_BUDGET_ENV.reserveFinalAnswerRequests])
  return {
    ...(maxRequests !== undefined ? { maxRequests } : {}),
    ...(maxInputTokens !== undefined ? { maxInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(reserveVerificationRequests !== undefined ? { reserveVerificationRequests } : {}),
    ...(reserveFinalAnswerRequests !== undefined ? { reserveFinalAnswerRequests } : {}),
  }
}

const VERIFICATION_COMMAND_PATTERN =
  /(?:^|[\s;&|])(?:bun|npm|pnpm|yarn|deno)\s+(?:run\s+)?(?:test|check|typecheck|lint|build)\b|(?:^|[\s;&|])(?:vitest|jest|pytest|mocha|tsc)\b|--noEmit/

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

export class TurnBudgetTracker {
  private readonly maxRequests: number | null
  private readonly maxInputTokens: number | null
  private readonly maxOutputTokens: number | null
  private readonly reserveVerification: number
  private readonly reserveFinal: number
  private usedRequests = 0
  private usedInputTokens = 0
  private usedOutputTokens = 0
  private changedFiles = false
  private verificationAttempted = false
  private verificationPassed = false

  constructor(private readonly limits?: TurnBudgetLimits) {
    this.maxRequests = limits?.maxRequests ?? null
    this.maxInputTokens = limits?.maxInputTokens ?? null
    this.maxOutputTokens = limits?.maxOutputTokens ?? null
    this.reserveVerification = limits?.reserveVerificationRequests ?? 1
    this.reserveFinal = limits?.reserveFinalAnswerRequests ?? 1
  }

  /** 在一次模型请求真正发出前调用（包含压缩摘要等所有 Provider 请求）。 */
  onRequestStarted(): void {
    this.usedRequests += 1
  }

  /** 收到一条 assistant 消息的 usage 后累加（input 统计口径含缓存读/写）。 */
  onUsage(usage: TurnBudgetUsage | undefined | null): void {
    if (!usage) return
    const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    this.usedInputTokens += Math.max(0, input)
    this.usedOutputTokens += Math.max(0, usage.output ?? 0)
  }

  /** 记录一次工具执行结果，用于判断「已改代码但尚未验证」。 */
  onToolExecuted(name: string, input: unknown, isError: boolean): void {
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
      this.maxRequests !== null || this.maxInputTokens !== null || this.maxOutputTokens !== null
    const remainingRequests =
      this.maxRequests !== null ? Math.max(0, this.maxRequests - this.usedRequests) : null
    const remainingInputTokens =
      this.maxInputTokens !== null ? Math.max(0, this.maxInputTokens - this.usedInputTokens) : null
    const remainingOutputTokens =
      this.maxOutputTokens !== null ? Math.max(0, this.maxOutputTokens - this.usedOutputTokens) : null
    let phase: TurnBudgetPhase = 'disabled'
    if (configured) {
      const tokensExhausted =
        (remainingInputTokens !== null && remainingInputTokens <= 0) ||
        (remainingOutputTokens !== null && remainingOutputTokens <= 0)
      if ((remainingRequests !== null && remainingRequests <= 0) || tokensExhausted) {
        phase = 'exhausted'
      } else if (remainingRequests !== null && remainingRequests <= 1) {
        phase = 'final-answer-only'
      } else if (
        (remainingRequests !== null && remainingRequests <= this.reserveVerification + this.reserveFinal) ||
        (remainingInputTokens !== null &&
          this.maxInputTokens !== null &&
          remainingInputTokens <= Math.max(1000, Math.floor(this.maxInputTokens * 0.15))) ||
        (remainingOutputTokens !== null && remainingOutputTokens <= 1000)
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
      changedFiles: this.changedFiles,
      verificationAttempted: this.verificationAttempted,
      verificationPassed: this.verificationPassed,
    }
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
    if (metrics.length > 0) parts.push(`[执行预算] ${metrics.join('；')}。`)

    if (s.phase === 'final-answer-only') {
      if (s.changedFiles) {
        parts.push(
          '只剩最后 1 次模型请求：不要再调用任何工具，直接基于已有证据给出最终答复；' +
            '未实际运行或未完成的验证必须如实说明，不得声称已验证通过。',
        )
        if (!s.verificationAttempted) {
          parts.push('代码已修改但尚未运行验证：在最终答复中明确说明验证未执行。')
        }
      } else {
        parts.push(
          '只剩最后 1 次模型请求：不要再做非关键探索、重复读取或重复规划；' +
            '如果还存在必要修改，直接完成修改；否则直接给出最终答复并如实说明未完成部分，不得声称已验证通过。',
        )
      }
    } else if (s.phase === 'conserve') {
      parts.push('预算接近上限：停止非关键探索、重复读取和重复规划；')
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
