/**
 * 第二十二轮真实模型调用预算与费用守卫。
 *
 * 设计目标：
 * - 在任务/请求开始前做硬性阻断（最大任务、请求、Token、耗时、费用、并发、重试、用户停止）；
 * - 明确区分 Provider 返回的真实费用、Provider usage、按当前已配置价格的估算、缓存命中
 *   Token、推理 Token、子 Agent 独立费用与自动重试费用；
 * - 父子 Agent 用量按记录 id 与 includesChildUsage/includedRecordIds 去重，禁止重复统计；
 * - 严格费用上限模式下，缺少可靠价格/费用记录时拒绝继续调用，而不是按 0 费用放行。
 */
import type { ModelUsageRecord } from './types'

export interface TokenLimits {
  input?: number
  output?: number
  total?: number
}

export interface PriceTable {
  /** 人民币 / 百万输入 Token（未声明缓存折扣时按全价保守估算）。 */
  inputPerMillionCny?: number
  outputPerMillionCny?: number
  cacheReadPerMillionCny?: number
  cacheWritePerMillionCny?: number
  reasoningPerMillionCny?: number
}

export interface BudgetLimits {
  maxTasks?: number
  maxRequests?: number
  maxTokensPerTask?: TokenLimits
  maxTotalInputTokens?: number
  maxTotalOutputTokens?: number
  maxDurationMs?: number
  maxTaskDurationMs?: number
  maxCostPerTaskCny?: number
  maxTotalCostCny?: number
  maxRetries?: number
  maxConcurrency?: number
  /** 严格费用上限：无可靠价格/费用时必须阻断。 */
  strictCostCap?: boolean
  pricing?: PriceTable
}

export interface BudgetUsageSummary {
  totalRecords: number
  countedRecords: number
  duplicateRecordIds: string[]
  excludedChildRecordIds: string[]
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  /** Provider 真实返回的费用合计（仅统计给出的记录）。 */
  reportedCostCny: number
  /** 当前配置价格估算的费用合计（无 provider 费用时）。 */
  estimatedCostCny: number
  /** 预算判定采用的费用（优先 provider 真实费用）。 */
  effectiveCostCny: number
  /** 子 Agent 独立费用（信息项，已包含在 effective 中且不重复相加）。 */
  childCostCny: number
  childInputTokens: number
  childOutputTokens: number
  /** 自动重试产生的费用（信息项，已包含在 effective 中）。 */
  retryCostCny: number
  retryInputTokens: number
  retryOutputTokens: number
  /** 存在无法确定费用的记录。 */
  costUnknown: boolean
  unknownCostRecordIds: string[]
  pricingConfigured: boolean
  providerReportedCount: number
  estimatedCount: number
}

export interface BudgetDecision {
  allowed: boolean
  code?:
    | 'STOPPED'
    | 'MAX_TASKS'
    | 'MAX_REQUESTS'
    | 'TASK_TOKEN_LIMIT'
    | 'TOTAL_INPUT_LIMIT'
    | 'TOTAL_OUTPUT_LIMIT'
    | 'DURATION_LIMIT'
    | 'TASK_DURATION_LIMIT'
    | 'TASK_COST_LIMIT'
    | 'TOTAL_COST_LIMIT'
    | 'COST_UNKNOWN'
    | 'MAX_CONCURRENCY'
    | 'NO_RETRY_BUDGET'
  reason?: string
}

export interface BudgetSnapshot {
  limits: BudgetLimits
  stopped: boolean
  stopReason?: string
  userStopped: boolean
  tasksStarted: number
  requestsStarted: number
  activeTasks: number
  retries: Record<string, number>
  elapsedMs: number
  usage: BudgetUsageSummary
  taskUsage: Record<
    string,
    {
      requests: number
      inputTokens: number
      outputTokens: number
      effectiveCostCny: number
      costUnknown: boolean
      stopped?: string
    }
  >
  pricingConfigured: boolean
  strictCostCap: boolean
}

function pricingConfigured(pricing?: PriceTable): boolean {
  if (!pricing) return false
  return (
    typeof pricing.inputPerMillionCny === 'number' &&
    pricing.inputPerMillionCny >= 0 &&
    typeof pricing.outputPerMillionCny === 'number' &&
    pricing.outputPerMillionCny >= 0
  )
}

