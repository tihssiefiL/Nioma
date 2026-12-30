/**
 * Round 23.7：23.6 首批三项真实记录的只读离线重判。
 *
 * 只读取 raw/round23.6-batch-1 的 task-*.json / evaluation-report.json，
 * 不修改任何原始文件，不调用真实模型。重新判定与重放报告明确标记为
 * offline-rejudge / offline-replay，不代表新的真实模型执行结果。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { computeAgentExecutionDimensions, classifyCompletion } from '../round22/execution-dimensions'
import { createDiagnosticsBatch } from '../round22/diagnostics-store'
import { buildEvaluationReport, renderHtmlReport, renderMarkdownReport } from '../round22/report'
import type { RequestDiagnostic, TaskEvaluation, ToolCallView } from '../round22/types'

interface RawTaskFile {
  evaluation: TaskEvaluation & {
    agentSelfVerified?: boolean
    agentFinalAnswerCompleted?: boolean
    terminationClassification?: string
    agentSelfVerificationOutcome?: string
    modelNormalTermination?: boolean
    toolCallCounts?: TaskEvaluation['toolCallCounts']
  }
  metadata: {
    taskId: string
    finalState?: string
    requestCount?: number
    [key: string]: unknown
  }
  evidenceSummary: {
    runtimeStatus: string
    requestCount?: number
    usage?: unknown
    requestDiagnostics?: Array<Record<string, unknown>>
    toolCalls?: ToolCallView[]
    budgetAborted?: boolean | null
    lastAssistant?: {
      finishReason?: string
      hasToolCalls?: boolean
      hasText?: boolean
      outcome?: string
      isFinalAnswer?: boolean
    }
    finalAnswerSummary?: string | null
    finalText?: string
    agentSelfVerificationOutcome?: string | null
    verificationEvidence?: unknown
    terminationClassification?: string | null
    terminationEvidenceBasis?: string[]
    modelNormalTermination?: boolean | null
    toolCallCounts?: TaskEvaluation['toolCallCounts']
    [key: string]: unknown
  }
}

export interface ReplayTaskComparison {
  taskId: string
  raw: {
    status: string
    score: number
    agentSelfVerified: boolean | undefined
    agentFinalAnswerCompleted: boolean | undefined
    completionClassification: string | undefined
    changedFiles: string[]
  }
  rejudged: {
    status: string
    score: number
    agentSelfVerified: boolean
    agentSelfVerificationOutcome: string
    agentFinalAnswerCompleted: boolean
    completionClassification: string
    terminationClassification: string
    terminationEvidenceBasis: string[]
    modelNormalTermination: boolean
    functionalAcceptancePassed: boolean
    codeChangesCompleted: boolean
    deliverablesRecorded: boolean
    endToEndDelivery: boolean
    toolCallCounts: TaskEvaluation['toolCallCounts']
    verificationEvidence: unknown
  }
  notes: string[]
}

export interface Round236ReplayResult {
  generatedAt: string
  comparisonType: 'offline-rejudge-readonly-not-new-real-model-run'
  rawEvidencePreserved: true
  sourceRawDir: string
  tasks: ReplayTaskComparison[]
  diagnostics: {
    batchId: string
    taskCount: number
    requestCount: number
    eventCount: number
    jsonlLines: number
    uniqueScopedRequestIds: number
    matchesOriginalTotalRequests: boolean
  }
  reportSummary: Record<string, unknown>
  answers: {
    a4SelfVerificationIdentifiable: string
    a4TerminationConflictReclassified: string
    thirteenRequestsPreserved: string
    functionalVsEndToEndSeparated: string
  }
  assumptions: string[]
}

function readTask(rawDir: string, taskId: string): RawTaskFile {
  const path = join(rawDir, `task-${taskId}.json`)
  return JSON.parse(readFileSync(path, 'utf8')) as RawTaskFile
}

function taskChangedFiles(evaluation: TaskEvaluation): string[] {
  const cf = evaluation.changedFiles
  return [...new Set([...(cf.added ?? []), ...(cf.modified ?? []), ...(cf.deleted ?? [])])]
}

export function replayRound236Batch(
  rawDir: string,
  replayArtifactsDir: string,
): Round236ReplayResult {
  if (!existsSync(join(rawDir, 'task-A1.json'))) {
    throw new Error(`缺少 round23.6 原始记录：${rawDir}`)
  }
  const taskIds = ['A1', 'A4', 'B1']
  const rawReport = JSON.parse(readFileSync(join(rawDir, 'evaluation-report.json'), 'utf8')) as {
    summary?: { executed?: number; toolSuccessRate?: number }
  }
  const rawTaskDiagnosticsTotal = taskIds.reduce((sum, taskId) => {
    const task = readTask(rawDir, taskId)
    return sum + (task.evidenceSummary.requestDiagnostics?.length ?? 0)
  }, 0)

  mkdirSync(replayArtifactsDir, { recursive: true })
  const sink = createDiagnosticsBatch(replayArtifactsDir, {
    batchId: `offline-replay-round23.6-batch-1-${Date.now()}`,
  })

  const comparisons: ReplayTaskComparison[] = []
  const rejudgedEvaluations: TaskEvaluation[] = []

  for (const taskId of taskIds) {
    const task = readTask(rawDir, taskId)
    const rawEvaluation = task.evaluation
    const es = task.evidenceSummary
    const changedFiles = taskChangedFiles(rawEvaluation)
    const toolCalls = (es.toolCalls ?? []).map((call) => ({ ...call }))
    const requestDiagnostics = (es.requestDiagnostics ?? []).map((item) => ({
      ...item,
      taskId,
      runId: taskId,
    })) as unknown as RequestDiagnostic[]
    const finalText = es.finalAnswerSummary ?? es.finalText ?? ''
    const evidence = {
      taskId,
      mode: 'real-provider' as const,
      runtimeStatus: es.runtimeStatus,
      finalText,
      ...(finalText.trim().length > 0 ? { finalMessagePersisted: true } : {}),
      toolCalls,
      requestDiagnostics,
      ...(es.lastAssistant ? { lastAssistant: es.lastAssistant } : {}),
      budgetStopped: rawEvaluation.budgetAborted === true || es.budgetAborted === true,
      userStopped: false,
      requestBodies: [] as string[],
      usage: [],
      childDeliveries: [],
    }
    const dims = computeAgentExecutionDimensions({
      evidence,
      checks: rawEvaluation.checks ?? [],
      changedFiles,
    })
    const toolCallCounts =
      toolCalls.length > 0
        ? {
            total: toolCalls.length,
            succeeded: toolCalls.filter((call) => call.error !== true && call.status !== 'error').length,
            failed: toolCalls.filter((call) => call.error === true || call.status === 'error').length,
            unknown: toolCalls.filter(
              (call) => call.error !== true && call.status !== 'error' && call.status === undefined,
            ).length,
          }
        : undefined
    const completionClassification = classifyCompletion({
      status: rawEvaluation.status,
      completed: rawEvaluation.completed,
      falseCompletion: rawEvaluation.falseCompletion,
      codeChangesCompleted: dims.codeChangesCompleted,
      functionalAcceptancePassed: dims.functionalAcceptancePassed,
      agentSelfVerified: dims.agentSelfVerified,
      agentFinalAnswerCompleted: dims.agentFinalAnswerCompleted,
      runtimeStatus: es.runtimeStatus,
    })
    const rejudged: TaskEvaluation = {
      ...rawEvaluation,
      ...dims,
      ...(toolCallCounts ? { toolCallCounts } : {}),
      completionClassification,
      notes: [
        ...(rawEvaluation.notes ?? []),
        `Round 23.7 离线只读重判：终止=${dims.terminationClassification}，自主验证=${dims.agentSelfVerificationOutcome}`,
      ],
    }
    rejudgedEvaluations.push(rejudged)

    const endToEndDelivery =
      rawEvaluation.completed === true &&
      dims.codeChangesCompleted &&
      dims.functionalAcceptancePassed &&
      dims.agentFinalAnswerCompleted &&
      dims.deliverablesRecorded
    comparisons.push({
      taskId,
      raw: {
        status: rawEvaluation.status,
        score: rawEvaluation.score,
        agentSelfVerified: rawEvaluation.agentSelfVerified,
        agentFinalAnswerCompleted: rawEvaluation.agentFinalAnswerCompleted,
        completionClassification: rawEvaluation.completionClassification,
        changedFiles,
      },
      rejudged: {
        status: rawEvaluation.status,
        score: rawEvaluation.score,
        agentSelfVerified: dims.agentSelfVerified,
        agentSelfVerificationOutcome: dims.agentSelfVerificationOutcome,
        agentFinalAnswerCompleted: dims.agentFinalAnswerCompleted,
        completionClassification,
        terminationClassification: dims.terminationClassification,
        terminationEvidenceBasis: dims.terminationEvidenceBasis,
        modelNormalTermination: dims.modelNormalTermination,
        functionalAcceptancePassed: dims.functionalAcceptancePassed,
        codeChangesCompleted: dims.codeChangesCompleted,
        deliverablesRecorded: dims.deliverablesRecorded,
        endToEndDelivery,
        toolCallCounts,
        verificationEvidence: dims.verificationEvidence,
      },
      notes: [
        '原始 status/score 与轨迹只读保留；以下仅更新 Round 23.7 判定字段。',
        taskId === 'A4'
          ? 'A4 原记录命令摘要已在 300 字符处截断，按新规则不得凭输出里的 pass/test:0 直接判通过；历史证据保留 UNKNOWN，新运行会记录截断前结构化验证证据。'
          : '终止与自主验证按 Round 23.7 多信号/结构化证据重新计算。',
      ],
    })

    // 将历史记录里的请求诊断重新按任务归档到新批次（不改原始 raw）。
    const taskKey = sink.registerTask(taskId, taskId)
    const events = (es.requestDiagnostics ?? []).map((item, index) => ({
      event: 'completed' as const,
      taskId,
      runId: taskId,
      loggedAt:
        typeof (item as { completedAt?: unknown }).completedAt === 'number'
          ? ((item as { completedAt: number }).completedAt)
          : typeof (item as { startedAt?: unknown }).startedAt === 'number'
            ? ((item as { startedAt: number }).startedAt)
            : Date.now() + index,
      record: {
        ...(item as unknown as Parameters<typeof sink.finalizeTask>[0]['diagnostics'][number]),
        taskId,
        runId: taskId,
      },
    }))
    sink.finalizeTask({
      taskKey,
      taskId,
      runId: taskId,
      diagnostics: events.map((entry) => entry.record),
      events,
    })
  }
  const stats = sink.finish()

  const diagnosticsJson = JSON.parse(
    readFileSync(join(replayArtifactsDir, 'request-diagnostics.json'), 'utf8'),
  ) as { requestCount: number; tasks: Array<{ diagnostics: unknown[] }> }
  const jsonlRaw = readFileSync(join(replayArtifactsDir, 'request-diagnostics.jsonl'), 'utf8')
  const jsonlLines = jsonlRaw.split('\n').filter((line) => line.trim().length > 0)
  const scopedIds = new Set<string>()
  for (const line of jsonlLines) {
    const parsed = JSON.parse(line) as { scopedRequestId?: string; taskId?: string; runId?: string; localRequestId?: string }
    scopedIds.add(
      parsed.scopedRequestId ??
        `${parsed.taskId ?? ''}#${parsed.runId ?? ''}#${parsed.localRequestId ?? ''}`,
    )
  }

  const report = buildEvaluationReport({
    mode: 'offline-replay-round23.7',
    dataSource: 'offline',
    evaluations: rejudgedEvaluations,
    extras: {
      plannedTasks: 3,
      notes: [
        '本报告为对 round23.6-batch-1 三项真实记录的只读离线重判；未调用真实模型，不代表新的真实模型执行结果。',
        '原始 raw/round23.6-batch-1 下全部文件保持不变。',
        `原始报告工具成功率（按任务平均）=${String(rawReport.summary?.toolSuccessRate ?? 'UNKNOWN')}；本次同时给出按调用次数口径。`,
      ],
    },
  })
  writeFileSync(
    join(replayArtifactsDir, 'evaluation-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  )
  writeFileSync(join(replayArtifactsDir, 'evaluation-report.md'), renderMarkdownReport(report), 'utf8')
  writeFileSync(join(replayArtifactsDir, 'evaluation-report.html'), renderHtmlReport(report), 'utf8')

  const a4 = comparisons.find((item) => item.taskId === 'A4')
  const result: Round236ReplayResult = {
    generatedAt: new Date().toISOString(),
    comparisonType: 'offline-rejudge-readonly-not-new-real-model-run',
    rawEvidencePreserved: true,
    sourceRawDir: rawDir,
    tasks: comparisons,
    diagnostics: {
      batchId: stats.batchId,
      taskCount: stats.taskCount,
      requestCount: stats.requestCount,
      eventCount: stats.eventCount,
      jsonlLines: jsonlLines.length,
      uniqueScopedRequestIds: scopedIds.size,
      matchesOriginalTotalRequests:
        stats.requestCount === rawTaskDiagnosticsTotal && scopedIds.size === rawTaskDiagnosticsTotal,
    },
    reportSummary: {
      toolSuccessRateByTask: report.summary.toolSuccessRateByTask,
      toolSuccessRateByTaskDisplay: report.summary.toolSuccessRateByTaskDisplay,
      toolSuccessRateByCall: report.summary.toolSuccessRateByCall,
      toolSuccessRateByCallDisplay: report.summary.toolSuccessRateByCallDisplay,
      functionalAcceptanceRateDisplay: report.summary.functionalAcceptanceRateDisplay,
      agentSelfVerificationRateDisplay: report.summary.agentSelfVerificationRateDisplay,
      agentSelfVerificationOutcomeCounts: report.summary.agentSelfVerificationOutcomeCounts,
      finalAnswerCompletionRateDisplay: report.summary.finalAnswerCompletionRateDisplay,
      endToEndDeliveryRateDisplay: report.summary.endToEndDeliveryRateDisplay,
      modelNormalTerminationRateDisplay: report.summary.modelNormalTerminationRateDisplay,
      budgetInterruptionRateDisplay: report.summary.budgetInterruptionRateDisplay,
      toolRecoveryRateDisplay: report.summary.toolRecoveryRateDisplay,
      falseCompletionRateDisplay: report.summary.falseCompletionRateDisplay,
    },
    answers: {
      a4SelfVerificationIdentifiable:
        a4?.rejudged.agentSelfVerificationOutcome === 'passed'
          ? '可识别为通过'
          : '历史原始记录的命令摘要在 300 字符处截断，验证命令丢失；按“不得凭输出 pass/test:0 判定”的规则保留 UNKNOWN，需新运行捕获结构化证据（D7-D10 已验证新链路可识别）',
      a4TerminationConflictReclassified: a4
        ? `重新归类为 ${a4.rejudged.terminationClassification}（原始代理 outcome=aborted + finish_reason=stop + 无工具调用 + 最终消息已持久化 + runtime completed；依据：${a4.rejudged.terminationEvidenceBasis.join(',')}），原始记录保持不变`
        : '缺少 A4 记录',
      thirteenRequestsPreserved: `批次诊断保留 ${stats.requestCount}/${rawTaskDiagnosticsTotal} 次请求（tasks=${stats.taskCount}，JSONL 独立 scoped 请求=${scopedIds.size}）`,
      functionalVsEndToEndSeparated:
        '报告同时展示功能验收通过率与端到端完整交付率（要求功能通过+真实改动+最终答复完成+交付物记录），并单列 completed 但最终答复未完成任务数',
    },
    assumptions: [
      '只读读取 raw/round23.6-batch-1 的原始 JSON/JSONL/报告；不修改任何原始文件或评分。',
      '不调用真实付费模型，不执行第二批 7 项真实评测，不提高任何预算。',
      '原始 A4 命令摘要已截断，离线重判不得依据任意输出文本中的 pass/test:0 推断验证成功；保留 UNKNOWN。',
      '诊断重放仅把原始 task-*.json 中已存在的请求诊断按任务重新归档到新批次，不生成新的真实模型请求。',
    ],
  }
  return result
}

export function renderRound236ReplayMarkdown(result: Round236ReplayResult): string {
  const lines: string[] = []
  lines.push('# Round 23.6 首批三项记录只读离线重判（Round 23.7）')
  lines.push('')
  lines.push(`- 生成时间：${result.generatedAt}`)
  lines.push(`- 类型：${result.comparisonType}（离线重判，不是新的真实模型执行结果）`)
  lines.push(`- 原始记录保留：${result.rawEvidencePreserved ? '是（未修改 raw）' : '否'}`)
  lines.push('')
  lines.push('## 逐任务原判 vs 重判')
  lines.push('')
  lines.push('| 任务 | 原始状态/分数 | 原自主验证/最终答复 | 重判自主验证 | 重判终止 | 重判最终答复 | 完成判定 | 端到端交付 | 工具调用 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const item of result.tasks) {
    lines.push(
      `| ${item.taskId} | ${item.raw.status}/${item.raw.score} | ${String(item.raw.agentSelfVerified)} / ${String(item.raw.agentFinalAnswerCompleted)} | ${item.rejudged.agentSelfVerificationOutcome} | ${item.rejudged.terminationClassification} | ${item.rejudged.agentFinalAnswerCompleted} | ${item.rejudged.completionClassification} | ${item.rejudged.endToEndDelivery} | ${item.rejudged.toolCallCounts ? `${item.rejudged.toolCallCounts.succeeded}/${item.rejudged.toolCallCounts.total}` : '-'} |`,
    )
  }
  lines.push('')
  lines.push('## 统一统计口径（重判报告）')
  lines.push('')
  for (const [key, value] of Object.entries(result.reportSummary)) {
    lines.push(`- ${key}：${typeof value === 'object' ? JSON.stringify(value) : String(value)}`)
  }
  lines.push('')
  lines.push('## 四个重点问题')
  lines.push('')
  lines.push(`1. **A4 自主验证能否准确识别？** ${result.answers.a4SelfVerificationIdentifiable}`)
  lines.push(`2. **A4 终止冲突是否有足够证据重新归类？** ${result.answers.a4TerminationConflictReclassified}`)
  lines.push(`3. **13 次请求是否能够完整保存？** ${result.answers.thirteenRequestsPreserved}`)
  lines.push(`4. **报告是否明确区分功能验收与完整交付？** ${result.answers.functionalVsEndToEndSeparated}`)
  lines.push('')
  lines.push('## 重判说明与边界')
  lines.push('')
  for (const note of result.assumptions) lines.push(`- ${note}`)
  lines.push('')
  for (const item of result.tasks) {
    lines.push(`### ${item.taskId}`)
    for (const note of item.notes) lines.push(`- ${note}`)
    if (item.rejudged.terminationEvidenceBasis.length > 0) {
      lines.push(`- 终止依据：${item.rejudged.terminationEvidenceBasis.join(', ')}`)
    }
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}
