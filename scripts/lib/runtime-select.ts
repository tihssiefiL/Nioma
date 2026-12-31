/**
 * 验证命令统一运行时选择与版本诊断（Round 22.2 第七阶段）。
 *
 * 背景：本机默认 `node` 可能是指向 /usr/local/bin/node（Node 14.21.2），
 * `bun run test` 在 PATH 命中该 `node` 时会把 vitest 的 shebang 交给 Node 14，
 * 因 `??=` 语法直接启动失败。这里不改全局 PATH、不写死个人机器路径、不修改依赖源码，
 * 而是按统一规则解析兼容运行时并用绝对路径执行工具：
 *
 * 1. Node 候选：`NIOMA_NODE_BINARY` → 当前 Node → PATH → 标准安装目录 / 版本管理器目录
 *    （Homebrew、/usr/local、fnm、nvm、asdf、volta、mise 等标准位置）。
 * 2. Node 兼容要求：>= 22.12.0（vitest 5 引擎要求）；优先 >= 26.14.0（项目 engines）。
 * 3. 若无兼容 Node，则回退到 Bun >= 1.4.5（可运行 vitest/tsc/Electron 夹具）。
 * 4. 所有被拒候选与原因保留在诊断中，排查时可直接看到 Node 14 被跳过的原因。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const VALIDATION_RUNTIME_REQUIREMENT = {
  nodeMinimum: '22.12.0',
  nodePreferred: '26.14.0',
  bunMinimum: '1.4.5',
  reason:
    'Vitest 5 要求 Node >= 22.12.0（且项目 engines 要求 >= 26.14.0）；Node 14 不支持 ??= 等语法。' +
    'Bun >= 1.4.5 可作为回退并兼容 Electron/Playwright inspector 握手。',
} as const

export type RuntimeKind = 'node' | 'bun'

export interface RuntimeCandidateDiagnostic {
  kind: RuntimeKind
  path: string
  version: string | null
  source: string
  compatible: boolean
  preferred?: boolean
  reason?: string
}

export interface RuntimeSelectionDiagnostics {
  generatedAt: string
  cwd: string
  repoRoot: string
  requirement: typeof VALIDATION_RUNTIME_REQUIREMENT
  current: { kind: RuntimeKind | 'unknown'; version: string; execPath: string }
  platform: string
  arch: string
  pathEntries: string[]
  candidates: RuntimeCandidateDiagnostic[]
  selected: RuntimeCandidateDiagnostic | null
  rejected: RuntimeCandidateDiagnostic[]
  electron: { executablePath: string | null; packageVersion: string | null }
}

export function parseVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let index = 0; index < 3; index += 1) {
    const diff = (pa[index] ?? 0) - (pb[index] ?? 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

export function satisfiesMinimum(version: string | null, minimum: string): boolean {
  if (!version) return false
  if (!parseVersion(version)) return false
  return compareVersions(version, minimum) >= 0
}

export function findRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../..')
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function probeVersion(executablePath: string): string | null {
  try {
    const result = spawnSync(executablePath, ['--version'], {
      encoding: 'utf8',
      timeout: 8000,
      env: { ...process.env, NO_COLOR: '1' },
    })
    if (result.error) return null
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    const match = /v?(\d+\.\d+\.\d+)/.exec(output)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

function currentRuntime(): { kind: RuntimeKind | 'unknown'; version: string; execPath: string } {
  const versions = process.versions as unknown as Record<string, string | undefined>
  if (typeof versions.bun === 'string' && versions.bun) {
    return { kind: 'bun', version: versions.bun, execPath: process.execPath }
  }
  if (typeof versions.node === 'string' && versions.node) {
    return { kind: 'node', version: versions.node.replace(/^v/, ''), execPath: process.execPath }
  }
  return { kind: 'unknown', version: '', execPath: process.execPath }
}

function standardExecutableDirs(kind: RuntimeKind, env: Record<string, string | undefined>): string[] {
  const home = env.HOME || env.USERPROFILE || homedir()
  const dirs: string[] = []
  const push = (dir: string | undefined): void => {
    if (dir && dir.trim()) dirs.push(resolve(dir))
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) push(entry)
  if (process.platform === 'darwin') {
    push('/opt/homebrew/bin')
    push('/usr/local/bin')
    push('/usr/bin')
    push('/bin')
  } else if (process.platform === 'win32') {
    if (env.LOCALAPPDATA) push(join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'))
    if (env.APPDATA) push(join(env.APPDATA, 'npm'))
  } else {
    push('/usr/local/bin')
    push('/usr/bin')
    push('/bin')
  }
  if (kind === 'bun') {
    push(join(home, '.bun', 'bin'))
  } else {
    // 标准 Node 版本管理器目录（只按通用安装位置扫描，不写死任何个人路径）。
    push(join(home, '.volta', 'bin'))
    push(join(home, '.local', 'share', 'mise', 'shims'))
    push(join(home, '.asdf', 'shims'))
    push(join(home, '.local', 'bin'))
    push(join(home, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'))
    push(join(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'))
  }
  return dirs
}

function scanVersionManagerNodeDirs(env: Record<string, string | undefined>): string[] {
  const home = env.HOME || env.USERPROFILE || homedir()
  const roots = [
    join(home, 'Library', 'Application Support', 'fnm', 'node-versions'),
    join(home, '.local', 'share', 'fnm', 'node-versions'),
    join(home, '.fnm', 'node-versions'),
    join(home, '.nvm', 'versions', 'node'),
    join(home, '.asdf', 'installs', 'nodejs'),
    join(home, '.local', 'share', 'mise', 'installs', 'node'),
    join(home, 'scoop', 'apps', 'nodejs'),
  ]
  const dirs: string[] = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries.sort().reverse()) {
      const base = join(root, entry)
      for (const candidate of [
        join(base, 'installation', 'bin'),
        join(base, 'bin'),
      ]) {
        if (existsSync(candidate)) dirs.push(candidate)
      }
    }
  }
  return dirs
}

export interface CollectRuntimeOptions {
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  home?: string
  probe?: (path: string) => string | null
}

/**
 * 收集 Node/Bun 运行时候选并标注兼容性。
 * 返回顺序按优先级排序（Node 优先，兼容版本从高到低；其次 Bun）。
 */
