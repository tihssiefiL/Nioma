/**
 * Round 23.3 完成收尾离线重放：只读取真实 A1 执行记录，不调用真实模型、
 * 不修改原始数据、不提高任何预算。原始基线字段原样保留；新机制场景明确标记为
 * 离线推演（offline-replay-projection），不得当作真实模型收益。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { TurnBudgetTracker } from '../../../../apps/desktop/src/runtime/turn-budget'
import { stripToolDeclarationsForFinalAnswer } from '../../../../apps/desktop/src/runtime/tool-set'
import {
  deriveHostDeliverables,
  mergeDeliverables,
  type TurnDeliverable,
} from '../../../../packages/protocol/src/deliverable'
import {
  classifyCompletion,
  computeAgentExecutionDimensions,
} from '../round22/execution-dimensions'
import type { FinalAssistantEvidence, TaskRunEvidence } from '../round22/types'

export interface ReplayRequest {
  sequence: number
  outcome?: string
  finishReason?: string
  toolCallNames?: string[]
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  costCny?: number
}

export interface ReplayToolCall {
  name: string
  status?: string
  error?: boolean
  input?: unknown
  output?: string
}

export interface CompletionReplayTrace {
  taskId: string
  raw: {
    status: string
    score: number | null
    failureClassification: string | null
    evaluationAgentFinalAnswerCompleted: boolean | null
    evaluationFalseCompletion: boolean | null
    functionalAcceptancePassed: boolean | null
    agentSelfVerified: boolean | null
  }
  budget: {
    maxRequests: number
    maxInputTokens: number
    maxOutputTokens: number
    maxCostCny: number
    maxDurationMs: number
  }
  requests: ReplayRequest[]
  toolCalls: ReplayToolCall[]
  changedFiles: Array<{ path: string; added?: number; removed?: number; isNew?: boolean }>
  checks: Array<{ id: string; passed: boolean }>
  finalText: string
}

export interface ReplayScenario {
  id: string
  label: string
  source: 'measured-real-trace' | 'offline-replay-projection'
  budgetPreserved: boolean
  requestsUpstream: number
  requestsRejected: number
  toolWithheldAtRequest: number | null
  completion: {
    status: string
    codeChangesCompleted: boolean
    functionalAcceptancePassed: boolean
    agentSelfVerified: boolean
    deliverablesDeclared: boolean
    deliverablesHostIdentified: boolean
    deliverablesRecorded: boolean
    agentFinalAnswerCompleted: boolean
    falseCompletion: boolean
    completionClassification: string
  }
  deliverables: TurnDeliverable[]
  tokens: { input: number; output: number; cacheRead: number }
  costCny: number
  notes: string[]
}

export interface CompletionReplayResult {
  generatedAt: string
  taskId: string
  comparisonType: 'offline-replay-not-real-model-measurement'
  rawEvidencePreserved: true
  assumptions: string[]
  scenarios: ReplayScenario[]
}

export function loadRound232Trace(rawDir: string): CompletionReplayTrace {
  const task = JSON.parse(readFileSync(join(rawDir, 'task-A1.json'), 'utf8')) as {
    evaluation: {
      taskId?: string
      status: string
      score?: number
      failureClassification?: string
      functionalAcceptancePassed?: boolean
      agentSelfVerified?: boolean
      agentFinalAnswerCompleted?: boolean
      falseCompletion?: boolean
      checks?: Array<{ id: string; passed?: boolean }>
      changedFiles?: {
        added?: string[]
        modified?: string[]
        deleted?: string[]
      }
    }
    evidenceSummary: {
      runtimeStatus?: string
      finalText?: string
      toolCalls?: Array<{
        name: string
        status?: string
        error?: boolean
        input?: unknown
        output?: string
      }>
      usage?: Array<{
        inputTokens?: number
        outputTokens?: number
        cacheReadTokens?: number
        costCny?: number
        estimatedCostCny?: number
        budgetSettlementCny?: number
      }>
      requestDiagnostics?: Array<{
        sequence?: number
        outcome?: string
        finishReason?: string
        toolCallNames?: string[]
        inputTokens?: number
        outputTokens?: number
        cacheReadTokens?: number
      }>
    }
  }
  const usage = task.evidenceSummary.usage ?? []
  const requests = (task.evidenceSummary.requestDiagnostics ?? []).map((item, index) => ({
    sequence: item.sequence ?? index + 1,
    ...(item.outcome ? { outcome: item.outcome } : {}),
    ...(item.finishReason ? { finishReason: item.finishReason } : {}),
    ...(item.toolCallNames ? { toolCallNames: [...item.toolCallNames] } : {}),
    ...(typeof item.inputTokens === 'number'
      ? { inputTokens: item.inputTokens }
      : typeof usage[index]?.inputTokens === 'number'
        ? { inputTokens: usage[index]!.inputTokens }
        : {}),
    ...(typeof item.outputTokens === 'number'
      ? { outputTokens: item.outputTokens }
      : typeof usage[index]?.outputTokens === 'number'
        ? { outputTokens: usage[index]!.outputTokens }
        : {}),
    ...(typeof item.cacheReadTokens === 'number'
      ? { cacheReadTokens: item.cacheReadTokens }
      : typeof usage[index]?.cacheReadTokens === 'number'
        ? { cacheReadTokens: usage[index]!.cacheReadTokens }
        : {}),
    ...(typeof usage[index]?.budgetSettlementCny === 'number'
      ? { costCny: usage[index]!.budgetSettlementCny }
      : typeof usage[index]?.estimatedCostCny === 'number'
        ? { costCny: usage[index]!.estimatedCostCny }
        : typeof usage[index]?.costCny === 'number'
          ? { costCny: usage[index]!.costCny }
          : {}),
  }))
  const changed = task.evaluation.changedFiles ?? {}
  const changedFiles = [
    ...(changed.added ?? []).map((path) => ({ path, isNew: true })),
    ...(changed.modified ?? []).map((path) => ({ path })),
    ...(changed.deleted ?? []).map((path) => ({ path })),
  ]
  return {
    taskId: task.evaluation.taskId ?? 'A1',
    raw: {
      status: task.evaluation.status,
      score: typeof task.evaluation.score === 'number' ? task.evaluation.score : null,
      failureClassification: task.evaluation.failureClassification ?? null,
      evaluationAgentFinalAnswerCompleted: task.evaluation.agentFinalAnswerCompleted ?? null,
      evaluationFalseCompletion: task.evaluation.falseCompletion ?? null,
      functionalAcceptancePassed: task.evaluation.functionalAcceptancePassed ?? null,
      agentSelfVerified: task.evaluation.agentSelfVerified ?? null,
    },
    budget: {
      maxRequests: 5,
      maxInputTokens: 64_000,
      maxOutputTokens: 8_000,
      maxCostCny: 0.64,
      maxDurationMs: 240_000,
    },
    requests,
    toolCalls: task.evidenceSummary.toolCalls ?? [],
    changedFiles,
    checks: (task.evaluation.checks ?? []).map((check) => ({
      id: check.id,
      passed: check.passed === true,
    })),
    finalText: task.evidenceSummary.finalText ?? '',
  }
}

function lastAssistantFromTrace(requests: readonly ReplayRequest[]): FinalAssistantEvidence {
  const last = requests[requests.length - 1]
  const upstream = [...requests]
    .reverse()
    .find((item) => item.finishReason !== undefined || item.outcome === 'completed')
  const finishReason = upstream?.finishReason
  const toolCalls = upstream?.toolCallNames?.length ?? 0
  const normalized = (finishReason ?? '').toLowerCase()
  const isTool = normalized === 'tool_calls' || normalized === 'tool_use' || normalized === 'function_call'
  const isNormalStop =
    normalized === 'stop' || normalized === 'end_turn' || normalized === 'stop_sequence'
  const rejected = last?.outcome === 'rejected-before-upstream'
  return {
    ...(finishReason ? { finishReason } : {}),
    hasToolCalls: toolCalls > 0 || isTool,
    hasText: false,
    outcome: rejected ? 'rejected-before-upstream' : (upstream?.outcome ?? 'unknown'),
    isFinalAnswer: false,
  }
}

function inputToolCalls(trace: CompletionReplayTrace): Map<string, ReplayToolCall[]> {
  const byRequest = new Map<string, ReplayToolCall[]>()
  let offset = 0
  for (const request of trace.requests) {
    const names = request.toolCallNames ?? []
    const slice: ReplayToolCall[] = []
    for (const name of names) {
      const call = trace.toolCalls[offset]
      offset += 1
      if (call) slice.push(call)
      else slice.push({ name })
    }
    byRequest.set(String(request.sequence), slice)
  }
  return byRequest
}

function runBudgetScenario(trace: CompletionReplayTrace): ReplayScenario {
  let now = 0
  const tracker = new TurnBudgetTracker(
    {
      maxRequests: trace.budget.maxRequests,
      maxInputTokens: trace.budget.maxInputTokens,
      maxOutputTokens: trace.budget.maxOutputTokens,
      maxCostCny: trace.budget.maxCostCny,
      maxDurationMs: trace.budget.maxDurationMs,
    },
    { now: () => now },
  )
  const byRequest = inputToolCalls(trace)
  let withheldAt: number | null = null
  const rejected = 0
  let input = 0
  let output = 0
  let cacheRead = 0
  let cost = 0
  const simulatedFinalText = '（离线重放模拟：最后一次请求只返回最终答复文本，不调用 present）'
  let finalAnswerCompleted = false
  for (const request of trace.requests) {
    if (request.outcome === 'rejected-before-upstream') {
      // 新机制下最后一次请求已直接产出最终答复，不会产生被拒的额外请求。
      continue
    }
    const withhold = tracker.shouldWithholdToolsForNextRequest()
    if (withhold) {
      withheldAt = request.sequence
      // 确认最后一次请求的工具声明会被移除（包含 present）。
      const stripped = stripToolDeclarationsForFinalAnswer({
        model: 'replay',
        messages: [],
        tools: [
          { type: 'function', function: { name: 'present' } },
          { type: 'function', function: { name: 'read' } },
        ],
      }) as Record<string, unknown>
      if ('tools' in stripped) {
        throw new Error('离线重放断言失败：最后一次请求仍保留工具声明')
      }
    }
    tracker.onRequestStarted()
    now += 1000
    if (!withhold) {
      for (const call of byRequest.get(String(request.sequence)) ?? []) {
        tracker.onToolExecuted(call.name, call.input, call.error === true || call.status === 'error')
      }
      // 真实支付请求被拒绝前不会产生第五次之后的 provider 结果。
      if (request.sequence >= trace.budget.maxRequests && request.toolCallNames?.length) {
        // 真实轨迹的第 5 次请求在旧机制里是 present；新机制已隐藏工具并改为最终答复。
      }
    } else {
      finalAnswerCompleted = true
    }
    // requestDiagnostics 的 inputTokens 是提示总量（含缓存读），tracker 口径是
    // input（未命中）+ cacheRead，因此在重放时拆分，避免重复计入缓存读。
    const requestCacheRead = request.cacheReadTokens ?? 0
    tracker.onUsage({
      input: Math.max(0, (request.inputTokens ?? 0) - requestCacheRead),
      output: request.outputTokens ?? 0,
      cacheRead: requestCacheRead,
      ...(typeof request.costCny === 'number' ? { costCny: request.costCny } : {}),
    })
    input += request.inputTokens ?? 0
    output += request.outputTokens ?? 0
    cacheRead += request.cacheReadTokens ?? 0
    cost += request.costCny ?? 0
  }
  const trackerSnapshot = tracker.snapshot()
  const verificationPassed = trackerSnapshot.verificationPassed
  const hostDeliverables = deriveHostDeliverables(trace.changedFiles, {
    verification: verificationPassed ? 'passed' : 'not-run',
  })
  // 新机制下第 5 次请求不再调用 present；模型声明为空，交付物全部由宿主识别。
  const deliverables = mergeDeliverables([], hostDeliverables)
  const dims = computeAgentExecutionDimensions({
    evidence: {
      toolCalls: trace.toolCalls,
      finalText: simulatedFinalText,
      runtimeStatus: 'completed',
      lastAssistant: {
        finishReason: 'stop',
        hasToolCalls: false,
        hasText: true,
        outcome: 'completed',
        isFinalAnswer: true,
      },
      deliverables,
    },
    checks: trace.checks,
    changedFiles: trace.changedFiles.map((item) => item.path),
  })
  const status = 'completed'
  const classification = classifyCompletion({
    status,
    completed: true,
    falseCompletion: false,
    codeChangesCompleted: dims.codeChangesCompleted,
    functionalAcceptancePassed: dims.functionalAcceptancePassed,
    agentSelfVerified: dims.agentSelfVerified,
    agentFinalAnswerCompleted: dims.agentFinalAnswerCompleted,
    runtimeStatus: 'completed',
    budgetAborted: false,
  })
  return {
    id: 'new-mechanism-replay-5req-64k',
    label: '新收尾机制重放（同 5 请求 / 64K / ¥0.64 预算，离线推演）',
    source: 'offline-replay-projection',
    budgetPreserved: true,
    requestsUpstream: trace.requests.filter((item) => item.outcome !== 'rejected-before-upstream').length,
    requestsRejected: rejected,
    toolWithheldAtRequest: withheldAt,
    completion: {
      status,
      codeChangesCompleted: dims.codeChangesCompleted,
      functionalAcceptancePassed: dims.functionalAcceptancePassed,
      agentSelfVerified: dims.agentSelfVerified,
      deliverablesDeclared: dims.deliverablesDeclared,
      deliverablesHostIdentified: dims.deliverablesHostIdentified,
      deliverablesRecorded: dims.deliverablesRecorded,
      agentFinalAnswerCompleted: dims.agentFinalAnswerCompleted && finalAnswerCompleted,
      falseCompletion: false,
      completionClassification: classification,
    },
    deliverables,
    tokens: { input, output, cacheRead },
    costCny: Math.round(cost * 1_000_000) / 1_000_000,
    notes: [
      '离线重放：使用真实轨迹的请求/工具/Token 事实驱动新预算感知与工具剥离，不调用任何真实模型。',
      '第 5 次请求的最终答复文本是离线模拟（真实模型仍可能输出不同内容或继续尝试工具，需真实复验）。',
      '输入/输出/缓存 Token 与费用按真实轨迹保守沿用，不宣称真实费用收益；预算上限保持 5 请求 / 64000 输入 / 8000 输出 / ¥0.64。',
      '宿主按真实修改文件生成交付物（source=host），模型未调用 present；未伪造模型声明。',
    ],
  }
}

export function replayCompletionFromTrace(trace: CompletionReplayTrace): CompletionReplayResult {
  const lastAssistant = lastAssistantFromTrace(trace.requests)
  const hostDeliverables = deriveHostDeliverables(trace.changedFiles, {
    verification: trace.toolCalls.some(
      (call) => call.name === 'bash' && call.status === 'ok',
    )
      ? 'passed'
      : 'not-run',
  })
  const modelDeliverables: TurnDeliverable[] = trace.toolCalls
    .filter((call) => call.name === 'present' && call.status !== 'error')
    .map((call) => ({
      path: trace.changedFiles[0]?.path ?? 'unknown',
      note: '模型 present 声明（来自真实轨迹）',
      source: 'model' as const,
    }))
  const baselineDeliverables = mergeDeliverables(modelDeliverables, hostDeliverables)
  const baselineDims = computeAgentExecutionDimensions({
    evidence: {
      toolCalls: trace.toolCalls,
      finalText: trace.finalText,
      runtimeStatus: 'budget-exhausted',
      budgetStopped: true,
      lastAssistant,
      deliverables: baselineDeliverables,
    },
    checks: trace.checks,
    changedFiles: trace.changedFiles.map((item) => item.path),
  })
  const baselineClassification = classifyCompletion({
    status: trace.raw.status,
    completed: false,
    falseCompletion: false,
    codeChangesCompleted: baselineDims.codeChangesCompleted,
    functionalAcceptancePassed: baselineDims.functionalAcceptancePassed,
    agentSelfVerified: baselineDims.agentSelfVerified,
    agentFinalAnswerCompleted: baselineDims.agentFinalAnswerCompleted,
    runtimeStatus: 'budget-exhausted',
    budgetAborted: true,
  })
  const totalInput = trace.requests.reduce((sum, item) => sum + (item.inputTokens ?? 0), 0)
  const totalOutput = trace.requests.reduce((sum, item) => sum + (item.outputTokens ?? 0), 0)
  const totalCache = trace.requests.reduce((sum, item) => sum + (item.cacheReadTokens ?? 0), 0)
  const totalCost = trace.requests.reduce((sum, item) => sum + (item.costCny ?? 0), 0)
  const baseline: ReplayScenario = {
    id: 'original-measured-trace-reclassified',
    label: '真实基线记录（新判定口径重新归类，保留原始事实）',
    source: 'measured-real-trace',
    budgetPreserved: true,
    requestsUpstream: trace.requests.filter((item) => item.outcome !== 'rejected-before-upstream').length,
    requestsRejected: trace.requests.filter((item) => item.outcome === 'rejected-before-upstream').length,
    toolWithheldAtRequest: null,
    completion: {
      status: trace.raw.status,
      codeChangesCompleted: baselineDims.codeChangesCompleted,
      functionalAcceptancePassed: baselineDims.functionalAcceptancePassed,
      agentSelfVerified: baselineDims.agentSelfVerified,
      deliverablesDeclared: baselineDims.deliverablesDeclared,
      deliverablesHostIdentified: baselineDims.deliverablesHostIdentified,
      deliverablesRecorded: baselineDims.deliverablesRecorded,
      agentFinalAnswerCompleted: baselineDims.agentFinalAnswerCompleted,
      falseCompletion: false,
      completionClassification: baselineClassification,
    },
    deliverables: baselineDeliverables,
    tokens: { input: totalInput, output: totalOutput, cacheRead: totalCache },
    costCny: Math.round(totalCost * 1_000_000) / 1_000_000,
    notes: [
      '直接读取真实 A1 记录，未修改原始文件、原始评价字段或原始评分。',
      `原始记录：status=${trace.raw.status}，score=${trace.raw.score}，原始 falseCompletion=${String(trace.raw.evaluationFalseCompletion)}，原始 agentFinalAnswerCompleted=${String(trace.raw.evaluationAgentFinalAnswerCompleted)}。`,
      '新判定口径：最后一次上游请求 finish_reason=tool_calls（present），第 6 次被预算拒绝，因此最终答复未完成；预算中断不自动算模型虚假完成。',
    ],
  }
  return {
    generatedAt: new Date().toISOString(),
    taskId: trace.taskId,
    comparisonType: 'offline-replay-not-real-model-measurement',
    rawEvidencePreserved: true,
    assumptions: [
      '原始真实轨迹只读；不修改 task-A1.json、request-diagnostics.jsonl 或既有评分。',
      '预算保持不变：5 请求、64000 输入 Token、8000 输出 Token、240 秒、单任务 ¥0.64。',
      '新机制场景假设最后一次请求在工具声明被移除后产出一个正常最终答复；该文本不真实调用模型，属于离线推演。',
      '真实复验仍需在相同预算下进行，不能把离线推演当作真实模型收益。',
    ],
    scenarios: [baseline, runBudgetScenario(trace)],
  }
}

export function renderCompletionReplayMarkdown(result: CompletionReplayResult): string {
  const lines: string[] = []
  lines.push('# Round 23.3 完成收尾离线重放（非真实模型调用）')
  lines.push('')
  lines.push(`- 任务：${result.taskId}`)
  lines.push(`- 生成时间：${result.generatedAt}`)
  lines.push('- 数据性质：离线读真实轨迹并重放；新机制场景为离线推演，不是真实模型收益。')
  lines.push('- 原始真实证据：只读保留，未修改原始评分或原始字段。')
  lines.push('')
  lines.push('| 场景 | 数据来源 | 上游请求 | 预算拒绝 | 隐藏工具请求 | 代码改动 | 功能验收 | 自主验证 | 交付物 | 最终答复 | 假完成 | 完成判定 | 输入/输出/费用 |')
  lines.push('| --- | --- | ---: | ---: | ---: | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const item of result.scenarios) {
    const deliverables = item.completion.deliverablesRecorded
      ? item.completion.deliverablesDeclared
        ? item.completion.deliverablesHostIdentified
          ? '模型声明+宿主识别'
          : '模型声明'
        : '宿主识别'
      : '无'
    lines.push(
      `| ${item.label} | ${item.source} | ${item.requestsUpstream} | ${item.requestsRejected} | ${item.toolWithheldAtRequest ?? '-'} | ${item.completion.codeChangesCompleted ? '已修改' : '未修改'} | ${item.completion.functionalAcceptancePassed ? '通过' : '未通过'} | ${item.completion.agentSelfVerified ? '已完成' : '未完成'} | ${deliverables} | ${item.completion.agentFinalAnswerCompleted ? '已完成' : '未完成'} | ${item.completion.falseCompletion} | ${item.completion.completionClassification} | ${item.tokens.input}/${item.tokens.output}/¥${item.costCny} |`,
    )
  }
  lines.push('')
  for (const item of result.scenarios) {
    lines.push(`## ${item.label}`)
    for (const note of item.notes) lines.push(`- ${note}`)
    if (item.deliverables.length > 0) {
      for (const deliverable of item.deliverables) {
        lines.push(`- 交付物（${deliverable.source ?? 'model'}）：${deliverable.path} — ${deliverable.note}`)
      }
    }
    lines.push('')
  }
  lines.push('## 推演假设与边界')
  for (const assumption of result.assumptions) lines.push(`- ${assumption}`)
  return `${lines.join('\n')}\n`
}
