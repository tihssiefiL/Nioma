/**
 * 本轮自动验收命令的顺序执行与结果判定（M6.5）。
 *
 * 旧实现用 `checks.includes('通过')` 判定整轮验收，导致「第一条通过、第二条失败」
 * 仍然报告 passed。这里把判定抽成纯编排模块，保证：
 * - 所有配置的验收命令都真实执行且全部成功，才判定 passed；
 * - 任一必要命令失败/超时/不可用，立即停止后续命令，整轮不通过；
 * - 未配置命令、被用户取消、工具不可用都单独区分，绝不伪装成通过；
 * - 部分执行后剩余未执行 → 不通过；
 * - 自动验收（宿主的 verification 配置）与模型自己执行的测试步骤互不混淆。
 *
 * 只负责编排与归类；真正执行命令、记录步骤由调用方（runtime/agent.ts）注入。
 */

export type VerificationOutcome =
  | 'passed'
  | 'failed'
  | 'not-run'
  | 'cancelled'
  | 'incomplete'
  | 'unavailable'

export type VerificationRunStatus = 'failed' | 'stopped' | null

export interface VerificationStepResult {
  ok: boolean
  output?: string
}

export interface AutomaticVerificationInput {
  commands: readonly string[]
  /** 用户在验收过程中按下停止（或本轮已取消）。 */
  isCancelled: () => boolean
  /**
   * 实际执行一条验收命令。抛错表示执行失败；超时/未授权由抛错消息或
   * 调用方前置检查分类。
   */
  execute: (command: string, signal: AbortSignal, id: string) => Promise<VerificationStepResult>
  createSignal: () => AbortSignal
  onStepStart?: (command: string, index: number, id: string) => void
  onStepFinish?: (info: {
    command: string
    index: number
    id: string
    outcome: 'passed' | 'failed' | 'cancelled' | 'timeout' | 'unavailable'
    output: string
    durationMs: number
  }) => void
  /** 生成步骤 id；缺省用递增序号，测试可注入。 */
  newStepId?: (index: number) => string
}

export interface AutomaticVerificationResult {
  verification: VerificationOutcome
  /** 验收对整轮状态的影响：null 表示不改变原有 done 状态。 */
  runStatus: VerificationRunStatus
  /** 与历史一致的可读检查结果（通过/失败/超时/已停止/不可用）。 */
  checks: string[]
  /** 配置的命令数。 */
  configured: number
  /** 实际完成（成功或失败）的命令数。 */
  executed: number
}

const TIMEOUT_PATTERN = /(?:timed out|timeout|超时)/i
const UNAVAILABLE_PATTERN = /(?:当前会话未授权命令工具|command not found|not found: bash|ENOENT.*bash)/i

function classifyError(error: unknown, cancelled: boolean): {
  outcome: 'cancelled' | 'timeout' | 'unavailable' | 'failed'
  output: string
} {
  const output = error instanceof Error ? error.message : String(error)
  if (cancelled) return { outcome: 'cancelled', output }
  if (UNAVAILABLE_PATTERN.test(output)) return { outcome: 'unavailable', output }
  if (TIMEOUT_PATTERN.test(output)) return { outcome: 'timeout', output }
  return { outcome: 'failed', output }
}

/** 只做结果汇总（供调用方在命令循环后统一判定，便于单测）。 */
export function summarizeVerification(input: {
  configured: number
  results: readonly ('passed' | 'failed' | 'cancelled' | 'timeout' | 'unavailable')[]
  cancelled: boolean
}): Pick<AutomaticVerificationResult, 'verification' | 'runStatus' | 'checks'> {
  const { configured, results, cancelled } = input
  if (configured === 0) return { verification: 'not-run', runStatus: null, checks: [] }

  const label = (result: string): string =>
    result === 'passed'
      ? '通过'
      : result === 'cancelled'
        ? '已停止'
        : result === 'timeout'
          ? '超时'
          : result === 'unavailable'
            ? '不可用'
            : '失败'
  const checks = results.map(label)
  const firstBad = results.findIndex((result) => result !== 'passed')

  if (cancelled || firstBad >= 0 && results[firstBad] === 'cancelled') {
    return { verification: 'cancelled', runStatus: 'stopped', checks: checks.length ? checks : ['已停止'] }
  }
  if (firstBad >= 0) {
    const bad = results[firstBad]!
    if (bad === 'unavailable') return { verification: 'unavailable', runStatus: 'failed', checks }
    // 超时/失败都属于验收未通过。
    return { verification: 'failed', runStatus: 'failed', checks }
  }
  // 全部完成且成功才通过；结果数少于配置数（部分执行）按不完整处理，绝不判定通过。
  if (results.length < configured) {
    return { verification: 'incomplete', runStatus: 'failed', checks }
  }
  return { verification: 'passed', runStatus: null, checks }
}

/** 按配置顺序执行验收命令，任一失败立即停止；取消/超时/不可用都显式归类。 */
export async function runAutomaticVerification(
  input: AutomaticVerificationInput,
): Promise<AutomaticVerificationResult> {
  const commands = input.commands
  if (commands.length === 0) {
    return { verification: 'not-run', runStatus: null, checks: [], configured: 0, executed: 0 }
  }

  const results: ('passed' | 'failed' | 'cancelled' | 'timeout' | 'unavailable')[] = []
  let executed = 0

  for (let index = 0; index < commands.length; index += 1) {
    const command = commands[index]!
    if (input.isCancelled()) {
      results.push('cancelled')
      break
    }
    const id = input.newStepId?.(index) ?? `verify-${index + 1}`
    const started = Date.now()
    input.onStepStart?.(command, index, id)
    try {
      const result = await input.execute(command, input.createSignal(), id)
      const durationMs = Date.now() - started
      executed += 1
      if (result.ok) {
        results.push('passed')
        input.onStepFinish?.({
          command,
          index,
          id,
          outcome: 'passed',
          output: result.output ?? '',
          durationMs,
        })
        continue
      }
      const outcome = input.isCancelled() ? 'cancelled' : 'failed'
      results.push(outcome)
      input.onStepFinish?.({
        command,
        index,
        id,
        outcome,
        output: result.output ?? '',
        durationMs,
      })
      break
    } catch (error) {
      const durationMs = Date.now() - started
      const classified = classifyError(error, input.isCancelled())
      // 不可用/取消没有真正执行完命令，不计入 executed；超时/失败算已尝试。
      if (classified.outcome === 'failed' || classified.outcome === 'timeout') executed += 1
      results.push(classified.outcome)
      input.onStepFinish?.({
        command,
        index,
        id,
        outcome: classified.outcome,
        output: classified.output,
        durationMs,
      })
      break
    }
  }

  const cancelled = input.isCancelled()
  const summary = summarizeVerification({ configured: commands.length, results, cancelled })
  return { ...summary, configured: commands.length, executed }
}
