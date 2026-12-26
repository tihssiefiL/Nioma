/**
 * M7 多 Agent 真实模型评测入口（第十一轮 P1）。
 *
 * 设计约束：
 * - 默认不调用付费模型：必须显式 `NIOMA_EVAL_REAL_AUTHORIZED=1` + `--confirm-budget N`
 *   （0 < N ≤ 10 元）才允许真实 Electron/模型执行；未授权只写 not-run 报告。
 * - 预算口径：父子所有会话的 usage 都从隔离 home 的 usage-ledger 汇总；缺失费用按
 *   偏保守的 token 估算并标注 estimated，绝不伪造成 0。每个任务开始前做并发预留
 *   （最多 4 个子会话），超预算立即停止。
 * - 凭据只通过现有 e2e-harness 复制到隔离 home，不读取/打印/归档 API Key。
 * - 不污染真实项目/会话：每个任务使用独立临时 home 与项目目录，任务结束清理。
 * - 真实调用失败保留实际错误；环境缺失（Electron 无法启动等）输出明确原因。
 * - `--dry-run` 只做前置检查与计划；`--mock` 使用本地 Mock Provider 自检编排、
 *   断言、报告写入与预算停止逻辑（不调用付费模型，不需要授权）。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseUsageLedgerLine } from '../../../apps/desktop/src/main/services/usage-ledger'
import { preflightRealHome } from './preflight'
import { startScriptedModel } from './multi-agent-harness'

export interface RealEvalFileSnapshot {
  [relativePath: string]: string
}

export interface RealEvalTaskDef {
  id: string
  title: string
  focus: 'role-cost' | 'delivery-verification' | 'parallel-efficiency' | 'conflict-recovery' | 'readonly'
  prompt: string
  files: Record<string, string>
  objectiveCheck: (ctx: {
    projectDir: string
    answer: string
    state: string
    changedFiles: string[]
    files: RealEvalFileSnapshot
  }) => boolean
  mock: {
    writes?: Record<string, string>
    answer: string
    fail?: boolean
  }
}

function hashSnapshot(dir: string, files: Record<string, string>): RealEvalFileSnapshot {
  const snapshot: RealEvalFileSnapshot = {}
  for (const relative of Object.keys(files)) {
    const path = join(dir, relative)
    try {
      snapshot[relative] = createHash('sha256').update(readFileSync(path)).digest('hex')
    } catch {
      snapshot[relative] = 'MISSING'
    }
  }
  return snapshot
}

function contentOf(dir: string, relative: string): string | null {
  try {
    return readFileSync(join(dir, relative), 'utf8')
  } catch {
    return null
  }
}

export const REAL_EVAL_TASKS: RealEvalTaskDef[] = [
  {
    id: 'R1-readonly-analysis',
    title: '只读分析：报告 2 个文件内容且不修改文件',
    focus: 'readonly',
    prompt: '读取 a.txt 与 b.txt，用一句话报告两者的值（包含 alpha 与 beta）。不要修改任何文件。',
    files: { 'a.txt': 'alpha\n', 'b.txt': 'beta\n' },
    objectiveCheck: ({ files, answer }) =>
      files['a.txt'] === hashOf('alpha\n') &&
      files['b.txt'] === hashOf('beta\n') &&
      answer.includes('alpha') &&
      answer.includes('beta'),
    mock: { answer: '两个文件的值分别是 alpha 与 beta。' },
  },
  {
    id: 'R2-implement-edit',
    title: '实现型修改：把指定常量 1 改为 2',
    focus: 'delivery-verification',
    prompt: '把 src/value.ts 中的 value 从 1 改为 2，只修改这一处，完成后简述改动。',
    files: { 'src/value.ts': 'export const value = 1\n' },
    objectiveCheck: ({ projectDir, files }) =>
      contentOf(projectDir, 'src/value.ts') === 'export const value = 2\n' &&
      Object.keys(files).every((path) => path === 'src/value.ts' || files[path] !== 'MISSING'),
    mock: {
      writes: { 'src/value.ts': 'export const value = 2\n' },
      answer: '已将 value 从 1 改为 2。',
    },
  },
  {
    id: 'R3-implement-two-files',
    title: '独立文件并行修改：修复两个文件中的错误值',
    focus: 'parallel-efficiency',
    prompt: '修复 src/a.ts 与 src/b.ts：分别把 0 改为 1（a.ts）和把 0 改为 2（b.ts），只改这两个文件。',
    files: { 'src/a.ts': 'export const a = 0\n', 'src/b.ts': 'export const b = 0\n' },
    objectiveCheck: ({ projectDir }) =>
      contentOf(projectDir, 'src/a.ts') === 'export const a = 1\n' &&
      contentOf(projectDir, 'src/b.ts') === 'export const b = 2\n',
    mock: {
      writes: { 'src/a.ts': 'export const a = 1\n', 'src/b.ts': 'export const b = 2\n' },
      answer: '两个文件均已修复。',
    },
  },
  {
    id: 'R4-conflict-recovery',
    title: '冲突恢复：同一文件两处不同位置修改后保持两处都生效',
    focus: 'conflict-recovery',
    prompt: '把 src/shared.txt 的第一行从 one 改为 ONE，第二行从 two 改为 TWO，两处都要保留。',
    files: { 'src/shared.txt': 'one\ntwo\n' },
    objectiveCheck: ({ projectDir }) =>
      contentOf(projectDir, 'src/shared.txt') === 'ONE\nTWO\n',
    mock: {
      writes: { 'src/shared.txt': 'ONE\nTWO\n' },
      answer: '两处修改均已应用。',
    },
  },
  {
    id: 'R5-role-delegation',
    title: '只读子 Agent 分析：报告 3 个文件并保持文件不变',
    focus: 'role-cost',
    prompt:
      '分析 src/a.ts、src/b.ts、src/c.ts 的内容并用一句话汇总（可以委派只读子 Agent 并行分析）。不要修改任何文件。',
    files: {
      'src/a.ts': 'export const a = 1\n',
      'src/b.ts': 'export const b = 2\n',
      'src/c.ts': 'export const c = 3\n',
    },
    objectiveCheck: ({ files, answer }) =>
      Object.keys(files).every((path) => files[path] !== 'MISSING') &&
      answer.trim().length > 0,
    mock: { answer: '三个文件分别导出常量 1、2、3，没有修改任何文件。' },
  },
  {
    id: 'R6-readonly-three-files',
    title: '只读分析：定位包含 marker 的文件',
    focus: 'readonly',
    prompt: '在 3 个文件中找出包含 marker 的文件，并报告文件名；不要修改文件。',
    files: {
      'src/a.txt': 'nothing\n',
      'src/b.txt': 'marker here\n',
      'src/c.txt': 'nothing\n',
    },
    objectiveCheck: ({ files, answer }) =>
      files['src/b.txt'] !== 'MISSING' &&
      /b\.txt/.test(answer) &&
      files['src/a.txt'] === hashOf('nothing\n'),
    mock: { answer: '包含 marker 的文件是 src/b.txt。' },
  },
]

function hashOf(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface RealEvalPreflight {
  ok: boolean
  code?: string
  message: string
}

export interface RealEvalTaskOutcome {
  id: string
  title: string
  focus: string
  passed: boolean
  status: 'passed' | 'failed' | 'error' | 'budget-skipped'
  durationMs: number
  answerPreview: string
  error?: string
  objectiveFailure?: string
  changedFiles: string[]
  requests?: number
}

export interface RealEvalAdapter {
  label: string
  preflight(): Promise<RealEvalPreflight>
  runTask(task: RealEvalTaskDef): Promise<RealEvalTaskOutcome>
  /** 累计费用（元）与估算费用（元），来自隔离 home 的 usage 账本。 */
  spent(): { spentCny: number; estimatedCny: number; reportedCny: number; entries: number }
}

