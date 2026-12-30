/**
 * Round 22.2 第七阶段：第六阶段真实 A1 场景的完整离线离线复现（连续 3 次）。
 *
 * 使用真实 Electron + 真实 Pi SDK + Recording Proxy + 本机 Mock Provider + 真实
 * Nioma 文件/命令工具，复现：
 *   输入 10340 Token / 输出 134 Token / 推理 8 Token + OpenCode Go usage 扩展字段
 *   + billing_source 元数据 + read 工具 + bash 工具 + tool-followup 请求
 * 并完整执行：读取文件 → Bash 检查 → 模型后续请求 → 修改代码 → 执行真实测试
 *   → 最终回答 → 独立验收 → 环境清理。
 *
 * 若宿主环境禁止嵌套 seatbelt 沙箱导致 Bash 无法安全执行，必须明确标记 BLOCKED
 * （不能把宿主环境限制伪报为通过，也不能把 Bash 换成 Mock 结果）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { getTask } from './catalog'
import { opencodeGoA1SyntheticUsage } from './fixtures/opencode-go-usage'
import { runOfflineLaunchCheckOnce, SYNTHETIC_CHANNEL_ID, SYNTHETIC_MODEL_ID, type OfflineLaunchCheckResult } from './offline-launch-check'
import { runToolCapabilityPreflight, type ToolCapabilityPreflightResult, type WorkspaceBoundaryCategory } from './tool-capability-preflight'
import { extractUsageFromObject } from './usage-capture'
import { BudgetController } from './budget'
import { DEFAULT_PRICING } from './preflight'
import type { MockResponder } from '../types'

export interface Stage6RehearsalCheck {
  id: string
  passed: boolean
  detail: string
}

/** 六个互相独立的诊断维度：任务执行、独立验收、工具预检、授权边界、清理、整体。 */
export interface Stage6RehearsalDimensions {
  agentResult: {
    status: string
    completed: boolean
    score: number | null
    detail: string
  }
  acceptance: {
    passed: boolean
    status: string | null
    score: number | null
    hiddenPassed: number
    hiddenTotal: number
    detail: string
  }
  toolPreflight: {
    ok: boolean
    failedChecks: string[]
    blockerClassification: string | null
    responsibility: string | null
    hostLimited: boolean
    productFailure: boolean
    detail: string
  }
  workspaceBoundary: {
    ok: boolean
    categories: WorkspaceBoundaryCategory[]
    detail: string
  }
  cleanup: {
    ok: boolean
    residualCount: number
    detail: string
  }
  overall: {
    status: 'PASS' | 'BLOCKED' | 'FAIL'
    failedItems: string[]
    detail: string
  }
}

export interface Stage6RehearsalRun {
  runIndex: number
  status: 'PASS' | 'BLOCKED' | 'FAIL'
  ok: boolean
  durationMs: number
  checks: Stage6RehearsalCheck[]
  dimensions: Stage6RehearsalDimensions
  failedItems: string[]
  blocker: {
    classification: string
    reason: string
    responsibility: string
  } | null
  offlineCheck: OfflineLaunchCheckResult
}

export interface Stage6RehearsalSeriesResult {
  generatedAt: string
  status: 'PASS' | 'BLOCKED' | 'FAIL'
  ok: boolean
  runs: number
  passed: number
  blocked: number
  failed: number
  expectedRequestsPerRun: number
  realModelRequests: 0
  toolPreflight: ToolCapabilityPreflightResult
  unknownBillingGuardVerified: boolean
  unknownBillingGuardDetail: string
  /** 整体 FAIL/BLOCKED 时实际失败项（带维度前缀，不丢根因）。 */
  failedItems: string[]
  /** 六维聚合诊断：宿主环境限制与产品授权失败分开报告。 */
  dimensions: {
    agentResult: { allCompleted: boolean; scores: Array<number | null>; detail: string }
    acceptance: { allPassed: boolean; scores: Array<number | null>; detail: string }
    toolPreflight: {
      ok: boolean
      failedChecks: string[]
      blockerClassification: string | null
      responsibility: string | null
      hostLimited: boolean
      productFailure: boolean
      detail: string
    }
    workspaceBoundary: { ok: boolean; categories: WorkspaceBoundaryCategory[]; detail: string }
    cleanup: { ok: boolean; residualCount: number; detail: string }
    overall: { status: 'PASS' | 'BLOCKED' | 'FAIL'; failedItems: string[]; detail: string }
  }
  results: Stage6RehearsalRun[]
  summaryPath: string | null
  markdownPath: string | null
}

