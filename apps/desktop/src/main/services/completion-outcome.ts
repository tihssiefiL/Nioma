/**
 * 任务完成真实性：从本轮真实工具步骤推导结构化运行结果（第九轮 / M6.5，第十一轮修正）。
 *
 * 只做确定性汇总，不做关键词过滤、不追加额外模型请求、不在纯函数内直接访问文件系统。
 * 第十一轮修正两类误判：
 *
 * 1. 文件证据授权边界：探针不再自行读盘，由调用方用 file-evidence 的授权受限
 *    异步快照提供；路径解析统一基于任务工作目录（options.cwd 或步骤自带 cwd），
 *    不再依赖进程 cwd。相对/绝对/../ 软链接与多授权由快照层复用 WorkspaceGrant。
 *
 * 2. 编辑恢复误判：旧实现「磁盘最终内容包含 newText 就算恢复」会把
 *    「原文件别处本来就有 true」误判成编辑 a:false→true 已达成。现在：
 *    - edit 只认结构化编辑证据：后续成功 edit 的 oldText/newText 必须与失败
 *      意图对应（相同或扩大上下文后的同一替换），删除（newText 为空）同样匹配；
 *    - write 只认最终内容与失败写入意图完全一致；后续其他写入/编辑覆盖后的
 *      最终状态必须重新满足；
 *    - 不同操作类型不互相冒充（edit 失败不能仅凭 write 或磁盘包含目标文本清除；
 *      需要磁盘精确等值时只用于 write 的完整内容）；
 *    - 命令恢复要求同工具、同规范化命令、同工作目录；引号内部空白不做归一化；
 *    - 后续同名操作再次失败时，先前的成功不构成最终恢复；
 *    - 证据不足时保守保留未解决。
 */

import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type { TurnOutcomeSummary } from '@nioma/protocol'
import { describeToolFailureRecovery } from './tool-recovery'

export type { TurnOutcomeSummary } from '@nioma/protocol'

export interface OutcomeStepLike {
  name: string
  status?: string
  input?: unknown
  output?: unknown
}

export interface OutcomeProbe {
  /** 读取已授权快照中目标文件的最终内容；不在快照 / 未授权返回 null。不得在此处直接读盘。 */
  readFile?: (path: string) => string | null
}



const PATH_TOOLS = new Set(['read', 'edit', 'write'])
const COMMAND_TOOLS = new Set(['bash', 'shell_run', '自动验收'])
const DYNAMIC_SHELL_PATTERN = /[$`|&;<>()\n\r]/

function recordOf(input: unknown): Record<string, unknown> | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  return input as Record<string, unknown>
}

/** 纯路径解析（不触碰文件系统）：相对路径基于任务工作目录，而不是进程 cwd。 */
function resolvePurePath(raw: string, base?: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/')) return resolve(homedir(), trimmed.slice(2))
  if (isAbsolute(trimmed)) return resolve(trimmed)
  return resolve(base && base.trim() ? base : '.', trimmed)
}

function pathOf(input: unknown, defaultCwd: string): { path: string; cwd: string } | null {
  const record = recordOf(input)
  if (!record) return null
  const raw =
    typeof record.path === 'string' && record.path.trim()
      ? record.path
      : typeof record.file_path === 'string' && record.file_path.trim()
        ? record.file_path
        : null
  if (!raw) return null
  const stepCwd = typeof record.cwd === 'string' && record.cwd.trim() ? record.cwd : undefined
  const cwd = stepCwd?.startsWith('/') ? resolve(stepCwd) : resolve(defaultCwd)
  const path = resolvePurePath(raw, stepCwd ? (stepCwd.startsWith('/') ? stepCwd : resolve(defaultCwd, stepCwd)) : defaultCwd)
  return path ? { path, cwd } : null
}

/**
 * 命令文本归一化：只折叠**引号外部**的空白，保留引号内部原始空格。
 * 含动态/复合 Shell 语法（$ ` | & ; < > ( ) 换行）时不做归一化（原文精确比较）。
 */
export function normalizeCommandText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (DYNAMIC_SHELL_PATTERN.test(trimmed)) return trimmed
  let out = ''
  let quote: '"' | "'" | null = null
  let pendingSpace = false
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!
    if (quote) {
      out += ch
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        out += trimmed[i + 1]!
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out) {
        out += ' '
        pendingSpace = false
      }
      quote = ch
      out += ch
      continue
    }
    if (/\s/.test(ch)) {
      pendingSpace = true
      continue
    }
    if (pendingSpace && out) {
      out += ' '
      pendingSpace = false
    }
    out += ch
  }
  return out
}

function commandOf(input: unknown, defaultCwd: string): { command: string; cwd: string } | null {
  const record = recordOf(input)
  if (!record) return null
  const raw = typeof record.command === 'string' ? record.command : null
  if (raw === null) return null
  const command = normalizeCommandText(raw)
  if (!command) return null
  const rawCwd = typeof record.cwd === 'string' && record.cwd.trim() ? record.cwd : ''
  const cwd = rawCwd ? resolvePurePath(rawCwd, defaultCwd) : resolve(defaultCwd)
  return { command, cwd }
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null
  const value = record[key]
  return typeof value === 'string' ? value : null
}

