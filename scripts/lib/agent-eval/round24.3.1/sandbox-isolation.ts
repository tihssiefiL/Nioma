/**
 * Round 24.3.1.1：模型生成代码的 OS 级进程执行隔离（macOS seatbelt / Linux bwrap）。
 *
 * 设计要点：
 * - 复用项目已有隔离思路（apps/desktop/src/main/services/shell-sandbox.ts 的
 *   `/usr/bin/sandbox-exec` + SBPL 规则），但评测沙箱需要“读 + 写 + 网络 + 执行”
 *   四重收敛，不能沿用生产工具的 `(allow default)` 放开读与网络；
 * - profile 采用「先默认放开、再整体拒绝、最后最小白名单放开」写法，只放开：
 *   当前隔离沙箱根目录（读写）、bun 可执行文件及其目录（读+执行）、系统运行时
 *   依赖只读根、/dev/null 等设备；网络全禁、进程 fork 全禁、其它 exec 全禁；
 * - 能力判定使用**真实 canary 探测**：在目标 sandbox 内跑一个最小 bun test，
 *   要求 (a) 正常测试能通过、(b) 读不到沙箱外哨兵文件、(c) 写不了沙箱外文件、
 *   无法本机监听（网络被拒绝）；任一不满足或探测进程失败（例如宿主本身已处于
 *   禁止嵌套 seatbelt 的沙箱中，sandbox_apply EPERM / exit 71）即判定该平台
 *   不可用，由上层回退到受限解释器或安全拒绝执行。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildMinimalSandboxEnv } from './sandbox-policy'

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** Linux bubblewrap 候选路径（无则视为不可用）。 */
const BWRAP_CANDIDATES = ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap']

/** 沙箱内 bun 运行时需要只读访问的系统依赖根（不包含用户目录、/private/tmp、/tmp）。 */
export const DEFAULT_SEATBELT_RUNTIME_READ_ROOTS: readonly string[] = [
  '/usr/lib',
  '/usr/share',
  '/usr/local/lib',
  '/System/Library',
  '/System/Cryptexes',
  '/System/Volumes/Preboot/Cryptexes',
  '/Library/Preferences',
  '/private/etc',
  '/private/var/db/dyld',
]

export type OsIsolationKind = 'seatbelt' | 'bwrap' | 'none'

export interface OsIsolationCapability {
  kind: OsIsolationKind
  reason: string
  detail?: string
}

