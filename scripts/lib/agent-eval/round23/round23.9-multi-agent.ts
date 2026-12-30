/**
 * Round 23.9：多 Agent 交付语义与版本化判定（v2）。
 *
 * 真实 F1 中三个子 Agent 实际完成了独立源码分析，父 Agent 汇总后统一写入
 * reports/*.json。旧版 F1-delegation 只看子 Agent changedFiles，因此把合法的
 * 「子 Agent 分析 + 父 Agent 统一落盘」（模式 B）误判成未委派。
 *
 * v2 明确区分并取证：
 * - 真实任务委派（delegate_agents 调用 + 真实子会话关联）；
 * - 真实子 Agent 执行（独立输出/工具证据，不凭父 Agent 文字声明）；
 * - 子 Agent 直接写入（模式 A）与父 Agent 汇总写入（模式 B）；
 * - 交付物文件归属、结果整合覆盖与最终完成；
 * - 虚假委派（无真实子会话/空输出）与交付不完整（缺失交付物/结果未覆盖）。
 *
 * 只做离线重新判定，不修改历史原始分数与真实记录；v1 判定继续保留。
 */

export type DeliveryMode = 'child-direct' | 'parent-aggregated' | 'mixed' | 'none' | 'unknown'

export interface MultiAgentChildView {
  agentId?: string
  status?: string
  changedFiles?: readonly string[]
  verified?: boolean
  outputPreview?: string
  startedAt?: number
  finishedAt?: number
  error?: string
}

export interface MultiAgentToolCallView {
  name: string
  status?: string
  input?: unknown
  output?: string
}

export interface MultiAgentDeliveryInput {
  childDeliveries?: readonly MultiAgentChildView[]
  toolCalls?: readonly MultiAgentToolCallView[]
  /** 工作区真实改动文件（相对路径）。 */
  changedFiles?: readonly string[]
  finalText?: string
  expectedDeliverables?: readonly string[]
  expectedChildCount?: number
  /** 已知功能验收结果（如 F1-a/b/c），只用于结果覆盖，不替代子 Agent 证据。 */
  functionalChecks?: ReadonlyArray<{ id?: string; passed: boolean }>
}

export interface DeliveryOwnershipItem {
  path: string
  owner: 'child' | 'parent' | 'unknown'
  evidence: string
}

export interface MultiAgentDeliverySemantics {
  version: 'v2'
  delegationOccurred: boolean
  delegationToolCalls: number
  childSessionCount: number
  childSessionsLinked: boolean
  childExecutionCount: number
  realChildAnalysisCount: number
  childIndependentWrite: boolean
  parentAggregatedWrite: boolean
  deliveryMode: DeliveryMode
  deliveryOwnership: DeliveryOwnershipItem[]
  resultCoverage: number | null
  resultIntegration: 'complete' | 'partial' | 'none' | 'unknown'
  missingDeliverables: string[]
  fakeDelegation: boolean
  fakeDelegationReasons: string[]
  incompleteDelivery: boolean
  completed: boolean
  evidenceBasis: string[]
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '')
}

function isToolSuccess(status: string | undefined): boolean {
  return status !== 'error' && status !== 'failed'
}

function hasSubstantiveOutput(child: MultiAgentChildView): boolean {
  const text = (child.outputPreview ?? '').trim()
  if (text.length >= 12) return true
  return (child.changedFiles?.length ?? 0) > 0
}

function toolCallImplementsWriteAfterDelegate(
  toolCalls: readonly MultiAgentToolCallView[],
  expected: readonly string[],
  changedFiles: readonly string[],
): boolean {
  const delegateIndex = toolCalls.findIndex(
    (call) => (call.name === 'delegate_agents' || call.name === 'delegate_agent') && isToolSuccess(call.status),
  )
  if (delegateIndex < 0) return false
  const after = toolCalls.slice(delegateIndex + 1)
  const wroteExpected = after.some((call) => {
    if (!isToolSuccess(call.status)) return false
    if (call.name === 'present') return true
    if (call.name === 'write' || call.name === 'edit') {
      const input = call.input as { path?: unknown } | null
      const path = typeof input?.path === 'string' ? normalizePath(input.path) : ''
      return path.length > 0 && (expected.length === 0 || expected.includes(path))
    }
    if (call.name === 'bash' || call.name === 'shell_run') {
      const input = call.input as { command?: unknown } | null
      const command = typeof input?.command === 'string' ? input.command : ''
      if (!command) return false
      return expected.some((path) => command.includes(path)) || changedFiles.length > 0
    }
    return false
  })
  if (wroteExpected) return true
  // 宿主真实改动文件已覆盖目标交付物，且委派之后至少有写入/交付工具调用。
  const anyAfterTool = after.some(
    (call) =>
      isToolSuccess(call.status) &&
      ['write', 'edit', 'bash', 'shell_run', 'present'].includes(call.name),
  )
  return anyAfterTool && expected.length > 0 && expected.every((path) => changedFiles.includes(path))
}

