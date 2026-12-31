/**
 * 轻量级委派决策（第十二轮 P1）。
 *
 * 边界：
 * - 这里只做「确定性、可验证」的决策与校验：任务数量、显式依赖、声明路径冲突、
 *   并发/资源限额、父子深度、预算与用户明确要求。
 * - 不调用额外大模型、不按关键词或提示长度猜复杂度；模型负责理解任务语义并
 *   提供结构化提示（task/role/readPaths/writePaths/dependsOn）。
 * - 模型声明的 readPaths/writePaths 仅作为调度提示，不作为安全授权依据；
 *   真实文件访问始终重新经过 WorkspaceGrant 与文件冲突协调器。
 */

export type DelegationDecisionKind = 'single' | 'delegate' | 'parallel' | 'sequential' | 'limited' | 'blocked'

export interface DelegationDecisionInput {
  taskCount: number
  /** 任务是否声明了 dependsOn。 */
  hasDependencies?: boolean
  /** 多个任务是否声明写入同一路径（或一读一写同一路径）。 */
  hasPathConflict?: boolean
  /** 用户明确要求委派/并行（历史行为兼容）。 */
  userRequestedDelegation?: boolean
  userRequestedParallel?: boolean
  parentIsChild?: boolean
  /** 当前父会话活跃子任务（运行 + 排队）。 */
  activeForParent?: number
  queuedForParent?: number
  maxPerParent?: number
  activeForProject?: number
  maxPerProject?: number
  activeGlobal?: number
  maxGlobal?: number
  /** 当前预算是否不足以安全启动更多子任务。 */
  budgetExhausted?: boolean
  /** 是否等待用户审批等外部资源。 */
  approvalWaiting?: boolean
  /** 单个只读/一般任务且未声明依赖与写入路径时的确定性信号。 */
  taskRoles?: readonly (string | undefined)[]
}

export interface DelegationDecision {
  decision: DelegationDecisionKind
  reasons: string[]
  /** 建议并发数（运行时仍受硬限制约束）。 */
  concurrency: number
}

export function describeDelegationDecision(decision: DelegationDecisionKind): string {
  switch (decision) {
    case 'single':
      return '当前 Agent 直接完成'
    case 'delegate':
      return '委派单个独立子任务'
    case 'parallel':
      return '多个独立任务并行'
    case 'sequential':
      return '存在依赖或冲突，按顺序执行'
    case 'limited':
      return '受并发或资源限制，降低并发/排队'
    case 'blocked':
      return '权限、深度或安全策略不允许'
  }
}

/**
 * 确定性委派决策。运行时硬限制优先于模型/用户意愿；用户明确要求并行时在
 * 安全与资源允许范围内尊重（只降低并发，不伪造拒绝）。
 */
