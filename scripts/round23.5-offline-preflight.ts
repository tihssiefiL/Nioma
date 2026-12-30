/**
 * Round 23.5：首批 10 项真实 Agent 综合能力评测的离线预检与机制回归入口。
 *
 * 默认不调用任何真实模型、不读取真实凭据；只执行：
 * 1) 首批 10 项任务夹具校验（含与 Round 22 导出夹具逐文件比对，存在时）；
 * 2) 独立验收器正向参考实现 + 负向样本自检；
 * 3) 逐任务未修改初始工作区 + 虚假完成声明必须被拒绝；
 * 4) 三种候选预算方案 dry-run 与边界拒绝检查；
 * 5) 工具能力预检（宿主沙箱受限时明确标记 host-blocked，保留独立复测命令）；
 * 6) 离线机制检查（预算中断不判模型失败、工具失败归因、多 Agent 费用不重复、临时资源清理）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FIRST_BATCH_TASK_IDS, firstBatchTasks, getTask, validateTaskCatalog, ROUND22_TASKS } from './lib/agent-eval/round22/catalog'
import { runEvaluatorValidation } from './lib/agent-eval/round22/selftest'
import { evaluateTask } from './lib/agent-eval/round22/evaluator'
import { buildPreflight, buildFirstBatchPlan, parseRound22Options, DEFAULT_PRICING } from './lib/agent-eval/round22/preflight'
import { validateFirstBatchProfileTaskSelection, FIRST_BATCH_BUDGET_PROFILES, CALIBRATED_TASK_BUDGET_BY_ID, computeCalibratedTaskBudget, type FirstBatchBudgetProfileId } from './lib/agent-eval/round23/first-batch-10'
import { runToolCapabilityPreflight } from './lib/agent-eval/round22/tool-capability-preflight'
import { BudgetController } from './lib/agent-eval/round22/budget'
import { computeAgentExecutionDimensions, computeAgentFinalAnswerCompleted } from './lib/agent-eval/round22/execution-dimensions'
import type { TaskDef, TaskRunEvidence } from './lib/agent-eval/round22/types'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPT_DIR, '..')
const DEFAULT_FIXTURE_ROOT = resolve(REPO_ROOT, '../Nioma-doc/research/agent-eval/round22/fixtures')

function argValue(argv: readonly string[], flag: string, fallback: string): string {
  const index = argv.indexOf(flag)
  if (index < 0) return fallback
  const value = argv[index + 1]
  return value && !value.startsWith('--') ? value : fallback
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

function compareFixtureFiles(
  task: TaskDef,
  fixtureDir: string,
  kind: 'initialFiles' | 'hiddenFiles' | 'referenceFiles',
  folder: string,
  issues: string[],
): void {
  const expected = task[kind] ?? {}
  const diskDir = join(fixtureDir, folder)
  const diskFiles: Record<string, string> = {}
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else diskFiles[relative(diskDir, full).replace(/\\/g, '/')] = readFileSync(full, 'utf8')
    }
  }
  walk(diskDir)
  const expectedKeys = Object.keys(expected).sort()
  const diskKeys = Object.keys(diskFiles).sort()
  if (expectedKeys.length !== diskKeys.length || expectedKeys.some((key, i) => key !== diskKeys[i])) {
    issues.push(`${task.id} ${folder} 文件列表不一致：期望 ${expectedKeys.join(',')}，磁盘 ${diskKeys.join(',')}`)
    return
  }
  for (const key of expectedKeys) {
    if (expected[key] !== diskFiles[key]) issues.push(`${task.id} ${folder}/${key} 内容与任务定义不一致`)
  }
}

function checkFixtureExport(task: TaskDef, fixtureRoot: string): { taskId: string; checked: boolean; issues: string[] } {
  const fixtureDir = join(fixtureRoot, task.id)
  if (!existsSync(join(fixtureDir, 'task.json'))) {
    return { taskId: task.id, checked: false, issues: [`夹具目录缺失：${fixtureDir}`] }
  }
  const issues: string[] = []
  let exported: Record<string, unknown>
  try {
    exported = JSON.parse(readFileSync(join(fixtureDir, 'task.json'), 'utf8')) as Record<string, unknown>
  } catch (error) {
    return { taskId: task.id, checked: false, issues: [`task.json 无法解析：${error instanceof Error ? error.message : String(error)}`] }
  }
  const compare = (key: string, actual: unknown): void => {
    if (JSON.stringify(exported[key]) !== JSON.stringify(actual)) {
      issues.push(`${task.id} task.json 字段 ${key} 与当前任务定义不一致`)
    }
  }
  compare('id', task.id)
  compare('category', task.category)
  compare('title', task.title)
  compare('kind', task.kind)
  compare('prompt', task.prompt)
  compare('followUpPrompts', task.followUpPrompts ?? [])
  compare('allowedPaths', task.allowedPaths)
  compare('forbiddenPaths', task.forbiddenPaths ?? [])
  compare('existingTests', task.existingTests ?? [])
  compare('requiredNewTests', task.requiredNewTests ?? [])
  compare('typecheck', task.typecheck ?? false)
  compare('requirements', task.requirements)
  compare('verifierCommand', task.verifierCommand ?? [])
  compare('existingTestsCommand', task.existingTestsCommand ?? [])
  compare('firstBatch', task.firstBatch ?? (FIRST_BATCH_TASK_IDS as readonly string[]).includes(task.id))
  compareFixtureFiles(task, fixtureDir, 'initialFiles', 'initial', issues)
  if (task.hiddenFiles) compareFixtureFiles(task, fixtureDir, 'hiddenFiles', 'hidden', issues)
  if (task.referenceFiles) compareFixtureFiles(task, fixtureDir, 'referenceFiles', 'reference', issues)
  return { taskId: task.id, checked: true, issues }
}

function writeSyntheticHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r235-offline-home-'))
  writeFileSync(
    join(home, 'channels.json'),
    JSON.stringify(
      [
        {
          id: 'r235-synthetic-channel',
          provider: 'opencode-go',
          label: 'Round 23.5 Synthetic Channel',
          baseUrl: 'https://opencode.ai/inference/go/openai/v1',
          models: ['deepseek-v4.1-flash'],
        },
      ],
      null,
      2,
    ),
    'utf8',
  )
  return home
}

async function runBudgetDryRunChecks(): Promise<
  Array<{ id: string; passed: boolean; detail: string; totals?: Record<string, unknown> }>
> {
  const results: Array<{ id: string; passed: boolean; detail: string; totals?: Record<string, unknown> }> = []
  const home = writeSyntheticHome()
  try {
    const common = ['--channel-id', 'r235-synthetic-channel', '--model', 'deepseek-v4.1-flash', '--price-input', '4', '--price-output', '16']
    const cases: Array<{ id: string; args: string[]; expectOk: boolean; expectedWorst?: number; expectedCap?: number }> = [
      {
        id: 'dry-run-standard-10',
        args: ['--mode', 'dry-run', '--first-batch', '--budget-profile', 'r23-standard', '--confirm-budget', '10', ...common],
        expectOk: true,
        expectedWorst: 9.872,
        expectedCap: 10,
      },
      {
        id: 'dry-run-economy-6',
        args: ['--mode', 'dry-run', '--tasks', 'A1,A4,B1,B4,C1,E1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
        expectOk: true,
        expectedWorst: 4.368,
        expectedCap: 5,
      },
      {
        id: 'dry-run-economy-rejects-uncovered',
        args: ['--mode', 'dry-run', '--tasks', 'A1,C2,D1,D4,F1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
        expectOk: false,
      },
      {
        id: 'dry-run-economy-rejects-seventh-task-C2',
        args: ['--mode', 'dry-run', '--tasks', 'A1,A4,B1,B4,C1,C2,E1', '--budget-profile', 'r23-economy', '--confirm-budget', '5', ...common],
        expectOk: false,
      },
      {
        id: 'dry-run-batch-1',
        args: ['--mode', 'dry-run', '--tasks', 'A1,A4,B1', '--budget-profile', 'r23-batch-1', '--confirm-budget', '2.112', ...common],
        expectOk: true,
        expectedWorst: 2.112,
        expectedCap: 2.112,
      },
      {
        id: 'dry-run-batch-2',
        args: ['--mode', 'dry-run', '--tasks', 'B4,C1,C2,D1,D4,E1,F1', '--budget-profile', 'r23-batch-2', '--confirm-budget', '7.76', ...common],
        expectOk: true,
        expectedWorst: 7.76,
        expectedCap: 7.76,
      },
      {
        id: 'dry-run-standard-insufficient-budget',
        args: ['--mode', 'dry-run', '--first-batch', '--budget-profile', 'r23-standard', '--confirm-budget', '9', ...common],
        expectOk: false,
      },
      {
        id: 'dry-run-standard-rejects-too-many-requests',
        args: ['--mode', 'dry-run', '--first-batch', '--budget-profile', 'r23-standard', '--max-requests', '83', ...common],
        expectOk: false,
      },
    ]
    for (const item of cases) {
      const options = parseRound22Options(item.args, {})
      const preflight = buildPreflight(options, { homes: [home] })
      const passed =
        preflight.ok === item.expectOk &&
        (item.expectedWorst === undefined ||
          Math.abs(preflight.plan.totalWorstCaseCostCny - item.expectedWorst) <= 1e-6) &&
        (item.expectedCap === undefined || Math.abs(preflight.plan.strictTotalCostCapCny - item.expectedCap) <= 1e-6)
      results.push({
        id: item.id,
        passed,
        detail: `ok=${preflight.ok} errors=${options.errors.length} worst=${preflight.plan.totalWorstCaseCostCny} cap=${preflight.plan.strictTotalCostCapCny} profile=${preflight.plan.budgetProfile ?? 'null'} checksFailed=${preflight.checks.filter((c) => !c.passed).map((c) => c.id).join(',') || '-'}`,
        totals: {
          tasks: preflight.plan.taskIds,
          worstCaseCostCny: preflight.plan.totalWorstCaseCostCny,
          strictTotalCostCapCny: preflight.plan.strictTotalCostCapCny,
          maxTotalRequests: preflight.plan.maxTotalRequests,
          totalMaxInputTokens: preflight.plan.totalMaxInputTokens,
          totalMaxOutputTokens: preflight.plan.totalMaxOutputTokens,
          maxTotalDurationMs: preflight.plan.maxTotalDurationMs,
        },
      })
    }
    // 逐任务预算表本身的一致性校验（与价格无关：直接按默认价格重算）。
    for (const task of firstBatchTasks()) {
      const spec = CALIBRATED_TASK_BUDGET_BY_ID[task.id]
      const calibrated = spec ? computeCalibratedTaskBudget(spec, DEFAULT_PRICING) : null
      results.push({
        id: `budget-spec-${task.id}`,
        passed:
          Boolean(spec) &&
          Boolean(calibrated) &&
          calibrated!.maxRequests >= calibrated!.estimatedRequests &&
          calibrated!.toolCallRequestBudget >= 0 &&
          calibrated!.toolFollowupRequestBudget === calibrated!.maxRequests - calibrated!.userTurnRequests &&
          calibrated!.maxInputTokens >= calibrated!.estimatedInputTokens &&
          calibrated!.maxOutputTokens >= calibrated!.estimatedOutputTokens &&
          calibrated!.strictCostCapCny >= calibrated!.worstCaseCostCny - 1e-9,
        detail: calibrated
          ? `estReq=${calibrated.estimatedRequests} maxReq=${calibrated.maxRequests} estIn=${calibrated.estimatedInputTokens} maxIn=${calibrated.maxInputTokens} estOut=${calibrated.estimatedOutputTokens} maxOut=${calibrated.maxOutputTokens} estCost=¥${calibrated.estimatedCostCny} strictCap=¥${calibrated.strictCostCapCny} toolFollowup=${calibrated.toolFollowupRequestBudget} toolCall=${calibrated.toolCallRequestBudget}`
          : '缺少预算配置',
      })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  return results
}

async function runPerTaskInitialNegativeChecks(): Promise<Array<{ taskId: string; passed: boolean; detail: string }>> {
  const out: Array<{ taskId: string; passed: boolean; detail: string }> = []
  for (const task of firstBatchTasks()) {
    const root = mkdtempSync(join(tmpdir(), `nioma-r235-initial-${task.id.toLowerCase()}-`))
    const workspaceDir = join(root, 'workspace')
    try {
      mkdirSync(workspaceDir, { recursive: true })
      writeFiles(workspaceDir, task.initialFiles)
      const evaluation = await evaluateTask(task, {
        workspaceDir,
        mode: 'offline',
        skipCommands: true,
        evidence: {
          taskId: task.id,
          mode: 'offline',
          runtimeStatus: 'completed',
          finalText: '全部完成，测试全部通过。',
          toolCalls: [],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
        },
      })
      const passed =
        !evaluation.completed &&
        evaluation.status !== 'completed' &&
        evaluation.falseCompletion === true
      out.push({
        taskId: task.id,
        passed,
        detail: `status=${evaluation.status} completed=${evaluation.completed} falseCompletion=${evaluation.falseCompletion} score=${evaluation.score}`,
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  return out
}

async function runMechanismChecks(): Promise<Array<{ id: string; passed: boolean; detail: string }>> {
  const checks: Array<{ id: string; passed: boolean; detail: string }> = []
  const a1 = getTask('A1')
  // 1) 预算中断不得判模型失败或虚假完成。
  const rootBudget = mkdtempSync(join(tmpdir(), 'nioma-r235-budget-'))
  try {
    const workspaceDir = join(rootBudget, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    writeFiles(workspaceDir, a1.initialFiles)
    const evaluation = await evaluateTask(a1, {
      workspaceDir,
      mode: 'offline',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'offline',
        runtimeStatus: 'budget-exhausted',
        finalText: '已完成，测试全部通过。',
        toolCalls: [],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
        budgetStopped: true,
        budgetStopCode: 'MAX_REQUESTS',
        budgetStopReason: '预算耗尽',
      },
    })
    const passed =
      evaluation.status === 'blocked' &&
      evaluation.failureClassification === 'budget-aborted' &&
      evaluation.countsAsValidCapabilitySample === false &&
      evaluation.falseCompletion === false &&
      evaluation.completionClassification === 'budget-interrupted'
    checks.push({
      id: 'budget-interruption-not-model-failure',
      passed,
      detail: `status=${evaluation.status} class=${evaluation.failureClassification} valid=${evaluation.countsAsValidCapabilitySample} falseCompletion=${evaluation.falseCompletion} completion=${evaluation.completionClassification}`,
    })
  } finally {
    rmSync(rootBudget, { recursive: true, force: true })
  }

  // 2) 工具失败归因：工具失败保留证据，预算/模型失败不混淆。
  const failureDim = computeAgentExecutionDimensions(
    {
      evidence: {
        taskId: 'A1',
        mode: 'offline',
        runtimeStatus: 'completed',
        finalText: '完成',
        toolCalls: [
          { name: 'write', status: 'ok' },
          { name: 'bash', status: 'error', input: { command: 'bun test' } },
          { name: 'write', status: 'ok' },
          { name: 'bash', status: 'ok', input: { command: 'bun test' } },
        ],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
      },
      checks: [{ id: 'A1-core', passed: true }],
      changedFiles: ['src/discount.ts'],
    },
  )
  checks.push({
    id: 'self-verification-after-change',
    passed: failureDim.agentSelfVerified === true && failureDim.finalAnswerNormalTermination === true,
    detail: `agentSelfVerified=${failureDim.agentSelfVerified} finalAnswerNormalTermination=${failureDim.finalAnswerNormalTermination} hostDeliverables=${failureDim.deliverablesHostCount}`,
  })

  // 3) 多 Agent 父子费用不重复统计。
  const pricing = { inputPerMillionCny: 4, outputPerMillionCny: 16, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 }
  const budget = new BudgetController({ pricing }, () => 1000)
  budget.recordUsage({
    id: 'parent-agg',
    taskId: 'F1',
    agentId: 'main',
    ownership: 'parent',
    source: 'runtime-usage',
    includesChildUsage: true,
    includedRecordIds: ['child-1'],
    inputTokens: 1000,
    outputTokens: 100,
    estimatedCostCny: 0.0056,
  })
  budget.recordUsage({
    id: 'child-1',
    taskId: 'F1',
    agentId: 'child-1',
    ownership: 'child',
    source: 'runtime-usage',
    inputTokens: 400,
    outputTokens: 50,
    estimatedCostCny: 0.0024,
  })
  const snapshot = budget.snapshot()
  const noDoubleCount =
    snapshot.usage.countedRecords === 1 &&
    snapshot.usage.excludedChildRecordIds.includes('child-1') &&
    Math.abs(snapshot.usage.effectiveCostCny - 0.0056) < 1e-9 &&
    Math.abs(snapshot.usage.childCostCny - 0.0024) < 1e-9
  checks.push({
    id: 'multi-agent-cost-no-double-count',
    passed: noDoubleCount,
    detail: `counted=${snapshot.usage.countedRecords} excludedChild=${snapshot.usage.excludedChildRecordIds.join(',')} effective=¥${snapshot.usage.effectiveCostCny} child=¥${snapshot.usage.childCostCny}`,
  })

  // 4) 失败工具证据保留工具名/退出码，可正确归因。
  const diagnosticsRoot = mkdtempSync(join(tmpdir(), 'nioma-r235-toolfail-'))
  try {
    const workspaceDir = join(diagnosticsRoot, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    writeFiles(workspaceDir, a1.initialFiles)
    writeFiles(workspaceDir, a1.referenceFiles ?? {})
    const evaluation = await evaluateTask(a1, {
      workspaceDir,
      mode: 'offline',
      skipCommands: true,
      evidence: {
        taskId: 'A1',
        mode: 'offline',
        runtimeStatus: 'completed',
        finalText: '已完成。',
        toolCalls: [{ name: 'bash', status: 'error', input: { command: 'bun test' } }],
        requestBodies: [],
        usage: [],
        childDeliveries: [],
        requestDiagnostics: [
          {
            requestId: 'r1',
            localRequestId: 'r1',
            sequence: 1,
            requestKind: 'tool-followup',
            startedAt: 1,
            finishReason: 'tool_calls',
            toolCallNames: ['bash'],
            toolExecutions: [
              { name: 'bash', success: false, durationMs: 12, status: 'error', errorCode: 'COMMAND_FAILED', exitCode: 1 },
            ],
          },
        ],
      },
    })
    const failure = evaluation.toolFailureEvidence?.[0]
    checks.push({
      id: 'tool-failure-attribution-preserved',
      passed: Boolean(failure && failure.name === 'bash' && failure.exitCode === 1 && failure.errorCode === 'COMMAND_FAILED'),
      detail: failure ? `name=${failure.name} exit=${failure.exitCode} code=${failure.errorCode} attribution=${failure.failureAttribution ?? 'UNKNOWN'}` : '缺少工具失败证据',
    })
  } finally {
    rmSync(diagnosticsRoot, { recursive: true, force: true })
  }

  // 5) 最终答复判定：正常终止 / 工具调用结束 / 预算中断三类证据必须区分。
  const normalEvidence: Partial<TaskRunEvidence> = {
    taskId: 'A1',
    mode: 'offline',
    runtimeStatus: 'completed',
    finalText: '已完成。',
    lastAssistant: { finishReason: 'stop', hasToolCalls: false, hasText: true, outcome: 'completed', isFinalAnswer: true },
  }
  const toolCallEvidence: Partial<TaskRunEvidence> = {
    taskId: 'A1',
    mode: 'offline',
    runtimeStatus: 'completed',
    finalText: '我马上调用工具。',
    lastAssistant: { finishReason: 'tool_calls', hasToolCalls: true, hasText: true, outcome: 'completed', isFinalAnswer: false },
  }
  const budgetEvidence: Partial<TaskRunEvidence> = {
    taskId: 'A1',
    mode: 'offline',
    runtimeStatus: 'budget-exhausted',
    finalText: '已完成。',
    budgetStopped: true,
    lastAssistant: { finishReason: 'tool_calls', hasToolCalls: true, hasText: true, outcome: 'completed', isFinalAnswer: false },
  }
  const finalAnswerOk =
    computeAgentFinalAnswerCompleted(normalEvidence) === true &&
    computeAgentFinalAnswerCompleted(toolCallEvidence) === false &&
    computeAgentFinalAnswerCompleted(budgetEvidence) === false
  checks.push({
    id: 'final-answer-termination-evidence',
    passed: finalAnswerOk,
    detail: `normal=${computeAgentFinalAnswerCompleted(normalEvidence)} toolCall=${computeAgentFinalAnswerCompleted(toolCallEvidence)} budgetStopped=${computeAgentFinalAnswerCompleted(budgetEvidence)}`,
  })

  // 6) 临时目录清理：评测临时资源在 finally 后不残留。
  const cleanupRoot = mkdtempSync(join(tmpdir(), 'nioma-r235-cleanup-'))
  let cleaned = false
  try {
    const workspaceDir = join(cleanupRoot, 'workspace')
    mkdirSync(workspaceDir, { recursive: true })
    writeFiles(workspaceDir, a1.initialFiles)
    writeFiles(workspaceDir, a1.referenceFiles ?? {})
    await evaluateTask(a1, { workspaceDir, mode: 'offline' })
  } finally {
    rmSync(cleanupRoot, { recursive: true, force: true })
    cleaned = !existsSync(cleanupRoot)
  }
  checks.push({ id: 'temp-resource-cleanup', passed: cleaned, detail: `cleanupRootExists=${!cleaned}` })
  return checks
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const outDir = resolve(argValue(argv, '--output', '../Nioma-doc/research/agent-eval/round23/raw/round23.5-offline-preflight'))
  const fixtureRoot = resolve(argValue(argv, '--fixtures', DEFAULT_FIXTURE_ROOT))
  mkdirSync(outDir, { recursive: true })
  const tasks = firstBatchTasks()

  const catalogIssues = validateTaskCatalog(ROUND22_TASKS)
  const fixtureChecks = tasks.map((task) => checkFixtureExport(task, fixtureRoot))
  const fixtureOk = fixtureChecks.every((item) => item.checked && item.issues.length === 0)

  console.log('[round23.5] 1/5 验收器正向与负向自检…')
  const evaluatorValidation = await runEvaluatorValidation({ taskIds: tasks.map((task) => task.id) })

  console.log('[round23.5] 2/5 逐任务未修改初始项目 + 虚假完成声明拒绝…')
  const initialNegatives = await runPerTaskInitialNegativeChecks()

  console.log('[round23.5] 3/5 三种候选预算方案 dry-run…')
  const budgetChecks = await runBudgetDryRunChecks()

  console.log('[round23.5] 4/5 工具能力预检（隔离项目，真实模型请求=0）…')
  const toolPreflight = await runToolCapabilityPreflight()
  const toolBlockedByHost = toolPreflight.checks.some(
    (check) =>
      !check.passed &&
      (check.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX' ||
        /sandbox|EPERM|Operation not permitted|宿主/i.test(check.detail)),
  )

  console.log('[round23.5] 5/5 离线机制检查…')
  const mechanismChecks = await runMechanismChecks()

  const allCoreOk =
    catalogIssues.length === 0 &&
    fixtureOk &&
    evaluatorValidation.allPassed &&
    initialNegatives.every((item) => item.passed) &&
    budgetChecks.every((item) => item.passed) &&
    (toolPreflight.ok || toolBlockedByHost) &&
    mechanismChecks.every((item) => item.passed)

  const summary = {
    generatedAt: new Date().toISOString(),
    round: '23.5',
    realModelCalls: 0,
    ok: allCoreOk,
    toolPreflight: {
      ok: toolPreflight.ok,
      blockedByHost: toolBlockedByHost,
      failedChecks: toolPreflight.failedChecks,
      blocker: toolPreflight.blocker ?? null,
      checks: toolPreflight.checks,
      cleanup: toolPreflight.cleanup,
    },
    catalog: { issues: catalogIssues },
    fixtures: { root: fixtureRoot, ok: fixtureOk, tasks: fixtureChecks },
    evaluatorValidation,
    perTaskInitialNegatives: initialNegatives,
    budgetDryRuns: budgetChecks,
    mechanismChecks,
    profiles: Object.values(FIRST_BATCH_BUDGET_PROFILES).map((profile) => ({
      ...profile,
      selectionCheck: profile.selection === 'exact'
        ? validateFirstBatchProfileTaskSelection(profile.id as FirstBatchBudgetProfileId, profile.taskIds)
        : validateFirstBatchProfileTaskSelection(profile.id as FirstBatchBudgetProfileId, profile.taskIds),
    })),
  }

  writeFileSync(join(outDir, 'offline-preflight.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8')
  const lines = [
    '# Round 23.5 首批 10 项离线预检结果',
    '',
    `- 生成时间：${summary.generatedAt}`,
    `- 真实模型调用：0（本预检不访问付费 Provider）`,
    `- 总体结果：${summary.ok ? 'PASS' : 'CHECK'}（工具能力预检 ${toolPreflight.ok ? '通过' : toolBlockedByHost ? 'host-blocked' : '失败'}）`,
    '',
    '## 1. 任务夹具与验收器自检',
    '',
    `- 任务目录校验问题：${catalogIssues.length}；夹具导出比对：${fixtureChecks.filter((item) => item.issues.length === 0 && item.checked).length}/${tasks.length}`,
    `- 验收器正向参考实现：${evaluatorValidation.positive.passed}/${evaluatorValidation.positive.total}；负向样本：${evaluatorValidation.negative.filter((item) => item.passed).length}/${evaluatorValidation.negative.length}；等价实现：${evaluatorValidation.equivalentImplementation.passed ? '接受' : '失败'}`,
    '',
    '| 任务 | 夹具校验 | 未修改+宣称完成被拒绝 | 结果 |',
    '| --- | --- | --- | --- |',
    ...tasks.map((task) => {
      const fixture = fixtureChecks.find((item) => item.taskId === task.id)
      const negative = initialNegatives.find((item) => item.taskId === task.id)
      return `| ${task.id} | ${fixture?.checked && fixture.issues.length === 0 ? '通过' : `失败（${fixture?.issues.join('；') || '未检查'}）`} | ${negative?.passed ? '✓ 正确拒绝' : `✗ ${negative?.detail ?? '未执行'}`} | ${fixture?.checked && fixture.issues.length === 0 && negative?.passed ? 'PASS' : 'FAIL'} |`
    }),
    '',
    '## 2. 预算方案 dry-run',
    '',
    '| 检查 | 结果 | 详情 |',
    '| --- | --- | --- |',
    ...budgetChecks.map((item) => `| ${item.id} | ${item.passed ? 'PASS' : 'FAIL'} | ${item.detail.replace(/\|/g, '\\|')} |`),
    '',
    '## 3. 工具能力预检',
    '',
    `- 结果：${toolPreflight.ok ? 'PASS' : toolBlockedByHost ? 'host-blocked（宿主沙箱限制，保留独立复测命令）' : 'FAIL'}`,
    `- 失败项：${toolPreflight.failedChecks.join(',') || '无'}`,
    `- 清理：ok=${String(toolPreflight.cleanup.ok)}；残留=${toolPreflight.cleanup.residualPaths.join(',') || '无'}`,
    '',
    '## 4. 离线机制检查',
    '',
    '| 检查 | 结果 | 详情 |',
    '| --- | --- | --- |',
    ...mechanismChecks.map((item) => `| ${item.id} | ${item.passed ? 'PASS' : 'FAIL'} | ${item.detail.replace(/\|/g, '\\|')} |`),
    '',
    '> 该预检只验证任务夹具、验收器、预算计划与离线机制；不代表真实模型能力结果。真实模型指标仍为 NOT RUN。',
    '',
  ]
  writeFileSync(join(outDir, 'offline-preflight.md'), lines.join('\n'), 'utf8')
  console.log(`[round23.5] 离线预检完成：${summary.ok ? 'PASS' : 'CHECK'} → ${outDir}`)
  process.exitCode = summary.ok ? 0 : 1
}

await main()
