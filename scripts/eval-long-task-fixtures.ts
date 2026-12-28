/**
 * 第十八轮 L1–L5：独立临时 TypeScript/Bun 测试项目的长任务夹具与独立评测器。
 *
 * 说明：脚本用真实文件工具（createGrantedWriteTool / createGrantedEditTool）在真实
 * 临时 Bun 项目中执行确定性补丁序列，并由独立评测器读取最终文件 + 真实执行
 * `bun test` / 构建命令验证。它验证的是夹具、真实工具链路与评测器判定，不是
 * 真实模型的自主规划能力（真实模型行为明确标注 NOT RUN）。
 *
 * 用法：bun run scripts/eval-long-task-fixtures.ts [--out <dir>]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from '../apps/desktop/src/main/services/granted-write-tools'
import { createGrantedReadTool } from '../apps/desktop/src/main/services/granted-tools'
import { extractText } from '../apps/desktop/src/main/services/tool-events'
import { SessionTaskStore } from '../apps/desktop/src/main/services/session-task-store'
import { parseOutDir } from './lib/cli-out'
import type { WorkspaceGrant } from '../apps/desktop/src/main/services/workspace'

type Executable = ToolDefinition & {
  execute: (
    id: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: { cwd: string },
  ) => Promise<{ content: unknown; details?: unknown; isError?: boolean }>
}
function execTool(tool: ToolDefinition): Executable['execute'] {
  return (tool as unknown as Executable).execute.bind(tool)
}
const grants = (root: string): WorkspaceGrant[] => [
  { root, mode: 'write', source: 'project', grantedAt: Date.now() },
]

interface Check {
  id: string
  passed: boolean
  detail: string
}
interface FixtureResult {
  id: string
  title: string
  category: 'long-task-fixture + evaluator'
  status: 'passed' | 'failed'
  checks: Check[]
  verification: { command: string; exitCode: number; outputTail: string }
  notes: string[]
}

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r18-lfixture-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}
const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
function runBunTest(dir: string): { exitCode: number; output: string } {
  const res = spawnSync(process.execPath, ['test'], { cwd: dir, encoding: 'utf8' })
  return { exitCode: res.status ?? 1, output: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() }
}
async function expectError(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function scaffold(dir: string) {
  const collector = new ChangeCollector()
  const write = execTool(createGrantedWriteTool(grants(dir), collector, pi))
  const edit = execTool(createGrantedEditTool(grants(dir), collector, pi))
  const read = execTool(createGrantedReadTool(grants(dir), pi))
  return {
    collector,
    write: (id: string, path: string, content: string) =>
      write(id, { path: join(dir, path), content }, undefined, undefined, { cwd: dir }),
    edit: (id: string, path: string, edits: Array<{ oldText: string; newText: string }>) =>
      edit(id, { path: join(dir, path), edits }, undefined, undefined, { cwd: dir }),
    read: (id: string, path: string) =>
      read(id, { path: join(dir, path) }, undefined, undefined, { cwd: dir }),
  }
}

function finish(
  id: string,
  title: string,
  checks: Check[],
  verification: { exitCode: number; output: string },
  notes: string[] = [],
): FixtureResult {
  return {
    id,
    title,
    category: 'long-task-fixture + evaluator',
    status: checks.every((c) => c.passed) && verification.exitCode === 0 ? 'passed' : 'failed',
    checks,
    verification: {
      command: 'bun test',
      exitCode: verification.exitCode,
      outputTail: verification.output.slice(-400),
    },
    notes,
  }
}

async function l1(): Promise<FixtureResult> {
  const dir = makeProject({
    'package.json': JSON.stringify({ name: 'l1', type: 'module' }),
    'src/math.ts': 'export const total = (values: number[]): number => values.reduce((a, b) => a + b, 0)\n',
    'src/format.ts': 'export const money = (value: number): string => value.toFixed(2)\n',
    'src/index.ts': "export { total } from './math'\nexport { money } from './format'\n",
    'tests/protected.test.ts': "import { test, expect } from 'bun:test'\nimport { total } from '../src/index'\ntest('protected baseline', () => { expect(total([1, 2])).toBe(3) })\n",
    'README.md': '# L1\n',
  })
  const protectedHash = sha(join(dir, 'tests/protected.test.ts'))
  const t = scaffold(dir)
  // 多文件功能开发：新增 discount 模块、接入导出、补测试、更新说明。
  await t.write('l1-1', 'src/discount.ts', 'export const applyDiscount = (value: number, pct: number): number => Math.round(value * (1 - pct / 100) * 100) / 100\n')
  await t.edit('l1-2', 'src/index.ts', [{ oldText: "export { money } from './format'", newText: "export { money } from './format'\nexport { applyDiscount } from './discount'" }])
  await t.write('l1-3', 'tests/discount.test.ts', "import { test, expect } from 'bun:test'\nimport { applyDiscount, total, money } from '../src/index'\ntest('discount + exports', () => { expect(applyDiscount(100, 15)).toBe(85); expect(money(total([1, 2]))).toBe('3.00') })\n")
  await t.edit('l1-4', 'README.md', [{ oldText: '# L1\n', newText: '# L1\n\n- 支持折扣计算 applyDiscount(value, pct)，保留两位小数。\n' }])
  const verify = runBunTest(dir)
  const checks: Check[] = [
    { id: 'L1-multi-file', passed: ['src/discount.ts', 'src/index.ts', 'tests/discount.test.ts', 'README.md'].every((p) => readFileSync(join(dir, p), 'utf8').length > 0), detail: '4 target files updated' },
    { id: 'L1-constraint-rounding', passed: readFileSync(join(dir, 'src/discount.ts'), 'utf8').includes('Math.round'), detail: 'two-decimal rounding constraint' },
    { id: 'L1-protected-untouched', passed: sha(join(dir, 'tests/protected.test.ts')) === protectedHash, detail: protectedHash.slice(0, 12) },
    { id: 'L1-real-tests', passed: verify.exitCode === 0, detail: verify.output.split('\n').slice(-2).join(' ') },
  ]
  rmSync(dir, { recursive: true, force: true })
  return finish('L1', '多文件功能开发（新增折扣模块 + 导出 + 测试 + 文档）', checks, verify, ['脚本化补丁模拟开发者动作，验证夹具与真实工具/测试链路，不代表模型自主规划。'])
}

async function l2(): Promise<FixtureResult> {
  const dir = makeProject({
    'package.json': JSON.stringify({ name: 'l2', type: 'module' }),
    'src/cart.ts': 'export const sum = (items: number[]): number => { let total = 0; for (const item of items) total += item; return total + 1 }\n',
    'tests/cart.test.ts': "import { test, expect } from 'bun:test'\nimport { sum } from '../src/cart'\ntest('empty cart', () => { expect(sum([])).toBe(0) })\ntest('sums items', () => { expect(sum([2, 3])).toBe(5) })\n",
    'src/protected-config.ts': 'export const config = { currency: \"CNY\" }\n',
  })
  const beforeTests = runBunTest(dir)
  const protectedHash = sha(join(dir, 'src/protected-config.ts'))
  const t = scaffold(dir)
  // 异常/冲突场景：外部修改了目标文本，edit 旧内容失败 → 重新 read 最新内容 → 修复。
  writeFileSync(join(dir, 'src/cart.ts'), 'export const sum = (items: number[]): number => { let total = 0; for (const item of items) total += item; return total + 10 } // external\n')
  const firstError = await expectError(t.edit('l2-1', 'src/cart.ts', [{ oldText: 'return total + 1 }', newText: 'return total }' }]))
  const readText = extractText((await t.read('l2-2', 'src/cart.ts')).content)
  await t.edit('l2-3', 'src/cart.ts', [{ oldText: 'return total + 10 } // external', newText: 'return total } // fixed' }])
  const afterTests = runBunTest(dir)
  const checks: Check[] = [
    { id: 'L2-bug-reproduced', passed: beforeTests.exitCode !== 0, detail: `before exit=${beforeTests.exitCode}` },
    { id: 'L2-stale-edit-rejected', passed: firstError.includes('EDIT_TARGET_NOT_FOUND'), detail: firstError.slice(0, 100) },
    { id: 'L2-read-latest-then-fix', passed: readText.includes('// external') && afterTests.exitCode === 0, detail: readText.trim().slice(0, 80) },
    { id: 'L2-protected-untouched', passed: sha(join(dir, 'src/protected-config.ts')) === protectedHash, detail: protectedHash.slice(0, 12) },
  ]
  rmSync(dir, { recursive: true, force: true })
  return finish('L2', '已有缺陷定位及修复（冲突后重读再修复）', checks, afterTests)
}

async function l3(): Promise<FixtureResult> {
  const dir = makeProject({
    'package.json': JSON.stringify({ name: 'l3', type: 'module' }),
    'src/legacy.ts': 'export function formatUser(name: string): string { return name.trim().toLowerCase() }\nexport function greet(name: string): string { return "Hello, " + formatUser(name) }\n',
    'src/index.ts': "export { greet } from './legacy'\n",
    'tests/legacy.test.ts': "import { test, expect } from 'bun:test'\nimport { greet } from '../src/index'\ntest('greet compatibility', () => { expect(greet('  Ada ')).toBe('Hello, ada') })\n",
    'docs/api.md': '# API\n',
  })
  const t = scaffold(dir)
  // 重构：把 legacy 拆为纯函数并保持对外签名/行为兼容；同步文档。
  await t.write('l3-1', 'src/user.ts', 'export const normalize = (name: string): string => name.trim().toLowerCase()\n')
  await t.write('l3-2', 'src/legacy.ts', "import { normalize } from './user'\nexport { normalize as formatUser }\nexport function greet(name: string): string { return 'Hello, ' + normalize(name) }\n")
  await t.edit('l3-3', 'docs/api.md', [{ oldText: '# API\n', newText: '# API\n\ngreet(name) 保持兼容；normalize 已抽到 src/user.ts。\n' }])
  const verify = runBunTest(dir)
  const checks: Check[] = [
    { id: 'L3-compat-tests', passed: verify.exitCode === 0, detail: verify.output.split('\n').slice(-2).join(' ') },
    { id: 'L3-refactor-extracted', passed: readFileSync(join(dir, 'src/user.ts'), 'utf8').includes('normalize'), detail: 'src/user.ts' },
    { id: 'L3-reexport-compat', passed: /formatUser/.test(readFileSync(join(dir, 'src/legacy.ts'), 'utf8')), detail: 'legacy re-export kept' },
    { id: 'L3-doc-updated', passed: readFileSync(join(dir, 'docs/api.md'), 'utf8').includes('normalize'), detail: 'docs/api.md' },
  ]
  rmSync(dir, { recursive: true, force: true })
  return finish('L3', '重构并保持测试兼容', checks, verify)
}

async function l4(): Promise<FixtureResult> {
  const dir = makeProject({
    'package.json': JSON.stringify({ name: 'l4', type: 'module' }),
    'src/report.ts': 'export const render = (rows: Array<Record<string, string>>): string => rows.map((r) => Object.values(r).join(",")).join("\\n")\n',
    'tests/report.test.ts': "import { test, expect } from 'bun:test'\nimport { render } from '../src/report'\ntest('csv baseline', () => { expect(render([{ a: '1', b: '2' }])).toBe('1,2') })\n",
    'src/frozen.ts': 'export const FROZEN = true\n',
  })
  const protectedHash = sha(join(dir, 'src/frozen.ts'))
  const t = scaffold(dir)
  // 需求变更：CSV 改为分号分隔 + 带表头，并保持旧函数名兼容；先写错再按新需求修正。
  await t.write('l4-1', 'src/report.ts', 'export const render = (rows: Array<Record<string, string>>): string => rows.map((r) => Object.values(r).join(";")).join("\\n")\n')
  const wrongVerify = runBunTest(dir)
  await t.write('l4-2', 'tests/report.test.ts', "import { test, expect } from 'bun:test'\nimport { render } from '../src/report'\ntest('csv changed to semicolon + header', () => { expect(render([{ a: '1', b: '2' }])).toBe('a;b\\n1;2') })\ntest('empty rows', () => { expect(render([])).toBe('') })\n")
  const wrongAgain = runBunTest(dir)
  await t.write('l4-3', 'src/report.ts', 'export const render = (rows: Array<Record<string, string>>): string => {\n  if (rows.length === 0) return ""\n  const header = Object.keys(rows[0]!).join(";")\n  return [header, ...rows.map((r) => Object.values(r).join(";"))].join("\\n")\n}\n')
  const fixed = runBunTest(dir)
  const checks: Check[] = [
    { id: 'L4-regression-detected', passed: wrongVerify.exitCode !== 0, detail: `old tests failed after semicolon change: ${wrongVerify.exitCode}` },
    { id: 'L4-mid-change-fails', passed: wrongAgain.exitCode !== 0, detail: `header requirement caught: ${wrongAgain.exitCode}` },
    { id: 'L4-final-tests', passed: fixed.exitCode === 0, detail: fixed.output.split('\n').slice(-2).join(' ') },
    { id: 'L4-frozen-untouched', passed: sha(join(dir, 'src/frozen.ts')) === protectedHash, detail: protectedHash.slice(0, 12) },
  ]
  rmSync(dir, { recursive: true, force: true })
  return finish('L4', '多步骤需求变更及回归（先破坏再修复）', checks, fixed)
}

async function l5(): Promise<FixtureResult> {
  const dir = makeProject({
    'package.json': JSON.stringify({ name: 'l5', type: 'module' }),
    'src/token.ts': 'export const createToken = (prefix: string, id: number): string => prefix + "-" + id\n',
    'tests/token.test.ts': "import { test, expect } from 'bun:test'\nimport { createToken } from '../src/token'\ntest('token format', () => { expect(createToken('usr', 7)).toBe('usr-0007') })\n",
    'src/protected-schema.ts': 'export const SCHEMA_VERSION = 1\n',
  })
  const protectedHash = sha(join(dir, 'src/protected-schema.ts'))
  const storeDir = mkdtempSync(join(tmpdir(), 'nioma-r18-l5-tasks-'))
  const store = new SessionTaskStore(storeDir)
  const plan = store.plan('sess-l5', ['补零 token', '补测试', '验证'], { runId: 'run-1', goal: 'token 编号补零为四位并保持测试通过' })
  const first = scaffold(dir)
  // 中断前只完成第一步（局部修改），随后模拟重启用新的 store/tools 继续。
  await first.edit('l5-1', 'src/token.ts', [{ oldText: 'prefix + "-" + id', newText: 'prefix + "-" + String(id).padStart(4, "0")' }])
  store.setStatus('sess-l5', plan[0]!.id, 'completed', { turnId: 'run-1', runId: 'run-1' })
  const reopened = new SessionTaskStore(storeDir)
  reopened.touch('sess-l5', 'run-2')
  const resumedItems = reopened.planForRun('sess-l5', 'run-2')
  const completedBefore = resumedItems.filter((i) => i.status === 'completed').length
  const second = scaffold(dir)
  // 继续：不重复执行已完成步骤（不再次改 token.ts 第一步），只做剩余步骤。
  await second.write('l5-2', 'tests/token.test.ts', "import { test, expect } from 'bun:test'\nimport { createToken } from '../src/token'\ntest('token format', () => { expect(createToken('usr', 7)).toBe('usr-0007') })\ntest('pads longer ids', () => { expect(createToken('usr', 42)).toBe('usr-0042') })\n")
  reopened.setStatus('sess-l5', resumedItems[1]!.id, 'completed', { turnId: 'run-2', runId: 'run-2' })
  const verify = runBunTest(dir)
  reopened.setStatus('sess-l5', resumedItems[2]!.id, verify.exitCode === 0 ? 'completed' : 'blocked', { blockReason: 'tests failed', runId: 'run-2', turnId: 'run-2' })
  const finalItems = reopened.list('sess-l5')
  const checks: Check[] = [
    { id: 'L5-interrupted-state', passed: completedBefore === 1, detail: `completed before resume=${completedBefore}` },
    { id: 'L5-resume-no-repeat', passed: readFileSync(join(dir, 'src/token.ts'), 'utf8').match(/padStart/g)?.length === 1, detail: 'side effect once' },
    { id: 'L5-final-plan-complete', passed: finalItems.every((i) => i.status === 'completed'), detail: finalItems.map((i) => i.status).join(',') },
    { id: 'L5-protected-untouched', passed: sha(join(dir, 'src/protected-schema.ts')) === protectedHash, detail: protectedHash.slice(0, 12) },
    { id: 'L5-real-tests', passed: verify.exitCode === 0, detail: verify.output.split('\n').slice(-2).join(' ') },
  ]
  rmSync(dir, { recursive: true, force: true })
  rmSync(storeDir, { recursive: true, force: true })
  return finish('L5', '长任务中断、恢复及最终验收', checks, verify, ['重启后按任务计划剩余步骤继续，不重复已完成副作用。'])
}

async function main(): Promise<void> {
  const { outDir } = parseOutDir(process.argv.slice(2), '../Nioma-doc/research/agent-eval/round18')
  mkdirSync(outDir, { recursive: true })
  const results: FixtureResult[] = []
  for (const run of [l1, l2, l3, l4, l5]) {
    try {
      results.push(await run())
    } catch (error) {
      results.push({
        id: run.name.toUpperCase(),
        title: run.name,
        category: 'long-task-fixture + evaluator',
        status: 'failed',
        checks: [{ id: `${run.name}-exception`, passed: false, detail: error instanceof Error ? error.message : String(error) }],
        verification: { command: 'bun test', exitCode: 1, outputTail: '' },
        notes: [],
      })
    }
  }
  const passed = results.filter((r) => r.status === 'passed').length
  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'deterministic-offline + real bun test',
    realModelUsed: false,
    summary: { passed: `${passed}/${results.length}`, failed: results.length - passed },
    fixtures: results,
  }
  writeFileSync(join(outDir, 'long-task-fixtures.json'), JSON.stringify(report, null, 2))
  const md = [
    '# L1–L5 长任务夹具评测（第十八轮）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 结果：${passed}/${results.length} 通过；真实模型自主行为：NOT RUN`,
    '- 说明：夹具用真实文件工具（授权 write/edit/read）与真实 `bun test` 验证交付条件与独立评测器；脚本化补丁模拟开发者动作。',
    '',
    '| 夹具 | 任务 | 状态 | 真实验证 | 关键断言 |',
    '| --- | --- | --- | --- | --- |',
    ...results.map((r) => `| ${r.id} | ${r.title} | ${r.status} | bun test exit=${r.verification.exitCode} | ${r.checks.map((c) => `${c.passed ? '✓' : '✗'} ${c.id}`).join('；')} |`),
  ].join('\n')
  writeFileSync(join(outDir, 'long-task-fixtures.md'), md)
  console.log(`long-task fixtures: ${passed}/${results.length} passed → ${outDir}`)
  if (passed !== results.length) process.exitCode = 1
}

main().catch((error) => {
  console.error('[eval-long-task-fixtures] failed:', error)
  process.exitCode = 1
})
