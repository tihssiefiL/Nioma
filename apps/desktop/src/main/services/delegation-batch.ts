/**
 * 父子 Agent 批次 Token / 费用聚合（第十一轮 P1）。
 *
 * 纯函数：只基于已有 usage 事实做汇总，不引入第二套账本。
 * - 父自身消耗来自父 run.finished.usage；
 * - 子任务消耗来自各子 run.finished.usage / DelegationOutcome.usage；
 * - 缺失 usage 标记 available/incomplete，绝不用 0 冒充；
 * - 总消耗 = 父自身 + 子任务累计（不重复累计同一子任务）；
 * - 并行墙钟耗时按「最早开始 → 最晚结束」跨度，不把并行子任务耗时相加。
 */

import type {
  DelegationDecisionValue,
  DelegationBatchChildSummary,
  DelegationBatchSummary,
  DelegationDelivery,
  DelegationDeliveryStatus,
  DelegationRole,
  DelegationUsageSummary,
  DelegationUsageTotals,
  Usage,
} from '@nioma/protocol'

export interface BatchChildMeta {
  childSessionId: string
  childRunId?: string
  title: string
  taskId?: string
  dependsOn?: string[]
  writePaths?: string[]
  queueWaitMs?: number
  queueReason?: string
  blockedReason?: string
  role: DelegationRole
  status: 'queued' | 'starting' | 'running' | 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked'
  delivery?: DelegationDelivery
  usage?: DelegationUsageSummary
  startedAt: number
  finishedAt?: number
  durationMs?: number
  truncated?: boolean
}

export interface BatchMeta {
  batchId: string
  parentSessionId: string
  parentRunId: string
  startedAt: number
  children: BatchChildMeta[]
  parentWaitMs?: number
  /** 确定性委派决策与原因（诊断/可观测性）。 */
  decision?: string
  decisionReasons?: string[]
}

export function summarizeUsage(usage: Usage | undefined): DelegationUsageSummary {
  if (!usage) return { available: false, incomplete: true }
  const billing = usage.billing ?? null
  return {
    available: true,
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.total,
    ...(billing && Number.isFinite(billing.amount)
      ? {
          cost: billing.amount,
          currency: billing.currency,
          costSource:
            billing.source === 'reported'
              ? 'reported'
              : billing.source === 'official'
                ? 'official'
                : 'catalog',
        }
      : {}),
    ...(usage.estimated ? { incomplete: true } : {}),
  }
}

function addTokenField(
  current: number | undefined,
  contribution: number | undefined,
  hasData: boolean,
): number | undefined {
  if (!hasData || contribution === undefined || !Number.isFinite(contribution)) return current
  return (current ?? 0) + contribution
}