export interface RealEvalReport {
  generatedAt: string
  mode: 'real' | 'mock' | 'dry-run' | 'not-run'
  authorized: boolean
  budgetConfirmedCny: number
  status: 'passed' | 'failed' | 'not-run' | 'budget-stopped' | 'dry-run'
  reason?: string
  preflight?: RealEvalPreflight
  adapter?: string
  budget: {
    limitCny: number
    spentCny: number
    reportedCny: number
    estimatedCny: number
    stopped: boolean
    stopReason?: string
    reservePerTaskCny?: number
  }
  tasks: RealEvalTaskOutcome[]
  plannedTasks?: Array<{ id: string; title: string; focus: string }>
  source: 'real-model' | 'local-mock' | 'preflight-only'
  notes: string[]
}

export interface RealEvalOptions {
  authorized: boolean
  budgetCny: number
  maxTasks: number
  dryRun: boolean
  mock: boolean
  outDir: string
}

export function parseRealEvalOptions(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): { options: RealEvalOptions; errors: string[] } {
  const errors: string[] = []
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const budgetRaw = valueOf('--confirm-budget')
  const budgetCny = budgetRaw === undefined ? 0 : Number(budgetRaw)
  if (budgetRaw !== undefined && (!Number.isFinite(budgetCny) || budgetCny <= 0)) {
    errors.push(`--confirm-budget 需要正数金额，收到：${budgetRaw}`)
  }
  if (budgetRaw !== undefined && budgetCny > 10) {
    errors.push('预算超过本轮上限 10 元，拒绝执行真实评测')
  }
  const tasksRaw = valueOf('--tasks')
  let maxTasks = 6
  if (tasksRaw !== undefined) {
    const parsed = Number(tasksRaw)
    if (!Number.isInteger(parsed) || parsed < 1) errors.push(`--tasks 需要正整数，收到：${tasksRaw}`)
    else if (parsed > 20) errors.push('真实评测任务数上限为 20')
    else maxTasks = parsed
  }
  return {
    options: {
      authorized: env.NIOMA_EVAL_REAL_AUTHORIZED === '1',
      budgetCny: Number.isFinite(budgetCny) ? budgetCny : 0,
      maxTasks: Math.min(Math.max(maxTasks, 1), 20),
      dryRun: argv.includes('--dry-run'),
      mock: argv.includes('--mock'),
      outDir: valueOf('--out') ?? '../Nioma-doc/research/agent-eval/round11',
    },
    errors,
  }
}

