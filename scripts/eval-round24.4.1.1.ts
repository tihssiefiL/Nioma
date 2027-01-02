/**
 * Round 24.4.1.1 产物生成入口（不发起真实模型请求）。
 *
 * 用法：
 *   bun run scripts/eval-round24.4.1.1.ts --mode discovery --out-dir ../Nioma-doc/research/agent-eval/round24.4.1.1
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runDiscoveryComparison } from './lib/agent-eval/round24.4.1/discovery-comparison'

function parse(argv: string[]) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let mode = 'discovery'
  let outDir = resolve(repoRoot, '..', 'Nioma-doc', 'research', 'agent-eval', 'round24.4.1.1')
  let repeats = 3
  let faultRepeats = 1
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--mode' && next) {
      mode = next
      i += 1
    } else if (arg === '--out-dir' && next) {
      outDir = resolve(next)
      i += 1
    } else if (arg === '--repeats' && next) {
      repeats = Number(next)
      i += 1
    } else if (arg === '--fault-repeats' && next) {
      faultRepeats = Number(next)
      i += 1
    }
  }
  return { mode, outDir, repeats, faultRepeats }
}

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2))
  if (args.mode !== 'discovery') throw new Error(`不支持的 --mode：${args.mode}`)
  mkdirSync(args.outDir, { recursive: true })
  const report = await runDiscoveryComparison({
    repeats: args.repeats,
    faultRepeats: args.faultRepeats,
  })
  const path = join(args.outDir, 'discovery-cost-comparison.json')
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(
    JSON.stringify(
      {
        discoveryReport: path,
        normalRuns: report.normalRuns.length,
        faultRuns: report.faultRuns.length,
        realModelCalls: report.realModelCalls,
        costAnalysis: report.costAnalysis,
      },
      null,
      2,
    ),
  )
}

main().catch((error) => {
  console.error('[eval-round24.4.1.1] 失败：', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
