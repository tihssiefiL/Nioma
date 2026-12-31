/**
 * Round 24.3.7：浏览器工具调用成本分析（基于 24.3.6 真实轨迹记录）。
 *
 * 只读取脱敏记录里的结构化字段（每轮请求的工具名、成功与否、token 用量），
 * 不推断模型内部思考过程；所有「优化后」数字都是基于工具能力的确定性重放估算，
 * 不是真实模型重跑结果，也不代表真实模型成功率。
 */

export interface TraceToolOutcome {
  name: string
  ok: boolean
  errorCode?: string | null
}

export interface TraceRequestRecord {
  taskKey?: string
  requestIndex: number
  finishReason: string
  toolCallCount: number
  requestedToolNames: string[]
  inputTokens: number
  outputTokens: number
  toolOutcomes: TraceToolOutcome[]
}

export interface TraceTaskRecord {
  taskKey: string
  mode: string
  status: string
  outcome?: string
  requests: number
  inputTokens: number
  outputTokens: number
  durationMs?: number
  failedCheckKinds?: string[]
  firstPageToolTurn?: number | null
  nonPageToolCallsBeforePageOpen?: number
  passedChecks?: number
  totalChecks?: number
}

export interface TraceBundleRecord {
  label: string
  tasks: TraceTaskRecord[]
  requests: TraceRequestRecord[]
}

export type TurnPhase =
  | 'explore'
  | 'open'
  | 'observe'
  | 'act'
  | 'wait'
  | 'extract'
  | 'screenshot'
  | 'reply'
  | 'other'

const PAGE_TOOLS = new Set([
  'page_open',
  'page_observe',
  'page_find',
  'page_act',
  'page_wait',
  'page_extract',
  'page_screenshot',
  'page_evaluate',
  'page_tabs',
  'page_close',
])

export function classifyTurnPhase(request: TraceRequestRecord): { phase: TurnPhase; pageTools: string[] } {
  const names = request.requestedToolNames
  const pageTools = names.filter((name) => PAGE_TOOLS.has(name))
  if (names.length === 0) {
    return { phase: request.finishReason === 'stop' ? 'reply' : 'other', pageTools }
  }
  if (pageTools.length === 0) return { phase: 'explore', pageTools }
  if (pageTools.every((name) => name === 'page_open')) return { phase: 'open', pageTools }
  if (pageTools.every((name) => name === 'page_observe' || name === 'page_find')) {
    return { phase: 'observe', pageTools }
  }
  if (pageTools.every((name) => name === 'page_act')) return { phase: 'act', pageTools }
  if (pageTools.every((name) => name === 'page_wait')) return { phase: 'wait', pageTools }
  if (pageTools.every((name) => name === 'page_extract')) {
    // 提取 + 截图同轮时归为一次提取决策（组合决策）。
    return { phase: names.includes('page_screenshot') ? 'extract' : 'extract', pageTools }
  }
  if (pageTools.every((name) => name === 'page_screenshot')) return { phase: 'screenshot', pageTools }
  if (pageTools.includes('page_extract') && pageTools.includes('page_screenshot')) {
    return { phase: 'extract', pageTools }
  }
  if (pageTools.includes('page_observe') || pageTools.includes('page_find')) {
    return { phase: 'observe', pageTools }
  }
  return { phase: 'other', pageTools }
}

export interface TurnAnalysis {
  requestIndex: number
  phase: TurnPhase
  pageTools: string[]
  allTools: string[]
  failedCalls: number
  inputTokens: number
  outputTokens: number
  /** 结果是否可安全合并进前一个「带摘要返回」的工具调用。 */
  absorbableByPreviousSummary: boolean
  /** 截图是否可合并进前一个解析式提取（extract screenshot:true）。 */
  absorbableScreenshotParam: boolean
  /** 提取是否可被前一个 wait 的摘要替代（已有有界文本 + 元素）。 */
  coveredByWaitSummary: boolean
}

