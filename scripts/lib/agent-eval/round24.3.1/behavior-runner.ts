/**
 * Round 24.3.1：行为测试执行器（在隔离临时目录运行真实 bun test）。
 *
 * 用于：
 * - single_file_fix 验证器：用“未被模型篡改的初始测试 + 规则派生边界用例”验证最终源码；
 * - 模拟工作区 shell：模型执行 `bun test` 时对当前工作区文件真实运行测试。
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export interface BehaviorRunResult {
  exitCode: number
  stdout: string
  stderr: string
  passed: number
  failed: number
  timedOut: boolean
  durationMs: number
}

const resultCache = new Map<string, BehaviorRunResult>()

function resolveBunBinary(): string | null {
  const configured = process.env.NIOMA_EVAL_BUN_BINARY
  if (configured && existsSync(configured)) return configured
  const candidates = [
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
    join(process.env.HOME ?? '', '.bun/bin/bun'),
    '/usr/bin/bun',
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  try {
    const g = globalThis as unknown as { Bun?: { which?: (name: string) => string | null } }
    if (g.Bun?.which) {
      const found = g.Bun.which('bun')
      if (found) return found
    }
  } catch {
    // 忽略探测失败
  }
  return null
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** 将一组工作区文件写入隔离目录并运行 `bun <args>`（默认 bun test）。 */
export function runBunInSandbox(
  files: Record<string, string>,
  args: string[],
  options: { timeoutMs?: number } = {},
): BehaviorRunResult {
  const timeoutMs = options.timeoutMs ?? 15_000
  const bun = resolveBunBinary()
  const sortedFiles = Object.keys(files)
    .sort()
    .map((path) => [path, files[path]!] as const)
  const cacheKey = sha256(JSON.stringify({ args, files: sortedFiles }))
  const cached = resultCache.get(cacheKey)
  if (cached) return { ...cached }
  if (!bun) {
    return {
      exitCode: 127,
      stdout: '',
      stderr: 'bun_not_found: 无法定位 bun 可执行文件（可设置 NIOMA_EVAL_BUN_BINARY）',
      passed: 0,
      failed: 0,
      timedOut: false,
      durationMs: 0,
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'nioma-behavior-'))
  const started = Date.now()
  try {
    for (const [relativePath, content] of sortedFiles) {
      const target = join(root, relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
    }
    const result = spawnSync(bun, args, {
      cwd: root,
      timeout: timeoutMs,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    })
    const stdout = typeof result.stdout === 'string' ? result.stdout : ''
    const stderr = typeof result.stderr === 'string' ? result.stderr : ''
    const combined = `${stdout}\n${stderr}`
    const passMatch = /(\d+)\s+pass\b/.exec(combined)
    const failMatch = /(\d+)\s+fail\b/.exec(combined)
    const timedOut =
      (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ||
      result.signal === 'SIGTERM' ||
      result.signal === 'SIGKILL'
    const run: BehaviorRunResult = {
      exitCode: typeof result.status === 'number' ? result.status : 1,
      stdout,
      stderr,
      passed: passMatch ? Number(passMatch[1]) : 0,
      failed: failMatch ? Number(failMatch[1]) : 0,
      timedOut,
      durationMs: Date.now() - started,
    }
    resultCache.set(cacheKey, run)
    return { ...run }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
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
}

/**
 * 用“初始可见测试 + 规则派生边界用例”对最终源码运行真实行为测试。
 * 通过条件：退出码 0、0 失败、通过用例数不少于两个测试文件的预期用例总数（防止提前退出/跳过测试）。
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
    run.exitCode === 0 && run.failed === 0 && !run.timedOut && run.passed >= expectedMinimum
  return {
    ok,
    passed: run.passed,
    failed: run.failed,
    expectedMinimum,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    outputs: combined.slice(-1200),
    detail: ok
      ? `行为测试通过：${run.passed}/${expectedMinimum} 通过，0 失败`
      : run.timedOut
        ? '行为测试超时'
        : `行为测试未通过：exit=${run.exitCode} passed=${run.passed} failed=${run.failed} expected>=${expectedMinimum}`,
  }
}