/** 汇总一组 usage；缺失项只标记 incomplete，不按 0 计入可用合计。 */
export function aggregateUsage(items: ReadonlyArray<DelegationUsageSummary>): DelegationUsageTotals {
  let available = false
  let incomplete = false
  let input: number | undefined
  let output: number | undefined
  let cacheRead: number | undefined
  let cacheWrite: number | undefined
  let totalTokens: number | undefined
  let cost: number | undefined
  let currency: 'CNY' | 'USD' | undefined
  let costSeen = false

  for (const item of items) {
    if (!item.available) {
      incomplete = true
      continue
    }
    available = true
    if (item.incomplete) incomplete = true
    input = addTokenField(input, item.input, item.input !== undefined)
    output = addTokenField(output, item.output, item.output !== undefined)
    cacheRead = addTokenField(cacheRead, item.cacheRead, item.cacheRead !== undefined)
    cacheWrite = addTokenField(cacheWrite, item.cacheWrite, item.cacheWrite !== undefined)
    totalTokens = addTokenField(totalTokens, item.totalTokens, item.totalTokens !== undefined)
    if (item.cost !== undefined && Number.isFinite(item.cost)) {
      costSeen = true
      cost = (cost ?? 0) + item.cost
      if (currency === undefined) currency = item.currency
      else if (item.currency !== currency) {
        currency = undefined
        incomplete = true
      }
    } else {
      incomplete = true
    }
  }
  if (available && !costSeen) incomplete = true
  return {
    available,
    incomplete,
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(cacheRead !== undefined ? { cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined && currency ? { cost, currency } : {}),
  }
}

function deliveryStatusFor(child: BatchChildMeta): DelegationDeliveryStatus | undefined {
  if (child.delivery?.status) return child.delivery.status
  if (child.status === 'timeout') return 'timeout'
  if (child.status === 'stopped') return 'cancelled'
  if (child.status === 'blocked') return 'blocked'
  if (child.status === 'failed') return 'failed'
  return undefined
}

export function buildDelegationBatchSummary(input: {
  meta: BatchMeta
  parentUsage: DelegationUsageSummary
  generatedAt?: number
}): DelegationBatchSummary {
  const { meta, parentUsage } = input
  const children: DelegationBatchChildSummary[] = meta.children.map((child) => {
    const usage = child.usage ?? { available: false, incomplete: true }
    const deliveryStatus = deliveryStatusFor(child)
    return {
      childSessionId: child.childSessionId,
      ...(child.childRunId ? { childRunId: child.childRunId } : {}),
      title: child.title,
      role: child.role,
      status: child.status === 'timeout'
        ? 'timeout'
        : child.status === 'stopped'
          ? 'stopped'
          : child.status === 'done'
            ? 'done'
            : child.status === 'blocked'
              ? 'blocked'
              : 'failed',
      ...(child.taskId ? { taskId: child.taskId } : {}),
      ...(child.dependsOn && child.dependsOn.length > 0 ? { dependsOn: child.dependsOn } : {}),
      ...(child.writePaths && child.writePaths.length > 0 ? { writePaths: child.writePaths } : {}),
      ...(child.queueWaitMs !== undefined ? { queueWaitMs: child.queueWaitMs } : {}),
      ...(child.queueReason ? { queueReason: child.queueReason } : {}),
      ...(child.blockedReason ? { blockedReason: child.blockedReason } : {}),
      ...(deliveryStatus ? { deliveryStatus } : {}),
      ...(child.durationMs !== undefined ? { durationMs: child.durationMs } : {}),
      startedAt: child.startedAt,
      ...(child.finishedAt !== undefined ? { finishedAt: child.finishedAt } : {}),
      usage,
      ...(child.truncated ? { truncated: true } : {}),
    }
  })

  const counts = {
    total: children.length,
    done: children.filter((child) => child.status === 'done').length,
    failed: children.filter((child) => child.status === 'failed').length,
    cancelled: children.filter((child) => child.status === 'stopped').length,
    timeout: children.filter((child) => child.status === 'timeout').length,
    verified: children.filter((child) => child.deliveryStatus === 'verified').length,
    unverified: children.filter((child) => child.deliveryStatus === 'unverified').length,
    conflictOrPartial: children.filter(
      (child) => child.deliveryStatus === 'conflict' || child.deliveryStatus === 'partial',
    ).length,
    blocked: children.filter((child) => child.status === 'blocked').length,
    queued: children.filter((child) => (child.status as string) === 'queued').length,
  }

  const starts = meta.children
    .map((child) => child.startedAt)
    .filter((value) => Number.isFinite(value))
  const ends = meta.children
    .map((child) => child.finishedAt)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const parallelWallClockMs =
    starts.length > 0 && ends.length > 0 ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : 0

  const childUsage = aggregateUsage(children.map((child) => child.usage))
  const totalUsage = aggregateUsage([parentUsage, ...children.map((child) => child.usage)])
  const complete =
    parentUsage.available === true &&
    !parentUsage.incomplete &&
    children.length > 0 &&
    children.every((child) => child.usage.available === true && child.usage.incomplete !== true) &&
    totalUsage.cost !== undefined &&
    !totalUsage.incomplete

  return {
    batchId: meta.batchId,
    parentSessionId: meta.parentSessionId,
    parentRunId: meta.parentRunId,
    children,
    counts,
    parallelWallClockMs,
    ...(meta.parentWaitMs !== undefined ? { parentWaitMs: meta.parentWaitMs } : {}),
    parentUsage,
    childUsage,
    totalUsage,
    complete,
    ...(meta.decision ? { decision: meta.decision as DelegationDecisionValue } : {}),
    ...(meta.decisionReasons ? { decisionReasons: meta.decisionReasons } : {}),
    generatedAt: input.generatedAt ?? Date.now(),
  }
}


export interface BatchReconciliation {
  parentEntryCount: number
  childEntryCount: number
  /** 子任务数 vs 有 usage 记录的轮次（缺失时列出）。 */
  childrenWithUsage: number
  childrenMissingUsage: string[]
  duplicateTurnIds: string[]
  /** 汇总的 totalTokens 与账本记录之和的差异（缺失时为 null）。 */
  totalTokensDelta: number | null
  costDelta: number | null
  matches: boolean
}

/**
 * 用原始 usage 账本记录核对批次汇总（对账用，不写回、不参与计费）。
 * 输入 entries 按 turnId 去重；重复的 turnId 会单列出来供排查重复记账。
 */
export function reconcileBatchWithLedger(
  summary: DelegationBatchSummary,
  entries: ReadonlyArray<{
    turnId: string
    source: string
    sessionId: string
    parentRunId?: string
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    cost?: number
    costCurrency?: 'CNY' | 'USD'
  }>,
): BatchReconciliation {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const entry of entries) {
    if (seen.has(entry.turnId)) duplicates.add(entry.turnId)
    seen.add(entry.turnId)
  }
  const parentEntries = entries.filter((entry) => entry.turnId === summary.parentRunId)
  const childEntries = entries.filter((entry) => entry.parentRunId === summary.parentRunId)
  const childSessionIds = new Set(summary.children.map((child) => child.childSessionId))
  const childUsageBySession = new Set(childEntries.map((entry) => entry.sessionId))
  // 对账口径：汇总里的每个子任务都必须在账本里有对应子会话记录且 usage 可用；
  // 汇总本身缺 usage 也计入缺失。不能因为账本完全没有子记录就当作对齐。
  const missing = summary.children
    .filter(
      (child) =>
        !childUsageBySession.has(child.childSessionId) ||
        !child.usage.available ||
        child.usage.incomplete === true,
    )
    .map((child) => child.childSessionId)

  // 只统计本批次的父/子记录（按 turnId 与 parentRunId 精确匹配，避免重复计入其他批次）。
  const ledgerEntries = [...parentEntries, ...childEntries]
  const ledgerTokens = ledgerEntries.reduce(
    (acc, entry) => acc + entry.input + entry.output + entry.cacheRead + entry.cacheWrite,
    0,
  )
  const summaryTokens = summary.totalUsage.totalTokens
  const totalTokensDelta =
    summaryTokens === undefined || summary.complete === false ? null : summaryTokens - ledgerTokens
  const ledgerCosts = ledgerEntries.filter(
    (entry) => entry.cost !== undefined && Number.isFinite(entry.cost),
  )
  const ledgerCost = ledgerCosts.reduce((acc, entry) => acc + (entry.cost ?? 0), 0)
  const summaryCost = summary.totalUsage.cost
  const costDelta =
    summaryCost === undefined || summary.complete === false || ledgerCosts.length === 0
      ? null
      : Math.round((summaryCost - ledgerCost) * 1e6) / 1e6
  const duplicateInBatch = [...duplicates].filter(
    (turnId) =>
      turnId === summary.parentRunId ||
      childEntries.some((entry) => entry.turnId === turnId && childSessionIds.has(entry.sessionId)),
  )

  return {
    parentEntryCount: parentEntries.length,
    childEntryCount: childEntries.length,
    childrenWithUsage: summary.children.length - missing.length,
    childrenMissingUsage: missing,
    duplicateTurnIds: duplicateInBatch,
    totalTokensDelta,
    costDelta,
    matches:
      missing.length === 0 &&
      duplicateInBatch.length === 0 &&
      parentEntries.length === 1 &&
      (totalTokensDelta === null || totalTokensDelta === 0),
  }
}