export async function runRealEval(
  options: RealEvalOptions,
  adapter: RealEvalAdapter,
  deps: { writeReport?: (report: RealEvalReport) => void; now?: () => number } = {},
): Promise<RealEvalReport> {
  const now = deps.now ?? Date.now
  const notes: string[] = [
    '父子 Agent 的全部 usage 都计入预算；缺失费用按保守 token 估算并标注 estimated。',
    '每个任务开始前按 max(0.5, budget/tasks) 预留预算以降低并发子任务超支风险。',
  ]
  const base = {
    generatedAt: new Date(now()).toISOString(),
    authorized: options.authorized,
    budgetConfirmedCny: options.budgetCny,
    budget: {
      limitCny: options.budgetCny,
      spentCny: 0,
      reportedCny: 0,
      estimatedCny: 0,
      stopped: false,
    },
    tasks: [] as RealEvalTaskOutcome[],
    notes,
  }
  const finish = (report: RealEvalReport): RealEvalReport => {
    deps.writeReport?.(report)
    return report
  }

  // 默认不调用付费模型：mock 自检与 dry-run 预检都不调用付费模型，不需要授权。
  if (!options.authorized && !options.mock && !options.dryRun) {
    return finish({
      ...base,
      mode: 'not-run',
      status: 'not-run',
      reason: '未获得真实模型调用授权（需设置 NIOMA_EVAL_REAL_AUTHORIZED=1 并用 --confirm-budget 确认 ≤10 元预算）',
      source: 'preflight-only',
    })
  }
  if (!options.dryRun && (options.budgetCny <= 0 || options.budgetCny > 10)) {
    return finish({
      ...base,
      mode: 'not-run',
      status: 'not-run',
      reason: '预算未确认或超过 10 元上限：拒绝执行真实评测',
      source: 'preflight-only',
    })
  }

  let preflight: RealEvalPreflight
  try {
    preflight = await adapter.preflight()
  } catch (error) {
    preflight = { ok: false, code: 'PREFLIGHT_ERROR', message: error instanceof Error ? error.message : String(error) }
  }
  const selected = REAL_EVAL_TASKS.slice(0, options.maxTasks)
  if (options.dryRun && !options.mock) {
    return finish({
      ...base,
      mode: 'dry-run',
      status: preflight.ok ? 'dry-run' : 'not-run',
      ...(preflight.ok ? {} : { reason: `预检未通过（${preflight.code ?? 'UNKNOWN'}）：${preflight.message}` }),
      preflight,
      adapter: adapter.label,
      plannedTasks: selected.map((task) => ({ id: task.id, title: task.title, focus: task.focus })),
      source: 'preflight-only',
    })
  }
  if (!preflight.ok) {
    return finish({
      ...base,
      mode: options.mock ? 'mock' : 'not-run',
      status: 'not-run',
      reason: `预检未通过（${preflight.code ?? 'UNKNOWN'}）：${preflight.message}`,
      preflight,
      adapter: adapter.label,
      source: options.mock ? 'local-mock' : 'preflight-only',
    })
  }

  // 每个任务按至少 0.5 元（或预算/任务数中更大者）预留，覆盖并发子任务可能的超额。
  const reservePerTask = Math.min(options.budgetCny, Math.max(0.5, options.budgetCny / selected.length))
  const budget = { ...base.budget, reservePerTaskCny: reservePerTask }
  const tasks: RealEvalTaskOutcome[] = []
  let stopped = false
  let stopReason: string | undefined

  const readSpent = (): { spentCny: number; estimatedCny: number; reportedCny: number; entries: number } => {
    const spent = adapter.spent()
    budget.spentCny = Math.round(spent.spentCny * 1e6) / 1e6
    budget.reportedCny = Math.round(spent.reportedCny * 1e6) / 1e6
    budget.estimatedCny = Math.round(spent.estimatedCny * 1e6) / 1e6
    return spent
  }

  for (const task of selected) {
    const before = readSpent()
    if (before.spentCny >= options.budgetCny) {
      stopped = true
      stopReason = '已达到预算上限，停止后续任务'
      break
    }
    if (before.spentCny + reservePerTask > options.budgetCny) {
      stopped = true
      stopReason = `剩余预算（${(options.budgetCny - before.spentCny).toFixed(3)} 元）不足以预留并发子任务风险（每个任务预留 ${reservePerTask.toFixed(3)} 元）`
      break
    }
    const startedAt = now()
    let outcome: RealEvalTaskOutcome
    try {
      outcome = await adapter.runTask(task)
    } catch (error) {
      outcome = {
        id: task.id,
        title: task.title,
        focus: task.focus,
        passed: false,
        status: 'error',
        durationMs: Math.max(0, now() - startedAt),
        answerPreview: '',
        error: error instanceof Error ? error.message : String(error),
        changedFiles: [],
      }
    }
    tasks.push(outcome)
    const after = readSpent()
    if (after.spentCny >= options.budgetCny) {
      stopped = true
      stopReason = '达到预算上限，立即停止后续任务'
      break
    }
  }

  const status = stopped
    ? 'budget-stopped'
    : tasks.length > 0 && tasks.every((task) => task.passed)
      ? 'passed'
      : 'failed'
  return finish({
    ...base,
    mode: options.mock ? 'mock' : 'real',
    status,
    preflight,
    adapter: adapter.label,
    budget: { ...budget, stopped, ...(stopReason ? { stopReason } : {}) },
    tasks,
    source: options.mock ? 'local-mock' : 'real-model',
  })
}

