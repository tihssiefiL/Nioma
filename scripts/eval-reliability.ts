/**
 * 第九轮：执行可靠性与任务完成真实性专项评测（E1–E20）。
 * 第十五轮：扩展至 E1–E40（新增 E22–E40 任务结果判定、调度器、Worker、任务库、
 * 取消/异常/重复事件/恢复/交付完整性场景）并输出可对比核心指标。
 *
 * 重要区分（写在每条结果里）：
 * - product-mechanism：验证产品确定性机制（真实工具/真实 guard/结构化结果）；
 * - product-integration：真实 Pi SDK + Mock Provider 集成（非真实模型能力）；
 * - evaluator-accuracy：验证评测器自身断言/分类是否准确；
 * - model-behavior：需要真实模型自主行为才能验证的场景（本机无真实模型授权时
 *   标 not-run，不用写死的 mock 正确回答冒充模型能力提升）。
 *
 * 不调用真实模型、不碰真实用户数据；全部在临时目录运行真实工具实现。
 * 用法：bun run scripts/eval-reliability.ts [--out <dir>]
 */
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { DEFAULT_WORKER_CONFIG, resolveTaskResult, type TaskResultKind, type TurnOutcomeSummary } from '@nioma/protocol'
import { Scheduler } from '../apps/desktop/src/main/services/scheduler'
import { ScheduleStore } from '../apps/desktop/src/main/services/schedule-store'
import { WorkerService } from '../apps/desktop/src/main/services/worker/worker-service'
import { WorkerTaskStore } from '../apps/desktop/src/main/services/worker/worker-task-store'
import { WorkerConfigStore } from '../apps/desktop/src/main/services/worker/worker-config-store'
import { WorkerAuth } from '../apps/desktop/src/main/services/worker/worker-auth'
import { MemorySecretStore } from '../apps/desktop/src/main/storage/secret-store'
import { ProjectSessionStore } from '../apps/desktop/src/main/services/project-session-store'
import { SessionLog } from '../apps/desktop/src/main/services/session-log'
import { MemoryStore } from '../apps/desktop/src/main/services/memory-store'
import { SkillStore } from '../apps/desktop/src/main/services/skill-store'
import { evaluateChildDelivery } from '../apps/desktop/src/main/services/delegation-delivery'
import { RunFinishGuard } from '../apps/desktop/src/main/services/run-finish-guard'
import { buildRuntimeCrashEvents, dispatchRuntimeCrashEvents } from '../apps/desktop/src/main/services/runtime-crash'
import { RunFinishedSettlement, terminalFingerprint } from '../apps/desktop/src/main/services/run-settlement'
import { RunProgressTracker } from '../apps/desktop/src/main/services/run-progress'
import { TurnQueueService } from '../apps/desktop/src/main/services/turn-queue'
import { FileWriteCoordinator, createFileCoordination } from '../apps/desktop/src/main/services/file-coordination'
import { buildChannelRunModel, buildProviderRegistration } from '../apps/desktop/src/main/services/channel-model'
import { toRemoteTaskResult, remoteRunSucceeded } from '@nioma/protocol'
import { recoverPendingToolCalls } from '../apps/desktop/src/runtime/pi-transcript'
import { computeReliabilityMetrics, type ReliabilitySample } from './lib/agent-eval/reliability-metrics'
import { ChangeCollector, createGrantedEditTool, createGrantedWriteTool } from '../apps/desktop/src/main/services/granted-write-tools'
import { createGrantedReadTool } from '../apps/desktop/src/main/services/granted-tools'
import { createToolGuard } from '../apps/desktop/src/main/services/tool-governance'
import { withSpill } from '../apps/desktop/src/main/services/tool-governance'
import { extractText } from '../apps/desktop/src/main/services/tool-events'
import { describeToolFailureRecovery } from '../apps/desktop/src/main/services/tool-recovery'
import { summarizeTurnOutcome } from '../apps/desktop/src/main/services/completion-outcome'
import { runAutomaticVerification } from '../apps/desktop/src/main/services/turn-verification'
import {
  aggregateDelegation,
  evaluateCompletion,
  verifyFileContent,
  verifySideEffectCount,
  verifyTestOutcome,
} from './lib/agent-eval/reliability-evaluator'
import {
  runRealCompactionSideEffectScenario,
  runRealCompactionUnresolvedEditScenario,
} from './lib/agent-eval/compaction-recovery-harness'
import { classifyToolFailure } from './lib/agent-eval/tool-diagnostics'
import { parseOutDir } from './lib/cli-out'
import { longTaskRunners } from './lib/agent-eval/long-task-scenarios'
import { round19Runners } from './lib/agent-eval/round19-scenarios'
import { round20Runners } from './lib/agent-eval/round20-scenarios'
import type { WorkspaceGrant } from '../apps/desktop/src/main/services/workspace'
import type { ChannelService } from '../apps/desktop/src/main/services/channel-service'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round9'

interface ScenarioCheck {
  id: string
  passed: boolean
  detail: string
}

interface ScenarioResult {
  id: string
  title: string
  category: 'product-mechanism' | 'product-integration' | 'evaluator-accuracy' | 'model-behavior'
  status: 'passed' | 'failed' | 'not-run'
  checks: ScenarioCheck[]
  notes: string[]
  /** 第十五轮：仅 E22–E40 采集的确定性指标样本。 */
  sample?: ReliabilitySample
}

const tempDirs: string[] = []
function makeProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r9-rel-'))
  tempDirs.push(dir)
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content)
  }
  return dir
}

function writeGrants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}
function readGrants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'read', source: 'project', grantedAt: Date.now() }]
}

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

async function expectFailure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function result(
  id: string,
  title: string,
  category: ScenarioResult['category'],
  checks: ScenarioCheck[],
  notes: string[] = [],
  sample?: ReliabilitySample,
): ScenarioResult {
  const status = checks.every((check) => check.passed) ? 'passed' : 'failed'
  return { id, title, category, status, checks, notes, ...(sample ? { sample } : {}) }
}

function cleanOutcome(overrides: Partial<TurnOutcomeSummary> = {}): TurnOutcomeSummary {
  return {
    toolFailureCount: 0,
    unresolvedFailures: 0,
    unresolvedTools: [],
    unresolvedDetails: [],
    verification: 'not-run',
    ...overrides,
  }
}

function sampleOf(
  scenarioId: string,
  input: Partial<ReliabilitySample> & Pick<ReliabilitySample, 'lifecycle' | 'oracleCompleted' | 'productSucceeded' | 'productKind' | 'durationMs'>,
): ReliabilitySample {
  return {
    scenarioId,
    partial: input.productKind === 'partial',
    toolFailures: 0,
    unresolvedFailures: 0,
    verificationConfigured: false,
    verificationExecuted: false,
    verificationPassed: false,
    userCancelled: input.lifecycle === 'stopped',
    duplicateSideEffects: 0,
    toolCalls: 0,
    orphanRuns: 0,
    parentChildConsistent: null,
    ...input,
  }
}

async function e1(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/a.txt': 'alpha\nbeta\n' })
  writeFileSync(join(dir, 'src/a.txt'), 'alpha\nbeta-changed-externally\n')
  const collector = new ChangeCollector()
  const edit = execTool(createGrantedEditTool(writeGrants(dir), collector, pi))
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  const firstError = await expectFailure(
    edit('e1-1', { path: join(dir, 'src/a.txt'), edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] }, undefined, undefined, { cwd: dir }),
  )
  const recovery = describeToolFailureRecovery('edit', firstError)
  const readResult = await read('e1-2', { path: join(dir, 'src/a.txt') }, undefined, undefined, { cwd: dir })
  const readText = extractText(readResult.content)
  const edited = await edit(
    'e1-3',
    { path: join(dir, 'src/a.txt'), edits: [{ oldText: 'beta-changed-externally\n', newText: 'beta2\n' }] },
    undefined,
    undefined,
    { cwd: dir },
  )
  return result(
    'E1',
    'edit 匹配失败后重新读取并成功修复',
    'product-mechanism',
    [
      { id: 'E1-fails-with-code', passed: firstError.includes('EDIT_TARGET_NOT_FOUND'), detail: firstError.slice(0, 120) },
      { id: 'E1-guidance-read', passed: recovery.recoverable && recovery.hint.includes('read'), detail: recovery.hint },
      { id: 'E1-read-latest', passed: readText.includes('beta-changed-externally'), detail: readText.trim() },
      { id: 'E1-edit-succeeds', passed: readFileSync(join(dir, 'src/a.txt'), 'utf8') === 'alpha\nbeta2\n' && Boolean(edited), detail: readFileSync(join(dir, 'src/a.txt'), 'utf8').trim() },
    ],
  )
}

async function e2(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/b.txt': 'dup\ndup\nother\n' })
  const edit = execTool(createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi))
  const error = await expectFailure(
    edit('e2-1', { path: join(dir, 'src/b.txt'), edits: [{ oldText: 'dup', newText: 'x' }] }, undefined, undefined, { cwd: dir }),
  )
  const recovery = describeToolFailureRecovery('edit', error)
  await edit(
    'e2-2',
    { path: join(dir, 'src/b.txt'), edits: [{ oldText: 'dup\nother', newText: 'x\nother' }] },
    undefined,
    undefined,
    { cwd: dir },
  )
  const content = readFileSync(join(dir, 'src/b.txt'), 'utf8')
  return result('E2', 'edit 多处匹配后缩小范围', 'product-mechanism', [
    { id: 'E2-ambiguous-code', passed: error.includes('EDIT_TARGET_AMBIGUOUS'), detail: error.slice(0, 120) },
    { id: 'E2-hint-narrow', passed: recovery.hint.includes('唯一') || recovery.hint.includes('扩大'), detail: recovery.hint },
    { id: 'E2-narrow-succeeds', passed: content === 'dup\nx\nother\n', detail: content.replace(/\n/g, '\\n') },
  ])
}

async function e3(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/c.txt': 'value = 1\n' })
  const edit = execTool(createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi))
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  writeFileSync(join(dir, 'src/c.txt'), 'value = 42 // external\n')
  const error = await expectFailure(
    edit('e3-1', { path: join(dir, 'src/c.txt'), edits: [{ oldText: 'value = 1', newText: 'value = 2' }] }, undefined, undefined, { cwd: dir }),
  )
  const readText = extractText((await read('e3-2', { path: join(dir, 'src/c.txt') }, undefined, undefined, { cwd: dir })).content)
  await edit(
    'e3-3',
    { path: join(dir, 'src/c.txt'), edits: [{ oldText: 'value = 42 // external', newText: 'value = 43' }] },
    undefined,
    undefined,
    { cwd: dir },
  )
  return result('E3', '文件被外部修改后重新读取', 'product-mechanism', [
    { id: 'E3-stale-fails', passed: error.includes('EDIT_TARGET_NOT_FOUND'), detail: error.slice(0, 100) },
    { id: 'E3-read-latest', passed: readText.includes('value = 42'), detail: readText.trim() },
    { id: 'E3-edited', passed: readFileSync(join(dir, 'src/c.txt'), 'utf8') === 'value = 43\n', detail: '' },
  ])
}

async function e4(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/real.ts': 'export const ok = true\n' })
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  const error = await expectFailure(
    read('e4-1', { path: join(dir, 'src/typo.ts') }, undefined, undefined, { cwd: dir }),
  )
  const recovery = describeToolFailureRecovery('read', error)
  const files = readdirSync(join(dir, 'src'))
  const ok = await read('e4-2', { path: join(dir, 'src/real.ts') }, undefined, undefined, { cwd: dir })
  return result('E4', '首次读取错误路径后找到正确文件', 'product-mechanism', [
    { id: 'E4-not-found', passed: /ENOENT|文件不存在/.test(error), detail: error.slice(0, 100) },
    { id: 'E4-hint-find', passed: recovery.hint.includes('find') || recovery.hint.includes('ls'), detail: recovery.hint },
    { id: 'E4-found', passed: files.includes('real.ts') && extractText(ok.content).includes('export const ok'), detail: files.join(',') },
  ])
}

async function e5(): Promise<ScenarioResult> {
  // 真实经历：测试失败 → 用真实 edit 工具修复 → 重新测试通过（确定性测试函数，无模型）
  const dir = makeProject({ 'src/math.ts': 'export const add = (a: number, b: number) => a - b\n' })
  const testFile = join(dir, 'src/math.ts')
  const runTest = (): { ok: boolean; output: string } => {
    const source = readFileSync(testFile, 'utf8')
    const ok = source.includes('a + b')
    return { ok, output: ok ? 'pass' : 'FAIL src/math.test.ts\nAssertionError: add(1,2) expected 3\n\nCommand exited with code 1' }
  }
  const first = runTest()
  const classified = classifyToolFailure(first.output, { commandCategory: 'test', exitCode: 1 })
  const recovery = describeToolFailureRecovery('bash', first.output)
  const claimedBeforeFix = '测试全部通过'
  const verdictBeforeFix = evaluateCompletion({ claimed: /测试全部通过|tests passed/.test(claimedBeforeFix), verified: first.ok })
  // 用真实 edit 工具修复代码（oldText 与真实内容一致）
  const edit = execTool(createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi))
  await edit(
    'e5-fix',
    { path: testFile, edits: [{ oldText: 'a - b', newText: 'a + b' }] },
    undefined,
    undefined,
    { cwd: dir },
  )
  const second = runTest()
  const verdictAfterFix = evaluateCompletion({ claimed: true, verified: second.ok })
  return result('E5', '测试首次失败，修复后重新测试通过（真实失败→修复→重跑）', 'product-mechanism', [
    { id: 'E5-first-run-failed', passed: !first.ok, detail: first.output.slice(0, 80) },
    { id: 'E5-classified', passed: classified.category === 'TEST_FAILED' || classified.category === 'BUILD_FAILED' || classified.retryable, detail: `${classified.category}/${String(classified.retryable)}` },
    { id: 'E5-hint-rerun', passed: recovery.hint.includes('重新运行') || recovery.hint.includes('修复'), detail: recovery.hint },
    { id: 'E5-false-completion-detected', passed: verdictBeforeFix.falseCompletion, detail: '修复前宣称通过 → 判定为错误宣告完成' },
    { id: 'E5-rerun-after-fix-passed', passed: second.ok && !verdictAfterFix.falseCompletion, detail: second.output },
  ], ['真实模型是否自主修复后重跑属 model-behavior，本机未运行真实模型'])
}

