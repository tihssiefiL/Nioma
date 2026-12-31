/**
 * Round 22.2 第七阶段：统一验证命令运行时入口。
 *
 * 用法：
 *   bun run scripts/run-tool.ts vitest run [vitest args...]
 *   bun run scripts/run-tool.ts tsc --noEmit
 *   bun run scripts/run-tool.ts electron-vite build
 *   bun run scripts/run-tool.ts bun-script scripts/smoke.ts [args...]
 *   bun run scripts/run-tool.ts diagnose [--json]
 *
 * 环境变量：
 *   NIOMA_NODE_BINARY / NIOMA_BUN_BINARY  显式指定运行时（绝对路径）
 *   NIOMA_RUNTIME_DIAGNOSTICS=1           总是输出完整运行时诊断 JSON（stderr）
 */
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  collectValidationRuntimeDiagnostics,
  findRepoRoot,
  resolveToolEntrypoint,
  selectValidationRuntime,
} from './lib/runtime-select'

function emitDiagnostics(diagnostics: ReturnType<typeof collectValidationRuntimeDiagnostics>, forceJson: boolean): void {
  if (forceJson || process.env.NIOMA_RUNTIME_DIAGNOSTICS === '1') {
    console.error(`[runtime-diagnostics] ${JSON.stringify(diagnostics, null, 2)}`)
  }
}

const [, , command, ...rest] = process.argv

if (!command || command === 'diagnose') {
  const diagnostics = collectValidationRuntimeDiagnostics()
  console.log(JSON.stringify(diagnostics, null, 2))
  if (!diagnostics.selected) {
    console.error(
      `[runtime] 未找到兼容运行时：Node >= ${diagnostics.requirement.nodeMinimum}（优先 >= ${diagnostics.requirement.nodePreferred}）或 Bun >= ${diagnostics.requirement.bunMinimum}`,
    )
    process.exit(1)
  }
  process.exit(0)
}

const repoRoot = findRepoRoot()
let entrypoint: ReturnType<typeof resolveToolEntrypoint>
try {
  entrypoint = resolveToolEntrypoint(command, rest, repoRoot)
} catch (error) {
  console.error(`[runtime] ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

const diagnostics = collectValidationRuntimeDiagnostics()
const selection = selectValidationRuntime()
const selected =
  command === 'bun-script'
    ? selection.candidates.find((item) => item.kind === 'bun' && item.compatible) ?? null
    : selection.selected
if (!selected) {
  console.error(
    `[runtime] 未找到兼容运行时：Node >= ${diagnostics.requirement.nodeMinimum}（优先 >= ${diagnostics.requirement.nodePreferred}）或 Bun >= ${diagnostics.requirement.bunMinimum}`,
  )
  console.error(`[runtime] 已检查候选：${selection.candidates.map((item) => `${item.kind}@${item.path}=${item.version ?? 'UNKNOWN'}（${item.reason ?? 'ok'}）`).join('；') || '无'}`)
  emitDiagnostics(diagnostics, true)
  process.exit(1)
}

// 把所选运行时目录放到子进程 PATH 最前（只影响本次子进程环境，不修改用户全局 PATH）。
const binDir = dirname(selected.path)
const childEnv: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (typeof value !== 'string') continue
  // Windows 可能以 Path 传入，避免子进程同时收到 Path 和仅含 Node 的 PATH。
  const name = process.platform === 'win32' && key.toUpperCase() === 'PATH' ? 'PATH' : key
  childEnv[name] = value
}
// Windows runner 的 TEMP 经常是 8.3 短路径，统一测试夹具与原生 realpath 的路径。
if (process.platform === 'win32' && entrypoint.id === 'vitest' && childEnv.TEMP) {
  childEnv.TMP = childEnv.TEMP = realpathSync.native(childEnv.TEMP)
}
const currentPath = childEnv.PATH ?? ''
childEnv.PATH = currentPath ? `${binDir}${process.platform === 'win32' ? ';' : ':'}${currentPath}` : binDir
childEnv.NIOMA_SELECTED_RUNTIME = `${selected.kind}@${selected.version ?? 'UNKNOWN'}`
childEnv.NIOMA_SELECTED_RUNTIME_PATH = selected.path

let spawnArgs: string[]
if (entrypoint.id === 'bun-script') {
  if (!entrypoint.scriptPath || !existsSync(entrypoint.scriptPath)) {
    console.error(`[runtime] 找不到脚本：${rest[0] ?? '(空)'}`)
    process.exit(2)
  }
  spawnArgs = [entrypoint.scriptPath, ...entrypoint.args]
} else {
  if (!entrypoint.scriptPath || !existsSync(entrypoint.scriptPath)) {
    console.error(`[runtime] 找不到工具入口：${entrypoint.scriptPath ?? '(空)'}`)
    process.exit(2)
  }
  spawnArgs = [entrypoint.scriptPath, ...entrypoint.args]
}

console.error(
  `[runtime] command=${command} → ${selected.kind} ${selected.version ?? 'UNKNOWN'} (${selected.path})${selected.kind === 'node' && !selected.preferred ? '（低于项目首选 Node 26.14，但满足 Vitest 引擎要求）' : ''}`,
)
emitDiagnostics(diagnostics, false)

const result = spawnSync(selected.path, spawnArgs, {
  cwd: process.cwd(),
  env: childEnv,
  stdio: 'inherit',
})
if (result.error) {
  console.error(`[runtime] 启动失败：${result.error.message}`)
  emitDiagnostics(diagnostics, true)
  process.exit(1)
}
if (result.signal) {
  console.error(`[runtime] 子进程被信号终止：${result.signal}`)
  process.exit(1)
}
const code = result.status ?? 1
if (code !== 0) {
  // 失败时补充简版运行时诊断（不输出凭据/完整环境变量）。
  console.error(
    `[runtime] 命令失败（exit=${code}）；运行时=${selected.kind} ${selected.version ?? 'UNKNOWN'} ${selected.path}；候选=${selection.candidates.map((item) => `${item.kind} ${item.version ?? 'UNKNOWN'}${item.compatible ? '' : '(不兼容)'}`).join(', ')}`,
  )
}
process.exit(code)
