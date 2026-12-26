/**
 * 评测版本与构建产物可追溯性（第四轮 P1）。
 *
 * 第三轮真实报告里 `gitCommit` 是运行时 HEAD，而最终代码提交在其后，仅凭这个字段
 * 无法证明「实际跑的代码 = 最终提交」。这里补齐：
 * - Git 状态（HEAD / 分支 / 工作树是否脏 / 是否有 staged / 是否有未跟踪的评测相关源码）；
 * - 评测相关源码摘要（sha256，只算控制源，不含测试缓存、构建产物）；
 * - 实际 Electron 构建产物摘要（main / runtime / preload / renderer 关键产物 + 新鲜度）；
 * - 版本信息（Electron / Node / Bun / 平台 / 架构）与关键运行参数；
 * - 任务集版本（每个用例的 version 列表）与评测框架版本；
 * - 运行开始与结束时间。
 *
 * 不记录：完整 git diff、任何未提交源码内容、无关未跟踪文件路径。
 * 评测结果目录 / `.vitest` / `out` 等缓存不进入源码摘要。
 */

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

export const EVAL_FRAMEWORK_VERSION = '4'

export interface GitSnapshot {
  head: string
  branch: string | null
  /** 工作树存在未提交修改（含已 staged 或未 staged 的已跟踪文件变化）。 */
  dirty: boolean
  /** 存在已 staged 的变化。 */
  staged: boolean
  /** 未跟踪的评测相关源码（只列评测源码目录内的路径，不列无关文件）。 */
  untrackedEvalSources: string[]
}

export type GitRunner = (args: string[], cwd: string) => string

function defaultGitRunner(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

/** 哪些未跟踪路径算「评测相关源码」。 */
export function isEvalSourcePath(path: string): boolean {
  const normalized = path.replace(/\\/g, '/')
  return (
    normalized === 'scripts/agent-eval.ts' ||
    (normalized.startsWith('scripts/lib/agent-eval/') && normalized.endsWith('.ts'))
  )
}

export function parseGitPorcelain(snapshotOutput: string): {
  dirty: boolean
  staged: boolean
  untrackedEvalSources: string[]
} {
  let dirty = false
  let staged = false
  const untrackedEvalSources: string[] = []
  for (const rawLine of snapshotOutput.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (!line.trim()) continue
    const indexStatus = line[0] ?? ' '
    const worktreeStatus = line[1] ?? ' '
    const path = line.slice(3).trim()
    if (indexStatus === '?' && worktreeStatus === '?') {
      if (isEvalSourcePath(path)) untrackedEvalSources.push(path)
      continue
    }
    if (worktreeStatus !== ' ') dirty = true
    if (indexStatus !== ' ') {
      staged = true
      dirty = true
    }
  }
  return { dirty, staged, untrackedEvalSources: [...new Set(untrackedEvalSources)].sort() }
}

/** 读取 Git 版本信息（失败时返回 unknown，绝不抛错）。 */
export function readGitSnapshot(repoRoot: string, run: GitRunner = defaultGitRunner): GitSnapshot {
  try {
    const head = run(['rev-parse', '--short', 'HEAD'], repoRoot).trim() || 'unknown'
    let branch: string | null = null
    try {
      const name = run(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot).trim()
      branch = name && name !== 'HEAD' ? name : null
    } catch {
      branch = null
    }
    const porcelain = run(['status', '--porcelain'], repoRoot)
    return { head, branch, ...parseGitPorcelain(porcelain) }
  } catch {
    return { head: 'unknown', branch: null, dirty: false, staged: false, untrackedEvalSources: [] }
  }
}

function sha256(parts: string[]): string {
  const hash = createHash('sha256')
  for (const part of parts) hash.update(part)
  return hash.digest('hex')
}

function listFiles(root: string, filter: (path: string) => boolean): string[] {
  const out: string[] = []
  if (!existsSync(root)) return out
  const stack: string[] = [root]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry)
      let stat
      try {
        stat = statSync(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        if (entry === 'node_modules' || entry === '.git' || entry === '.vitest') continue
        stack.push(full)
      } else if (stat.isFile()) {
        const rel = relative(root, full).split(sep).join('/')
        if (filter(rel)) out.push(full)
      }
    }
  }
  return out.sort()
}

export interface EvalSourceDigest {
  digest: string
  fileCount: number
}

/** 评测相关源码摘要：脚本 + 评测库（不包含测试文件与缓存目录）。 */
export function computeEvalSourceDigest(repoRoot: string): EvalSourceDigest {
  const files = listFiles(resolve(repoRoot, 'scripts/lib/agent-eval'), (rel) => rel.endsWith('.ts') && !rel.endsWith('.test.ts'))
  const main = resolve(repoRoot, 'scripts/agent-eval.ts')
  const list = existsSync(main) ? [main, ...files] : files
  const parts: string[] = []
  for (const file of list) {
    parts.push(relative(repoRoot, file).split(sep).join('/'), '\0', readFileSync(file, 'utf8'), '\0')
  }
  return { digest: sha256(parts), fileCount: list.length }
}

export interface BuildDigest {
  digest: string | null
  /** 关键产物是否齐全。 */
  present: boolean
  /** 是否存在比构建产物更新的主进程 / 运行时 / 预加载 / 协议源码（即构建可能已过期）。 */
  stale: boolean
  staleReasons: string[]
  /** 仅包含产物相对路径，不含内容。 */
  artifactCount: number
}

