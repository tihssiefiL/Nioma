/**
 * 评测执行运行时统一与诊断（Round 22.2 第三阶段）。
 *
 * 实际故障复现结论：同一份构建产物 + Playwright + Electron，在 Bun 1.2.9 下
 * 连接 Node inspector WebSocket 时被返回 400 Bad Request（`WebSockets request was
 * expected`），随后 Playwright 报 `Process failed to launch!`；在 Bun 1.4.5 与
 * Node 26.15.1 下相同启动参数均能成功连接并启动 Electron。
 *
 * 因此评测 CLI 统一要求 Bun >= 1.4.5；若入口被不兼容运行时（例如 Bun 1.2.9
 * 或 Node 14/26）拉起，会在加载 Playwright/Electron 之前自动切换到本机已验证
 * 可用的 Bun（不修改用户全局 PATH、不写系统配置、不依赖开发者机器专属路径）。
 *
 * 本模块只依赖 Node 内置模块，必须可以在不兼容运行时下安全加载。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EVAL_RUNTIME_REQUIREMENT = {
  runtime: 'bun',
  /** 实测通过的最低版本；Bun 1.2.9 与 Electron inspector 不兼容。 */
  minVersion: '1.4.5',
  verifiedVersion: '1.4.5',
  /** 项目工具链（vitest/vite/typecheck）要求的 Node 引擎范围。 */
  nodeEngine: '>=26.14.0',
  reason:
    'Bun 1.2.9 的 WebSocket 客户端与 Electron/Node inspector 握手不兼容（400 Bad Request），Bun 1.4.5 与 Node 26.15.1 实测可正常启动 Electron',
} as const

export const LOCAL_NO_PROXY_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const

export class EvalRuntimeIncompatibleError extends Error {
  readonly diagnostics: EvalRuntimeDiagnostics
  constructor(message: string, diagnostics: EvalRuntimeDiagnostics) {
    super(message)
    this.name = 'EvalRuntimeIncompatibleError'
    this.diagnostics = diagnostics
  }
}

export interface RuntimeVersionInfo {
  name: 'bun' | 'node' | 'unknown'
  version: string
  execPath: string
  argv0?: string
}

export interface RuntimeCandidate {
  path: string
  version: string | null
  runtime: 'bun' | 'node' | 'unknown'
  compatible: boolean
  reason?: string
  source: 'current' | 'NIOMA_EVAL_BUN' | 'NIOMA_BUN_BINARY' | 'PATH' | 'standard-dir'
}

export interface ProxyEnvDiagnostics {
  httpProxySet: boolean
  httpsProxySet: boolean
  allProxySet: boolean
  noProxySet: boolean
  localhostBypassConfigured: boolean
  localhostHostsMissing: string[]
}

export interface EvalRuntimeDiagnostics {
  checkedAt: string
  runtime: {
    name: RuntimeVersionInfo['name']
    version: string
    execPath: string
    argv0?: string
    compatible: boolean
    requirement: typeof EVAL_RUNTIME_REQUIREMENT
    reason?: string
    nodeVersion?: string
    bunVersion?: string
    reexecutedFrom?: { name: string; version: string; execPath: string }
  }
  electron: {
    version: string | null
    packageVersion: string | null
    executablePath: string | null
    launchEntry: string
    launchMethod: string
  }
  playwright: {
    version: string | null
  }
  proxyEnv: ProxyEnvDiagnostics
  path: {
    entries: string[]
    candidates: RuntimeCandidate[]
  }
}