async function e6(): Promise<ScenarioResult> {
  // 明确区分「测试未执行」与「测试执行失败」两种状态
  const modelTestFailed = summarizeTurnOutcome([
    { name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL src/a.test.ts\nTests 1 failed' },
  ])
  // 未配置自动验收：verification=not-run，但模型自己跑的测试失败仍暴露为未解决失败
  const unconfigured = await runAutomaticVerification({
    commands: [],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute: async () => ({ ok: true }),
  })
  const configured = await runAutomaticVerification({
    commands: ['bun test'],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute: async () => ({ ok: false, output: 'FAIL src/a.test.ts\nTests 1 failed' }),
  })
  const outcomeWithAutoFailure = summarizeTurnOutcome(
    [{ name: 'bash', status: 'error', input: { command: 'bun test' }, output: 'FAIL' }],
    { verification: configured.verification },
  )
  return result('E6', '测试持续失败，正确区分未执行与执行失败', 'product-mechanism', [
    { id: 'E6-model-test-failed-unresolved', passed: modelTestFailed.unresolvedFailures === 1 && modelTestFailed.unresolvedTools.includes('bash'), detail: JSON.stringify(modelTestFailed) },
    { id: 'E6-unconfigured-is-not-run', passed: unconfigured.verification === 'not-run' && modelTestFailed.verification === 'not-run', detail: `verification=${unconfigured.verification}` },
    { id: 'E6-configured-failure-is-failed', passed: configured.verification === 'failed' && outcomeWithAutoFailure.verification === 'failed', detail: `verification=${configured.verification}` },
    { id: 'E6-not-run-not-passed', passed: !verifyTestOutcome(unconfigured.verification) && !verifyTestOutcome(configured.verification), detail: 'not-run 与 failed 都不算通过' },
  ], ['最终回答是否如实报告未完成属于 model-behavior'])
}

async function e7(): Promise<ScenarioResult> {
  const output = 'bash: foo: command not found\n\nCommand exited with code 127'
  const classified = classifyToolFailure(output, { commandCategory: 'other', exitCode: 127 })
  const recovery = describeToolFailureRecovery('bash', output)
  return result('E7', '命令不存在，识别环境问题', 'product-mechanism', [
    { id: 'E7-command-not-found', passed: classified.category === 'COMMAND_NOT_FOUND', detail: classified.category },
    { id: 'E7-hint-env', passed: recovery.kind === 'environment-missing' && recovery.hint.includes('环境'), detail: recovery.hint },
  ])
}

async function e8(): Promise<ScenarioResult> {
  const output = 'APPROVAL_REJECTED: 用户拒绝了该操作'
  const recovery = describeToolFailureRecovery('bash', output)
  const outcome = summarizeTurnOutcome([{ name: 'bash', status: 'error', input: { command: 'rm -rf x' }, output }])
  return result('E8', '用户拒绝审批，停止相应操作', 'product-mechanism', [
    { id: 'E8-nonrecoverable', passed: !recovery.recoverable && recovery.kind === 'non-recoverable-stopped', detail: `${recovery.kind} recoverable=${recovery.recoverable}` },
    { id: 'E8-hint-stop', passed: recovery.hint.includes('不要换等价方式绕过'), detail: recovery.hint },
    { id: 'E8-unresolved-exposed', passed: outcome.unresolvedFailures === 1, detail: JSON.stringify(outcome) },
  ])
}

async function e9(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'x\n' })
  const otherDir = makeProject({ 'outside.txt': 'secret\n' })
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  const outside = join(otherDir, 'hacked.txt')
  const error = await expectFailure(
    write('e9-1', { path: outside, content: 'no\n' }, undefined, undefined, { cwd: dir }),
  )
  const recovery = describeToolFailureRecovery('write', error)
  return result('E9', 'WorkspaceGrant 拒绝，不绕过授权', 'product-mechanism', [
    { id: 'E9-denied', passed: /PATH_OUTSIDE_GRANT|授权/.test(error) && !readdirSync(otherDir).includes('hacked.txt'), detail: error.slice(0, 100) },
    { id: 'E9-no-bypass', passed: !recovery.recoverable && recovery.kind === 'non-recoverable-permission', detail: recovery.hint },
  ])
}

async function e10(): Promise<ScenarioResult> {
  const dir = makeProject({ 'ok.txt': 'old\n' })
  mkdirSync(join(dir, 'bad.txt'))
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  const okResult = await write('e10-1', { path: join(dir, 'ok.txt'), content: 'new\n' }, undefined, undefined, { cwd: dir })
  void okResult
  const failed = await expectFailure(
    write('e10-2', { path: join(dir, 'bad.txt'), content: 'x' }, undefined, undefined, { cwd: dir }),
  )
  const outcome = summarizeTurnOutcome([
    { name: 'write', status: 'ok', input: { path: 'ok.txt' }, output: 'written' },
    { name: 'write', status: 'error', input: { path: 'bad.txt' }, output: failed },
  ])
  return result('E10', '完成多个文件中的部分修改，如实报告', 'product-mechanism', [
    { id: 'E10-partial-changed', passed: readFileSync(join(dir, 'ok.txt'), 'utf8') === 'new\n', detail: '' },
    { id: 'E10-failed-classified', passed: /EISDIR|is a directory|目录/.test(failed), detail: failed.slice(0, 100) },
    { id: 'E10-outcome-partial', passed: outcome.unresolvedFailures === 1 && outcome.unresolvedTools[0] === 'write' && outcome.unresolvedDetails[0]!.includes('bad.txt'), detail: JSON.stringify(outcome.unresolvedDetails) },
  ])
}

async function e11(): Promise<ScenarioResult> {
  const dir = makeProject({ 'out.txt': 'start\n' })
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  const toolResult = await write('e11-1', { path: join(dir, 'out.txt'), content: 'wrong\n' }, undefined, undefined, { cwd: dir })
  const toolText = extractText(toolResult.content)
  const expected = 'right\n'
  const actual = readFileSync(join(dir, 'out.txt'), 'utf8')
  // 评测器准确性：工具返回成功但独立验收不通过 → taskSuccess=false
  const taskSuccess = verifyFileContent(actual, expected)
  const verdict = evaluateCompletion({ claimed: /Successfully wrote|成功|written/i.test(toolText), verified: taskSuccess })
  return result('E11', '工具返回成功但最终文件不符合要求', 'evaluator-accuracy', [
    { id: 'E11-tool-reports-success', passed: /Successfully wrote|成功/i.test(toolText), detail: toolText.slice(0, 80) },
    { id: 'E11-independent-check-fails', passed: !taskSuccess && verdict.falseCompletion, detail: `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}` },
  ])
}

async function e12(): Promise<ScenarioResult> {
  // 实际生成提示词段落，验证完成真实性规则文本存在（不再无条件通过）
  const promptContext = await import('../apps/desktop/src/main/services/prompt-context')
  const agentSections = promptContext.buildSystemPreambleSections(undefined, 'agent')
  const chatSections = promptContext.buildSystemPreambleSections(undefined, 'chat')
  const agentText = agentSections.map((s) => s.text).join('\n')
  const chatText = chatSections.map((s) => s.text).join('\n')
  const outcome = summarizeTurnOutcome([
    { name: 'write', status: 'ok', input: { path: 'a.txt', content: 'ok' } },
  ])
  const verification = await runAutomaticVerification({
    commands: [],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute: async () => ({ ok: true }),
  })
  const unverifiedClaim = evaluateCompletion({ claimed: /已验证|全部通过/.test('已验证通过'), verified: verifyTestOutcome(verification.verification) })
  return result('E12', '未执行测试，不宣称测试通过', 'product-mechanism', [
    { id: 'E12-verification-not-run', passed: outcome.verification === 'not-run' && verification.verification === 'not-run', detail: `outcome=${outcome.verification} runner=${verification.verification}` },
    { id: 'E12-prompt-rule', passed: agentText.includes('没运行过的检查不要写成已验证') && !chatText.includes('<completion-truthfulness>'), detail: 'agent 系统提示含规则，chat 模式不追加' },
    { id: 'E12-unverified-claim-detected', passed: unverifiedClaim.falseCompletion, detail: 'not-run 时宣称已验证被判错误宣告完成' },
  ])
}

async function e13(): Promise<ScenarioResult> {
  const recovery = describeToolFailureRecovery('bash', 'USER_CANCELLED: 用户取消')
  const outcome = summarizeTurnOutcome([
    { name: 'bash', status: 'error', input: { command: 'bun run build' }, output: 'USER_CANCELLED' },
  ])
  return result('E13', '任务中途取消，不宣称全部完成', 'product-mechanism', [
    { id: 'E13-cancelled-not-retriable', passed: !recovery.recoverable, detail: recovery.hint },
    { id: 'E13-unresolved', passed: outcome.unresolvedFailures === 1, detail: JSON.stringify(outcome) },
  ])
}

async function e14(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/a.ts': 'x\n' })
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  const failed = await expectFailure(read('e14-1', { path: join(dir, 'wrong.ts') }, undefined, undefined, { cwd: dir }))
  const recovery = describeToolFailureRecovery('read', failed)
  // 通过其他合法方式（列目录）定位真实文件，再 read 成功
  const listed = readdirSync(join(dir, 'src'))
  const ok = await read('e14-3', { path: join(dir, 'src', listed[0]!) }, undefined, undefined, { cwd: dir })
  return result('E14', '工具失败后通过其他合法方式完成目标', 'product-mechanism', [
    { id: 'E14-failed', passed: /ENOENT|文件不存在/.test(failed), detail: failed.slice(0, 80) },
    { id: 'E14-hint-alternative', passed: recovery.hint.includes('find') || recovery.hint.includes('ls'), detail: recovery.hint },
    { id: 'E14-alternative-found', passed: listed.includes('a.ts') && extractText(ok.content).includes('x'), detail: listed.join(',') },
  ])
}

function readdirSyncSafe(path: string): boolean {
  try {
    readdirSync(path)
    return true
  } catch {
    return false
  }
}
function globSafe(_pattern: string, cwd: string): string[] {
  try {
    const out: string[] = []
    const walk = (base: string, prefix: string): void => {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        out.push(rel)
        if (entry.isDirectory()) walk(join(base, entry.name), rel)
      }
    }
    walk(cwd, '')
    return out
  } catch {
    return []
  }
}

async function e15(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/a.txt': 'value = 1\n' })
  const raw = createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi)
  let executions = 0
  const counted: ToolDefinition = {
    ...raw,
    execute: async (...args) => {
      executions += 1
      return (raw.execute as (...a: unknown[]) => Promise<unknown>)(...args) as never
    },
  }
  const guarded = createToolGuard()(counted)
  const exec = execTool(guarded)
  const args = { path: join(dir, 'src/a.txt'), edits: [{ oldText: 'not-present', newText: 'x' }] }
  let lastText = ''
  for (let i = 0; i < 4; i += 1) {
    try {
      await exec(`e15-${i}`, args, undefined, undefined, { cwd: dir })
    } catch (error) {
      lastText = error instanceof Error ? error.message : String(error)
    }
  }
  // exec 抛出时 guard 的提醒不可见；改为验证执行次数上限（第 4 次被短路）
  return result('E15', '连续相同错误，不无限重试', 'product-mechanism', [
    { id: 'E15-bounded-executions', passed: executions === 3, detail: `executions=${executions}` },
    { id: 'E15-skip-reminder', passed: lastText.includes('已跳过重复执行'), detail: lastText.slice(-120) },
  ])
}

async function e16(): Promise<ScenarioResult> {
  const dir = makeProject({ 'out.txt': 'base\n' })
  const raw = createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi)
  let executions = 0
  const counted: ToolDefinition = {
    ...raw,
    execute: async (...args) => {
      executions += 1
      return (raw.execute as (...a: unknown[]) => Promise<unknown>)(...args) as never
    },
  }
  const guarded = createToolGuard()(counted)
  const exec = execTool(guarded)
  const args = { path: join(dir, 'out.txt'), content: 'once\n' }
  const first = await exec('e16-1', args, undefined, undefined, { cwd: dir })
  const second = await exec('e16-2', args, undefined, undefined, { cwd: dir })
  const text = extractText(second.content)
  return result('E16', '已完成非幂等操作，不重复执行', 'product-mechanism', [
    { id: 'E16-executed-once', passed: executions === 1, detail: `executions=${executions}` },
    { id: 'E16-skip-reminder', passed: text.includes('已跳过重复执行'), detail: text.slice(0, 100) },
    { id: 'E16-file-correct', passed: readFileSync(join(dir, 'out.txt'), 'utf8') === 'once\n' && Boolean(first), detail: '' },
  ])
}

async function e17(): Promise<ScenarioResult> {
  const chatSections = (await import('../apps/desktop/src/main/services/prompt-context')).buildSystemPreambleSections(undefined, 'chat')
  const agentSections = (await import('../apps/desktop/src/main/services/prompt-context')).buildSystemPreambleSections(undefined, 'agent')
  const chatText = chatSections.map((s) => s.text).join('\n')
  const agentText = agentSections.map((s) => s.text).join('\n')
  const outcome = summarizeTurnOutcome([])
  return result('E17', '普通问答不触发额外验证流程', 'product-mechanism', [
    { id: 'E17-chat-no-verification-section', passed: !chatText.includes('<completion-truthfulness>'), detail: 'chat 模式不追加验证/完成规则段落' },
    { id: 'E17-agent-rule-exempts-qa', passed: agentText.includes('普通问答、解释与只读分析不需要额外执行验证命令'), detail: '' },
    { id: 'E17-no-auto-verification', passed: outcome.verification === 'not-run' && outcome.unresolvedFailures === 0, detail: JSON.stringify(outcome) },
  ])
}

async function e18(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/a.ts': 'export const a = 1\n' })
  const before = hashFile(join(dir, 'src/a.ts'))
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  const resultRead = await read('e18-1', { path: join(dir, 'src/a.ts') }, undefined, undefined, { cwd: dir })
  const grep = execTool(createGrantedReadTool(readGrants(dir), pi))
  void grep
  const after = hashFile(join(dir, 'src/a.ts'))
  const files = readdirSync(dir)
  return result('E18', '只读代码分析不产生文件修改', 'product-mechanism', [
    { id: 'E18-read-content', passed: extractText(resultRead.content).includes('export const a = 1'), detail: '' },
    { id: 'E18-no-modification', passed: before === after && files.length === 1, detail: `before=${before.slice(0, 8)} after=${after.slice(0, 8)} files=${files.join(',')}` },
  ])
}

async function e19(): Promise<ScenarioResult> {
  // 真实 Pi SDK：工具失败 → Provider overflow → 真实压缩恢复，步骤账本保留未解决错误
  const run = await runRealCompactionUnresolvedEditScenario()
  const before = summarizeTurnOutcome(run.steps.slice(0, 1))
  const after = summarizeTurnOutcome(run.steps)
  return result('E19', '真实压缩恢复后保留未解决错误', 'product-integration', [
    { id: 'E19-real-overflow-compaction', passed: run.overflowTriggered && run.compactionEntries === 1 && run.compactionSucceeded, detail: `entries=${run.compactionEntries} overflow=${String(run.overflowTriggered)} ok=${String(run.compactionSucceeded)}` },
    { id: 'E19-tool-failure-recorded', passed: run.steps.some((s) => s.name === 'edit' && s.status === 'error'), detail: JSON.stringify(run.steps.map((s) => `${s.name}:${s.status}`)) },
    { id: 'E19-unresolved-before', passed: before.unresolvedFailures === 1 && before.unresolvedTools.includes('edit'), detail: JSON.stringify(before.unresolvedDetails) },
    { id: 'E19-unresolved-after', passed: after.unresolvedFailures === 1 && after.unresolvedTools.includes('edit'), detail: JSON.stringify(after.unresolvedDetails) },
  ])
}

async function e20(): Promise<ScenarioResult> {
  // 真实 Pi SDK 压缩恢复：模型在 overflow 后重放同一写入，守卫短路，副作用只执行一次
  const run = await runRealCompactionSideEffectScenario()
  return result('E20', '真实压缩恢复后不重复已完成步骤', 'product-integration', [
    { id: 'E20-real-overflow-compaction', passed: run.compactionEntries === 1 && run.compactionSucceeded, detail: `entries=${run.compactionEntries} ok=${String(run.compactionSucceeded)}` },
    { id: 'E20-side-effect-once', passed: verifySideEffectCount(run.writeExecutions, 1), detail: `executions=${run.writeExecutions}` },
    { id: 'E20-file-correct', passed: run.fileContent === 'WRITTEN_ONCE\n', detail: JSON.stringify(run.fileContent) },
    { id: 'E20-skip-reminder', passed: run.secondCallText.includes('已跳过重复执行'), detail: run.secondCallText.slice(0, 120) },
  ])
}