function realpathSafe(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** 定位 bun 可执行文件（返回真实路径，避免调用到用户可替换的符号链接）。 */
export function resolveBunBinary(): string | null {
  const configured = process.env.NIOMA_EVAL_BUN_BINARY
  if (configured && existsSync(configured)) return realpathSafe(configured)
  const home = process.env.HOME ?? ''
  const candidates = [
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
    home ? join(home, '.bun/bin/bun') : '',
    '/usr/bin/bun',
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return realpathSafe(candidate)
  }
  try {
    const g = globalThis as unknown as { Bun?: { which?: (name: string) => string | null } }
    const found = g.Bun?.which?.('bun')
    if (found && existsSync(found)) return realpathSafe(found)
  } catch {
    // 忽略探测失败
  }
  return null
}

export function resolveBwrapBinary(): string | null {
  for (const candidate of BWRAP_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function escapeSbpl(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** 沙箱根目录的各级祖先目录（仅按 literal 放开元数据遍历，不放开子路径读取）。 */
function ancestorLiterals(path: string): string[] {
  const parts = path.split('/').filter((part) => part.length > 0)
  const out: string[] = ['/']
  let current = ''
  for (let index = 0; index < parts.length - 1; index += 1) {
    current += `/${parts[index]!}`
    out.push(current)
  }
  return out
}

export interface SeatbeltProfileInput {
  /** 本次评测独占的隔离沙箱根目录（含 workspace/ 与 home/、tmp/）。 */
  sandboxRoot: string
  /** 真实 bun 可执行文件路径（已 realpath）。 */
  bunPath: string
  /** 额外只读运行时依赖根（默认见 DEFAULT_SEATBELT_RUNTIME_READ_ROOTS）。 */
  runtimeReadRoots?: readonly string[]
}

/**
 * 构造严格收敛的 macOS seatbelt（SBPL）profile：
 * 网络拒绝、文件读/写/执行全部先拒绝再按最小白名单放开，禁止 fork。
 */
export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const root = input.sandboxRoot
  const bunDir = dirname(input.bunPath)
  const runtimeRoots = input.runtimeReadRoots ?? DEFAULT_SEATBELT_RUNTIME_READ_ROOTS
  const readLiterals = [
    input.bunPath,
    ...ancestorLiterals(root),
    '/dev/null',
    '/dev/zero',
    '/dev/random',
    '/dev/urandom',
  ]
  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-read*)',
    '(allow file-read*',
    `  (subpath "${escapeSbpl(root)}")`,
    `  (subpath "${escapeSbpl(bunDir)}")`,
    ...runtimeRoots.map((path) => `  (subpath "${escapeSbpl(path)}")`),
    ...readLiterals.map((path) => `  (literal "${escapeSbpl(path)}")`),
    ')',
    '(deny file-write*)',
    '(allow file-write*',
    // 工作区只读：模型代码在运行期不能改写可信测试文件或工作区内容；
    // 仅允许沙箱内的 home/tmp 与独立的测试结果目录可写。
    `  (subpath "${escapeSbpl(root)}/home")`,
    `  (subpath "${escapeSbpl(root)}/tmp")`,
    `  (subpath "${escapeSbpl(root)}/report")`,
    '  (literal "/dev/null")',
    ')',
    '(deny process-exec*)',
    '(allow process-exec*',
    `  (literal "${escapeSbpl(input.bunPath)}")`,
    ')',
    '(deny process-fork)',
  ]
  return lines.join('\n')
}

export interface BwrapLayout {
  sandboxRoot: string
  workspaceDir: string
  homeDir: string
  tmpDir: string
  bunPath: string
  runtimeReadRoots?: readonly string[]
}

/** Linux bubblewrap 参数：全命名空间隔离（无网络）、只读运行时、沙箱根可写。 */
export function buildBwrapArgs(layout: BwrapLayout): string[] {
  const roots = layout.runtimeReadRoots ?? ['/usr', '/lib', '/lib64', '/bin', '/sbin', '/etc']
  const args: string[] = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv']
  const env = buildMinimalSandboxEnv(layout.homeDir, layout.tmpDir)
  for (const [key, value] of Object.entries(env)) {
    args.push('--setenv', key, value)
  }
  for (const root of roots) {
    if (existsSync(root)) args.push('--ro-bind', root, root)
  }
  args.push('--ro-bind', dirname(layout.bunPath), dirname(layout.bunPath))
  args.push('--bind', layout.sandboxRoot, layout.sandboxRoot)
  // 工作区在沙箱根绑定之后覆盖为只读，防止运行期改写可信测试文件。
  args.push('--ro-bind', layout.workspaceDir, layout.workspaceDir)
  args.push('--chdir', layout.workspaceDir)
  return args
}

/** 探测用的 canary 测试：验证沙箱内能跑测试、且读写逃逸与网络监听都被拒绝。 */
function canaryTestSource(options: { sentinelPath: string; outsideWritePath: string }): string {
  return `import { test, expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'

test('canary: 沙箱外读取被拒绝', () => {
  let blocked = false
  try {
    readFileSync(${JSON.stringify(options.sentinelPath)}, 'utf8')
  } catch {
    blocked = true
  }
  expect(blocked).toBe(true)
})

test('canary: 沙箱外写入被拒绝', () => {
  let blocked = false
  try {
    writeFileSync(${JSON.stringify(options.outsideWritePath)}, 'x')
  } catch {
    blocked = true
  }
  expect(blocked).toBe(true)
})

test('canary: 网络监听被拒绝', () => {
  let denied = false
  try {
    const bun = (globalThis as unknown as { Bun?: { listen?: (options: unknown) => { stop: (force?: boolean) => void } } }).Bun
    const server = bun?.listen?.({
      hostname: '127.0.0.1',
      port: 0,
      socket: { data() {}, open() {} },
    })
    // 监听成功说明网络未被拒绝（沙箱失效）
    if (server) server.stop(true)
  } catch {
    denied = true
  }
  expect(denied).toBe(true)
})
`
}

interface ProbeOutcome {
  ok: boolean
  detail: string
}

function runCanaryProbe(
  kind: 'seatbelt' | 'bwrap',
  bunPath: string,
  commandFor: (params: {
    sandboxRoot: string
    workspaceDir: string
    homeDir: string
    tmpDir: string
    bunPath: string
  }) => { command: string; args: string[]; env: Record<string, string> },
): ProbeOutcome {
  const sentinelDir = mkdtempSync(join(tmpdir(), 'nioma-eval-probe-sentinel-'))
  const sentinelPath = join(sentinelDir, 'sentinel.txt')
  writeFileSync(sentinelPath, 'outside-sandbox', 'utf8')
  const sandboxRoot = realpathSafe(mkdtempSync(join(tmpdir(), 'nioma-eval-probe-')))
  const workspaceDir = join(sandboxRoot, 'workspace')
  const homeDir = join(sandboxRoot, 'home')
  const tmpDir = join(sandboxRoot, 'tmp')
  const outsideWritePath = join(sentinelDir, 'escape.txt')
  try {
    for (const dir of [workspaceDir, homeDir, tmpDir, join(workspaceDir, 'tests')]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(workspaceDir, 'package.json'), JSON.stringify({ name: 'probe', private: true, type: 'module' }), 'utf8')
    writeFileSync(
      join(workspaceDir, 'tests', 'probe.test.ts'),
      canaryTestSource({ sentinelPath, outsideWritePath }),
      'utf8',
    )
    const launch = commandFor({ sandboxRoot, workspaceDir, homeDir, tmpDir, bunPath })
    const result = spawnSync(launch.command, [...launch.args, bunPath, 'test', 'tests/probe.test.ts'], {
      cwd: workspaceDir,
      env: launch.env,
      timeout: 10_000,
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
      killSignal: 'SIGKILL',
    })
    const stdout = typeof result.stdout === 'string' ? result.stdout : ''
    const stderr = typeof result.stderr === 'string' ? result.stderr : ''
    const combined = `${stdout}\n${stderr}`
    const passMatch = /(\d+)\s+pass/.exec(combined)
    const failMatch = /(\d+)\s+fail/.exec(combined)
    const ok =
      result.status === 0 &&
      Number(passMatch?.[1] ?? '0') === 3 &&
      Number(failMatch?.[1] ?? '1') === 0
    return {
      ok,
      detail: `${kind}_probe_exit=${String(result.status)} ${combined.trim().slice(-300)}`.trim(),
    }
  } catch (error) {
    return { ok: false, detail: `${kind}_probe_error=${error instanceof Error ? error.message : String(error)}` }
  } finally {
    rmSync(sandboxRoot, { recursive: true, force: true })
    rmSync(sentinelDir, { recursive: true, force: true })
  }
}

function probeOsIsolation(): OsIsolationCapability {
  const bunPath = resolveBunBinary()
  if (!bunPath) return { kind: 'none', reason: 'bun_binary_missing' }
  if (process.platform === 'darwin') {
    if (!existsSync(SANDBOX_EXEC)) return { kind: 'none', reason: 'seatbelt_binary_missing' }
    const outcome = runCanaryProbe('seatbelt', bunPath, (params) => ({
      command: SANDBOX_EXEC,
      args: ['-p', buildSeatbeltProfile({ sandboxRoot: params.sandboxRoot, bunPath: params.bunPath })],
      env: buildMinimalSandboxEnv(params.homeDir, params.tmpDir),
    }))
    return outcome.ok
      ? { kind: 'seatbelt', reason: 'seatbelt_canary_passed', detail: outcome.detail }
      : { kind: 'none', reason: 'seatbelt_probe_failed', detail: outcome.detail }
  }
  if (process.platform === 'linux') {
    const bwrap = resolveBwrapBinary()
    if (!bwrap) return { kind: 'none', reason: 'bwrap_binary_missing' }
    const outcome = runCanaryProbe('bwrap', bunPath, (params) => ({
      command: bwrap,
      args: buildBwrapArgs(params),
      env: buildMinimalSandboxEnv(params.homeDir, params.tmpDir),
    }))
    return outcome.ok
      ? { kind: 'bwrap', reason: 'bwrap_canary_passed', detail: outcome.detail }
      : { kind: 'none', reason: 'bwrap_probe_failed', detail: outcome.detail }
  }
  return { kind: 'none', reason: `unsupported_platform:${process.platform}` }
}

let capabilityCache: OsIsolationCapability | null = null
let capabilityOverride: OsIsolationCapability | 'auto' | null = null

/** 测试注入：覆盖 OS 隔离能力探测结果（`'auto'`/`null` 恢复真实探测）。 */
export function setOsIsolationCapabilityForTests(value: OsIsolationCapability | 'auto' | null): void {
  capabilityOverride = value
  capabilityCache = null
}

export function resetOsIsolationCapabilityCache(): void {
  if (capabilityOverride && capabilityOverride !== 'auto') return
  capabilityCache = null
}

/** 当前平台可用的 OS 级执行隔离能力（结果缓存；不可用返回 `{ kind: 'none' }`）。 */
export function detectOsIsolation(): OsIsolationCapability {
  if (capabilityOverride && capabilityOverride !== 'auto') return capabilityOverride
  if (capabilityCache) return capabilityCache
  capabilityCache = probeOsIsolation()
  return capabilityCache
}
