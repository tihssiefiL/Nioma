/**
 * Round 24.3.7：真实 Electron 页面能力检查 CLI（不调用模型、不连外网）。
 *
 * 用法：bun run scripts/round24.3.7-page-check.ts [--json]
 * 退出码：全部检查通过为 0；有失败或运行环境不可用为 1。
 */
import { runRealPageCheck } from './lib/agent-eval/round24.3.7/page-check-runner'

const asJson = process.argv.includes('--json')
const result = runRealPageCheck()
if (!result.available) {
  console.error(`[round24.3.7] 真实页面检查未运行：${result.reason ?? 'unknown'}`)
  process.exitCode = 1
} else {
  const failed = result.checks.filter((item) => !item.ok)
  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const check of result.checks) {
      console.log(`${check.ok ? 'PASS' : 'FAIL'} ${check.name} :: ${check.detail}`)
    }
    console.log(
      `[round24.3.7] 真实页面检查：${result.checks.length - failed.length}/${result.checks.length} 通过，截图落盘 ${result.savedShots} 张`,
    )
  }
  process.exitCode = failed.length === 0 ? 0 : 1
}