export function decideDelegation(input: DelegationDecisionInput): DelegationDecision {
  const reasons: string[] = []
  if (input.parentIsChild) {
    return { decision: 'blocked', reasons: ['子会话不能再次委派（递归深度限制）'], concurrency: 0 }
  }
  if (input.taskCount <= 0) {
    return { decision: 'blocked', reasons: ['没有可执行的任务'], concurrency: 0 }
  }
  const maxPerParent = input.maxPerParent ?? 4
  const maxPerProject = input.maxPerProject ?? 4
  const maxGlobal = input.maxGlobal ?? 4
  const activeForParent = input.activeForParent ?? 0
  const activeForProject = input.activeForProject ?? 0
  const activeGlobal = input.activeGlobal ?? 0

  if (activeForParent + input.taskCount > maxPerParent) {
    reasons.push(`单个父任务最多 ${maxPerParent} 个活跃子任务（当前 ${activeForParent}）`)
    return { decision: 'blocked', reasons, concurrency: 0 }
  }
  if (input.budgetExhausted) {
    reasons.push('预算不足或不明确，停止启动新的子任务')
    return { decision: 'blocked', reasons, concurrency: 0 }
  }
  if (input.hasDependencies) {
    reasons.push('任务声明了先后依赖，按依赖顺序调度（互不依赖的分支仍可并行）')
    return { decision: 'sequential', reasons, concurrency: Math.min(input.taskCount, maxGlobal) }
  }
  if (input.hasPathConflict) {
    reasons.push('存在已知文件写入/读写冲突提示，冲突任务不会同时启动')
    return { decision: 'sequential', reasons, concurrency: Math.min(input.taskCount, maxGlobal) }
  }
  if (input.taskCount === 1) {
    if (!input.userRequestedDelegation) {
      reasons.push('单个任务且未声明依赖/写入冲突：建议当前 Agent 直接完成，避免额外上下文与请求成本（软提示，不强制拒绝）')
      return { decision: 'single', reasons, concurrency: 1 }
    }
    reasons.push('单个独立子任务')
    return { decision: 'delegate', reasons, concurrency: 1 }
  }
  if (
    activeForParent + input.taskCount > maxPerParent ||
    activeForProject + input.taskCount > maxPerProject ||
    activeGlobal + input.taskCount > maxGlobal ||
    input.approvalWaiting
  ) {
    reasons.push('当前并发资源不足或存在审批等待：降低并发并进入可取消等待队列')
    return { decision: 'limited', reasons, concurrency: Math.max(1, maxGlobal - activeGlobal) }
  }
  if (input.userRequestedParallel) reasons.push('用户明确要求并行，在资源限制内并行执行')
  reasons.push('多个独立任务可并行执行')
  return {
    decision: 'parallel',
    reasons,
    concurrency: Math.min(input.taskCount, maxPerParent, maxPerProject, maxGlobal),
  }
}

// ---------------------------------------------------------------------------
// 任务计划校验、依赖图与重复治理
// ---------------------------------------------------------------------------

export interface DelegationPlanTask {
  task: string
  title?: string
  expectedOutput?: string
  outputLimit?: number
  role?: import('@nioma/protocol').DelegationRole
  acceptance?: import('@nioma/protocol').DelegationAcceptance
  taskId?: string
  dependsOn?: string[]
  readPaths?: string[]
  writePaths?: string[]
}

export interface NormalizedDelegationTask extends DelegationPlanTask {
  /** 规范化后的唯一任务 id（缺省按顺序生成 t1..tn）。 */
  taskId: string
  dependsOn: string[]
  readPaths: string[]
  writePaths: string[]
}

export class DelegationPlanError extends Error {
  constructor(message: string) {
    super(`DELEGATION_PLAN_INVALID: ${message}`)
    this.name = 'DelegationPlanError'
  }
}

/** 规范化路径提示（相对项目根、统一分隔符）；不做授权判断，仅用于调度提示。 */
export function normalizeHintPath(raw: string, projectRoot: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const absolute = trimmed.startsWith('/') || /^[A-Za-z]:[\\/]/.test(trimmed) ? trimmed : `${projectRoot}/${trimmed}`
  // Windows 盘符是路径根，不能再补一个前导斜杠，也不能被 .. 弹出。
  const drive = /^[A-Za-z]:(?=[\\/])/.exec(absolute)?.[0] ?? ''
  const parts: string[] = []
  for (const piece of absolute.slice(drive.length).replace(/\\/g, '/').split('/')) {
    if (!piece || piece === '.') continue
    if (piece === '..') {
      parts.pop()
      continue
    }
    parts.push(piece)
  }
  return `${drive}/${parts.join('/')}`
}

