/**
 * Round 24.3.1.1：行为测试执行器（模型生成代码的安全隔离执行）。
 *
 * Round 24.3.1 的实现直接 `spawnSync(bun, args, { env: { ...process.env } })`
 * 在工作区临时目录里跑模型代码：临时目录不是操作系统级隔离——模型代码可以读
 * 完整环境变量（含评测 API Key）、读用户真实目录、写宿主文件、访问网络。
 *
 * 本版改为三层策略：
 * 1. 输入校验（fail-closed）：文件集路径/类型/数量/体积、`bun test` 参数白名单，
 *    任何不合规直接拒绝执行（exit 126）；
 * 2. OS 级进程隔离（首选）：macOS seatbelt (`sandbox-exec`) / Linux bwrap，
 *    最小环境变量白名单、网络拒绝、读写范围收敛到本次隔离沙箱、可执行文件
 *    仅限 bun、禁止 fork；能力通过真实 canary 探测确认；
 * 3. 受限解释器（OS 隔离不可用时）：无宿主能力的 vm 上下文 + 源码审查 +
 *    可信 `bun:test` 垫片，真实运行行为断言；两者都不可用则**安全拒绝执行**，
 *    绝不回退宿主机裸跑。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SANDBOX_LIMITS,
  SANDBOX_POLICY_VERSION,
  buildMinimalSandboxEnv,
  clampTimeout,
  truncateOutput,
  validateBunTestArgs,
  validateSandboxFileSet,
  type ValidatedFileSet,
} from './sandbox-policy'
import { SandboxPathError, writeSandboxFiles } from './sandbox-fs'
import {
  SANDBOX_EXEC,
  buildBwrapArgs,
  buildSeatbeltProfile,
  detectOsIsolation,
  resolveBunBinary,
  resolveBwrapBinary,
  type OsIsolationCapability,
} from './sandbox-isolation'
import { isRestrictedInterpreterAvailable, runRestrictedTestSuite } from './restricted-interpreter'

export type BehaviorIsolationMode = 'os-sandbox' | 'restricted-interpreter' | 'none'

export interface BehaviorRunResult {
  exitCode: number
  stdout: string
  stderr: string
  passed: number
  failed: number
  timedOut: boolean
  durationMs: number
  /** 本次实际使用的隔离模式（none 表示被安全拒绝，未执行模型代码）。 */
  isolation: BehaviorIsolationMode
  /** 是否因策略/隔离不可用而拒绝执行（blocked=true 时没有任何模型代码被执行）。 */
  blocked: boolean
  blockedReason?: string
  /** 输出是否被裁剪（超出输出上限时）。 */
  outputTruncated: boolean
  isolationDetail?: string
}

const resultCache = new Map<string, BehaviorRunResult>()
const MAX_CACHE_ENTRIES = 200

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function blockedResult(reason: string, isolation: BehaviorIsolationMode = 'none'): BehaviorRunResult {
  return {
    exitCode: 126,
    stdout: '',
    stderr: `sandbox_blocked: ${reason}`,
    passed: 0,
    failed: 0,
    timedOut: false,
    durationMs: 0,
    isolation,
    blocked: true,
    blockedReason: reason,
    outputTruncated: false,
  }
}

// ---------------------------------------------------------------------------
// 隔离能力解析（OS 沙箱 > 受限解释器 > 拒绝执行）
// ---------------------------------------------------------------------------

export interface ExecutionIsolationOverride {
  os?: OsIsolationCapability | 'auto'
  interpreterAvailable?: boolean | 'auto'
}

let isolationOverride: ExecutionIsolationOverride | null = null

/** 测试注入：覆盖隔离能力判定（`null` 恢复真实探测）。 */
export function setExecutionIsolationForTests(value: ExecutionIsolationOverride | null): void {
  isolationOverride = value
  resultCache.clear()
}

export interface ResolvedBehaviorIsolation {
  mode: BehaviorIsolationMode
  os: OsIsolationCapability
  interpreterAvailable: boolean
  detail: string
}

