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
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROUND22_TASKS } from './lib/agent-eval/round22/catalog'
import {
  buildPreflight,
  buildRealBudgetLimits,
  buildReportTargetExtras,
  parseRound22Options,
  type FirstBatchPlan,
  type PreflightReport,
} from './lib/agent-eval/round22/preflight'
import { selectRound22Tasks } from './lib/agent-eval/round22/selection'
import { resolveEvalEndpointBaseUrl } from './lib/agent-eval/round22/target'
import type { PricingProvenance } from './lib/agent-eval/round22/pricing'
import { BudgetController } from './lib/agent-eval/round22/budget'
import { runTaskBatch, type TaskExecutionResult } from './lib/agent-eval/round22/runner'
import {
  runBudgetStopScenario,
  runCrashRecoveryScenario,
  runOfflineTaskScenario,
  runUserAbortScenario,
  type RehearsalScenarioResult,
} from './lib/agent-eval/round22/rehearsal'
import { runEvaluatorValidation, renderValidationMarkdown } from './lib/agent-eval/round22/selftest'
import {
  buildEvaluationReport,
  renderHtmlReport,
  renderMarkdownReport,
  type ReportDataSource,
  type ReportRequestStats,
} from './lib/agent-eval/round22/report'
import { buildComparisonSummary } from './lib/agent-eval/round22/comparison'
import { evaluateTask } from './lib/agent-eval/round22/evaluator'
import type { TaskDef } from './lib/agent-eval/round22/types'

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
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

async function main(): Promise<void> {
  const options = parseRound22Options(process.argv.slice(2), process.env)
  const outDir = resolve(options.output)
  ensureDir(outDir)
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
    `[round22] 模式=${options.mode} 预检=${preflight.ok ? 'OK' : 'CHECK'} 真实调用=${preflight.realCallEnabled ? 'ENABLED' : 'DISABLED'}`,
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

  if (process.argv.includes('--self-test')) {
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
          notes: [`真实调用未启用：${disabled}`],
        },
      })
      writeJson(join(outDir, 'real-model-preflight.json'), { preflight, disabled, options, report })
      writeText(join(outDir, 'real-model-preflight.md'), renderMarkdownReport(report))
      console.error(`[round22] 真实模型调用已阻止：${disabled}`)
      process.exitCode = options.errors.length > 0 ? 2 : 0
      return
    }
    // 正常 real-provider 路径（仅在明确授权与预算确认后进入）。
    const tasks = selectedTasks
    if (!target) {
      throw new Error('真实模式缺少统一的渠道/模型解析结果，拒绝执行')
    }
    // 总限额直接取自已包含 repeats 的 plan（不重复乘 repeats）；单任务独立限额按任务 id 下发。
    const budget = new BudgetController(buildRealBudgetLimits(plan, options), () => Date.now())
    const results = await runTaskBatch({
      mode: 'real-provider',
      tasks,
      repeats: options.repeats,
      pricing: options.pricing,
      budget,
      target,
      model: target.modelId,
      logger: (line) => console.log(line),
    })
    for (const result of results) {
      if (result.metadata.channelId && result.metadata.channelId !== target.channelId) {
        throw new Error(
          `执行渠道与预检不一致：执行=${result.metadata.channelId}，预检=${target.channelId}（任务 ${result.metadata.taskId}）`,
        )
      }
      if (result.metadata.modelId && result.metadata.modelId !== target.modelId) {
        throw new Error(
          `执行模型与预检不一致：执行=${result.metadata.modelId}，预检=${target.modelId}（任务 ${result.metadata.taskId}）`,
        )
      }
    }
    const evaluations = results.map((item) => item.evaluation!).filter(Boolean)
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations,
      extras: {
        plannedTasks: plan.plannedRuns,
        budget: budget.snapshot(),
        ...buildReportTargetExtras(preflight),
        requestStats: aggregateRequestStats(preflight, results),
        notes: [
          `真实执行目标：channelId=${target.channelId}；provider=${target.provider}；modelId=${target.modelId}`,
          `选中任务（${plan.taskSource}）：${plan.taskIds.join(',')}`,
        ],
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
          modelCallsBlocked: result.metadata.modelCallsBlocked,
          channelId: result.metadata.channelId ?? null,
          modelId: result.metadata.modelId ?? null,
          usage: result.evidence.usage,
        },
      })
    }
    process.exitCode = report.summary.failed > 0 ? 1 : 0
  }
}

main().catch((error) => {
  console.error('[round22] 执行失败：', error)
  process.exitCode = 1
})