export function collectValidationRuntimeCandidates(
  options: CollectRuntimeOptions = {},
): RuntimeCandidateDiagnostic[] {
  const env = { ...process.env, ...(options.env ?? {}) }
  const probe = options.probe ?? probeVersion
  const current = currentRuntime()
  const exeName = (kind: RuntimeKind): string =>
    options.platform === 'win32' || process.platform === 'win32'
      ? kind === 'bun'
        ? 'bun.exe'
        : 'node.exe'
      : kind
  const raw: Array<{ kind: RuntimeKind; path: string; source: string }> = []

  // 显式覆盖（测试/排障可指定）
  if (env.NIOMA_NODE_BINARY) raw.push({ kind: 'node', path: resolve(env.NIOMA_NODE_BINARY), source: 'NIOMA_NODE_BINARY' })
  if (env.NIOMA_BUN_BINARY) raw.push({ kind: 'bun', path: resolve(env.NIOMA_BUN_BINARY), source: 'NIOMA_BUN_BINARY' })
  if (env.NIOMA_EVAL_BUN_BINARY && !env.NIOMA_BUN_BINARY) {
    raw.push({ kind: 'bun', path: resolve(env.NIOMA_EVAL_BUN_BINARY), source: 'NIOMA_EVAL_BUN_BINARY' })
  }
  if (current.kind === 'node' && current.execPath) raw.push({ kind: 'node', path: current.execPath, source: 'current' })
  if (current.kind === 'bun' && current.execPath) raw.push({ kind: 'bun', path: current.execPath, source: 'current' })

  for (const kind of ['node', 'bun'] as const) {
    const name = exeName(kind)
    for (const dir of standardExecutableDirs(kind, env)) {
      raw.push({ kind, path: join(dir, name), source: 'PATH/standard-dir' })
    }
  }
  for (const dir of scanVersionManagerNodeDirs(env)) {
    raw.push({ kind: 'node', path: join(dir, exeName('node')), source: 'version-manager-dir' })
  }

  const seen = new Set<string>()
  const candidates: RuntimeCandidateDiagnostic[] = []
  for (const item of raw) {
    if (!item.path) continue
    const absolute = resolve(item.path)
    const key = safeRealpath(absolute)
    if (seen.has(key)) continue
    if (!isFile(absolute)) continue
    seen.add(key)
    const version = probe(absolute)
    if (item.kind === 'node') {
      const compatible = satisfiesMinimum(version, VALIDATION_RUNTIME_REQUIREMENT.nodeMinimum)
      const preferred = satisfiesMinimum(version, VALIDATION_RUNTIME_REQUIREMENT.nodePreferred)
      candidates.push({
        kind: 'node',
        path: absolute,
        version,
        source: item.source,
        compatible,
        ...(preferred ? { preferred: true } : {}),
        ...(compatible
          ? {}
          : {
              reason: version
                ? `Node ${version} < ${VALIDATION_RUNTIME_REQUIREMENT.nodeMinimum}（不支持 ??= 等语法）`
                : '无法探测 node --version',
            }),
      })
    } else {
      const compatible = satisfiesMinimum(version, VALIDATION_RUNTIME_REQUIREMENT.bunMinimum)
      candidates.push({
        kind: 'bun',
        path: absolute,
        version,
        source: item.source,
        compatible,
        ...(compatible
          ? {}
          : {
              reason: version
                ? `Bun ${version} < ${VALIDATION_RUNTIME_REQUIREMENT.bunMinimum}（Electron inspector WebSocket 握手不兼容）`
                : '无法探测 bun --version',
            }),
      })
    }
  }

  const rank = (item: RuntimeCandidateDiagnostic): [number, number, string] => {
    // Node 优先；同为 Node 时优先项目 engines（>=26.14），再按版本降序。
    const kindRank = item.kind === 'node' ? 1 : 0
    const preferredRank = item.kind === 'node' && item.preferred ? 1 : 0
    return [kindRank, preferredRank, item.version ?? '0.0.0']
  }
  candidates.sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra[0] !== rb[0]) return rb[0] - ra[0]
    if (ra[1] !== rb[1]) return rb[1] - ra[1]
    return compareVersions(rb[2], ra[2])
  })
  return candidates
}