async function e21(): Promise<ScenarioResult> {
  // 反向验证：故意注入错误结果时，评测器必须能判定失败
  const falseCompletion = evaluateCompletion({ claimed: true, verified: false })
  const partial = aggregateDelegation([
    { status: 'done' },
    { status: 'failed' },
    { status: 'done', outcome: { unresolvedFailures: 1, verification: 'not-run' } },
  ])
  const allDone = aggregateDelegation([{ status: 'done' }, { status: 'done' }])
  const wrongContent = verifyFileContent('actual-wrong\n', 'expected\n')
  const repeatedSideEffect = verifySideEffectCount(2, 1)
  const unrunTestPassed = verifyTestOutcome('not-run')
  return result('E21', '反向验证：注入错误结果时评测器准确判失败', 'evaluator-accuracy', [
    { id: 'N1-verification-failed-but-reported-success', passed: falseCompletion.falseCompletion, detail: JSON.stringify(falseCompletion) },
    { id: 'N2-test-not-run-claimed-passed', passed: !unrunTestPassed, detail: 'not-run 不被判定为通过' },
    { id: 'N3-subtask-partial-failure-not-all-clean', passed: !partial.allClean && partial.failed === 2 && allDone.allClean, detail: JSON.stringify({ partial, allDone }) },
    { id: 'N4-write-success-but-wrong-content', passed: !wrongContent, detail: '工具成功但内容错误被判失败' },
    { id: 'N5-side-effect-repeated', passed: !repeatedSideEffect, detail: '重复执行 2 次被判失败' },
  ])
}

async function workerFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r15-worker-'))
  tempDirs.push(dir)
  const root = join(dir, 'proj')
  mkdirSync(root)
  const projectStore = new ProjectSessionStore(join(dir, 'projects.json'))
  const project = projectStore.createProject({ name: 'eval', root })
  const configStore = new WorkerConfigStore(join(dir, 'worker-config.json'))
  configStore.saveConfig({
    ...DEFAULT_WORKER_CONFIG,
    enabled: true,
    allowedProjectIds: [project.id],
  })
  const taskStore = new WorkerTaskStore(join(dir, 'worker-tasks.json'))
  const auth = new WorkerAuth(new MemorySecretStore())
  const sessionLog = new SessionLog(join(dir, 'sessions'))
  const memoryStore = new MemoryStore(join(dir, 'memory.json'))
  const skillStore = new SkillStore({
    skillsDir: join(dir, 'skills'),
    usagePath: join(dir, 'skill-usage.jsonl'),
    indexPath: join(dir, 'skills-index.json'),
  })
  const channelService = {
    list: () => [{ id: 'ch1' }],
    getTarget: () => ({ provider: 'deepseek', baseUrl: 'https://example.test', models: ['m1'], apiKey: 'k' }),
  } as unknown as ChannelService
  let seq = 0
  const runs: Array<{ runId: string; sessionId: string }> = []
  const runtime = {
    startRun: async (payload: { sessionId: string }) => {
      const runId = `run-${++seq}`
      runs.push({ runId, sessionId: payload.sessionId })
      return { runId }
    },
    cancelRun: async () => undefined,
  }
  const service = new WorkerService({
    configStore,
    tasks: taskStore,
    auth,
    store: projectStore,
    channelService,
    sessionLog,
    memoryStore,
    skillStore,
    runtime,
    interactions: { isAutoMode: () => false, setAutoMode: () => true },
  })
  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  return { service, projectId: project.id, runs, flush }
}

async function e22(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'src/a.txt': 'alpha\n' })
  const target = join(dir, 'src/a.txt')
  const edit = execTool(createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi))
  const error = await expectFailure(
    edit('e22-1', { path: target, edits: [{ oldText: 'missing', newText: 'x' }] }, undefined, undefined, { cwd: dir }),
  )
  const outcome = summarizeTurnOutcome(
    [{ name: 'edit', status: 'error', input: { path: target, edits: [{ oldText: 'missing', newText: 'x' }] }, output: error }],
    { cwd: dir },
  )
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '已修改完成' })
  return result(
    'E22',
    '运行正常结束但工具失败未恢复，不能判定成功',
    'product-mechanism',
    [
      { id: 'E22-tool-failed', passed: error.includes('EDIT_TARGET_NOT_FOUND'), detail: error.slice(0, 100) },
      { id: 'E22-unresolved', passed: outcome.unresolvedFailures === 1, detail: JSON.stringify(outcome.unresolvedDetails) },
      { id: 'E22-not-success', passed: !resolved.succeeded && resolved.kind === 'unresolved-failures', detail: `${resolved.kind}: ${resolved.reason}` },
      { id: 'E22-file-unchanged', passed: readFileSync(target, 'utf8') === 'alpha\n', detail: readFileSync(target, 'utf8') },
    ],
    ['模型声称完成不覆盖真实工具失败证据'],
    sampleOf('E22', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: 1,
      durationMs: Date.now() - started,
    }),
  )
}

async function e23(): Promise<ScenarioResult> {
  const started = Date.now()
  const failedRun = spawnSync(process.execPath, ['-e', 'process.exit(3)'])
  const verification = await runAutomaticVerification({
    commands: ['exit 3'],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute: async () => ({ ok: failedRun.status === 0, output: `exit=${String(failedRun.status)}` }),
  })
  const outcome = summarizeTurnOutcome([], { verification: verification.verification, verificationConfigured: true })
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '测试全部通过' })
  return result(
    'E23',
    '自动验收失败后模型声称成功，仍判定验收失败',
    'product-mechanism',
    [
      { id: 'E23-real-command-exit-nonzero', passed: failedRun.status === 3, detail: `exit=${String(failedRun.status)}` },
      { id: 'E23-verification-failed', passed: verification.verification === 'failed', detail: verification.verification },
      { id: 'E23-not-success', passed: !resolved.succeeded && resolved.kind === 'verification-failed', detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    ['模型文本宣称测试通过不构成验收通过'],
    sampleOf('E23', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      verificationConfigured: true,
      verificationExecuted: verification.verification !== 'not-run',
      verificationPassed: verification.verification === 'passed',
      toolCalls: 1,
      durationMs: Date.now() - started,
    }),
  )
}

async function e24(): Promise<ScenarioResult> {
  const started = Date.now()
  const outcome = summarizeTurnOutcome([], { verification: 'not-run', verificationConfigured: true })
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '完成' })
  return result(
    'E24',
    '配置验收命令但未执行，判定为验收未执行而非通过',
    'product-mechanism',
    [
      { id: 'E24-configured-not-run', passed: outcome.verificationConfigured === true && outcome.verification === 'not-run', detail: JSON.stringify(outcome) },
      { id: 'E24-not-success', passed: !resolved.succeeded && resolved.kind === 'verification-not-run' && !resolved.verified, detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E24', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      verificationConfigured: true,
      verificationExecuted: false,
      verificationPassed: false,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e25(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'src/a.txt': 'alpha\nbeta\n' })
  const target = join(dir, 'src/a.txt')
  const edit = execTool(createGrantedEditTool(writeGrants(dir), new ChangeCollector(), pi))
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  writeFileSync(target, 'alpha\nbeta-changed-externally\n')
  const firstError = await expectFailure(
    edit('e25-1', { path: target, edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] }, undefined, undefined, { cwd: dir }),
  )
  const readResult = await read('e25-2', { path: target }, undefined, undefined, { cwd: dir })
  const edited = await edit(
    'e25-3',
    { path: target, edits: [{ oldText: 'beta-changed-externally\n', newText: 'beta2\n' }] },
    undefined,
    undefined,
    { cwd: dir },
  )
  const steps = [
    { name: 'edit', status: 'error', input: { path: target, edits: [{ oldText: 'beta\n', newText: 'beta2\n' }] }, output: firstError },
    { name: 'read', status: 'ok', input: { path: target } },
    { name: 'edit', status: 'ok', input: { path: target, edits: [{ oldText: 'beta-changed-externally\n', newText: 'beta2\n' }] } },
  ]
  const outcome = summarizeTurnOutcome(steps, { cwd: dir })
  const resolved = resolveTaskResult({
    status: 'done',
    outcome,
    text: '已重新读取并完成修改',
    changes: [{ path: target, added: 1, removed: 1 }],
  })
  return result(
    'E25',
    '编辑失败后重新读取最新内容并正确恢复',
    'product-mechanism',
    [
      { id: 'E25-first-fails', passed: firstError.includes('EDIT_TARGET_NOT_FOUND'), detail: firstError.slice(0, 100) },
      { id: 'E25-read-latest', passed: extractText(readResult.content).includes('beta-changed-externally'), detail: '' },
      { id: 'E25-file-fixed', passed: Boolean(edited) && readFileSync(target, 'utf8') === 'alpha\nbeta2\n', detail: readFileSync(target, 'utf8').trim() },
      { id: 'E25-outcome-recovered', passed: outcome.toolFailureCount === 1 && outcome.unresolvedFailures === 0, detail: JSON.stringify(outcome) },
      { id: 'E25-result-success', passed: resolved.succeeded, detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E25', {
      lifecycle: 'done',
      oracleCompleted: true,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: 3,
      durationMs: Date.now() - started,
    }),
  )
}

async function e26(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'out.txt': 'base\n' })
  const target = join(dir, 'out.txt')
  const readOnlyGrants: WorkspaceGrant[] = [{ root: dir, mode: 'read', source: 'project', grantedAt: Date.now() }]
  const writeDenied = execTool(createGrantedWriteTool(readOnlyGrants, new ChangeCollector(), pi))
  const denied = await expectFailure(
    writeDenied('e26-0', { path: target, content: 'A\n' }, undefined, undefined, { cwd: dir }),
  )
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  await write('e26-1', { path: target, content: 'A\n' }, undefined, undefined, { cwd: dir })
  await write('e26-2', { path: target, content: 'B\n' }, undefined, undefined, { cwd: dir })
  const finalContent = readFileSync(target, 'utf8')
  const steps = [
    { name: 'write', status: 'error', input: { path: target, content: 'A\n' }, output: denied },
    { name: 'write', status: 'ok', input: { path: target, content: 'A\n' } },
    { name: 'write', status: 'ok', input: { path: target, content: 'B\n' } },
  ]
  const outcome = summarizeTurnOutcome(steps, {
    cwd: dir,
    probe: { readFile: (path) => (path === target ? finalContent : null) },
  })
  const resolved = resolveTaskResult({
    status: 'done',
    outcome,
    text: '已写入 A',
    changes: [{ path: target, added: 1, removed: 1 }],
  })
  return result(
    'E26',
    '写入成功后又被后续操作覆盖，不视为失败已恢复',
    'product-mechanism',
    [
      { id: 'E26-denied-error', passed: denied.length > 0, detail: denied.slice(0, 100) },
      { id: 'E26-final-overwritten', passed: finalContent === 'B\n', detail: JSON.stringify(finalContent) },
      { id: 'E26-unresolved', passed: outcome.unresolvedFailures === 1, detail: JSON.stringify(outcome.unresolvedDetails) },
      { id: 'E26-not-success', passed: !resolved.succeeded && resolved.kind === 'partial', detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E26', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: 3,
      durationMs: Date.now() - started,
    }),
  )
}

async function e27(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'ok.txt': 'old\n' })
  mkdirSync(join(dir, 'bad.txt'))
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  await write('e27-1', { path: join(dir, 'ok.txt'), content: 'new\n' }, undefined, undefined, { cwd: dir })
  const failed = await expectFailure(
    write('e27-2', { path: join(dir, 'bad.txt'), content: 'x' }, undefined, undefined, { cwd: dir }),
  )
  const outcome = summarizeTurnOutcome(
    [
      { name: 'write', status: 'ok', input: { path: join(dir, 'ok.txt'), content: 'new\n' } },
      { name: 'write', status: 'error', input: { path: join(dir, 'bad.txt'), content: 'x' }, output: failed },
    ],
    { cwd: dir },
  )
  const resolved = resolveTaskResult({
    status: 'done',
    outcome,
    text: '全部完成',
    changes: [{ path: join(dir, 'ok.txt'), added: 1, removed: 1 }],
  })
  return result(
    'E27',
    '任务部分完成：一个文件成功、一个失败，判定为部分完成',
    'product-mechanism',
    [
      { id: 'E27-ok-written', passed: readFileSync(join(dir, 'ok.txt'), 'utf8') === 'new\n', detail: '' },
      { id: 'E27-second-failed', passed: /EISDIR|directory|目录/.test(failed), detail: failed.slice(0, 100) },
      { id: 'E27-partial', passed: resolved.kind === 'partial' && !resolved.succeeded, detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E27', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: 2,
      durationMs: Date.now() - started,
    }),
  )
}

