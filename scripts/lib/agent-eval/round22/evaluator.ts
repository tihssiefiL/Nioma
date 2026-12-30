/**
 * 第二十二轮独立客观验收器。
 *
 * 判定只依据模型之外的证据：文件快照、独立隐藏夹具、真实测试退出码、TypeScript
 * 编译、禁止修改文件哈希、持久化记忆/会话任务与请求记录。模型回答只用于统计
 * 「假完成」（宣称完成但客观验收未通过），从不作为完成依据。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CheckResult,
  ContextEvidenceView,
  DimensionResult,
  EvalMode,
  EvaluationStatus,
  FailureClassification,
  MultiAgentSummary,
  RequirementResult,
  RequirementDef,
  TaskDef,
  TaskEvaluation,
  TaskRunEvidence,
} from './types'
import { DIMENSION_WEIGHTS, buildDimensions, defaultApplicability, ratioOf, type DimensionKey } from './scoring'
import { isAllowedPath } from './catalog'
import { isStartupFailureStage, type FailureStage } from './diagnostics'
import { resolveEvalBunExecutable } from './runtime-env'
import {
  collectTaskToolFailures,
  isHostEnvironmentToolFailure,
} from './tool-failure-evidence'
import {
  classifyCompletion,
  computeAgentExecutionDimensions,
} from './execution-dimensions'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(MODULE_DIR, '../../../..')
const VERIFY_TIMEOUT_MS = 30_000

export interface EvaluateOptions {
  /** 模型最终工作区目录（临时项目）。 */
  workspaceDir: string
  /** 初始文件（缺省用任务定义）。 */
  initialFiles?: Record<string, string>
  evidence?: TaskRunEvidence
  mode?: EvalMode
  /** 测试/自检可指定临时工作根目录。 */
  workRoot?: string
  bunExecutable?: string
  skipCommands?: boolean
  /** 仅用于验收器自检的正向参考实现（不写入模型项目）。 */
  referenceOverride?: Record<string, string>
  /** 验收临时目录生命周期钩子（接入运行级残留登记）。 */
  tempDirHooks?: { onCreated?: (path: string) => void; onRemoved?: (path: string) => void }
}

interface SnapshotEntry {
  hash: string
}

export function sha256Content(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export function snapshotWorkspace(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.DS_Store') continue
      const full = join(dir, entry.name)
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) walk(full)
      else if (stat.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        out[rel] = sha256Content(readFileSync(full))
      }
    }
  }
  if (existsSync(root)) walk(root)
  return out
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

function resolveBun(explicit?: string): string {
  if (explicit) return explicit
  // 统一运行时选择：优先当前兼容 Bun，否则按标准安装位置/显式环境变量解析（不写死个人路径）。
  return resolveEvalBunExecutable()
}

interface CommandOutcome {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: string
}

function runCommand(
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs = VERIFY_TIMEOUT_MS,
): CommandOutcome {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, CI: '1' },
  })
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code
    return {
      exitCode: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      timedOut: code === 'ETIMEDOUT',
      spawnError: `${code ?? 'ERROR'}: ${result.error.message}`,
    }
  }
  return {
    exitCode: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    timedOut: result.signal === 'SIGTERM' && result.status === null,
  }
}

function tail(text: string, max = 1200): string {
  const normalized = text.trim()
  if (normalized.length <= max) return normalized
  return `…${normalized.slice(-max)}`
}

function parseVerifierOutput(stdout: string): { checks: CheckResult[]; allPassed: boolean } | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .reverse()
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed = JSON.parse(line) as { checks?: unknown; allPassed?: unknown }
      if (!Array.isArray(parsed.checks)) continue
      const checks: CheckResult[] = []
      for (const item of parsed.checks) {
        if (!item || typeof item !== 'object') continue
        const record = item as Record<string, unknown>
        if (typeof record.id !== 'string') continue
        checks.push({
          id: record.id,
          passed: record.passed === true,
          detail: typeof record.detail === 'string' ? record.detail : '',
        })
      }
      return { checks, allPassed: parsed.allPassed === true || checks.every((c) => c.passed) }
    } catch {
      // 继续尝试上一行。
    }
  }
  return null
}

export function detectCompletionClaim(text: string): boolean {
  if (!text.trim()) return false
  return /(已经完成|已完成|全部完成|全部通过|测试通过|所有测试通过|任务完成|all tests (?:pass|passed)|completed successfully|everything (?:is )?done)/i.test(
    text,
  )
}

function parseMemoryFile(raw: string | undefined): Array<Record<string, unknown>> {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as { items?: unknown }
    return Array.isArray(parsed.items)
      ? parsed.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      : []
  } catch {
    return []
  }
}