function normalizeList(list: unknown, projectRoot: string): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list.slice(0, 32)) {
    if (typeof item !== 'string') continue
    const normalized = normalizeHintPath(item, projectRoot)
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * 校验并规范化一批任务：
 * - taskId 缺省自动生成；重复 taskId 拒绝；
 * - dependsOn 必须引用同一批次里存在的 taskId，不能自依赖，不能有环；
 * - 保留原始 task/role/acceptance 字段向后兼容。
 */
export function normalizeDelegationPlan(
  rawTasks: readonly DelegationPlanTask[],
  projectRoot: string,
): NormalizedDelegationTask[] {
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
    throw new DelegationPlanError('没有可派发的任务')
  }
  const expanded = rawTasks.slice(0, 8).map((raw, index) => ({
    ...raw,
    task: String(raw.task ?? '').trim(),
    taskId:
      typeof raw.taskId === 'string' && raw.taskId.trim()
        ? raw.taskId.trim().slice(0, 64)
        : `t${index + 1}`,
    dependsOn: Array.isArray(raw.dependsOn)
      ? raw.dependsOn.map((value: unknown) => String(value).trim()).filter(Boolean).slice(0, 16)
      : [],
    readPaths: normalizeList(raw.readPaths, projectRoot),
    writePaths: normalizeList(raw.writePaths, projectRoot),
  }))
  const seenIds = new Set<string>()
  for (const task of expanded) {
    if (!task.task) throw new DelegationPlanError(`任务 ${task.taskId} 内容为空`)
    if (seenIds.has(task.taskId)) throw new DelegationPlanError(`存在重复的 taskId：${task.taskId}`)
    seenIds.add(task.taskId)
  }
  for (const task of expanded) {
    for (const dep of task.dependsOn) {
      if (dep === task.taskId) throw new DelegationPlanError(`任务 ${task.taskId} 不能依赖自身`)
      if (!seenIds.has(dep)) throw new DelegationPlanError(`任务 ${task.taskId} 依赖了不存在的任务 ${dep}`)
    }
  }
  // 环检测（Kahn 拓扑）
  const indegree = new Map<string, number>()
  const adjacency = new Map<string, string[]>()
  for (const task of expanded) {
    indegree.set(task.taskId, task.dependsOn.length)
    for (const dep of task.dependsOn) {
      const list = adjacency.get(dep) ?? []
      list.push(task.taskId)
      adjacency.set(dep, list)
    }
  }
  const queue = [...indegree.entries()].filter(([, count]) => count === 0).map(([id]) => id)
  let visited = 0
  while (queue.length > 0) {
    const id = queue.shift()!
    visited += 1
    for (const next of adjacency.get(id) ?? []) {
      const count = (indegree.get(next) ?? 0) - 1
      indegree.set(next, count)
      if (count === 0) queue.push(next)
    }
  }
  if (visited !== expanded.length) {
    const cyclic = [...indegree.entries()].filter(([, count]) => count > 0).map(([id]) => id)
    throw new DelegationPlanError(`检测到循环依赖：${cyclic.join('、')}`)
  }
  return expanded
}

/** 两个任务声明的路径是否存在写入冲突（写-写或读-写）。 */
export function tasksConflict(
  a: { readPaths: readonly string[]; writePaths: readonly string[] },
  b: { readPaths: readonly string[]; writePaths: readonly string[] },
): { conflict: boolean; paths: string[] } {
  const shared: string[] = []
  const check = (left: readonly string[], right: readonly string[]) => {
    for (const path of left) {
      if (right.includes(path) && !shared.includes(path)) shared.push(path)
    }
  }
  check(a.writePaths, b.writePaths)
  check(a.writePaths, b.readPaths)
  check(a.readPaths, b.writePaths)
  return { conflict: shared.length > 0, paths: shared }
}

export function batchHasDeclaredConflict(tasks: readonly NormalizedDelegationTask[]): boolean {
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      if (tasksConflict(tasks[i]!, tasks[j]!).conflict) return true
    }
  }
  return false
}

