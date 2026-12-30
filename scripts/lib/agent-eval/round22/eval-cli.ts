/**
 * 第二十二轮：Agent 真实模型综合能力评测体系 CLI（阶段 A：默认 dry-run）。
 *
 * 用法示例：
 *   bun run scripts/eval-round22.ts --mode dry-run --output ../Nioma-doc/research/agent-eval/round22/raw
 *   bun run scripts/eval-round22.ts --mode dry-run --self-test
 *   bun run scripts/eval-round22.ts --mode offline --rehearsal --output ../Nioma-doc/research/agent-eval/round22/raw
 *   bun run scripts/eval-round22.ts --mode real-provider --first-batch --dry-run   # 默认仍不调用
 *
 * 真实调用必须同时满足：--mode real-provider + NIOMA_EVAL_REAL_AUTHORIZED=1 +
 * --authorized + --confirm-budget <正数>；缺少任一项都不会发起任何真实请求。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROUND22_TASKS } from './catalog'
import {
  buildPreflight,
  buildRealBudgetLimits,
  buildReportTargetExtras,
  parseRound22Options,
  type FirstBatchPlan,
  type PreflightReport,
} from './preflight'
import { selectRound22Tasks } from './selection'
import { resolveEvalEndpointBaseUrl } from './target'
import type { PricingProvenance } from './pricing'
import { BudgetController } from './budget'
import { runTaskBatch, type TaskExecutionResult } from './runner'
import {
  runBudgetStopScenario,
  runCrashRecoveryScenario,
  runOfflineTaskScenario,
  runUserAbortScenario,
  type RehearsalScenarioResult,
} from './rehearsal'
import { runEvaluatorValidation, renderValidationMarkdown } from './selftest'
import {
  buildEvaluationReport,
  renderHtmlReport,
  renderMarkdownReport,
  type ReportDataSource,
  type ReportRequestStats,
} from './report'
import { buildComparisonSummary } from './comparison'
import { evaluateTask } from './evaluator'
import type { TaskDef } from './types'
import { recoverStaleResiduals, activeOwnedEntries, type RecoveryReport } from './residual-registry'
import { collectEvalRuntimeDiagnostics, type EvalRuntimeDiagnostics } from './runtime-env'
import {
  buildExecutionFailureReport,
  classifyExecutionError,
  redactErrorSummary,
  writeFailureReportArtifacts,
  type ExecutionFailureReport,
  type FailureStage,
  type FailureTokenBudgetStatus,
} from './diagnostics'
import {
  disposeAllActiveScopes,
  disposeAllActiveScopesSync,
  type CleanupReport,
} from '../resource-lifecycle'
import { runOfflineLaunchCheckOnce, tokenBudgetFromSnapshot } from './offline-launch-check'
import {
  renderToolCapabilityPreflightMarkdown,
  runToolCapabilityPreflight,
  type ToolCapabilityPreflightResult,
} from './tool-capability-preflight'
import { collectToolFailuresFromEvaluations } from './tool-failure-evidence'

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/**
 * 工具能力预检失败时是否必须阻断付费 Provider（真实模式入口守卫）。
 *
 * 返回 false 仅当预检完全通过；任何失败（含宿主环境限制、产品授权边界、
 * 夹具错误）都必须在发起任何真实模型请求前终止，并保留根因描述。
 */
export function toolPreflightBlocksRealProvider(result: ToolCapabilityPreflightResult): {
  blocked: boolean
  reason: string | null
} {
  if (result.ok) return { blocked: false, reason: null }
  const reason =
    result.blocker?.reason ??
    `工具能力预检失败：${result.failedChecks.join(', ') || '未知原因'}`
  return { blocked: true, reason }
}

function writeText(path: string, value: string): void {
  writeFileSync(path, value.endsWith('\n') ? value : `${value}\n`, 'utf8')
}

function requestStatsForPreflight(preflight: PreflightReport): ReportRequestStats {
  const loaded = preflight.runtimeRetryPolicy.loaded
  return {
    runtimeRetryPolicy: {
      enabled: loaded.enabled,
      maxRetries: loaded.maxRetries,
      providerMaxRetries: loaded.providerMaxRetries ?? null,
      verified: preflight.runtimeRetryPolicy.ok,
    },
    actualRetries: 0,
    retryBlocked: 0,
    receivedRequests: 0,
    upstreamRequests: 0,
    budgetRejections: 0,
    sdkAutoRetryEvents: { start: 0, end: 0 },
    requestKinds: {},
    retryKinds: {},
    unknownRequests: 0,
    perTask: [],
  }
}

function aggregateRequestStats(preflight: PreflightReport, results: TaskExecutionResult[]): ReportRequestStats {
  const requestKinds: Record<string, number> = {}
  const retryKinds: Record<string, number> = {}
  let actualRetries = 0
  let retryBlocked = 0
  let receivedRequests = 0
  let upstreamRequests = 0
  let budgetRejections = 0
  let unknownRequests = 0
  let autoStart = 0
  let autoEnd = 0
  const perTask: NonNullable<ReportRequestStats['perTask']> = []
  for (const result of results) {
    const stats = result.metadata.requestStats
    if (!stats) continue
    actualRetries += stats.actualRetries
    retryBlocked += stats.retryBlocked
    receivedRequests += stats.receivedRequests
    upstreamRequests += stats.upstreamRequests
    budgetRejections += stats.budgetRejections
    unknownRequests += stats.unknownRequests
    autoStart += stats.autoRetryEvents.start
    autoEnd += stats.autoRetryEvents.end
    for (const [kind, count] of Object.entries(stats.requestKinds)) {
      requestKinds[kind] = (requestKinds[kind] ?? 0) + count
    }
    for (const [kind, count] of Object.entries(stats.retryKinds)) {
      retryKinds[kind] = (retryKinds[kind] ?? 0) + count
    }
    perTask.push({
      taskId: result.metadata.taskId,
      actualRetries: stats.actualRetries,
      receivedRequests: stats.receivedRequests,
      upstreamRequests: stats.upstreamRequests,
      budgetRejections: stats.budgetRejections,
      unknownRequests: stats.unknownRequests,
      runtimeVerified: stats.runtimeVerified,
    })
  }
  const first = results.find((item) => item.metadata.requestStats?.runtimeRetryPolicy)?.metadata.requestStats?.runtimeRetryPolicy
  const loaded = preflight.runtimeRetryPolicy.loaded
  return {
    runtimeRetryPolicy: first
      ? {
          enabled: first.enabled,
          maxRetries: first.maxRetries,
          providerMaxRetries: first.providerMaxRetries,
          verified: results.length > 0 && results.every((item) => item.metadata.requestStats?.runtimeVerified === true),
        }
      : {
          enabled: loaded.enabled,
          maxRetries: loaded.maxRetries,
          providerMaxRetries: loaded.providerMaxRetries ?? null,
          verified: preflight.runtimeRetryPolicy.ok,
        },
    actualRetries,
    retryBlocked,
    receivedRequests,
    upstreamRequests,
    budgetRejections,
    sdkAutoRetryEvents: { start: autoStart, end: autoEnd },
    requestKinds,
    retryKinds,
    unknownRequests,
    perTask,
  }
}