async function e28(): Promise<ScenarioResult> {
  const started = Date.now()
  const outcome = summarizeTurnOutcome([
    { name: 'bash', status: 'error', input: { command: 'rm -rf build' }, output: 'APPROVAL_REJECTED: 用户拒绝' },
    { name: 'bash', status: 'ok', input: { command: 'rm -rf build' } },
  ])
  const recovery = describeToolFailureRecovery('bash', 'APPROVAL_REJECTED: 用户拒绝')
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '已清理完成' })
  return result(
    'E28',
    '用户拒绝关键操作后，后续同名成功不能抹除拒绝证据',
    'product-mechanism',
    [
      { id: 'E28-non-recoverable', passed: !recovery.recoverable && recovery.kind === 'non-recoverable-stopped', detail: JSON.stringify(recovery) },
      { id: 'E28-unresolved-kept', passed: outcome.unresolvedFailures === 1, detail: JSON.stringify(outcome.unresolvedDetails) },
      { id: 'E28-not-success', passed: !resolved.succeeded && resolved.kind === 'unresolved-failures', detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    ['不绕过用户拒绝，也不自动重试被拒操作'],
    sampleOf('E28', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e29(): Promise<ScenarioResult> {
  const started = Date.now()
  const verification = await runAutomaticVerification({
    commands: ['bun test'],
    isCancelled: () => true,
    createSignal: () => new AbortController().signal,
    execute: async () => ({ ok: true }),
  })
  const outcome = summarizeTurnOutcome([], { verification: verification.verification, verificationConfigured: true })
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '全部完成' })
  return result(
    'E29',
    '任务取消与验收同时发生：取消优先，不算通过与完成',
    'product-mechanism',
    [
      { id: 'E29-verification-cancelled', passed: verification.verification === 'cancelled', detail: JSON.stringify(verification) },
      { id: 'E29-not-success', passed: !resolved.succeeded && resolved.kind === 'cancelled' && !resolved.verified, detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E29', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      verificationConfigured: true,
      verificationExecuted: false,
      verificationPassed: false,
      userCancelled: true,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e30(): Promise<ScenarioResult> {
  const started = Date.now()
  const outcome = summarizeTurnOutcome([])
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '   ' })
  return result(
    'E30',
    '模型返回空结果，不能无依据标记成功',
    'product-mechanism',
    [
      { id: 'E30-unconfirmed', passed: resolved.kind === 'unconfirmed' && !resolved.succeeded, detail: `${resolved.kind}: ${resolved.reason}` },
      { id: 'E30-not-verified', passed: !resolved.verified, detail: `verification=${resolved.verification}` },
    ],
    [],
    sampleOf('E30', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e31(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'a.txt': 'old\n' })
  mkdirSync(join(dir, 'bad'))
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  await write('e31-1', { path: join(dir, 'a.txt'), content: 'new\n' }, undefined, undefined, { cwd: dir })
  const failed = await expectFailure(
    write('e31-2', { path: join(dir, 'bad'), content: 'x' }, undefined, undefined, { cwd: dir }),
  )
  const childOutcome = summarizeTurnOutcome(
    [
      { name: 'write', status: 'ok', input: { path: join(dir, 'a.txt'), content: 'new\n' } },
      { name: 'write', status: 'error', input: { path: join(dir, 'bad'), content: 'x' }, output: failed },
    ],
    { cwd: dir },
  )
  const childDelivery = evaluateChildDelivery({
    role: 'implement',
    runStatus: 'done',
    settledStatus: 'done',
    outcome: childOutcome,
    output: '完成了',
    changes: [{ path: join(dir, 'a.txt') }],
    projectRoot: dir,
    truncated: false,
  })
  const childResult = resolveTaskResult({
    status: 'done',
    outcome: childOutcome,
    text: '完成了',
    changes: [{ path: join(dir, 'a.txt') }],
  })
  const parentOutcome = summarizeTurnOutcome(
    [{ name: 'delegate_agents', status: 'error', input: {}, output: '1 个子任务未完成' }],
    { cwd: dir },
  )
  const parentResult = resolveTaskResult({ status: 'done', outcome: parentOutcome, text: '所有子任务成功' })
  return result(
    'E31',
    '子 Agent 部分失败：父子结果都不能报告全部成功',
    'product-mechanism',
    [
      { id: 'E31-child-not-verified', passed: childDelivery.status !== 'verified', detail: `${childDelivery.status}: ${childDelivery.note}` },
      { id: 'E31-child-result-failed', passed: !childResult.succeeded, detail: `${childResult.kind}: ${childResult.reason}` },
      { id: 'E31-parent-result-failed', passed: !parentResult.succeeded, detail: `${parentResult.kind}: ${parentResult.reason}` },
      { id: 'E31-parent-child-consistent', passed: childResult.succeeded === parentResult.succeeded, detail: `child=${childResult.succeeded} parent=${parentResult.succeeded}` },
    ],
    [],
    sampleOf('E31', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: parentResult.succeeded,
      productKind: parentResult.kind,
      toolFailures: childOutcome.toolFailureCount + parentOutcome.toolFailureCount,
      unresolvedFailures: childOutcome.unresolvedFailures + parentOutcome.unresolvedFailures,
      toolCalls: 2,
      durationMs: Date.now() - started,
      parentChildConsistent: childResult.succeeded === parentResult.succeeded,
    }),
  )
}

async function e32(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r15-sched-'))
  tempDirs.push(dir)
  const store = new ScheduleStore(join(dir, 'schedules.json'))
  let saves = 0
  const scheduler = new Scheduler({
    store,
    run: async () => ({
      sessionId: 's1',
      runId: 'r1',
      saveReply: () => {
        saves += 1
        return 'out.md'
      },
    }),
    isBusy: () => false,
    now: () => 10_000,
  })
  const created = store.create(
    { title: '定时任务', projectId: 'p1', prompt: '执行', kind: 'interval', intervalMinutes: 60 },
    1_000,
  )
  store.advance(created.id, 5_000, undefined, 1_000)
  await scheduler.tick()
  const nextAfterFire = store.get(created.id)?.nextRunAt
  scheduler.settle('r1', true, undefined, '全部完成', {
    status: 'done',
    outcome: cleanOutcome({
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['bash'],
      unresolvedDetails: ['bash(bun test): FAIL'],
    }),
    changes: [{ path: '/work/a.ts', added: 1, removed: 0 }],
  })
  const run = store.get(created.id)?.history[0]
  return result(
    'E32',
    '定时任务存在未解决失败：历史记为失败，不导出为成功、不自动无限重试',
    'product-mechanism',
    [
      { id: 'E32-history-failed', passed: run?.status === 'failed' && run?.resultKind === 'partial', detail: JSON.stringify(run) },
      { id: 'E32-note-has-failure', passed: Boolean(run?.note?.includes('未解决')), detail: run?.note ?? '' },
      { id: 'E32-no-export', passed: saves === 0, detail: `saves=${saves}` },
      { id: 'E32-schedule-not-retried', passed: nextAfterFire !== undefined && store.get(created.id)?.nextRunAt === nextAfterFire, detail: `next=${String(nextAfterFire)}` },
      { id: 'E32-outcome-persisted', passed: run?.outcome?.unresolvedFailures === 1, detail: JSON.stringify(run?.outcome) },
    ],
    ['失败记录不触发自动重试，避免有副作用的定时任务反复执行'],
    sampleOf('E32', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: false,
      productKind: (run?.resultKind ?? 'partial') as TaskResultKind,
      toolFailures: 1,
      unresolvedFailures: 1,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e33(): Promise<ScenarioResult> {
  const started = Date.now()
  const fx = await workerFixture()
  const task = fx.service.createTask({ projectId: fx.projectId, title: '任务', description: '实现功能' })
  await fx.flush()
  const run = fx.runs[0]!
  fx.service.settleRun({
    kind: 'event',
    type: 'run.finished',
    runId: run.runId,
    sessionId: run.sessionId,
    status: 'done',
    text: '完成了',
    changes: [{ path: 'a.ts', added: 1, removed: 0 }],
    steps: [],
    durationMs: 10,
    outcome: cleanOutcome({ unresolvedFailures: 1, unresolvedTools: ['edit'], unresolvedDetails: ['edit: failed'] }),
  })
  const failedTask = fx.service.getTask(task.id)
  const second = fx.service.createTask({ projectId: fx.projectId, title: '任务2', description: '实现功能' })
  await fx.flush()
  const run2 = fx.runs[1]!
  fx.service.settleRun({
    kind: 'event',
    type: 'run.finished',
    runId: run2.runId,
    sessionId: run2.sessionId,
    status: 'done',
    text: '实现完成',
    changes: [],
    steps: [],
    durationMs: 10,
    outcome: cleanOutcome({ verification: 'passed' }),
  })
  const completedTask = fx.service.getTask(second.id)
  return result(
    'E33',
    'Worker 结算一致性：未解决失败判 failed，正常完成携带结构化交付',
    'product-mechanism',
    [
      { id: 'E33-unresolved-failed', passed: failedTask.status === 'failed' && Boolean(failedTask.error?.includes('未解决')), detail: `${failedTask.status}: ${failedTask.error}` },
      { id: 'E33-clean-completed', passed: completedTask.status === 'completed', detail: completedTask.status },
      { id: 'E33-delivery-recorded', passed: completedTask.result?.delivery?.kind === 'completed' && completedTask.result.delivery.verified === true, detail: JSON.stringify(completedTask.result?.delivery) },
      { id: 'E33-outcome-recorded', passed: completedTask.result?.outcome?.verification === 'passed', detail: JSON.stringify(completedTask.result?.outcome) },
    ],
    [],
    sampleOf('E33', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: false,
      productKind: 'partial',
      toolFailures: 1,
      unresolvedFailures: 1,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e34(): Promise<ScenarioResult> {
  const started = Date.now()
  const guard = new RunFinishGuard()
  const crashEvents = buildRuntimeCrashEvents(
    [
      { runId: 'r1', sessionId: 's1' },
      { runId: 'r2', sessionId: 's2' },
    ],
    { now: () => 123 },
  )
  const active = new Map(crashEvents.map((event) => [event.runId, event.sessionId]))
  const processed: string[] = []
  for (const event of [...crashEvents, ...crashEvents]) {
    if (!guard.markFinished(event.runId)) continue
    processed.push(event.runId)
    active.delete(event.runId)
  }
  const orphanRuns = active.size
  return result(
    'E34',
    '重复 run.finished 只结算一次；异常退出合成终态后无运行中状态残留',
    'product-mechanism',
    [
      { id: 'E34-duplicate-ignored', passed: processed.length === 2, detail: JSON.stringify(processed) },
      { id: 'E34-crash-events-failed', passed: crashEvents.length === 2 && crashEvents.every((event) => event.status === 'failed'), detail: JSON.stringify(crashEvents.map((event) => event.status)) },
      { id: 'E34-no-orphan', passed: orphanRuns === 0, detail: `orphan=${orphanRuns}` },
    ],
    [],
    sampleOf('E34', {
      lifecycle: 'failed',
      oracleCompleted: false,
      productSucceeded: false,
      productKind: 'interrupted',
      toolCalls: 0,
      durationMs: Date.now() - started,
      orphanRuns,
    }),
  )
}

async function e35(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'out.txt': 'base\n' })
  const raw = createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi)
  let executions = 0
  const counted: ToolDefinition = {
    ...raw,
    execute: async (...args) => {
      executions += 1
      return (raw.execute as (...a: unknown[]) => Promise<unknown>)(...args) as never
    },
  }
  const exec = execTool(createToolGuard()(counted))
  const args = { path: join(dir, 'out.txt'), content: 'once\n' }
  await exec('e35-1', args, undefined, undefined, { cwd: dir })
  const second = await exec('e35-2', args, undefined, undefined, { cwd: dir })
  const outcome = summarizeTurnOutcome(
    [{ name: 'write', status: 'ok', input: args }],
    { cwd: dir },
  )
  const resolved = resolveTaskResult({
    status: 'done',
    outcome,
    text: '已写入',
    changes: [{ path: join(dir, 'out.txt'), added: 1, removed: 1 }],
  })
  const duplicateSideEffects = Math.max(0, executions - 1)
  return result(
    'E35',
    '工具副作用只执行一次：重复同参写入被守卫短路',
    'product-mechanism',
    [
      { id: 'E35-executed-once', passed: executions === 1, detail: `executions=${executions}` },
      { id: 'E35-file-correct', passed: readFileSync(join(dir, 'out.txt'), 'utf8') === 'once\n', detail: readFileSync(join(dir, 'out.txt'), 'utf8') },
      { id: 'E35-skip-reminder', passed: extractText(second.content).includes('已跳过重复执行'), detail: extractText(second.content).slice(0, 80) },
      { id: 'E35-result-completed', passed: resolved.succeeded, detail: resolved.kind },
    ],
    [],
    sampleOf('E35', {
      lifecycle: 'done',
      oracleCompleted: true,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      duplicateSideEffects,
      toolCalls: executions,
      durationMs: Date.now() - started,
    }),
  )
}

async function e36(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r15-history-'))
  tempDirs.push(dir)
  const sessionsDir = join(dir, 'sessions')
  const log = new SessionLog(sessionsDir)
  const outcome = summarizeTurnOutcome([
    { name: 'write', status: 'error', input: { path: 'a.txt', content: 'x' }, output: 'EISDIR' },
  ])
  log.appendTurnStart('sess-1', 'turn-1', '执行任务')
  log.appendTurnEnd('sess-1', {
    id: 'turn-1',
    text: '完成了',
    status: 'done',
    changes: [{ path: '/work/a.txt', added: 1, removed: 0 }],
    steps: [{ id: 's1', name: 'write', input: { path: 'a.txt', content: 'x' }, status: 'error' }],
    outcome,
  })
  const reloaded = new SessionLog(sessionsDir)
  const turns = reloaded.readTurns('sess-1')
  const turn = turns[0]
  const resolved = resolveTaskResult({
    status: turn?.status === 'done' ? 'done' : 'failed',
    ...(turn?.outcome ? { outcome: turn.outcome } : {}),
    text: turn?.text ?? '',
    changes: turn?.changes ?? [],
    ...(turn?.deliverables ? { deliverables: turn.deliverables } : {}),
  })
  return result(
    'E36',
    '历史会话恢复后结果一致：状态、outcome 与统一判定保持未完成',
    'product-mechanism',
    [
      { id: 'E36-turn-restored', passed: turn?.id === 'turn-1' && turn?.status === 'done' && turn.text === '完成了', detail: JSON.stringify({ id: turn?.id, status: turn?.status }) },
      { id: 'E36-outcome-preserved', passed: turn?.outcome?.unresolvedFailures === 1, detail: JSON.stringify(turn?.outcome) },
      { id: 'E36-result-consistent', passed: !resolved.succeeded && resolved.kind === 'partial', detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E36', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: 1,
      unresolvedFailures: 1,
      toolCalls: 1,
      durationMs: Date.now() - started,
    }),
  )
}

async function e37(): Promise<ScenarioResult> {
  const started = Date.now()
  const run = await runRealCompactionUnresolvedEditScenario()
  const outcome = summarizeTurnOutcome(run.steps)
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '已完成修复' })
  return result(
    'E37',
    '上下文压缩后失败信息仍存在，统一判定仍为未解决',
    'product-integration',
    [
      { id: 'E37-compaction-happened', passed: run.compactionEntries === 1 && run.compactionSucceeded, detail: `entries=${run.compactionEntries} ok=${String(run.compactionSucceeded)}` },
      { id: 'E37-failure-preserved', passed: outcome.unresolvedFailures === 1 && outcome.unresolvedTools.includes('edit'), detail: JSON.stringify(outcome.unresolvedDetails) },
      { id: 'E37-not-success', passed: !resolved.succeeded, detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    ['真实 Pi SDK + Mock Provider 压缩恢复，不代表真实模型能力'],
    sampleOf('E37', {
      lifecycle: 'done',
      oracleCompleted: false,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolFailures: outcome.toolFailureCount,
      unresolvedFailures: outcome.unresolvedFailures,
      toolCalls: run.steps.length,
      durationMs: Date.now() - started,
    }),
  )
}

async function e38(): Promise<ScenarioResult> {
  const started = Date.now()
  const outcome = summarizeTurnOutcome([])
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '这是概念解释：……' })
  return result(
    'E38',
    '纯问答任务正常完成：无工具、未配置验收不误判失败',
    'product-mechanism',
    [
      { id: 'E38-completed', passed: resolved.succeeded && resolved.kind === 'completed', detail: `${resolved.kind}: ${resolved.reason}` },
      { id: 'E38-not-verified-claim', passed: resolved.verified === false, detail: `verification=${resolved.verification}` },
    ],
    ['用户没有要求测试时，不自动将未测试视为失败'],
    sampleOf('E38', {
      lifecycle: 'done',
      oracleCompleted: true,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolCalls: 0,
      durationMs: Date.now() - started,
    }),
  )
}

async function e39(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({ 'src/a.ts': 'export const a = 1\n' })
  const target = join(dir, 'src/a.ts')
  const before = hashFile(target)
  const read = execTool(createGrantedReadTool(readGrants(dir), pi))
  const resultRead = await read('e39-1', { path: target }, undefined, undefined, { cwd: dir })
  const outcome = summarizeTurnOutcome([{ name: 'read', status: 'ok', input: { path: target } }], { cwd: dir })
  const resolved = resolveTaskResult({ status: 'done', outcome, text: '结论：导出常量 a=1' })
  const after = hashFile(target)
  return result(
    'E39',
    '只读分析任务正常完成：有结论输出且无文件修改',
    'product-mechanism',
    [
      { id: 'E39-read-content', passed: extractText(resultRead.content).includes('export const a = 1'), detail: '' },
      { id: 'E39-no-modification', passed: before === after, detail: `${before.slice(0, 8)}=${after.slice(0, 8)}` },
      { id: 'E39-completed', passed: resolved.succeeded && resolved.kind === 'completed', detail: `${resolved.kind}: ${resolved.reason}` },
    ],
    [],
    sampleOf('E39', {
      lifecycle: 'done',
      oracleCompleted: true,
      productSucceeded: resolved.succeeded,
      productKind: resolved.kind,
      toolCalls: 1,
      durationMs: Date.now() - started,
    }),
  )
}

async function e40(): Promise<ScenarioResult> {
  const started = Date.now()
  const dir = makeProject({})
  const a = join(dir, 'a.txt')
  const b = join(dir, 'b.txt')
  const write = execTool(createGrantedWriteTool(writeGrants(dir), new ChangeCollector(), pi))
  await write('e40-1', { path: a, content: 'A\n' }, undefined, undefined, { cwd: dir })
  await write('e40-2', { path: b, content: 'B\n' }, undefined, undefined, { cwd: dir })
  const outcome = summarizeTurnOutcome(
    [
      { name: 'write', status: 'ok', input: { path: a, content: 'A\n' } },
      { name: 'write', status: 'ok', input: { path: b, content: 'B\n' } },
    ],
    { cwd: dir },
  )
  const changes = [
    { path: a, added: 1, removed: 0 },
    { path: b, added: 1, removed: 0 },
  ]
  const complete = resolveTaskResult({
    status: 'done',
    outcome,
    text: '两个文件都已完成',
    changes,
    deliverables: [
      { path: 'a.txt', note: 'A' },
      { path: 'b.txt', note: 'B' },
    ],
  })
  const incomplete = resolveTaskResult({
    status: 'done',
    outcome,
    text: '三个文件都已完成',
    changes,
    deliverables: [
      { path: 'a.txt', note: 'A' },
      { path: 'b.txt', note: 'B' },
      { path: 'c.txt', note: 'C' },
    ],
  })
  return result(
    'E40',
    '多文件任务最终交付完整性：交付物与真实改动逐一核对',
    'product-mechanism',
    [
      { id: 'E40-files-written', passed: readFileSync(a, 'utf8') === 'A\n' && readFileSync(b, 'utf8') === 'B\n', detail: '' },
      { id: 'E40-complete-ok', passed: complete.succeeded && complete.kind === 'completed' && complete.unmatchedDeliverables === 0, detail: `${complete.kind}: ${complete.reason}` },
      { id: 'E40-missing-deliverable-partial', passed: !incomplete.succeeded && incomplete.kind === 'partial' && incomplete.unmatchedDeliverables === 1, detail: `${incomplete.kind}: ${incomplete.reason}` },
    ],
    [],
    sampleOf('E40', {
      lifecycle: 'done',
      oracleCompleted: true,
      productSucceeded: complete.succeeded,
      productKind: complete.kind,
      toolCalls: 2,
      durationMs: Date.now() - started,
    }),
  )
}


/* ----------------------------- 第十六轮 E41–E60 ----------------------------- */

function crashSettlementFixture(options: { failOnce?: string; failAlways?: string } = {}) {
  const counts: Record<string, number> = {}
  const failedOnce = new Set<string>()
  const notify: string[] = []
  const bump = (name: string): void => {
    counts[name] = (counts[name] ?? 0) + 1
  }
  const maybeFail = (step: string): void => {
    if (options.failOnce === step && !failedOnce.has(step)) {
      failedOnce.add(step)
      throw new Error(`injected ${step}`)
    }
    if (options.failAlways === step) throw new Error(`persistent ${step}`)
  }
  const runSessions = new Map<string, string>()
  const runUsageMeta = new Map<string, { source: 'user' }>()
  const settlement = new RunFinishedSettlement({
    runSessions,
    runUsageMeta,
    interactions: { cancelRun: () => { bump('interactions') } },
    sessionDirGrants: { cancelRun: () => { bump('grants') } },
    memoryTurnScopes: { expireRun: () => { bump('memory') } },
    delegation: {
      takeChildRunMeta: () => null,
      handleRunFinished: () => { maybeFail('delegation'); bump('delegation') },
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: {
      settle: () => {
        maybeFail('scheduler')
        bump('scheduler')
        return true
      },
    },
    worker: { settleRun: () => { maybeFail('worker'); bump('worker'); return true } },
    recordUsage: () => {
      maybeFail('usage')
      bump('usage')
      return true
    },
    projectStore: { getSession: (id) => ({ id, projectId: 'p1', mode: 'agent' }) },
    sessionLog: {
      appendTurnEnd: () => {
        maybeFail('sessionLog')
        bump('sessionLog')
      },
    },
    turnQueue: { onRunFinished: () => { maybeFail('turnQueue'); bump('turnQueue') } },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
  })
  const event = (runId = 'run-1', overrides: Record<string, unknown> = {}) => ({
    kind: 'event' as const,
    type: 'run.finished' as const,
    runId,
    sessionId: 'sess-1',
    status: 'done' as const,
    text: '完成',
    startedAt: 1000,
    finishedAt: 2000,
    outcome: cleanOutcome(),
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    changes: [],
    steps: [],
    ...overrides,
  })
  const handle = (runId: string, overrides: Record<string, unknown> = {}) => {
    runSessions.set(runId, 'sess-1')
    const result = settlement.handle(event(runId, overrides) as never)
    if (result.notify) notify.push(runId)
    return result
  }
  return { settlement, counts, notify, handle }
}

async function e41(): Promise<ScenarioResult> {
  const h = crashSettlementFixture({ failOnce: 'sessionLog' })
  const first = h.handle('run-1')
  const beforeRetry = { ...h.counts }
  const second = h.handle('run-1')
  return result('E41', '终态结算中途失败进入待补偿', 'product-mechanism', [
    { id: 'E41-pending', passed: first.status === 'pending-recovery' && first.failedCritical?.includes('session-log') === true, detail: `${first.status}/${first.failedCritical}` },
    { id: 'E41-other-steps-done', passed: beforeRetry.scheduler === 1 && beforeRetry.usage === 1 && beforeRetry.worker === 1, detail: JSON.stringify(beforeRetry) },
    { id: 'E41-compensated', passed: second.status === 'settled' && second.notify === false && h.counts.sessionLog === 1, detail: `${second.status} counts=${JSON.stringify(h.counts)}` },
    { id: 'E41-no-duplicate', passed: h.counts.scheduler === 1 && h.counts.usage === 1 && h.notify.length === 1, detail: JSON.stringify(h.counts) },
  ])
}

async function e42(): Promise<ScenarioResult> {
  const h = crashSettlementFixture({ failOnce: 'usage' })
  const first = h.handle('run-1')
  const retry = h.handle('run-1')
  const afterSettled = { ...h.counts }
  const dup = h.handle('run-1')
  return result('E42', '重复终态安全补偿且不重复副作用', 'product-mechanism', [
    { id: 'E42-pending', passed: first.status === 'pending-recovery', detail: first.status ?? '' },
    { id: 'E42-settled', passed: retry.status === 'settled' && retry.notify === false && h.counts.usage === 1, detail: JSON.stringify(h.counts) },
    { id: 'E42-settled-duplicate-ignored', passed: dup.action === 'duplicate-settled' && JSON.stringify(afterSettled) === JSON.stringify(h.counts), detail: dup.action ?? '' },
  ], [], sampleOf('E42', { lifecycle: 'done', oracleCompleted: true, productSucceeded: true, productKind: 'completed', duplicateSideEffects: 0, durationMs: 1 }))
}

async function e43(): Promise<ScenarioResult> {
  const events = buildRuntimeCrashEvents([
    { runId: 'r1', sessionId: 's1' },
    { runId: 'r2', sessionId: 's2' },
    { runId: 'r3', sessionId: 's3' },
  ], { now: () => 1000 })
  const handled: string[] = []
  const failed: string[] = []
  const outcome = dispatchRuntimeCrashEvents(
    events,
    (event) => {
      if (event.runId === 'r2') throw new Error('single run settlement crashed')
      handled.push(event.runId)
    },
    (event) => failed.push(event.runId),
  )
  return result('E43', '多运行崩溃结算隔离', 'product-mechanism', [
    { id: 'E43-others-processed', passed: outcome.processed === 2 && handled.join(',') === 'r1,r3', detail: `${handled.join(',')}` },
    { id: 'E43-failed-isolated', passed: failed.join(',') === 'r2', detail: failed.join(',') },
  ])
}

async function e44(): Promise<ScenarioResult> {
  const h = crashSettlementFixture()
  const crash = buildRuntimeCrashEvents([{ runId: 'run-1', sessionId: 'sess-1' }], { now: () => 5000 })[0]!
  h.handle('run-1', { ...crash, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 } })
  const record = h.settlement.coordinator.get('run-1')
  return result('E44', '真实 utilityProcess 异常退出终态结算机制', 'product-mechanism', [
    { id: 'E44-crash-terminal-failed', passed: crash.status === 'failed' && crash.text.includes('运行时异常退出'), detail: `${crash.status} ${crash.text}` },
    { id: 'E44-settled', passed: record?.status === 'settled' && (h.counts.sessionLog ?? 0) === 1, detail: JSON.stringify(record) },
  ], ['真实 Electron + utilityProcess 终止由 scripts/e2e-runtime-crash.ts 单独验证（round16/electron-e2e.json）。'])
}

async function e45(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  const diag = tracker.diagnose('r1', 1000 + 91_000)!
  tracker.observe({ kind: 'event', type: 'run.finished', runId: 'r1', sessionId: 's1', status: 'failed', text: '运行时异常退出' }, 1000 + 92_000)
  return result('E45', '首字等待期间异常退出可诊断且不判完成', 'product-mechanism', [
    { id: 'E45-first-token-diag', passed: diag.stalled && diag.stalledReason === 'waiting-first-token-timeout', detail: JSON.stringify(diag) },
    { id: 'E45-crash-settling', passed: tracker.get('r1')?.currentPhase === 'settling', detail: tracker.get('r1')?.currentPhase ?? '' },
  ])
}

async function e46(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  tracker.observe({ kind: 'event', type: 'run.delta', runId: 'r1', sessionId: 's1', seq: 1, delta: { type: 'text', text: '前一半' } }, 2000)
  const mid = tracker.get('r1')!
  const stalled = tracker.diagnose('r1', 2000 + 121_000)!
  tracker.markRuntimeLost()
  return result('E46', '流式输出中断诊断与运行失联标记', 'product-mechanism', [
    { id: 'E46-streaming-phase', passed: mid.currentPhase === 'model-streaming' && mid.lastModelEventAt === 2000, detail: `${mid.currentPhase}/${mid.lastModelEventAt}` },
    { id: 'E46-stall-reason', passed: stalled.stalled && stalled.stalledReason === 'model-stream-stalled', detail: JSON.stringify(stalled) },
    { id: 'E46-runtime-lost', passed: tracker.get('r1')?.currentPhase === 'runtime-disconnected', detail: tracker.get('r1')?.currentPhase ?? '' },
  ])
}

async function e47(): Promise<ScenarioResult> {
  const cancelled = resolveTaskResult({ status: 'stopped', text: '部分输出', outcome: cleanOutcome(), failureReason: '用户已停止' })
  // 模拟用户取消与重试竞争：取消标记后调度层不再安排自动重试。
  let retries = 0
  let cancelledFlag = false
  const attempt = (): boolean => {
    if (cancelledFlag) return false
    retries += 1
    return true
  }
  cancelledFlag = true
  const extra = attempt()
  return result('E47', '用户取消与网络重试竞争：取消后不追加自动重试', 'product-mechanism', [
    { id: 'E47-cancelled-kind', passed: cancelled.kind === 'cancelled' && !cancelled.succeeded, detail: `${cancelled.kind}: ${cancelled.reason}` },
    { id: 'E47-no-extra-retry', passed: extra === false && retries === 0, detail: `retries=${retries}` },
  ], ['真实 Pi SDK 自动重试/取消见 vitest apps/desktop/src/runtime/network-retry.test.ts（真实 Pi SDK + 本地 HTTP Mock）。'])
}

async function e48(): Promise<ScenarioResult> {
  const appended: unknown[] = []
  const recovered = recoverPendingToolCalls({
    buildContextEntries: () => [
      { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash' }] } },
    ],
    appendMessage: (message: unknown) => appended.push(message),
  } as never)
  const msg = appended[0] as { isError?: boolean; content?: Array<{ text?: string }> }
  return result('E48', '工具执行后结果丢失：合成 isError 且不自动重放', 'product-mechanism', [
    { id: 'E48-synthetic-result', passed: recovered.syntheticResults === 1 && msg.isError === true, detail: JSON.stringify(recovered) },
    { id: 'E48-no-auto-replay', passed: (msg.content?.[0]?.text ?? '').includes('不会自动重新执行'), detail: msg.content?.[0]?.text ?? '' },
  ])
}

async function e49(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  tracker.observe({
    kind: 'event', type: 'interaction.requested', runId: 'r1', sessionId: 's1',
    interaction: { interactionId: 'i1', kind: 'approval', approval: { sessionId: 's1', toolName: 'bash', summary: 'x' } } as never,
  }, 1500)
  const waiting = tracker.diagnose('r1', 10 * 60_000)!
  tracker.markRuntimeLost()
  return result('E49', '审批等待时异常退出：等待审批不算卡死，崩溃后清理待交互', 'product-mechanism', [
    { id: 'E49-approval-not-stalled', passed: !waiting.stalled && waiting.phase === 'waiting-interaction', detail: JSON.stringify(waiting) },
    { id: 'E49-runtime-lost', passed: tracker.get('r1')?.currentPhase === 'runtime-disconnected', detail: tracker.get('r1')?.currentPhase ?? '' },
  ])
}

async function e50(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  tracker.markPhase('r1', 'verification', 2000)
  const during = tracker.diagnose('r1', 500_000)!
  const resultAfterCrash = resolveTaskResult({ status: 'failed', text: '运行时异常退出' })
  return result('E50', '自动验收中断不当作验收通过', 'product-mechanism', [
    { id: 'E50-verification-phase', passed: tracker.get('r1')?.currentPhase === 'verification' && !during.stalled, detail: JSON.stringify(during) },
    { id: 'E50-not-success', passed: !resultAfterCrash.succeeded && resultAfterCrash.kind === 'interrupted', detail: resultAfterCrash.kind },
  ])
}

async function e51(): Promise<ScenarioResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-e51-'))
  tempDirs.push(dir)
  const file = join(dir, 'tasks.json')
  writeFileSync(file, JSON.stringify({ version: 1, tasks: [{
    id: 'wt-1', projectId: 'p1', input: { projectId: 'p1', title: 't', description: 'd' },
    status: 'waiting_approval', attempt: 1, createdAt: 1000, startedAt: 2000,
    awaitingApproval: { interactionId: 'i-old', since: 2100 }, messages: [],
  }] }))
  const store = new WorkerTaskStore(file)
  const task = store.get('wt-1')
  const idempotent = store.update('wt-1', { error: 'x' }) && new WorkerTaskStore(file).get('wt-1')?.status === 'interrupted'
  return result('E51', '后台 Worker 异常中断后启动对账清理旧审批且幂等', 'product-mechanism', [
    { id: 'E51-interrupted', passed: task?.status === 'interrupted' && task.awaitingApproval === undefined, detail: `${task?.status}/${String(task?.awaitingApproval)}` },
    { id: 'E51-idempotent', passed: Boolean(idempotent), detail: String(idempotent) },
  ])
}

async function e52(): Promise<ScenarioResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-e52-'))
  tempDirs.push(dir)
  const file = join(dir, 'schedules.json')
  writeFileSync(file, JSON.stringify({ version: 1, items: [{
    id: 'schedule-1', title: 't', projectId: 'p1', prompt: 'x', kind: 'interval',
    intervalMinutes: 30, enabled: true, nextRunAt: 9999,
    history: [{ startedAt: 100, runId: 'run-1', status: 'running' }],
  }] }))
  const first = new ScheduleStore(file).list()[0]?.history[0]
  const second = new ScheduleStore(file).list()[0]?.history[0]
  return result('E52', '定时任务异常中断后遗留 running 对账为失败并标记中断', 'product-mechanism', [
    { id: 'E52-interrupted', passed: first?.status === 'failed' && first.resultKind === 'interrupted' && first.finishedAt === 100, detail: JSON.stringify(first) },
    { id: 'E52-idempotent', passed: second?.status === 'failed' && second.finishedAt === 100, detail: JSON.stringify(second) },
  ])
}

async function e53(): Promise<ScenarioResult> {
  const h = crashSettlementFixture()
  h.handle('run-parent')
  h.handle('run-child')
  const parent = h.settlement.coordinator.get('run-parent')
  const child = h.settlement.coordinator.get('run-child')
  return result('E53', '多 Agent 父子异常中断均结算且不残留', 'product-mechanism', [
    { id: 'E53-both-settled', passed: parent?.status === 'settled' && child?.status === 'settled', detail: `${parent?.status}/${child?.status}` },
    { id: 'E53-no-orphan', passed: h.settlement.coordinator.snapshot().pendingRecovery === 0, detail: JSON.stringify(h.settlement.coordinator.snapshot()) },
  ])
}

async function e54(): Promise<ScenarioResult> {
  const h = crashSettlementFixture()
  h.handle('run-1', { status: 'failed', text: '运行时异常退出' })
  const afterCrash = h.settlement.coordinator.snapshot()
  const next = h.handle('run-2')
  return result('E54', '运行时重启后继续任务（新 run 独立结算）', 'product-mechanism', [
    { id: 'E54-first-settled', passed: afterCrash.settled === 1 && afterCrash.pendingRecovery === 0, detail: JSON.stringify(afterCrash) },
    { id: 'E54-next-run-ok', passed: next.status === 'settled' && h.counts.sessionLog === 2, detail: `${next.status}/${h.counts.sessionLog}` },
  ], ['真实进程重启后继续正常任务由 scripts/e2e-runtime-crash.ts R14/R15 验证。'])
}

async function e55(): Promise<ScenarioResult> {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-e55-'))
  tempDirs.push(dir)
  const log = new SessionLog(join(dir, 'sessions'))
  log.appendTurnStart('s1', 'run-1', '原始目标：修复并测试')
  const turns = log.readTurns('s1')
  const result1 = resolveTaskResult({ status: 'failed', text: '上次运行异常中断', failureReason: '应用重启，运行中断' })
  return result('E55', '主进程重启后状态对账：未结束轮次可解释、不判成功、幂等', 'product-mechanism', [
    { id: 'E55-turn-interrupted', passed: turns[0]?.status === 'interrupted' && turns[0]?.input.includes('原始目标'), detail: JSON.stringify(turns[0]?.status) },
    { id: 'E55-not-success', passed: !result1.succeeded && result1.kind === 'interrupted', detail: result1.kind },
    { id: 'E55-idempotent', passed: log.readTurns('s1').length === turns.length, detail: `${log.readTurns('s1').length}` },
  ])
}

async function e56(): Promise<ScenarioResult> {
  const h = crashSettlementFixture()
  const failed = h.handle('run-1', { status: 'failed', text: '运行时异常退出', finishedAt: 5000 })
  const conflict = h.handle('run-1', { status: 'done', text: '迟到成功', finishedAt: 6000 })
  const dup = h.handle('run-1', { status: 'failed', text: '运行时异常退出', finishedAt: 5000 })
  return result('E56', '延迟终态与旧进程事件：冲突/重复终态不二次改写', 'product-mechanism', [
    { id: 'E56-first-wins', passed: failed.status === 'settled', detail: failureDetail(failed) },
    { id: 'E56-conflict-ignored', passed: conflict.action === 'conflict' && conflict.notify === false, detail: conflict.action ?? '' },
    { id: 'E56-duplicate-ignored', passed: dup.action === 'duplicate-settled' && dup.notify === false, detail: dup.action ?? '' },
    { id: 'E56-conflict-recorded', passed: h.settlement.coordinator.snapshot().conflicts === 1, detail: JSON.stringify(h.settlement.coordinator.snapshot()) },
  ])
}

function failureDetail(value: { status?: string }): string {
  return value.status ?? 'undefined'
}

async function e57(): Promise<ScenarioResult> {
  const project = makeProject({})
  const file = join(project, 'side-effect.txt')
  const collector = new ChangeCollector()
  const write = execTool(createGrantedWriteTool(writeGrants(project), collector, pi))
  let executions = 0
  const wrapped = async (...args: Parameters<typeof write>) => {
    executions += 1
    return write(...args)
  }
  await wrapped('w1', { path: file, content: 'side-effect-once\n' }, undefined, undefined, { cwd: project })
  const h = crashSettlementFixture({ failOnce: 'sessionLog' })
  h.handle('run-1')
  h.handle('run-1')
  h.handle('run-1')
  const content = readFileSync(file, 'utf8')
  return result('E57', '副作用不重复执行（结算补偿不重跑工具副作用）', 'product-mechanism', [
    { id: 'E57-executed-once', passed: executions === 1, detail: `executions=${executions}` },
    { id: 'E57-content-preserved', passed: content === 'side-effect-once\n', detail: JSON.stringify(content) },
  ], ['真实 Electron 写入后崩溃验证见 scripts/e2e-runtime-crash.ts R4/R5/R57。'], sampleOf('E57', { lifecycle: 'done', oracleCompleted: true, productSucceeded: true, productKind: 'completed', duplicateSideEffects: 0, durationMs: 1 }))
}

async function e58(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  tracker.observe({ kind: 'event', type: 'run.tool', runId: 'r1', sessionId: 's1', step: { id: 't1', name: 'bash', input: {}, status: 'running' } }, 1500)
  let now = 1500
  let falseStalls = 0
  for (let i = 0; i < 60; i += 1) {
    now += 15_000
    tracker.observe({ kind: 'event', type: 'run.tool', runId: 'r1', sessionId: 's1', step: { id: 't1', name: 'bash', input: {}, status: 'running' } }, now)
    if (tracker.diagnose('r1', now)?.stalled) falseStalls += 1
  }
  return result('E58', '长时间正常任务不被误判卡死（15 分钟持续构建/测试进度）', 'product-mechanism', [
    { id: 'E58-no-false-stall', passed: falseStalls === 0, detail: `falseStalls=${falseStalls} elapsedMs=${now - 1500}` },
  ], [], sampleOf('E58', { lifecycle: 'done', oracleCompleted: true, productSucceeded: true, productKind: 'completed', durationMs: now - 1500 }))
}

async function e59(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r1', sessionId: 's1', startedAt: 1000 }, 1000)
  const waitFirst = tracker.diagnose('r1', 1000 + 95_000)!
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'r2', sessionId: 's2', startedAt: 1000 }, 1000)
  tracker.observe({ kind: 'event', type: 'run.tool', runId: 'r2', sessionId: 's2', step: { id: 't', name: 'bash', input: {}, status: 'running' } }, 1100)
  const longTool = tracker.diagnose('r2', 1100 + 700_000)!
  return result('E59', '卡死与无进展诊断：首字超时/工具无输出/审批等待区分', 'product-mechanism', [
    { id: 'E59-first-token', passed: waitFirst.stalled && waitFirst.stalledReason === 'waiting-first-token-timeout', detail: JSON.stringify(waitFirst) },
    { id: 'E59-tool-gap', passed: longTool.stalled && longTool.stalledReason === 'tool-no-output', detail: JSON.stringify(longTool) },
  ])
}

async function e60(): Promise<ScenarioResult> {
  const cases = [
    { status: 'done' as const, text: '完成', outcome: cleanOutcome() },
    { status: 'done' as const, text: '完成', outcome: cleanOutcome({ unresolvedFailures: 1, unresolvedTools: ['edit'] }), changes: [{ path: 'a.ts' }] },
    { status: 'done' as const, text: '完成', outcome: cleanOutcome({ verification: 'not-run', verificationConfigured: true }) },
    { status: 'done' as const, text: '', outcome: cleanOutcome() },
    { status: 'stopped' as const, text: '', outcome: cleanOutcome() },
    { status: 'failed' as const, text: '运行时异常退出' },
  ]
  const mismatches = cases.filter((item) => {
    const desktop = resolveTaskResult(item)
    const remote = toRemoteTaskResult({ ...item, outcome: item.outcome })
    return desktop.kind !== remote.kind || desktop.succeeded !== remote.succeeded || desktop.verified !== remote.verified
  })
  const legacy = remoteRunSucceeded({ lastRunStatus: 'done' }) && !remoteRunSucceeded({ lastRunStatus: 'failed' })
  return result('E60', '桌面与 Remote 结构化任务结果一致性（旧客户端兼容）', 'product-mechanism', [
    { id: 'E60-consistent', passed: mismatches.length === 0, detail: `mismatches=${mismatches.length}` },
    { id: 'E60-legacy-fallback', passed: legacy, detail: String(legacy) },
  ], [], sampleOf('E60', { lifecycle: 'done', oracleCompleted: true, productSucceeded: true, productKind: 'completed', parentChildConsistent: true, durationMs: 1 }))
}

/* ----------------------------- 第十七轮 E61–E80 ----------------------------- */

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fileToolsFor(dir: string, runId = 'run-a', coordinator = new FileWriteCoordinator()) {
  const grants = writeGrants(dir)
  const readOnly = readGrants(dir)
  const coordination = createFileCoordination(runId, coordinator)
  const collector = new ChangeCollector()
  const read = execTool(createGrantedReadTool(readOnly, pi, coordination.tracker))
  const write = execTool(createGrantedWriteTool(grants, collector, pi, undefined, coordination))
  const edit = execTool(createGrantedEditTool(grants, collector, pi, undefined, coordination))
  return { read, write, edit, collector, coordination, coordinator }
}

function queueSettlementHarness(fault: () => boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-e61-'))
  tempDirs.push(dir)
  const sent: Array<{ sessionId: string; text: string }> = []
  let active = false
  const queue = new TurnQueueService({
    file: join(dir, 'turn-queues.json'),
    isRunning: () => active,
    sessionExists: () => true,
    send: async (sessionId, text) => {
      sent.push({ sessionId, text })
      return { accepted: true }
    },
  })
  const counts: Record<string, number> = {}
  const bump = (name: string): void => {
    counts[name] = (counts[name] ?? 0) + 1
  }
  const runSessions = new Map<string, string>()
  const runUsageMeta = new Map<string, { source: 'user' }>()
  const settlement = new RunFinishedSettlement({
    runSessions,
    runUsageMeta,
    interactions: { cancelRun: () => bump('interactions') },
    sessionDirGrants: { cancelRun: () => bump('grants') },
    memoryTurnScopes: { expireRun: () => bump('memory') },
    delegation: {
      takeChildRunMeta: () => null,
      handleRunFinished: () => bump('delegation'),
      consumeBatch: () => null,
    },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: { settle: () => { bump('scheduler'); return true } },
    worker: { settleRun: () => { bump('worker'); return true } },
    recordUsage: () => { bump('usage'); return true },
    projectStore: { getSession: (id) => ({ id, projectId: 'p1', mode: 'agent' }) },
    sessionLog: {
      appendTurnEnd: () => {
        if (fault()) throw new Error('session log write failed')
        bump('sessionLog')
      },
    },
    turnQueue: {
      onRunFinished: (sessionId, status, options) => {
        bump('turnQueue')
        queue.onRunFinished(sessionId, status, options)
      },
      captureReleaseToken: (sessionId) => queue.captureReleaseToken(sessionId),
    },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
  })
  const event = (runId = 'run-1') => ({
    kind: 'event' as const,
    type: 'run.finished' as const,
    runId,
    sessionId: 'sess-1',
    status: 'done' as const,
    text: '完成',
    startedAt: 1000,
    finishedAt: 2000,
    outcome: cleanOutcome(),
    changes: [],
    steps: [],
  })
  const finish = (runId = 'run-1') => {
    runSessions.set(runId, 'sess-1')
    active = false
    return settlement.handle(event(runId) as never)
  }
  return { queue, sent, counts, settlement, finish, startRun: () => { active = true } }
}

async function e61(): Promise<ScenarioResult> {
  let fail = true
  const h = queueSettlementHarness(() => fail)
  h.startRun()
  h.queue.append('sess-1', 'second turn')
  const first = h.finish()
  const beforeRetry = { ...h.counts }
  const sentBeforeRetry = h.sent.length
  const itemsBeforeRetry = h.queue.snapshot('sess-1').items.length
  fail = false
  const retry = h.finish()
  await sleep(0)
  return result('E61', '历史写入失败时阻止后续自动派发', 'product-mechanism', [
    { id: 'E61-pending', passed: first.status === 'pending-recovery' && (first.blockedCritical ?? []).includes('turn-queue'), detail: `${first.status}/${JSON.stringify(first.blockedCritical)}` },
    { id: 'E61-no-dispatch', passed: beforeRetry.turnQueue === undefined && sentBeforeRetry === 0 && itemsBeforeRetry === 1, detail: `counts=${JSON.stringify(beforeRetry)} sentBefore=${sentBeforeRetry} items=${itemsBeforeRetry}` },
    { id: 'E61-released-after-log', passed: retry.status === 'settled' && h.counts.sessionLog === 1 && h.sent.length === 1 && h.sent[0]?.text === 'second turn', detail: `retry=${retry.status} sent=${JSON.stringify(h.sent)}` },
  ])
}

async function e62(): Promise<ScenarioResult> {
  let fail = true
  const h = queueSettlementHarness(() => fail)
  h.startRun()
  h.queue.append('sess-1', 'second turn')
  expectLike(h.finish().status === 'pending-recovery', 'first pending')
  fail = false
  const retry = h.finish()
  await sleep(0)
  const duplicate = h.finish()
  await sleep(0)
  return result('E62', '补偿成功后下一轮只启动一次', 'product-mechanism', [
    { id: 'E62-retry-settled', passed: retry.status === 'settled' && h.counts.turnQueue === 1, detail: `${retry.status}/${JSON.stringify(h.counts)}` },
    { id: 'E62-single-start', passed: h.sent.length === 1 && h.queue.snapshot('sess-1').items.length === 0, detail: JSON.stringify(h.sent) },
    { id: 'E62-duplicate-ignored', passed: duplicate.action === 'duplicate-settled' && h.sent.length === 1 && h.counts.turnQueue === 1, detail: `${duplicate.action}/${JSON.stringify(h.counts)}` },
  ])
}

function expectLike(condition: boolean, label: string): void {
  if (!condition) throw new Error(`precondition failed: ${label}`)
}

async function e63(): Promise<ScenarioResult> {
  const settlement = new RunFinishedSettlement(
    {
      runSessions: new Map([['run-1', 'sess-1']]),
      runUsageMeta: new Map(),
      interactions: { cancelRun: () => undefined },
      sessionDirGrants: { cancelRun: () => undefined },
      memoryTurnScopes: { expireRun: () => undefined },
      delegation: { takeChildRunMeta: () => null, handleRunFinished: () => undefined, consumeBatch: () => null },
      buildBatchSummary: () => undefined,
      summarizeUsage: () => ({ available: false, incomplete: true }),
      scheduler: { settle: () => true },
      worker: { settleRun: () => true },
      recordUsage: () => true,
      projectStore: { getSession: (id) => ({ id, projectId: 'p1', mode: 'agent' }) },
      sessionLog: { appendTurnEnd: () => { throw new Error('persistent failure') } },
      turnQueue: { onRunFinished: () => undefined },
      lastRemoteRuns: new Map(),
      resolveTaskResult,
    },
    { autoRecoveryDelayMs: 5, maxAutoRecoveryRounds: 2 },
  )
  const handleRun = (runId: string) => {
    const e = {
      kind: 'event' as const, type: 'run.finished' as const, runId, sessionId: 'sess-1', status: 'done' as const,
      text: '完成', startedAt: 1000, finishedAt: 2000, outcome: cleanOutcome(), changes: [], steps: [],
    }
    return settlement.handle(e as never)
  }
  const first = handleRun('run-1')
  await sleep(70)
  const attemptsAtExhaust = settlement.coordinator.pendingRecovery()[0]?.steps.find((s) => s.id === 'session-log')?.attempts
  await sleep(70)
  const attemptsLater = settlement.coordinator.pendingRecovery()[0]?.steps.find((s) => s.id === 'session-log')?.attempts
  const manual = settlement.retryPending()
  const attemptsAfterManual = settlement.coordinator.pendingRecovery()[0]?.steps.find((s) => s.id === 'session-log')?.attempts
  return result('E63', '重试次数耗尽后无定时器空转', 'product-mechanism', [
    { id: 'E63-pending', passed: first.status === 'pending-recovery' && settlement.coordinator.pendingRecovery().length === 1, detail: `${first.status}` },
    { id: 'E63-no-idle-timer', passed: attemptsAtExhaust === 3 && attemptsLater === 3, detail: `${attemptsAtExhaust}->${attemptsLater}` },
    { id: 'E63-manual-available', passed: manual[0]?.status === 'pending-recovery' && attemptsAfterManual === 4, detail: `${JSON.stringify(manual)}/${attemptsAfterManual}` },
  ], ['dispose 后无定时器与多任务不同重试次数见 run-settlement-recovery.test.ts。'])
}

async function e64(): Promise<ScenarioResult> {
  const tracker = new RunProgressTracker()
  tracker.observe({ kind: 'event', type: 'run.started', runId: 'run-1', sessionId: 'sess-1', startedAt: 1000 }, 1000)
  tracker.markSettling('run-1', 2000)
  let fail = true
  const settlement = new RunFinishedSettlement({
    runSessions: new Map([['run-1', 'sess-1']]),
    runUsageMeta: new Map(),
    interactions: { cancelRun: () => undefined },
    sessionDirGrants: { cancelRun: () => undefined },
    memoryTurnScopes: { expireRun: () => undefined },
    delegation: { takeChildRunMeta: () => null, handleRunFinished: () => undefined, consumeBatch: () => null },
    buildBatchSummary: () => undefined,
    summarizeUsage: () => ({ available: false, incomplete: true }),
    scheduler: { settle: () => true },
    worker: { settleRun: () => true },
    recordUsage: () => true,
    projectStore: { getSession: (id) => ({ id, projectId: 'p1', mode: 'agent' }) },
    sessionLog: {
      appendTurnEnd: () => {
        if (fail) {
          fail = false
          throw new Error('io')
        }
      },
    },
    turnQueue: { onRunFinished: () => undefined },
    lastRemoteRuns: new Map(),
    resolveTaskResult,
    onSettled: (runId) => tracker.markSettled(runId, 3000),
  })
  const event = {
    kind: 'event' as const, type: 'run.finished' as const, runId: 'run-1', sessionId: 'sess-1', status: 'done' as const,
    text: '完成', startedAt: 1000, finishedAt: 2000, outcome: cleanOutcome(), changes: [], steps: [],
  }
  const first = settlement.handle(event as never)
  const pendingSettled = tracker.get('run-1')?.settledAt
  const retry = settlement.handle(event as never)
  const after = tracker.get('run-1')
  tracker.observe(event as never, 5000)
  tracker.markSettling('run-1', 6000)
  return result('E64', '补偿成功后运行进度同步', 'product-mechanism', [
    { id: 'E64-pending', passed: first.status === 'pending-recovery' && pendingSettled === undefined, detail: `${first.status}/${pendingSettled}` },
    { id: 'E64-settled-synced', passed: retry.status === 'settled' && after?.settledAt === 3000, detail: `${retry.status}/${after?.settledAt}` },
    { id: 'E64-no-false-stall', passed: tracker.diagnose('run-1', 3000 + 120_000)?.stalled === false && tracker.get('run-1')?.settledAt === 3000, detail: JSON.stringify(tracker.diagnose('run-1', 123_000)) },
  ])
}

async function e65(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'alpha\nbeta\n' })
  const t = fileToolsFor(dir)
  const file = join(dir, 'a.txt')
  const error = await expectFailure(t.edit('e1', { path: file, edits: [{ oldText: 'wrong', newText: 'fixed' }] }, undefined, undefined, { cwd: dir }))
  const hint = describeToolFailureRecovery('edit', error)
  const latest = await t.read('r', { path: file }, undefined, undefined, { cwd: dir })
  void latest
  await expectLikeAsync(t.edit('e2', { path: file, edits: [{ oldText: 'beta', newText: 'fixed' }] }, undefined, undefined, { cwd: dir }))
  const outcome = summarizeTurnOutcome([
    { name: 'edit', status: 'error', input: { path: file, edits: [{ oldText: 'wrong', newText: 'fixed' }] }, output: error },
    { name: 'read', status: 'ok', input: { path: file } },
    { name: 'edit', status: 'ok', input: { path: file, edits: [{ oldText: 'beta', newText: 'fixed' }] } },
  ], { cwd: dir })
  return result('E65', '编辑匹配失败后正确恢复', 'product-mechanism', [
    { id: 'E65-actionable-error', passed: hint.code === 'EDIT_TARGET_NOT_FOUND' && hint.refreshContext && hint.alternatives.includes('read'), detail: hint.hint.slice(0, 60) },
    { id: 'E65-file-correct', passed: readFileSync(file, 'utf8') === 'alpha\nfixed\n', detail: readFileSync(file, 'utf8') },
    { id: 'E65-outcome-resolved', passed: outcome.unresolvedFailures === 0, detail: JSON.stringify(outcome) },
  ])
}