interface EditPair {
  oldText: string
  newText: string
}

function editPairsOf(input: unknown): EditPair[] | null {
  const record = recordOf(input)
  const edits = record?.edits
  if (!Array.isArray(edits) || edits.length === 0) return null
  const pairs: EditPair[] = []
  for (const edit of edits) {
    const item = recordOf(edit)
    const oldText = stringField(item, 'oldText')
    const newText = stringField(item, 'newText')
    if (oldText === null || newText === null) return null
    pairs.push({ oldText, newText })
  }
  return pairs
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
 * 后续成功 edit 是否覆盖了失败 edit 的意图。
 * 允许的对应只有两种：完全相同的 oldText→newText，或 oldText 扩大上下文后
 * （包含原 oldText）仍写入同一 newText。newText 不同的无关修改不算恢复，
 * 删除（newText === ''）也走同一规则。
 */
function editPairCovers(failed: EditPair, later: EditPair): boolean {
  if (later.newText !== failed.newText && !(failed.newText === '' && later.newText === '')) {
    // 允许后续编辑把同一意图扩成包含目标文本？不：不同替换结果不能证明同一目标达成。
    return false
  }
  if (later.oldText === failed.oldText) return true
  // 重新读取后扩大 oldText 以唯一定位：必须保留原 oldText 的完整上下文。
  return failed.oldText.length > 0 && later.oldText.includes(failed.oldText)
}

/** 失败编辑意图中的每一项都能在后续成功编辑里找到一一对应。 */
function editIntentCovered(failed: readonly EditPair[], later: readonly EditPair[]): boolean {
  const used = new Set<number>()
  for (const pair of failed) {
    const index = later.findIndex((candidate, candidateIndex) => {
      if (used.has(candidateIndex)) return false
      return editPairCovers(pair, candidate)
    })
    if (index < 0) return false
    used.add(index)
  }
  return true
}

type LaterMutation =
  | { kind: 'write'; content: string }
  | { kind: 'edit'; pairs: EditPair[] | null }

/** 后续对同一路径的成功修改里，最后一步是什么；read 等只读步骤不改变它。 */
function lastMutationAfter(
  failed: OutcomeStepLike,
  later: readonly OutcomeStepLike[],
  targetPath: string,
  defaultCwd: string,
): LaterMutation | null {
  let last: LaterMutation | null = null
  for (const step of later) {
    if (step.status !== 'ok') continue
    if (step.name !== 'edit' && step.name !== 'write') continue
    const target = pathOf(step.input, defaultCwd)
    if (!target || target.path !== targetPath) continue
    if (step.name === 'write') {
      const content = writeContentOf(step.input)
      if (content === null) {
        last = { kind: 'write', content: '' }
      } else {
        last = { kind: 'write', content }
      }
    } else {
      last = { kind: 'edit', pairs: editPairsOf(step.input) }
    }
  }
  return last
}

/**
 * 判断某个失败步骤是否被后续步骤（或已授权快照的最终内容）真实解决。
 * 返回 false 表示证据不足 / 不构成恢复证据，保守保留未解决。
 */
export function hasRecoveryEvidence(
  failed: OutcomeStepLike,
  later: readonly OutcomeStepLike[],
  probe: OutcomeProbe | undefined,
  cwd: string,
): boolean {
  const okLater = later.filter((step) => step.status === 'ok')
  // 审批拒绝 / 用户取消 / 权限边界等明确的不可恢复失败：即使后续有同名成功也不能清除。
  const recovery = describeToolFailureRecovery(failed.name, outputText(failed.output))
  if (
    recovery.kind === 'non-recoverable-permission' ||
    recovery.kind === 'non-recoverable-stopped'
  ) {
    return false
  }

  if (COMMAND_TOOLS.has(failed.name)) {
    const target = commandOf(failed.input, cwd)
    if (!target) return false
    // 只看后续最后一次同工具、同目标命令的结果：先成功后失败说明目标未达成。
    let lastMatch: OutcomeStepLike | null = null
    for (const step of later) {
      if (step.name !== failed.name) continue
      const candidate = commandOf(step.input, cwd)
      if (!candidate) continue
      if (candidate.command === target.command && candidate.cwd === target.cwd) {
        lastMatch = step
      }
    }
    return lastMatch?.status === 'ok'
  }

  if (PATH_TOOLS.has(failed.name)) {
    const target = pathOf(failed.input, cwd)
    if (!target) return false

    if (failed.name === 'read') {
      // 同工具、同路径的最后一次后续读取成功才算恢复。
      let lastStatus: string | undefined
      let matched = false
      for (const step of later) {
        if (step.name !== 'read') continue
        const laterPath = pathOf(step.input, cwd)
        if (laterPath?.path !== target.path) continue
        matched = true
        lastStatus = step.status
      }
      return matched && lastStatus === 'ok'
    }

    if (failed.name === 'edit') {
      const intent = editPairsOf(failed.input)
      if (!intent || intent.length === 0) return false
      const last = lastMutationAfter(failed, later, target.path, cwd)
      if (!last) return false
      if (last.kind === 'write') {
        // write 整文件覆盖不能证明「只改了这处意图」，除非内容与编辑意图完全等价——
        // 缺少原文件基准时无法判定，保守保留未解决。
        return false
      }
      if (!last.pairs) return false
      if (editIntentCovered(intent, last.pairs)) return true
      // 重新读取后的修正：edit 因旧 oldText 失效失败 → 模型成功 read 同一文件重新
      // 获取最新内容 → 后续成功 edit 写入了相同的 newText（内容已变化，oldText 自然
      // 会不同）。要求 read 发生在最后一次同文件修改之前，且删除类（newText 为空）
      // 仍按严格 oldText 匹配，避免把无关修改误判为恢复。
      let lastMutationIndex = -1
      for (let i = 0; i < later.length; i += 1) {
        const step = later[i]!
        if (step.status !== 'ok') continue
        if (step.name !== 'edit' && step.name !== 'write') continue
        const stepPath = pathOf(step.input, cwd)
        if (stepPath?.path === target.path) lastMutationIndex = i
      }
      if (lastMutationIndex <= 0) return false
      const refreshed = later
        .slice(0, lastMutationIndex)
        .some(
          (step) =>
            step.name === 'read' &&
            step.status === 'ok' &&
            pathOf(step.input, cwd)?.path === target.path,
        )
      if (!refreshed) return false
      const used = new Set<number>()
      for (const pair of intent) {
        const index = last.pairs.findIndex((candidate, candidateIndex) => {
          if (used.has(candidateIndex)) return false
          return pair.newText.length > 0
            ? candidate.newText === pair.newText
            : editPairCovers(pair, candidate)
        })
        if (index < 0) return false
        used.add(index)
      }
      return true
    }

    // write：目标 = 最终内容与期望内容完全一致。
    const intended = writeContentOf(failed.input)
    if (intended === null) return false
    const last = lastMutationAfter(failed, later, target.path, cwd)
    // 文件版本冲突后的刷新恢复：失败写入被拒（无副作用）后，模型重新 read 最新内容
    // 再完成新的成功写入，最终以最后一次成功写入（及证据快照）为准。
    const conflictRecovery =
      describeToolFailureRecovery('write', outputText(failed.output)).code === 'FILE_WRITE_CONFLICT'
    if (conflictRecovery && last?.kind === 'write') {
      let lastMutationIndex = -1
      for (let i = 0; i < later.length; i += 1) {
        const step = later[i]!
        if (step.status !== 'ok') continue
        if (step.name !== 'edit' && step.name !== 'write') continue
        if (pathOf(step.input, cwd)?.path === target.path) lastMutationIndex = i
      }
      const refreshed =
        lastMutationIndex > 0 &&
        later
          .slice(0, lastMutationIndex)
          .some(
            (step) =>
              step.name === 'read' &&
              step.status === 'ok' &&
              pathOf(step.input, cwd)?.path === target.path,
          )
      if (refreshed) {
        if (probe) {
          const current = probe.readFile?.(target.path) ?? null
          return current !== null && current === last.content
        }
        return true
      }
    }
    // 提供探针时必须以已授权快照的最终内容为准：快照不可用说明证据不足，保守保留。
    if (probe) {
      const current = probe.readFile?.(target.path) ?? null
      return current !== null && current === intended
    }
    if (last?.kind === 'write') return last.content === intended
    if (last?.kind === 'edit') return false
    return false
  }

  // 其他工具（grep/memory/todo 等）没有可靠的同目标证据链：保守保留未解决。
  return false
}

export function summarizeTurnOutcome(
  steps: readonly OutcomeStepLike[],
  options: {
    verification?: TurnOutcomeSummary['verification']
    /** 本轮是否配置了自动验收命令（区分未配置与配置未执行）。 */
    verificationConfigured?: boolean
    probe?: OutcomeProbe
    /** 任务工作目录（项目根 / 授权根）；相对路径基于它解析，缺省 '.' 仅用于兼容旧调用。 */
    cwd?: string
  } = {},
): TurnOutcomeSummary {
  const cwd = options.cwd ?? '.'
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
    if (hasRecoveryEvidence(failed, later, options.probe, cwd)) continue
    const target = pathOf(failed.input, cwd)
    const command = commandOf(failed.input, cwd)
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
    ...(options.verificationConfigured !== undefined
      ? { verificationConfigured: options.verificationConfigured }
      : {}),
  }
}

/** 供运行时收集候选探针路径时复用同一路径解析（不读盘）。 */
export function outcomeTargetPaths(steps: readonly OutcomeStepLike[], cwd: string): string[] {
  const paths: string[] = []
  for (const step of steps) {
    if (step.status !== 'error') continue
    if (step.name !== 'edit' && step.name !== 'write') continue
    const target = pathOf(step.input, cwd)
    if (target) paths.push(target.path)
  }
  return paths
}
