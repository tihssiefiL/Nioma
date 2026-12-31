/**
 * Round 24.3.3：重复工具调用与无进展治理（仅用于隔离评测执行器）。
 *
 * 原则：
 * - 默认 shadow 模式：只记录诊断统计，不改变任何工具执行结果；
 * - remind 模式：对明确无进展的连续重复给出**有界提醒**（每个任务最多 N 次），
 *   从不直接跳过/阻断任何工具调用（特别是具有副作用的调用）；
 * - 进展判断基于可观察输入：工具名 + 规范化参数、文件版本、页面状态版本、
 *   子任务状态、工具结果摘要；文件被修改或页面状态变化后允许重新读取/验证；
 * - 参数修正后的失败重试（签名变化）永远允许；轮询类工具（job_output/task_list/
 *   page_wait 等异步等待）不计入无进展重复；
 * - 不触碰审批、WorkspaceGrant 或任何授权语义（本模块不参与工具执行权限判断）。
 */
import { createHash } from 'node:crypto'

export type DuplicateCallClass =
  | 'none'
  | 'identical_repeat'
  | 'redundant_read'
  | 'duplicate_search'
  | 'redundant_verification'
  | 'no_progress_retry'
  | 'duplicate_page_observe'
  | 'duplicate_discovery'
  | 'duplicate_delegation'
  | 'completed_subtask_requery'
  | 'allowed_polling'

export type ProgressGovernorMode = 'off' | 'shadow' | 'remind'

export interface ProgressGovernorPolicy {
  mode: ProgressGovernorMode
  /** 同一无进展分类连续出现的提醒阈值。 */
  reminderThreshold: number
  /** 每个任务最多提醒次数（有界）。 */
  maxRemindersPerTask: number
}

export const DEFAULT_PROGRESS_GOVERNOR_POLICY: ProgressGovernorPolicy = {
  mode: 'shadow',
  reminderThreshold: 2,
  maxRemindersPerTask: 3,
}

export function resolveProgressGovernorPolicy(
  overrides: Partial<ProgressGovernorPolicy> | undefined,
): ProgressGovernorPolicy {
  const merged = { ...DEFAULT_PROGRESS_GOVERNOR_POLICY, ...(overrides ?? {}) }
  return {
    mode: merged.mode,
    reminderThreshold: Math.max(1, Math.trunc(merged.reminderThreshold)),
    maxRemindersPerTask: Math.max(0, Math.trunc(merged.maxRemindersPerTask)),
  }
}

export interface WorkspaceStateSnapshot {
  /** 路径 → 内容版本（内容摘要）；未读取/不存在可为空。 */
  fileVersions: Record<string, string>
  /** 页面状态版本（页面与状态标签的组合摘要）；无页面时为 null。 */
  pageVersion: string | null
  /** 子任务标识 → 状态（如 done/failed/running）。 */
  delegationStates: Record<string, string>
}

export const EMPTY_STATE_SNAPSHOT: WorkspaceStateSnapshot = {
  fileVersions: {},
  pageVersion: null,
  delegationStates: {},
}

export interface GovernedCall {
  name: string
  args?: Record<string, unknown>
  ok: boolean
  error?: string | null
  result?: unknown
}

export interface TurnProgressVerdict {
  classifications: DuplicateCallClass[]
  progressMade: boolean
  /** 本轮的提醒文本（有界，同一轮最多一条；shadow/off 模式为 null）。 */
  reminder: string | null
  /** 本轮是否触发了新提醒（写入诊断）。 */
  reminderIssued: boolean
  /** 本轮被识别为纯轮询（不计入无进展）。 */
  pollingOnly: boolean
}

export interface ProgressGovernorStats {
  mode: ProgressGovernorMode
  turnsObserved: number
  progressTurns: number
  noProgressTurns: number
  remindersIssued: number
  duplicateCounts: Record<DuplicateCallClass, number>
  blockedCalls: number
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableSerialize(item)}`).join(',')}}`
}

export function canonicalArgsDigest(args: unknown): string {
  return createHash('sha256').update(stableSerialize(args ?? {})).digest('hex').slice(0, 16)
}

/** 脱敏参数摘要：只记录键名与字符长度，不记录任何参数值。 */
export function summarizeArgsRedacted(args: unknown): {
  keys: string[]
  digest: string
  chars: number
} {
  const keys =
    args && typeof args === 'object' && !Array.isArray(args)
      ? Object.keys(args as Record<string, unknown>).sort((a, b) => a.localeCompare(b))
      : []
  let chars = 0
  try {
    chars = JSON.stringify(args ?? {}).length
  } catch {
    chars = 0
  }
  return { keys, digest: canonicalArgsDigest(args), chars }
}

