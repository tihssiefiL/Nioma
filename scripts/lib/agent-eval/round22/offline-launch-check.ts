/**
 * Round 22.2 第三阶段：真实评测执行链路的离线启动验证（offline-launch-check）。
 *
 * 复用真实评测的全部组件：统一运行时/入口、Electron 启动、隔离 home、
 * 合成渠道与模型解析、Recording Proxy、Pi SDK 初始化、零重试策略、
 * Agent 执行链路、独立验收器与资源清理；仅将最终上游替换为本机 Mock Provider。
 *
 * 绝不访问真实付费渠道，绝不复制真实用户凭据；合成凭据仅写入隔离临时目录，
 * 结束后必须删除并在报告中记录残留检查结果。
 */
import { createCipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ResourceScope, type CleanupReport } from '../resource-lifecycle'
import { EvalRunRegistry, recoverStaleResiduals } from './residual-registry'
import {
  buildExecutionFailureReport,
  classifyExecutionError,
  writeFailureReportArtifacts,
  type ExecutionFailureReport,
  type FailureStage,
  type FailureTokenBudgetStatus,
} from './diagnostics'
import { collectEvalRuntimeDiagnostics, type EvalRuntimeDiagnostics } from './runtime-env'
import { parseRound22Options, buildPreflight, buildRealBudgetLimits, buildReportTargetExtras, DEFAULT_PRICING, type Round22CliOptions } from './preflight'
import { selectRound22Tasks } from './selection'
import { getTask } from './catalog'
import { BudgetController } from './budget'
import { runTaskBatch, type TaskExecutionResult } from './runner'
import {
  buildEvaluationReport,
  renderHtmlReport,
  renderMarkdownReport,
  type ReportRequestStats,
} from './report'
import { evaluateTask } from './evaluator'
import type { TaskDef, TaskEvaluation } from './types'
import { collectTaskToolFailures } from './tool-failure-evidence'
import type { ToolCapabilityPreflightResult } from './tool-capability-preflight'
import type { MockResponder } from '../types'

export const SYNTHETIC_CHANNEL_ID = 'offline-launch-check-channel'
export const SYNTHETIC_MODEL_ID = 'offline-launch-check-model'

export interface SyntheticCredentialSourceOptions {
  prefix?: string
  secretValue?: string
  scope?: ResourceScope
  registry?: EvalRunRegistry
}

export interface SyntheticCredentialSource {
  home: string
  channelId: string
  modelId: string
  provider: string
  /** 仅供本地合成测试断言，绝不写入任何报告或日志。 */
  fakeSecret: string
  paths: { channels: string; secrets: string; masterKey: string }
  cleanup(): void
}

function legacyEncrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join('.')
}

/** 创建只包含合成渠道与假凭据的来源 home（绝不读取真实用户目录）。 */
export function createSyntheticCredentialSource(
  options: SyntheticCredentialSourceOptions = {},
): SyntheticCredentialSource {
  const prefix = options.prefix ?? 'offline-launch-check'
  const home = mkdtempSync(join(tmpdir(), `nioma-${prefix}-cred-source-`))
  chmodSync(home, 0o700)
  const registry = options.registry
  const scope = options.scope
  if (registry) registry.track(home, { kind: 'synthetic-credential-source', containsCredentials: true })
  const cleanup = (): void => {
    rmSync(home, { recursive: true, force: true })
    registry?.untrack(home)
  }
  if (scope) scope.register('synthetic-credential-source', 'synthetic-credential-source', cleanup)
  const fakeSecret = options.secretValue ?? `offline-launch-check-fake-${randomBytes(12).toString('hex')}`
  const now = Date.now()
  const channelsPath = join(home, 'channels.json')
  const secretsPath = join(home, 'secrets.json')
  const masterKeyPath = join(home, 'master.key')
  writeFileSync(
    channelsPath,
    JSON.stringify(
      [
        {
          id: SYNTHETIC_CHANNEL_ID,
          provider: 'openai-compatible',
          label: 'Offline Launch Check (Synthetic)',
          baseUrl: 'https://offline-launch-check.invalid/v1',
          models: [SYNTHETIC_MODEL_ID],
          createdAt: now,
          updatedAt: now,
        },
      ],
      null,
      2,
    ),
    { encoding: 'utf8', mode: 0o600 },
  )
  const masterKey = randomBytes(32)
  writeFileSync(masterKeyPath, masterKey, { mode: 0o600 })
  writeFileSync(
    secretsPath,
    JSON.stringify({ [SYNTHETIC_CHANNEL_ID]: legacyEncrypt(masterKey, fakeSecret) }, null, 2),
    { encoding: 'utf8', mode: 0o600 },
  )
  for (const file of [channelsPath, secretsPath, masterKeyPath]) {
    try {
      chmodSync(file, 0o600)
    } catch {
      // 某些文件系统不支持 chmod。
    }
  }
  return {
    home,
    channelId: SYNTHETIC_CHANNEL_ID,
    modelId: SYNTHETIC_MODEL_ID,
    provider: 'openai-compatible',
    fakeSecret,
    paths: { channels: channelsPath, secrets: secretsPath, masterKey: masterKeyPath },
    cleanup,
  }
}

