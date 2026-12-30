/**
 * Round 23 离线对照 CLI：读取第十四阶段真实 A1 轨迹（只读），写出离线对照结果。
 *
 * 不调用任何真实模型，不修改原始评测文件，不改变真实执行预算/授权。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  buildOfflineComparison,
  loadRealBaseline,
  renderOfflineComparisonMarkdown,
} from './lib/agent-eval/round23/offline-compare'

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const args = process.argv.slice(2)
const rawDir = resolve(
  argValue(args, '--raw') ??
    '../Nioma-doc/research/agent-eval/round22/raw/round22.2-stage14-a1-64k-real-run',
)
const outDir = resolve(argValue(args, '--out') ?? '../Nioma-doc/research/agent-eval/round23')
const baseline = loadRealBaseline(rawDir)
const result = buildOfflineComparison(baseline)
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'offline-comparison.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
writeFileSync(join(outDir, 'offline-comparison.md'), renderOfflineComparisonMarkdown(result), 'utf8')
console.log(
  `[round23] 离线对照完成：${result.scenarios.length} 个方案 → ${join(outDir, 'offline-comparison.md')}`,
)