export function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/** 比较两个 semver（仅主/次/修订号；忽略预发布后缀）。 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let index = 0; index < 3; index += 1) {
    const diff = (pa[index] ?? 0) - (pb[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

export function evaluateRuntimeCompatibility(
  name: RuntimeVersionInfo['name'],
  version: string,
): { compatible: boolean; reason?: string } {
  if (name !== 'bun') {
    return {
      compatible: false,
      reason: `评测 CLI 要求 ${EVAL_RUNTIME_REQUIREMENT.runtime} >= ${EVAL_RUNTIME_REQUIREMENT.minVersion}（当前运行时 ${name} ${version || 'UNKNOWN'}；将由入口自动切换到兼容 Bun）`,
    }
  }
  const parsed = parseSemver(version)
  if (!parsed) {
    return { compatible: false, reason: `无法解析 Bun 版本号：${version || 'UNKNOWN'}` }
  }
  if (compareSemver(version, EVAL_RUNTIME_REQUIREMENT.minVersion) < 0) {
    return {
      compatible: false,
      reason: `Bun ${version} < ${EVAL_RUNTIME_REQUIREMENT.minVersion}（${EVAL_RUNTIME_REQUIREMENT.reason}）`,
    }
  }
  return { compatible: true }
}

export function detectCurrentRuntime(
  versions: Record<string, string | undefined> = process.versions as unknown as Record<string, string | undefined>,
  execPath: string = process.execPath,
  argv0?: string,
): RuntimeVersionInfo {
  const bun = versions.bun
  if (typeof bun === 'string' && bun.length > 0) {
    return { name: 'bun', version: bun, execPath, ...(argv0 ? { argv0 } : {}) }
  }
  const node = versions.node
  if (typeof node === 'string' && node.length > 0) {
    return { name: 'node', version: node.replace(/^v/, ''), execPath, ...(argv0 ? { argv0 } : {}) }
  }
  return { name: 'unknown', version: '', execPath, ...(argv0 ? { argv0 } : {}) }
}

/** 在进程环境内为 localhost/127.0.0.1/::1 补充 NO_PROXY，避免本机 inspector/代理被外部代理劫持。 */
export function ensureLocalhostNoProxy(env: Record<string, string | undefined>): {
  changed: boolean
  value: string
} {
  const existing = [env.NO_PROXY, env.no_proxy].filter((item): item is string => Boolean(item && item.trim()))
  const parts: string[] = []
  const seen = new Set<string>()
  for (const item of existing.flatMap((entry) => entry.split(','))) {
    const host = item.trim()
    if (!host) continue
    const key = host.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    parts.push(host)
  }
  let changed = false
  for (const host of LOCAL_NO_PROXY_HOSTS) {
    if (!seen.has(host.toLowerCase())) {
      parts.push(host)
      seen.add(host.toLowerCase())
      changed = true
    }
  }
  const value = parts.join(',')
  if (env.NO_PROXY !== value || env.no_proxy !== value) changed = true
  env.NO_PROXY = value
  env.no_proxy = value
  return { changed, value }
}

export function describeProxyEnv(env: Record<string, string | undefined> = process.env): ProxyEnvDiagnostics {
  const noProxyParts = [env.NO_PROXY, env.no_proxy]
    .filter((item): item is string => Boolean(item))
    .flatMap((item) => item.split(','))
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  const missing = LOCAL_NO_PROXY_HOSTS.filter((host) => {
    const lower = host.toLowerCase()
    if (noProxyParts.includes(lower)) return false
    // NO_PROXY 中的通配或回环节点写法也覆盖本机。
    if (lower === '127.0.0.1' && (noProxyParts.includes('127.0.0.0/8') || noProxyParts.includes('*'))) return false
    if (lower === 'localhost' && (noProxyParts.includes('.localhost') || noProxyParts.includes('*'))) return false
    if (lower === '::1' && (noProxyParts.includes('::1/128') || noProxyParts.includes('*'))) return false
    return true
  })
  return {
    httpProxySet: Boolean(env.HTTP_PROXY || env.http_proxy),
    httpsProxySet: Boolean(env.HTTPS_PROXY || env.https_proxy),
    allProxySet: Boolean(env.ALL_PROXY || env.all_proxy),
    noProxySet: noProxyParts.length > 0,
    localhostBypassConfigured: missing.length === 0,
    localhostHostsMissing: missing,
  }
}

