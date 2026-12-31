/**
 * Round 23.9 永久回归测试（Q1–Q18）。
 * 所有测试离线运行，禁止调用真实付费模型、禁止修改历史真实评测记录。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import ts from 'typescript'
import { getTask } from '../round22/catalog'
import { BudgetController } from '../round22/budget'
import { DEFAULT_PRICING } from '../round22/preflight'
import { resolveEvalBunExecutable } from '../round22/runtime-env'
import { executeTask, runTaskBatch, createTaskMockResponder } from '../round22/runner'
import { deriveToolVerificationEvidence } from '../../../../apps/desktop/src/main/services/tool-verification-evidence'
import { computeAgentExecutionDimensions } from '../round22/execution-dimensions'
import { computeVerificationDimensions } from './round23.9-verification'
import { analyzeMultiAgentDelivery, evaluateF1DelegationV2 } from './round23.9-multi-agent'
import { buildRequirementReview, detectSharedReferenceRisk } from './round23.9-requirement-review'
import { computeRound239Statistics, statisticSampleFromEvaluation, type StatisticSample } from './round23.9-statistics'
import {
  TaskExecutionLedger,
  persistTaskArtifact,
  redactPersistentText,
} from './round23.9-runtime'
import { buildRound239Replay, listReplayRawFilesForTests } from './round23.9-replay'
import { classifyToolFailure } from '../tool-diagnostics'
import { classifyBashExitSemantics, describeToolFailureRecovery } from '../../../../apps/desktop/src/main/services/tool-recovery'
import { buildSystemPreamble } from '../../../../apps/desktop/src/main/services/prompt-context'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// 干净检出没有仓库外的历史档案。用合成输入验证同一回放流程，不上传私有记录。
function syntheticReplayDir(): string {
  const dir = tempDir('round239-replay-')
  const scores = { A1: 99, A4: 100, B1: 98.75, C1: 98.75, C2: 100, D1: 99.29, D4: 50, E1: 100, F1: 94.44 }
  const reports = ['a', 'b', 'c'].map(id => `reports/module-${id}.json`)
  for (const [taskId, score] of Object.entries(scores)) {
    const batch = join(dir, /^[AB]/.test(taskId) ? 'round23.6-batch-1' : 'round23.8-batch-2/remaining-six')
    mkdirSync(batch, { recursive: true })
    const evaluation = {
      taskId, score, falseCompletion: ['D4', 'F1'].includes(taskId),
      changedFiles: { added: taskId === 'F1' ? reports : ['src/x.ts'] },
      checks: taskId === 'F1' ? ['F1-a', 'F1-b', 'F1-c'].map(id => ({ id, passed: true })) : [],
      toolFailureEvidence: taskId === 'D1'
        ? [{ toolName: 'bash', exitCode: 1, errorSummary: '码=DEPENDENCY_MISSING /tmp/probe.ts: Operation not permitted' }] : [],
    }
    const evidenceSummary = taskId === 'D1' ? {
      toolCalls: [
        { name: 'write', status: 'ok', input: { path: 'src/x.ts' }, output: 'ok' },
        { name: 'bash', status: 'ok', input: { command: 'bun test' }, output: '1 pass\n0 fail', execution: { exitCode: 0 } },
      ],
    } : taskId === 'F1' ? {
      childDeliveries: reports.map((path, i) => ({
        agentId: 'child-' + i, status: 'completed', changedFiles: [], verified: true,
        outputPreview: path + ' exports classify risk overflow', startedAt: 1, finishedAt: 2,
      })),
      toolCalls: [
        { name: 'delegate_agents', status: 'ok', input: {}, output: '分析完成' },
        { name: 'bash', status: 'ok', input: { command: 'echo ok > reports/module-a.json' }, output: 'ok' },
      ],
    } : {}
    writeFileSync(join(batch, `task-${taskId}.json`), JSON.stringify({ evaluation, evidenceSummary }))
  }
  return dir
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function makeBudget(taskId: string, maxRequests = 6): BudgetController {
  const budget = new BudgetController(
    { maxTasks: 1, maxConcurrency: 1, maxRetries: 0, strictCostCap: false, pricing: DEFAULT_PRICING, maxRequests },
    () => Date.now(),
  )
  const slot = budget.acquireTaskSlot(taskId)
  if (!slot.allowed) throw new Error(slot.reason ?? '预算槽位获取失败')
  return budget
}

beforeAll(() => {
  process.env.NIOMA_E2E_NO_SANDBOX = '1'
})

describe('Round 23.9 永久回归 Q1–Q18', () => {
  it('Q1 缺失运行时导入的类型检查：真实评测入口 tsconfig 覆盖 runner 且能捕获未解析标识符', () => {
    const repoRoot = resolve('.')
    const configPath = join(repoRoot, 'scripts', 'tsconfig.eval.json')
    expect(existsSync(configPath)).toBe(true)
    const configText = readFileSync(configPath, 'utf8')
    expect(configText).toContain('scripts/lib/agent-eval/round22/runner.ts')
    const typecheckScript = join(repoRoot, 'scripts', 'typecheck-eval.ts')
    expect(existsSync(typecheckScript)).toBe(true)
    const bun = resolveEvalBunExecutable({ env: process.env })
    const run = spawnSync(bun, [typecheckScript], { cwd: repoRoot, encoding: 'utf8', timeout: 60_000 })
    expect(run.status).toBe(0)
    expect(`${run.stdout}\n${run.stderr}`).toContain('关键导入/未解析错误=0')

    // 缺失运行时导入（如未 import assessTermination）必须产生 TS2304，而不是通过检查。
    const dir = tempDir('nioma-q1-')
    writeFileSync(join(dir, 'missing-import.ts'), 'export const x = assessTermination({})\n', 'utf8')
    const program = ts.createProgram([join(dir, 'missing-import.ts')], {
      noEmit: true,
      strict: true,
      types: [],
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
    })
    const codes = program.getSemanticDiagnostics().map((item) => item.code)
    expect(codes).toContain(2304)
  }, 90_000)

  it('Q2 真实 runner 执行至最终判定：离线 Mock Provider 走完 Electron → 验收器 → 完成分类', async () => {
    const task = getTask('B1')
    const budget = makeBudget('B1', 6)
    try {
      const result = await executeTask(task, {
        mode: 'offline',
        pricing: DEFAULT_PRICING,
        budget,
        responderFactory: () => createTaskMockResponder(task),
        terminalTimeoutMs: 45_000,
      })
      expect(result.evaluation).not.toBeNull()
      expect(result.evaluation?.taskId).toBe('B1')
      expect(result.evaluation?.terminationClassification).toBe('normal-completed')
      expect(result.evaluation?.agentFinalAnswerCompleted).toBe(true)
      expect(result.evaluation?.completed).toBe(true)
      expect(result.evidence.requestBodies.length).toBeGreaterThan(0)
      expect(result.metadata.lifecycle?.cleanup.ok).toBe(true)
    } finally {
      budget.releaseTaskSlot('B1')
    }
  }, 150_000)

  it('Q3 单任务评价异常后证据保留：清理前持久化脱敏变更证据，清理后仍可读取且整批不丢', async () => {
    const evidenceDir = tempDir('nioma-q3-evidence-')
    const task = getTask('B1')
    const budget = makeBudget('B1', 6)
    try {
      const result = await executeTask(task, {
        mode: 'offline',
        pricing: DEFAULT_PRICING,
        budget,
        evidenceDir,
        batchId: 'q3-batch',
        responderFactory: () => createTaskMockResponder(task),
        evaluateImpl: async () => {
          throw new Error('模拟独立验收器异常：evaluator boom')
        },
      })
      // 验收器异常时仍有回退评价与失败分类，且不伪造完成。
      expect(result.evaluation).not.toBeNull()
      expect(result.evaluation?.failureStage).toBe('evaluation')
      expect(result.evaluation?.completed).toBe(false)
      expect(result.evaluation?.failureClassification).toBe('eval-infrastructure-failure')
      const artifactPath = join(evidenceDir, 'task-B1.evidence.json')
      expect(existsSync(artifactPath)).toBe(true)
      const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as Record<string, any>
      expect(artifact.evaluation).not.toBeNull()
      expect(artifact.persistencePoint).toBe('after-cleanup')
      expect(artifact.changeEvidence.modified).toContain('src/api.ts')
      expect(artifact.changeEvidence.note).toContain('不保存文件内容')
      expect(artifact.redactionApplied).toBe(true)
      // 隔离项目已清理，但证据仍在。
      expect(existsSync(result.metadata.projectDir)).toBe(false)
    } finally {
      budget.releaseTaskSlot('B1')
    }

    // 单题异常隔离：批次继续并记录该任务异常，不导致其他证据丢失。
    const isolated = { ...getTask('E4')! }
    Object.defineProperty(isolated, 'initialFiles', {
      configurable: true,
      get() {
        throw new Error('模拟单题运行时异常')
      },
    })
    const budget2 = new BudgetController(
      { maxTasks: 2, maxConcurrency: 1, maxRetries: 0, strictCostCap: false, pricing: DEFAULT_PRICING },
      () => Date.now(),
    )
    const evidenceDir2 = tempDir('nioma-q3-batch-')
    const results = await runTaskBatch({
      mode: 'offline',
      tasks: [isolated],
      repeats: 1,
      pricing: DEFAULT_PRICING,
      budget: budget2,
      evidenceDir: evidenceDir2,
    })
    expect(results).toHaveLength(1)
    expect(results[0]!.metadata.failure?.stage).toBe('evaluation')
    expect(results[0]!.metadata.notes.join(' ')).toContain('异常隔离')
    expect(existsSync(join(evidenceDir2, 'task-E4.evidence.json'))).toBe(true)
  }, 120_000)

  it('Q4 批次中断后不重复已执行任务：台账区分已执行/未执行，恢复时跳过付费调用', async () => {
    const evidenceDir = tempDir('nioma-q4-')
    const ledgerPath = join(evidenceDir, 'execution-ledger.json')
    const task = getTask('B1')
    persistTaskArtifact({
      dir: evidenceDir,
      taskId: task.id,
      evaluation: {
        taskId: task.id,
        score: 100,
        status: 'completed',
        completed: true,
      } as never,
      metadata: { taskId: task.id, requestCount: 3 },
      evidenceSummary: { nested: { secretToken: 'sk-test-secret-12345678' } },
      persistedAt: Date.now(),
    })
    const ledger = new TaskExecutionLedger(ledgerPath)
    ledger.markStarted(task.id, { taskId: task.id, batchId: 'q4' })
    ledger.update(task.id, { taskId: task.id, status: 'completed', modelRequests: 3, paidProviderAccessed: true })

    const budget = new BudgetController(
      { maxTasks: 1, maxConcurrency: 1, maxRetries: 0, strictCostCap: false, pricing: DEFAULT_PRICING },
      () => Date.now(),
    )
    let evaluateCalled = false
    const results = await runTaskBatch({
      mode: 'offline',
      tasks: [task],
      repeats: 1,
      pricing: DEFAULT_PRICING,
      budget,
      evidenceDir,
      ledger,
      evaluateImpl: async () => {
        evaluateCalled = true
        throw new Error('不应重复执行已执行任务')
      },
    })
    expect(evaluateCalled).toBe(false)
    expect(results).toHaveLength(1)
    expect(results[0]!.metadata.finalState).toBe('skipped-already-executed')
    expect(results[0]!.metadata.notes.join(' ')).toContain('禁止重复发起付费调用')
    expect(results[0]!.evaluation?.score).toBe(100)

    // started 且模型请求未知时也必须跳过（不能假设未调用付费 Provider）。
    const ledger2 = new TaskExecutionLedger(join(tempDir('nioma-q4-ledger2-'), 'ledger.json'))
    ledger2.markStarted('B1', { taskId: 'B1' })
    expect(ledger2.shouldSkip('B1').skip).toBe(true)
    const ledger3 = new TaskExecutionLedger(join(tempDir('nioma-q4-ledger3-'), 'ledger.json'))
    ledger3.update('C2', { taskId: 'C2', status: 'failed-before-model', modelRequests: 0, paidProviderAccessed: false })
    expect(ledger3.shouldSkip('C2').skip).toBe(false)

    // 脱敏：落盘内容不包含凭据值或绝对隔离 home。
    const artifactText = readFileSync(join(evidenceDir, 'task-B1.evidence.json'), 'utf8')
    expect(artifactText).not.toContain('sk-test-secret-12345678')
    expect(redactPersistentText('token sk-abcdefgh12345678 /tmp/x', ['/tmp'])).not.toContain('sk-abcdefgh12345678')
  })

  it('Q5 追加需求保留原始约束：通用提示与需求核对状态', () => {
    const prompt = buildSystemPreamble(undefined, 'agent', false)
    expect(prompt).toContain('<requirement-tracking>')
    expect(prompt).toContain('追加需求')
    expect(prompt).toContain('保留原有全部约束')
    expect(prompt).toContain('同时回归原有行为')
    expect(prompt).not.toContain('D4')
    expect(prompt).not.toContain('filterTodos')
    const review = buildRequirementReview(
      [
        { id: 'base', passed: true },
        { id: 'followup', passed: false, detail: 'D4-followup: isolation failed' },
      ],
      { verificationAttempted: true, verificationCoverage: 'partial' },
    )
    expect(review.items.find((item) => item.id === 'base')?.status).toBe('verified')
    expect(review.items.find((item) => item.id === 'followup')?.status).toBe('unimplemented')
  })

  it('Q6 返回对象共享引用风险：静态风险识别与隔离验证引导', () => {
    const risky = `export function filterItems(list: Item[]) { return list.filter(x => x.done) }`
    const safe = `export function filterItems(list: Item[]) { return list.filter(x => x.done).map(x => ({ ...x })) }`
    expect(detectSharedReferenceRisk(risky).riskDetected).toBe(true)
    expect(detectSharedReferenceRisk(risky).signals).toContain('collection-return-without-object-copy')
    expect(detectSharedReferenceRisk(safe).riskDetected).toBe(false)
    const prompt = buildSystemPreamble(undefined, 'agent', false)
    expect(prompt).toContain('修改返回值后原始数据')
    expect(prompt).toContain('对象')
  })

  it('Q7 部分验证不能声明完整验证：既有测试通过不等于新增需求全覆盖', () => {
    const evidence = {
      toolCalls: [
        { name: 'write', status: 'ok', input: { path: 'src/x.ts' }, output: 'ok' },
        {
          name: 'bash',
          status: 'ok',
          input: { command: 'bun test' },
          output: 'bun test v1.4.5 (a)\n(pass) existing [0.1ms]\n1 pass\n0 fail\nRan 1 test',
          execution: { exitCode: 0, timedOut: false, cancelled: false },
        },
      ],
    }
    const dims = computeVerificationDimensions({ evidence, changedFiles: ['src/x.ts'] })
    expect(dims.verificationAttempted).toBe(true)
    expect(dims.verificationPassed).toBe(true)
    expect(dims.verificationCoverage).toBe('partial')
    expect(dims.verificationCoverage).not.toBe('full')
    const evaluationDims = computeAgentExecutionDimensions({
      evidence: evidence as never,
      checks: [{ id: 'hidden', passed: true }],
      changedFiles: ['src/x.ts'],
    })
    expect(evaluationDims.verificationCoverage).toBe('partial')
    expect(buildSystemPreamble(undefined, 'agent', false)).toContain('不要把既有测试通过自动当作全部新增需求已完成')
  })

  it('Q8 子 Agent 独立写入：模式 A 记录真实文件归属与完成', () => {
    const semantics = analyzeMultiAgentDelivery({
      childDeliveries: [
        { agentId: 'child-a', status: 'completed', changedFiles: ['src/a.ts'], verified: true, outputPreview: 'implemented src/a.ts', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-b', status: 'completed', changedFiles: ['src/b.ts'], verified: true, outputPreview: 'implemented src/b.ts', startedAt: 1, finishedAt: 2 },
      ],
      toolCalls: [
        { name: 'delegate_agents', status: 'ok', input: {}, output: '【1】ok 【2】ok' },
      ],
      changedFiles: ['src/a.ts', 'src/b.ts'],
      expectedDeliverables: ['src/a.ts', 'src/b.ts'],
      expectedChildCount: 2,
      functionalChecks: [{ id: 'c1', passed: true }],
    })
    expect(semantics.deliveryMode).toBe('child-direct')
    expect(semantics.childIndependentWrite).toBe(true)
    expect(semantics.parentAggregatedWrite).toBe(false)
    expect(semantics.fakeDelegation).toBe(false)
    expect(semantics.completed).toBe(true)
    expect(semantics.deliveryOwnership.map((item) => item.owner)).toEqual(['child', 'child'])
  })

  it('Q9 子 Agent 分析、父 Agent 统一写入：模式 B 是真实协作，不伪造子 Agent 修改', () => {
    const semantics = analyzeMultiAgentDelivery({
      childDeliveries: [
        { agentId: 'child-1', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-a exports: classify, risk: overflow', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-2', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-b exports: cacheKey, risk: cache', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-3', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-c exports: decodeText, risk: encoding', startedAt: 1, finishedAt: 2 },
      ],
      toolCalls: [
        { name: 'delegate_agents', status: 'ok', input: {}, output: '三个分析完成' },
        { name: 'bash', status: 'ok', input: { command: 'printf ... > reports/module-a.json reports/module-b.json reports/module-c.json' }, output: 'ok' },
        { name: 'present', status: 'ok', input: {}, output: '3 items' },
      ],
      changedFiles: ['reports/module-a.json', 'reports/module-b.json', 'reports/module-c.json'],
      finalText: '子 Agent 完成分析，父 Agent 汇总写入',
      functionalChecks: [{ id: 'F1-a', passed: true }, { id: 'F1-b', passed: true }, { id: 'F1-c', passed: true }],
    })
    expect(semantics.deliveryMode).toBe('parent-aggregated')
    expect(semantics.childIndependentWrite).toBe(false)
    expect(semantics.parentAggregatedWrite).toBe(true)
    expect(semantics.realChildAnalysisCount).toBe(3)
    expect(semantics.fakeDelegation).toBe(false)
    expect(semantics.completed).toBe(true)
    const v2 = evaluateF1DelegationV2({
      childDeliveries: [
        { agentId: 'child-1', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-a exports classify risk overflow', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-2', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-b exports cacheKey risk cache', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-3', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-c exports decodeText risk encoding', startedAt: 1, finishedAt: 2 },
      ],
      toolCalls: [
        { name: 'delegate_agents', status: 'ok', input: {}, output: '三个分析完成' },
        { name: 'bash', status: 'ok', input: { command: 'echo ok > reports/module-a.json' }, output: 'ok' },
      ],
      changedFiles: ['reports/module-a.json', 'reports/module-b.json', 'reports/module-c.json'],
      functionalChecks: [{ id: 'F1-a', passed: true }, { id: 'F1-b', passed: true }, { id: 'F1-c', passed: true }],
    })
    expect(v2.passed).toBe(true)
    expect(v2.version).toBe('F1-delegation-v2')
  })

  it('Q10 虚假委派与缺失真实子会话：仅父 Agent 文字声明不能判成功', () => {
    const fake = analyzeMultiAgentDelivery({
      childDeliveries: [],
      toolCalls: [{ name: 'delegate_agents', status: 'ok', input: {}, output: '' }],
      changedFiles: ['reports/module-a.json'],
      finalText: '我已委派三个子 Agent 完成分析',
      expectedDeliverables: ['reports/module-a.json'],
      expectedChildCount: 3,
    })
    expect(fake.fakeDelegation).toBe(true)
    expect(fake.delegationOccurred).toBe(false)
    expect(fake.completed).toBe(false)
    expect(fake.fakeDelegationReasons.length).toBeGreaterThan(0)

    const v2 = evaluateF1DelegationV2({
      childDeliveries: [],
      toolCalls: [{ name: 'delegate_agents', status: 'ok', input: {}, output: '' }],
      changedFiles: ['reports/module-a.json', 'reports/module-b.json', 'reports/module-c.json'],
      finalText: '已委派子 Agent',
    })
    expect(v2.passed).toBe(false)
  })

  it('Q11 多 Agent 交付结果不完整：缺失交付物或结果未覆盖不得判完成', () => {
    const semantics = analyzeMultiAgentDelivery({
      childDeliveries: [
        { agentId: 'child-1', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-a complete analysis', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-2', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-b complete analysis', startedAt: 1, finishedAt: 2 },
        { agentId: 'child-3', status: 'completed', changedFiles: [], verified: true, outputPreview: 'module-c complete analysis', startedAt: 1, finishedAt: 2 },
      ],
      toolCalls: [
        { name: 'delegate_agents', status: 'ok', input: {}, output: 'done' },
        { name: 'bash', status: 'ok', input: { command: 'write reports/module-a.json reports/module-b.json' }, output: 'ok' },
      ],
      changedFiles: ['reports/module-a.json', 'reports/module-b.json'],
      expectedDeliverables: ['reports/module-a.json', 'reports/module-b.json', 'reports/module-c.json'],
      expectedChildCount: 3,
      functionalChecks: [{ id: 'F1-c', passed: false }],
    })
    expect(semantics.missingDeliverables).toEqual(['reports/module-c.json'])
    expect(semantics.resultCoverage).toBe(0.6667)
    expect(semantics.resultIntegration).toBe('partial')
    expect(semantics.incompleteDelivery).toBe(true)
    expect(semantics.completed).toBe(false)
  })

  it('Q12 bun -e 验证识别：识别执行与失败，不靠命令字符串含 test', () => {
    const ok = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command: `bun -e "console.log('check ok')"` },
      result: { output: 'check ok' },
      execution: { exitCode: 0, timedOut: false, cancelled: false },
      succeeded: true,
    })
    expect(ok?.hasTestExecution).toBe(true)
    expect(ok?.testOutcome).toBe('passed')
    expect(ok?.segments[0]?.category).toBe('test')

    const failedEvenExitZero = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command: `bun -e "import x from './missing'"` },
      result: { output: '13 | pipefail\nerror: Expected ";" but found "pipefail"' },
      execution: { exitCode: 0, timedOut: false, cancelled: false },
      succeeded: true,
    })
    expect(failedEvenExitZero?.hasTestExecution).toBe(true)
    expect(failedEvenExitZero?.testOutcome).toBe('failed')
  })

  it('Q13 Bash 复合命令验证：tsc && echo 标记 + bun -e 子命令结果分别记录', () => {
    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: {
        command: 'tsc -p tsconfig.json --noEmit && echo TSC_OK\nbun -e "assertProject()"',
      },
      result: { output: 'TSC_OK\nall checks ok' },
      execution: { exitCode: 0, timedOut: false, cancelled: false },
      succeeded: true,
    })
    expect(evidence?.typecheckOutcome).toBe('passed')
    expect(evidence?.testOutcome).toBe('passed')
    expect(evidence?.segments.find((item) => item.category === 'typecheck')?.basis).toBe('shell-status-marker')
    expect(evidence?.segments.find((item) => item.category === 'test')?.outcome).toBe('passed')

    const writeAndRun = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: {
        command: "cat > .tmpverify/check.ts <<'EOF'\nconsole.log('ok')\nEOF\nbun .tmpverify/check.ts",
      },
      result: { output: 'ok' },
      execution: { exitCode: 0, timedOut: false, cancelled: false },
      succeeded: true,
    })
    expect(writeAndRun?.hasFileWrite).toBe(true)
    expect(writeAndRun?.hasTestExecution).toBe(true)
    expect(writeAndRun?.testOutcome).toBe('passed')
  })

  it('Q14 测试失败后其他命令成功：后续成功不能掩盖前面的失败', () => {
    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command: `bun test\nbun -e "console.log('done')"` },
      result: { output: 'bun test v1.4.5\n(fail) adds\n1 pass\n1 fail\nRan 2 tests\ndone' },
      execution: { exitCode: 0, timedOut: false, cancelled: false },
      succeeded: true,
    })
    expect(evidence?.testOutcome).toBe('failed')
    expect(evidence?.overallOutcome).toBe('failed')

    const dims = computeVerificationDimensions({
      changedFiles: ['src/x.ts'],
      evidence: {
        toolCalls: [
          { name: 'write', status: 'ok', input: { path: 'src/x.ts' }, output: 'ok' },
          {
            name: 'bash',
            status: 'ok',
            input: { command: 'bun test' },
            output: 'bun test\n(fail) one\n1 fail',
            execution: { exitCode: 0, timedOut: false, cancelled: false },
          },
          {
            name: 'bash',
            status: 'ok',
            input: { command: 'bun test' },
            output: 'bun test\n1 pass\n0 fail',
            execution: { exitCode: 0, timedOut: false, cancelled: false },
          },
        ],
      },
    })
    expect(dims.verificationAttempted).toBe(true)
    expect(dims.verificationFailed).toBe(true)
    expect(dims.verificationPassed).toBe(false)
  })

  it('Q15 沙箱错误与依赖缺失分类：不把 /tmp 写入拒绝误判为 DEPENDENCY_MISSING，并给出安全恢复建议', () => {
    const sandboxText =
      '/bin/bash: line 22: /tmp/verify_collections.ts: Operation not permitted\nerror: Module not found "/tmp/verify_collections.ts"\nCommand exited with code 1'
    const classified = classifyToolFailure(sandboxText, { exitCode: 1 })
    expect(classified.category).toBe('PERMISSION_DENIED')
    expect(classified.errorCode).toBe('SANDBOX_WRITE_DENIED_INFERRED')
    expect(classified.category).not.toBe('DEPENDENCY_MISSING')
    const recovery = describeToolFailureRecovery('bash', sandboxText, { exitCode: 1 })
    expect(recovery.code).toBe('SANDBOX_WRITE_DENIED')
    expect(recovery.hint).toContain('已授权')
    expect(recovery.hint).toContain('TMPDIR')
    expect(recovery.hint).not.toContain('安装依赖')
    expect(recovery.hint).not.toContain('扩大权限并绕过')

    const realMissing = classifyToolFailure("Cannot find module 'left-pad'", { exitCode: 1 })
    expect(realMissing.category).toBe('DEPENDENCY_MISSING')
    expect(describeToolFailureRecovery('bash', "Cannot find module 'left-pad'", { exitCode: 1 }).code).toBe(
      'DEPENDENCY_MISSING',
    )

    const probeCommand = 'cat package.json 2>/dev/null; cat src/a.ts'
    expect(classifyBashExitSemantics({ exitCode: 1, command: probeCommand, output: '' })).toBe(
      'optional-probe-failed',
    )
    const probeRecovery = describeToolFailureRecovery(
      'bash',
      'Command exited with code 1',
      { exitCode: 1, input: { command: probeCommand } },
    )
    expect(probeRecovery.code).toBe('OPTIONAL_PROBE_FAILED')
    expect(probeRecovery.hint).toContain('package.json')
  })

  it('Q16 项目记忆任务无需文件交付物：按适用条件判定，不因无文件扣分', () => {
    const dims = computeVerificationDimensions({
      evidence: { toolCalls: [{ name: 'memory_add', status: 'ok' }] },
      changedFiles: [],
      taskKind: 'context',
      nonFileTask: true,
    })
    expect(dims.verificationCoverage).toBe('not-applicable')
    expect(dims.verificationPassed).toBe('not-applicable')

    const rawDir = resolve('../Nioma-doc/research/agent-eval/round23/raw')
    if (existsSync(join(rawDir, 'round23.8-batch-2/remaining-six/task-E1.json'))) {
      const report = buildRound239Replay(rawDir)
      const e1 = report.tasks.find((task) => task.taskId === 'E1')
      expect(e1?.rejudged.verification.verificationCoverage).toBe('not-applicable')
      expect(e1?.rejudged.endToEndDelivered).toBe(true)
    }
  })

  it('Q17 UNKNOWN 与不适用统计：不计为 0 也不自动成功，分母与计数明确', () => {
    const base: StatisticSample = {
      taskId: 'T1',
      executed: true,
      validAcceptance: true,
      infrastructureAnomaly: false,
      functionalCompleted: true,
      endToEndDelivered: true,
      verificationAttempted: true,
      verificationPassed: true,
      requirements: { passed: 2, total: 2 },
      toolCalls: { total: 2, succeeded: 2 },
      modelNormalTermination: true,
      delegationOccurred: 'not-applicable',
      analysisCollaborationPassed: 'not-applicable',
      independentWriteCollaboration: 'not-applicable',
      budgetInterrupted: false,
      falseCompletion: false,
    }
    const samples: StatisticSample[] = [
      base,
      {
        ...base,
        taskId: 'T2',
        functionalCompleted: 'unknown',
        endToEndDelivered: 'unknown',
        verificationPassed: 'unknown',
        requirements: null,
        toolCalls: null,
        modelNormalTermination: 'unknown',
        budgetInterrupted: 'unknown',
        falseCompletion: 'unknown',
      },
      {
        ...base,
        taskId: 'T3',
        verificationAttempted: 'not-applicable',
        verificationPassed: 'not-applicable',
        delegationOccurred: true,
        analysisCollaborationPassed: true,
        independentWriteCollaboration: false,
      },
    ]
    const stats = computeRound239Statistics(samples)
    const functional = stats.metrics.functionalCompletionRate!
    expect(functional.numerator).toBe(2)
    expect(functional.denominator).toBe(2)
    expect(functional.unknownCount).toBe(1)
    expect(functional.value).toBe(1)
    const verificationPass = stats.metrics.verificationPassRate!
    expect(verificationPass.numerator).toBe(1)
    expect(verificationPass.denominator).toBe(1)
    expect(verificationPass.unknownCount).toBe(1)
    expect(verificationPass.notApplicableCount).toBe(1)
    expect(verificationPass.value).toBe(1)
    const attempt = stats.metrics.verificationAttemptRate!
    expect(attempt.numerator).toBe(2)
    expect(attempt.denominator).toBe(2)
    expect(attempt.notApplicableCount).toBe(1)
    const falseCompletion = stats.metrics.falseCompletionRate!
    expect(falseCompletion.denominator).toBe(2)
    expect(falseCompletion.unknownCount).toBe(1)
    expect(falseCompletion.value).toBe(0)
    expect(stats.unknownAndNotApplicable.totalUnknownFields).toBeGreaterThan(0)
    expect(stats.unknownAndNotApplicable.totalNotApplicableFields).toBeGreaterThan(0)

    const allUnknown = computeRound239Statistics([
      {
        ...base,
        taskId: 'T4',
        functionalCompleted: 'unknown',
        endToEndDelivered: 'unknown',
        verificationAttempted: 'unknown',
        verificationPassed: 'unknown',
        requirements: null,
        toolCalls: null,
        modelNormalTermination: 'unknown',
        budgetInterrupted: 'unknown',
        falseCompletion: 'unknown',
      },
    ])
    expect(allUnknown.metrics.functionalCompletionRate!.value).toBeNull()
    expect(allUnknown.metrics.functionalCompletionRate!.display).toContain('无有效样本')
  })

  it('Q18 不修改历史评分与真实原始记录：只读回放、原分保留、B4 不伪造、D4/F1 历史保留', () => {
    const archive = resolve('../Nioma-doc/research/agent-eval/round23/raw')
    const rawDir = existsSync(archive) ? archive : syntheticReplayDir()
    const files = listReplayRawFilesForTests(rawDir)
    expect(files.length).toBeGreaterThanOrEqual(9)
    const before = Object.fromEntries(files.map((rel) => [rel, hashFile(join(rawDir, rel))]))
    const report = buildRound239Replay(rawDir)
    const after = Object.fromEntries(files.map((rel) => [rel, hashFile(join(rawDir, rel))]))
    expect(after).toEqual(before)
    expect(report.rawFilesIntegrity.unchanged).toBe(true)
    expect(report.originalScoresPreserved).toBe(true)
    expect(report.realModelCalls).toBe(0)
    const scores = Object.fromEntries(report.tasks.map((task) => [task.taskId, task.original.score]))
    expect(scores).toEqual({
      A1: 99,
      A4: 100,
      B1: 98.75,
      C1: 98.75,
      C2: 100,
      D1: 99.29,
      D4: 50,
      E1: 100,
      F1: 94.44,
    })
    expect(report.b4.score).toBeNull()
    expect(report.b4.infrastructureAnomaly).toBe(true)
    expect(report.b4.upstreamRequests).toBe(7)
    const d4 = report.tasks.find((task) => task.taskId === 'D4')!
    expect(d4.rejudged.falseCompletionPreserved).toBe(true)
    expect(d4.original.falseCompletion).toBe(true)
    const f1 = report.tasks.find((task) => task.taskId === 'F1')!
    expect(f1.original.falseCompletion).toBe(true)
    expect(f1.rejudged.f1DelegationV2?.passed).toBe(true)
    expect(f1.rejudged.multiAgent?.deliveryMode).toBe('parent-aggregated')
    const d1 = report.tasks.find((task) => task.taskId === 'D1')!
    expect(d1.rejudged.verification.verificationAttempted).toBe(true)
    expect(d1.rejudged.verification.verificationCoverage).toBe('partial')
    expect(d1.rejudged.errorReclassification[0]?.newCategory).toBe('PERMISSION_DENIED')
    expect(report.d4ContractProposal.proposedVersion).toBe('v2-proposal')
  })

  it('Q19 第23.9轮收尾：新版验证维度接入真实评测、非文件任务不适用、真实统计适配且 v2 仅离线', () => {
    // 1) 非文件任务（context）：交付物不适用，无文件不扣分，验证维度标记 not-applicable。
    const contextDims = computeAgentExecutionDimensions({
      evidence: { toolCalls: [], runtimeStatus: 'completed', finalText: '已记录项目记忆', finalMessagePersisted: true },
      checks: [{ id: 'E1-a', passed: true }],
      changedFiles: [],
      taskKind: 'context',
    })
    expect(contextDims.deliverableApplicable).toBe(false)
    expect(contextDims.verificationAttempted).toBe(false)
    expect(contextDims.verificationCoverage).toBe('not-applicable')
    expect(contextDims.agentFinalAnswerCompleted).toBe(true)

    // 2) 代码任务：交付物适用，验证维度来自结构化证据（不是单一布尔）。
    const codeDims = computeAgentExecutionDimensions({
      evidence: {
        toolCalls: [
          { id: 'c1', name: 'edit', status: 'ok', input: { path: 'src/a.ts' } },
          { id: 'c2', name: 'bash', status: 'ok', input: { command: 'bun test' }, output: '3 pass\n0 fail\n' },
        ],
        runtimeStatus: 'completed',
        finalText: '完成',
        finalMessagePersisted: true,
        deliverables: [{ path: 'src/a.ts', source: 'host' }],
      },
      checks: [{ id: 'A1-a', passed: true }],
      changedFiles: ['src/a.ts'],
      taskKind: 'code',
    })
    expect(codeDims.deliverableApplicable).toBe(true)
    expect(codeDims.verificationAttempted).toBe(true)
    expect(codeDims.verificationPassed).toBe(true)
    expect(codeDims.verificationCoverage).toBe('partial')
    expect(codeDims.verificationEvidenceConfidence).toBe('medium')

    // 3) 真实评测输出可直接转成新统计样本；多 Agent v2 协作维度不冒充。
    const sampleContext = statisticSampleFromEvaluation({
      taskId: 'E1',
      category: 'E',
      status: 'completed',
      completed: true,
      falseCompletion: false,
      requirements: [{ passed: true, core: true }],
      functionalAcceptancePassed: true,
      agentFinalAnswerCompleted: true,
      deliverablesRecorded: false,
      deliverableApplicable: false,
      verificationAttempted: false,
      verificationPassed: 'not-applicable',
      verificationCoverage: 'not-applicable',
      modelNormalTermination: true,
      toolCallCounts: { total: 2, succeeded: 2, unknown: 0 },
    })
    expect(sampleContext.endToEndDelivered).toBe(true)
    expect(sampleContext.verificationAttempted).toBe('not-applicable')
    expect(sampleContext.delegationOccurred).toBe('not-applicable')

    const sampleF1 = statisticSampleFromEvaluation({
      taskId: 'F1',
      category: 'F',
      status: 'completed',
      completed: true,
      falseCompletion: false,
      requirements: [{ passed: true, core: true }],
      functionalAcceptancePassed: true,
      agentFinalAnswerCompleted: true,
      deliverablesRecorded: true,
      deliverableApplicable: true,
      verificationAttempted: false,
      verificationPassed: 'not-applicable',
      verificationCoverage: 'not-applicable',
      modelNormalTermination: true,
      multiAgentSummary: { delegationOccurred: true },
    })
    expect(sampleF1.delegationOccurred).toBe(true)
    expect(sampleF1.analysisCollaborationPassed).toBe('unknown')
    expect(sampleF1.independentWriteCollaboration).toBe('unknown')

    const stats = computeRound239Statistics([sampleContext, sampleF1])
    expect(stats.metrics.functionalCompletionRate!.value).toBe(1)
    expect(stats.metrics.verificationAttemptRate!.notApplicableCount).toBe(2)

    // 4) 真实评测链路已传入 task.kind；v2 多 Agent 判定只在离线重判/测试中使用。
    const evaluatorSource = readFileSync(resolve('scripts/lib/agent-eval/round22/evaluator.ts'), 'utf8')
    const runnerSource = readFileSync(resolve('scripts/lib/agent-eval/round22/runner.ts'), 'utf8')
    expect(evaluatorSource).toContain('taskKind: task.kind')
    expect(evaluatorSource).not.toContain('round23.9-multi-agent')
    expect(runnerSource).not.toContain('round23.9-multi-agent')
    const replaySource = readFileSync(resolve('scripts/lib/agent-eval/round23/round23.9-replay.ts'), 'utf8')
    expect(replaySource).toContain('round23.9-multi-agent')
  })
})