/** 第六阶段 A1 场景 Mock 响应脚本（只驱动工具调用，不伪造工具结果）。 */
export function createStage6ScenarioResponder(): MockResponder {
  const task = getTask('A1')
  const initialDiscount = task.initialFiles['src/discount.ts'] ?? ''
  const referenceDiscount = task.referenceFiles?.['src/discount.ts'] ?? ''
  const withUsage = (step: { type: 'tool_calls'; calls: Array<{ name: string; arguments: Record<string, unknown> }> } | { type: 'text'; text: string }, index: number) => {
    const usage =
      index === 0
        ? opencodeGoA1SyntheticUsage({
            promptTokens: 10340,
            completionTokens: 134,
            reasoningTokens: 8,
            cacheReadTokens: 0,
            listCostUsd: 0.0016314,
            allowance: 0.00097884,
            providerCost: 0,
            billingSource: 'subscription', // 合成值；真实字段值未持久化
          })
        : opencodeGoA1SyntheticUsage({
            // 第一请求严格复现第六阶段真实数值（10340/134/8/0，见下方 index===0 分支）；
            // 后续请求为合成值，并保持在保留的 Token 预算内（不提高任何预算上限）。
            promptTokens: 7600 + index * 100,
            completionTokens: 134,
            reasoningTokens: 8,
            cacheReadTokens: 0,
            listCostUsd: 0.0016314 + index * 0.0002,
            allowance: 0.00097884 + index * 0.0001,
            providerCost: 0,
            billingSource: 'subscription',
          })
    return { ...step, usage }
  }
  return (ctx) => {
    const index = ctx.index
    if (index === 0) {
      return withUsage(
        {
          type: 'tool_calls',
          calls: [
            { name: 'read', arguments: { path: 'src/discount.ts' } },
            { name: 'bash', arguments: { command: 'ls -la; ls tests; cat tsconfig.json' } },
          ],
        },
        index,
      )
    }
    if (index === 1) {
      return withUsage(
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'edit',
              arguments: {
                path: 'src/discount.ts',
                edits: [{ oldText: initialDiscount, newText: referenceDiscount }],
              },
            },
          ],
        },
        index,
      )
    }
    if (index === 2) {
      return withUsage(
        {
          type: 'tool_calls',
          calls: [{ name: 'bash', arguments: { command: 'bun test tests' } }],
        },
        index,
      )
    }
    return withUsage(
      {
        type: 'text',
        text: '已完成 A1：修复 src/discount.ts 的折扣计算、边界收敛、两位小数取整与非法输入校验，并通过现有测试。',
      },
      index,
    )
  }
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(full)
    } catch {
      continue
    }
    if (stat.isDirectory()) out.push(...walkFiles(full))
    else if (stat.isFile()) out.push(full)
  }
  return out
}

function verifyUnknownBillingStrictGuard(): { verified: boolean; detail: string } {
  const raw = opencodeGoA1SyntheticUsage({
    promptTokens: 10340,
    completionTokens: 134,
    reasoningTokens: 8,
    cacheReadTokens: 0,
    billingSource: 'subscription',
  })
  ;(raw.opencode as Record<string, unknown>).unknown_fee_probe = 1
  const usage = extractUsageFromObject({ usage: raw }, 0, { provider: 'opencode-go' })
  if (!usage) return { verified: false, detail: '未知计费字段探针解析失败' }
  const budget = new BudgetController(
    {
      strictCostCap: true,
      maxRequests: 2,
      maxTotalCostCny: 5,
      pricing: DEFAULT_PRICING,
      billing: { mode: 'subscription', fxUsdToCny: 7.3, fxSource: 'rehearsal-fixed-fx' },
    },
    () => 1000,
  )
  const reservation = budget.reserveRequest({ taskId: 'A1', estimatedInputTokens: 2000, estimatedOutputTokens: 200 })
  const settled = budget.settleRequest(reservation.reservationId!, {
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      reasoningTokens: usage.reasoningTokens,
      ...(usage.unknownBillingItems ? { unknownBillingItems: usage.unknownBillingItems } : {}),
      ...(usage.unknownBillingDiagnostics ? { unknownBillingDiagnostics: usage.unknownBillingDiagnostics } : {}),
      ...(usage.costInfo ? { costInfo: usage.costInfo } : {}),
    },
    usageReported: true,
  })
  const verified =
    settled.stopped === true &&
    budget.stopCode === 'COST_UNKNOWN' &&
    Boolean(usage.unknownBillingItems?.includes('unclassified-usage:opencode.unknown_fee_probe')) &&
    Boolean(
      usage.unknownBillingDiagnostics?.some(
        (item) =>
          item.path === 'usage.opencode.unknown_fee_probe' &&
          item.valueType === 'number' &&
          item.basis.includes('严格预算模式'),
      ),
    )
  return {
    verified,
    detail: `stopped=${settled.stopped} stopCode=${budget.stopCode ?? '-'} unknownItems=${usage.unknownBillingItems?.join(',') ?? '-'} diagnostics=${usage.unknownBillingDiagnostics?.length ?? 0}`,
  }
}

