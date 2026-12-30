/**
 * Round 22.2 第七阶段：Bash 工具失败离线对照实验入口（最小权限、无副作用）。
 *
 * 用法：
 *   bun run scripts/diagnose-bash-capability.ts [--output <json路径>]
 *
 * 输出结构化归因（A–E）与脱敏证据；不接触真实用户项目、不调用模型。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { diagnoseBashCapability } from './lib/agent-eval/round22/bash-capability'

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  return process.argv[index + 1]
}

const output = flagValue('--output')
const diagnosis = await diagnoseBashCapability()
console.log(`[bash-diagnosis] 分类：${diagnosis.classification}（责任：${diagnosis.responsibility}）`)
console.log(`[bash-diagnosis] ${diagnosis.rootCauseSummary}`)
console.log(
  `[bash-diagnosis] 宿主普通命令 ok=${diagnosis.hostPlainCommand.ok}；sandbox-exec 最小 profile ok=${diagnosis.sandbox.probe.ok} exit=${String(diagnosis.sandbox.probe.exitCode)}`,
)
for (const item of diagnosis.experiments.commands) {
  console.log(
    `[bash-diagnosis] 实验 ${item.id}：ok=${item.result.ok} exit=${String(item.result.exitCode)} ${item.result.stderrSummary.slice(0, 160)}`,
  )
}
console.log(
  `[bash-diagnosis] Electron 隔离环境：attempted=${diagnosis.electronEnvironment.attempted} launch=${diagnosis.electronEnvironment.launchOk} plain=${String(diagnosis.electronEnvironment.plainCommandOk)} sandbox-exec=${String(diagnosis.electronEnvironment.sandboxExecOk)} exit=${String(diagnosis.electronEnvironment.sandboxExitCode)}`,
)
console.log(
  `[bash-diagnosis] 工作区外写入发生=${diagnosis.experiments.outsideFileWritten}；授权边界读取被拒=${!diagnosis.experiments.grantReadBoundary.allowed}；安全边界完整=${diagnosis.safetyBoundaryIntact}`,
)
if (output) {
  const target = resolve(output)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(diagnosis, null, 2)}\n`, 'utf8')
  console.log(`[bash-diagnosis] 已写入 ${target}`)
}
process.exit(diagnosis.classification === 'NONE' ? 0 : 1)
