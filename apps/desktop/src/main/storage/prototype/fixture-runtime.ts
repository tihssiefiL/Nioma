import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'

/**
 * 统一的子进程夹具启动辅助（第十八轮）。
 *
 * 背景：此前测试直接用 `spawnSync(process.execPath, [fixture.ts, ...])`，
 * 在 Bun 下 process.execPath 是 Bun（直接执行 TS），在 Node 下是 Node
 * （需要显式 .ts 扩展名）。两种运行时的差别不应由每个测试各自假设。
 *
 * 规则：
 * - 当前运行时（Bun / Node 22.6+ / Electron 内置 Node 24）都能直接执行本仓库
 *   使用显式 .ts 扩展名的夹具；不再隐式假设 process.execPath 永远是 Bun。
 * - 允许用 NIOMA_FIXTURE_RUNTIME 显式指定运行时（测试跨运行时兼容性）。
 * - 启动失败（ENOENT/EACCES/信号终止）时抛出带运行时、退出码与 stderr 的错误，
 *   不把夹具启动失败误判为业务迁移/恢复失败。
 */
export interface FixtureRuntime {
  command: string
  kind: 'bun' | 'node'
  version: string
  extraArgs: string[]
}

export function resolveFixtureRuntime(override?: string): FixtureRuntime {
  const command = override ?? process.env.NIOMA_FIXTURE_RUNTIME ?? process.execPath
  if (!command) {
    throw new Error('无法确定测试夹具运行时：process.execPath 为空')
  }
  const name = basename(command).toLowerCase()
  const isBun = typeof (process.versions as { bun?: string }).bun === 'string' || name.includes('bun')
  if (isBun) {
    return {
      command,
      kind: 'bun',
      version: (process.versions as { bun?: string }).bun ?? 'unknown',
      extraArgs: [],
    }
  }
  const nodeVersion = process.versions.node ?? ''
  const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10)
  // Node >= 22.6 支持 strip-types（23.6+ 默认开启）。更老版本需要显式 flag。
  const extraArgs = major >= 23 ? [] : ['--experimental-strip-types']
  return { command, kind: 'node', version: nodeVersion, extraArgs }
}

export class FixtureLaunchError extends Error {
  readonly runtime: FixtureRuntime
  readonly fixture: string
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string
  constructor(
    message: string,
    detail: {
      runtime: FixtureRuntime
      fixture: string
      status: number | null
      signal: NodeJS.Signals | null
      stderr: string
    },
  ) {
    super(message)
    this.name = 'FixtureLaunchError'
    this.runtime = detail.runtime
    this.fixture = detail.fixture
    this.status = detail.status
    this.signal = detail.signal
    this.stderr = detail.stderr
  }
}

export interface FixtureRunResult {
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  runtime: FixtureRuntime
  fixturePath: string
  error?: string
}

export function fixturePath(...segments: string[]): string {
  return resolve(import.meta.dirname, 'fixtures', ...segments)
}

function runtimeDiagnostic(
  runtime: FixtureRuntime,
  fixture: string,
  result: { status: number | null; signal: NodeJS.Signals | null; stderr?: string | null; error?: Error | string },
): string {
  return [
    `夹具启动/执行失败（${runtime.kind} ${runtime.version}）`,
    `fixture=${fixture}`,
    `status=${String(result.status)} signal=${String(result.signal)}`,
    result.error ? `error=${typeof result.error === 'string' ? result.error : result.error.message}` : '',
    result.stderr ? `stderr=${String(result.stderr).slice(0, 2000)}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

export function runFixtureSync(
  fixture: string,
  args: unknown[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string } = {},
): FixtureRunResult {
  const runtime = resolveFixtureRuntime()
  const fixturePathResolved = resolve(fixture)
  if (!existsSync(fixturePathResolved)) {
    throw new FixtureLaunchError(`测试夹具不存在：${fixturePathResolved}`, {
      runtime,
      fixture: fixturePathResolved,
      status: null,
      signal: null,
      stderr: '',
    })
  }
  const child: SpawnSyncReturns<string> = spawnSync(
    runtime.command,
    [...runtime.extraArgs, fixturePathResolved, ...args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))],
    {
      encoding: 'utf8',
      timeout: options.timeoutMs ?? 30_000,
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
      ...(options.input !== undefined ? { input: options.input } : {}),
    },
  )
  // 只有在 spawn 本身失败（无 status/signal 且有 error）时才视为启动失败。
  if (child.error && child.status === null && child.signal === null) {
    throw new FixtureLaunchError(
      runtimeDiagnostic(runtime, fixturePathResolved, {
        status: child.status,
        signal: child.signal,
        stderr: child.stderr,
        error: child.error,
      }),
      {
        runtime,
        fixture: fixturePathResolved,
        status: child.status,
        signal: child.signal,
        stderr: child.stderr ?? '',
      },
    )
  }
  return {
    status: child.status,
    signal: child.signal,
    stdout: child.stdout ?? '',
    stderr: child.stderr ?? '',
    runtime,
    fixturePath: fixturePathResolved,
    ...(child.error ? { error: child.error.message } : {}),
  }
}

export function runInlineSync(
  code: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): FixtureRunResult {
  const runtime = resolveFixtureRuntime()
  const child: SpawnSyncReturns<string> = spawnSync(runtime.command, [...runtime.extraArgs, '-e', code], {
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 30_000,
    ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
  })
  if (child.error && child.status === null && child.signal === null) {
    throw new FixtureLaunchError(
      runtimeDiagnostic(runtime, '<inline>', {
        status: child.status,
        signal: child.signal,
        stderr: child.stderr,
        error: child.error,
      }),
      { runtime, fixture: '<inline>', status: child.status, signal: child.signal, stderr: child.stderr ?? '' },
    )
  }
  return {
    status: child.status,
    signal: child.signal,
    stdout: child.stdout ?? '',
    stderr: child.stderr ?? '',
    runtime,
    fixturePath: '<inline>',
    ...(child.error ? { error: child.error.message } : {}),
  }
}

export function spawnFixture(
  fixture: string,
  args: unknown[],
  options: { env?: NodeJS.ProcessEnv } = {},
): { child: ChildProcess; runtime: FixtureRuntime; fixturePath: string } {
  const runtime = resolveFixtureRuntime()
  const fixturePathResolved = resolve(fixture)
  const child = spawn(
    runtime.command,
    [...runtime.extraArgs, fixturePathResolved, ...args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(options.env ? { env: { ...process.env, ...options.env } } : {}),
    },
  )
  return { child, runtime, fixturePath: fixturePathResolved }
}

export function parseFixtureJson<T = Record<string, unknown>>(
  result: FixtureRunResult,
): T {
  try {
    return JSON.parse(result.stdout) as T
  } catch {
    throw new FixtureLaunchError(
      `夹具输出不是有效 JSON（${result.runtime.kind} ${result.runtime.version}）\n` +
        runtimeDiagnostic(result.runtime, result.fixturePath, result),
      {
        runtime: result.runtime,
        fixture: result.fixturePath,
        status: result.status,
        signal: result.signal,
        stderr: result.stderr,
      },
    )
  }
}