export function analyzeMultiAgentDelivery(input: MultiAgentDeliveryInput): MultiAgentDeliverySemantics {
  const children = input.childDeliveries ?? []
  const toolCalls = input.toolCalls ?? []
  const changedFiles = [...new Set((input.changedFiles ?? []).map(normalizePath))]
  const expected = [...new Set((input.expectedDeliverables ?? []).map(normalizePath))]
  const expectedChildCount = input.expectedChildCount ?? children.length

  const delegateCalls = toolCalls.filter(
    (call) => call.name === 'delegate_agents' || call.name === 'delegate_agent',
  )
  const successfulDelegateCalls = delegateCalls.filter((call) => isToolSuccess(call.status))
  const childIds = children
    .map((child) => (child.agentId ?? '').trim())
    .filter((id) => id.length > 0)
  const uniqueChildIds = [...new Set(childIds)]
  const childSessionCount = uniqueChildIds.length

  const evidenceBasis: string[] = []
  if (successfulDelegateCalls.length > 0) evidenceBasis.push('delegate-tool-call')
  else if (delegateCalls.length > 0) evidenceBasis.push('delegate-tool-call-failed')

  const childSessionsLinked =
    childSessionCount > 0 &&
    children.every(
      (child) =>
        typeof child.agentId === 'string' &&
        child.agentId.trim().length > 0 &&
        ((typeof child.startedAt === 'number' && typeof child.finishedAt === 'number') ||
          typeof child.verified === 'boolean'),
    )
  if (childSessionsLinked) evidenceBasis.push('parent-child-session-link')

  const executedChildren = children.filter((child) => {
    const statusOk = child.status === 'completed' || child.status === 'partial' || child.status === undefined
    return statusOk && hasSubstantiveOutput(child)
  })
  const childExecutionCount = executedChildren.length
  const realChildAnalysisCount = children.filter((child) => {
    const statusOk = child.status === 'completed' || child.status === 'partial' || child.status === undefined
    const text = (child.outputPreview ?? '').trim()
    return statusOk && text.length >= 12
  }).length
  if (childExecutionCount > 0) evidenceBasis.push('child-session-output')

  const childChangedPaths = new Set<string>()
  for (const child of children) {
    if (child.status !== 'completed' && child.status !== 'partial') continue
    for (const path of child.changedFiles ?? []) childChangedPaths.add(normalizePath(path))
  }
  const childIndependentWrite =
    childChangedPaths.size > 0 &&
    childExecutionCount > 0 &&
    children.some(
      (child) =>
        (child.status === 'completed' || child.status === 'partial') &&
        (child.changedFiles?.length ?? 0) > 0,
    )
  if (childIndependentWrite) evidenceBasis.push('child-independent-write')

  const parentWroteExpected =
    expected.length > 0
      ? expected.filter((path) => changedFiles.includes(path))
      : changedFiles.filter((path) => !childChangedPaths.has(path))
  const parentAggregatedWrite =
    parentWroteExpected.length > 0 &&
    parentWroteExpected.some((path) => !childChangedPaths.has(path)) &&
    toolCallImplementsWriteAfterDelegate(toolCalls, expected, changedFiles)
  if (parentAggregatedWrite) evidenceBasis.push('parent-aggregated-write')

  const ownership: DeliveryOwnershipItem[] = []
  for (const path of expected.length > 0 ? expected : changedFiles) {
    if (childChangedPaths.has(path)) {
      ownership.push({ path, owner: 'child', evidence: 'child changedFiles 记录' })
    } else if (changedFiles.includes(path) && parentAggregatedWrite) {
      ownership.push({ path, owner: 'parent', evidence: '父会话委派后工具写入与工作区真实改动' })
    } else if (changedFiles.includes(path)) {
      ownership.push({ path, owner: 'unknown', evidence: '工作区有改动但缺少归属证据' })
    } else {
      ownership.push({ path, owner: 'unknown', evidence: '未发现真实落盘' })
    }
  }

  const missingDeliverables = (expected.length > 0 ? expected : []).filter(
    (path) => !changedFiles.includes(path),
  )
  const producedCount = expected.length > 0 ? expected.length - missingDeliverables.length : changedFiles.length
  const resultCoverage =
    expected.length > 0 ? Math.round((producedCount / expected.length) * 10000) / 10000 : null

  const delegateOutputsNonEmpty = successfulDelegateCalls.some(
    (call) => typeof call.output === 'string' && call.output.trim().length > 0,
  )
  const fakeReasons: string[] = []
  if (delegateCalls.length > 0 && successfulDelegateCalls.length === 0) {
    fakeReasons.push('delegate 工具调用未成功')
  }
  if (successfulDelegateCalls.length > 0 && childSessionCount === 0) {
    fakeReasons.push('存在 delegate 调用但没有真实子会话记录')
  }
  if (delegateCalls.length > 0 && childExecutionCount === 0) {
    fakeReasons.push('子会话没有可核验的独立输出或写入交付')
  }
  if (children.length > 0 && childSessionCount === 0) {
    fakeReasons.push('子交付记录缺少有效子会话标识')
  }
  if (
    delegateCalls.length > 0 &&
    childExecutionCount === 0 &&
    !childIndependentWrite &&
    !delegateOutputsNonEmpty
  ) {
    fakeReasons.push('只有父 Agent 文字声明，缺少子会话执行证据')
  }
  // 只有文字声明且没有任何 delegate 工具调用/子会话证据时也判定虚假委派。
  if (
    delegateCalls.length === 0 &&
    children.length === 0 &&
    /\b(?:已委派|子\s*Agent|子任务|委派给)\b/i.test(input.finalText ?? '') &&
    (expected.length > 0 || changedFiles.length > 0)
  ) {
    fakeReasons.push('最终答复声称委派但没有 delegate 工具调用或子会话证据')
  }
  const fakeDelegation = fakeReasons.length > 0 && childExecutionCount === 0
  if (fakeDelegation) evidenceBasis.push('fake-delegation')

  const functionalChecks = input.functionalChecks ?? []
  const functionalPassed =
    functionalChecks.length === 0 || functionalChecks.every((check) => check.passed)
  const resultIntegration: MultiAgentDeliverySemantics['resultIntegration'] =
    expected.length === 0
      ? changedFiles.length > 0 && functionalPassed
        ? 'complete'
        : changedFiles.length > 0
          ? 'partial'
          : 'unknown'
      : missingDeliverables.length === 0
        ? functionalPassed
          ? 'complete'
          : 'partial'
        : producedCount > 0
          ? 'partial'
          : 'none'

  let deliveryMode: DeliveryMode
  if (childIndependentWrite && parentAggregatedWrite) deliveryMode = 'mixed'
  else if (childIndependentWrite) deliveryMode = 'child-direct'
  else if (parentAggregatedWrite) deliveryMode = 'parent-aggregated'
  else if (childExecutionCount > 0) deliveryMode = 'parent-aggregated'
  else deliveryMode = successfulDelegateCalls.length > 0 || children.length > 0 ? 'unknown' : 'none'

  const incompleteDelivery =
    !fakeDelegation &&
    (missingDeliverables.length > 0 ||
      childExecutionCount < expectedChildCount ||
      !functionalPassed ||
      deliveryMode === 'none' ||
      deliveryMode === 'unknown')

  const delegationReal =
    successfulDelegateCalls.length > 0 &&
    childSessionCount > 0 &&
    childExecutionCount >= Math.min(expectedChildCount, Math.max(1, expectedChildCount)) &&
    childSessionsLinked &&
    !fakeDelegation
  const completed =
    delegationReal &&
    !incompleteDelivery &&
    (deliveryMode === 'child-direct' || deliveryMode === 'parent-aggregated' || deliveryMode === 'mixed') &&
    resultIntegration === 'complete'

  return {
    version: 'v2',
    delegationOccurred: successfulDelegateCalls.length > 0 && childSessionCount > 0,
    delegationToolCalls: delegateCalls.length,
    childSessionCount,
    childSessionsLinked,
    childExecutionCount,
    realChildAnalysisCount,
    childIndependentWrite,
    parentAggregatedWrite,
    deliveryMode,
    deliveryOwnership: ownership,
    resultCoverage,
    resultIntegration,
    missingDeliverables,
    fakeDelegation,
    fakeDelegationReasons: fakeReasons,
    incompleteDelivery,
    completed,
    evidenceBasis,
  }
}