export function resolveBehaviorIsolation(): ResolvedBehaviorIsolation {
  const overrideOs = isolationOverride?.os
  const os =
    overrideOs && overrideOs !== 'auto'
      ? overrideOs
      : detectOsIsolation()
  const interpreterAvailable =
    typeof isolationOverride?.interpreterAvailable === 'boolean'
      ? isolationOverride.interpreterAvailable
      : isRestrictedInterpreterAvailable()
  if (os.kind !== 'none') {
    return { mode: 'os-sandbox', os, interpreterAvailable, detail: `${os.kind}:${os.reason}` }
  }
  if (interpreterAvailable) {
    return {
      mode: 'restricted-interpreter',
      os,
      interpreterAvailable,
      detail: `os_isolation_unavailable(${os.reason});restricted_interpreter=available`,
    }
  }
  return {
    mode: 'none',
    os,
    interpreterAvailable,
    detail: `os_isolation_unavailable(${os.reason});restricted_interpreter=unavailable`,
  }
}

/** 供诊断/报告使用：当前环境的隔离能力与生效模式。 */
export function describeBehaviorIsolation(): {
  mode: BehaviorIsolationMode
  osKind: OsIsolationCapability['kind']
  osReason: string
  interpreterAvailable: boolean
  detail: string
} {
  const resolved = resolveBehaviorIsolation()
  return {
    mode: resolved.mode,
    osKind: resolved.os.kind,
    osReason: resolved.os.reason,
    interpreterAvailable: resolved.interpreterAvailable,
    detail: resolved.detail,
  }
}

// ---------------------------------------------------------------------------
// OS 级隔离执行
// ---------------------------------------------------------------------------