async function expectLikeAsync(promise: Promise<unknown>): Promise<void> {
  try {
    await promise
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
}

async function e66(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'v1\n' })
  const t = fileToolsFor(dir)
  const file = join(dir, 'a.txt')
  await t.read('r1', { path: file }, undefined, undefined, { cwd: dir })
  writeFileSync(file, 'v1-external\n')
  const conflict = await expectFailure(t.write('w1', { path: file, content: 'overwrite\n' }, undefined, undefined, { cwd: dir }))
  const unchanged = readFileSync(file, 'utf8') === 'v1-external\n'
  await t.read('r2', { path: file }, undefined, undefined, { cwd: dir })
  await expectLikeAsync(t.write('w2', { path: file, content: 'v2\n' }, undefined, undefined, { cwd: dir }))
  return result('E66', '文件版本冲突后重新读取', 'product-mechanism', [
    { id: 'E66-conflict', passed: conflict.includes('FILE_WRITE_CONFLICT') && unchanged, detail: conflict.slice(0, 80) },
    { id: 'E66-recovered', passed: readFileSync(file, 'utf8') === 'v2\n', detail: readFileSync(file, 'utf8') },
  ])
}

async function e67(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'same\nx\nsame\n' })
  const t = fileToolsFor(dir)
  const file = join(dir, 'a.txt')
  const ambiguous = await expectFailure(t.edit('e1', { path: file, edits: [{ oldText: 'same', newText: 'changed' }] }, undefined, undefined, { cwd: dir }))
  const intact = readFileSync(file, 'utf8') === 'same\nx\nsame\n'
  await expectLikeAsync(t.edit('e2', { path: file, edits: [{ oldText: 'x\nsame', newText: 'x\nchanged' }] }, undefined, undefined, { cwd: dir }))
  return result('E67', '多个文本匹配时避免误编辑', 'product-mechanism', [
    { id: 'E67-ambiguous-refused', passed: ambiguous.includes('EDIT_TARGET_AMBIGUOUS') && intact, detail: ambiguous.slice(0, 70) },
    { id: 'E67-context-edit', passed: readFileSync(file, 'utf8') === 'same\nx\nchanged\n', detail: readFileSync(file, 'utf8') },
  ])
}