const BUILD_ROOTS = ['apps/desktop/out/main', 'apps/desktop/out/preload', 'apps/desktop/out/renderer']
const SOURCE_ROOTS = [
  'apps/desktop/src/main',
  'apps/desktop/src/runtime',
  'apps/desktop/src/preload',
  'packages/protocol/src',
]

function newestMtime(files: readonly string[]): number {
  let newest = 0
  for (const file of files) {
    try {
      const mtime = statSync(file).mtimeMs
      if (mtime > newest) newest = mtime
    } catch {
      // 忽略读取失败。
    }
  }
  return newest
}

/**
 * 计算实际 Electron 构建产物的摘要与新鲜度。
 * 产物与源码时间比较只用于「明显过期」的提醒：任一源文件比全部产物都新即视为过期。
 */
export function computeBuildDigest(repoRoot: string): BuildDigest {
  const artifacts: string[] = []
  for (const root of BUILD_ROOTS) {
    artifacts.push(
      ...listFiles(resolve(repoRoot, root), (rel) => rel.endsWith('.js') || rel.endsWith('.html') || rel.endsWith('.css')),
    )
  }
  const critical = [
    resolve(repoRoot, 'apps/desktop/out/main/index.js'),
    resolve(repoRoot, 'apps/desktop/out/main/agent-runtime.js'),
    resolve(repoRoot, 'apps/desktop/out/preload/index.js'),
    resolve(repoRoot, 'apps/desktop/out/renderer/index.html'),
  ]
  const missing = critical.filter((file) => !existsSync(file))
  if (missing.length > 0) {
    return {
      digest: null,
      present: false,
      stale: true,
      staleReasons: missing.map((file) => `缺少构建产物：${relative(repoRoot, file).split(sep).join('/')}`),
      artifactCount: artifacts.length,
    }
  }
  const parts: string[] = []
  for (const file of artifacts) {
    parts.push(relative(repoRoot, file).split(sep).join('/'), '\0', String(statSync(file).size), '\0')
  }
  const digest = artifacts.length > 0 ? sha256(parts) : null

  const sourceFiles: string[] = []
  for (const root of SOURCE_ROOTS) {
    sourceFiles.push(...listFiles(resolve(repoRoot, root), (rel) => rel.endsWith('.ts') || rel.endsWith('.tsx')))
  }
  const newestSource = newestMtime(sourceFiles)
  const newestArtifact = newestMtime(artifacts)
  const stale = newestSource > newestArtifact
  const staleReasons = stale
    ? [`源码（最新修改 ${new Date(newestSource).toISOString()}）比构建产物（${new Date(newestArtifact).toISOString()}）更新，请先执行 bun run build`]
    : []
  return { digest, present: true, stale, staleReasons, artifactCount: artifacts.length }
}

export interface EvalVersionInfo {
  /** 评测框架版本。 */
  frameworkVersion: string
  /** 用例集合与各自版本（便于判断任务集是否变化）。 */
  caseVersions: Record<string, string>
  git: GitSnapshot
  evalSourceDigest: string
  evalSourceFileCount: number
  buildDigest: string | null
  buildPresent: boolean
  buildFresh: boolean
  buildStaleReasons: string[]
  buildArtifactCount: number
  electronVersion: string | null
  nodeVersion: string
  bunVersion: string | null
  platform: string
  arch: string
  startedAt: string
  finishedAt: string
  /** 关键运行参数（不含凭据 / 模型 API Key / 请求正文）。 */
  params: Record<string, string | number | boolean | string[] | null>
}

export interface VersionCollectInput {
  repoRoot: string
  startedAt: string
  finishedAt: string
  caseVersions: Record<string, string>
  params: Record<string, string | number | boolean | string[] | null>
}

function readElectronVersion(repoRoot: string): string | null {
  const candidates = [
    resolve(repoRoot, 'apps/desktop/node_modules/electron/package.json'),
    resolve(repoRoot, 'node_modules/electron/package.json'),
  ]
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }
      if (typeof parsed.version === 'string') return parsed.version
    } catch {
      // 继续尝试。
    }
  }
  return null
}

/** 汇总一次评测运行的版本信息（纯读取，不触发构建或提交）。 */
export function collectEvalVersionInfo(input: VersionCollectInput): EvalVersionInfo {
  const git = readGitSnapshot(input.repoRoot)
  const source = computeEvalSourceDigest(input.repoRoot)
  const build = computeBuildDigest(input.repoRoot)
  const bun = (process.versions as { bun?: string }).bun
  return {
    frameworkVersion: EVAL_FRAMEWORK_VERSION,
    caseVersions: input.caseVersions,
    git,
    evalSourceDigest: source.digest,
    evalSourceFileCount: source.fileCount,
    buildDigest: build.digest,
    buildPresent: build.present,
    buildFresh: !build.stale,
    buildStaleReasons: build.staleReasons,
    buildArtifactCount: build.artifactCount,
    electronVersion: readElectronVersion(input.repoRoot),
    nodeVersion: process.version,
    bunVersion: bun ? `bun ${bun}` : null,
    platform: process.platform,
    arch: process.arch,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    params: input.params,
  }
}