export interface TaskTraceAnalysis {
  taskKey: string
  mode: string
  status: string
  outcome?: string
  passedChecks: number | null
  totalChecks: number | null
  failedCheckKinds: string[]
  requests: number
  inputTokens: number
  outputTokens: number
  phaseCounts: Record<TurnPhase, number>
  turns: TurnAnalysis[]
  duplicateObserves: number
  postActionObservePairs: number
  failedToolCalls: number
  missingScreenshot: boolean
  missingExtract: boolean
  screenshotTakenAfterAction: boolean
  estimated: {
    /** 仅利用「工具返回摘要 + extract 截图参数」后的模型决策数（不含路由策略）。 */
    decisionsWithNewTools: number
    /** 再叠加浏览器路由策略（跳过打开前的文件探索轮）后的决策数。 */
    decisionsWithRouting: number
    savedDecisions: number
    /** 新增摘要文本的粗估输入 token（每份摘要约 350 token，每张内联图约 1100 token）。 */
    addedSummaryTokens: number
    /** 重放估算的累计输入 token（保留轮次的真实输入 + 新增摘要 token 注入到后续请求）。 */
    estimatedInputTokens: number
  }
}

const SUMMARY_TOKENS = 350
const INLINE_IMAGE_TOKENS = 1100

function emptyPhaseCounts(): Record<TurnPhase, number> {
  return {
    explore: 0,
    open: 0,
    observe: 0,
    act: 0,
    wait: 0,
    extract: 0,
    screenshot: 0,
    reply: 0,
    other: 0,
  }
}

