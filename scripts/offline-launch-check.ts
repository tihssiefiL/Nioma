/**
 * Round 22.2 第三阶段：offline-launch-check 入口。
 *
 * 连续运行完整 A1 离线闭环（默认 3 次）：真实 Electron 启动 → 创建任务 →
 * 经 Recording Proxy 发起模型请求 → 工具读取项目 → 修改目标文件 → 运行验证 →
 * 独立验收 → 生成报告 → 关闭应用 → 清理全部临时资源。
 *
 * 仅使用本机 Mock Provider、合成渠道与假凭据；不访问真实付费渠道，
 * 不读取或复制真实用户凭据。
 */
import { resolve } from 'node:path'
const { ensureCompatibleRuntime } = await import('./lib/agent-eval/round22/runtime-env.ts')

try {
  ensureCompatibleRuntime(process.argv)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[offline-launch-check] 运行时校验失败：${message}`)
  const diagnostics = (error as { diagnostics?: unknown } | null)?.diagnostics
  if (diagnostics) console.error(JSON.stringify(diagnostics, null, 2))
  process.exit(2)
}

const { runOfflineLaunchCheckSeries } = await import('./lib/agent-eval/round22/offline-launch-check.ts')
const args = process.argv.slice(2)
const flagValue = (flag: string): string | undefined => {
  const index = args.indexOf(flag)
  const value = index >= 0 ? args[index + 1] : undefined
  return value && !value.startsWith('--') ? value : undefined
}
const runsRaw = flagValue('--runs') ?? '3'
const runs = Number(runsRaw)
if (!Number.isInteger(runs) || runs < 1 || runs > 10) {
  console.error(`[offline-launch-check] --runs 需要 1..10 的整数，收到：${runsRaw}`)
  process.exit(2)
}
const output = resolve(flagValue('--output') ?? '../Nioma-doc/research/agent-eval/round22/raw/round22.2-offline-launch-check')
const taskId = flagValue('--task') ?? 'A1'
const series = await runOfflineLaunchCheckSeries({
  runs,
  outDir: output,
  taskId,
  logger: (line) => console.log(line),
})
console.log(
  `[offline-launch-check] 完成：${series.runs.filter((item) => item.ok).length}/${runs} 次通过；输出目录 ${output}`,
)
process.exitCode = series.ok ? 0 : 1