/** 默认探测可执行文件版本（失败返回 null，不抛错）。 */
export function probeExecutableVersion(executablePath: string): string | null {
  try {
    const result = spawnSync(executablePath, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, NO_COLOR: '1' },
    })
    if (result.error) return null
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const match = /\b(\d+\.\d+\.\d+)\b/.exec(output)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function isExecutableFile(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isFile()
  } catch {
    return false
  }
}

export interface RuntimeDiscoveryDeps {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  home?: string
  current?: RuntimeVersionInfo
  exists?: (path: string) => boolean
  isExecutable?: (path: string) => boolean
  probeVersion?: (path: string) => string | null
}

function bunExecutableName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'bun.exe' : 'bun'
}

/**
 * 发现本机可用的 Bun 候选（按 PATH 顺序 + 常见标准安装目录）。
 * 不依赖开发者项目路径；结果用于诊断与自动切换。
 */
export function collectRuntimeCandidates(deps: RuntimeDiscoveryDeps = {}): RuntimeCandidate[] {
  const env = deps.env ?? process.env
  const platform = deps.platform ?? process.platform
  const home = deps.home ?? homedir()
  const current = deps.current ?? detectCurrentRuntime()
  const exists = deps.exists ?? existsSync
  const isExecutable = deps.isExecutable ?? isExecutableFile
  const probe = deps.probeVersion ?? probeExecutableVersion
  const { delimiter, join, resolve } = platform === 'win32' ? win32 : posix
  const binName = bunExecutableName(platform)

  const raw: Array<{ path: string; source: RuntimeCandidate['source'] }> = []
  if (current.name === 'bun' && current.execPath) {
    raw.push({ path: current.execPath, source: 'current' })
  }
  const explicit = env.NIOMA_EVAL_BUN?.trim()
  if (explicit) raw.push({ path: explicit, source: 'NIOMA_EVAL_BUN' })
  const legacyExplicit = env.NIOMA_BUN_BINARY?.trim()
  if (legacyExplicit) raw.push({ path: legacyExplicit, source: 'NIOMA_BUN_BINARY' })
  for (const entry of (env.PATH ?? '').split(delimiter)) {
    const dir = entry.trim()
    if (!dir) continue
    raw.push({ path: join(dir, binName), source: 'PATH' })
  }
  // 常见标准安装位置（非项目/个人专属路径）。
  raw.push({ path: join(home, '.bun', 'bin', binName), source: 'standard-dir' })
  if (platform === 'darwin') {
    raw.push({ path: '/opt/homebrew/bin/bun', source: 'standard-dir' })
    raw.push({ path: '/usr/local/bin/bun', source: 'standard-dir' })
  } else if (platform === 'win32') {
    raw.push({ path: join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links', 'bun.exe'), source: 'standard-dir' })
  } else {
    raw.push({ path: '/usr/local/bin/bun', source: 'standard-dir' })
    raw.push({ path: '/usr/bin/bun', source: 'standard-dir' })
  }

  const seen = new Set<string>()
  const candidates: RuntimeCandidate[] = []
  for (const item of raw) {
    if (!item.path) continue
    const absolute = resolve(item.path)
    const key = safeRealpath(absolute)
    if (seen.has(key)) continue
    if (!exists(absolute) || !isExecutable(absolute)) continue
    seen.add(key)
    const version = probe(absolute)
    const compatibility = version
      ? evaluateRuntimeCompatibility('bun', version)
      : { compatible: false, reason: '无法探测 bun --version' }
    candidates.push({
      path: absolute,
      version,
      runtime: 'bun',
      compatible: compatibility.compatible,
      ...(compatibility.reason ? { reason: compatibility.reason } : {}),
      source: item.source,
    })
  }
  return candidates
}

export function findCompatibleBunCandidate(deps: RuntimeDiscoveryDeps = {}): RuntimeCandidate | null {
  return collectRuntimeCandidates(deps).find((item) => item.compatible) ?? null
}

export function findRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
}

function readJsonFile(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

export function readPackageVersion(repoRoot: string, packageName: string): string | null {
  const pkg = readJsonFile(join(repoRoot, 'node_modules', packageName, 'package.json'))
  return typeof pkg?.version === 'string' ? pkg.version : null
}

export function resolveElectronExecutable(repoRoot: string): string | null {
  const electronDir = join(repoRoot, 'node_modules', 'electron')
  const pathFile = join(electronDir, 'path.txt')
  try {
    if (!existsSync(pathFile)) return null
    const relative = readFileSync(pathFile, 'utf8').trim()
    if (!relative) return null
    const binary = resolve(electronDir, 'dist', relative)
    return existsSync(binary) ? binary : null
  } catch {
    return null
  }
}

export interface RuntimeDiagnosticsOptions {
  repoRoot?: string
  env?: Record<string, string | undefined>
  versions?: Record<string, string | undefined>
  execPath?: string
  argv0?: string
  candidates?: RuntimeCandidate[]
  platform?: NodeJS.Platform
  home?: string
}

export function collectEvalRuntimeDiagnostics(options: RuntimeDiagnosticsOptions = {}): EvalRuntimeDiagnostics {
  const repoRoot = options.repoRoot ?? findRepoRoot()
  const env = options.env ?? process.env
  const current = detectCurrentRuntime(options.versions, options.execPath, options.argv0)
  const compatibility = evaluateRuntimeCompatibility(current.name, current.version)
  let reexecutedFrom: { name: string; version: string; execPath: string } | undefined
  const rawReexecFrom = env.NIOMA_EVAL_REEXEC_FROM
  if (rawReexecFrom) {
    try {
      const parsed = JSON.parse(rawReexecFrom) as unknown
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>
        if (typeof record.name === 'string' && typeof record.version === 'string' && typeof record.execPath === 'string') {
          reexecutedFrom = { name: record.name, version: record.version, execPath: record.execPath }
        }
      }
    } catch {
      // 忽略非预期的环境变量内容，不打印其原文。
    }
  }
  const candidates =
    options.candidates ??
    collectRuntimeCandidates({
      env,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.home ? { home: options.home } : {}),
      current,
    })
  const electronVersion = readPackageVersion(repoRoot, 'electron')
  const playwrightVersion =
    readPackageVersion(repoRoot, 'playwright-core') ?? readPackageVersion(repoRoot, 'playwright')
  return {
    checkedAt: new Date().toISOString(),
    runtime: {
      name: current.name,
      version: current.version,
      execPath: current.execPath,
      ...(current.argv0 ? { argv0: current.argv0 } : {}),
      compatible: compatibility.compatible,
      requirement: EVAL_RUNTIME_REQUIREMENT,
      ...(compatibility.reason ? { reason: compatibility.reason } : {}),
      ...(options.versions?.node ? { nodeVersion: String(options.versions.node) } : {}),
      ...(options.versions?.bun ? { bunVersion: String(options.versions.bun) } : {}),
      ...(reexecutedFrom ? { reexecutedFrom } : {}),
    },
    electron: {
      version: electronVersion,
      packageVersion: electronVersion,
      executablePath: resolveElectronExecutable(repoRoot),
      launchEntry: 'apps/desktop/out/main/index.js',
      launchMethod: 'playwright._electron.launch',
    },
    playwright: { version: playwrightVersion },
    proxyEnv: describeProxyEnv(env),
    path: {
      entries: (env.PATH ?? '').split((options.platform ?? process.platform) === 'win32' ? ';' : ':').filter(Boolean),
      candidates,
    },
  }
}