export function estimateCostCny(record: ModelUsageRecord, pricing?: PriceTable): number | null {
  if (!pricingConfigured(pricing) || !pricing) return null
  const inputPrice = pricing.inputPerMillionCny ?? 0
  const outputPrice = pricing.outputPerMillionCny ?? 0
  const cacheReadPrice = pricing.cacheReadPerMillionCny ?? inputPrice
  const cacheWritePrice = pricing.cacheWritePerMillionCny ?? inputPrice
  const reasoningPrice = pricing.reasoningPerMillionCny ?? outputPrice
  const cacheRead = Math.min(record.cacheReadTokens ?? 0, record.inputTokens)
  const cacheWrite = Math.min(record.cacheWriteTokens ?? 0, Math.max(0, record.inputTokens - cacheRead))
  const plainInput = Math.max(0, record.inputTokens - cacheRead - cacheWrite)
  const reasoning = Math.min(record.reasoningTokens ?? 0, record.outputTokens)
  const plainOutput = Math.max(0, record.outputTokens - reasoning)
  const cost =
    (plainInput * inputPrice +
      cacheRead * cacheReadPrice +
      cacheWrite * cacheWritePrice +
      plainOutput * outputPrice +
      reasoning * reasoningPrice) /
    1_000_000
  return Math.round(cost * 1_000_000) / 1_000_000
}

export function recordCostCny(record: ModelUsageRecord, pricing?: PriceTable): number | null {
  if (typeof record.providerCostCny === 'number' && Number.isFinite(record.providerCostCny)) {
    return record.providerCostCny
  }
  if (typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)) {
    return record.estimatedCostCny
  }
  return estimateCostCny(record, pricing)
}