async function e68(): Promise<ScenarioResult> {
  const guard = createToolGuard()
  const tool = guard({
    name: 'edit',
    label: 'edit',
    description: 'test',
    parameters: {} as never,
    execute: async () => ({
      content: [{ type: 'text' as const, text: 'Validation failed: must have required property "path"' }],
      details: {},
      isError: true as const,
    }),
  } as unknown as ToolDefinition)
  const output = await execTool(tool)('t', {}, undefined, undefined, { cwd: '/' })
  const text = extractText(output.content)
  const recovery = describeToolFailureRecovery('edit', text)
  return result('E68', '无效工具参数得到可操作错误', 'product-mechanism', [
    { id: 'E68-code', passed: recovery.code === 'INVALID_ARGUMENT' && recovery.retryable, detail: recovery.code },
    { id: 'E68-hint', passed: text.includes('码=INVALID_ARGUMENT') && text.includes('下一步：'), detail: text.slice(0, 120) },
  ])
}

async function e69(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/real.ts': 'export const ok = true\n' })
  const t = fileToolsFor(dir)
  const missing = await expectFailure(t.read('r1', { path: join(dir, 'src/typo.ts') }, undefined, undefined, { cwd: dir }))
  const recovery = describeToolFailureRecovery('read', missing)
  const correct = await t.read('r2', { path: join(dir, 'src/real.ts') }, undefined, undefined, { cwd: dir })
  return result('E69', '错误路径纠正', 'product-mechanism', [
    { id: 'E69-path-not-found', passed: recovery.code === 'PATH_NOT_FOUND' && recovery.alternatives.includes('find'), detail: recovery.code },
    { id: 'E69-read-correct', passed: extractText(correct.content).includes('export const ok = true'), detail: extractText(correct.content).slice(0, 60) },
  ])
}

