/**
 * Round 23.9：真实评测入口及其依赖的类型检查。
 *
 * 根 tsconfig 只覆盖 apps/desktop 与 packages，不包含 scripts/**，导致
 * runner.ts 缺失 `assessTermination` 导入时既未在 typecheck 失败，也未被
 * 脱离 runner 的辅助函数测试覆盖。
 *
 * 本脚本用 TypeScript Compiler API 读取 scripts/tsconfig.eval.json，检查
 * 真实评测入口（eval-round22.ts → eval-cli.ts → runner.ts/evaluator.ts）及
 * 其依赖闭包：
 * - 任何未解析标识符/缺失导入（TS2304/2305/2307/2552 等）一律失败；
 * - Round 23.9 新增模块必须零错误；
 * - 评测脚本历史遗留的严格类型错误作为基线计数输出，不掩盖本次新增错误。
 */
import ts from 'typescript'
import { resolve } from 'node:path'

const CRITICAL_CODES = new Set([
  2304, // Cannot find name
  2305, // Module has no exported member
  2306, // File is not a module
  2307, // Cannot find module
  2552, // Cannot find name, did you mean
  2688, // Cannot find type definition file
  1371, // Top-level await restrictions
  1375, // Top-level await in non-module
  2300, // Duplicate identifier
])
const OWN_FILE_PATTERN = /(?:scripts\/lib\/agent-eval\/(?:round23\/round23\.9-[^/]+|round24\.3(?:\.[0-9]+)?\/[^/]+|round24\.4\.1\/[^/]+)|scripts\/eval-round24\.4\.(?:1|1\.1|2))\.ts$/

const configPath = resolve('scripts/tsconfig.eval.json')
const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
if (configFile.error) {
  console.error(`[typecheck-eval] 无法读取 tsconfig：${ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n')}`)
  process.exit(1)
}
const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, resolve('scripts'))
const program = ts.createProgram(parsed.fileNames, parsed.options)
const diagnostics = [
  ...program.getOptionsDiagnostics(),
  ...program.getSyntacticDiagnostics(),
  ...program.getSemanticDiagnostics(),
]

const critical: ts.Diagnostic[] = []
const ownFileErrors: ts.Diagnostic[] = []
let baseline = 0
for (const diagnostic of diagnostics) {
  const file = diagnostic.file?.fileName ?? ''
  const message = `${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
  if (OWN_FILE_PATTERN.test(file)) {
    ownFileErrors.push(diagnostic)
    continue
  }
  if (diagnostic.code !== undefined && CRITICAL_CODES.has(diagnostic.code)) {
    critical.push(diagnostic)
    continue
  }
  baseline += 1
}

function printDiagnostic(label: string, diagnostic: ts.Diagnostic): void {
  const file = diagnostic.file?.fileName ?? '<options>'
  const pos = diagnostic.file && diagnostic.start !== undefined
    ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
    : null
  const where = pos ? `${file}:${pos.line + 1}:${pos.character + 1}` : file
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
  console.error(`[typecheck-eval] ${label} TS${diagnostic.code ?? '?'} ${where}: ${message}`)
}

for (const diagnostic of critical) printDiagnostic('CRITICAL', diagnostic)
for (const diagnostic of ownFileErrors) printDiagnostic('NEW-MODULE', diagnostic)

const checkedFiles = program.getSourceFiles().filter((file) => !file.isDeclarationFile && file.fileName.includes('/scripts/')).length
console.log(
  `[typecheck-eval] 已检查真实评测入口及依赖 ${checkedFiles} 个 scripts 文件；关键导入/未解析错误=${critical.length}；Round23.9/Round24.3.x新增模块错误=${ownFileErrors.length}；历史基线类型错误=${baseline}`,
)
if (critical.length > 0 || ownFileErrors.length > 0) process.exit(1)