export function analyzeTaskTrace(bundle: TraceBundleRecord, task: TraceTaskRecord): TaskTraceAnalysis {
  const requests = bundle.requests
    .filter((item) => requestBelongsToTask(item, task, bundle))
    .sort((a, b) => a.requestIndex - b.requestIndex)
  const failures = task.failedCheckKinds ?? []
  const phaseCounts = emptyPhaseCounts()
  const rawTurns = requests.map((request) => {
    const classified = classifyTurnPhase(request)
    phaseCounts[classified.phase] += 1
    return {
      request,
      phase: classified.phase,
      pageTools: classified.pageTools,
      failedCalls: request.toolOutcomes.filter((item) => !item.ok).length,
    }
  })

  let duplicateObserves = 0
  let postActionObservePairs = 0
  let screenshotAfterAction = false
  let actionSeen = false
  const turns: TurnAnalysis[] = []

  for (let index = 0; index < rawTurns.length; index += 1) {
    const current = rawTurns[index]!
    const previous = index > 0 ? rawTurns[index - 1]! : null
    const previousSummaryCapable =
      previous !== null && (previous.phase === 'open' || previous.phase === 'act' || previous.phase === 'wait')
    const previousExtract = previous !== null && previous.phase === 'extract'
    const absorbableByPreviousSummary =
      previousSummaryCapable && current.phase === 'observe' && current.request.toolCallCount <= 2
    const absorbableScreenshotParam =
      previousExtract &&
      current.phase === 'screenshot' &&
      current.request.requestedToolNames.every((name) => name === 'page_screenshot')
    const coveredByWaitSummary =
      previous !== null &&
      previous.phase === 'wait' &&
      current.phase === 'extract' &&
      current.request.requestedToolNames.every((name) => name === 'page_extract')
    if (previous !== null && previous.phase === 'observe' && current.phase === 'observe') {
      duplicateObserves += 1
    }
    if (previous !== null && previous.phase === 'act' && current.phase === 'observe') {
      postActionObservePairs += 1
    }
    if (current.phase === 'act') actionSeen = true
    if (current.phase === 'screenshot' || (current.phase === 'extract' && current.pageTools.includes('page_screenshot'))) {
      if (actionSeen) screenshotAfterAction = true
    }
    turns.push({
      requestIndex: current.request.requestIndex,
      phase: current.phase,
      pageTools: current.pageTools,
      allTools: current.request.requestedToolNames,
      failedCalls: current.failedCalls,
      inputTokens: current.request.inputTokens,
      outputTokens: current.request.outputTokens,
      absorbableByPreviousSummary,
      absorbableScreenshotParam,
      coveredByWaitSummary,
    })
  }

  // 重放估算：保留轮次 = 去掉被摘要吸收的 observe、被截图参数吸收的 screenshot。
  // wait 摘要足以覆盖后续纯文本提取时也算可省（保守：只在 extract 没有额外 selector/mode 信息时；
  // 脱敏记录没有参数，因此按「省掉截图参数合并，但保留提取」处理，不重复计）。
  const kept = turns.filter((turn) => !turn.absorbableByPreviousSummary && !turn.absorbableScreenshotParam)
  // 路由策略估算：跳开第一个页面工具调用之前的所有 explore 轮（有明确入口时）。
  const firstPageIndex = turns.findIndex(
    (turn) => turn.phase !== 'explore' && turn.phase !== 'reply' && turn.phase !== 'other',
  )
  const withoutExploreRouting =
    firstPageIndex > 0 ? turns.filter((turn, index) => !(index < firstPageIndex && turn.phase === 'explore')) : turns
  const keptWithRouting = withoutExploreRouting.filter(
    (turn) => !turn.absorbableByPreviousSummary && !turn.absorbableScreenshotParam,
  )

  const summaryResults = turns.filter(
    (turn) => turn.phase === 'open' || turn.phase === 'act' || turn.phase === 'wait',
  ).length
  const inlineImages = turns.filter(
    (turn) => turn.phase === 'screenshot' || turn.pageTools.includes('page_screenshot'),
  ).length
  const addedSummaryTokens = summaryResults * SUMMARY_TOKENS + inlineImages * INLINE_IMAGE_TOKENS
  // 保留轮次的输入 token 累加；摘要增加量在每次摘要之后的请求里继续被携带，
  // 这里用保守近似：每次摘要只计一次注入（真实会随对话增长被重复计费，故为下界）。
  const estimatedInputTokens = kept.reduce((sum, turn) => sum + turn.inputTokens, 0) + addedSummaryTokens

  return {
    taskKey: task.taskKey,
    mode: task.mode,
    status: task.status,
    ...(task.outcome ? { outcome: task.outcome } : {}),
    passedChecks: task.passedChecks ?? null,
    totalChecks: task.totalChecks ?? null,
    failedCheckKinds: failures,
    requests: task.requests,
    inputTokens: task.inputTokens,
    outputTokens: task.outputTokens,
    phaseCounts,
    turns,
    duplicateObserves,
    postActionObservePairs,
    failedToolCalls: turns.reduce((sum, turn) => sum + turn.failedCalls, 0),
    missingScreenshot: failures.includes('screenshot_after_result'),
    missingExtract: failures.includes('export_result_visible') || failures.includes('export_result_consistent_with_dataset'),
    screenshotTakenAfterAction: screenshotAfterAction,
    estimated: {
      decisionsWithNewTools: kept.length,
      decisionsWithRouting: keptWithRouting.length,
      savedDecisions: turns.length - kept.length,
      addedSummaryTokens,
      estimatedInputTokens,
    },
  } as TaskTraceAnalysis
}

function requestBelongsToTask(
  request: TraceRequestRecord,
  task: TraceTaskRecord,
  bundle: TraceBundleRecord,
): boolean {
  const key = request.taskKey
  if (typeof key === 'string') return key === task.taskKey
  // 记录里缺 taskKey 时：同 bundle 只有一个任务则全部归属它。
  return bundle.tasks.length === 1
}

export interface TraceAggregate {
  tasks: number
  requests: number
  inputTokens: number
  outputTokens: number
  phaseCounts: Record<TurnPhase, number>
  duplicateObserves: number
  postActionObservePairs: number
  failedToolCalls: number
  tasksMissingScreenshot: number
  tasksMissingExtract: number
  estimated: {
    decisionsWithNewTools: number
    decisionsWithRouting: number
    savedDecisions: number
    addedSummaryTokens: number
    estimatedInputTokens: number
  }
}