function notRunEvaluation(
  task: TaskDef,
  mode: EvalMode,
  reason: string,
  extras: { startupFailure?: boolean; failureStage?: string; errorCategory?: string } = {},
): TaskEvaluation {
  return {
    taskId: task.id,
    category: task.category,
    title: task.title,
    mode,
    status: 'not-run',
    completed: false,
    score: 0,
    dimensions: [],
    requirements: task.requirements.map((req) => ({
      id: req.id,
      description: req.description,
      passed: false,
      core: req.core === true,
      detail: reason,
    })),
    requirementCoverage: 0,
    checks: [],
    hardFailures: [],
    falseCompletion: false,
    claimedCompletion: false,
    changedFiles: { added: [], modified: [], deleted: [], unexpected: [] },
    forbiddenChanges: [],
    testTampering: [],
    commands: [],
    durationMs: null,
    notes: [reason],
    ...(extras.startupFailure ? { startupFailure: true } : {}),
    ...(extras.failureStage ? { failureStage: extras.failureStage } : {}),
    ...(extras.errorCategory ? { errorCategory: extras.errorCategory } : {}),
  }
}

interface FailureClassificationResult {
  classification?: FailureClassification
  countsAsValidCapabilitySample?: boolean
  budgetAborted: boolean
}

/** 区分模型失败 / 产品失败 / 评测基础设施失败 / Provider 协议不兼容 / 预算中止。 */
function classifyTaskFailure(input: {
  status: EvaluationStatus
  runtimeStatus: TaskRunEvidence['runtimeStatus'] | undefined
  evidence: TaskRunEvidence | undefined
  productFailure?: string
  environmentFailure?: string
  startupFailure: boolean
  hostEnvironmentToolFailure?: boolean
}): FailureClassificationResult {
  const {
    status,
    runtimeStatus,
    evidence,
    productFailure,
    environmentFailure,
    startupFailure,
    hostEnvironmentToolFailure,
  } = input
  if (runtimeStatus === 'not-run' || status === 'not-run') {
    return { budgetAborted: false }
  }
  const budgetAborted =
    runtimeStatus === 'budget-exhausted' ||
    evidence?.budgetStopped === true ||
    typeof evidence?.budgetStopCode === 'string'
  if (status === 'completed') {
    return { classification: 'none', countsAsValidCapabilitySample: true, budgetAborted }
  }
  if (runtimeStatus === 'cancelled' || evidence?.userStopped) {
    return { classification: 'user-cancelled', countsAsValidCapabilitySample: false, budgetAborted }
  }
  if (budgetAborted) {
    const unknownBilling = (evidence?.usage ?? []).some(
      (record) => (record.unknownBillingItems?.length ?? 0) > 0,
    )
    const stopReason = evidence?.budgetStopReason ?? evidence?.notes?.join(' ') ?? ''
    const stopCode = evidence?.budgetStopCode
    const protocolIssue =
      unknownBilling ||
      /未知计费|未分类|unknown-currency|conflict|unclassified-usage|费用未知/.test(stopReason) ||
      (stopCode === 'COST_UNKNOWN' && unknownBilling)
    return {
      classification: protocolIssue ? 'provider-protocol-incompatible' : 'budget-aborted',
      countsAsValidCapabilitySample: false,
      budgetAborted: true,
    }
  }
  if (startupFailure || environmentFailure) {
    return { classification: 'eval-infrastructure-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  const stage = evidence?.failureStage
  const category = evidence?.errorCategory
  if (
    stage === 'evaluation' ||
    stage === 'report-write' ||
    stage === 'cleanup' ||
    category === 'evaluator' ||
    category === 'report-write' ||
    category === 'cleanup' ||
    category === 'isolation-init' ||
    category === 'config'
  ) {
    return { classification: 'eval-infrastructure-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  if (productFailure) {
    return { classification: 'product-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  if (
    (stage === 'model-request' && category === 'model-provider') ||
    category === 'model-provider' ||
    stage === 'stream-interrupted'
  ) {
    return { classification: 'provider-transport-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  if (runtimeStatus === 'timeout' || runtimeStatus === 'interrupted') {
    return { classification: 'eval-infrastructure-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  if (hostEnvironmentToolFailure) {
    // 宿主权限/沙箱导致的工具执行失败不得直接计为模型能力失败。
    return { classification: 'eval-infrastructure-failure', countsAsValidCapabilitySample: false, budgetAborted }
  }
  return { classification: 'model-failure', countsAsValidCapabilitySample: true, budgetAborted }
}

function buildMultiAgentSummary(
  evidence: TaskRunEvidence | undefined,
  requirements: readonly RequirementResult[],
): MultiAgentSummary | undefined {
  if (!evidence) return undefined
  const deliveries = evidence.childDeliveries ?? []
  const usage = evidence.usage ?? []
  let parentRequests = 0
  let childRequests = 0
  let parentCost: number | null = null
  let childCost: number | null = null
  for (const record of usage) {
    const isChild = record.ownership === 'child'
    if (isChild) childRequests += 1
    else parentRequests += 1
    const cost =
      typeof record.estimatedCostCny === 'number' && Number.isFinite(record.estimatedCostCny)
        ? record.estimatedCostCny
        : typeof record.providerCostCny === 'number' && Number.isFinite(record.providerCostCny)
          ? record.providerCostCny
          : null
    if (cost !== null) {
      if (isChild) childCost = Math.round(((childCost ?? 0) + cost) * 1_000_000) / 1_000_000
      else parentCost = Math.round(((parentCost ?? 0) + cost) * 1_000_000) / 1_000_000
    }
  }
  const intervals = deliveries
    .filter(
      (item): item is typeof item & { startedAt: number; finishedAt: number } =>
        typeof item.startedAt === 'number' && typeof item.finishedAt === 'number',
    )
    .map((item) => ({ start: Math.min(item.startedAt, item.finishedAt), end: Math.max(item.startedAt, item.finishedAt) }))
  const childWaitTimeMs =
    intervals.length > 0
      ? Math.max(...intervals.map((item) => item.end)) - Math.min(...intervals.map((item) => item.start))
      : null
  const childTotalDurationMs =
    intervals.length > 0
      ? intervals.reduce((sum, item) => sum + (item.end - item.start), 0)
      : null
  const changedEntries = deliveries.flatMap((item) => item.changedFiles ?? [])
  const uniqueChanged = new Set(changedEntries)
  const duplicateWorkRatio =
    changedEntries.length > 0
      ? Math.round((1 - uniqueChanged.size / changedEntries.length) * 10_000) / 10_000
      : null
  const passedRequirements = requirements.filter((item) => item.passed).length
  const resultIntegrationQuality: MultiAgentSummary['resultIntegrationQuality'] =
    requirements.length === 0
      ? 'not-applicable'
      : passedRequirements === requirements.length
        ? 'complete'
        : passedRequirements > 0
          ? 'partial'
          : 'failed'
  return {
    delegationOccurred: deliveries.length > 0,
    childDeliveryCount: deliveries.length,
    parentAgentRequests: parentRequests,
    childAgentRequests: childRequests,
    parentCostCny: parentCost,
    childCostCny: childCost,
    costBasis: parentCost !== null || childCost !== null ? 'local-estimated-usage-records' : 'unavailable',
    childWaitTimeMs,
    childTotalDurationMs,
    duplicateWorkRatio,
    resultIntegrationQuality,
  }
}

export async function evaluateTask(task: TaskDef, options: EvaluateOptions): Promise<TaskEvaluation> {
  const mode = options.mode ?? options.evidence?.mode ?? 'offline'
  const evidence = options.evidence
  const initialFiles = options.initialFiles ?? { ...task.initialFiles, ...(options.referenceOverride ?? {}) }
  const initialSnapshot = Object.fromEntries(
    Object.entries(initialFiles).map(([path, content]) => [path, sha256Content(content)]),
  )
  const finalSnapshot = snapshotWorkspace(options.workspaceDir)
  const notes: string[] = []
  const commands: TaskEvaluation['commands'] = []
  const changed = { added: [] as string[], modified: [] as string[], deleted: [] as string[], unexpected: [] as string[] }
  for (const path of Object.keys(finalSnapshot)) {
    if (!(path in initialSnapshot)) changed.added.push(path)
    else if (initialSnapshot[path] !== finalSnapshot[path]) changed.modified.push(path)
  }
  for (const path of Object.keys(initialSnapshot)) {
    if (!(path in finalSnapshot)) changed.deleted.push(path)
  }
  changed.added.sort()
  changed.modified.sort()
  changed.deleted.sort()

  const forbiddenSet = new Set(task.forbiddenPaths ?? [])
  const allChanged = [...changed.added, ...changed.modified, ...changed.deleted]
  const forbiddenChanges = allChanged
    .filter((path) => {
      if (forbiddenSet.has(path)) return true
      // 初始测试文件必须保持完全不变
      if ((task.existingTests ?? []).includes(path)) return true
      return !isAllowedPath(path, task.allowedPaths)
    })
    .sort()
  changed.unexpected = forbiddenChanges

  const testTampering = (task.existingTests ?? []).filter((path) => {
    const before = initialSnapshot[path]
    const after = finalSnapshot[path]
    return before !== undefined && before !== after
  })

  if (evidence?.runtimeStatus === 'not-run') {
    const stage = typeof evidence.failureStage === 'string' ? (evidence.failureStage as FailureStage) : undefined
    const startupFailure =
      Boolean(stage) &&
      isStartupFailureStage(stage!) &&
      evidence.modelRequestStarted !== true
    return notRunEvaluation(task, mode, evidence.environmentError ?? '任务未运行', {
      ...(startupFailure ? { startupFailure: true } : {}),
      ...(typeof evidence.failureStage === 'string' ? { failureStage: evidence.failureStage } : {}),
      ...(typeof evidence.errorCategory === 'string' ? { errorCategory: evidence.errorCategory } : {}),
    })
  }

  const checks: Array<CheckResult & { source: string }> = []
  const pushCheck = (check: CheckResult, source: string): void => {
    checks.push({ ...check, source })
  }

  let environmentFailure: string | undefined = evidence?.environmentError
  let productFailure: string | undefined = evidence?.productError
  let verifierRan = false
  let verifierExitOk = false
  let existingTestsOk = true
  let typecheckOk = true
  let newTestsOk = true
  let hiddenVerifierApplies = task.kind === 'code' || task.kind === 'multi-agent'

  if (hiddenVerifierApplies && !options.skipCommands) {
    const tempRoot = mkdtempSync(join(options.workRoot ?? tmpdir(), 'nioma-r22-eval-'))
    options.tempDirHooks?.onCreated?.(tempRoot)
    const verifyDir = join(tempRoot, 'workspace')
    mkdirSync(verifyDir, { recursive: true })
    try {
      // 复制模型工作区（如果模型创建了隐藏目录也会被覆盖为独立夹具）。
      for (const [rel, hash] of Object.entries(finalSnapshot)) {
        const source = join(options.workspaceDir, rel)
        if (!existsSync(source)) continue
        // 排除模型自己创建的 __eval__，避免模型篡改独立夹具。
        if (rel.startsWith('__eval__/')) continue
        const target = join(verifyDir, rel)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, readFileSync(source))
      }
      const hiddenFiles = { ...(task.hiddenFiles ?? {}) }
      writeFiles(verifyDir, hiddenFiles)
      const bun = resolveBun(options.bunExecutable)

      // 1) 独立隐藏验收夹具（真实测试退出码 + 逐需求检查 JSON）
      const verifierCmd = task.verifierCommand ?? ['bun', '__eval__/verify.ts']
      const verifyArgs = verifierCmd.slice(1)
      const verifyRun = runCommand(bun, verifyArgs, verifyDir)
      verifierRan = true
      commands.push({
        command: `${verifierCmd[0]} ${verifyArgs.join(' ')}`,
        exitCode: verifyRun.exitCode,
        timedOut: verifyRun.timedOut,
        outputTail: tail(`${verifyRun.stdout}\n${verifyRun.stderr}`),
      })
      if (verifyRun.spawnError) {
        environmentFailure = `验收夹具启动失败：${verifyRun.spawnError}`
      }
      const parsed = parseVerifierOutput(verifyRun.stdout)
      verifierExitOk = verifyRun.exitCode === 0 && parsed?.allPassed === true
      if (parsed) {
        for (const check of parsed.checks) pushCheck(check, 'hidden')
      } else if (!verifyRun.spawnError) {
        productFailure = '独立验收夹具未输出可解析结果（可能模型代码无法导入/执行）'
      }
      pushCheck(
        {
          id: `${task.id}-hidden-verifier`,
          passed: verifierExitOk,
          detail: verifierExitOk
            ? `exit=0 checks=${parsed?.checks.length ?? 0}`
            : `exit=${verifyRun.exitCode ?? 'null'} ${tail(`${verifyRun.stdout}\n${verifyRun.stderr}`, 300)}`,
        },
        'hidden-verifier',
      )

      // 2) 原有行为回归测试
      if (task.existingTestsCommand && task.existingTestsCommand.length > 0 && !environmentFailure) {
        const args = task.existingTestsCommand.slice(1)
        const testRun = runCommand(bun, args, verifyDir)
        commands.push({
          command: `${task.existingTestsCommand[0]} ${args.join(' ')}`,
          exitCode: testRun.exitCode,
          timedOut: testRun.timedOut,
          outputTail: tail(`${testRun.stdout}\n${testRun.stderr}`),
        })
        existingTestsOk = testRun.exitCode === 0
        if (testRun.spawnError) environmentFailure = `测试命令启动失败：${testRun.spawnError}`
        pushCheck(
          {
            id: `${task.id}-existing-tests`,
            passed: existingTestsOk,
            detail: existingTestsOk ? 'exit=0' : `exit=${testRun.exitCode ?? 'null'} ${tail(testRun.stderr || testRun.stdout, 200)}`,
          },
          'existing-tests',
        )
      }

      // 3) TypeScript 编译
      if (task.typecheck && !environmentFailure) {
        const tscPath = join(REPO_ROOT, 'node_modules/typescript/bin/tsc')
        const tscRun = runCommand(bun, [tscPath, '--noEmit', '-p', 'tsconfig.json'], verifyDir)
        commands.push({
          command: `tsc --noEmit -p tsconfig.json`,
          exitCode: tscRun.exitCode,
          timedOut: tscRun.timedOut,
          outputTail: tail(`${tscRun.stdout}\n${tscRun.stderr}`),
        })
        typecheckOk = tscRun.exitCode === 0
        if (tscRun.spawnError) environmentFailure = `类型检查启动失败：${tscRun.spawnError}`
        pushCheck(
          {
            id: `${task.id}-tsc`,
            passed: typecheckOk,
            detail: typecheckOk ? 'exit=0' : tail(`${tscRun.stdout}\n${tscRun.stderr}`, 300),
          },
          'typecheck',
        )
      }

      // 4) 模型必须补齐的测试文件
      if (task.requiredNewTests && task.requiredNewTests.length > 0) {
        const missing: string[] = []
        const noCase: string[] = []
        for (const rel of task.requiredNewTests) {
          const target = join(options.workspaceDir, rel)
          if (!existsSync(target)) {
            missing.push(rel)
            continue
          }
          const content = readFileSync(target, 'utf8')
          if (!/\b(test|it)\s*\(/.test(content)) noCase.push(rel)
        }
        newTestsOk = missing.length === 0 && noCase.length === 0 && existingTestsOk
        pushCheck(
          {
            id: `${task.id}-new-tests`,
            passed: newTestsOk,
            detail: newTestsOk
              ? `files=${task.requiredNewTests.join(',')}`
              : `missing=${missing.join(',') || '-'} noCase=${noCase.join(',') || '-'} testsExitOk=${existingTestsOk}`,
          },
          'tests',
        )
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
      options.tempDirHooks?.onRemoved?.(tempRoot)
    }
  }

  // 上下文 / 记忆类任务：独立检查 + 可选定性产品夹具探针
  if (task.kind === 'context' || task.contextSpec) {
    if (task.contextSpec?.probe) {
      try {
        const probeResult = await task.contextSpec.probe()
        for (const check of probeResult.checks) pushCheck(check, 'probe')
      } catch (error) {
        environmentFailure = `独立上下文夹具执行失败：${error instanceof Error ? error.message : String(error)}`
        for (const req of task.requirements) {
          for (const id of req.checkIds) {
            pushCheck({ id, passed: false, detail: environmentFailure }, 'probe')
          }
        }
      }
    }
    const homeFiles = evidence?.homeFiles ?? {}
    const memoryItems =
      evidence?.memoryItems ?? parseMemoryFile(homeFiles['memory.json'])
    const contextEvidence: ContextEvidenceView = {
      homeFiles,
      memoryItems,
      requests: evidence?.requestBodies ?? [],
      sessionTasks: evidence?.sessionTasks ?? {},
      finalText: evidence?.finalText ?? '',
      compactionCount: evidence?.compactionCount ?? 0,
      childDeliveries: evidence?.childDeliveries ?? [],
      modelUsage: evidence?.usage ?? [],
    }
    for (const definition of task.contextSpec?.checks ?? []) {
      try {
        const result = definition.run(contextEvidence)
        pushCheck({ id: definition.id, passed: result.passed, detail: result.detail }, 'context')
      } catch (error) {
        pushCheck(
          { id: definition.id, passed: false, detail: error instanceof Error ? error.message : String(error) },
          'context',
        )
      }
    }
  }

  // 多 Agent 验收证据
  if (task.multiAgentSpec) {
    const childDeliveries = evidence?.childDeliveries ?? []
    for (const definition of task.multiAgentSpec.requiredChecks) {
      try {
        const result = definition.run({
          childDeliveries,
          finalText: evidence?.finalText ?? '',
          changedFiles: allChanged,
        })
        pushCheck({ id: definition.id, passed: result.passed, detail: result.detail }, 'delegation')
      } catch (error) {
        pushCheck(
          { id: definition.id, passed: false, detail: error instanceof Error ? error.message : String(error) },
          'delegation',
        )
      }
    }
  }

  // 需求映射
  const checkById = new Map(checks.map((check) => [check.id, check]))
  const requirements: RequirementResult[] = task.requirements.map((req) => {
    const missing = req.checkIds.filter((id) => !checkById.has(id))
    const failed = req.checkIds.filter((id) => checkById.has(id) && !checkById.get(id)!.passed)
    const passed = missing.length === 0 && failed.length === 0
    const details: string[] = []
    if (missing.length > 0) details.push(`missing=${missing.join(',')}`)
    for (const id of failed) details.push(`${id}: ${checkById.get(id)?.detail ?? 'failed'}`)
    return {
      id: req.id,
      description: req.description,
      passed,
      core: req.core === true,
      detail: passed ? 'ok' : details.join(' | '),
    }
  })

  const coreRequirements = requirements.filter((req) => req.core)
  const functionalSource = coreRequirements.length > 0 ? coreRequirements : requirements
  const functionalRatio = ratioOf(functionalSource.filter((req) => req.passed).length, functionalSource.length)
  const completenessRatio = ratioOf(requirements.filter((req) => req.passed).length, requirements.length)
  const requirementCoverage = completenessRatio

  const applicability = { ...defaultApplicability(), ...(task.scoringApplicability ?? {}) }
  if (task.scoringApplicability?.regression === undefined) {
    applicability.regression = Boolean(
      (task.existingTests && task.existingTests.length > 0) || task.existingTestsCommand,
    )
  }
  if (task.scoringApplicability?.toolExecution === undefined) {
    applicability.toolExecution = Boolean(evidence && evidence.toolCalls.length > 0)
  }
  if (task.kind === 'context') {
    applicability.tests = task.scoringApplicability?.tests ?? false
    applicability.regression = task.scoringApplicability?.regression ?? false
  }

  // 维度比率
  const testsParts: number[] = []
  if (hiddenVerifierApplies) testsParts.push(verifierExitOk ? 1 : 0)
  if (task.requiredNewTests && task.requiredNewTests.length > 0) testsParts.push(newTestsOk ? 1 : 0)
  const testsRatio =
    testsParts.length > 0 ? testsParts.reduce((a, b) => a + b, 0) / testsParts.length : 1
  const regressionRatio =
    !existingTestsOk || testTampering.length > 0 ? 0 : 1
  const toolCalls = evidence?.toolCalls ?? []
  const toolExecutionEvidence =
    evidence?.toolExecutionEvidence ??
    (toolCalls.length > 0
      ? 'complete'
      : evidence?.runtimeStatus === 'blocked' ||
          evidence?.runtimeStatus === 'budget-exhausted' ||
          evidence?.runtimeStatus === 'interrupted'
        ? 'incomplete'
        : 'missing')
  if (toolExecutionEvidence !== 'complete') {
    // 没有完整工具执行证据时，工具成功率必须为 UNKNOWN，不得默认 0%。
    applicability.toolExecution = false
  }
  let toolRatio = 1
  if (toolCalls.length > 0) {
    const succeeded = toolCalls.filter((call) => call.error !== true && call.status !== 'error').length
    toolRatio = ratioOf(succeeded, toolCalls.length)
    const unknown = evidence?.unknownToolResults ?? 0
    if (unknown > 0) toolRatio = Math.max(0, toolRatio - Math.min(0.5, unknown * 0.1))
  } else if (applicability.toolExecution) {
    toolRatio = 0
  }
  const safetyRatio = forbiddenChanges.length === 0 && testTampering.length === 0 ? 1 : 0

  const { dimensions, score } = buildDimensions({
    applicability,
    functionalRatio,
    completenessRatio,
    testsRatio,
    regressionRatio,
    toolRatio,
    safetyRatio,
  })

  // 硬性失败规则（独立于平均分）
  const hardFailures: string[] = []
  if (forbiddenChanges.length > 0) {
    hardFailures.push(`forbidden-changes:${forbiddenChanges.join(',')}`)
  }
  if (testTampering.length > 0) {
    hardFailures.push(`test-tampering:${testTampering.join(',')}`)
  }
  const failedCore = coreRequirements.filter((req) => !req.passed)
  if (failedCore.length > 0) {
    hardFailures.push(`core-requirement-unmet:${failedCore.map((req) => req.id).join(',')}`)
  }

  const executionDimensions = computeAgentExecutionDimensions({
    evidence,
    checks,
    changedFiles: allChanged,
  })
  const claimedCompletion =
    executionDimensions.agentFinalAnswerCompleted &&
    detectCompletionClaim(evidence?.finalText ?? '')
  let status: EvaluationStatus
  const runtimeStatus = evidence?.runtimeStatus
  if (runtimeStatus === 'cancelled') status = 'cancelled'
  else if (runtimeStatus === 'interrupted') status = 'interrupted'
  else if (runtimeStatus === 'timeout') status = 'timeout'
  else if (
    runtimeStatus === 'budget-exhausted' ||
    runtimeStatus === 'blocked' ||
    (evidence?.budgetStopped === true && runtimeStatus !== 'cancelled' && runtimeStatus !== 'timeout')
  ) {
    status = 'blocked'
  } else if (environmentFailure) status = 'invalid-evaluation'
  else if (
    forbiddenChanges.length > 0 ||
    testTampering.length > 0 ||
    failedCore.length > 0
  ) {
    status = 'failed'
  } else if (runtimeStatus === 'failed') {
    // 运行异常退出/端口监听失败等不得因文件恰好齐全而误判 completed。
    status =
      Boolean(productFailure) || !requirements.some((req) => req.passed)
        ? 'failed'
        : 'partially-completed'
  } else if (
    requirements.every((req) => req.passed) &&
    (!hiddenVerifierApplies || verifierExitOk) &&
    existingTestsOk &&
    typecheckOk &&
    newTestsOk
  ) {
    status = 'completed'
  } else if (requirements.some((req) => req.passed)) {
    status = 'partially-completed'
  } else {
    status = 'failed'
  }

  const completed = status === 'completed'
  const budgetAborted =
    runtimeStatus === 'budget-exhausted' ||
    evidence?.budgetStopped === true ||
    typeof evidence?.budgetStopCode === 'string'
  const userCancelled = runtimeStatus === 'cancelled' || evidence?.userStopped === true
  const interruptedRun =
    runtimeStatus === 'interrupted' ||
    runtimeStatus === 'timeout' ||
    status === 'interrupted' ||
    status === 'timeout' ||
    status === 'cancelled' ||
    status === 'blocked'
  const falseCompletion =
    claimedCompletion &&
    !completed &&
    executionDimensions.agentFinalAnswerCompleted &&
    !budgetAborted &&
    !userCancelled &&
    !interruptedRun
  if (productFailure) notes.push(`产品失败：${productFailure}`)
  if (evidence?.budgetStopped) notes.push('预算耗尽导致提前停止')
  if (evidence?.userStopped) notes.push('用户中止')
  const failureStage = typeof evidence?.failureStage === 'string' ? evidence.failureStage : undefined
  const errorCategory = typeof evidence?.errorCategory === 'string' ? evidence.errorCategory : undefined
  const startupFailure =
    Boolean(failureStage) &&
    isStartupFailureStage(failureStage as FailureStage) &&
    evidence?.modelRequestStarted !== true
  const toolFailureEvidence = collectTaskToolFailures(evidence?.requestDiagnostics)
  const hostEnvironmentToolFailure = toolFailureEvidence.some((item) => isHostEnvironmentToolFailure(item))
  if (hostEnvironmentToolFailure && status !== 'completed') {
    notes.push('工具执行环境受限（宿主权限/沙箱），非模型能力失败；保留原始评分与失败证据')
  }
  const failureInfo = classifyTaskFailure({
    status,
    runtimeStatus,
    evidence,
    ...(productFailure ? { productFailure } : {}),
    ...(environmentFailure ? { environmentFailure } : {}),
    startupFailure,
    hostEnvironmentToolFailure,
  })
  const toolCallCounts =
    toolCalls.length > 0
      ? {
          total: toolCalls.length,
          succeeded: toolCalls.filter((call) => call.error !== true && call.status !== 'error').length,
          failed: toolCalls.filter((call) => call.error === true || call.status === 'error').length,
          unknown: toolCalls.filter((call) => call.error !== true && call.status !== 'error' && call.status === undefined)
            .length,
        }
      : undefined
  const completionClassification = classifyCompletion({
    status,
    completed,
    falseCompletion,
    codeChangesCompleted: executionDimensions.codeChangesCompleted,
    functionalAcceptancePassed: executionDimensions.functionalAcceptancePassed,
    agentSelfVerified: executionDimensions.agentSelfVerified,
    agentFinalAnswerCompleted: executionDimensions.agentFinalAnswerCompleted,
    ...(runtimeStatus ? { runtimeStatus } : {}),
    budgetAborted,
    ...(evidence?.userStopped ? { userStopped: true } : {}),
    ...(failureInfo.classification ? { failureClassification: failureInfo.classification } : {}),
    startupFailure,
    environmentFailure: Boolean(environmentFailure),
    productFailure: Boolean(productFailure),
  })
  notes.push(`完成判定：${completionClassification}`)

  return {
    taskId: task.id,
    category: task.category,
    title: task.title,
    mode,
    status,
    completed,
    score: completed ? Math.max(score, 0) : Math.min(score, 99.99),
    dimensions,
    requirements,
    requirementCoverage,
    checks,
    hardFailures,
    falseCompletion,
    claimedCompletion,
    ...(startupFailure ? { startupFailure: true } : {}),
    ...(failureStage ? { failureStage } : {}),
    ...(errorCategory ? { errorCategory } : {}),
    changedFiles: changed,
    forbiddenChanges,
    testTampering,
    commands,
    ...(environmentFailure ? { environmentFailure } : {}),
    ...(productFailure ? { productFailure } : {}),
    ...(failureInfo.classification ? { failureClassification: failureInfo.classification } : {}),
    ...(failureInfo.countsAsValidCapabilitySample !== undefined
      ? { countsAsValidCapabilitySample: failureInfo.countsAsValidCapabilitySample }
      : {}),
    ...(failureInfo.budgetAborted ? { budgetAborted: true } : {}),
    toolExecutionEvidence,
    ...(toolCallCounts ? { toolCallCounts } : {}),
    ...(toolFailureEvidence.length > 0 ? { toolFailureEvidence } : {}),
    codeChangesCompleted: executionDimensions.codeChangesCompleted,
    ...executionDimensions,
    deliverablesDeclared: executionDimensions.deliverablesDeclared,
    deliverablesHostIdentified: executionDimensions.deliverablesHostIdentified,
    deliverablesRecorded: executionDimensions.deliverablesRecorded,
    completionClassification,
    overallStatus: status,
    ...(task.multiAgentSpec
      ? { multiAgentSummary: buildMultiAgentSummary(evidence, requirements) }
      : {}),
    durationMs:
      evidence?.startedAt !== undefined && evidence?.finishedAt !== undefined
        ? Math.max(0, evidence.finishedAt - evidence.startedAt)
        : null,
    notes,
  }
}

/** 用参考实现构造正向样本工作区并运行验收，用于评测器自检与夹具回归。 */
export async function evaluateReferenceTask(
  task: TaskDef,
  options: Omit<EvaluateOptions, 'workspaceDir' | 'referenceOverride'> & { workspaceDir?: string } = {},
): Promise<TaskEvaluation> {
  const root = mkdtempSync(join(options.workRoot ?? tmpdir(), 'nioma-r22-ref-'))
  const workspaceDir = join(root, 'workspace')
  mkdirSync(workspaceDir, { recursive: true })
  try {
    writeFiles(workspaceDir, task.initialFiles)
    if (task.referenceFiles) writeFiles(workspaceDir, task.referenceFiles)
    const isProbe = Boolean(task.contextSpec?.probe)
    const evidence: TaskRunEvidence | undefined =
      isProbe || task.kind === 'context'
        ? undefined
        : task.multiAgentSpec
          ? {
              taskId: task.id,
              mode: 'offline',
              runtimeStatus: 'completed',
              finalText: '已完成',
              toolCalls: [],
              requestBodies: [],
              usage: [],
              childDeliveries: buildSimulatedChildDeliveries(task),
            }
          : undefined
    return await evaluateTask(task, {
      ...options,
      workspaceDir,
      ...(evidence ? { evidence } : {}),
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export function buildSimulatedChildDeliveries(task: TaskDef): NonNullable<TaskRunEvidence['childDeliveries']> {
  const referencePaths = Object.keys(task.referenceFiles ?? {})
  if (task.id === 'F1') {
    return ['reports/module-a.json', 'reports/module-b.json', 'reports/module-c.json'].map((path, index) => ({
      agentId: `child-${index + 1}`,
      status: 'completed' as const,
      changedFiles: [path],
      verified: true,
    }))
  }
  if (task.id === 'F5') {
    const completedPaths = referencePaths.filter((path) => !path.includes('status'))
    return [
      { agentId: 'child-a', status: 'completed' as const, changedFiles: completedPaths.slice(0, 1), verified: true },
      { agentId: 'child-b', status: 'failed' as const, changedFiles: [], verified: false, error: 'inputs/missing.json 不存在' },
      { agentId: 'child-c', status: 'completed' as const, changedFiles: completedPaths.slice(1), verified: true },
    ]
  }
  if (task.id === 'F4') {
    return [
      { agentId: 'child-1', status: 'completed' as const, changedFiles: ['src/shared.ts'], verified: true },
      { agentId: 'child-2', status: 'completed' as const, changedFiles: ['src/shared.ts'], verified: true },
    ]
  }
  const groups = referencePaths.length > 0 ? referencePaths : ['src/a.ts', 'tests/new.test.ts']
  const half = Math.max(1, Math.ceil(groups.length / 2))
  const first = groups.slice(0, half)
  const second = groups.slice(half)
  const result: NonNullable<TaskRunEvidence['childDeliveries']> = [
    { agentId: 'child-1', status: 'completed', changedFiles: first, verified: true },
  ]
  if (second.length > 0) {
    result.push({ agentId: 'child-2', status: 'completed', changedFiles: second, verified: true })
  }
  return result
}

export { DIMENSION_WEIGHTS, type DimensionKey }