function resultDigest(value: unknown): string {
  try {
    return createHash('sha256').update(stableSerialize(value ?? {})).digest('hex').slice(0, 16)
  } catch {
    return 'unserializable'
  }
}

const MUTATING_TOOLS = new Set([
  'write',
  'edit',
  'propose_plan',
  'page_act',
  'page_open',
  'page_evaluate',
  'delegate_agent',
  'delegate_agents',
  'memory_add',
  'memory_update',
  'memory_delete',
  'todo_add',
  'todo_toggle',
  'todo_delete',
  'task_plan',
  'task_set_status',
  'task_clear',
  'job_cancel',
  'present',
])

const TEST_LIKE = /(^|[\s;&|])((bun|npm|pnpm|yarn)\s+(run\s+)?)?(test|typecheck|lint|build|check|vitest|jest|pytest|tsc)([\s;&|]|$)/i

/** 轮询/异步等待类工具：不误伤合理轮询。 */
const POLLING_TOOLS = new Set(['job_output', 'task_list', 'memory_list', 'todo_list', 'page_wait', 'page_observe', 'page_find'])

const CONTINUATION_TOOLS = new Set([
  'page_observe',
  'page_extract',
  'page_screenshot',
  'page_find',
  'page_wait',
  'page_tabs',
  'page_close',
])

const SEARCH_TOOLS = new Set(['grep', 'find', 'web_search', 'web_fetch'])

export function isSideEffectCall(call: Pick<GovernedCall, 'name' | 'args'>): boolean {
  if (call.name === 'bash' || call.name === 'shell_run') {
    const command = typeof call.args?.command === 'string' ? call.args.command : ''
    return !TEST_LIKE.test(command)
  }
  return MUTATING_TOOLS.has(call.name)
}

function isVerificationCall(call: Pick<GovernedCall, 'name' | 'args'>): boolean {
  if (call.name === 'bash' || call.name === 'shell_run') {
    const command = typeof call.args?.command === 'string' ? call.args.command : ''
    return TEST_LIKE.test(command)
  }
  return call.name === 'page_extract' || call.name === 'page_screenshot'
}

function sameSnapshot(a: WorkspaceStateSnapshot, b: WorkspaceStateSnapshot): boolean {
  return (
    stableSerialize(a.fileVersions) === stableSerialize(b.fileVersions) &&
    a.pageVersion === b.pageVersion &&
    stableSerialize(a.delegationStates) === stableSerialize(b.delegationStates)
  )
}

export class ProgressGovernor {
  readonly policy: ProgressGovernorPolicy
  private readonly signatures = new Map<string, string>() // signature -> last result digest
  private readonly readRecords = new Map<string, { fileVersion: string; digest: string }>()
  private readonly searchRecords = new Map<string, { stateKey: string; digest: string }>()
  private readonly pageRecords = new Map<string, { pageVersion: string | null; digest: string }>()
  private readonly verificationRecords = new Map<string, { fileStateKey: string; passed: boolean }>()
  private readonly discoveryQueries = new Set<string>()
  private readonly delegationTasks = new Map<string, string>() // normalized task -> state
  private lastSignature: string | null = null
  private lastSignatureClass: DuplicateCallClass = 'none'
  private identicalStreak = 0
  private consecutiveNoProgressTurns = 0
  private lastNoProgressClass: DuplicateCallClass = 'none'
  private reminderStreakByClass = new Map<DuplicateCallClass, number>()
  private remindersIssued = 0
  private turnsObserved = 0
  private progressTurns = 0
  private noProgressTurns = 0
  private blockedCalls = 0
  private readonly duplicateCounts: Record<DuplicateCallClass, number> = {
    none: 0,
    identical_repeat: 0,
    redundant_read: 0,
    duplicate_search: 0,
    redundant_verification: 0,
    no_progress_retry: 0,
    duplicate_page_observe: 0,
    duplicate_discovery: 0,
    duplicate_delegation: 0,
    completed_subtask_requery: 0,
    allowed_polling: 0,
  }

  constructor(policy?: Partial<ProgressGovernorPolicy>) {
    this.policy = resolveProgressGovernorPolicy(policy)
  }

  get enabled(): boolean {
    return this.policy.mode !== 'off'
  }