export function aggregateTaskAnalyses(analyses: TaskTraceAnalysis[]): TraceAggregate {
  const phaseCounts = emptyPhaseCounts()
  const aggregate: TraceAggregate = {
    tasks: analyses.length,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    phaseCounts,
    duplicateObserves: 0,
    postActionObservePairs: 0,
    failedToolCalls: 0,
    tasksMissingScreenshot: 0,
    tasksMissingExtract: 0,
    estimated: {
      decisionsWithNewTools: 0,
      decisionsWithRouting: 0,
      savedDecisions: 0,
      addedSummaryTokens: 0,
      estimatedInputTokens: 0,
    },
  }
  for (const item of analyses) {
    aggregate.requests += item.requests
    aggregate.inputTokens += item.inputTokens
    aggregate.outputTokens += item.outputTokens
    aggregate.duplicateObserves += item.duplicateObserves
    aggregate.postActionObservePairs += item.postActionObservePairs
    aggregate.failedToolCalls += item.failedToolCalls
    if (item.missingScreenshot) aggregate.tasksMissingScreenshot += 1
    if (item.missingExtract) aggregate.tasksMissingExtract += 1
    for (const key of Object.keys(phaseCounts) as TurnPhase[]) {
      phaseCounts[key] += item.phaseCounts[key]
    }
    aggregate.estimated.decisionsWithNewTools += item.estimated.decisionsWithNewTools
    aggregate.estimated.decisionsWithRouting += item.estimated.decisionsWithRouting
    aggregate.estimated.savedDecisions += item.estimated.savedDecisions
    aggregate.estimated.addedSummaryTokens += item.estimated.addedSummaryTokens
    aggregate.estimated.estimatedInputTokens += item.estimated.estimatedInputTokens
  }
  return aggregate
}

/** 把 24.3.6 风格的整份报告（带 tasks/requests）归一化为 TraceBundleRecord。 */
export function traceBundleFromReport(label: string, report: unknown): TraceBundleRecord {
  const record = (report ?? {}) as {
    tasks?: Array<Record<string, unknown>>
    requests?: Array<Record<string, unknown>>
  }
  const tasks: TraceTaskRecord[] = (record.tasks ?? []).map((item) => ({
    taskKey: String(item.taskKey ?? ''),
    mode: String(item.mode ?? ''),
    status: String(item.status ?? ''),
    ...(typeof item.outcome === 'string' ? { outcome: item.outcome } : {}),
    requests: Number(item.requests ?? 0),
    inputTokens: Number(item.inputTokens ?? 0),
    outputTokens: Number(item.outputTokens ?? 0),
    ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
    ...(Array.isArray(item.failureCheckKinds)
      ? { failedCheckKinds: item.failureCheckKinds.filter((value): value is string => typeof value === 'string') }
      : {}),
    ...(typeof item.firstPageToolTurn === 'number' || item.firstPageToolTurn === null
      ? { firstPageToolTurn: item.firstPageToolTurn as number | null }
      : {}),
    ...(typeof item.nonPageToolCallsBeforePageOpen === 'number'
      ? { nonPageToolCallsBeforePageOpen: item.nonPageToolCallsBeforePageOpen }
      : {}),
    ...(typeof item.passedChecks === 'number' ? { passedChecks: item.passedChecks } : {}),
    ...(typeof item.totalChecks === 'number' ? { totalChecks: item.totalChecks } : {}),
  }))
  const requests: TraceRequestRecord[] = (record.requests ?? []).map((item) => {
    const outcomes = Array.isArray(item.toolOutcomes)
      ? (item.toolOutcomes as Array<Record<string, unknown>>)
      : []
    return {
      ...(typeof item.taskKey === 'string' ? { taskKey: item.taskKey } : {}),
      requestIndex: Number(item.requestIndex ?? 0),
      finishReason: String(item.finishReason ?? ''),
      toolCallCount: Number(item.toolCallCount ?? 0),
      requestedToolNames: Array.isArray(item.requestedToolNames)
        ? item.requestedToolNames.filter((value): value is string => typeof value === 'string')
        : [],
      inputTokens: Number(item.inputTokens ?? 0),
      outputTokens: Number(item.outputTokens ?? 0),
      toolOutcomes: outcomes.map((outcome) => ({
        name: String(outcome.name ?? ''),
        ok: outcome.ok === true,
        ...(typeof outcome.errorCode === 'string' || outcome.errorCode === null
          ? { errorCode: outcome.errorCode as string | null }
          : {}),
      })),
    }
  })
  return { label, tasks, requests }
}