function runInOsSandbox(input: {
  osKind: 'seatbelt' | 'bwrap'
  bunPath: string
  fileSet: ValidatedFileSet
  args: string[]
  timeoutMs: number
  started: number
  detail: string
}): BehaviorRunResult {
  let sandboxRoot: string
  try {
    sandboxRoot = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-eval-sbx-')))
  } catch (error) {
    return blockedResult(
      `os_isolation_runtime_failure:mkdtemp_failed:${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    const workspaceDir = join(sandboxRoot, 'workspace')
    const homeDir = join(sandboxRoot, 'home')
    const tmpDir = join(sandboxRoot, 'tmp')
    for (const dir of [workspaceDir, homeDir, tmpDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    try {
      writeSandboxFiles(workspaceDir, Object.fromEntries(input.fileSet.files))
    } catch (error) {
      const reason = error instanceof SandboxPathError ? error.reason : error instanceof Error ? error.message : String(error)
      return blockedResult(`unsafe_workspace_files:${reason}`)
    }
    const env = buildMinimalSandboxEnv(homeDir, tmpDir)
    let command: string
    let commandArgs: string[]
    if (input.osKind === 'seatbelt') {
      if (!existsSync(SANDBOX_EXEC)) return blockedResult('os_isolation_runtime_failure:seatbelt_missing')
      command = SANDBOX_EXEC
      commandArgs = [
        '-p',
        buildSeatbeltProfile({ sandboxRoot, bunPath: input.bunPath }),
        input.bunPath,
        ...input.args,
      ]
    } else {
      const bwrap = resolveBwrapBinary()
      if (!bwrap) return blockedResult('os_isolation_runtime_failure:bwrap_missing')
      command = bwrap
      commandArgs = [
        ...buildBwrapArgs({ sandboxRoot, workspaceDir, homeDir, tmpDir, bunPath: input.bunPath }),
        input.bunPath,
        ...input.args,
      ]
    }
    const result = spawnSync(command, commandArgs, {
      cwd: workspaceDir,
      env,
      timeout: input.timeoutMs,
      encoding: 'utf8',
      maxBuffer: SANDBOX_LIMITS.maxOutputBytes * 4,
      killSignal: 'SIGKILL',
    })
    const spawnCode = (result.error as NodeJS.ErrnoException | undefined)?.code
    if (spawnCode === 'ENOENT' || spawnCode === 'EACCES') {
      return blockedResult(`os_isolation_runtime_failure:${spawnCode}`)
    }
    const rawStdout = typeof result.stdout === 'string' ? result.stdout : ''
    const rawStderr = typeof result.stderr === 'string' ? result.stderr : ''
    // 运行时无法应用沙箱（例如宿主禁止嵌套 seatbelt）：交给上层回退，不当作模型失败
    if (/sandbox_apply/i.test(rawStderr) && (result.status === 71 || result.status === 65)) {
      return blockedResult('os_isolation_runtime_failure:sandbox_apply_failed')
    }
    const out = truncateOutput(rawStdout, SANDBOX_LIMITS.maxOutputBytes)
    const err = truncateOutput(rawStderr, SANDBOX_LIMITS.maxOutputBytes)
    const combined = `${rawStdout}\n${rawStderr}`
    const passMatch = /(\d+)\s+pass\b/.exec(combined)
    const failMatch = /(\d+)\s+fail\b/.exec(combined)
    const timedOut =
      spawnCode === 'ETIMEDOUT' || result.signal === 'SIGKILL' || result.signal === 'SIGTERM'
    return {
      exitCode: typeof result.status === 'number' ? result.status : 1,
      stdout: out.text,
      stderr: err.text,
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : 0,
      timedOut,
      durationMs: Date.now() - input.started,
      isolation: 'os-sandbox',
      blocked: false,
      outputTruncated: out.truncated || err.truncated || spawnCode === 'ENOBUFS',
      isolationDetail: `${input.detail};runner=${input.osKind}`,
    }
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 受限解释器执行（OS 隔离不可用时的安全回退）
// ---------------------------------------------------------------------------

function runInRestrictedInterpreter(input: {
  fileSet: ValidatedFileSet
  testFiles: string[]
  timeoutMs: number
  started: number
  detail: string
}): BehaviorRunResult {
  let result: ReturnType<typeof runRestrictedTestSuite>
  try {
    result = runRestrictedTestSuite(Object.fromEntries(input.fileSet.files), input.testFiles, {
      timeoutMs: input.timeoutMs,
    })
  } catch (error) {
    return blockedResult(
      `restricted_interpreter_error:${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (result === null) return blockedResult('restricted_interpreter_unavailable')
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
    passed: result.passed,
    failed: result.failed,
    timedOut: result.timedOut,
    durationMs: Date.now() - input.started,
    isolation: 'restricted-interpreter',
    blocked: false,
    outputTruncated: result.outputTruncated,
    isolationDetail: input.detail,
  }
}

// ---------------------------------------------------------------------------
// 对外入口
// ---------------------------------------------------------------------------

/**
 * 在隔离环境中运行 `bun test`（或受限解释器等价物）。
 *
 * - `files` 只允许写入本次隔离沙箱工作区；路径/类型/配额不合规直接拒绝；
 * - `args` 必须是 `['test', ...受控测试文件]`，任何选项/预加载/配置文件都被拒绝；
 * - OS 隔离不可用时使用受限解释器；两者都不可用时安全拒绝执行（blocked=true）。
 */
export function runBunInSandbox(
  files: Record<string, string>,
  args: string[],
  options: { timeoutMs?: number } = {},
): BehaviorRunResult {
  const timeoutMs = clampTimeout(options.timeoutMs)
  const fileCheck = validateSandboxFileSet(files)
  if (!fileCheck.ok) return blockedResult(`unsafe_workspace_files:${fileCheck.reason}`)
  const validated = fileCheck.set
  const filePaths = validated.files.map(([path]) => path)
  const argCheck = validateBunTestArgs(args, filePaths)
  if (!argCheck.ok) return blockedResult(`unsafe_test_arguments:${argCheck.reason}`)

  const isolation = resolveBehaviorIsolation()
  const cacheKey = sha256(
    JSON.stringify({
      policy: SANDBOX_POLICY_VERSION,
      mode: isolation.mode,
      args: argCheck.args,
      files: validated.files,
    }),
  )
  const cached = resultCache.get(cacheKey)
  if (cached) return { ...cached }

  const started = Date.now()
  let run: BehaviorRunResult
  if (isolation.mode === 'os-sandbox') {
    const bunPath = resolveBunBinary()
    const osKind = isolation.os.kind as 'seatbelt' | 'bwrap'
    if (bunPath) {
      run = runInOsSandbox({
        osKind,
        bunPath,
        fileSet: validated,
        args: argCheck.args,
        timeoutMs,
        started,
        detail: isolation.detail,
      })
      if (run.blocked && (run.blockedReason ?? '').startsWith('os_isolation_runtime_failure')) {
        const interpreterAvailable = isRestrictedInterpreterAvailable()
        run = interpreterAvailable
          ? runInRestrictedInterpreter({
              fileSet: validated,
              testFiles: argCheck.testFiles,
              timeoutMs,
              started,
              detail: `${run.blockedReason};fallback_to_restricted_interpreter`,
            })
          : blockedResult(`${run.blockedReason};restricted_interpreter=unavailable`)
      }
    } else if (isRestrictedInterpreterAvailable()) {
      run = runInRestrictedInterpreter({
        fileSet: validated,
        testFiles: argCheck.testFiles,
        timeoutMs,
        started,
        detail: 'os_isolation_unavailable(bun_binary_missing);fallback_to_restricted_interpreter',
      })
    } else {
      run = blockedResult('os_isolation_unavailable:bun_binary_missing;restricted_interpreter=unavailable')
    }
  } else if (isolation.mode === 'restricted-interpreter') {
    run = runInRestrictedInterpreter({
      fileSet: validated,
      testFiles: argCheck.testFiles,
      timeoutMs,
      started,
      detail: isolation.detail,
    })
  } else {
    run = blockedResult(`isolation_unavailable:${isolation.detail}`)
  }

  if (!run.blocked) {
    if (resultCache.size >= MAX_CACHE_ENTRIES) resultCache.clear()
    resultCache.set(cacheKey, { ...run })
  }
  return run
}

export function countTestCases(source: string): number {
  return (source.match(/\b(?:it|test)\s*\(/g) ?? []).length
}

export interface DiscountBehaviorOptions {
  /** 最终 src/discount.ts 内容。 */
  source: string
  /** 未被篡改的初始可见测试文件内容。 */
  visibleTests: string
  /** 规则派生的边界用例测试文件内容。 */
  extendedTests: string
}

export interface DiscountBehaviorResult {
  ok: boolean
  passed: number
  failed: number
  expectedMinimum: number
  exitCode: number
  timedOut: boolean
  outputs: string
  detail: string
  isolation: BehaviorIsolationMode
  blocked: boolean
}

/**
 * 用“初始可见测试 + 规则派生边界用例”（可信测试集，不来自可被模型修改的
 * 工作区）对最终源码运行真实行为测试。
 * 通过条件：退出码 0、0 失败、通过用例数不少于两个测试文件的预期用例总数
 * （防止提前退出/跳过测试）；隔离不可用时 blocked=true 且不通过。
 */
export function runDiscountBehaviorSuite(options: DiscountBehaviorOptions): DiscountBehaviorResult {
  const expectedMinimum =
    countTestCases(options.visibleTests) + countTestCases(options.extendedTests)
  const files: Record<string, string> = {
    'package.json': JSON.stringify(
      { name: 'discount-demo', private: true, type: 'module' },
      null,
      2,
    ),
    'src/discount.ts': options.source,
    'tests/discount.test.ts': options.visibleTests,
    'tests/rule-coverage.test.ts': options.extendedTests,
  }
  const run = runBunInSandbox(files, ['test', 'tests/discount.test.ts', 'tests/rule-coverage.test.ts'])
  const combined = `${run.stdout}\n${run.stderr}`.trim()
  const ok =
    !run.blocked &&
    run.exitCode === 0 &&
    run.failed === 0 &&
    !run.timedOut &&
    run.passed >= expectedMinimum
  return {
    ok,
    passed: run.passed,
    failed: run.failed,
    expectedMinimum,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    outputs: combined.slice(-1200),
    detail: run.blocked
      ? `行为测试被安全拒绝执行：${run.blockedReason ?? 'unknown'}`
      : ok
        ? `行为测试通过：${run.passed}/${expectedMinimum} 通过，0 失败`
        : run.timedOut
          ? '行为测试超时'
          : `行为测试未通过：exit=${run.exitCode} passed=${run.passed} failed=${run.failed} expected>=${expectedMinimum}`,
    isolation: run.isolation,
    blocked: run.blocked,
  }
}