export function normalizeUsageRecords(
  records: readonly ModelUsageRecord[],
  pricing?: PriceTable,
): BudgetUsageSummary {
  const seen = new Set<string>()
  const duplicateRecordIds: string[] = []
  const unique: ModelUsageRecord[] = []
  for (const record of records) {
    if (seen.has(record.id)) {
      duplicateRecordIds.push(record.id)
      continue
    }
    seen.add(record.id)
    unique.push(record)
  }
  const excluded = new Set<string>()
  for (const record of unique) {
    for (const id of record.includedRecordIds ?? []) excluded.add(id)
  }
  // 父记录声明 includesChildUsage 但未列出子 id 时，约定同一 taskId 下 ownership=child 的记录不重复计入。
  const aggregateTasks = new Set(
    unique
      .filter((record) => record.includesChildUsage === true && !(record.includedRecordIds?.length))
      .map((record) => `${record.taskId}\u0000${record.ownership}`),
  )
  const counted: ModelUsageRecord[] = []
  const excludedChildRecordIds: string[] = []
  for (const record of unique) {
    if (excluded.has(record.id)) {
      excludedChildRecordIds.push(record.id)
      continue
    }
    if (record.ownership === 'child') {
      const aggregateMarker = `${record.taskId}\u0000parent`
      if (aggregateTasks.has(aggregateMarker)) {
        // 仅当该任务确实存在父聚合记录时排除子记录。
        const hasAggregate = unique.some(
          (item) =>
            item.taskId === record.taskId &&
            item.ownership === 'parent' &&
            item.includesChildUsage === true &&
            !(item.includedRecordIds?.length),
        )
        if (hasAggregate) {
          excludedChildRecordIds.push(record.id)
          continue
        }
      }
    }
    counted.push(record)
  }

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let reportedCostCny = 0
  let estimatedCostCny = 0
  let effectiveCostCny = 0
  let childCostCny = 0
  let childInputTokens = 0
  let childOutputTokens = 0
  let retryCostCny = 0
  let retryInputTokens = 0
  let retryOutputTokens = 0
  const unknownCostRecordIds: string[] = []
  let providerReportedCount = 0
  let estimatedCount = 0

  const costOf = (record: ModelUsageRecord): number | null => recordCostCny(record, pricing)
  for (const record of unique) {
    if (excludedChildRecordIds.includes(record.id)) {
      // 子记录虽然不重复计入预算，仍单独汇总子 Agent 独立费用信息（来自子记录本身，不叠加到 effective）。
      const childCost = costOf(record)
      if (record.ownership === 'child') {
        if (childCost !== null) childCostCny += childCost
        childInputTokens += record.inputTokens
        childOutputTokens += record.outputTokens
      }
      continue
    }
  }
  for (const record of counted) {
    inputTokens += record.inputTokens
    outputTokens += record.outputTokens
    cacheReadTokens += record.cacheReadTokens ?? 0
    cacheWriteTokens += record.cacheWriteTokens ?? 0
    reasoningTokens += record.reasoningTokens ?? 0
    const providerCost =
      typeof record.providerCostCny === 'number' && Number.isFinite(record.providerCostCny)
        ? record.providerCostCny
        : null
    const estimated =
      providerCost !== null
        ? null
        : typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)
          ? record.estimatedCostCny
          : estimateCostCny(record, pricing)
    const effective = providerCost ?? estimated
    if (providerCost !== null) {
      reportedCostCny += providerCost
      providerReportedCount += 1
    } else if (estimated !== null) {
      estimatedCostCny += estimated
      estimatedCount += 1
    } else {
      unknownCostRecordIds.push(record.id)
    }
    if (effective !== null) {
      effectiveCostCny += effective
      if (record.ownership === 'child') childCostCny += effective
      if (record.ownership === 'retry') retryCostCny += effective
    }
    if (record.ownership === 'child') {
      childInputTokens += record.inputTokens
      childOutputTokens += record.outputTokens
    }
    if (record.ownership === 'retry') {
      retryInputTokens += record.inputTokens
      retryOutputTokens += record.outputTokens
    }
  }

  return {
    totalRecords: records.length,
    countedRecords: counted.length,
    duplicateRecordIds,
    excludedChildRecordIds,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    reportedCostCny: Math.round(reportedCostCny * 1_000_000) / 1_000_000,
    estimatedCostCny: Math.round(estimatedCostCny * 1_000_000) / 1_000_000,
    effectiveCostCny: Math.round(effectiveCostCny * 1_000_000) / 1_000_000,
    childCostCny: Math.round(childCostCny * 1_000_000) / 1_000_000,
    childInputTokens,
    childOutputTokens,
    retryCostCny: Math.round(retryCostCny * 1_000_000) / 1_000_000,
    retryInputTokens,
    retryOutputTokens,
    costUnknown: unknownCostRecordIds.length > 0,
    unknownCostRecordIds,
    pricingConfigured: pricingConfigured(pricing),
    providerReportedCount,
    estimatedCount,
  }
}

export class BudgetController {
  private readonly records: ModelUsageRecord[] = []
  private readonly startedAt: number
  private stoppedReason?: string
  private userStoppedFlag = false
  private tasksStarted = 0
  private requestsStarted = 0
  private activeTasks = 0
  private readonly taskStartedAt = new Map<string, number>()
  private readonly taskRequests = new Map<string, number>()
  private readonly taskUsageOverride = new Map<string, { input: number; output: number; cost: number; unknown: boolean }>()
  private readonly retries = new Map<string, number>()
  private readonly taskStops = new Map<string, string>()
  private summary: BudgetUsageSummary

  constructor(
    readonly limits: BudgetLimits,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = this.now()
    this.summary = normalizeUsageRecords([], limits.pricing)
  }

  get stopped(): boolean {
    return this.stoppedReason !== undefined
  }

  get stopReason(): string | undefined {
    return this.stoppedReason
  }

  get userStopped(): boolean {
    return this.userStoppedFlag
  }

