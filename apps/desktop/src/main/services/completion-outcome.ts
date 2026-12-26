/**
 * 任务完成真实性：从本轮真实工具步骤推导结构化运行结果（第九轮 / M6.5）。
 *
 * 只做确定性汇总，不做关键词过滤、不追加额外模型请求。
 * M6.5 修正：旧实现「同工具名 + 同路径后续成功 = 已解决」会把无关操作误判为恢复
 * （bun test 失败后 pwd 成功也被清掉）。现在按「操作目标 + 真实恢复证据」判断：
 *
 * - 命令类（bash / shell_run / 自动验收）：目标 = 规范化命令 + 工作目录。
 *   只有后续同一命令、同一目录真正成功才算恢复；含动态/复合 Shell 语法时不做
 *   归一化，必须原文完全一致。pwd/ls/typecheck 成功不能清除测试失败。
 * - edit：目标 = 路径 + 期望写入的新文本。后续成功编辑同一路径且写入同一目标文本
 *   （或磁盘上最终内容已包含目标文本）才算恢复；同文件无关修改不算。
 * - write：目标 = 路径 + 期望内容。后续成功写入同一路径且内容一致，或磁盘上最终
 *   内容与期望一致（其他合法方式落地），才算恢复。
 * - read：同路径后续成功读取视为已恢复。
 * - 权限/审批/取消等不可恢复失败（复用 tool-recovery 分类）永不自动清除。
 * - 无法找到明确目标的失败保守保留为未解决；不靠关键词猜测。
 */

import { describeToolFailureRecovery } from './tool-recovery'

export interface OutcomeStepLike {
  name: string
  status?: string
  input?: unknown
  output?: unknown
}

export interface OutcomeProbe {
  /** 读取目标文件当前内容；不存在/不可读返回 null。 */
  readFile?: (path: string) => string | null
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
  /** 本轮验收/测试命令是否运行及结果（仅指宿主自动验收，不含模型自行执行的测试）。 */
  verification: 'passed' | 'failed' | 'not-run' | 'cancelled' | 'incomplete' | 'unavailable'
}

