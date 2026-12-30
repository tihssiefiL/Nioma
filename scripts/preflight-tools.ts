/**
 * Round 22.2 第七阶段：真实执行前工具能力预检入口。
 *
 * 用法：
 *   bun run scripts/preflight-tools.ts [--output <json路径>]
 *
 * 只调用真实 Nioma 工具实现（隔离临时项目），不调用模型、不读取真实项目/凭据。
 * 返回码：0 = 全部通过；1 = 存在阻断项（输出明确阻断原因与责任归属）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import {
  renderToolCapabilityPreflightMarkdown,
  runToolCapabilityPreflight,
} from './lib/agent-eval/round22/tool-capability-preflight'

function flagValue(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index < 0) return undefined
  return process.argv[index + 1]
}

const output = flagValue('--output')
const result = await runToolCapabilityPreflight()
console.log(renderToolCapabilityPreflightMarkdown(result))
if (output) {
  const target = resolve(output)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  console.log(`[tool-preflight] 已写入 ${target}`)
}
process.exit(result.ok ? 0 : 1)
