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
import { runToolCapabilityPreflight, type ToolCapabilityPreflightResult } from './tool-capability-preflight'
import { extractUsageFromObject } from './usage-capture'
import { BudgetController } from './budget'
import { DEFAULT_PRICING } from './preflight'
import type { MockResponder } from '../types'

export interface Stage6RehearsalCheck {
  id: string
  passed: boolean
  detail: string
}

export interface Stage6RehearsalRun {
  runIndex: number
  status: 'PASS' | 'BLOCKED' | 'FAIL'
  ok: boolean
  durationMs: number
  checks: Stage6RehearsalCheck[]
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
  return { checks, blocked: blockedByHostBash && nonBashChecksPass, failed }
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
    const status: Stage6RehearsalRun['status'] = blocked
      ? 'BLOCKED'
      : failed || !offline.ok
        ? 'FAIL'
        : 'PASS'
    const firstBashFailure = offline.taskResult?.evidence.requestDiagnostics
      ?.flatMap((item) => item.toolExecutions ?? [])
      .find((item) => item.name === 'bash' && item.success !== true)
    const run: Stage6RehearsalRun = {
      runIndex: index,
      status,
      ok: status === 'PASS',
      durationMs: Date.now() - started,
      checks,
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
          blocker: run.blocker,
          offlineOk: offline.ok,
        },
        null,
        2,
      )}\n`,
      'utf8',
    )
    logger(
      `[stage6-rehearsal] 第 ${index}/${runs} 次：${status}（离线检查 ok=${offline.ok}，${run.durationMs}ms，失败项=${checks.filter((item) => !item.passed).map((item) => item.id).join(',') || '无'}）`,
    )
  }

  const passed = results.filter((item) => item.status === 'PASS').length
  const blocked = results.filter((item) => item.status === 'BLOCKED').length
  const failed = results.filter((item) => item.status === 'FAIL').length
  const status: Stage6RehearsalSeriesResult['status'] =
    passed === runs && runs > 0
      ? 'PASS'
      : failed === 0 && blocked > 0 && unknownGuard.verified
        ? 'BLOCKED'
        : 'FAIL'
  const ok = status === 'PASS'

  const summaryPath = join(outDir, 'stage6-rehearsal-summary.json')
  const markdownPath = join(outDir, 'stage6-rehearsal-summary.md')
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
  lines.push('# Round 22.2 第七阶段：第六阶段真实场景离线复现（连续 3 次）')
  lines.push('')
  lines.push(`- 生成时间：${summary.generatedAt}`)
  lines.push(`- 总状态：**${status}**（PASS=${passed}，BLOCKED=${blocked}，FAIL=${failed}，共 ${runs} 次）`)
  lines.push(`- 真实模型请求数：0（仅本机 Mock Provider；合成渠道 ${SYNTHETIC_CHANNEL_ID}）`)
  lines.push(`- 工具能力预检：${toolPreflight.ok ? 'PASS' : 'BLOCKED'}${toolPreflight.blocker ? `（${toolPreflight.blocker.classification}/${toolPreflight.blocker.responsibility}）` : ''}`)
  lines.push(`- 未知计费字段严格拦截：${unknownGuard.verified ? 'PASS' : 'FAIL'}（${unknownGuard.detail}）`)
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
  }
  writeFileSync(markdownPath, `${lines.join('\n')}\n`, 'utf8')
  return summary
}