/**
 * 评测入口统一运行时守卫：
 * - 当前 Bun >= 1.4.5：直接返回；
 * - 其他运行时：按 PATH/标准目录找到兼容 Bun 后重新执行当前脚本，并透传退出码；
 * - 找不到兼容 Bun 或在标记重入后仍不兼容：抛出带完整诊断的错误（不继续创建隔离资源）。
 */
export function ensureCompatibleRuntime(
  argv: readonly string[],
  deps: RuntimeDiscoveryDeps & { reexec?: boolean } = {},
): RuntimeVersionInfo {
  const env = deps.env ?? process.env
  // 本机服务与 inspector 不应被外部代理劫持；只影响当前进程及其子进程环境。
  ensureLocalhostNoProxy(env)
  const current = deps.current ?? detectCurrentRuntime(process.versions as unknown as Record<string, string | undefined>, process.execPath, process.argv[0])
  const compatibility = evaluateRuntimeCompatibility(current.name, current.version)
  if (compatibility.compatible) return current

  if (deps.reexec === false || env.NIOMA_EVAL_RUNTIME_REEXEC === '1') {
    const diagnostics = collectEvalRuntimeDiagnostics({
      env,
      ...(deps.platform ? { platform: deps.platform } : {}),
      ...(deps.home ? { home: deps.home } : {}),
    })
    throw new EvalRuntimeIncompatibleError(
      `评测运行时不兼容且无法再次切换：${current.name} ${current.version || 'UNKNOWN'}（要求 Bun >= ${EVAL_RUNTIME_REQUIREMENT.minVersion}；${EVAL_RUNTIME_REQUIREMENT.reason}）`,
      diagnostics,
    )
  }

  const candidate = findCompatibleBunCandidate({ ...deps, env, current })
  if (!candidate) {
    const diagnostics = collectEvalRuntimeDiagnostics({ env })
    throw new EvalRuntimeIncompatibleError(
      `未找到兼容的 Bun 运行时（当前 ${current.name} ${current.version || 'UNKNOWN'}，要求 Bun >= ${EVAL_RUNTIME_REQUIREMENT.minVersion}；${EVAL_RUNTIME_REQUIREMENT.reason}）`,
      diagnostics,
    )
  }

  const scriptPath = resolve(argv[1] ?? process.argv[1] ?? '')
  if (!scriptPath || !existsSync(scriptPath)) {
    throw new EvalRuntimeIncompatibleError(`无法定位评测入口脚本以切换到兼容运行时：${argv[1] ?? '(空)'}`, collectEvalRuntimeDiagnostics({ env }))
  }
  const nextEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') nextEnv[key] = value
  }
  nextEnv.NIOMA_EVAL_RUNTIME_REEXEC = '1'
  nextEnv.NIOMA_EVAL_BUN_BINARY = candidate.path
  nextEnv.NIOMA_EVAL_REEXEC_FROM = JSON.stringify({
    name: current.name,
    version: current.version,
    execPath: current.execPath,
  })
  console.error(
    `[round22] 运行时不兼容：${current.name} ${current.version || 'UNKNOWN'} → 切换到 ${candidate.path}（Bun ${candidate.version ?? 'UNKNOWN'}）`,
  )
  const result = spawnSync(candidate.path, [scriptPath, ...argv.slice(2)], {
    stdio: 'inherit',
    env: nextEnv,
  })
  if (result.error) {
    throw new EvalRuntimeIncompatibleError(
      `切换到兼容 Bun 失败：${result.error.message}`,
      collectEvalRuntimeDiagnostics({ env: nextEnv }),
    )
  }
  process.exit(result.status ?? (result.signal ? 1 : 0))
}

/** 评测子进程（验收器 bun 命令）统一使用的 Bun 可执行文件。 */
export function resolveEvalBunExecutable(options: { env?: Record<string, string | undefined>; current?: RuntimeVersionInfo } = {}): string {
  const env = options.env ?? process.env
  const current = options.current ?? detectCurrentRuntime()
  if (current.name === 'bun' && evaluateRuntimeCompatibility('bun', current.version).compatible) {
    return current.execPath
  }
  const explicit = [env.NIOMA_EVAL_BUN_BINARY, env.NIOMA_BUN_BINARY].filter((item): item is string => Boolean(item))
  for (const candidate of explicit) {
    if (!existsSync(candidate)) continue
    const version = probeExecutableVersion(candidate)
    if (version && evaluateRuntimeCompatibility('bun', version).compatible) return candidate
  }
  const found = findCompatibleBunCandidate({ env, current })
  if (found) return found.path
  return current.name === 'bun' ? current.execPath : 'bun'
}