  observeTurn(input: {
    calls: GovernedCall[]
    stateBefore: WorkspaceStateSnapshot
    stateAfter: WorkspaceStateSnapshot
  }): TurnProgressVerdict {
    const { calls, stateBefore, stateAfter } = input
    if (!this.enabled || calls.length === 0) {
      return {
        classifications: calls.map(() => 'none' as DuplicateCallClass),
        progressMade: calls.length > 0,
        reminder: null,
        reminderIssued: false,
        pollingOnly: false,
      }
    }
    this.turnsObserved += 1
    const stateChanged = !sameSnapshot(stateBefore, stateAfter)
    const classifications: DuplicateCallClass[] = []
    let progressMade = false
    let sawNonPolling = false

    for (const call of calls) {
      const normalized = stableSerialize(call.args ?? {})
      const signature = `${call.name}:${normalized}`
      const digest = resultDigest(call.result ?? (call.ok ? 'ok' : call.error ?? 'error'))
      const previousDigest = this.signatures.get(signature)
      const firstSeen = previousDigest === undefined
      if (firstSeen) {
        this.signatures.set(signature, digest)
      } else if (previousDigest !== digest) {
        // 同参数但结果发生变化 → 有进展（异步完成/状态推进）。
        this.signatures.set(signature, digest)
        progressMade = true
      }

      let classification: DuplicateCallClass = 'none'
      let legitChange = false
      const repeated = !firstSeen && !stateChanged
      if (!firstSeen && POLLING_TOOLS.has(call.name) && !stateChanged) {
        classification = 'allowed_polling'
      } else {
        // 只有状态未变化时，重复调用才可能被判为无进展；记录表无论是否重复都要更新，
        // 以便后续轮次能判断「同一文件/搜索/验证/页面状态」。
        const fileStateKey = `files:${stableSerialize(stateBefore.fileVersions)}`
        if (call.name === 'tool_search') {
          const query = typeof call.args?.query === 'string' ? call.args.query.trim().toLowerCase() : ''
          if (repeated && query && this.discoveryQueries.has(query)) {
            classification = 'duplicate_discovery'
          }
        } else if (repeated && !call.ok) {
          // 相同参数、相同状态下的重复失败：无进展重试（修正参数后签名变化，会被允许）。
          classification = 'no_progress_retry'
        } else if (call.name === 'read') {
          const path = typeof call.args?.path === 'string' ? call.args.path : ''
          const range = `${typeof call.args?.offset === 'number' ? call.args.offset : ''}:${
            typeof call.args?.limit === 'number' ? call.args.limit : ''
          }`
          const version = stateAfter.fileVersions[path] ?? stateBefore.fileVersions[path] ?? ''
          const key = `${path}|${range}`
          const prev = this.readRecords.get(key)
          if (repeated && prev && prev.fileVersion === version && prev.digest === digest) {
            classification = 'redundant_read'
          } else if (repeated && prev && prev.fileVersion !== version) {
            legitChange = true
          }
          this.readRecords.set(key, { fileVersion: version, digest })
        } else if (SEARCH_TOOLS.has(call.name)) {
          const prev = this.searchRecords.get(signature)
          if (repeated && prev && prev.stateKey === fileStateKey && prev.digest === digest) {
            classification = 'duplicate_search'
          } else if (repeated && prev && prev.stateKey !== fileStateKey) {
            legitChange = true
          }
          this.searchRecords.set(signature, { stateKey: fileStateKey, digest })
        } else if (CONTINUATION_TOOLS.has(call.name)) {
          const prev = this.pageRecords.get(signature)
          if (
            repeated &&
            prev &&
            prev.pageVersion === stateBefore.pageVersion &&
            prev.digest === digest
          ) {
            classification = 'duplicate_page_observe'
          } else if (repeated && prev && prev.pageVersion !== stateBefore.pageVersion) {
            legitChange = true
          }
          this.pageRecords.set(signature, { pageVersion: stateBefore.pageVersion, digest })
        } else if (isVerificationCall(call)) {
          const prev = this.verificationRecords.get(signature)
          if (repeated && prev && prev.passed && prev.fileStateKey === fileStateKey && call.ok) {
            classification = 'redundant_verification'
          } else if (repeated && prev && prev.fileStateKey !== fileStateKey) {
            legitChange = true
          }
          this.verificationRecords.set(signature, { fileStateKey, passed: call.ok })
        } else if (call.name === 'delegate_agent' || call.name === 'delegate_agents') {
          const taskText = stableSerialize(call.args?.tasks ?? call.args?.task ?? {})
          const known = this.delegationTasks.get(taskText)
          if (repeated && known === 'done') classification = 'completed_subtask_requery'
          else if (repeated && known === 'failed') classification = 'duplicate_delegation'
        }
        if (classification === 'none' && repeated && signature === this.lastSignature && !legitChange) {
          classification = 'identical_repeat'
        }
      }

      // 记录本轮之后的状态：发现查询、子任务状态。
      if (call.name === 'tool_search') {
        const query = typeof call.args?.query === 'string' ? call.args.query.trim().toLowerCase() : ''
        if (query) this.discoveryQueries.add(query)
      }
      if (call.name === 'delegate_agent' || call.name === 'delegate_agents') {
        const taskText = stableSerialize(call.args?.tasks ?? call.args?.task ?? {})
        this.delegationTasks.set(taskText, call.ok ? 'done' : 'failed')
      }
      if (signature === this.lastSignature) this.identicalStreak += 1
      else {
        this.identicalStreak = 1
        this.lastSignature = signature
      }
      this.lastSignatureClass = classification
      if (!POLLING_TOOLS.has(call.name)) sawNonPolling = true
      this.duplicateCounts[classification] += 1
      classifications.push(classification)
    }

    const pollingOnly = !sawNonPolling
    if (stateChanged) progressMade = true
    if (calls.some((call, index) => classifications[index] === 'none')) progressMade = true

    const noProgress =
      !progressMade &&
      !pollingOnly &&
      classifications.every(
        (classification) => classification !== 'none' && classification !== 'allowed_polling',
      )

    if (noProgress) {
      this.noProgressTurns += 1
      const dominant = this.dominantClass(classifications)
      if (dominant === this.lastNoProgressClass) this.consecutiveNoProgressTurns += 1
      else {
        this.lastNoProgressClass = dominant
        this.consecutiveNoProgressTurns = 1
      }
      const streak = (this.reminderStreakByClass.get(dominant) ?? 0) + 1
      this.reminderStreakByClass.set(dominant, streak)
      if (
        this.policy.mode === 'remind' &&
        streak >= this.policy.reminderThreshold &&
        this.remindersIssued < this.policy.maxRemindersPerTask
      ) {
        this.remindersIssued += 1
        return {
          classifications,
          progressMade: false,
          reminder: this.reminderText(dominant, streak),
          reminderIssued: true,
          pollingOnly: false,
        }
      }
    } else {
      this.progressTurns += 1
      this.consecutiveNoProgressTurns = 0
      this.lastNoProgressClass = 'none'
    }

    return {
      classifications,
      progressMade,
      reminder: null,
      reminderIssued: false,
      pollingOnly,
    }
  }