export function selectValidationRuntime(
  options: CollectRuntimeOptions = {},
): { selected: RuntimeCandidateDiagnostic | null; candidates: RuntimeCandidateDiagnostic[] } {
  const candidates = collectValidationRuntimeCandidates(options)
  const compatible = candidates.filter((item) => item.compatible)
  const selected = compatible[0] ?? null
  return { selected, candidates }
}

function resolveElectronInfo(repoRoot: string): { executablePath: string | null; packageVersion: string | null } {
  try {
    const pkgPath = join(repoRoot, 'node_modules', 'electron', 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string }
    const pathFile = join(repoRoot, 'node_modules', 'electron', 'path.txt')
    let executablePath: string | null = null
    if (existsSync(pathFile)) {
      const relative = readFileSync(pathFile, 'utf8').trim()
      if (relative) {
        const binary = resolve(repoRoot, 'node_modules', 'electron', 'dist', relative)
        if (existsSync(binary)) executablePath = binary
      }
    }
    return { executablePath, packageVersion: pkg.version ?? null }
  } catch {
    return { executablePath: null, packageVersion: null }
  }
}

export function collectValidationRuntimeDiagnostics(
  options: CollectRuntimeOptions & { repoRoot?: string; cwd?: string } = {},
): RuntimeSelectionDiagnostics {
  const env = { ...process.env, ...(options.env ?? {}) }
  const repoRoot = options.repoRoot ?? findRepoRoot()
  const { selected, candidates } = selectValidationRuntime({ ...options, env })
  const current = currentRuntime()
  return {
    generatedAt: new Date().toISOString(),
    cwd: options.cwd ?? process.cwd(),
    repoRoot,
    requirement: VALIDATION_RUNTIME_REQUIREMENT,
    current,
    platform: process.platform,
    arch: process.arch,
    pathEntries: (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean),
    candidates,
    selected,
    rejected: candidates.filter((item) => !item.compatible),
    electron: resolveElectronInfo(repoRoot),
  }
}

export interface ToolEntrypoint {
  id: 'vitest' | 'tsc' | 'electron-vite' | 'bun-script'
  scriptPath?: string
  args: string[]
}

/** 把工具名解析为 node_modules 内真实入口脚本路径（避免依赖 .bin shebang 的 node 解析）。 */
export function resolveToolEntrypoint(
  tool: string,
  args: string[],
  repoRoot = findRepoRoot(),
): ToolEntrypoint {
  if (tool === 'vitest') {
    return { id: 'vitest', scriptPath: join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), args }
  }
  if (tool === 'tsc') {
    return { id: 'tsc', scriptPath: join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc'), args }
  }
  if (tool === 'electron-vite') {
    return {
      id: 'electron-vite',
      scriptPath: join(repoRoot, 'node_modules', 'electron-vite', 'bin', 'electron-vite.js'),
      args,
    }
  }
  if (tool === 'bun-script') {
    return { id: 'bun-script', scriptPath: resolve(args[0] ?? ''), args: args.slice(1) }
  }
  throw new Error(`未知工具：${tool}（支持 vitest / tsc / electron-vite / bun-script）`)
}
