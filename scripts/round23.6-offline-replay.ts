/**
 * Round 23.7：对 23.6 首批三项真实记录做只读离线重判与诊断重放。
 *
 * 不调用真实模型、不修改 raw/round23.6-batch-1、不修改原始评分。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  renderRound236ReplayMarkdown,
  replayRound236Batch,
} from './lib/agent-eval/round23/round23.6-replay'

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const args = process.argv.slice(2)
const rawDir = resolve(
  argValue(args, '--raw') ??
    '../Nioma-doc/research/agent-eval/round23/raw/round23.6-batch-1',
)
const outDir = resolve(
  argValue(args, '--out') ??
    '../Nioma-doc/research/agent-eval/round23/raw/round23.6-batch-1-replay',
)
const summaryPath = resolve(
  argValue(args, '--summary') ??
    '../Nioma-doc/research/agent-eval/round23/round23.7-batch-1-offline-replay.md',
)

const result = replayRound236Batch(rawDir, outDir)
const markdown = renderRound236ReplayMarkdown(result)
mkdirSync(outDir, { recursive: true })
mkdirSync(resolve(summaryPath, '..'), { recursive: true })
writeFileSync(join(outDir, 'round23.6-offline-replay.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
writeFileSync(join(outDir, 'round23.6-offline-replay.md'), markdown, 'utf8')
writeFileSync(summaryPath, markdown, 'utf8')
console.log(
  `[round23.7] 只读离线重判完成：${result.tasks.length} 项；诊断请求 ${result.diagnostics.requestCount} 次；输出 ${outDir}`,
)