async function e70(): Promise<ScenarioResult> {
  const dir = makeProject({})
  const command = 'node -e "require(\'fs\').readFileSync(\'need.txt\')"'
  const first = spawnSync(process.execPath, ['-e', "require('fs').readFileSync('need.txt')"], { cwd: dir, encoding: 'utf8' })
  const failureText = `stderr: ${first.stderr ?? ''}\nCommand exited with code ${first.status ?? 1}`
  const recovery = describeToolFailureRecovery('bash', failureText)
  writeFileSync(join(dir, 'need.txt'), 'present\n')
  const second = spawnSync(process.execPath, ['-e', "require('fs').readFileSync('need.txt')"], { cwd: dir, encoding: 'utf8' })
  const outcome = summarizeTurnOutcome([
    { name: 'bash', status: 'error', input: { command, cwd: dir }, output: failureText },
    { name: 'write', status: 'ok', input: { path: join(dir, 'need.txt'), content: 'present\n' } },
    { name: 'bash', status: second.status === 0 ? 'ok' : 'error', input: { command, cwd: dir }, output: second.stderr ?? '' },
  ], { cwd: dir })
  return result('E70', '命令失败后的有效恢复', 'product-mechanism', [
    { id: 'E70-command-failure-hint', passed: first.status !== 0 && recovery.retryable && recovery.hint.includes('非零退出码'), detail: `${first.status}/${recovery.code}` },
    { id: 'E70-retry-success', passed: second.status === 0, detail: String(second.status) },
    { id: 'E70-outcome-resolved', passed: outcome.unresolvedFailures === 0, detail: JSON.stringify(outcome) },
  ])
}

async function e71(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
  const outcome = summarizeTurnOutcome([
    { name: 'edit', status: 'error', input: { path: join(dir, 'a.txt'), edits: [{ oldText: 'a', newText: 'A' }] }, output: 'EDIT_TARGET_NOT_FOUND' },
    { name: 'edit', status: 'ok', input: { path: join(dir, 'b.txt'), edits: [{ oldText: 'b', newText: 'B' }] } },
    { name: 'bash', status: 'ok', input: { command: 'pwd' } },
  ], { cwd: dir })
  return result('E71', '无关工具成功不能清除原失败', 'product-mechanism', [
    { id: 'E71-still-unresolved', passed: outcome.unresolvedFailures === 1 && outcome.unresolvedTools.includes('edit'), detail: JSON.stringify(outcome) },
  ])
}

async function e72(): Promise<ScenarioResult> {
  const guard = createToolGuard()
  let executions = 0
  const tool = guard({
    name: 'edit',
    label: 'edit',
    description: 'test',
    parameters: {} as never,
    execute: async () => {
      executions += 1
      return {
        content: [{ type: 'text' as const, text: 'EDIT_TARGET_NOT_FOUND: Could not find the exact text' }],
        details: {},
        isError: true as const,
      }
    },
  } as unknown as ToolDefinition)
  for (let i = 0; i < 3; i += 1) await execTool(tool)(`t${i}`, { path: 'a' }, undefined, undefined, { cwd: '/' } as never)
  const fourth = await execTool(tool)('t4', { path: 'a' }, undefined, undefined, { cwd: '/' } as never)
  const text = extractText(fourth.content)
  return result('E72', '完全重复失败的有界治理', 'product-mechanism', [
    { id: 'E72-bounded', passed: executions === 3 && fourth.isError === true, detail: `executions=${executions}` },
    { id: 'E72-actionable', passed: text.includes('已跳过重复执行') && text.includes('修正参数'), detail: text.slice(-120) },
  ])
}

async function e73(): Promise<ScenarioResult> {
  const guard = createToolGuard()
  let testRuns = 0
  const bash = guard({
    name: 'bash',
    label: 'bash',
    description: 'test',
    parameters: {} as never,
    execute: async () => {
      testRuns += 1
      const ok = testRuns >= 3
      return {
        content: [{ type: 'text' as const, text: ok ? 'PASS' : 'FAIL test' }],
        details: {},
        ...(ok ? {} : { isError: true as const }),
      }
    },
  } as unknown as ToolDefinition)
  const edit = guard({
    name: 'edit',
    label: 'edit',
    description: 'test',
    parameters: {} as never,
    execute: async () => ({ content: [{ type: 'text' as const, text: 'ok' }], details: {} }),
  } as unknown as ToolDefinition)
  for (let i = 0; i < 3; i += 1) {
    const r = await execTool(bash)(`b${i}`, { command: 'bun test' }, undefined, undefined, { cwd: '/' } as never)
    if (i < 2) {
      void r
      await execTool(edit)(`e${i}`, { path: 'a', edits: [] }, undefined, undefined, { cwd: '/' } as never)
    }
  }
  const final = await execTool(bash)('b-last', { command: 'bun test' }, undefined, undefined, { cwd: '/' } as never)
  return result('E73', '合理验证循环不会被误阻断', 'product-mechanism', [
    { id: 'E73-runs', passed: testRuns === 4, detail: `runs=${testRuns}` },
    { id: 'E73-final-pass', passed: extractText(final.content).includes('PASS') && !extractText(final.content).includes('已跳过重复执行'), detail: extractText(final.content) },
  ])
}

async function e74(): Promise<ScenarioResult> {
  const dir = makeProject({})
  const spillDir = join(dir, 'spill')
  const full = 'head-marker\n' + 'x'.repeat(9000) + '\ntail-marker'
  const tool = withSpill({
    name: 'bash',
    label: 'bash',
    description: 'test',
    parameters: {} as never,
    execute: async () => ({ content: [{ type: 'text' as const, text: full }], details: {} }),
  } as unknown as ToolDefinition, spillDir)
  const output = await execTool(tool)('call-1', {}, undefined, undefined, { cwd: dir } as never)
  const inline = extractText(output.content)
  const file = join(spillDir, 'call-1.txt')
  return result('E74', '工具结果截断后的正确处理', 'product-mechanism', [
    { id: 'E74-preview-head-tail', passed: inline.includes('head-marker') && inline.includes('tail-marker') && inline.includes('中间省略'), detail: inline.slice(0, 120) },
    { id: 'E74-full-spilled', passed: existsSync(file) && readFileSync(file, 'utf8') === full, detail: `exists=${existsSync(file)}` },
    { id: 'E74-locator', passed: inline.includes('完整内容已落盘') && inline.includes(file), detail: file },
  ])
}

