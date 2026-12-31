/**
 * Round 24.3.3：生成离线优化前后对比报告（确定性 Mock 轨迹，不调用真实模型）。
 *
 * 用法：
 *   bun run scripts/round24.3.3-offline-compare.ts --out ../Nioma-doc/research/agent-eval/round24.3.3/offline-comparison.json
 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { runOfflineComparison } from './lib/agent-eval/round24.3.3/offline-comparison'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const outIndex = args.indexOf('--out')
  const outPath = resolve(outIndex >= 0 ? (args[outIndex + 1] ?? '') : 'offline-comparison.json')
  const comparison = await runOfflineComparison()
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(
    outPath,
    `${JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        realModelCalls: 0,
        ...comparison,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  console.log(
    JSON.stringify(
      {
        outPath,
        realModelCalls: 0,
        baseline: comparison.baseline,
        improved: comparison.improved,
      },
      null,
      2,
    ),
  )
}

await main()