  private elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt)
  }

  private taskUsage(taskId: string): { input: number; output: number; cost: number; unknown: boolean } {
    const cached = this.taskUsageOverride.get(taskId)
    if (cached) return cached
    const taskRecords = this.records.filter((record) => record.taskId === taskId)
    const summary = normalizeUsageRecords(taskRecords, this.limits.pricing)
    const value = {
      input: summary.inputTokens,
      output: summary.outputTokens,
      cost: summary.effectiveCostCny,
      unknown: summary.costUnknown,
    }
    this.taskUsageOverride.set(taskId, value)
    return value
  }

  stop(reason: string): void {
    if (!this.stoppedReason) this.stoppedReason = reason
  }

  userStop(): void {
    this.userStoppedFlag = true
    this.stop('用户中止评测')
  }

  acquireTaskSlot(taskId: string): BudgetDecision {
    if (this.stopped) return { allowed: false, code: 'STOPPED', reason: this.stoppedReason }
    if (this.limits.maxDurationMs !== undefined && this.elapsedMs() >= this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限（${this.limits.maxDurationMs}ms）`)
      return { allowed: false, code: 'DURATION_LIMIT', reason: this.stoppedReason }
    }
    if (this.limits.maxTasks !== undefined && this.tasksStarted >= this.limits.maxTasks) {
      return { allowed: false, code: 'MAX_TASKS', reason: `已达到最大任务数量 ${this.limits.maxTasks}` }
    }
    if (
      this.limits.maxConcurrency !== undefined &&
      this.activeTasks >= this.limits.maxConcurrency
    ) {
      return { allowed: false, code: 'MAX_CONCURRENCY', reason: `并发已达到上限 ${this.limits.maxConcurrency}` }
    }
    this.tasksStarted += 1
    this.activeTasks += 1
    this.taskStartedAt.set(taskId, this.now())
    this.taskRequests.set(taskId, 0)
    this.taskUsageOverride.delete(taskId)
    return { allowed: true }
  }

  releaseTaskSlot(taskId: string): void {
    this.activeTasks = Math.max(0, this.activeTasks - 1)
    this.taskStartedAt.delete(taskId)
  }

  consumeRetry(taskId: string): boolean {
    const used = this.retries.get(taskId) ?? 0
    const max = this.limits.maxRetries ?? 0
    if (used >= max) return false
    this.retries.set(taskId, used + 1)
    return true
  }

  beforeRequest(input: {
    taskId: string
    estimatedInputTokens?: number
    estimatedOutputTokens?: number
    estimatedCostCny?: number
  }): BudgetDecision {
    if (this.stopped) return { allowed: false, code: 'STOPPED', reason: this.stoppedReason }
    const existingTaskStop = this.taskStops.get(input.taskId)
    if (existingTaskStop) {
      return { allowed: false, code: 'TASK_TOKEN_LIMIT', reason: existingTaskStop }
    }
    const now = this.now()
    if (this.limits.maxDurationMs !== undefined && now - this.startedAt >= this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限（${this.limits.maxDurationMs}ms）`)
      return { allowed: false, code: 'DURATION_LIMIT', reason: this.stoppedReason }
    }
    const taskStart = this.taskStartedAt.get(input.taskId)
    if (
      this.limits.maxTaskDurationMs !== undefined &&
      taskStart !== undefined &&
      now - taskStart >= this.limits.maxTaskDurationMs
    ) {
      return { allowed: false, code: 'TASK_DURATION_LIMIT', reason: `任务 ${input.taskId} 超过最大执行时间` }
    }
    if (this.limits.maxRequests !== undefined && this.requestsStarted >= this.limits.maxRequests) {
      this.stop(`已达到最大模型请求数量 ${this.limits.maxRequests}`)
      return { allowed: false, code: 'MAX_REQUESTS', reason: this.stopReason }
    }
    const estimatedInput = Math.max(0, input.estimatedInputTokens ?? 0)
    const estimatedOutput = Math.max(0, input.estimatedOutputTokens ?? 0)
    const task = this.taskUsage(input.taskId)
    if (this.limits.maxTokensPerTask) {
      const limit = this.limits.maxTokensPerTask
      if (limit.input !== undefined && task.input + estimatedInput > limit.input) {
        return { allowed: false, code: 'TASK_TOKEN_LIMIT', reason: `任务 ${input.taskId} 输入 Token 将超过单任务上限` }
      }
      if (limit.output !== undefined && task.output + estimatedOutput > limit.output) {
        return { allowed: false, code: 'TASK_TOKEN_LIMIT', reason: `任务 ${input.taskId} 输出 Token 将超过单任务上限` }
      }
      if (limit.total !== undefined && task.input + task.output + estimatedInput + estimatedOutput > limit.total) {
        return { allowed: false, code: 'TASK_TOKEN_LIMIT', reason: `任务 ${input.taskId} 总 Token 将超过单任务上限` }
      }
    }
    if (
      this.limits.maxTotalInputTokens !== undefined &&
      this.summary.inputTokens + estimatedInput > this.limits.maxTotalInputTokens
    ) {
      this.stop(`总输入 Token 将超过上限 ${this.limits.maxTotalInputTokens}`)
      return { allowed: false, code: 'TOTAL_INPUT_LIMIT', reason: this.stopReason }
    }
    if (
      this.limits.maxTotalOutputTokens !== undefined &&
      this.summary.outputTokens + estimatedOutput > this.limits.maxTotalOutputTokens
    ) {
      this.stop(`总输出 Token 将超过上限 ${this.limits.maxTotalOutputTokens}`)
      return { allowed: false, code: 'TOTAL_OUTPUT_LIMIT', reason: this.stopReason }
    }
    if (this.limits.strictCostCap) {
      if (!pricingConfigured(this.limits.pricing) && task.input + estimatedInput + task.output + estimatedOutput > 0) {
        this.stop('严格费用上限模式下缺少可用价格配置，拒绝发起调用')
        return { allowed: false, code: 'COST_UNKNOWN', reason: this.stopReason }
      }
      if (task.unknown || this.summary.costUnknown) {
        this.stop('严格费用上限模式下存在费用未知的历史记录，拒绝继续调用')
        return { allowed: false, code: 'COST_UNKNOWN', reason: this.stopReason }
      }
    }
    const estimatedCost = Math.max(
      0,
      input.estimatedCostCny ??
        (pricingConfigured(this.limits.pricing) && this.limits.pricing
          ? (estimatedInput * (this.limits.pricing.inputPerMillionCny ?? 0) +
              estimatedOutput * (this.limits.pricing.outputPerMillionCny ?? 0)) /
            1_000_000
          : 0),
    )
    const effectiveCost = task.cost + estimatedCost
    if (this.limits.maxCostPerTaskCny !== undefined && effectiveCost > this.limits.maxCostPerTaskCny) {
      return {
        allowed: false,
        code: 'TASK_COST_LIMIT',
        reason: `任务 ${input.taskId} 费用预估 ${effectiveCost.toFixed(4)} 超过单任务上限 ${this.limits.maxCostPerTaskCny}`,
      }
    }
    if (
      this.limits.maxTotalCostCny !== undefined &&
      this.summary.effectiveCostCny + estimatedCost > this.limits.maxTotalCostCny
    ) {
      this.stop(`总费用预估将超过上限 ${this.limits.maxTotalCostCny} 元`)
      return { allowed: false, code: 'TOTAL_COST_LIMIT', reason: this.stopReason }
    }
    return { allowed: true }
  }

  recordRequestStart(taskId: string): void {
    this.requestsStarted += 1
    this.taskRequests.set(taskId, (this.taskRequests.get(taskId) ?? 0) + 1)
  }

  /** 记录一条真实/估算 usage；返回是否触发了预算中止或单任务超限。 */
  recordUsage(record: ModelUsageRecord): { stopped: boolean; reason?: string; taskStopped?: string } {
    if (!this.records.some((item) => item.id === record.id)) {
      this.records.push(record)
    }
    this.summary = normalizeUsageRecords(this.records, this.limits.pricing)
    // 重建任务缓存
    this.taskUsageOverride.clear()
    const allTaskIds = new Set([...this.records.map((item) => item.taskId), ...this.taskStartedAt.keys()])
    for (const taskId of allTaskIds) {
      const taskRecords = this.records.filter((item) => item.taskId === taskId)
      const summary = normalizeUsageRecords(taskRecords, this.limits.pricing)
      this.taskUsageOverride.set(taskId, {
        input: summary.inputTokens,
        output: summary.outputTokens,
        cost: summary.effectiveCostCny,
        unknown: summary.costUnknown,
      })
    }
    const task = this.taskUsage(record.taskId)
    let taskStopped: string | undefined
    const tokenLimit = this.limits.maxTokensPerTask
    if (tokenLimit) {
      if (tokenLimit.input !== undefined && task.input > tokenLimit.input) taskStopped = `任务 ${record.taskId} 输入 Token 超限`
      if (tokenLimit.output !== undefined && task.output > tokenLimit.output) taskStopped = `任务 ${record.taskId} 输出 Token 超限`
      if (tokenLimit.total !== undefined && task.input + task.output > tokenLimit.total) taskStopped = `任务 ${record.taskId} 总 Token 超限`
    }
    if (this.limits.maxCostPerTaskCny !== undefined && task.cost > this.limits.maxCostPerTaskCny) {
      taskStopped = `任务 ${record.taskId} 费用超过单任务上限`
    }
    if (taskStopped) this.taskStops.set(record.taskId, taskStopped)
    if (this.limits.strictCostCap && (task.unknown || this.summary.costUnknown)) {
      this.stop('严格费用上限模式下出现费用未知记录，停止后续调用')
    }
    if (
      this.limits.maxTotalCostCny !== undefined &&
      this.summary.effectiveCostCny > this.limits.maxTotalCostCny
    ) {
      this.stop(`总费用 ${this.summary.effectiveCostCny} 超过上限 ${this.limits.maxTotalCostCny} 元`)
    }
    if (
      this.limits.maxTotalInputTokens !== undefined &&
      this.summary.inputTokens > this.limits.maxTotalInputTokens
    ) {
      this.stop(`总输入 Token ${this.summary.inputTokens} 超过上限`)
    }
    if (
      this.limits.maxTotalOutputTokens !== undefined &&
      this.summary.outputTokens > this.limits.maxTotalOutputTokens
    ) {
      this.stop(`总输出 Token ${this.summary.outputTokens} 超过上限`)
    }
    if (this.limits.maxDurationMs !== undefined && this.elapsedMs() > this.limits.maxDurationMs) {
      this.stop(`总执行时间超过上限 ${this.limits.maxDurationMs}ms`)
    }
    return {
      stopped: this.stopped,
      ...(this.stopReason ? { reason: this.stopReason } : {}),
      ...(taskStopped ? { taskStopped } : {}),
    }
  }

  summaryNow(): BudgetUsageSummary {
    return normalizeUsageRecords(this.records, this.limits.pricing)
  }

  snapshot(): BudgetSnapshot {
    const taskUsage: BudgetSnapshot['taskUsage'] = {}
    const taskIds = new Set([...this.records.map((item) => item.taskId), ...this.taskRequests.keys()])
    for (const taskId of taskIds) {
      const usage = this.taskUsage(taskId)
      const stopReason = this.taskStops.get(taskId)
      taskUsage[taskId] = {
        requests: this.taskRequests.get(taskId) ?? 0,
        inputTokens: usage.input,
        outputTokens: usage.output,
        effectiveCostCny: usage.cost,
        costUnknown: usage.unknown,
        ...(stopReason ? { stopped: stopReason } : {}),
      }
    }
    return {
      limits: this.limits,
      stopped: this.stopped,
      ...(this.stopReason ? { stopReason: this.stopReason } : {}),
      userStopped: this.userStoppedFlag,
      tasksStarted: this.tasksStarted,
      requestsStarted: this.requestsStarted,
      activeTasks: this.activeTasks,
      retries: Object.fromEntries(this.retries),
      elapsedMs: this.elapsedMs(),
      usage: this.summaryNow(),
      taskUsage,
      pricingConfigured: pricingConfigured(this.limits.pricing),
      strictCostCap: this.limits.strictCostCap === true,
    }
  }
}

/** 有界并发执行（不依赖外部库）；停止后不再启动后续任务。 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<Array<{ item: T; index: number; result?: R; skipped?: boolean }>> {
  const limit = Math.max(1, Math.floor(concurrency))
  const output: Array<{ item: T; index: number; result?: R; skipped?: boolean }> = new Array(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      const item = items[index]!
      if (shouldStop?.()) {
        output[index] = { item, index, skipped: true }
        continue
      }
      const result = await worker(item, index)
      output[index] = { item, index, result }
    }
  })
  await Promise.all(runners)
  return output
}