export interface OfflineLaunchCheckOptions {
  outDir: string
  taskId?: string
  secretValue?: string
  runtimeDiagnostics?: EvalRuntimeDiagnostics
  logger?: (line: string) => void
  electronLauncher?: Parameters<typeof runTaskBatch>[0]['electronLauncher']
  evaluateImpl?: Parameters<typeof runTaskBatch>[0]['evaluateImpl']
  /** 测试注入：跳过真实报告文件写入。 */
  skipReportWrite?: boolean
  /** 测试注入：替换报告写入实现（用于报告写入失败回归）。 */
  reportWriters?: { writeFile?: (path: string, content: string) => void }
  /** 自定义 Mock 响应器（用于第六阶段完整场景离线复现等专项演练）。 */
  responderFactory?: (budget: BudgetController, taskId: string) => MockResponder
  /** 真实执行前工具能力预检结果；提供时额外强制检查 Bash 真实执行成功。 */
  toolPreflight?: ToolCapabilityPreflightResult
  /** 合成凭据临时目录前缀（默认 offline-launch-check；并发测试可用独立前缀避免互相干扰）。 */
  syntheticCredentialPrefix?: string
}

export interface OfflineLaunchCheckCheck {
  id: string
  passed: boolean
  detail: string
}

export interface OfflineLaunchCheckResult {
  ok: boolean
  exitCode: number
  taskId: string
  outDir: string
  reportWritten: boolean
  checks: OfflineLaunchCheckCheck[]
  evaluation: TaskEvaluation | null
  taskResult: TaskExecutionResult | null
  cleanup: CleanupReport | null
  residualResources: string[]
  residualContainsCredentials: boolean | 'UNKNOWN'
  failureDiagnosis: ExecutionFailureReport | null
  runtimeDiagnostics: EvalRuntimeDiagnostics
  durationMs: number
  syntheticCredentialSourceCleaned: boolean
}

