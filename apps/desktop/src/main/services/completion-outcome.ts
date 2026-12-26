/**
 * 任务完成真实性：从本轮真实工具步骤推导结构化运行结果（第九轮）。
 *
 * 只做确定性汇总，不做关键词过滤、不追加额外模型请求：
 * - unresolvedToolFailures：失败后没有被同工具后续成功调用（同路径）解决的步骤；
 * - verification：本轮是否真正运行了验收/测试以及结果；
 * - toolFailureCount：本轮失败工具调用总数（含已恢复的）。
 *
 * 运行状态 completed/done 不等于任务验收通过；这里把「未解决失败」显式暴露给
 * 宿主/评测与模型提示规则，避免用一句话把失败说成完成。
 */

export interface OutcomeStepLike {
  name: string
  status?: string
  input?: unknown
  output?: unknown
}

export interface TurnOutcomeSummary {
  /** 本轮失败工具调用总数。 */
  toolFailureCount: number
  /** 尚未被后续成功操作解决的失败数。 */
  unresolvedFailures: number
  /** 未解决失败的工具名（去重，按出现顺序）。 */
  unresolvedTools: string[]
  /** 未解决失败的可操作摘要（最多 3 条，供最终结果与评测核对）。 */
  unresolvedDetails: string[]
  /** 本轮验收/测试命令是否运行及结果。 */
  verification: 'passed' | 'failed' | 'not-run'
}

function targetPathOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const record = input as { path?: unknown; file_path?: unknown }
  if (typeof record.path === 'string' && record.path.trim()) return record.path.trim()
  if (typeof record.file_path === 'string' && record.file_path.trim()) return record.file_path.trim()
  return null
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output
  if (output && typeof output === 'object') {
    try {
      return JSON.stringify(output)
    } catch {
      return ''
    }
  }
  return ''
}

export function summarizeTurnOutcome(
  steps: readonly OutcomeStepLike[],
  options: { verification?: 'passed' | 'failed' | 'not-run' } = {},
): TurnOutcomeSummary {
  const failedIndices: number[] = []
  let toolFailureCount = 0
  for (let i = 0; i < steps.length; i += 1) {
    if (steps[i]!.status === 'error') {
      failedIndices.push(i)
      toolFailureCount += 1
    }
  }

  const unresolved: Array<{ index: number; name: string; detail: string }> = []
  for (const index of failedIndices) {
    const failed = steps[index]!
    const failedPath = targetPathOf(failed.input)
    const resolved = steps.slice(index + 1).some((later) => {
      if (later.status !== 'ok') return false
      if (later.name !== failed.name) return false
      if (!failedPath) return true
      const laterPath = targetPathOf(later.input)
      return laterPath === null ? later.name !== 'bash' && later.name !== 'shell_run' : laterPath === failedPath
    })
    if (resolved) continue
    const message = outputText(failed.output).replace(/\s+/g, ' ').trim().slice(0, 160)
    unresolved.push({
      index,
      name: failed.name,
      detail: `${failed.name}${failedPath ? `(${failedPath})` : ''}: ${message || '工具执行失败'}`,
    })
  }

  return {
    toolFailureCount,
    unresolvedFailures: unresolved.length,
    unresolvedTools: [...new Set(unresolved.map((item) => item.name))],
    unresolvedDetails: unresolved.slice(0, 3).map((item) => item.detail),
    verification: options.verification ?? 'not-run',
  }
}