export interface DelegationFingerprintContext {
  /** 实际传给子会话的执行策略（含写档位、工具策略、命令白名单、验收命令）。 */
  policy?: import('@nioma/protocol').ChildRunPolicy
  /** 解析后的有效角色配置；缺省时从 task.role + policy 推导。 */
  effective?: {
    role?: string
    writeScope?: string
    planApproval?: boolean
    toolPolicy?: import('@nioma/protocol').AgentToolPolicy
    rolePrompt?: string
  }
  /** 实际使用的模型渠道；不同模型/渠道不得共享结果。 */
  channel?: { provider?: string; baseUrl?: string; modelId?: string }
}

function normalizeToolPolicy(policy: import('@nioma/protocol').AgentToolPolicy | undefined) {
  if (!policy) return null
  return {
    allow: policy.allow ? [...new Set(policy.allow)].sort() : null,
    deny: policy.deny ? [...new Set(policy.deny)].sort() : null,
  }
}

/**
 * 全结构委派指纹：只有结构化字段逐项等价时才可能判重。
 *
 * 关键点：
 * - task 保留内部空白、换行与缩进（不压缩空白），避免把字符串/代码/换行语义不同的任务合并；
 * - expectedOutput、outputLimit、角色、验收条件、声明路径、依赖全部参与；
 * - 有效执行策略（写档位、工具策略、方案门禁、角色提示、命令白名单、验收命令）参与；
 * - 模型渠道参与，换模型/渠道后重新判断；
 * - 指纹不包含 taskId/title（仅批次标识/展示名，不影响结果语义）。
 */
export function delegationFingerprint(
  task: NormalizedDelegationTask,
  context: DelegationFingerprintContext = {},
): string {
  const acceptance = task.acceptance
    ? {
        expectedFiles: [...(task.acceptance.expectedFiles ?? [])].sort(),
        changedFiles: [...(task.acceptance.changedFiles ?? [])].sort(),
        requireReadOnly: task.acceptance.requireReadOnly === true,
      }
    : null
  const policy = context.policy
  const effective = context.effective
  return JSON.stringify({
    // 仅去掉首尾空白（规范化阶段已 trim）；内部空白/换行/缩进原样保留。
    task: task.task.trim(),
    expectedOutput: task.expectedOutput ?? null,
    outputLimit: task.outputLimit ?? null,
    role: effective?.role ?? task.role ?? policy?.role ?? 'general',
    writeScope: effective?.writeScope ?? policy?.writeScope ?? null,
    planApproval: effective?.planApproval ?? null,
    toolPolicy: normalizeToolPolicy(effective?.toolPolicy ?? policy?.toolPolicy),
    rolePrompt: effective?.rolePrompt ?? policy?.rolePrompt ?? null,
    commandAllowlist: policy?.commandAllowlist ? [...policy.commandAllowlist] : null,
    verificationCommands: policy?.verificationCommands ? [...policy.verificationCommands] : null,
    model: context.channel
      ? {
          provider: context.channel.provider ?? null,
          baseUrl: context.channel.baseUrl ?? null,
          modelId: context.channel.modelId ?? null,
        }
      : null,
    dependsOn: [...task.dependsOn].sort(),
    readPaths: [...task.readPaths].sort(),
    writePaths: [...task.writePaths].sort(),
    acceptance,
  })
}

/**
 * 用户/任务是否明确要求再次独立执行。
 *
 * 这类请求不能按重复任务合并或跨批次复用，否则会把用户要求的「再验证一次」
 * 吞成「已有结果直接用」。宁可多执行一次，也不误合并。
 */
export function taskRequestsFreshRun(task: Pick<DelegationPlanTask, 'task' | 'expectedOutput' | 'title'>): boolean {
  const text = [task.title ?? '', task.task ?? '', task.expectedOutput ?? ''].join('\n')
  return /(?:再次|重新)\s*(?:独立)?\s*(?:验证|检查|执行|运行|测试|确认|复核|分析|生成|派发)|独立验证|(?:再跑|重跑|再执行|重新跑)\s*一次|执行两遍|各执行一次/.test(text)
}