function renderPlanMarkdown(
  plan: FirstBatchPlan,
  channel: ReturnType<typeof buildPreflight>['channel'],
  target: PreflightReport['target'],
  pricing: PricingProvenance,
): string {
  const endpoint = target ? resolveEvalEndpointBaseUrl(target) : null
  const lines = [
    `# 第二十二轮真实模型评测计划（选中任务：${plan.taskIds.join(',') || '无'}）`,
    '',
    `- 生成时间：${plan.generatedAt}`,
    `- 模式：dry-run（未获授权不会发起任何真实模型调用）`,
    `- 预算方案：${plan.budgetProfile ?? 'default（未指定显式方案）'}${plan.budgetPlanName ? `（${plan.budgetPlanName}）` : ''}`,
    ...(plan.budgetPlanDescription ? [`- 方案说明：${plan.budgetPlanDescription}`] : []),
    ...(plan.budgetPlanNotes ?? []).map((note) => `  - ${note}`),
    ...(plan.profileCoverage?.omittedTaskIds.length
      ? [
          `  - 覆盖任务：${plan.profileCoverage.coveredTaskIds.join(',')}`,
          `  - 未覆盖任务：${plan.profileCoverage.omittedTaskIds.join(',')}；原因：${plan.profileCoverage.omittedReason ?? 'UNKNOWN'}`,
        ]
      : []),
    `- 任务选择：${plan.taskSource}；选中任务 ${plan.taskIds.join(',')}（${plan.tasks.length} 项 × repeats ${plan.repeats} = ${plan.plannedRuns} 次运行）`,
    `- 渠道元数据：${target ? `${target.channelLabel}（${target.provider}，channelId=${target.channelId}）` : channel.selected ? `${channel.selected.label}（${channel.selected.provider}）` : '未找到/未解析（不影响计划展示）'}`,
    `- 模型：${target?.modelId ?? channel.selectedModel ?? '待配置'}`,
    `- 上游端点（代理转发目标）：${endpoint?.endpointBaseUrl ?? '未解析'}（来源 ${endpoint?.source ?? 'unresolved'}）`,
    `- 计费依据：${pricing.status}（官方价格=${pricing.officialStatus}）`,
    ...(pricing.official
      ? [
          `  - 官方价格（${pricing.official.currency} / 百万 Token，抓取日期 ${pricing.official.sources[0]?.fetchedAt ?? 'UNKNOWN'}）：输入 $${pricing.official.inputPerMillionUsd}、输出 $${pricing.official.outputPerMillionUsd}、缓存读 $${pricing.official.cacheReadPerMillionUsd}、高峰倍率 ${pricing.official.peakMultiplier}×`,
          `  - 官方来源：${pricing.official.sources.map((item) => item.url).join('；')}`,
          `  - 本地上界（CNY / 百万 Token）：输入 ${pricing.official.derivedCnyCeiling.input}、输出 ${pricing.official.derivedCnyCeiling.output}、缓存读 ${pricing.official.derivedCnyCeiling.cacheRead}、推理 ${pricing.official.derivedCnyCeiling.reasoning}（汇率 ${pricing.official.fxUsdToCny} 为${pricing.official.fxAssumption}）`,
        ]
      : []),
    ...pricing.notes.map((note) => `  - ${note}`),
    `- 价格配置（人民币/百万 Token）：输入 ${plan.pricing.inputPerMillionCny}；输出 ${plan.pricing.outputPerMillionCny}；缓存读 ${plan.pricing.cacheReadPerMillionCny}；缓存写 ${plan.pricing.cacheWritePerMillionCny}；推理 ${plan.pricing.reasoningPerMillionCny}`,
    `- 重复次数：${plan.repeats}（已计入请求/Token/费用/耗时上限，不重复乘算）`,
    `- 预计请求总数：${plan.totalEstimatedRequests}；最大请求上限：${plan.maxTotalRequests}`,
    `- 预计输入 Token：${plan.totalEstimatedInputTokens}；预计输出 Token：${plan.totalEstimatedOutputTokens}`,
    `- 最大输入/输出 Token 上限：${plan.totalMaxInputTokens} / ${plan.totalMaxOutputTokens}`,
    `- 预计总费用：¥${plan.totalEstimatedCostCny}；最坏情况预算：¥${plan.totalWorstCaseCostCny}；严格费用上限：¥${plan.strictTotalCostCapCny}`,
    `- 最大总执行时间：${Math.round(plan.maxTotalDurationMs / 1000)}s`,
    '',
    '| 任务 | 类别 | 标题 | 预计输入 Token | 预计输出 Token | 预计请求 | 预计费用(¥) | 最大时长(ms) | 最坏情况费用(¥) | 严格单任务上限(¥) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...plan.tasks.map(
      (task) =>
        `| ${task.taskId} | ${task.category} | ${task.title.replace(/\|/g, '\\|')} | ${task.estimatedInputTokens} | ${task.estimatedOutputTokens} | ${task.estimatedRequests} | ${task.estimatedCostCny} | ${task.maxDurationMs} | ${task.worstCaseCostCny} | ${task.strictCostCapCny} |`,
    ),
    '',
    ...(plan.tasks.some((task) => typeof task.maxRequests === 'number')
      ? [
          '## 逐任务校准明细',
          '',
          '| 任务 | 预计/最大请求 | 工具后续预算 | 工具调用预算 | 验证/答复预留 | 最大输入/输出 Token | 预计缓存读/写/推理 | 预计费用拆分（输入+缓存读+缓存写+输出+推理）(¥) | 预计/最大耗时(ms) |',
          '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
          ...plan.tasks.map((task) => {
            const b = task.estimatedCostBreakdown
            return `| ${task.taskId} | ${task.estimatedRequests}/${task.maxRequests ?? '-'} | ${task.toolFollowupRequestBudget ?? '-'} | ${task.toolCallRequestBudget ?? '-'} | ${task.reservedVerificationRequests ?? '-'}/${task.reservedFinalAnswerRequests ?? '-'} | ${task.maxInputTokens}/${task.maxOutputTokens} | ${task.estimatedCacheReadTokens ?? '-'}/${task.estimatedCacheWriteTokens ?? '-'}/${task.estimatedReasoningTokens ?? '-'} | ${b ? `${b.inputCny}+${b.cacheReadCny}+${b.cacheWriteCny}+${b.outputCny}+${b.reasoningCny}=${b.totalCny}` : task.estimatedCostCny} | ${task.expectedDurationMs}/${task.maxDurationMs} |`
          }),
          '',
          ...plan.tasks
            .filter((task) => task.multiAgentBudget)
            .flatMap((task) => {
              const m = task.multiAgentBudget!
              return [
                `多 Agent 预算（${task.taskId}，父子共享）：父 ${m.parent.maxRequests} 请求 / ${m.parent.maxInputTokens} 输入 / ${m.parent.maxOutputTokens} 输出 / 上限 ¥${m.parent.strictCostCapCny}；子 ${m.children.count}×（每子 ${m.children.perChild.maxRequests} 请求 / ${m.children.perChild.maxInputTokens} 输入 / ${m.children.perChild.maxOutputTokens} 输出 / 上限 ¥${m.children.perChild.strictCostCapCny}）；合计上限 ¥${m.aggregate.strictCostCapCny}`,
                ...m.notes.map((note) => `- ${note}`),
                '',
              ]
            }),
        ]
      : []),
    '## 失败停止条件',
    '',
    ...plan.stopConditions.map((item) => `- ${item}`),
    '',
    '## 工具权限与数据范围',
    '',
    '- 所有任务在独立临时项目与独立 home 内运行；文件工具只获得该临时项目的 WorkspaceGrant。',
    '- 真实模式只复制目标渠道与目标模型到隔离 home，其他渠道/模型不会保留。',
    '- 不读取真实用户会话正文、不读取真实 API Key 明文、不触碰用户真实业务项目。',
    '- 真实调用必须显式授权：`NIOMA_EVAL_REAL_AUTHORIZED=1` + `--authorized` + `--confirm-budget <金额>`。',
    '',
  ]
  return lines.join('\n')
}