function requestStatsFromResult(
  result: TaskExecutionResult | null,
  preflight: ReturnType<typeof buildPreflight> | null,
): ReportRequestStats {
  const loaded = preflight?.runtimeRetryPolicy.loaded
  const stats = result?.metadata.requestStats
  if (!stats) {
    return {
      runtimeRetryPolicy: loaded
        ? {
            enabled: loaded.enabled,
            maxRetries: loaded.maxRetries,
            providerMaxRetries: loaded.providerMaxRetries ?? null,
            verified: Boolean(preflight?.runtimeRetryPolicy.ok),
          }
        : null,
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
  return {
    runtimeRetryPolicy: stats.runtimeRetryPolicy,
    actualRetries: stats.actualRetries,
    retryBlocked: stats.retryBlocked,
    receivedRequests: stats.receivedRequests,
    upstreamRequests: stats.upstreamRequests,
    budgetRejections: stats.budgetRejections,
    sdkAutoRetryEvents: stats.autoRetryEvents,
    requestKinds: stats.requestKinds,
    retryKinds: stats.retryKinds,
    unknownRequests: stats.unknownRequests,
    perTask: [
      {
        taskId: result!.metadata.taskId,
        actualRetries: stats.actualRetries,
        receivedRequests: stats.receivedRequests,
        upstreamRequests: stats.upstreamRequests,
        budgetRejections: stats.budgetRejections,
        unknownRequests: stats.unknownRequests,
        runtimeVerified: stats.runtimeVerified,
      },
    ],
  }
}

export function tokenBudgetFromSnapshot(
  budget: BudgetController | null,
  options: { budgetRejections?: number } = {},
): Partial<FailureTokenBudgetStatus> {
  if (!budget) return {}
  const snapshot = budget.snapshot()
  const usage = snapshot.usage
  // 费用未知时不得把账面 0 当成已结算/Provider 计量/本地估算成本展示。
  const costUnknown =
    usage.costUnknown ||
    usage.unknownBillingRecordIds.length > 0 ||
    usage.usageMissingRecordIds.length > 0 ||
    snapshot.usage.unknownCostRecordIds.length > 0
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    cacheWrite5mTokens: usage.cacheWrite5mTokens,
    cacheWrite1hTokens: usage.cacheWrite1hTokens,
    reasoningTokens: usage.reasoningTokens,
    settlementStatus:
      snapshot.activeRequests === 0
        ? usage.usageMissingRecordIds.length > 0
          ? 'settled-with-missing-usage'
          : snapshot.requestsStarted === 0
            ? 'not-started'
            : costUnknown
              ? 'settled-cost-unknown'
              : 'settled'
        : 'pending',
    reservedCny: snapshot.inFlight.reservedCostCny,
    settledCny: costUnknown ? 'UNKNOWN' : usage.effectiveCostCny,
    providerMeteredCostCny: costUnknown ? 'UNKNOWN' : usage.reportedCostCny,
    localEstimatedCostCny: costUnknown ? 'UNKNOWN' : usage.localEstimatedCostCny,
    providerListCostCny: usage.providerListCostCny,
    subscriptionAllowanceConsumedCount: usage.subscriptionAllowanceConsumedCount,
    providerZeroCostCount: usage.providerZeroCostCount,
    unknownBillingCount: usage.unknownBillingRecordIds.length,
    unknownCost: costUnknown ? 'YES' : 'NO',
    // 预算拒绝数优先取代理闸门/请求统计的权威计数（含模型不一致/追踪头拒绝等），
    // 缺省回退到预算控制器自身拒绝计数；不再误用未知费用记录数。
    budgetRejections: options.budgetRejections ?? snapshot.budgetRejections,
  }
}

function writeTextSafe(path: string, content: string, skip?: boolean, writer?: (path: string, content: string) => void): void {
  if (skip) return
  const text = content.endsWith('\n') ? content : `${content}\n`
  if (writer) writer(path, text)
  else writeFileSync(path, text, 'utf8')
}

function writeJsonSafe(path: string, value: unknown, skip?: boolean, writer?: (path: string, content: string) => void): void {
  if (skip) return
  const text = `${JSON.stringify(value, null, 2)}\n`
  if (writer) writer(path, text)
  else writeFileSync(path, text, 'utf8')
}

export async function runOfflineLaunchCheckOnce(
  options: OfflineLaunchCheckOptions,
): Promise<OfflineLaunchCheckResult> {
  const startedAt = Date.now()
  const taskId = options.taskId ?? 'A1'
  const outDir = resolve(options.outDir)
  if (!options.skipReportWrite) mkdirSync(outDir, { recursive: true })
  const runtimeDiagnostics = options.runtimeDiagnostics ?? collectEvalRuntimeDiagnostics()
  const checkScope = new ResourceScope(`offline-launch-check:${taskId}`)
  const checkRegistry = new EvalRunRegistry({ runId: `launch-check-${taskId}-${Date.now()}` })
  let synthetic: SyntheticCredentialSource | null = null
  let preflight: ReturnType<typeof buildPreflight> | null = null
  let parsedOptions: Round22CliOptions | null = null
  let result: TaskExecutionResult | null = null
  let budget: BudgetController | null = null
  let failureStage: FailureStage | undefined
  let failureError: unknown
  let failureCategory: string | undefined
  let checkCleanup: CleanupReport | null = null
  let evaluation: TaskEvaluation | null = null

  try {
    synthetic = createSyntheticCredentialSource({
      scope: checkScope,
      registry: checkRegistry,
      ...(options.syntheticCredentialPrefix ? { prefix: options.syntheticCredentialPrefix } : {}),
      ...(options.secretValue ? { secretValue: options.secretValue } : {}),
    })
    const task = getTask(taskId)
    parsedOptions = parseRound22Options(
      [
        '--mode',
        'offline-launch-check',
        '--tasks',
        taskId,
        '--output',
        outDir,
        '--confirm-budget',
        '5',
        '--price-input',
        String(DEFAULT_PRICING.inputPerMillionCny),
        '--price-output',
        String(DEFAULT_PRICING.outputPerMillionCny),
      ],
      {},
    )
    preflight = buildPreflight(parsedOptions, { homes: [synthetic.home] })
    const selection = selectRound22Tasks({
      mode: parsedOptions.mode,
      tasks: parsedOptions.tasks,
      firstBatchRequested: parsedOptions.includeFirstBatch,
      runRehearsal: parsedOptions.runRehearsal,
      tasksRequested: parsedOptions.tasksRequested,
    })
    const tasks: TaskDef[] = selection.tasks
    if (!preflight.ok) {
      const failedChecks = preflight.checks.filter((item) => !item.passed)
      const error = new Error(
        `离线启动验证预检失败：${failedChecks.map((item) => `${item.id}: ${item.detail}`).join('；') || preflight.errors.join('；') || '未知原因'}`,
      )
      throw Object.assign(error, { failureStage: 'preflight' as FailureStage })
    }
    if (!preflight.target) throw new Error('离线启动验证缺少统一的渠道/模型解析结果')
    const target = preflight.target
    const plan = preflight.plan
    const budgetOptions = {
      ...parsedOptions,
      confirmBudgetCny:
        parsedOptions.confirmBudgetCny > 0 ? parsedOptions.confirmBudgetCny : plan.strictTotalCostCapCny,
    }
    const limits = buildRealBudgetLimits(plan, budgetOptions)
    budget = new BudgetController(
      {
        ...limits,
        maxRequests: parsedOptions.maxRequests ?? plan.maxTotalRequests,
        maxConcurrency: 1,
        maxRetries: 0,
        strictCostCap: true,
        pricing: parsedOptions.pricing,
        billing: {
          mode: 'auto',
          fxUsdToCny: 7.3,
          fxSource: '离线演练显式配置的保守汇率假设（1 USD = 7.3 CNY，非官方报价）',
        },
      },
      Date.now,
    )
    const results = await runTaskBatch({
      mode: 'offline-launch-check',
      tasks,
      repeats: 1,
      pricing: parsedOptions.pricing,
      budget,
      target,
      model: target.modelId,
      credentialsSourceHome: synthetic.home,
      syntheticCredentials: true,
      diagnosticsDir: outDir,
      ...(options.electronLauncher ? { electronLauncher: options.electronLauncher } : {}),
      ...(options.evaluateImpl ? { evaluateImpl: options.evaluateImpl } : {}),
      ...(options.responderFactory ? { responderFactory: options.responderFactory } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
    })
    result = results[0] ?? null
    evaluation = result?.evaluation ?? null
    if (result?.metadata.failure) {
      failureStage = result.metadata.failure.stage
      failureCategory = result.metadata.failure.category
      failureError = new Error(result.metadata.failure.summary)
    }
  } catch (error) {
    const hint = (error as { failureStage?: FailureStage } | null)?.failureStage ?? 'isolation-init'
    const classification = classifyExecutionError(error, hint)
    failureStage = failureStage ?? classification.stage
    failureCategory = failureCategory ?? classification.category
    failureError = failureError ?? error
  } finally {
    checkCleanup = await checkScope.dispose()
    checkRegistry.finish()
  }

  const taskCleanup = result?.metadata.lifecycle?.cleanup ?? null
  const cleanupReports = [taskCleanup, checkCleanup].filter((item): item is CleanupReport => Boolean(item))
  const combinedCleanup: CleanupReport | null =
    cleanupReports.length === 0
      ? null
      : {
          scope: `offline-launch-check:${taskId}`,
          ok: cleanupReports.every((item) => item.ok),
          disposed: true,
          startedAt: Math.min(...cleanupReports.map((item) => item.startedAt)),
          finishedAt: Math.max(...cleanupReports.map((item) => item.finishedAt)),
          steps: cleanupReports.flatMap((item) => item.steps),
          failures: cleanupReports.flatMap((item) => item.failures),
        }
  const syntheticCleaned = synthetic ? !existsSync(synthetic.home) : true
  const residualSet = new Set<string>(result?.metadata.lifecycle?.residualResources ?? [])
  if (synthetic && existsSync(synthetic.home)) residualSet.add(synthetic.home)
  for (const entry of checkRegistry.list()) {
    if (existsSync(entry.path)) residualSet.add(entry.path)
  }
  const residualResources = [...residualSet]
  const residualContainsCredentials: boolean | 'UNKNOWN' =
    residualResources.length === 0
      ? false
      : synthetic && residualResources.includes(synthetic.home)
        ? true
        : result?.metadata.lifecycle?.residualContainsCredentials ?? 'UNKNOWN'

  const stats = requestStatsFromResult(result, preflight)
  const evaluationForReport =
    evaluation ??
    (await evaluateTask(getTask(taskId), {
      workspaceDir: '',
      initialFiles: getTask(taskId).initialFiles,
      mode: 'offline-launch-check',
      skipCommands: true,
      evidence: {
        taskId,
        mode: 'offline-launch-check',
        runtimeStatus: 'not-run',
        finalText: '',
        toolCalls: [],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
        environmentError:
          failureError instanceof Error ? failureError.message : failureError ? String(failureError) : '离线启动验证未运行',
        ...(failureStage ? { failureStage } : {}),
        ...(failureCategory ? { errorCategory: failureCategory } : {}),
        modelRequestStarted: stats.receivedRequests > 0,
      },
    }))

  const toolNames = (result?.evidence.toolCalls ?? []).map((step) => step.name)
  const commands = evaluation?.commands ?? []
  const cleanupSteps = combinedCleanup?.steps ?? []
  const hasStep = (id: string): boolean => cleanupSteps.some((step) => step.id === id && step.ok)
  const checks: OfflineLaunchCheckCheck[] = [
    {
      id: 'electron-launched',
      passed: hasStep('electron.close') && evaluationForReport.status === 'completed',
      detail: `electron.close cleanup=${hasStep('electron.close')} evaluation=${evaluationForReport.status}`,
    },
    {
      id: 'task-completed-and-independent-evaluation-passed',
      passed:
        Boolean(result) &&
        evaluationForReport.status === 'completed' &&
        evaluationForReport.completed &&
        !result?.metadata.failure,
      detail: `status=${evaluationForReport.status} completed=${evaluationForReport.completed} score=${evaluationForReport.score}`,
    },
    {
      id: 'model-request-through-recording-proxy',
      passed: stats.receivedRequests >= 3 && stats.upstreamRequests >= 3 && stats.actualRetries === 0,
      detail: `proxyReceived=${stats.receivedRequests} upstream=${stats.upstreamRequests} retries=${stats.actualRetries}`,
    },
    {
      id: 'zero-retry-runtime-verified',
      passed: result?.metadata.requestStats?.runtimeVerified === true,
      detail: `runtimeVerified=${String(result?.metadata.requestStats?.runtimeVerified)}`,
    },
    {
      id: 'opencode-go-usage-extension-compatible',
      passed:
        (result?.evidence.usage ?? []).length > 0 &&
        (result?.evidence.usage ?? []).every(
          (record) => (record.unknownBillingItems?.length ?? 0) === 0 && !(record as { usageMissing?: boolean }).usageMissing,
        ) &&
        (result?.evidence.usage ?? []).some(
          (record) =>
            (record.costInfo?.reports ?? []).some(
              (report) => report.source === 'provider-list-price' && report.field === 'usage.opencode.list_cost',
            ) &&
            record.costInfo?.allowance?.consumed === true &&
            typeof record.estimatedCostCny === 'number' &&
            record.estimatedCostCny > 0,
        ),
      detail: `usageRecords=${result?.evidence.usage.length ?? 0} unknownBilling=${(result?.evidence.usage ?? []).filter((item) => (item.unknownBillingItems?.length ?? 0) > 0).length} listCostRecords=${(result?.evidence.usage ?? []).filter((item) => (item.costInfo?.reports ?? []).some((report) => report.source === 'provider-list-price')).length}`,
    },
    {
      id: 'request-diagnostics-persisted',
      passed:
        (result?.evidence.requestDiagnostics?.length ?? 0) >= 3 &&
        existsSync(join(outDir, 'request-diagnostics.jsonl')) &&
        existsSync(join(outDir, 'request-diagnostics.json')),
      detail: `diagnostics=${result?.evidence.requestDiagnostics?.length ?? 0} jsonl=${existsSync(join(outDir, 'request-diagnostics.jsonl'))}`,
    },
    {
      id: 'tool-read-project',
      passed: toolNames.includes('read'),
      detail: `tools=${toolNames.join(',') || '无'}`,
    },
    {
      id: 'target-file-modified',
      passed: evaluationForReport.changedFiles.modified.includes('src/discount.ts'),
      detail: `modified=${evaluationForReport.changedFiles.modified.join(',') || '无'}`,
    },
    {
      id: 'verification-commands-ran',
      passed:
        commands.length > 0 &&
        commands.every((command) => command.exitCode === 0 && !command.timedOut),
      detail:
        commands.length > 0
          ? commands.map((command) => `${command.command}:exit=${command.exitCode}`).join('；')
          : '未运行验收命令',
    },
    {
      id: 'independent-evaluator-passed',
      passed:
        evaluationForReport.completed &&
        evaluationForReport.checks.some((check) => check.source === 'hidden' && check.passed),
      detail: `checks=${evaluationForReport.checks.map((check) => `${check.id}:${check.passed}`).join(',')}`,
    },
    {
      id: 'app-closed-and-local-ports-released',
      passed: hasStep('electron.close') && hasStep('proxy.stop') && hasStep('mock.stop'),
      detail: `electron.close=${hasStep('electron.close')} proxy.stop=${hasStep('proxy.stop')} mock.stop=${hasStep('mock.stop')}`,
    },
    {
      id: 'temp-resources-cleaned',
      passed: combinedCleanup?.ok === true && residualResources.length === 0,
      detail: `cleanupOk=${String(combinedCleanup?.ok)} residual=${residualResources.length}`,
    },
    {
      id: 'synthetic-credentials-no-residual',
      passed: syntheticCleaned,
      detail: `syntheticHomeExists=${!syntheticCleaned}`,
    },
    ...(options.toolPreflight
      ? [
          {
            id: 'tool-capability-preflight',
            passed: options.toolPreflight.ok,
            detail: `ok=${options.toolPreflight.ok} failed=${options.toolPreflight.failedChecks.join(',') || '无'} blocker=${options.toolPreflight.blocker?.classification ?? '无'}`,
          },
          (() => {
            const bashSteps = (result?.evidence.toolCalls ?? []).filter((step) => step.name === 'bash')
            const bashStepsOk =
              bashSteps.length > 0 && bashSteps.every((step) => step.error !== true && step.status !== 'error')
            const preflightBashOk =
              options.toolPreflight!.checks
                .filter((check) => check.tool === 'bash')
                .every((check) => check.passed)
            const passed = options.toolPreflight!.ok && bashStepsOk && preflightBashOk
            const failures = collectTaskToolFailures(result?.evidence.requestDiagnostics).filter(
              (item) => item.name === 'bash',
            )
            return {
              id: 'bash-real-execution',
              passed,
              detail: passed
                ? `bashSteps=${bashSteps.length} 均真实执行成功`
                : `bashSteps=${bashSteps.length} stepsOk=${bashStepsOk} preflightBashOk=${preflightBashOk} ${failures
                    .map(
                      (item) =>
                        `${item.name}:${item.errorCode ?? 'UNKNOWN'}:exit=${String(item.exitCode ?? 'UNKNOWN')}:${item.failureAttribution ?? 'UNKNOWN'}`,
                    )
                    .join('；')}`,
            }
          })(),
        ]
      : []),
  ]

  let failureDiagnosis: ExecutionFailureReport | null = null
  const preliminaryOk = checks.every((check) => check.passed)
  if (!preliminaryOk) {
    const failed = checks.filter((check) => !check.passed)
    const effectiveError =
      failureError ??
      new Error(`离线启动验证未通过闭环检查：${failed.map((check) => `${check.id}（${check.detail}）`).join('；')}`)
    const preflightBlocked = Boolean(options.toolPreflight && !options.toolPreflight.ok)
    const stage: FailureStage =
      failureStage ??
      (preflightBlocked
        ? 'tool-preflight'
        : !combinedCleanup?.ok || residualResources.length > 0
          ? 'cleanup'
          : checks.some((check) => ['electron-launched', 'app-closed-and-local-ports-released'].includes(check.id) && !check.passed)
            ? 'electron-launch'
            : 'evaluation')
    failureDiagnosis = buildExecutionFailureReport({
      mode: 'offline-launch-check',
      taskIds: [taskId],
      runtimeDiagnostics,
      failureStage: stage,
      ...(failureCategory || preflightBlocked
        ? { errorCategory: (failureCategory ?? 'tool-capability') as ExecutionFailureReport['errorCategory'] }
        : {}),
      error: preflightBlocked && options.toolPreflight?.blocker ? options.toolPreflight.blocker.reason : effectiveError,
      modelRequestStarted: stats.receivedRequests > 0,
      realModelRequests: 0,
      upstreamRequests: result?.metadata.requestStats?.upstreamRequests ?? 'UNKNOWN',
      tokenAndBudget: tokenBudgetFromSnapshot(budget, { budgetRejections: stats.budgetRejections }),
      cleanupReports,
      toolFailures: collectTaskToolFailures(result?.evidence.requestDiagnostics).map((item) => ({
        taskId,
        toolName: item.name,
        ...(item.errorCode ? { errorCode: item.errorCode } : {}),
        exitCode: item.exitCode ?? null,
        ...(item.errorSummary ? { errorSummary: item.errorSummary } : {}),
        ...(item.failureAttribution ? { failureAttribution: item.failureAttribution } : {}),
      })),
      residualResources,
      residualContainsCredentials,
      notes: [
        '离线启动验证仅使用本机 Mock Provider 与合成凭据，未访问任何真实付费渠道。',
      ],
    })
  }

  const extras = {
    plannedTasks: 1,
    ...(preflight ? buildReportTargetExtras(preflight) : {}),
    requestStats: stats,
    runtimeDiagnostics,
    ...(failureDiagnosis ? { failureDiagnosis } : {}),
    ...(budget ? { budget: budget.snapshot() } : {}),
    notes: [
      '离线启动验证（offline-launch-check）：真实 Electron/Agent/验收链路 + 本机 Mock Provider；真实模型指标为 NOT RUN。',
      '合成渠道与假凭据仅存在于隔离临时目录，运行结束后删除并检查残留。',
    ],
  }
  const report = buildEvaluationReport({
    mode: 'offline-launch-check',
    dataSource: 'mock-provider',
    evaluations: [evaluationForReport],
    extras,
  })
  let reportWritten = false
  let reportWriteError: unknown
  if (!options.skipReportWrite) {
    try {
      const writer = options.reportWriters?.writeFile
      writeJsonSafe(join(outDir, 'evaluation-report.json'), report, false, writer)
      writeTextSafe(join(outDir, 'evaluation-report.md'), renderMarkdownReport(report), false, writer)
      writeTextSafe(join(outDir, 'evaluation-report.html'), renderHtmlReport(report), false, writer)
      writeJsonSafe(join(outDir, 'task-A1.json'), {
        evaluation: evaluationForReport,
        metadata: result?.metadata ?? null,
        evidenceSummary: {
          runtimeStatus: result?.evidence.runtimeStatus ?? 'not-run',
          requestCount: result?.metadata.requestCount ?? 0,
          modelCallsBlocked: result?.metadata.modelCallsBlocked ?? 0,
          channelId: result?.metadata.channelId ?? null,
          modelId: result?.metadata.modelId ?? null,
          usage: result?.evidence.usage ?? [],
          requestDiagnostics: result?.evidence.requestDiagnostics ?? [],
          contextComposition: result?.evidence.contextComposition ?? null,
          toolExecutionEvidence: result?.evidence.toolExecutionEvidence ?? null,
          failureClassification: evaluationForReport.failureClassification ?? null,
          countsAsValidCapabilitySample: evaluationForReport.countsAsValidCapabilitySample ?? null,
          toolCalls: result?.evidence.toolCalls ?? [],
          failureStage: result?.metadata.failure?.stage ?? failureStage ?? null,
          errorCategory: result?.metadata.failure?.category ?? failureCategory ?? null,
          budgetStopCode: result?.evidence.budgetStopCode ?? null,
          budgetStopReason: result?.evidence.budgetStopReason ?? null,
        },
      }, false, writer)
      reportWritten = true
    } catch (error) {
      reportWriteError = error
      failureStage = failureStage ?? 'report-write'
      failureCategory = failureCategory ?? 'report-write'
      if (!failureDiagnosis) {
        const failed = [...checks.filter((check) => !check.passed), { id: 'report-write', passed: false, detail: String(error) }]
        failureDiagnosis = buildExecutionFailureReport({
          mode: 'offline-launch-check',
          taskIds: [taskId],
          runtimeDiagnostics,
          failureStage: 'report-write',
          errorCategory: 'report-write',
          error: `报告写入失败：${error instanceof Error ? error.message : String(error)}${failed.length > 0 ? `（其他失败检查：${failed.map((item) => item.id).join(',')}）` : ''}`,
          modelRequestStarted: stats.receivedRequests > 0,
          realModelRequests: 0,
          upstreamRequests: result?.metadata.requestStats?.upstreamRequests ?? 'UNKNOWN',
          tokenAndBudget: tokenBudgetFromSnapshot(budget, { budgetRejections: stats.budgetRejections }),
          cleanupReports,
          toolFailures: collectTaskToolFailures(result?.evidence.requestDiagnostics).map((item) => ({
            taskId,
            toolName: item.name,
            ...(item.errorCode ? { errorCode: item.errorCode } : {}),
            exitCode: item.exitCode ?? null,
            ...(item.errorSummary ? { errorSummary: item.errorSummary } : {}),
            ...(item.failureAttribution ? { failureAttribution: item.failureAttribution } : {}),
          })),
          residualResources,
          residualContainsCredentials,
          notes: ['报告写入失败；已尝试写入结构化失败诊断。'],
        })
      }
    }
  } else {
    reportWritten = true
  }
  let failureWritten = false
  if (failureDiagnosis && !options.skipReportWrite) {
    const writeResult = writeFailureReportArtifacts(outDir, failureDiagnosis, {
      ...(options.reportWriters?.writeFile ? { writeFile: options.reportWriters.writeFile } : {}),
    })
    failureWritten = writeResult.ok
    if (!writeResult.ok) {
      for (const error of writeResult.errors) console.error(`[offline-launch-check] ${error}`)
    }
  }
  const finalChecks: OfflineLaunchCheckCheck[] = [
    ...checks,
    {
      id: 'report-generated',
      passed: reportWritten,
      detail: reportWritten
        ? '已写入 evaluation-report.json/md/html 与 task-A1.json'
        : `报告写入失败：${reportWriteError instanceof Error ? reportWriteError.message : String(reportWriteError)}`,
    },
    ...(failureDiagnosis
      ? [
          {
            id: 'failure-diagnosis-written',
            passed: failureWritten,
            detail: failureWritten ? 'failure-diagnosis.json/md 已写入' : 'failure-diagnosis 写入未完成',
          },
        ]
      : []),
  ]
  const ok = finalChecks.every((check) => check.passed) && reportWriteError === undefined
  if (ok && failureDiagnosis) {
    // 若最终只差报告写入检查，成功则不需要失败诊断。
  }
  // 把最终检查结果同步写入 summary（若报告已写，则追加一份检查摘要文件）。
  if (!options.skipReportWrite) {
    try {
      writeJsonSafe(join(outDir, 'offline-launch-check.json'), {
        ok,
        taskId,
        checks: finalChecks,
        cleanup: combinedCleanup,
        residualResources,
        residualContainsCredentials,
        runtimeDiagnostics,
        failureDiagnosis,
        generatedAt: new Date().toISOString(),
      })
    } catch (error) {
      console.error(
        `[offline-launch-check] offline-launch-check.json 写入失败：${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return {
    ok,
    exitCode: ok ? 0 : 1,
    taskId,
    outDir,
    reportWritten,
    checks: finalChecks,
    evaluation: evaluationForReport,
    taskResult: result,
    cleanup: combinedCleanup,
    residualResources,
    residualContainsCredentials,
    failureDiagnosis,
    runtimeDiagnostics,
    durationMs: Date.now() - startedAt,
    syntheticCredentialSourceCleaned: syntheticCleaned,
  }
}

export interface OfflineLaunchCheckSeriesResult {
  ok: boolean
  runs: OfflineLaunchCheckResult[]
  summaryPath: string | null
}

/** 连续运行 N 次完整 A1 离线闭环；任一次失败则整体失败。 */
export async function runOfflineLaunchCheckSeries(options: {
  outDir: string
  runs?: number
  taskId?: string
  logger?: (line: string) => void
  skipReportWrite?: boolean
}): Promise<OfflineLaunchCheckSeriesResult> {
  const recovery = recoverStaleResiduals()
  if (recovery.recovered.length > 0) {
    options.logger?.(`[offline-launch-check] 已恢复上次异常终止遗留的自有临时资源 ${recovery.recovered.length} 项`)
  }
  if (!recovery.ok) {
    options.logger?.(`[offline-launch-check] 残留恢复存在失败：${recovery.failures.join('；')}`)
  }
  const runs = options.runs ?? 3
  const baseDir = resolve(options.outDir)
  const results: OfflineLaunchCheckResult[] = []
  for (let index = 1; index <= runs; index += 1) {
    const runDir = join(baseDir, `run-${index}`)
    options.logger?.(`[offline-launch-check] 第 ${index}/${runs} 次完整 A1 离线闭环…`)
    const result = await runOfflineLaunchCheckOnce({
      outDir: runDir,
      ...(options.taskId ? { taskId: options.taskId } : {}),
      ...(options.logger ? { logger: options.logger } : {}),
      ...(options.skipReportWrite ? { skipReportWrite: true } : {}),
    })
    results.push(result)
    options.logger?.(
      `[offline-launch-check] 第 ${index}/${runs} 次：${result.ok ? 'PASS' : 'FAIL'}（${result.durationMs}ms，清理=${result.cleanup?.ok === true ? 'OK' : 'FAIL'}，残留=${result.residualResources.length}）`,
    )
  }
  const ok = results.length === runs && results.every((item) => item.ok)
  let summaryPath: string | null = null
  if (!options.skipReportWrite) {
    try {
      mkdirSync(baseDir, { recursive: true })
      summaryPath = join(baseDir, 'offline-launch-check-summary.json')
      writeFileSync(
        summaryPath,
        `${JSON.stringify(
          {
            ok,
            runs: results.length,
            passed: results.filter((item) => item.ok).length,
            generatedAt: new Date().toISOString(),
            results: results.map((item) => ({
              ok: item.ok,
              runDir: item.outDir,
              durationMs: item.durationMs,
              checks: item.checks,
              cleanupOk: item.cleanup?.ok ?? null,
              residualResources: item.residualResources,
              residualContainsCredentials: item.residualContainsCredentials,
            })),
          },
          null,
          2,
        )}\n`,
        'utf8',
      )
    } catch (error) {
      console.error(
        `[offline-launch-check] summary 写入失败：${error instanceof Error ? error.message : String(error)}`,
      )
      summaryPath = null
    }
  }
  return { ok, runs: results, summaryPath }
}