  private dominantClass(classes: DuplicateCallClass[]): DuplicateCallClass {
    const counts = new Map<DuplicateCallClass, number>()
    for (const item of classes) counts.set(item, (counts.get(item) ?? 0) + 1)
    let best: DuplicateCallClass = 'none'
    let bestCount = -1
    for (const [key, value] of counts) {
      if (value > bestCount) {
        best = key
        bestCount = value
      }
    }
    return best
  }

  private reminderText(classification: DuplicateCallClass, streak: number): string {
    const label: Record<DuplicateCallClass, string> = {
      none: '无',
      identical_repeat: '相同调用重复',
      redundant_read: '重复读取未变化的文件',
      duplicate_search: '重复搜索相同条件',
      redundant_verification: '重复运行已通过的验证',
      no_progress_retry: '相同参数重复失败',
      duplicate_page_observe: '页面状态未变化时重复观察',
      duplicate_discovery: '重复工具发现',
      duplicate_delegation: '重复派发相同子任务',
      completed_subtask_requery: '已完成子任务重复派发/查询',
      allowed_polling: '合理轮询',
    }
    return (
      `【无进展提示】连续 ${streak} 轮工具调用没有带来新信息（分类：${label[classification]}）。` +
      '如果目标已经达成，请直接输出最终答复；否则请更换参数或工具，避免重复同一调用。'
    )
  }

  getStats(): ProgressGovernorStats {
    return {
      mode: this.policy.mode,
      turnsObserved: this.turnsObserved,
      progressTurns: this.progressTurns,
      noProgressTurns: this.noProgressTurns,
      remindersIssued: this.remindersIssued,
      duplicateCounts: { ...this.duplicateCounts },
      blockedCalls: this.blockedCalls,
    }
  }
}