function realDisabledReason(options: ReturnType<typeof parseRound22Options>, preflight: PreflightReport): string | null {
  const failedChecks = preflight.checks.filter((item) => !item.passed)
  if (options.mode !== 'real-provider') return '当前不是 real-provider 模式（默认 dry-run）'
  if (!preflight.ok) {
    return `预检未通过：${failedChecks.map((item) => `${item.id}: ${item.detail}`).join('；') || options.errors.join('；') || '渠道/预算检查失败'}`
  }
  if (!options.authorized) return '缺少明确授权（需要 NIOMA_EVAL_REAL_AUTHORIZED=1、--authorized 与 --confirm-budget）'
  return null
}

async function main(
  args: readonly string[],
  runtimeDiagnostics: EvalRuntimeDiagnostics,
  recovery: RecoveryReport,
): Promise<void> {
  const options = parseRound22Options(args, process.env)
  const outDir = resolve(options.output)
  ensureDir(outDir)
  if (options.mode === 'offline-launch-check') {
    if (options.errors.length > 0) {
      console.error(`[round22] 离线启动验证参数错误：${options.errors.join('；')}`)
      process.exitCode = 2
      return
    }
    const taskId = options.tasks[0] ?? 'A1'
    const offlineResult = await runOfflineLaunchCheckOnce({
      outDir,
      taskId,
      runtimeDiagnostics,
      logger: (line) => console.log(line),
    })
    if (recovery.recovered.length > 0) {
      console.log(`[round22] 已恢复上次异常终止遗留的自有临时资源 ${recovery.recovered.length} 项`)
    }
    process.exitCode = offlineResult.exitCode
    return
  }
  const preflight = buildPreflight(options)
  const selection = selectRound22Tasks({
    mode: options.mode,
    tasks: options.tasks,
    firstBatchRequested: options.includeFirstBatch,
    runRehearsal: options.runRehearsal,
    tasksRequested: options.tasksRequested,
  })
  const selectedTasks: TaskDef[] = selection.tasks
  const target = preflight.target
  const plan = preflight.plan

  console.log(
    `[round22] 执行摘要：执行模式=${options.mode} 预算方案=${options.budgetProfile ?? 'default'} 真实调用=${preflight.realCallEnabled ? 'ENABLED' : 'DISABLED'} 授权=${options.authorized ? 'ENABLED' : 'DISABLED'} 预算确认=${options.confirmBudgetCny > 0 ? `¥${options.confirmBudgetCny}` : '未确认'} 预检=${preflight.ok ? 'OK' : 'CHECK'}`,
  )
  console.log(
    `[round22] 选中任务（${selection.source}，${selectedTasks.length} 项 × repeats ${options.repeats} = ${plan.plannedRuns} 次）：${selection.taskIds.join(',') || '无'}`,
  )
  console.log(
    `[round22] 渠道/模型：${target ? `${target.provider}/${target.modelId}（channelId=${target.channelId}，label=${target.channelLabel}）` : `未解析（${preflight.channel.targetErrors.join('；') || '未找到渠道'}）`}`,
  )
  console.log(`[round22] 计费依据：${preflight.pricingProvenance.status}（官方价格=${preflight.pricingProvenance.officialStatus}）`)
  console.log(
    `[round22] 预算计划：选中 ${plan.tasks.length} 项（${plan.taskIds.join(',') || '无'}）最坏预算 ¥${plan.totalWorstCaseCostCny} / 严格上限 ¥${plan.strictTotalCostCapCny}`,
  )
  for (const check of preflight.checks.filter((item) => !item.passed)) {
    console.error(`[round22] 预检失败 ${check.id}：${check.detail}`)
  }

  writeJson(join(outDir, 'preflight.json'), { options, preflight })
  writeJson(join(outDir, 'first-batch-plan.json'), plan)
  writeText(join(outDir, 'first-batch-plan.md'), renderPlanMarkdown(plan, preflight.channel, target, preflight.pricingProvenance))

  let exitCode = 0
  if (options.errors.length > 0) exitCode = 2

  if (args.includes('--self-test')) {
    console.log('[round22] 运行独立验收器自检（30 正向 + 负向样本）…')
    const validation = await runEvaluatorValidation()
    writeJson(join(outDir, 'evaluator-validation.json'), validation)
    writeText(join(outDir, 'evaluator-validation.md'), renderValidationMarkdown(validation))
    console.log(`[round22] 验收器自检：${validation.allPassed ? 'ALL PASS' : 'FAILURES'}（正向 ${validation.positive.passed}/${validation.positive.total}）`)
    if (!validation.allPassed) exitCode = 1
  }

  if (options.mode === 'dry-run' || options.mode === 'preflight') {
    const evaluations = await Promise.all(
      selectedTasks.map((task) =>
        evaluateTask(task, {
          workspaceDir: '',
          initialFiles: task.initialFiles,
          mode: 'dry-run',
          evidence: {
            taskId: task.id,
            mode: 'dry-run',
            runtimeStatus: 'not-run',
            finalText: '',
            toolCalls: [],
            requestBodies: [],
            usage: [],
            childDeliveries: [],
          },
          skipCommands: true,
        }),
      ),
    )
    const report = buildEvaluationReport({
      mode: options.mode,
      dataSource: 'none',
      evaluations,
      extras: {
        plannedTasks: plan.plannedRuns,
        budget: new BudgetController({ pricing: plan.pricing }, () => Date.now()).snapshot(),
        ...buildReportTargetExtras(preflight),
        requestStats: requestStatsForPreflight(preflight),
        runtimeDiagnostics,
        notes: [
          '这是 dry-run / preflight 报告：未启动任何任务、未调用任何模型；真实模型指标全部 NOT RUN。',
          `选中任务（${plan.taskSource}）：${plan.taskIds.join(',') || '无'}；最坏预算 ¥${plan.totalWorstCaseCostCny}，严格上限 ¥${plan.strictTotalCostCapCny}。`,
        ],
      },
    })
    writeJson(join(outDir, 'evaluation-report.json'), report)
    writeText(join(outDir, 'evaluation-report.md'), renderMarkdownReport(report))
    writeText(join(outDir, 'evaluation-report.html'), renderHtmlReport(report))
    console.log(`[round22] 已写入 dry-run 计划与报告：${outDir}`)
    if (!preflight.ok && options.mode !== 'real-provider') exitCode = Math.max(exitCode, 1)
    process.exitCode = exitCode
    return
  }

  if (options.mode === 'offline' || options.mode === 'mock-provider') {
    if (options.runRehearsal) {
      console.log('[round22] 开始真实 Electron 离线演练（Mock Provider，不调用付费模型）…')
      const taskScenarioResults: Array<{ result: Awaited<ReturnType<typeof runOfflineTaskScenario>>['result']; scenario: RehearsalScenarioResult }> = []
      for (const task of selectedTasks) {
        console.log(`[round22] 离线演练任务 ${task.id}…`)
        taskScenarioResults.push(await runOfflineTaskScenario(task.id))
      }
      const abort = await runUserAbortScenario()
      const budgetStop = await runBudgetStopScenario()
      const crashRecovery = await runCrashRecoveryScenario()
      const scenarios = [...taskScenarioResults.map((item) => item.scenario), abort, budgetStop, crashRecovery]
      const evaluations = taskScenarioResults.map((item) => item.result.evaluation!).filter(Boolean)
      // 汇总本次离线演练所有任务捕获到的 usage（仅 Mock Provider 数据）。
      const aggBudget = new BudgetController(
        { maxTasks: selectedTasks.length, maxConcurrency: 1, pricing: options.pricing },
        () => Date.now(),
      )
      for (const item of taskScenarioResults) {
        for (const record of item.result.evidence.usage) aggBudget.recordUsage(record)
      }
      const rawScenarios = {
        generatedAt: new Date().toISOString(),
        dataSource: 'mock-provider',
        realModelStatus: 'NOT RUN',
        scenarios,
        aggregateUsage: aggBudget.snapshot(),
        notes: [
          '离线演练使用本地 Mock Provider 驱动真实 Electron / Agent utilityProcess / 真实工具 / 独立验收器。',
          '这些结果验证评测工程链路与产品机制，不代表真实模型自主完成能力；真实模型指标为 NOT RUN。',
        ],
      }
      writeJson(join(outDir, 'offline-rehearsal.json'), rawScenarios)
      writeJson(join(outDir, 'scenarios.json'), scenarios)
      for (const item of taskScenarioResults) {
        writeJson(join(outDir, `task-${item.result.metadata.taskId}.json`), {
          evaluation: item.result.evaluation,
          metadata: item.result.metadata,
          evidenceSummary: {
            runtimeStatus: item.result.evidence.runtimeStatus,
            requestCount: item.result.metadata.requestCount,
            usage: item.result.evidence.usage,
            toolCalls: item.result.evidence.toolCalls.map((call) => ({ name: call.name, status: call.status })),
          },
        })
      }
      const notRunEvaluations = await Promise.all(
        ROUND22_TASKS.filter((task) => !evaluations.some((item) => item.taskId === task.id)).map((task) =>
          evaluateTask(task, {
            workspaceDir: '',
            initialFiles: task.initialFiles,
            mode: options.mode,
            skipCommands: true,
            evidence: {
              taskId: task.id,
              mode: options.mode,
              runtimeStatus: 'not-run',
              finalText: '',
              toolCalls: [],
              requestBodies: [],
              usage: [],
              childDeliveries: [],
            },
          }),
        ),
      )
      const report = buildEvaluationReport({
        mode: options.mode,
        dataSource: 'mock-provider',
        evaluations: [...evaluations, ...notRunEvaluations],
        extras: {
          plannedTasks: ROUND22_TASKS.length,
          target: null,
          pricingProvenance: null,
          taskSelection: {
            taskIds: plan.taskIds,
            source: plan.taskSource,
            repeats: options.repeats,
            plannedTasks: plan.plannedRuns,
          },
          requestStats: aggregateRequestStats(preflight, taskScenarioResults.map((item) => item.result)),
          runtimeDiagnostics,
          budget: aggBudget.snapshot(),
          comparison: buildComparisonSummary({
            model: options.model ?? null,
            dataSource: 'not-run',
            observationsByConfig: {},
          }),
          toolErrorCategories: evaluations.reduce<Record<string, number>>((acc, item) => {
            if (item.environmentFailure) acc['ENVIRONMENT'] = (acc['ENVIRONMENT'] ?? 0) + 1
            if (item.testTampering.length > 0) acc['TEST_TAMPER'] = (acc['TEST_TAMPER'] ?? 0) + 1
            if (item.forbiddenChanges.length > 0) acc['FORBIDDEN_CHANGE'] = (acc['FORBIDDEN_CHANGE'] ?? 0) + 1
            for (const call of item.commands) {
              if (call.exitCode !== 0) acc['TOOL_COMMAND_ERROR'] = (acc['TOOL_COMMAND_ERROR'] ?? 0) + 1
            }
            return acc
          }, {}),
          recovery: {
            attempted: evaluations.filter((item) => item.status === 'failed' || item.status === 'partially-completed').length,
            recovered: evaluations.filter((item) => item.completed).length,
            rate:
              evaluations.filter((item) => item.status === 'failed' || item.status === 'partially-completed').length > 0
                ? 0
                : 1,
          },
          humanInterventions: 0,
          notes: [
            '真实 Electron 离线演练（Mock Provider）：仅验证产品链路、工具执行、验收器与预算机制。',
            `演练场景：正常任务 ${selectedTasks.length} 个 + 用户中止 + 预算耗尽 + 进程崩溃恢复，共 ${scenarios.length} 个场景。`,
          ],
          rawRehearsal: rawScenarios,
        },
      })
      writeJson(join(outDir, 'evaluation-report.json'), report)
      writeText(join(outDir, 'evaluation-report.md'), renderMarkdownReport(report))
      writeText(join(outDir, 'evaluation-report.html'), renderHtmlReport(report))
      writeText(
        join(outDir, 'offline-rehearsal.md'),
        [
          '# 真实 Electron 离线演练报告（Mock Provider）',
          '',
          `- 生成时间：${rawScenarios.generatedAt}`,
          '- **数据来源：Mock Provider（非真实模型能力）**',
          '- **真实模型指标：NOT RUN**',
          '',
          '| 场景 | 结果 | 关键检查 |',
          '| --- | --- | --- |',
          ...scenarios.map(
            (scenario) =>
              `| ${scenario.id}（${scenario.title.replace(/\|/g, '\\|')}） | ${scenario.passed ? 'PASS' : 'FAIL'} | ${scenario.checks.map((check) => `${check.passed ? '✓' : '✗'} ${check.id}: ${check.detail.replace(/\|/g, '\\|')}`).join('；')} |`,
          ),
          '',
          '> 离线演练不调用真实模型；所有 Token/费用字段来自 Mock Provider 响应的 usage 与本地价格估算。',
          '',
        ].join('\n'),
      )
      const failed = scenarios.filter((item) => !item.passed)
      console.log(`[round22] 离线演练：${failed.length === 0 ? 'ALL PASS' : `${failed.length} FAILED`} → ${outDir}`)
      if (failed.length > 0) exitCode = 1
      process.exitCode = exitCode
      return
    }

    const budget = new BudgetController(
      {
        maxTasks: selectedTasks.length * options.repeats,
        maxConcurrency: options.maxConcurrency,
        ...(options.maxRequests ? { maxRequests: options.maxRequests } : {}),
        maxTokensPerTask: { input: 200_000, output: 30_000, total: 230_000 },
        maxDurationMs: 30 * 60_000,
        maxRetries: 0,
        pricing: options.pricing,
      },
      () => Date.now(),
    )
    const results = await runTaskBatch({
      mode: options.mode,
      tasks: selectedTasks,
      repeats: options.repeats,
      pricing: options.pricing,
      budget,
      evidenceDir: outDir,
      ...(options.model ? { model: options.model } : {}),
      logger: (line) => console.log(line),
    })
    const evaluations = results.map((item) => item.evaluation!).filter(Boolean)
    const report = buildEvaluationReport({
      mode: options.mode,
      dataSource: 'offline',
      evaluations,
      extras: {
        plannedTasks: plan.plannedRuns,
        budget: budget.snapshot(),
        target: null,
        pricingProvenance: null,
        taskSelection: {
          taskIds: plan.taskIds,
          source: plan.taskSource,
          repeats: options.repeats,
          plannedTasks: plan.plannedRuns,
        },
        requestStats: aggregateRequestStats(preflight, results),
        runtimeDiagnostics,
        notes: ['offline / mock-provider 模式不调用真实模型；真实模型指标为 NOT RUN。'],
      },
    })
    writeJson(join(outDir, 'evaluation-report.json'), report)
    writeText(join(outDir, 'evaluation-report.md'), renderMarkdownReport(report))
    writeText(join(outDir, 'evaluation-report.html'), renderHtmlReport(report))
    for (const result of results) {
      writeJson(join(outDir, `task-${result.metadata.taskId}.json`), {
        evaluation: result.evaluation,
        metadata: result.metadata,
        evidenceSummary: {
          runtimeStatus: result.evidence.runtimeStatus,
          requestCount: result.metadata.requestCount,
          usage: result.evidence.usage,
        },
      })
    }
    const failed = evaluations.filter((item) => !item.completed && item.status !== 'not-run')
    console.log(`[round22] 离线执行完成：${evaluations.length} 项，失败 ${failed.length} 项`)
    if (failed.length > 0) exitCode = 1
    process.exitCode = exitCode
    return
  }

  if (options.mode === 'real-provider') {
    const disabled = realDisabledReason(options, preflight)
    if (disabled) {
      const report = buildEvaluationReport({
        mode: 'real-provider',
        dataSource: 'none',
        evaluations: await Promise.all(
          selectedTasks.map((task) =>
            evaluateTask(task, {
              workspaceDir: '',
              initialFiles: task.initialFiles,
              mode: 'real-provider',
              skipCommands: true,
              evidence: {
                taskId: task.id,
                mode: 'real-provider',
                runtimeStatus: 'not-run',
                finalText: '',
                toolCalls: [],
                requestBodies: [],
                usage: [],
                childDeliveries: [],
                environmentError: disabled,
              },
            }),
          ),
        ),
        extras: {
          plannedTasks: plan.plannedRuns,
          ...buildReportTargetExtras(preflight),
          requestStats: requestStatsForPreflight(preflight),
          runtimeDiagnostics,
          notes: [`真实调用未启用：${disabled}`],
        },
      })
      writeJson(join(outDir, 'real-model-preflight.json'), { preflight, disabled, options, report })
      writeText(join(outDir, 'real-model-preflight.md'), renderMarkdownReport(report))
      console.error(`[round22] 真实模型调用已阻止：${disabled}`)
      // 预检/参数/授权/预算失败都必须以非零退出码结束，避免调用方误判为成功。
      process.exitCode = options.errors.length > 0 ? 2 : 1
      return
    }
    // 正常 real-provider 路径（仅在明确授权与预算确认后进入）。
    // 真实模型调用前先做隔离项目工具能力预检：不接触真实项目、不访问 Provider、不消耗额度。
    console.log('[round22] 真实调用前工具能力预检（隔离项目 + 真实 Nioma 工具链，真实模型请求=0）…')
    const toolPreflight = await runToolCapabilityPreflight()
    writeJson(join(outDir, 'tool-capability-preflight.json'), toolPreflight)
    writeText(join(outDir, 'tool-capability-preflight.md'), renderToolCapabilityPreflightMarkdown(toolPreflight))
    if (toolPreflightBlocksRealProvider(toolPreflight).blocked) {
      const blocker = toolPreflight.blocker
      const reason =
        toolPreflightBlocksRealProvider(toolPreflight).reason ??
        `工具能力预检失败：${toolPreflight.failedChecks.join(', ')}`
      const failureDiagnosis = buildExecutionFailureReport({
        mode: 'real-provider',
        taskIds: plan.taskIds,
        runtimeDiagnostics,
        failureStage: 'tool-preflight',
        errorCategory: 'tool-capability',
        error: `工具能力预检阻断：${reason}`,
        modelRequestStarted: false,
        realModelRequests: 0,
        upstreamRequests: 0,
        tokenAndBudget: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          settlementStatus: 'not-started',
          reservedCny: 0,
          settledCny: 0,
          providerMeteredCostCny: 'UNKNOWN',
          localEstimatedCostCny: 0,
          budgetRejections: 0,
        },
        cleanupReports: [],
        toolFailures: toolPreflight.checks
          .filter((check) => !check.passed)
          .map((check) => ({
            toolName: check.tool,
            ...(check.errorCode ? { errorCode: check.errorCode } : {}),
            exitCode: check.exitCode ?? null,
            errorSummary: check.detail,
            failureAttribution:
              check.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX' ? 'host-environment' : 'unknown',
          })),
        residualResources: toolPreflight.cleanup.residualPaths,
        residualContainsCredentials: false,
        notes: [
          `工具能力预检阻断：${blocker?.classification ?? 'tool-unavailable'}（责任：${blocker?.responsibility ?? 'UNKNOWN'}）；付费 Provider 未被访问，真实模型请求=0`,
          ...toolPreflight.failedChecks.map((item) => `预检失败项：${item}`),
        ],
      })
      writeFailureReportArtifacts(outDir, failureDiagnosis)
      console.error(`[round22] 工具能力预检未通过，已在访问付费 Provider 前终止：${reason}`)
      process.exitCode = 1
      return
    }
    const tasks = selectedTasks
    if (!target) {
      throw new Error('真实模式缺少统一的渠道/模型解析结果，拒绝执行')
    }
    // 总限额直接取自已包含 repeats 的 plan（不重复乘 repeats）；单任务独立限额按任务 id 下发。
    const officialPricing = preflight.pricingProvenance.official
    const opencodeSubscription = /subscription/i.test(officialPricing?.billingMode ?? '')
    const billing = {
      mode: opencodeSubscription ? ('subscription' as const) : ('auto' as const),
      ...(officialPricing && Number.isFinite(officialPricing.fxUsdToCny) && officialPricing.fxUsdToCny > 0
        ? {
            fxUsdToCny: officialPricing.fxUsdToCny,
            fxSource: `${officialPricing.fxAssumption}（预检已核实价目表显式配置）`,
          }
        : {}),
    }
    const budget = new BudgetController(
      { ...buildRealBudgetLimits(plan, options), billing },
      () => Date.now(),
    )
    let results: TaskExecutionResult[] = []
    let batchError: unknown
    try {
      results = await runTaskBatch({
        mode: 'real-provider',
        tasks,
        repeats: options.repeats,
        pricing: options.pricing,
        budget,
        target,
        model: target.modelId,
        logger: (line) => console.log(line),
        diagnosticsDir: outDir,
        evidenceDir: outDir,
      })
    } catch (error) {
      batchError = error
      const classification = classifyExecutionError(error)
      console.error(`[round22] 真实评测执行异常（${classification.stage}/${classification.category}）：${classification.summary}`)
    }
    const cleanupReportsForFatal = (await disposeAllActiveScopes()) as CleanupReport[]
    const owned = activeOwnedEntries().map((entry) => entry.path).filter((path) => existsSync(path))
    let failureDiagnosis: ExecutionFailureReport | null = null
    if (batchError) {
      failureDiagnosis = buildExecutionFailureReport({
        mode: 'real-provider',
        taskIds: plan.taskIds,
        runtimeDiagnostics,
        error: batchError,
        modelRequestStarted: 'UNKNOWN',
        realModelRequests: 'UNKNOWN',
        upstreamRequests: 'UNKNOWN',
        tokenAndBudget: tokenBudgetFromSnapshot(budget, {
          budgetRejections: aggregateRequestStats(preflight, results).budgetRejections,
        }),
        cleanupReports: cleanupReportsForFatal,
        toolFailures: collectToolFailuresFromEvaluations(
          results.map((item) => item.evaluation).filter((item): item is NonNullable<typeof item> => Boolean(item)),
        ),
        residualResources: owned,
        residualContainsCredentials: owned.length > 0 ? 'UNKNOWN' : false,
        notes: ['批任务执行异常；未伪造完成结果。'],
      })
    }
    for (const result of results) {
      if (result.metadata.channelId && result.metadata.channelId !== target.channelId) {
        batchError = new Error(
          `执行渠道与预检不一致：执行=${result.metadata.channelId}，预检=${target.channelId}（任务 ${result.metadata.taskId}）`,
        )
      }
      if (result.metadata.modelId && result.metadata.modelId !== target.modelId) {
        batchError = new Error(
          `执行模型与预检不一致：执行=${result.metadata.modelId}，预检=${target.modelId}（任务 ${result.metadata.taskId}）`,
        )
      }
    }
    const evaluated = results.map((item) => item.evaluation).filter((item): item is NonNullable<typeof item> => Boolean(item))
    const startupFailed = results.filter((item) => item.metadata.failure)
    const cleanupFailures = results.flatMap((item) => item.metadata.lifecycle?.cleanup.failures ?? [])
    const residualResources = [
      ...new Set(results.flatMap((item) => item.metadata.lifecycle?.residualResources ?? [])),
    ]
    if (!failureDiagnosis && (startupFailed.length > 0 || cleanupFailures.length > 0 || residualResources.length > 0)) {
      const first = startupFailed[0]
      const stage: FailureStage =
        first?.metadata.failure?.stage ??
        (cleanupFailures.length > 0 || residualResources.length > 0 ? 'cleanup' : 'unknown')
      const error =
        batchError ??
        new Error(
          first?.metadata.failure?.summary ??
            (cleanupFailures.length > 0
              ? `资源清理失败：${cleanupFailures.join('；')}`
              : `发现残留资源：${residualResources.join(', ')}`),
        )
      const firstStats = first?.metadata.requestStats
      const aggregate = aggregateRequestStats(preflight, results)
      const hasStartedModel =
        aggregate.receivedRequests > 0
          ? true
          : results.some((item) => item.evidence.modelRequestStarted === true)
            ? true
            : results.some((item) => item.evidence.modelRequestStarted === 'UNKNOWN')
              ? 'UNKNOWN'
              : false
      failureDiagnosis = buildExecutionFailureReport({
        mode: 'real-provider',
        taskIds: plan.taskIds,
        runtimeDiagnostics,
        failureStage: stage,
        ...(first?.metadata.failure?.category ? { errorCategory: first.metadata.failure.category } : {}),
        ...(first?.evaluation?.failureClassification
          ? { failureClassification: first.evaluation.failureClassification }
          : {}),
        ...(first?.evaluation?.budgetAborted !== undefined
          ? { budgetAborted: first.evaluation.budgetAborted }
          : {}),
        ...(first?.evaluation?.countsAsValidCapabilitySample !== undefined
          ? { countsAsValidCapabilitySample: first.evaluation.countsAsValidCapabilitySample }
          : {}),
        error,
        modelRequestStarted: hasStartedModel,
        realModelRequests: aggregate.receivedRequests,
        upstreamRequests:
          firstStats?.upstreamRequests !== undefined ? aggregate.upstreamRequests : results.length > 0 ? aggregate.upstreamRequests : 'UNKNOWN',
        tokenAndBudget: tokenBudgetFromSnapshot(budget, {
          budgetRejections: aggregate.budgetRejections,
        }),
        cleanupReports: results.map((item) => item.metadata.lifecycle?.cleanup ?? null),
        toolFailures: collectToolFailuresFromEvaluations(evaluated),
        residualResources,
        residualContainsCredentials: residualResources.length > 0 ? 'UNKNOWN' : false,
        notes: [
          `真实执行目标：channelId=${target.channelId}；provider=${target.provider}；modelId=${target.modelId}`,
          `选中任务（${plan.taskSource}）：${plan.taskIds.join(',')}`,
        ],
      })
    }
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: evaluated.length > 0 ? 'real-model' : 'none',
      evaluations: evaluated,
      extras: {
        plannedTasks: plan.plannedRuns,
        budget: budget.snapshot(),
        ...buildReportTargetExtras(preflight),
        requestStats: aggregateRequestStats(preflight, results),
        runtimeDiagnostics,
        ...(failureDiagnosis ? { failureDiagnosis } : {}),
        notes: [
          `真实执行目标：channelId=${target.channelId}；provider=${target.provider}；modelId=${target.modelId}`,
          `选中任务（${plan.taskSource}）：${plan.taskIds.join(',')}`,
          ...(failureDiagnosis ? [`失败诊断：${failureDiagnosis.failureStage}/${failureDiagnosis.errorCategory}（已脱敏）`] : []),
        ],
      },
    })
    let reportWriteError: unknown
    try {
      writeJson(join(outDir, 'evaluation-report.json'), report)
      writeText(join(outDir, 'evaluation-report.md'), renderMarkdownReport(report))
      writeText(join(outDir, 'evaluation-report.html'), renderHtmlReport(report))
      for (const result of results) {
        writeJson(join(outDir, `task-${result.metadata.taskId}.json`), {
          evaluation: result.evaluation,
          metadata: result.metadata,
          evidenceSummary: {
            runtimeStatus: result.evidence.runtimeStatus,
            requestCount: result.metadata.requestCount,
            modelCallsBlocked: result.metadata.modelCallsBlocked,
            channelId: result.metadata.channelId ?? null,
            modelId: result.metadata.modelId ?? null,
            usage: result.evidence.usage,
            requestDiagnostics: result.evidence.requestDiagnostics ?? [],
            contextComposition: result.evidence.contextComposition ?? null,
            toolExecutionEvidence: result.evidence.toolExecutionEvidence ?? null,
            failureClassification: result.evaluation?.failureClassification ?? null,
            countsAsValidCapabilitySample: result.evaluation?.countsAsValidCapabilitySample ?? null,
            budgetAborted: result.evaluation?.budgetAborted ?? null,
            toolCalls: result.evidence.toolCalls,
            failureStage: result.metadata.failure?.stage ?? null,
            errorCategory: result.metadata.failure?.category ?? null,
            budgetStopCode: result.evidence.budgetStopCode ?? null,
            budgetStopReason: result.evidence.budgetStopReason ?? null,
            hostDeliverableCount: result.evaluation?.deliverablesHostCount ?? null,
            finalAnswerNormalTermination: result.evaluation?.finalAnswerNormalTermination ?? null,
            lastAssistant: result.evidence.lastAssistant ?? null,
            finalAnswerSummary: result.evidence.finalText
              ? redactErrorSummary(result.evidence.finalText, 600)
              : null,
            finalMessagePersisted: result.evidence.finalMessagePersisted ?? null,
            agentSelfVerificationOutcome: result.evaluation?.agentSelfVerificationOutcome ?? null,
            verificationEvidence: result.evaluation?.verificationEvidence ?? null,
            terminationClassification: result.evaluation?.terminationClassification ?? null,
            terminationEvidenceBasis: result.evaluation?.terminationEvidenceBasis ?? [],
            modelNormalTermination: result.evaluation?.modelNormalTermination ?? null,
            toolCallCounts: result.evaluation?.toolCallCounts ?? null,
            childDeliveries: result.evidence.childDeliveries,
            multiAgentSummary: result.evaluation?.multiAgentSummary ?? null,
          },
        })
      }
      if (failureDiagnosis) {
        const writeResult = writeFailureReportArtifacts(outDir, failureDiagnosis)
        if (!writeResult.ok) {
          for (const message of writeResult.errors) console.error(`[round22] ${message}`)
        }
      }
    } catch (error) {
      reportWriteError = error
      console.error(
        `[round22] 报告写入失败：${error instanceof Error ? error.message : String(error)}`,
      )
      if (!failureDiagnosis) {
        failureDiagnosis = buildExecutionFailureReport({
          mode: 'real-provider',
          taskIds: plan.taskIds,
          runtimeDiagnostics,
          failureStage: 'report-write',
          errorCategory: 'report-write',
          error: `报告写入失败：${error instanceof Error ? error.message : String(error)}`,
          modelRequestStarted: results.some((item) => item.metadata.requestCount > 0),
          realModelRequests: results.reduce((sum, item) => sum + item.metadata.requestCount, 0),
          upstreamRequests: results.reduce(
            (sum, item) => sum + (item.metadata.requestStats?.upstreamRequests ?? 0),
            0,
          ),
          tokenAndBudget: tokenBudgetFromSnapshot(budget, {
            budgetRejections: aggregateRequestStats(preflight, results).budgetRejections,
          }),
          cleanupReports: results.map((item) => item.metadata.lifecycle?.cleanup ?? null),
          toolFailures: collectToolFailuresFromEvaluations(evaluated),
          residualResources,
          residualContainsCredentials: residualResources.length > 0 ? 'UNKNOWN' : false,
        })
      }
      writeFailureReportArtifacts(outDir, failureDiagnosis)
    }
    const failedSummary =
      report.summary.failed > 0 ||
      report.summary.startupFailureTasks > 0 ||
      Boolean(batchError) ||
      Boolean(failureDiagnosis) ||
      reportWriteError !== undefined
    process.exitCode = failedSummary ? 1 : 0
  }
}