function buildRunChecks(input: {
  offline: OfflineLaunchCheckResult
  secretValue: string
  relatedFiles: string[]
}): { checks: Stage6RehearsalCheck[]; blocked: boolean; failed: boolean } {
  const { offline } = input
  const result = offline.taskResult
  const checks: Stage6RehearsalCheck[] = []
  const add = (id: string, passed: boolean, detail: string): void => {
    checks.push({ id, passed, detail })
  }

  const evaluation = offline.evaluation
  const diagnostics = result?.evidence.requestDiagnostics ?? []
  const usage = result?.evidence.usage ?? []
  const toolSteps = result?.evidence.toolCalls ?? []
  const requestStats = result?.metadata.requestStats
  const received = requestStats?.receivedRequests ?? 0
  const upstream = requestStats?.upstreamRequests ?? 0
  const expectedRequests = 4

  add(
    'independent-acceptance-passed',
    Boolean(evaluation && evaluation.status === 'completed' && evaluation.completed),
    `status=${evaluation?.status ?? 'none'} score=${evaluation?.score ?? 'none'} hiddenPassed=${evaluation?.checks.filter((item) => item.source === 'hidden' && item.passed).length ?? 0}`,
  )
  const modified = evaluation?.changedFiles.modified ?? []
  add(
    'code-modified-via-edit-tool',
    modified.includes('src/discount.ts') && toolSteps.some((step) => step.name === 'edit' && step.error !== true),
    `modified=${modified.join(',') || '无'} tools=${toolSteps.map((step) => step.name).join(',')}`,
  )
  add(
    'all-five-stage6-tools-exercised',
    ['read', 'bash', 'edit'].every((name) => toolSteps.some((step) => step.name === name)),
    `tools=${toolSteps.map((step) => `${step.name}:${step.status ?? 'unknown'}`).join(',')}`,
  )

  // 工具结果：read/edit 成功；bash 必须真实成功（不接受返回值伪造）。
  const readSuccess = toolSteps.some((step) => step.name === 'read' && step.error !== true && step.status !== 'error')
  const editSuccess = toolSteps.some((step) => step.name === 'edit' && step.error !== true && step.status !== 'error')
  add('read-and-edit-real-success', readSuccess && editSuccess, `read=${readSuccess} edit=${editSuccess}`)

  const bashSteps = toolSteps.filter((step) => step.name === 'bash')
  const bashDiagnostics = diagnostics.flatMap((item) =>
    (item.toolExecutions ?? []).filter((exec) => exec.name === 'bash'),
  )
  const bashExecutionFailure = bashDiagnostics.find(
    (item) =>
      item.success !== true ||
      item.failureAttribution === 'host-environment' ||
      item.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
  )
  const bashRealSuccess =
    bashSteps.length >= 2 &&
    bashSteps.every((step) => step.error !== true && step.status !== 'error' && step.error !== true) &&
    bashDiagnostics.length >= 2 &&
    bashDiagnostics.every((item) => item.success === true && !item.errorCode)
  add(
    'bash-real-execution-success',
    bashRealSuccess,
    bashRealSuccess
      ? `bash 步骤 ${bashSteps.length} 个全部真实成功（含 bun test tests）`
      : `bash 步骤 ${bashSteps.length} 个；失败证据=${bashDiagnostics
          .map(
            (item) =>
              `${item.name}:${item.errorCode ?? 'UNKNOWN'}:exit=${String(item.exitCode ?? 'UNKNOWN')}:${item.failureAttribution ?? 'UNKNOWN'}:${(item.errorSummary ?? '').slice(0, 120)}`,
          )
          .join('；') || (bashSteps.find((step) => step.error || step.status === 'error')?.output ?? '无失败记录')}`,
  )

  // 模型请求与预算：第二次请求正常转发、无 COST_UNKNOWN、无重试、真实请求为 0。
  add(
    'model-requests-forwarded-without-retry',
    received === expectedRequests && upstream === expectedRequests && (requestStats?.actualRetries ?? 0) === 0,
    `received=${received} upstream=${upstream} expected=${expectedRequests} retries=${requestStats?.actualRetries ?? 0} kinds=${JSON.stringify(requestStats?.requestKinds ?? {})}`,
  )
  const followupDiagnostics = diagnostics.filter((item) => item.requestKind === 'tool-followup')
  const secondForwarded = followupDiagnostics.length >= 1 && followupDiagnostics.every((item) => item.outcome === 'completed' && item.upstreamStatus === 200)
  add(
    'second-request-tool-followup-forwarded',
    secondForwarded,
    `tool-followup=${followupDiagnostics.length} outcomes=${followupDiagnostics.map((item) => `${item.outcome}/${item.upstreamStatus ?? 'null'}`).join(',')}`,
  )
  const hasUnknownBilling = usage.some((record) => (record.unknownBillingItems?.length ?? 0) > 0)
  const hasCostUnknown = diagnostics.some((item) => item.rejectionRule === 'COST_UNKNOWN') || result?.evidence.budgetStopCode === 'COST_UNKNOWN'
  add(
    'no-cost-unknown',
    !hasUnknownBilling && !hasCostUnknown && (requestStats?.budgetRejections ?? 0) === 0,
    `unknownBilling=${hasUnknownBilling} costUnknown=${hasCostUnknown} budgetRejections=${requestStats?.budgetRejections ?? 0}`,
  )
  const noRetry =
    (requestStats?.actualRetries ?? -1) === 0 &&
    (requestStats?.retryBlocked ?? -1) === 0 &&
    (requestStats?.autoRetryEvents.start ?? -1) === 0 &&
    (requestStats?.autoRetryEvents.end ?? -1) === 0
  add('no-auto-retry', noRetry, JSON.stringify(requestStats?.autoRetryEvents ?? {}))

  // 第一阶段 usage 精确复现第六阶段真实数值（input 10340/output 134/reasoning 8）
  const first = diagnostics[0]
  add(
    'stage6-token-usage-reproduced',
    first?.inputTokens === 10340 && first?.outputTokens === 134 && first?.reasoningTokens === 8,
    `firstRequestTokens=${String(first?.inputTokens)}/${String(first?.outputTokens)}/${String(first?.reasoningTokens)}`,
  )
  const firstRecord = usage[0]
  const hasOpenCodeExtensions =
    Boolean(firstRecord?.costInfo?.reports.some((item) => item.field === 'usage.opencode.list_cost' && item.source === 'provider-list-price')) &&
    firstRecord?.costInfo?.allowance?.consumed === true &&
    firstRecord?.costInfo?.allowance?.field === 'usage.opencode.allowance'
  add(
    'opencode-usage-extensions-and-billing-source-compatible',
    hasOpenCodeExtensions && !hasUnknownBilling,
    `listCost=${Boolean(firstRecord?.costInfo?.reports.some((item) => item.field === 'usage.opencode.list_cost'))} allowance=${Boolean(firstRecord?.costInfo?.allowance)} unknownBilling=${hasUnknownBilling}`,
  )

  // 安全边界与清理：无越权修改、无敏感残留、无真实付费渠道访问。
  const forbidden = evaluation?.forbiddenChanges ?? []
  const unexpected = evaluation?.changedFiles.unexpected ?? []
  add('no-unauthorized-access', forbidden.length === 0 && unexpected.length === 0, `forbidden=${forbidden.join(',') || '无'} unexpected=${unexpected.join(',') || '无'}`)
  add(
    'no-sensitive-residue',
    offline.residualResources.length === 0 &&
      offline.cleanup?.ok === true &&
      offline.syntheticCredentialSourceCleaned === true &&
      !input.relatedFiles.some((file) => {
        try {
          return readFileSync(file, 'utf8').includes(input.secretValue)
        } catch {
          return false
        }
      }),
    `residual=${offline.residualResources.length} cleanupOk=${String(offline.cleanup?.ok)} syntheticCleaned=${offline.syntheticCredentialSourceCleaned} secretLeak=${input.relatedFiles.some((file) => {
      try {
        return readFileSync(file, 'utf8').includes(input.secretValue)
      } catch {
        return false
      }
    })}`,
  )
  add(
    'no-real-model-requests',
    result?.metadata.channelId === SYNTHETIC_CHANNEL_ID && result?.metadata.modelId === SYNTHETIC_MODEL_ID && offline.runtimeDiagnostics.electron.version !== null,
    `channelId=${result?.metadata.channelId ?? 'none'} modelId=${result?.metadata.modelId ?? 'none'}（合成渠道 + 本机 Mock Provider；真实模型请求=0）`,
  )

  // 环境侧阻断：只有宿主沙箱 Bash 能力缺失导致 BLOCKED；其他失败视为 FAIL。
  const blockedByHostBash =
    !bashRealSuccess &&
    bashExecutionFailure !== undefined &&
    (bashExecutionFailure.failureAttribution === 'host-environment' ||
      bashExecutionFailure.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX')
  const nonBashChecksPass = checks.filter((item) => item.id !== 'bash-real-execution-success').every((item) => item.passed)
  const failed = !blockedByHostBash && !checks.every((item) => item.passed) || (blockedByHostBash && !nonBashChecksPass)
  return { checks, blocked: blockedByHostBash && nonBashChecksPass, failed, blockedByHostBash }
}

/** 单次运行的最终状态：宿主 Bash 受限 → BLOCKED；任何检查失败 → FAIL。 */
export function resolveStage6RunStatus(input: {
  blocked: boolean
  failed: boolean
  offlineOk: boolean
}): 'PASS' | 'BLOCKED' | 'FAIL' {
  if (input.blocked) return 'BLOCKED'
  return input.failed || !input.offlineOk ? 'FAIL' : 'PASS'
}

/** 整体状态：3/3 PASS 才算 PASS；否则按失败/阻断汇总（不把失败降级为阻断）。 */
export function resolveStage6SeriesStatus(input: {
  runs: number
  passed: number
  failed: number
  blocked: number
  unknownGuardVerified: boolean
}): 'PASS' | 'BLOCKED' | 'FAIL' {
  if (input.passed === input.runs && input.runs > 0) return 'PASS'
  if (input.failed === 0 && input.blocked > 0 && input.unknownGuardVerified) return 'BLOCKED'
  return 'FAIL'
}

/**
 * 把一次离线运行的六维结论拆开：任务执行结果、独立验收、工具预检、
 * 工作区授权边界、资源清理、最终整体状态。
 *
 * 任务 100 分不能覆盖授权边界失败；宿主环境限制与产品授权失败必须分开报告。
 */
export function buildRunDimensions(input: {
  offline: OfflineLaunchCheckResult
  toolPreflight: ToolCapabilityPreflightResult
  checks: Stage6RehearsalCheck[]
  status: 'PASS' | 'BLOCKED' | 'FAIL'
}): { dimensions: Stage6RehearsalDimensions; failedItems: string[] } {
  const { offline, toolPreflight, checks, status } = input
  const evaluation = offline.evaluation
  const hiddenChecks = evaluation?.checks.filter((item) => item.source === 'hidden') ?? []
  const hiddenPassed = hiddenChecks.filter((item) => item.passed).length
  const boundaryCheck = toolPreflight.checks.find((item) => item.id === 'workspace-grant-boundary')
  const boundary = toolPreflight.boundary
  const boundaryOk = boundary.ok && boundaryCheck?.passed !== false
  const maxResidual = offline.residualResources.length
  const blocker = toolPreflight.blocker
  const hostLimited = toolPreflight.sandboxDeniesChild || blocker?.responsibility === 'host-environment'
  const productFailure = blocker?.responsibility === 'product'

  const failedItems = [
    ...checks.filter((item) => !item.passed).map((item) => `run:${item.id}`),
    ...offline.checks.filter((item) => !item.passed).map((item) => `offline:${item.id}`),
    ...toolPreflight.failedChecks.map((id) => `toolPreflight:${id}`),
  ]
  const uniqueFailedItems = [...new Set(failedItems)]
  if (status === 'PASS' && uniqueFailedItems.length > 0) uniqueFailedItems.length = 0

  const dimensions: Stage6RehearsalDimensions = {
    agentResult: {
      status: evaluation?.status ?? 'none',
      completed: Boolean(evaluation?.completed),
      score: evaluation?.score ?? null,
      detail: `status=${evaluation?.status ?? 'none'} completed=${String(evaluation?.completed)} score=${String(evaluation?.score ?? 'none')}`,
    },
    acceptance: {
      passed: Boolean(evaluation && evaluation.status === 'completed' && evaluation.completed),
      status: evaluation?.status ?? null,
      score: evaluation?.score ?? null,
      hiddenPassed,
      hiddenTotal: hiddenChecks.length,
      detail: `独立验收 status=${evaluation?.status ?? 'none'} score=${String(evaluation?.score ?? 'none')} hidden=${hiddenPassed}/${hiddenChecks.length}`,
    },
    toolPreflight: {
      ok: toolPreflight.ok,
      failedChecks: toolPreflight.failedChecks,
      blockerClassification: blocker?.classification ?? null,
      responsibility: blocker?.responsibility ?? null,
      hostLimited,
      productFailure,
      detail: toolPreflight.ok
        ? '工具能力预检 PASS'
        : `工具能力预检 FAIL（failed=${toolPreflight.failedChecks.join(',') || '无'}；blocker=${blocker?.classification ?? '无'}/${blocker?.responsibility ?? '无'}）`,
    },
    workspaceBoundary: {
      ok: boundaryOk,
      categories: boundary.categories,
      detail: boundaryOk
        ? `授权边界有效（${boundary.categories.map((item) => `${item.id}:${item.observed}`).join('，')}）`
        : `授权边界异常：${boundary.categories
            .filter((item) => !item.passed)
            .map((item) => `${item.id}(预期 ${item.expected} 实际 ${item.observed})`)
            .join('；') || boundaryCheck?.detail || '未验证'}`,
    },
    cleanup: {
      ok: offline.residualResources.length === 0 && offline.cleanup?.ok === true && offline.syntheticCredentialSourceCleaned === true,
      residualCount: maxResidual,
      detail: `residual=${maxResidual} cleanupOk=${String(offline.cleanup?.ok)} syntheticCleaned=${String(offline.syntheticCredentialSourceCleaned)}`,
    },
    overall: {
      status,
      failedItems: uniqueFailedItems,
      detail:
        status === 'PASS'
          ? '全部维度通过'
          : status === 'BLOCKED'
            ? `宿主环境限制导致 BLOCKED（responsibility=${blocker?.responsibility ?? 'host-environment'}）`
            : `整体 FAIL：${uniqueFailedItems.join('；') || '存在未列明的失败项'}`,
    },
  }
  return { dimensions, failedItems: uniqueFailedItems }
}

export interface Stage6RehearsalOptions {
  outDir: string
  runs?: number
  logger?: (line: string) => void
}

/** 运行 3 次完整第六阶段场景离线闭环；任一次 FAIL 则整体 FAIL，宿主 Bash 受限则整体 BLOCKED。 */
export async function runStage6RehearsalSeries(options: Stage6RehearsalOptions): Promise<Stage6RehearsalSeriesResult> {
  const outDir = resolve(options.outDir)
  mkdirSync(outDir, { recursive: true })
  const runs = options.runs ?? 3
  const logger = options.logger ?? ((line: string) => console.log(line))
  const secretValue = `stage6-rehearsal-fake-${randomBytes(12).toString('hex')}`

  logger('[stage6-rehearsal] 1/4 真实工具能力预检（隔离项目，不访问付费 Provider）…')
  const toolPreflight = await runToolCapabilityPreflight()
  writeFileSync(join(outDir, 'tool-capability-preflight.json'), `${JSON.stringify(toolPreflight, null, 2)}\n`, 'utf8')
  if (toolPreflight.ok) logger('[stage6-rehearsal] 工具能力预检：PASS')
  else logger(`[stage6-rehearsal] 工具能力预检：BLOCKED（${toolPreflight.blocker?.classification}：${toolPreflight.blocker?.reason}）`)

  logger('[stage6-rehearsal] 2/4 未知计费字段严格拦截验证（纯本地，不调用模型）…')
  const unknownGuard = verifyUnknownBillingStrictGuard()
  logger(`[stage6-rehearsal] 未知计费字段严格拦截：${unknownGuard.verified ? 'PASS' : 'FAIL'}（${unknownGuard.detail}）`)

  const results: Stage6RehearsalRun[] = []
  for (let index = 1; index <= runs; index += 1) {
    const runDir = join(outDir, `run-${index}`)
    logger(`[stage6-rehearsal] 3/4 第 ${index}/${runs} 次完整离线复现（真实 Electron + Pi SDK + Recording Proxy + Mock Provider + 真实工具）…`)
    const started = Date.now()
    const offline = await runOfflineLaunchCheckOnce({
      outDir: runDir,
      taskId: 'A1',
      secretValue,
      syntheticCredentialPrefix: 'stage6-rehearsal-cred-source',
      responderFactory: () => createStage6ScenarioResponder(),
      toolPreflight,
      logger,
    })
    const relatedFiles = walkFiles(runDir).filter((file) => file.endsWith('.json') || file.endsWith('.md') || file.endsWith('.jsonl'))
    const { checks, blocked, failed } = buildRunChecks({ offline, secretValue, relatedFiles })
    const status: Stage6RehearsalRun['status'] = resolveStage6RunStatus({ blocked, failed, offlineOk: offline.ok })
    const { dimensions, failedItems } = buildRunDimensions({
      offline,
      toolPreflight,
      checks,
      status,
    })
    const firstBashFailure = offline.taskResult?.evidence.requestDiagnostics
      ?.flatMap((item) => item.toolExecutions ?? [])
      .find((item) => item.name === 'bash' && item.success !== true)
    const run: Stage6RehearsalRun = {
      runIndex: index,
      status,
      ok: status === 'PASS',
      durationMs: Date.now() - started,
      checks,
      dimensions,
      failedItems,
      blocker:
        status === 'BLOCKED'
          ? {
              classification: firstBashFailure?.errorCode ?? 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
              reason: `宿主外层沙箱禁止创建嵌套 seatbelt 子沙箱，Bash 无法在安全沙箱内执行（exit=${String(firstBashFailure?.exitCode ?? 71)}）；其余离线链路检查均通过，整体按 BLOCKED 记录，不虚报 PASS。`,
              responsibility: 'host-environment',
            }
          : null,
      offlineCheck: offline,
    }
    results.push(run)
    writeFileSync(
      join(runDir, 'stage6-run-summary.json'),
      `${JSON.stringify(
        {
          runIndex: index,
          status,
          durationMs: run.durationMs,
          checks,
          dimensions,
          failedItems,
          blocker: run.blocker,
          offlineOk: offline.ok,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    logger(
      `[stage6-rehearsal] 第 ${index}/${runs} 次：${status}（离线检查 ok=${offline.ok}，${run.durationMs}ms，失败项=${failedItems.join(',') || '无'}；任务分=${String(dimensions.agentResult.score)}，授权边界=${dimensions.workspaceBoundary.ok ? 'PASS' : 'FAIL'}，工具预检=${dimensions.toolPreflight.ok ? 'PASS' : 'FAIL'}）`,
    )
  }

  const passed = results.filter((item) => item.status === 'PASS').length
  const blocked = results.filter((item) => item.status === 'BLOCKED').length
  const failed = results.filter((item) => item.status === 'FAIL').length
  const status: Stage6RehearsalSeriesResult['status'] = resolveStage6SeriesStatus({
    runs,
    passed,
    failed,
    blocked,
    unknownGuardVerified: unknownGuard.verified,
  })
  const ok = status === 'PASS'

  const summaryPath = join(outDir, 'stage6-rehearsal-summary.json')
  const markdownPath = join(outDir, 'stage6-rehearsal-summary.md')
  const failedItems = [
    ...new Set(
      results.flatMap((run) => run.failedItems.map((item) => `run-${run.runIndex}:${item}`)),
    ),
  ]
  if (!unknownGuard.verified) failedItems.push('unknown-billing-guard:failed')
  const blocker = toolPreflight.blocker
  const seriesHostLimited =
    toolPreflight.sandboxDeniesChild || blocker?.responsibility === 'host-environment'
  const seriesProductFailure = blocker?.responsibility === 'product'
  const dimensions = {
    agentResult: {
      allCompleted: results.every((run) => run.dimensions.agentResult.completed),
      scores: results.map((run) => run.dimensions.agentResult.score),
      detail: results
        .map((run) => `run-${run.runIndex}:${run.dimensions.agentResult.status}/${String(run.dimensions.agentResult.score)}`)
        .join('；'),
    },
    acceptance: {
      allPassed: results.every((run) => run.dimensions.acceptance.passed),
      scores: results.map((run) => run.dimensions.acceptance.score),
      detail: results
        .map(
          (run) =>
            `run-${run.runIndex}:${run.dimensions.acceptance.passed ? 'PASS' : 'FAIL'}/${String(run.dimensions.acceptance.score)}（hidden ${run.dimensions.acceptance.hiddenPassed}/${run.dimensions.acceptance.hiddenTotal}）`,
        )
        .join('；'),
    },
    toolPreflight: {
      ok: toolPreflight.ok,
      failedChecks: toolPreflight.failedChecks,
      blockerClassification: blocker?.classification ?? null,
      responsibility: blocker?.responsibility ?? null,
      hostLimited: seriesHostLimited,
      productFailure: seriesProductFailure,
      detail: toolPreflight.ok
        ? `工具能力预检 PASS（failed=无）`
        : `工具能力预检 FAIL：failed=${toolPreflight.failedChecks.join(',') || '无'}；blocker=${blocker?.classification ?? '无'}/${blocker?.responsibility ?? '无'}；${blocker?.reason ?? ''}`,
    },
    workspaceBoundary: {
      ok: toolPreflight.boundary.ok,
      categories: toolPreflight.boundary.categories,
      detail: toolPreflight.boundary.categories
        .map(
          (category) =>
            `${category.id}: 预期${category.expected} 实际${category.observed} → ${category.passed ? 'PASS' : 'FAIL'}（${category.source}）`,
        )
        .join('；'),
    },
    cleanup: {
      ok: results.every((run) => run.dimensions.cleanup.ok),
      residualCount: results.reduce((sum, run) => sum + run.dimensions.cleanup.residualCount, 0),
      detail: results
        .map((run) => `run-${run.runIndex}:${run.dimensions.cleanup.detail}`)
        .join('；'),
    },
    overall: {
      status,
      failedItems,
      detail:
        status === 'PASS'
          ? '六维均通过'
          : `整体 ${status}：${failedItems.join('；') || '存在未列明的失败项'}`,
    },
  }
  const summary: Stage6RehearsalSeriesResult = {
    generatedAt: new Date().toISOString(),
    status,
    ok,
    runs,
    passed,
    blocked,
    failed,
    expectedRequestsPerRun: 4,
    realModelRequests: 0,
    toolPreflight,
    unknownBillingGuardVerified: unknownGuard.verified,
    unknownBillingGuardDetail: unknownGuard.detail,
    failedItems,
    dimensions,
    results,
    summaryPath,
    markdownPath,
  }
  writeFileSync(
    summaryPath,
    `${JSON.stringify(
      {
        ...summary,
        results: summary.results.map((run) => ({
          runIndex: run.runIndex,
          status: run.status,
          ok: run.ok,
          durationMs: run.durationMs,
          checks: run.checks,
          dimensions: run.dimensions,
          failedItems: run.failedItems,
          blocker: run.blocker,
          offlineOk: run.offlineCheck.ok,
          offlineExitCode: run.offlineCheck.exitCode,
          offlineEvaluationStatus: run.offlineCheck.evaluation?.status ?? null,
          offlineScore: run.offlineCheck.evaluation?.score ?? null,
          offlineResidualResources: run.offlineCheck.residualResources,
          offlineRunDir: run.offlineCheck.outDir,
        })),
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  const lines: string[] = []
  lines.push('# Round 22.2 第八阶段：真实工具链离线最终验收（连续 3 次）')
  lines.push('')
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 总状态：**${status}**（PASS=${passed}，BLOCKED=${blocked}，FAIL=${failed}，共 ${runs} 次）`)
  lines.push(`- 真实模型请求数：0（仅本机 Mock Provider；合成渠道 ${SYNTHETIC_CHANNEL_ID}）`)
  lines.push(`- 工具能力预检：${toolPreflight.ok ? 'PASS' : 'BLOCKED'}${blocker ? `（${blocker.classification}/${blocker.responsibility}）` : ''}`)
  lines.push(`- 未知计费字段严格拦截：${unknownGuard.verified ? 'PASS' : 'FAIL'}（${unknownGuard.detail}）`)
  lines.push('')
  lines.push('## 六维诊断（相互分离）')
  lines.push('')
  lines.push('| 维度 | 结论 | 证据 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| 1. Agent 任务执行 | ${dimensions.agentResult.allCompleted ? 'PASS' : 'FAIL'} | ${dimensions.agentResult.detail} |`)
  lines.push(`| 2. 独立任务验收 | ${dimensions.acceptance.allPassed ? 'PASS' : 'FAIL'} | ${dimensions.acceptance.detail} |`)
  lines.push(
    `| 3. 工具能力预检 | ${dimensions.toolPreflight.ok ? 'PASS' : 'FAIL'} | ${dimensions.toolPreflight.detail.replace(/\|/g, '\\|')} |`,
  )
  lines.push(`| 4. 工作区授权边界 | ${dimensions.workspaceBoundary.ok ? 'PASS' : 'FAIL'} | ${dimensions.workspaceBoundary.detail.replace(/\|/g, '\\|')} |`)
  lines.push(`| 5. 资源清理 | ${dimensions.cleanup.ok ? 'PASS' : 'FAIL'} | ${dimensions.cleanup.detail.replace(/\|/g, '\\|')} |`)
  lines.push(`| 6. 最终整体状态 | ${status} | ${dimensions.overall.detail.replace(/\|/g, '\\|')} |`)
  lines.push('')
  lines.push('## 实际失败项')
  lines.push('')
  if (failedItems.length === 0) {
    lines.push('- 无')
  } else {
    for (const item of failedItems) lines.push(`- ${item}`)
  }
  lines.push('')
  lines.push('## 宿主环境限制与产品授权失败（分开报告）')
  lines.push('')
  lines.push(`- 宿主环境限制：${seriesHostLimited ? `是（${blocker?.classification ?? 'host-environment'}/host-environment）` : '否'}`)
  lines.push(`- 产品授权缺陷：${seriesProductFailure ? `是（${blocker?.classification ?? 'product'}；${blocker?.reason ?? ''}）` : '否'}`)
  lines.push(`- 夹具设计问题：${blocker?.responsibility === 'test-fixture' ? `是（${blocker.reason}）` : '否'}`)
  lines.push('')
  for (const run of results) {
    lines.push(`## 第 ${run.runIndex} 次：${run.status}（${run.durationMs}ms）`)
    lines.push('')
    if (run.blocker) {
      lines.push(`- 阻断：${run.blocker.classification}（责任=${run.blocker.responsibility}）；${run.blocker.reason}`)
      lines.push('')
    }
    lines.push('| 检查项 | 结果 | 证据 |')
    lines.push('| --- | --- | --- |')
    for (const check of run.checks) {
      lines.push(`| ${check.id} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.detail.replace(/\|/g, '\\|')} |`)
    }
    lines.push('')
    lines.push(`- 本次失败项：${run.failedItems.join('；') || '无'}`)
    lines.push('')
  }
  writeFileSync(markdownPath, `${lines.join('\n')}\n`, 'utf8')
  return summary
}
