/**
 * Round 22.2 第七阶段：第六阶段真实 A1 场景离线复现入口（连续 3 次）。
 *
 * 用法：
 *   bun run scripts/stage6-offline-rehearsal.ts [--output <dir>] [--runs 3]
 *
 * 仅使用真实 Electron + 真实 Pi SDK + Recording Proxy + 本机 Mock Provider + 真实工具；
 * 不访问真实付费渠道、不读取真实用户凭据、不触碰真实用户项目。
 */
import { resolve } from 'node:path'
const { ensureCompatibleRuntime } = await import('./lib/agent-eval/round22/runtime-env.ts')

try {
  ensureCompatibleRuntime(process.argv)
} catch (error) {
  console.error(`[stage6-rehearsal] 运行时校验失败：${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

const { runStage6RehearsalSeries } = await import('./lib/agent-eval/round22/stage6-rehearsal.ts')
const args = process.argv.slice(2)
const flagValue = (flag: string): string | undefined => {
  const index = args.indexOf(flag)
  const value = index >= 0 ? args[index + 1] : undefined
  return value && !value.startsWith('--') ? value : undefined
}
const output = resolve(flagValue('--output') ?? '../Nioma-doc/research/agent-eval/round22/raw/round22.2-stage7-stage6-offline-rehearsal')
const runsRaw = flagValue('--runs') ?? '3'
const runs = Number(runsRaw)
if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
  console.error(`[stage6-rehearsal] --runs 需要 1..10 的整数，收到：${runsRaw}`)
  process.exit(2)
}
const series = await runStage6RehearsalSeries({ outDir: output, runs, logger: (line) => console.log(line) })
console.log(`[stage6-rehearsal] 完成：${series.status}（PASS=${series.passed} BLOCKED=${series.blocked} FAIL=${series.failed}）；输出 ${series.summaryPath}`)
process.exitCode = series.status === 'PASS' ? 0 : series.status === 'BLOCKED' ? 2 : 1