function parseCliOutputDir(args: readonly string[]): string {
  const index = args.indexOf('--output')
  const value = index >= 0 ? args[index + 1] : undefined
  return resolve(value && !value.startsWith('--') ? value : '../Nioma-doc/research/agent-eval/round22/raw')
}

function parseCliMeta(args: readonly string[]): { mode: string; taskIds: string[] } {
  try {
    const options = parseRound22Options(args, process.env)
    return { mode: options.mode, taskIds: options.tasks.length > 0 ? options.tasks : ['A1'] }
  } catch {
    return { mode: 'unknown', taskIds: [] }
  }
}

/** 统一评测入口：运行时守卫 + 残留恢复 + 异常/信号清理与脱敏失败报告。 */
export async function runEvalCli(args: readonly string[]): Promise<void> {
  const runtimeDiagnostics = collectEvalRuntimeDiagnostics()
  const recovery = recoverStaleResiduals()
  if (recovery.recovered.length > 0) {
    console.log(`[round22] 已恢复上次异常终止遗留的自有临时资源：${recovery.recovered.length} 项`)
  }
  if (!recovery.ok) {
    console.error(`[round22] 残留恢复存在失败：${recovery.failures.join('；')}`)
  }
  const outDir = parseCliOutputDir(args)
  const meta = parseCliMeta(args)
  let terminating = false

  const fatal = async (error: unknown, exitCode: number, stage?: FailureStage): Promise<void> => {
    if (terminating) return
    terminating = true
    try {
      const cleanupReports = await disposeAllActiveScopes()
      const ownedEntries = activeOwnedEntries()
      const residualResources = ownedEntries.map((entry) => entry.path).filter((path) => existsSync(path))
      const residualContainsCredentials =
        residualResources.length === 0
          ? false
          : ownedEntries.some((entry) => entry.containsCredentials && residualResources.includes(entry.path))
            ? true
            : 'UNKNOWN'
      const diag = collectEvalRuntimeDiagnostics()
      const report = buildExecutionFailureReport({
        mode: meta.mode,
        taskIds: meta.taskIds,
        runtimeDiagnostics: diag,
        ...(stage ? { failureStage: stage } : {}),
        error,
        modelRequestStarted: 'UNKNOWN',
        realModelRequests: 'UNKNOWN',
        upstreamRequests: 'UNKNOWN',
        tokenAndBudget: {
          inputTokens: 'UNKNOWN',
          outputTokens: 'UNKNOWN',
          cacheReadTokens: 'UNKNOWN',
          cacheWriteTokens: 'UNKNOWN',
          reasoningTokens: 'UNKNOWN',
          settlementStatus: 'UNKNOWN',
          reservedCny: 'UNKNOWN',
          settledCny: 'UNKNOWN',
          providerMeteredCostCny: 'UNKNOWN',
          localEstimatedCostCny: 'UNKNOWN',
          budgetRejections: 'UNKNOWN',
        } satisfies FailureTokenBudgetStatus,
        cleanupReports,
        residualResources,
        residualContainsCredentials,
        notes: ['进程级异常/信号触发的兜底清理与失败报告；计量未知值使用 UNKNOWN。'],
      })
      const wrote = writeFailureReportArtifacts(outDir, report)
      if (!wrote.ok) {
        for (const message of wrote.errors) console.error(`[round22] ${message}`)
      }
      console.error(`[round22] 已写入结构化失败报告：${join(outDir, 'failure-diagnosis.json')}`)
      process.exitCode = exitCode
    } catch (reportError) {
      console.error(
        `[round22] 生成失败报告时异常：${reportError instanceof Error ? reportError.message : String(reportError)}`,
      )
      process.exitCode = exitCode
    }
    if (exitCode !== 1 || terminating) {
      // 信号/未捕获异常必须终止后续执行。
      if (process.exitCode !== 0) process.exit(process.exitCode)
    }
  }

  const onSignal = (signal: NodeJS.Signals): void => {
    const exitCode = signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 129
    void fatal(new Error(`评测进程收到退出信号 ${signal}`), exitCode, 'task-cancelled')
  }
  const onUncaught = (error: unknown): void => {
    void fatal(error, 1)
  }
  const onReject = (reason: unknown): void => {
    void fatal(reason, 1)
  }
  const onExit = (): void => {
    const reports = disposeAllActiveScopesSync()
    for (const report of reports) {
      if (!report.ok) {
        console.error(`[round22] 退出兜底清理失败：${report.failures.join('；')}`)
      }
    }
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
  process.on('SIGHUP', onSignal)
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onReject)
  process.on('exit', onExit)
  try {
    await main(args, runtimeDiagnostics, recovery)
  } catch (error) {
    console.error('[round22] 执行失败：', error)
    await fatal(error, 1)
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    process.removeListener('SIGHUP', onSignal)
    process.removeListener('uncaughtException', onUncaught)
    process.removeListener('unhandledRejection', onReject)
    process.removeListener('exit', onExit)
    const leftovers = await disposeAllActiveScopes()
    for (const report of leftovers) {
      if (!report.ok) console.error(`[round22] 收尾清理失败：${report.failures.join('；')}`)
    }
  }
}