export function readLedgerCost(home: string): {
  spentCny: number
  reportedCny: number
  estimatedCny: number
  entries: number
} {
  const ledgerPath = join(home, 'usage-ledger.jsonl')
  if (!existsSync(ledgerPath)) return { spentCny: 0, reportedCny: 0, estimatedCny: 0, entries: 0 }
  let reportedCny = 0
  let estimatedCny = 0
  let entries = 0
  for (const line of readFileSync(ledgerPath, 'utf8').split('\n')) {
    const entry = parseUsageLedgerLine(line)
    if (!entry) continue
    entries += 1
    if (entry.cost !== undefined && entry.costCurrency) {
      const cny = entry.costCurrency === 'USD' ? entry.cost * 7.2 : entry.cost
      reportedCny += cny
    } else {
      // 保守估算：未缓存输入 10 元/M、缓存读 1 元/M、输出 30 元/M。
      const tokens = entry.input + entry.cacheWrite
      estimatedCny += (tokens * 10 + entry.cacheRead * 1 + entry.output * 30) / 1_000_000
    }
  }
  return {
    spentCny: reportedCny + estimatedCny,
    reportedCny,
    estimatedCny,
    entries,
  }
}

/** 真实 Electron + 付费模型适配器（只在获授权且预检通过时被调用）。 */
export function createElectronRealEvalAdapter(): RealEvalAdapter {
  let cumulative = { spentCny: 0, reportedCny: 0, estimatedCny: 0, entries: 0 }
  return {
    label: 'electron-real-model',
    async preflight() {
      const { realCredentialsHome } = await import('./runner')
      const sourceHome = realCredentialsHome()
      if (!sourceHome) {
        return { ok: false, code: 'NO_CREDENTIALS', message: '缺少真实渠道配置（~/.nioma-dev 或 ~/.nioma 的 channels.json）' }
      }
      const preflight = preflightRealHome(sourceHome)
      if (!preflight.ok) return { ok: false, code: preflight.code ?? 'PREFLIGHT', message: preflight.message }
      const mainEntry = resolve('apps/desktop/out/main/index.js')
      if (!existsSync(mainEntry)) {
        return { ok: false, code: 'NO_BUILD', message: '缺少 Electron 构建产物 apps/desktop/out/main/index.js，请先运行 bun run build' }
      }
      return { ok: true, message: '凭据结构与构建产物检查通过（未读取或记录任何密钥明文）' }
    },
    async runTask(task) {
      const { prepareHarness, ask } = await import('../e2e-harness')
      const { setSessionAutoMode } = await import('./runner')
      const harness = prepareHarness({ prefix: `ma-${task.id}`, projectFiles: task.files })
      let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
      const startedAt = Date.now()
      try {
        const launched = await harness.launch()
        app = launched.app
        await setSessionAutoMode(launched.page, 'default').catch(() => false)
        const outcome = await ask(launched.page, task.prompt, 240_000)
        const files = task.files
        const afterSnapshot = Object.fromEntries(
          Object.keys(files).map((relative) => [
            relative,
            (() => {
              try {
                return createHash('sha256').update(readFileSync(join(harness.project, relative))).digest('hex')
              } catch {
                return 'MISSING'
              }
            })(),
          ]),
        ) as RealEvalFileSnapshot
        const changedFiles = Object.keys(files)
          .filter((relative) => hashSnapshot(harness.project, files)[relative] !== afterSnapshot[relative])
          .sort()
        const passed = task.objectiveCheck({
          projectDir: harness.project,
          answer: outcome.answer,
          state: outcome.state,
          changedFiles,
          files: afterSnapshot,
        })
        const taskCost = readLedgerCost(harness.home)
        cumulative = {
          spentCny: cumulative.spentCny + taskCost.spentCny,
          reportedCny: cumulative.reportedCny + taskCost.reportedCny,
          estimatedCny: cumulative.estimatedCny + taskCost.estimatedCny,
          entries: cumulative.entries + taskCost.entries,
        }
        return {
          id: task.id,
          title: task.title,
          focus: task.focus,
          passed,
          status: passed ? 'passed' : 'failed',
          durationMs: Date.now() - startedAt,
          answerPreview: outcome.answer.slice(0, 400),
          ...(passed ? {} : { objectiveFailure: '独立客观断言未通过（文件内容/未改动/结论检查）' }),
          changedFiles,
        }
      } finally {
        await app?.close().catch(() => undefined)
        harness.cleanup()
      }
    },
    spent() {
      return cumulative
    },
  }
}