const PATH_TOOLS = new Set(['read', 'edit', 'write'])
const COMMAND_TOOLS = new Set(['bash', 'shell_run', '自动验收'])
const DYNAMIC_SHELL_PATTERN = /[$`|&;<>()\n\r]/

function recordOf(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input as Record<string, unknown>
}

function normalizePath(raw: string, cwd?: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const joined = cwd && !trimmed.startsWith('/') ? `${cwd.replace(/\/+$/, '')}/${trimmed}` : trimmed
  return joined.replace(/\/+/g, '/').replace(/\/\.\//g, '/').replace(/\/$/, '')
}

function pathOf(input: unknown): { path: string; cwd: string } | null {
  const record = recordOf(input)
  if (!record) return null
  const raw =
    typeof record.path === 'string' && record.path.trim()
      ? record.path
      : typeof record.file_path === 'string' && record.file_path.trim()
        ? record.file_path
        : null
  if (!raw) return null
  const cwd = typeof record.cwd === 'string' ? record.cwd : undefined
  const path = normalizePath(raw, cwd)
  return path ? { path, cwd: cwd ?? '' } : null
}

function commandOf(input: unknown): { command: string; cwd: string } | null {
  const record = recordOf(input)
  if (!record) return null
  const raw = typeof record.command === 'string' ? record.command : null
  if (raw === null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const cwd = typeof record.cwd === 'string' ? normalizePath(record.cwd) : ''
  // 复合/动态 Shell 语法不做空白归一化，避免 `a && b` 与 `a  && b` 或变量展开被当成同一命令。
  const command = DYNAMIC_SHELL_PATTERN.test(trimmed)
    ? trimmed
    : trimmed.replace(/\s+/g, ' ')
  return { command, cwd }
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null
  const value = record[key]
  return typeof value === 'string' ? value : null
}

interface EditIntent {
  newTexts: string[]
}

function editIntentOf(input: unknown): EditIntent | null {
  const record = recordOf(input)
  const edits = record?.edits
  if (!Array.isArray(edits) || edits.length === 0) return null
  const newTexts: string[] = []
  for (const edit of edits) {
    const item = recordOf(edit)
    const newText = stringField(item, 'newText')
    if (newText === null) return null
    if (newText.length > 0) newTexts.push(newText)
  }
  return { newTexts }
}

function writeContentOf(input: unknown): string | null {
  return stringField(recordOf(input), 'content')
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

/**
 * 判断某个失败步骤是否被后续步骤（或最终磁盘内容）真实解决。
 * 返回 null 表示证据不足 / 不构成恢复证据，保守保留未解决。
 */
function hasRecoveryEvidence(
  failed: OutcomeStepLike,
  later: readonly OutcomeStepLike[],
  probe?: OutcomeProbe,
): boolean {
  const okLater = later.filter((step) => step.status === 'ok')
  const failedRecord = recordOf(failed.input)
  // 审批拒绝 / 用户取消 / 权限边界等明确的不可恢复失败：即使后续有同名成功也不能清除。
  const recovery = describeToolFailureRecovery(failed.name, outputText(failed.output))
  if (
    recovery.kind === 'non-recoverable-permission' ||
    recovery.kind === 'non-recoverable-stopped'
  ) {
    return false
  }

  if (COMMAND_TOOLS.has(failed.name)) {
    const target = commandOf(failed.input)
    if (!target) return false
    return okLater.some((step) => {
      if (!COMMAND_TOOLS.has(step.name)) return false
      const laterTarget = commandOf(step.input)
      if (!laterTarget) return false
      return laterTarget.command === target.command && laterTarget.cwd === target.cwd
    })
  }

  if (PATH_TOOLS.has(failed.name)) {
    const target = pathOf(failed.input)
    if (!target) return false

    if (failed.name === 'read') {
      return okLater.some((step) => {
        if (step.name !== 'read') return false
        const laterPath = pathOf(step.input)
        return laterPath?.path === target.path
      })
    }

    if (failed.name === 'edit') {
      const intent = editIntentOf(failed.input)
      const matched = okLater.some((step) => {
        if (step.name !== 'edit' && step.name !== 'write') return false
        const laterPath = pathOf(step.input)
        if (laterPath?.path !== target.path) return false
        if (!intent || intent.newTexts.length === 0) {
          // 无可识别的目标文本：只有写入内容或编辑结果明确包含意图时才认定；
          // 否则保守保留（同一文件的其他无关修改不能清除失败）。
          return false
        }
        if (step.name === 'write') {
          const content = writeContentOf(step.input)
          return content !== null && intent.newTexts.every((text) => content.includes(text))
        }
        const laterIntent = editIntentOf(step.input)
        if (!laterIntent) return false
        return intent.newTexts.every((text) =>
          laterIntent.newTexts.some((laterText) => laterText.includes(text)),
        )
      })
      if (matched) return true
      // 没有结构化编辑意图（例如 malformed 输入）：不能仅凭同路径成功编辑判定恢复。
      if (!intent || intent.newTexts.length === 0) return false
      const current = probe?.readFile?.(target.path) ?? null
      return current !== null && intent.newTexts.every((text) => current.includes(text))
    }

    // write
    const intended = writeContentOf(failed.input)
    if (intended === null) return false
    const matched = okLater.some((step) => {
      if (step.name !== 'write') return false
      const laterPath = pathOf(step.input)
      return laterPath?.path === target.path && writeContentOf(step.input) === intended
    })
    if (matched) return true
    // 其他合法方式（edit / bash 重定向等）是否真正落地：只认磁盘最终内容与服务端意图一致。
    const current = probe?.readFile?.(target.path) ?? null
    return current !== null && current === intended
  }

  // 其他工具（grep/memory/todo 等）没有可靠的同目标证据链：保守保留未解决。
  void failedRecord
  return false
}

export function summarizeTurnOutcome(
  steps: readonly OutcomeStepLike[],
  options: { verification?: TurnOutcomeSummary['verification']; probe?: OutcomeProbe } = {},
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
    const later = steps.slice(index + 1)
    if (hasRecoveryEvidence(failed, later, options.probe)) continue
    const target = pathOf(failed.input)
    const command = commandOf(failed.input)
    const label = target?.path ?? command?.command ?? ''
    const message = outputText(failed.output).replace(/\s+/g, ' ').trim().slice(0, 160)
    unresolved.push({
      index,
      name: failed.name,
      detail: `${failed.name}${label ? `(${label})` : ''}: ${message || '工具执行失败'}`,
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
