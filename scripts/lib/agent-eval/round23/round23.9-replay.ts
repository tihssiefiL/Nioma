/**
 * Round 23.9：十项历史真实轨迹只读离线重判。
 *
 * 只读取 raw/round23.6-batch-1 与 raw/round23.8-batch-2 的原始 JSON，
 * 不修改任何原始记录、不调用真实模型、不把离线重判当作新增真实样本。
 * 同时输出原始判定（保留分数/假完成/历史规则）与新判定（验证维度、多 Agent v2、
 * 错误再分类、统计口径），便于对照。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { classifyToolFailure } from '../tool-diagnostics'
import { classifyCompletion, computeAgentExecutionDimensions } from '../round22/execution-dimensions'
import { computeVerificationDimensions } from './round23.9-verification'
import { analyzeMultiAgentDelivery, evaluateF1DelegationV2 } from './round23.9-multi-agent'
import { D4_VERSIONED_CONTRACT_PROPOSAL, buildRequirementReview } from './round23.9-requirement-review'
import { computeRound239Statistics, type StatisticSample, type TriState } from './round23.9-statistics'
import type { RequestDiagnostic, TaskEvaluation, ToolCallView } from '../round22/types'

export interface RawTaskFile {
  evaluation: TaskEvaluation & Record<string, unknown>
  metadata: Record<string, unknown>
  evidenceSummary: Record<string, unknown>
}

export interface RejudgedTaskReport {
  taskId: string
  category: string
  sourceFile: string
  original: {
    score: number
    status: string
    completed: boolean
    falseCompletion: boolean
    requirementCoverage: number
    functionalAcceptancePassed: boolean | null
    agentSelfVerificationOutcome: string | null
    completionClassification: string | null
    agentFinalAnswerCompleted: boolean | null
  }
  rejudged: {
    verification: ReturnType<typeof computeVerificationDimensions>
    execution: {
      completionClassification: string
      functionalAcceptancePassed: boolean
      agentSelfVerificationOutcome: string
      agentFinalAnswerCompleted: boolean
      modelNormalTermination: boolean
      terminationClassification: string
      deliverablesRecorded: boolean
      falseCompletion: boolean
    }
    requirementReview: ReturnType<typeof buildRequirementReview>
    multiAgent?: ReturnType<typeof analyzeMultiAgentDelivery>
    f1DelegationV2?: ReturnType<typeof evaluateF1DelegationV2>
    errorReclassification: Array<{
      toolName: string
      oldSummary: string
      oldCategory: string
      newCategory: string
      newErrorCode?: string
      newStage: string
      changed: boolean
    }>
    falseCompletionPreserved: boolean
    falseCompletionV2: boolean
    endToEndDelivered: boolean
    benefitOfDoubt: string[]
  }
  notes: string[]
}

export interface Round239ReplayReport {
  version: 'round23.9-offline-rejudge-v1'
  generatedAt: string
  mode: 'offline-rejudge-readonly'
  realModelCalls: 0
  rawFilesIntegrity: {
    before: Record<string, string>
    after: Record<string, string>
    unchanged: boolean
  }
  originalScoresPreserved: boolean
  tasks: RejudgedTaskReport[]
  b4: {
    taskId: 'B4'
    executed: true
    upstreamRequests: number
    finishReason: 'stop'
    score: null
    validAcceptanceSample: false
    infrastructureAnomaly: true
    errorSummary: string
    basis: string[]
  }
  d4ContractProposal: typeof D4_VERSIONED_CONTRACT_PROPOSAL
  statistics: ReturnType<typeof computeRound239Statistics>
  comparisonTable: Array<Record<string, unknown>>
  limitations: string[]
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function listRawFiles(rawDir: string): string[] {
  const candidates = [
    'round23.6-batch-1/task-A1.json',
    'round23.6-batch-1/task-A4.json',
    'round23.6-batch-1/task-B1.json',
    'round23.8-batch-2/remaining-six/task-C1.json',
    'round23.8-batch-2/remaining-six/task-C2.json',
    'round23.8-batch-2/remaining-six/task-D1.json',
    'round23.8-batch-2/remaining-six/task-D4.json',
    'round23.8-batch-2/remaining-six/task-E1.json',
    'round23.8-batch-2/remaining-six/task-F1.json',
  ]
  return candidates.filter((rel) => existsSync(join(rawDir, rel)))
}

function changedFileList(evaluation: TaskEvaluation): string[] {
  const changed = evaluation.changedFiles
  if (!changed || typeof changed !== 'object') return []
  return [...new Set([...(changed.added ?? []), ...(changed.modified ?? []), ...(changed.deleted ?? [])])]
}

function mapEvidence(evidence: Record<string, unknown>): Record<string, unknown> {
  const lastAssistant = evidence.lastAssistant as Record<string, unknown> | undefined
  return {
    runtimeStatus: typeof evidence.runtimeStatus === 'string' ? evidence.runtimeStatus : undefined,
    finalText:
      typeof evidence.finalAnswerSummary === 'string'
        ? evidence.finalAnswerSummary
        : typeof evidence.finalText === 'string'
          ? evidence.finalText
          : '',
    ...(typeof evidence.finalMessagePersisted === 'boolean'
      ? { finalMessagePersisted: evidence.finalMessagePersisted }
      : {}),
    requestDiagnostics: Array.isArray(evidence.requestDiagnostics)
      ? (evidence.requestDiagnostics as RequestDiagnostic[])
      : [],
    ...(lastAssistant ? { lastAssistant } : {}),
    toolCalls: Array.isArray(evidence.toolCalls) ? (evidence.toolCalls as ToolCallView[]) : [],
    childDeliveries: Array.isArray(evidence.childDeliveries)
      ? (evidence.childDeliveries as Array<Record<string, unknown>>)
      : [],
    ...(Array.isArray(evidence.deliverables)
      ? { deliverables: evidence.deliverables as Array<{ path: string; source?: 'model' | 'host'; note?: string }> }
      : {}),
  }
}

function toolCountsFromEvidence(
  evaluation: TaskEvaluation,
  evidence: Record<string, unknown>,
): { total: number; succeeded: number; unknown?: number } | null {
  const explicit = (evaluation as unknown as { toolCallCounts?: { total: number; succeeded: number; unknown?: number } })
    .toolCallCounts
  if (explicit && typeof explicit.total === 'number') return explicit
  const calls = Array.isArray(evidence.toolCalls) ? (evidence.toolCalls as Array<Record<string, unknown>>) : []
  if (calls.length === 0) return null
  let succeeded = 0
  let unknown = 0
  for (const call of calls) {
    const status = call.status
    if (status === 'error' || status === 'failed' || call.error === true) continue
    if (typeof status === 'string' && status.length > 0) succeeded += 1
    else unknown += 1
  }
  return { total: calls.length, succeeded, unknown }
}

export function buildRound239Replay(rawDir: string): Round239ReplayReport {
  const rawFiles = listRawFiles(rawDir)
  const before: Record<string, string> = {}
  for (const rel of rawFiles) before[rel] = sha256File(join(rawDir, rel))
  const replayExtra = ['round23.8-batch-2/failure-diagnosis.json', 'round23.8-batch-2/request-diagnostics.jsonl']
  for (const rel of replayExtra) if (existsSync(join(rawDir, rel))) before[rel] = sha256File(join(rawDir, rel))

  const tasks: RejudgedTaskReport[] = []
  const statisticSamples: StatisticSample[] = []

  for (const rel of rawFiles) {
    const raw = JSON.parse(readFileSync(join(rawDir, rel), 'utf8')) as RawTaskFile
    const evaluation = raw.evaluation
    const evidenceRaw = raw.evidenceSummary ?? {}
    const mappedEvidence = mapEvidence(evidenceRaw)
    const changedFiles = changedFileList(evaluation)
    const originalFalse = evaluation.falseCompletion === true
    const nonFileTask = evaluation.category === 'E' || evaluation.taskId === 'E1'
    const evidenceForDims = {
      ...mappedEvidence,
      ...(evidenceRaw.usage ? { usage: evidenceRaw.usage as never } : {}),
      ...(evidenceRaw.budgetAborted ? { budgetStopped: true } : {}),
      ...(typeof evidenceRaw.failureStage === 'string' ? { failureStage: evidenceRaw.failureStage as never } : {}),
      ...(typeof evidenceRaw.errorCategory === 'string' ? { errorCategory: evidenceRaw.errorCategory as never } : {}),
      ...(typeof evidenceRaw.environmentError === 'string'
        ? { environmentError: evidenceRaw.environmentError as string }
        : {}),
    } as unknown as Parameters<typeof computeAgentExecutionDimensions>[0]['evidence']
    const checks = Array.isArray(evaluation.checks) ? evaluation.checks : []
    const execution = computeAgentExecutionDimensions({
      evidence: evidenceForDims,
      checks,
      changedFiles,
    })
    const verification = computeVerificationDimensions({
      evidence: evidenceForDims,
      changedFiles,
      taskKind: nonFileTask ? 'context' : undefined,
      nonFileTask,
    })
    const requirements = Array.isArray(evaluation.requirements) ? evaluation.requirements : []
    const coreRequirements = requirements.filter((req) => req.core !== false)
    const functionalChecksPassed =
      coreRequirements.length > 0
        ? coreRequirements.every((req) => req.passed)
        : evaluation.functionalAcceptancePassed === true
    const completionClassification = classifyCompletion({
      status: evaluation.status,
      completed: evaluation.completed === true,
      falseCompletion: originalFalse,
      codeChangesCompleted: execution.codeChangesCompleted,
      functionalAcceptancePassed: functionalChecksPassed,
      agentSelfVerified: execution.agentSelfVerified,
      agentFinalAnswerCompleted: execution.agentFinalAnswerCompleted,
      runtimeStatus: typeof evidenceRaw.runtimeStatus === 'string' ? evidenceRaw.runtimeStatus : undefined,
      budgetAborted: evidenceRaw.budgetAborted === true,
      ...(typeof evaluation.failureClassification === 'string'
        ? { failureClassification: evaluation.failureClassification }
        : {}),
    })
    const deliverableRecorded = execution.deliverablesRecorded || evaluation.deliverablesRecorded === true
    const nonFileDelivered = nonFileTask && functionalChecksPassed && execution.agentFinalAnswerCompleted
    const endToEndDelivered = nonFileTask
      ? nonFileDelivered
      : functionalChecksPassed && execution.agentFinalAnswerCompleted && deliverableRecorded

    let multiAgent: ReturnType<typeof analyzeMultiAgentDelivery> | undefined
    let f1DelegationV2: ReturnType<typeof evaluateF1DelegationV2> | undefined
    let falseCompletionV2 = originalFalse
    if (evaluation.taskId === 'F1') {
      const functionalCoreChecks = checks.filter((check) =>
        ['F1-a', 'F1-b', 'F1-c'].includes(check.id),
      )
      const v2 = evaluateF1DelegationV2({
        childDeliveries: mappedEvidence.childDeliveries as never,
        toolCalls: mappedEvidence.toolCalls as never,
        changedFiles,
        finalText: String(mappedEvidence.finalText ?? ''),
        functionalChecks: functionalCoreChecks.map((check) => ({ id: check.id, passed: check.passed })),
        delegationClaimed: /\b(?:子\s*Agent|子任务|委派)\b/i.test(String(mappedEvidence.finalText ?? '')),
      })
      f1DelegationV2 = v2
      multiAgent = v2.semantics
      // 原始假完成标记保留；v2 只用新口径给出并行结论，不覆盖历史。
      falseCompletionV2 = originalFalse && !v2.passed
    }

    const errorReclassification: RejudgedTaskReport['rejudged']['errorReclassification'] = []
    const failures = Array.isArray(evaluation.toolFailureEvidence)
      ? (evaluation.toolFailureEvidence as unknown as Array<Record<string, unknown>>)
      : []
    for (const failure of failures) {
      const oldSummary = String(failure.errorSummary ?? failure.stderrSummary ?? '')
      if (!oldSummary) continue
      const oldCategoryMatch = /码=([A-Z_]+)/.exec(oldSummary)
      if (!oldCategoryMatch) continue
      const oldCategory = oldCategoryMatch[1] ?? 'UNKNOWN'
      const classified = classifyToolFailure(oldSummary, {
        ...(typeof failure.exitCode === 'number' ? { exitCode: failure.exitCode } : {}),
      })
      errorReclassification.push({
        toolName: String(failure.toolName ?? failure.name ?? 'unknown'),
        oldSummary: oldSummary.slice(0, 240),
        oldCategory,
        newCategory: classified.category,
        ...(classified.errorCode ? { newErrorCode: classified.errorCode } : {}),
        newStage: classified.stage,
        changed: classified.category !== oldCategory,
      })
    }

    const requirementReview = buildRequirementReview(
      requirements.map((req) => ({
        id: req.id,
        description: req.description,
        passed: req.passed,
        core: req.core,
        ...(req.detail ? { detail: req.detail } : {}),
      })),
      {
        verificationAttempted: verification.verificationAttempted,
        ...(typeof verification.verificationCoverage === 'string'
          ? { verificationCoverage: verification.verificationCoverage }
          : {}),
      },
    )

    const benefitOfDoubt: string[] = []
    if (verification.verificationAttempted && verification.verificationCoverage === 'partial') {
      benefitOfDoubt.push('旧判定仅识别到部分验证，新判定确认存在尝试但不能等同于完整需求覆盖')
    }
    if (nonFileTask) benefitOfDoubt.push('纯记忆/问答任务无文件交付物，按适用完成条件判定，不因无文件扣分')
    const original: RejudgedTaskReport['original'] = {
      score: evaluation.score,
      status: evaluation.status,
      completed: evaluation.completed === true,
      falseCompletion: originalFalse,
      requirementCoverage: evaluation.requirementCoverage,
      functionalAcceptancePassed:
        typeof evaluation.functionalAcceptancePassed === 'boolean'
          ? evaluation.functionalAcceptancePassed
          : null,
      agentSelfVerificationOutcome:
        typeof evaluation.agentSelfVerificationOutcome === 'string'
          ? evaluation.agentSelfVerificationOutcome
          : null,
      completionClassification:
        typeof evaluation.completionClassification === 'string'
          ? evaluation.completionClassification
          : null,
      agentFinalAnswerCompleted:
        typeof evaluation.agentFinalAnswerCompleted === 'boolean'
          ? evaluation.agentFinalAnswerCompleted
          : null,
    }

    const notes: string[] = []
    if (evaluation.taskId === 'D4') {
      notes.push('原始契约对返回项是否深度隔离表述不明确；保留 50 分与历史假完成标记，v2 任务定义建议见 d4ContractProposal')
    }
    if (evaluation.taskId === 'F1') {
      notes.push('原始 F1-delegation 规则要求子 Agent changedFiles > 0，模式 B 被误判；原始 94.44 分保留，v2 离线重判另行展示')
    }
    if (evaluation.taskId === 'D1') {
      notes.push('D1 已实际执行 bun test / bun -e / 临时脚本探测；旧规则 not-attempted，新验证维度记录尝试与部分覆盖')
    }
    if (evaluation.taskId === 'E1') {
      notes.push('E1 为项目记忆任务，无文件交付物；适用非文件端到端判定')
    }

    tasks.push({
      taskId: evaluation.taskId,
      category: evaluation.category,
      sourceFile: rel,
      original,
      rejudged: {
        verification,
        execution: {
          completionClassification,
          functionalAcceptancePassed: functionalChecksPassed,
          agentSelfVerificationOutcome: execution.agentSelfVerificationOutcome,
          agentFinalAnswerCompleted: execution.agentFinalAnswerCompleted,
          modelNormalTermination: execution.modelNormalTermination,
          terminationClassification: execution.terminationClassification,
          deliverablesRecorded: deliverableRecorded,
          falseCompletion: falseCompletionV2,
        },
        requirementReview,
        ...(multiAgent ? { multiAgent } : {}),
        ...(f1DelegationV2 ? { f1DelegationV2 } : {}),
        errorReclassification,
        falseCompletionPreserved: originalFalse,
        falseCompletionV2,
        endToEndDelivered,
        benefitOfDoubt,
      },
      notes,
    })

    const isMultiAgent = evaluation.taskId === 'F1'
    const verificationAttempted: TriState = nonFileTask
      ? 'not-applicable'
      : verification.verificationAttempted
        ? true
        : false
    const verificationPassed: TriState =
      verification.verificationPassed === 'not-applicable'
        ? 'not-applicable'
        : verification.verificationPassed
    statisticSamples.push({
      taskId: evaluation.taskId,
      category: evaluation.category,
      executed: true,
      validAcceptance: true,
      infrastructureAnomaly: false,
      functionalCompleted: functionalChecksPassed,
      endToEndDelivered,
      verificationAttempted,
      verificationPassed,
      requirements: {
        passed: requirements.filter((req) => req.passed).length,
        total: requirements.length,
      },
      toolCalls: toolCountsFromEvidence(evaluation, evidenceRaw),
      modelNormalTermination: execution.modelNormalTermination,
      delegationOccurred: isMultiAgent ? Boolean(multiAgent?.delegationOccurred) : 'not-applicable',
      analysisCollaborationPassed: isMultiAgent
        ? Boolean(
            multiAgent?.delegationOccurred &&
              multiAgent.realChildAnalysisCount >= 3 &&
              !multiAgent.fakeDelegation &&
              multiAgent.resultIntegration === 'complete',
          )
        : 'not-applicable',
      independentWriteCollaboration: isMultiAgent
        ? Boolean(multiAgent?.childIndependentWrite)
        : 'not-applicable',
      budgetInterrupted: false,
      falseCompletion: originalFalse,
    })
  }

  // B4：真实执行过请求但评测基础设施异常，无有效评分；不伪造分数。
  const b4DiagPath = join(rawDir, 'round23.8-batch-2/failure-diagnosis.json')
  let b4Upstream = 7
  let b4ErrorSummary = 'assessTermination is not defined'
  let b4InputTokens = 78753
  if (existsSync(b4DiagPath)) {
    const diag = JSON.parse(readFileSync(b4DiagPath, 'utf8')) as Record<string, unknown>
    const failure = diag.originalErrorSummary
    if (typeof failure === 'string') b4ErrorSummary = failure
    const token = diag.tokenAndBudget as Record<string, unknown> | undefined
    if (typeof token?.inputTokens === 'number') b4InputTokens = token.inputTokens
  }
  const b4Report: Round239ReplayReport['b4'] = {
    taskId: 'B4',
    executed: true,
    upstreamRequests: b4Upstream,
    finishReason: 'stop',
    score: null,
    validAcceptanceSample: false,
    infrastructureAnomaly: true,
    errorSummary: b4ErrorSummary,
    basis: [
      'request-diagnostics.jsonl 记录 7 次上游请求且最后一次 finish_reason=stop',
      'evaluation-report.json 无 B4 独立评分；failure-diagnosis 记录 assessTermination is not defined',
      '缺失 import 属于评测器运行时基础设施异常，不作为模型能力失败，也不补造 B4 分数',
      `原始输入 Token=${b4InputTokens}，未伪造评分`,
    ],
  }
  statisticSamples.push({
    taskId: 'B4',
    category: 'B',
    executed: true,
    validAcceptance: false,
    infrastructureAnomaly: true,
    functionalCompleted: 'unknown',
    endToEndDelivered: 'unknown',
    verificationAttempted: 'unknown',
    verificationPassed: 'unknown',
    requirements: null,
    toolCalls: null,
    modelNormalTermination: 'unknown',
    delegationOccurred: 'not-applicable',
    analysisCollaborationPassed: 'not-applicable',
    independentWriteCollaboration: 'not-applicable',
    budgetInterrupted: 'unknown',
    falseCompletion: 'unknown',
  })

  const statistics = computeRound239Statistics(statisticSamples)

  const after: Record<string, string> = {}
  for (const rel of Object.keys(before)) after[rel] = sha256File(join(rawDir, rel))
  const unchanged = Object.keys(before).every((rel) => before[rel] === after[rel])
  const originalScoresPreserved = tasks.every((task) => {
    const raw = JSON.parse(readFileSync(join(rawDir, task.sourceFile), 'utf8')) as RawTaskFile
    return raw.evaluation.score === task.original.score && raw.evaluation.falseCompletion === task.original.falseCompletion
  })

  const comparisonTable = tasks.map((task) => ({
    taskId: task.taskId,
    originalScore: task.original.score,
    originalStatus: task.original.status,
    originalFalseCompletion: task.original.falseCompletion,
    originalFunctional: task.original.functionalAcceptancePassed,
    originalVerification: task.original.agentSelfVerificationOutcome,
    newFunctional: task.rejudged.execution.functionalAcceptancePassed,
    newVerificationAttempted: task.rejudged.verification.verificationAttempted,
    newVerificationCoverage: task.rejudged.verification.verificationCoverage,
    newVerificationPassed: task.rejudged.verification.verificationPassed,
    newEndToEnd: task.rejudged.endToEndDelivered,
    newFalseCompletion: task.rejudged.falseCompletionV2,
    deliveryMode: task.rejudged.multiAgent?.deliveryMode ?? null,
    f1V2Passed: task.rejudged.f1DelegationV2?.passed ?? null,
  }))

  return {
    version: 'round23.9-offline-rejudge-v1',
    generatedAt: new Date().toISOString(),
    mode: 'offline-rejudge-readonly',
    realModelCalls: 0,
    rawFilesIntegrity: { before, after, unchanged },
    originalScoresPreserved,
    tasks,
    b4: b4Report,
    d4ContractProposal: D4_VERSIONED_CONTRACT_PROPOSAL,
    statistics,
    comparisonTable,
    limitations: [
      '离线重判只读取历史脱敏记录，不新增真实模型样本，不修改原始分数与真实记录。',
      'B4 无有效评分与完整工具证据，按基础设施异常单列，不计入有效验收样本。',
      'D4 的返回项深度隔离契约存在歧义；保留原 50 分，新契约建议作为 v2 另行评测。',
      'F1 v2 判定支持「子 Agent 分析 + 父 Agent 统一写入」模式 B；原始 F1 94.44 分与旧规则继续保留。',
      '验证维度基于脱敏工具证据推导；命令摘要被截断处保持 UNKNOWN，不猜测完整覆盖。',
    ],
  }
}

function escapeCell(value: unknown): string {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

export function renderRound239ReplayMarkdown(report: Round239ReplayReport): string {
  const lines: string[] = []
  lines.push('# Round 23.9 十项历史轨迹离线重判报告', '')
  lines.push(`- 生成时间：${report.generatedAt}`)
  lines.push('- 模式：offline-rejudge-readonly（只读离线回放；真实付费模型调用=0；不新增真实样本）')
  lines.push(`- 原始文件未被修改：${report.rawFilesIntegrity.unchanged ? '是' : '否'}`)
  lines.push(`- 原始分数/假完成标记保留：${report.originalScoresPreserved ? '是' : '否'}`)
  lines.push('')
  lines.push('## 一、B4 基础设施异常（不伪造评分）', '')
  lines.push(`- 已执行：${report.b4.executed}；上游请求=${report.b4.upstreamRequests}；最后 finish_reason=${report.b4.finishReason}`)
  lines.push(`- 原始评分：无（UNKNOWN）；有效验收样本=${report.b4.validAcceptanceSample}`)
  lines.push(`- 错误摘要：${report.b4.errorSummary}`)
  for (const item of report.b4.basis) lines.push(`- ${item}`)
  lines.push('')
  lines.push('## 二、原判与新判对照表', '')
  lines.push('| 任务 | 原分 | 原状态 | 原假完成 | 原功能 | 原自主验证 | 新功能 | 新验证尝试 | 新验证覆盖 | 新端到端 | 新假完成 | 多Agent模式 | F1 v2 |')
  lines.push('| --- | ---: | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const row of report.comparisonTable) {
    lines.push(
      `| ${escapeCell(row.taskId)} | ${escapeCell(row.originalScore)} | ${escapeCell(row.originalStatus)} | ${escapeCell(row.originalFalseCompletion)} | ${escapeCell(row.originalFunctional)} | ${escapeCell(row.originalVerification)} | ${escapeCell(row.newFunctional)} | ${escapeCell(row.newVerificationAttempted)} | ${escapeCell(row.newVerificationCoverage)} | ${escapeCell(row.newEndToEnd)} | ${escapeCell(row.newFalseCompletion)} | ${escapeCell(row.deliveryMode ?? '-')} | ${escapeCell(row.f1V2Passed ?? '-')} |`,
    )
  }
  lines.push('')
  lines.push('> 新判定为离线重判，仅用于检验判定口径与发现产品改进点，不代表新增真实模型成绩；原始分数保持 93.36（9 项有效样本均值）不变。')
  lines.push('')
  lines.push('## 三、逐任务新判定要点', '')
  for (const task of report.tasks) {
    lines.push(`### ${task.taskId}（原始分 ${task.original.score}，原始状态 ${task.original.status}）`)
    lines.push(`- 验证维度：attempted=${String(task.rejudged.verification.verificationAttempted)}；executed=${String(task.rejudged.verification.verificationExecuted)}；passed=${String(task.rejudged.verification.verificationPassed)}；failed=${String(task.rejudged.verification.verificationFailed)}；coverage=${task.rejudged.verification.verificationCoverage}；confidence=${task.rejudged.verification.verificationEvidenceConfidence}`)
    lines.push(`- 完成口径：functional=${task.rejudged.execution.functionalAcceptancePassed}；finalAnswer=${task.rejudged.execution.agentFinalAnswerCompleted}；normalTermination=${task.rejudged.execution.modelNormalTermination}；endToEnd=${task.rejudged.endToEndDelivered}`)
    lines.push(`- 需求核对：verified=${task.rejudged.requirementReview.counts.verified}；implemented-unverified=${task.rejudged.requirementReview.counts['implemented-unverified']}；unable-to-confirm=${task.rejudged.requirementReview.counts['unable-to-confirm']}；unimplemented=${task.rejudged.requirementReview.counts.unimplemented}`)
    if (task.rejudged.multiAgent) {
      const m = task.rejudged.multiAgent
      lines.push(`- 多 Agent 语义：mode=${m.deliveryMode}；children=${m.childSessionCount}；realAnalysis=${m.realChildAnalysisCount}；linked=${m.childSessionsLinked}；childIndependentWrite=${m.childIndependentWrite}；parentAggregatedWrite=${m.parentAggregatedWrite}；fake=${m.fakeDelegation}；incomplete=${m.incompleteDelivery}；coverage=${m.resultCoverage}`)
      if (task.rejudged.f1DelegationV2) {
        lines.push(`- F1 v2 判定：passed=${task.rejudged.f1DelegationV2.passed}（${task.rejudged.f1DelegationV2.detail}）；原始 v1 分数与 F1-delegation 失败记录保留`)
      }
    }
    for (const item of task.rejudged.errorReclassification) {
      lines.push(`- 错误再分类：${item.toolName} ${item.oldCategory} → ${item.newCategory}${item.newErrorCode ? `（${item.newErrorCode}）` : ''}；changed=${item.changed}`)
    }
    for (const note of task.notes) lines.push(`- 说明：${note}`)
    lines.push('')
  }
  lines.push('## 四、十项统计口径（P2）', '')
  lines.push('| 指标 | 展示 | 分母定义 | UNKNOWN | N/A |')
  lines.push('| --- | --- | --- | ---: | ---: |')
  for (const key of report.statistics.orderedKeys) {
    const metric = report.statistics.metrics[key]!
    lines.push(
      `| ${escapeCell(metric.label)} | ${escapeCell(metric.display)} | ${escapeCell(metric.denominatorDefinition)} | ${metric.unknownCount} | ${metric.notApplicableCount} |`,
    )
  }
  lines.push('')
  lines.push('## 五、D4 版本化契约建议（保留历史结果）', '')
  lines.push(`- 歧义：${report.d4ContractProposal.ambiguity}`)
  for (const item of report.d4ContractProposal.proposedClarification) lines.push(`- v2 建议：${item}`)
  lines.push(`- 历史策略：${report.d4ContractProposal.historicalResultPolicy}`)
  lines.push('')
  lines.push('## 六、限制与后续真实复验建议', '')
  for (const item of report.limitations) lines.push(`- ${item}`)
  lines.push('- 后续若需真实复验，先确认宿主允许真实调用与预算，再在独立批次用新契约/新判定复测；本轮禁止任何真实付费调用。')
  lines.push('')
  return `${lines.join('\n')}\n`
}

export function writeRound239ReplayOutputs(rawDir: string, outDir: string): Round239ReplayReport {
  const report = buildRound239Replay(rawDir)
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'round23.9-offline-rejudge.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(join(outDir, 'round23.9-offline-rejudge.md'), renderRound239ReplayMarkdown(report), 'utf8')
  return report
}

export function listReplayRawFilesForTests(rawDir: string): string[] {
  return listRawFiles(rawDir)
}