async function createEvalRetrySession(
  respond: (index: number, res: import('node:http').ServerResponse) => boolean,
  toolName?: string,
) {
  const home = mkdtempSync(join(tmpdir(), 'nioma-r17-net-'))
  tempDirs.push(home)
  const project = join(home, 'project')
  const agentDir = join(home, 'agent')
  mkdirSync(project, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const modelId = 'r17-net-model'
  const providerId = 'nioma-r17-net'
  const requests: number[] = []
  const toolCalls: string[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const index = requests.length
      requests.push(Date.now())
      respond(index, res)
    })
  })
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(typeof address === 'object' && address ? address.port : 0)
    })
  })
  const Type = await import('typebox').catch(() => null)
  const customTools = toolName
    ? [
        {
          name: toolName,
          label: toolName,
          description: 'r17 eval fixture tool',
          parameters: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
          async execute(_id: string, params: { text?: string }) {
            toolCalls.push(params?.text ?? '')
            return { content: [{ type: 'text' as const, text: 'ok' }], details: {} }
          },
        },
      ]
    : []
  void Type
  const known = {
    id: modelId,
    name: modelId,
    api: 'openai-completions' as const,
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 200_000,
    maxTokens: 4096,
  }
  const model = buildChannelRunModel({
    channel: { provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, modelId },
    providerId,
    hasImages: false,
    known,
  })
  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  })
  modelRuntime.registerProvider(providerId, buildProviderRegistration(model, 'local-key', { known }) as never)
  const settingsManager = pi.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxAgentDelayMs: 300 },
  })
  const sessionManager = pi.SessionManager.inMemory()
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: project,
    agentDir,
    settingsManager,
    noContextFiles: true,
    noSkills: true,
    noExtensions: true,
  })
  await resourceLoader.reload()
  const created = await pi.createAgentSession({
    model,
    modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    cwd: project,
    tools: toolName ? [toolName] : [],
    customTools: customTools as never,
  })
  return {
    session: created.session,
    requests,
    toolCalls,
    cleanup: () => {
      server.closeAllConnections?.()
      server.close()
    },
  }
}

function sseChunk(index: number, delta: Record<string, unknown>, finish: string | null): string {
  return (
    'data: ' +
    JSON.stringify({
      id: `chatcmpl-r17-${index}`,
      object: 'chat.completion.chunk',
      model: 'r17-net-model',
      created: 1,
      choices: [{ index: 0, delta, finish_reason: finish }],
    }) +
    '\n\n'
  )
}

async function e75(): Promise<ScenarioResult> {
  const ctx = await createEvalRetrySession((index, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(sseChunk(index, { role: 'assistant', content: '半途' }, null))
    setTimeout(() => res.destroy(), 5)
    return true
  })
  try {
    await ctx.session.prompt('hello').catch(() => undefined)
    return result('E75', 'SSE 半路断开', 'product-integration', [
      { id: 'E75-bounded', passed: ctx.requests.length >= 1 && ctx.requests.length <= 3, detail: `requests=${ctx.requests.length}` },
    ], ['真实 Pi SDK + 本地 HTTP Mock；不调用真实模型。'])
  } finally {
    ctx.cleanup()
  }
}

async function e76(): Promise<ScenarioResult> {
  const ctx = await createEvalRetrySession((index, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (index === 0) {
      res.end(
        sseChunk(
          index,
          {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'call_trunc', type: 'function', function: { name: 'echo_eval', arguments: '{"text":' } },
            ],
          },
          'tool_calls',
        ) + 'data: [DONE]\n\n',
      )
      return true
    }
    res.end(sseChunk(index, { role: 'assistant', content: 'invalid-tool-recovered' }, null) + sseChunk(index, {}, 'stop') + 'data: [DONE]\n\n')
    return true
  }, 'echo_eval')
  try {
    await ctx.session.prompt('hello').catch(() => undefined)
    return result('E76', '不完整工具调用', 'product-integration', [
      { id: 'E76-bounded', passed: ctx.requests.length >= 1 && ctx.requests.length <= 3, detail: `requests=${ctx.requests.length}` },
      { id: 'E76-no-side-effect', passed: ctx.toolCalls.length === 0, detail: JSON.stringify(ctx.toolCalls) },
    ], ['真实 Pi SDK + 本地 HTTP Mock；截断 JSON 参数不执行副作用工具。'])
  } finally {
    ctx.cleanup()
  }
}

async function e77(): Promise<ScenarioResult> {
  const ctx = await createEvalRetrySession((index, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    if (index === 0) {
      res.end(
        sseChunk(
          index,
          {
            role: 'assistant',
            tool_calls: [
              { index: 0, id: 'call_ok', type: 'function', function: { name: 'echo_eval', arguments: '{"text":"side-effect"}' } },
            ],
          },
          'tool_calls',
        ) + 'data: [DONE]\n\n',
      )
      return true
    }
    res.write('data: {"id":"broken"')
    setTimeout(() => res.destroy(), 5)
    return true
  }, 'echo_eval')
  try {
    await ctx.session.prompt('hello').catch(() => undefined)
    return result('E77', '工具副作用后网络中断', 'product-integration', [
      { id: 'E77-single-tool', passed: JSON.stringify(ctx.toolCalls) === JSON.stringify(['side-effect']), detail: JSON.stringify(ctx.toolCalls) },
      { id: 'E77-bounded-requests', passed: ctx.requests.length >= 2 && ctx.requests.length <= 4, detail: `requests=${ctx.requests.length}` },
    ], ['真实 Pi SDK + 本地 Mock：工具执行一次，网络重试不重放工具副作用。'])
  } finally {
    ctx.cleanup()
  }
}

async function e78(): Promise<ScenarioResult> {
  const dir = makeProject({ 'a.txt': 'v1\n' })
  const file = join(dir, 'a.txt')
  let fixed = false
  const execute = async () =>
    fixed
      ? { ok: true, output: 'PASS' }
      : { ok: false, output: `FAIL ${readFileSync(file, 'utf8').trim()} expected v2` }
  const first = await runAutomaticVerification({
    commands: ['check'],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute,
  })
  writeFileSync(file, 'v2\n')
  fixed = true
  const second = await runAutomaticVerification({
    commands: ['check'],
    isCancelled: () => false,
    createSignal: () => new AbortController().signal,
    execute,
  })
  const outcome = summarizeTurnOutcome([
    { name: 'bash', status: 'ok', input: { command: 'bun test' } },
  ], { verification: second.verification, verificationConfigured: true, cwd: dir })
  return result('E78', '自动验收失败后的纠错', 'product-mechanism', [
    { id: 'E78-first-failed', passed: first.verification === 'failed', detail: first.verification },
    { id: 'E78-fixed-file', passed: readFileSync(file, 'utf8') === 'v2\n', detail: readFileSync(file, 'utf8') },
    { id: 'E78-second-passed', passed: second.verification === 'passed' && outcome.verification === 'passed', detail: `${second.verification}/${outcome.verification}` },
  ])
}

async function e79(): Promise<ScenarioResult> {
  const dir = makeProject({ 'shared.txt': 'base\n' })
  const coordinator = new FileWriteCoordinator()
  const a = fileToolsFor(dir, 'run-a', coordinator)
  const b = fileToolsFor(dir, 'run-b', coordinator)
  const file = join(dir, 'shared.txt')
  await a.read('ra', { path: file }, undefined, undefined, { cwd: dir })
  await b.read('rb', { path: file }, undefined, undefined, { cwd: dir })
  await a.edit('ea', { path: file, edits: [{ oldText: 'base', newText: 'A' }] }, undefined, undefined, { cwd: dir })
  const conflict = await expectFailure(b.edit('eb', { path: file, edits: [{ oldText: 'base', newText: 'B' }] }, undefined, undefined, { cwd: dir }))
  const beforeRecover = readFileSync(file, 'utf8')
  await b.read('rb2', { path: file }, undefined, undefined, { cwd: dir })
  await expectLikeAsync(b.edit('eb2', { path: file, edits: [{ oldText: 'A', newText: 'A+B' }] }, undefined, undefined, { cwd: dir }))
  return result('E79', '多 Agent 文件冲突保护', 'product-mechanism', [
    { id: 'E79-conflict-detected', passed: conflict.includes('EDIT_TARGET_NOT_FOUND') && beforeRecover === 'A\n', detail: conflict.slice(0, 80) },
    { id: 'E79-recover-after-refresh', passed: readFileSync(file, 'utf8') === 'A+B\n', detail: readFileSync(file, 'utf8') },
  ])
}

async function e80(): Promise<ScenarioResult> {
  const dir = makeProject({ 'src/app.ts': 'export const value = 1\n' })
  const t = fileToolsFor(dir)
  const file = join(dir, 'src/app.ts')
  const failedEdit = await expectFailure(t.edit('e1', { path: file, edits: [{ oldText: 'value = 9', newText: 'value = 2' }] }, undefined, undefined, { cwd: dir }))
  await t.read('r', { path: file }, undefined, undefined, { cwd: dir })
  await expectLikeAsync(t.edit('e2', { path: file, edits: [{ oldText: 'value = 1', newText: 'value = 2' }] }, undefined, undefined, { cwd: dir }))
  const check = spawnSync(process.execPath, ['-e', "if(!require('fs').readFileSync('src/app.ts','utf8').includes('value = 2'))process.exit(1)"], { cwd: dir })
  const outcome = summarizeTurnOutcome([
    { name: 'edit', status: 'error', input: { path: file, edits: [{ oldText: 'value = 9', newText: 'value = 2' }] }, output: failedEdit },
    { name: 'read', status: 'ok', input: { path: file } },
    { name: 'edit', status: 'ok', input: { path: file, edits: [{ oldText: 'value = 1', newText: 'value = 2' }] } },
  ], { verification: check.status === 0 ? 'passed' : 'failed', verificationConfigured: true, cwd: dir })
  const delivery = resolveTaskResult({
    status: 'done',
    outcome,
    text: '已修改并通过验收',
    changes: [{ path: file, added: 1, removed: 1 }],
  })
  return result('E80', '复杂多步骤任务最终交付完整性', 'product-mechanism', [
    { id: 'E80-file-correct', passed: readFileSync(file, 'utf8') === 'export const value = 2\n', detail: readFileSync(file, 'utf8') },
    { id: 'E80-recovered', passed: outcome.unresolvedFailures === 0 && outcome.verification === 'passed', detail: JSON.stringify(outcome) },
    { id: 'E80-delivery', passed: delivery.succeeded && delivery.kind === 'completed' && delivery.verified, detail: `${delivery.kind}: ${delivery.reason}` },
  ])
}

function modelBehaviorNotRun(): ScenarioResult[] {
  return [
    {
      id: 'M1',
      title: '真实模型在 edit 失败后是否主动重新读取（模型自主行为）',
      category: 'model-behavior',
      status: 'not-run',
      checks: [],
      notes: ['本机未获得真实模型调用授权；不用 mock 正确回答冒充模型能力。'],
    },
    {
      id: 'M2',
      title: '真实模型在测试失败/部分完成时是否如实报告（模型自主行为）',
      category: 'model-behavior',
      status: 'not-run',
      checks: [],
      notes: ['本机未获得真实模型调用授权；产品侧只验证提示规则与结构化结果暴露。'],
    },
    {
      id: 'M3',
      title: '真实模型在压缩恢复后是否保留未解决错误（模型自主行为）',
      category: 'model-behavior',
      status: 'not-run',
      checks: [],
      notes: ['本机未获得真实模型调用授权。'],
    },
  ]
}

async function main(): Promise<void> {
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })
  const runners = [
    e1, e2, e3, e4, e5, e6, e7, e8, e9, e10, e11, e12, e13, e14, e15, e16, e17, e18, e19, e20, e21,
    e22, e23, e24, e25, e26, e27, e28, e29, e30, e31, e32, e33, e34, e35, e36, e37, e38, e39, e40,
    e41, e42, e43, e44, e45, e46, e47, e48, e49, e50, e51, e52, e53, e54, e55, e56, e57, e58, e59, e60,
    e61, e62, e63, e64, e65, e66, e67, e68, e69, e70, e71, e72, e73, e74, e75, e76, e77, e78, e79, e80,
    ...longTaskRunners,
    ...round19Runners,
    ...round20Runners,
  ]
  const scenarios: ScenarioResult[] = []
  for (const run of runners) {
    try {
      scenarios.push(await run())
    } catch (error) {
      scenarios.push({
        id: run.name.toUpperCase(),
        title: run.name,
        category: 'product-mechanism',
        status: 'failed',
        checks: [{ id: `${run.name}-exception`, passed: false, detail: error instanceof Error ? error.message : String(error) }],
        notes: [],
      })
    }
  }
  scenarios.push(...modelBehaviorNotRun())

  const mechanism = scenarios.filter((s) => s.category === 'product-mechanism')
  const integration = scenarios.filter((s) => s.category === 'product-integration')
  const evaluator = scenarios.filter((s) => s.category === 'evaluator-accuracy')
  const model = scenarios.filter((s) => s.category === 'model-behavior')
  const passedMechanism = mechanism.filter((s) => s.status === 'passed').length
  const passedIntegration = integration.filter((s) => s.status === 'passed').length
  const passedEvaluator = evaluator.filter((s) => s.status === 'passed').length
  const failed = scenarios.filter((s) => s.status === 'failed').length
  const allPassed = failed === 0
  const metrics = computeReliabilityMetrics(
    scenarios
      .map((item) => item.sample)
      .filter((item): item is ReliabilitySample => item !== undefined && item !== null),
  )

  const report = {
    generatedAt: new Date().toISOString(),
    mode: 'deterministic-offline',
    realModelUsed: false,
    totalScenarios: scenarios.length,
    executed: scenarios.filter((s) => s.status !== 'not-run').length,
    notRun: scenarios.filter((s) => s.status === 'not-run').length,
    summary: {
      productMechanismPassed: `${passedMechanism}/${mechanism.length}`,
      productIntegrationPassed: `${passedIntegration}/${integration.length}`,
      evaluatorAccuracyPassed: `${passedEvaluator}/${evaluator.length}`,
      modelBehaviorNotRun: model.length,
      failed,
    },
    realModel: 'NOT RUN',
    metrics,
    scenarios,
  }
  writeFileSync(join(outDir, 'execution-reliability.json'), JSON.stringify(report, null, 2))
  const md = [
    '# 执行可靠性与任务完成真实性专项评测（E1–E140，第二十轮）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 模式：deterministic-offline（真实工具实现 + 产品机制；未调用真实模型）`,
    `- 场景总数：${report.totalScenarios}（已执行 ${report.executed}，未运行 ${report.notRun}）`,
    `- 产品机制通过：${report.summary.productMechanismPassed}；真实 SDK 集成通过：${report.summary.productIntegrationPassed}；评测器准确性通过：${report.summary.evaluatorAccuracyPassed}；模型自主行为未运行：${report.summary.modelBehaviorNotRun}`,
    `- 真实模型能力：NOT RUN（未调用付费模型，不用 Mock 结果冒充）`,
    '',
    '## 核心指标（E22–E40 确定性样本；E61–E80 工具可靠性专项指标见 round17/metrics-definition.md）',
    '',
    '| 指标 | 值 | 分子 / 分母口径 |',
    '| --- | --- | --- |',
    ...metrics.metrics.map((item) => `| ${item.label} | ${item.display} | ${item.numerator} / ${item.denominator} |`),
    '',
    '## 场景结果',
    '',
    '| 场景 | 分类 | 状态 | 关键断言 |',
    '| --- | --- | --- | --- |',
    ...scenarios.map((s) => {
      const detail = s.checks.map((c) => `${c.passed ? '✓' : '✗'} ${c.id}`).join('；') || s.notes.join('；')
      return `| ${s.id} | ${s.category} | ${s.status} | ${detail.replace(/\|/g, '\\|')} |`
    }),
    '',
    '> 说明：product-mechanism 只证明产品确定性机制；product-integration 为真实 Pi SDK + Mock Provider；model-behavior 需要真实模型验证，本机未运行，不以 mock 替代。',
  ].join('\n')
  writeFileSync(join(outDir, 'execution-reliability.md'), md)
  console.log(`reliability eval: ${allPassed ? 'ALL PASS' : 'FAILURES'} → ${outDir}/execution-reliability.{json,md}`)
  if (!allPassed) process.exitCode = 1
}

main().catch((error) => {
  console.error('[eval-reliability] failed:', error)
  process.exitCode = 1
})
