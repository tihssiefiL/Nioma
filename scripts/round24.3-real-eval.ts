/**
 * Round 24.3 真实评测入口（默认 dry-run；不显式授权绝不调用模型）。
 *
 * 用法（dry-run，默认，不发起任何网络请求）：
 *   bun run scripts/round24.3-real-eval.ts --provider openai-compatible --model <model> \
 *     --modes A,B,C,D --scenarios simple_qa,single_file_fix --max-requests 40 \
 *     --report ../Nioma-doc/research/agent-eval/round24.3/dry-run-report.json
 *
 * 真实执行（必须显式授权，由用户自行决定）：
 *   NIOMA_EVAL_API_KEY=... NIOMA_EVAL_BASE_URL=... NIOMA_EVAL_REAL_AUTHORIZED=1 \
 *   bun run scripts/round24.3-real-eval.ts --real --authorize-real-eval \
 *     --provider openai-compatible --model <model> --max-requests 40 \
 *     --max-input-tokens 500000 --max-output-tokens 100000 --max-total-tokens 600000 \
 *     --price-input-per-mtok <价格> --price-output-per-mtok <价格> \
 *     --price-cache-read-per-mtok <缓存读取价格，可选> \
 *     --price-cache-write-per-mtok <缓存写入价格，可选> \
 *     --max-cost <预算> --resume \
 *     [--finalization off|reserve] [--progress-governor off|shadow|remind] [--repeat N]
 *
 * Round 24.3.3 说明：
 * - --finalization reserve：为最终回复预留最后一次请求（默认 off，不改变既有行为）；
 * - --progress-governor shadow|remind：重复调用/无进展诊断（默认 shadow，remind 才有界提醒，不阻断工具）；
 * - 两个开关对 A/D 模式同时生效，用于 24.3.4 配对复验。
 *
 * 安全边界：
 * - 默认 dry-run，不发起任何网络请求；真实执行需显式授权 + 凭据环境变量；
 * - 请求前按完整 HTTP 请求体字节上界预留预算并原子写入 checkpoint；
 * - 严格预算模式（默认开启）无法建立可靠输入上界或价格未知且设置费用上限时拒绝执行；
 * - 断点续跑继承累计预算与未确认预留，同一 runId 禁止并发执行。
 */
import { parseRealEvalConfig, ConfigError } from './lib/agent-eval/round24.3/config'
import { buildDryRunReport, runRealEval, writeReportFile } from './lib/agent-eval/round24.3/runner'

async function main(): Promise<void> {
  let parsed
  try {
    parsed = parseRealEvalConfig(process.argv.slice(2), process.env)
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[round24.3] 配置错误：${error.message}`)
      process.exit(2)
    }
    throw error
  }
  const { config, warnings } = parsed
  if (config.dryRun) {
    const report = await buildDryRunReport(config, warnings)
    writeReportFile(config.reportPath, report)
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          realModelCalls: 0,
          reportPath: config.reportPath,
          plannedTasks: report.plan?.length ?? 0,
          estimatedRequests: report.budget?.estimatedRequests,
          estimatedRequestsWithinLimit: report.budget?.estimatedRequestsWithinLimit,
          estimatedInputTokensLocalChars4: report.budget?.estimatedInputTokensLocalChars4,
          tokenEstimateLabel: 'local chars/4 estimate — not a hard bound, not real billing',
          strictBudget: config.strictBudget,
          maxTotalTokens: config.maxTotalTokens,
          estimatedCost: report.budget?.estimatedCost,
          warnings,
        },
        null,
        2,
      ),
    )
    return
  }
  const controller = new AbortController()
  const onSignal = () => controller.abort(new Error('cancelled'))
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    const report = await runRealEval(config, { signal: controller.signal })
    writeReportFile(config.reportPath, report)
    console.log(
      JSON.stringify(
        {
          dryRun: false,
          reportPath: config.reportPath,
          realModelCalls: report.realModelCalls,
          thisRunBudget: report.summary?.thisRunBudget,
          cumulativeBudget: report.summary?.cumulativeBudget,
          summary: report.summary,
        },
        null,
        2,
      ),
    )
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }
}

main().catch((error) => {
  console.error(`[round24.3] 失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