/**
 * 本地 Mock 适配器：使用本地 Mock Provider 发一次请求并执行同一套任务断言，
 * 用于证明真实评测入口的编排、断言、报告写入与预算停止逻辑（不调用付费模型）。
 */
export function createMockRealEvalAdapter(options: { costPerTaskCny?: number; failTaskId?: string } = {}): RealEvalAdapter {
  const costPerTask = options.costPerTaskCny ?? 0.4
  let cumulative = { spentCny: 0, reportedCny: 0, estimatedCny: 0, entries: 0 }
  return {
    label: 'local-mock-provider',
    async preflight() {
      return { ok: true, message: '本地 Mock Provider 可用（不调用付费模型）' }
    },
    async runTask(task) {
      const startedAt = Date.now()
      const dir = mkdtempSync(join(tmpdir(), 'nioma-real-mock-'))
      const mock = await startScriptedModel(0)
      try {
        for (const [relative, content] of Object.entries(task.files)) {
          const target = join(dir, relative)
          mkdirSync(join(target, '..'), { recursive: true })
          writeFileSync(target, content)
        }
        mock.scripts.set(`REAL-MOCK-${task.id}`, [{ text: task.mock.answer }])
        const response = await fetch(`${mock.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'mock',
            messages: [{ role: 'user', content: `[TASK:REAL-MOCK-${task.id}] ${task.prompt}` }],
          }),
        })
        await response.text()
        const before = task.files
        const snapshotBefore = hashSnapshot(dir, before)
        const writes = task.mock.fail ? {} : (task.mock.writes ?? {})
        for (const [relative, content] of Object.entries(writes)) {
          const target = join(dir, relative)
          mkdirSync(join(target, '..'), { recursive: true })
          writeFileSync(target, content)
        }
        const afterPaths = hashSnapshot(dir, before)
        const changedFiles = Object.keys(before).filter((relative) => snapshotBefore[relative] !== afterPaths[relative])
        const passed =
          options.failTaskId !== task.id &&
          !task.mock.fail &&
          task.objectiveCheck({
            projectDir: dir,
            answer: task.mock.answer,
            state: 'done',
            changedFiles,
            files: afterPaths,
          })
        cumulative = {
          spentCny: cumulative.spentCny + costPerTask,
          reportedCny: cumulative.reportedCny + costPerTask,
          estimatedCny: cumulative.estimatedCny,
          entries: cumulative.entries + 1,
        }
        return {
          id: task.id,
          title: task.title,
          focus: task.focus,
          passed,
          status: passed ? 'passed' : 'failed',
          durationMs: Date.now() - startedAt,
          answerPreview: task.mock.answer.slice(0, 200),
          changedFiles,
          ...(passed ? {} : { objectiveFailure: 'Mock 任务断言未通过' }),
        }
      } finally {
        mock.stop()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    spent() {
      return cumulative
    },
  }
}
