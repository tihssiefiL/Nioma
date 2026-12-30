/**
 * Round 24.2 离线三模式对比脚本（不调用真实模型，不读写用户数据）。
 * 输出 ../Nioma-doc/research/agent-eval/round24.2/offline-comparison.json
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { evaluateOfflineModes } from './lib/agent-eval/round24.2/offline-eval'

const outDir = process.argv[2] ?? resolve('../Nioma-doc/research/agent-eval/round24.2')
mkdirSync(outDir, { recursive: true })
const result = await evaluateOfflineModes()
writeFileSync(resolve(outDir, 'offline-comparison.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
console.log(
  JSON.stringify(
    {
      aggregates: Object.fromEntries(
        Object.entries(result.aggregates).map(([mode, item]) => [
          mode,
          {
            avgFirstRequestTotal: Math.round(item.averageFirstRequestEstimatedTokens),
            avgFirstRequestToolSchema: Math.round(item.averageFirstRequestToolSchemaEstimatedTokens),
            totalCumulative: item.totalCumulativeEstimatedTokens,
            extraModelRoundTrips: item.totalExtraModelRoundTrips,
            discoverySuccessRate: item.discoverySuccessRate,
            toolCallSuccessRate: item.toolCallSuccessRate,
            taskCompletionRate: item.taskCompletionRate,
            fallbackCount: item.fallbackCount,
            stablePrefixChanges: item.stablePrefixChanges,
            cumulativeHigher: item.scenariosWithCumulativeCostHigherThanA,
          },
        ]),
      ),
      acceptance: result.acceptance,
    },
    null,
    2,
  ),
)