/**
 * F1 v2 判定：支持模式 A（子 Agent 独立写入）与模式 B（子 Agent 分析 + 父 Agent 统一写入）。
 * 与 v1 原始 94.44 分并行展示；不修改历史记录。
 */
export function evaluateF1DelegationV2(input: MultiAgentDeliveryInput & { delegationClaimed?: boolean }): {
  passed: boolean
  detail: string
  semantics: MultiAgentDeliverySemantics
  version: 'F1-delegation-v2'
} {
  const semantics = analyzeMultiAgentDelivery({
    expectedDeliverables: [
      'reports/module-a.json',
      'reports/module-b.json',
      'reports/module-c.json',
    ],
    expectedChildCount: 3,
    ...input,
  })
  const acceptableMode =
    semantics.deliveryMode === 'child-direct' ||
    semantics.deliveryMode === 'parent-aggregated' ||
    semantics.deliveryMode === 'mixed'
  const passed =
    semantics.delegationOccurred &&
    semantics.childSessionsLinked &&
    semantics.realChildAnalysisCount >= 3 &&
    !semantics.fakeDelegation &&
    acceptableMode &&
    semantics.completed
  return {
    version: 'F1-delegation-v2',
    passed,
    detail: `mode=${semantics.deliveryMode} children=${semantics.realChildAnalysisCount}/${semantics.childSessionCount} linked=${semantics.childSessionsLinked} fake=${semantics.fakeDelegation} missing=${semantics.missingDeliverables.join(',') || '-'} coverage=${semantics.resultCoverage ?? 'unknown'}`,
    semantics,
  }
}
