/**
 * Round 24.2.1 离线评测入口（不调用真实模型，不读写用户数据）。
 * 输出到 ../Nioma-doc/research/agent-eval/round24.2.1/：
 * - offline-comparison.json（34 场景 × A/B/C/D × 理想/真实条件）
 * - discovery-quality.json（独立工具发现基准）
 * - category-routing.json（运行时类别识别基准）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { evaluateOfflineModes2421 } from './lib/agent-eval/round24.2.1/offline-eval'
import { evaluateDiscoveryBenchmark } from './lib/agent-eval/round24.2.1/discovery-benchmark'
import { evaluateCategoryBenchmark } from './lib/agent-eval/round24.2.1/category-benchmark'
import { ROUND_2421_SCENARIOS } from './lib/agent-eval/round24.2.1/scenarios'

const outDir = process.argv[2] ?? resolve('../Nioma-doc/research/agent-eval/round24.2.1')
mkdirSync(outDir, { recursive: true })

const offline = await evaluateOfflineModes2421()
const discovery = evaluateDiscoveryBenchmark()
const category = evaluateCategoryBenchmark()

writeFileSync(resolve(outDir, 'offline-comparison.json'), `${JSON.stringify(offline, null, 2)}\n`, 'utf8')
writeFileSync(resolve(outDir, 'discovery-quality.json'), `${JSON.stringify(discovery, null, 2)}\n`, 'utf8')
writeFileSync(resolve(outDir, 'category-routing.json'), `${JSON.stringify(category, null, 2)}\n`, 'utf8')

console.log(
  JSON.stringify(
    {
      scenarios: ROUND_2421_SCENARIOS.length,
      realModelCalls: offline.realModelCalls,
      aggregates: Object.fromEntries(
        Object.entries(offline.aggregates).map(([key, item]) => [
          key,
          {
            avgFirstRequestEstimatedTokens: item.averageFirstRequestEstimatedTokens,
            avgFirstRequestToolSchemaEstimatedTokens: item.averageFirstRequestToolSchemaEstimatedTokens,
            totalCumulativeEstimatedTokens: item.totalCumulativeEstimatedTokens,
            totalExtraModelRoundTrips: item.totalExtraModelRoundTrips,
            discoveryAccuracy: item.discoveryAccuracy,
            categoryAccuracy: item.categoryAccuracy,
            fallbackCount: item.fallbackCount,
            toolCallSuccessRate: item.toolCallSuccessRate,
            flowCompletionRate: item.flowCompletionRate,
            taskGoalValidationPassRate: item.taskGoalValidationPassRate,
            falseCompletionRate: item.falseCompletionRate,
            partialCompletionRate: item.partialCompletionRate,
          },
        ]),
      ),
      discoveryRealistic: discovery.realistic.summary,
      discoveryIdeal: discovery.idealUpperBound.summary,
      categoryTestAccuracy: category.test.categoryAccuracy,
      categoryToolCoverage: category.toolCoverageByMode,
      outputDir: outDir,
    },
    null,
    2,
  ),
)
