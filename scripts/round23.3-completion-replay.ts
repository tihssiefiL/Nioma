/**
 * Round 23.3 离线重放 CLI：读取 23.2 真实 A1 记录（只读），输出新收尾机制的
 * 离线重放结果。不调用任何真实模型，不修改原始评测文件或预算。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  loadRound232Trace,
  renderCompletionReplayMarkdown,
  replayCompletionFromTrace,
} from './lib/agent-eval/round23/completion-replay'

function argValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  if (index < 0) return undefined
  const value = args[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

const args = process.argv.slice(2)
const rawDir = resolve(
  argValue(args, '--raw') ??
    '../Nioma-doc/research/agent-eval/round23/raw/round23.2-a1-64k-real-run',
)
const outDir = resolve(argValue(args, '--out') ?? '../Nioma-doc/research/agent-eval/round23')
const trace = loadRound232Trace(rawDir)
const result = replayCompletionFromTrace(trace)
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'round23.3-offline-replay.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
writeFileSync(
  join(outDir, 'round23.3-offline-replay.md'),
  renderCompletionReplayMarkdown(result),
  'utf8',
)
console.log(
  `[round23.3] 离线重放完成：${result.scenarios.length} 个场景 → ${join(outDir, 'round23.3-offline-replay.md')}`,
)
