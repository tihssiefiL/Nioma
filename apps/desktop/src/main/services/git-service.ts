import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { validateSplit } from './git-split'
import { closeSync, existsSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, rmdirSync, statSync } from 'node:fs'
import { isAbsolute, join, posix, relative, sep } from 'node:path'
import { describeError, GIT_FETCH_ARGS, GIT_PULL_FLAGS, gitStatusArgs } from '@nioma/protocol'
import type {
  GitBranch,
  GitBranches,
  GitChangeCounts,
  GitCheckoutInput,
  GitCommandResult,
  GitCommitDetail,
  GitCommitFile,
  GitCommitInput,
  GitFileChange,
  GitFileDiff,
  GitHunkInput,
  GitFileState,
  GitLogEntry,
  GitSplitPlan,
  GitOperation,
  GitPreferences,
  GitPullInput,
  GitPullStrategy,
  GitPushInput,
  GitRemote,
  GitRepoState,
  GitStatus,
} from '@nioma/protocol'

/** 单次命令保留的输出上限：足够看清报错，又不会把渲染层拖住。 */
const MAX_COMMAND_OUTPUT = 200_000
/** 一次 diff 的最大字符数；更大的文件只给摘要。 */
const MAX_PATCH_CHARS = 400_000
/** 未跟踪文件合成 diff 时读取的最大字节数。 */
const MAX_UNTRACKED_BYTES = 256_000
/** 历史条目上限。 */
const LOG_LIMIT = 60
const LOCAL_TIMEOUT_MS = 30_000
const NETWORK_TIMEOUT_MS = 120_000

function preferredRemote(names: string[]): string | undefined {
  return names.includes('origin') ? 'origin' : names[0]
}

export interface GitRunResult {
  code: number
  stdout: string
  stderr: string
  timedOut: boolean
}

interface RunOptions {
  indexFile?: string
  timeoutMs?: number
  /** 写进子进程 stdin 的内容（提交信息用 `-F -`）。 */
  input?: string
}

/** 子进程报告「找不到可执行文件」；由 runGit 换下一个候选路径重试。 */
class GitBinaryMissing extends Error {}

/**
 * git 可执行文件候选。
 *
 * 从 Finder / Dock 启动的 Electron 只继承最小 PATH，Homebrew 或自定义安装的
 * git 常常不在里面。先试 PATH 上的 `git`（终端用户的常规情况），找不到再试
 * 常见绝对路径；成功一次就记住，后续命令不再逐个探测。
 */
let cachedGitBinary: string | null = null

function gitCandidates(): string[] {
  if (cachedGitBinary) return [cachedGitBinary]
  const absolute: string[] = []
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
    absolute.push(join(programFiles, 'Git', 'cmd', 'git.exe'))
    absolute.push(join('C:\\Program Files (x86)', 'Git', 'cmd', 'git.exe'))
  } else {
    absolute.push('/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git', '/bin/git')
  }
  return ['git', ...absolute.filter((candidate) => existsSync(candidate))]
}

/**
 * 跑一次 git。
 *
 * 关键约束：
 * - 不经过 shell，参数是数组，渲染层传来的分支名/路径没法变成额外的命令；
 * - 关掉所有交互式凭据提示（终端、askpass、SSH batch mode），否则主进程会挂住；
 * - 固定 `LC_ALL=C`，让 porcelain 输出不受用户环境语言影响；
 * - `core.quotepath=false`，中文路径在 diff 里保持原样。
 */
export async function runGit(cwd: string, args: string[], options: RunOptions = {}): Promise<GitRunResult> {
  let lastMissing: GitBinaryMissing | null = null
  for (const binary of gitCandidates()) {
    try {
      const result = await runGitOnce(binary, cwd, args, options)
      if (binary !== 'git') cachedGitBinary = binary
      return result
    } catch (error) {
      if (error instanceof GitBinaryMissing) {
        lastMissing = error
        continue
      }
      throw error
    }
  }
  throw new Error(describeError('GIT_NOT_INSTALLED', lastMissing ? '常见安装路径也没有找到' : undefined))
}

function runGitOnce(
  binary: string,
  cwd: string,
  args: string[],
  options: RunOptions,
): Promise<GitRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, ['-c', 'core.quotepath=false', ...args], {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
        GIT_TERMINAL_PROMPT: '0',
        GIT_ASKPASS: '',
        SSH_ASKPASS: '',
        GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -oBatchMode=yes',
        GIT_EDITOR: 'true',
        GIT_PAGER: 'cat',
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C',
        LANG: 'C',
      },
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, options.timeoutMs ?? LOCAL_TIMEOUT_MS)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_COMMAND_OUTPUT) stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_COMMAND_OUTPUT) stderr += chunk
    })
    child.once('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout)
      if (error.code === 'ENOENT') {
        reject(new GitBinaryMissing(binary))
        return
      }
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timeout)
      resolve({ code: code ?? 1, stdout, stderr, timedOut })
    })

    // git apply 可能在读完 stdin 之前拒绝补丁，错误由退出码和 stderr 报告。
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    if (options.input !== undefined) child.stdin.end(options.input)
    else child.stdin.end()
  })
}

/** 取第一行可读输出；git 的报错常常先说一句有用的，后面全是建议。 */
function firstLines(text: string, limit = 3): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, limit)
    .join(' ')
}

const GIT_REMEDIES: [RegExp, string][] = [
  [/would be overwritten|would overwrite/i, '本地改动可能被覆盖，请先提交或贮藏后重试'],
  [/non-fast-forward|fetch first/i, '请先获取远端更新，核对分支差异并拉取后重试'],
  [/not possible to fast-forward/i, '本地与远端已分叉，请核对历史并选择合并或变基'],
  [/already checked out|used by worktree/i, '该分支正在另一工作区使用，请到工作区验收页查看'],
  [/is a merge but no -m option/i, '这是合并提交，请先在终端指定主线父提交再操作'],
  [/already exists/i, '名称已经存在，请换一个名称或使用已有项目'],
  [/unable to auto-detect email|author identity unknown/i, '请在 Git 中设置提交者姓名和邮箱'],
  [/authentication failed|permission denied/i, '请检查仓库权限并在终端完成 Git 登录'],
  [/could not resolve host|failed to connect/i, '请检查远端地址与网络连接'],
  [/index\.lock/i, '请确认其他 Git 操作是否仍在执行，结束后再试'],
  [/no such path|no such file in/i, '该版本中没有这个路径，请刷新文件列表或查看其他版本'],
]

export function fail(result: GitRunResult, code: 'GIT_COMMAND_FAILED' | 'GIT_NETWORK' = 'GIT_COMMAND_FAILED'): never {
  const detail = result.timedOut
    ? '命令超时'
    : firstLines(result.stderr || result.stdout) || `退出码 ${result.code}`
  const remedy = GIT_REMEDIES.find(([pattern]) => pattern.test(detail))?.[1]
  throw new Error(describeError(code, remedy ? remedy + '。' + detail : detail))
}

function networkFailure(result: GitRunResult): never {
  const text = `${result.stderr}\n${result.stdout}`
  const networkish =
    /could not resolve host|failed to connect|connection (refused|timed out)|authentication failed|permission denied|no such remote|repository not found|couldn't find remote ref|unable to access/i.test(
      text,
    )
  return fail(result, networkish ? 'GIT_NETWORK' : 'GIT_COMMAND_FAILED')
}

/** 渲染层只给项目内相对路径；绝对路径与 `..` 一律拒绝。 */
export function assertSafeRepoPath(path: string): string {
  if (typeof path !== 'string' || path.length === 0) throw new Error('路径不能为空')
  if (path.includes('\0')) throw new Error('路径包含非法字符')
  // 统一成 posix 分隔符再规范化：Windows 风格的反斜杠与 `a/../b` 都要能被看穿。
  if (/^[A-Za-z]:[\\/]/.test(path) || isAbsolute(path)) throw new Error('只接受项目内相对路径')
  const normalized = posix.normalize(path.replace(/\\/g, '/'))
  if (normalized === '..' || normalized.startsWith('../') || normalized === '/') {
    throw new Error('路径不能离开项目目录')
  }
  return normalized.replace(/^\.\//, '')
}

/**
 * 分支名只做保守校验：拒绝以 `-` 开头（会被 git 当成选项）和危险字符，
 * 真正的合法性交给 `git check-ref-format`。
 */
export function assertSafeBranchName(name: string): string {
  if (typeof name !== 'string' || !name.trim()) throw new Error('分支名不能为空')
  if (name.startsWith('-') || /[\s~^:?*[\\\0]/.test(name) || name.includes('..')) {
    throw new Error('分支名不合法')
  }
  return name.trim()
}

export function mapState(index: string, worktree: string): GitFileState {
  if (index === 'U' || worktree === 'U' || (index === 'A' && worktree === 'A') || (index === 'D' && worktree === 'D')) {
    return 'conflicted'
  }
  const code = worktree !== '.' && worktree !== '?' ? worktree : index
  switch (code) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'typechange'
    default:
      return 'modified'
  }
}

export interface ParsedStatus {
  branch?: string
  upstream?: string
  detached: boolean
  ahead: number
  behind: number
  files: GitFileChange[]
}

/**
 * 解析 `git status --porcelain=v2 -z --branch`。
 *
 * 逐 NUL 切分；`2`（重命名/复制）记录后面还跟着一个 NUL，下一个片段是原路径，
 * 必须一起吃掉，否则其后所有记录都会错位。
 */
export function parseStatusOutput(output: string): ParsedStatus {
  const tokens = output.split('\0')
  const files: GitFileChange[] = []
  let branch: string | undefined
  let upstream: string | undefined
  let detached = false
  let ahead = 0
  let behind = 0

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token) continue

    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.head ')) {
        const head = token.slice('# branch.head '.length)
        if (head === '(detached)') detached = true
        else branch = head
      } else if (token.startsWith('# branch.upstream ')) {
        upstream = token.slice('# branch.upstream '.length)
      } else if (token.startsWith('# branch.ab ')) {
        const match = /^\+(\d+) -(\d+)$/.exec(token.slice('# branch.ab '.length))
        if (match) {
          ahead = Number(match[1] ?? 0)
          behind = Number(match[2] ?? 0)
        }
      }
      continue
    }

    const kind = token.slice(0, 2)
    if (kind === '1 ') {
      const parts = token.split(' ')
      const xy = parts[1] ?? '..'
      const x = xy.charAt(0) || '.'
      const y = xy.charAt(1) || '.'
      const path = parts.slice(8).join(' ')
      if (!path) continue
      files.push({
        path,
        index: x === '.' ? '' : x,
        worktree: y === '.' ? '' : y,
        state: mapState(x, y),
        staged: x !== '.',
        unstaged: y !== '.',
      })
      continue
    }

    if (kind === '2 ') {
      const parts = token.split(' ')
      const xy = parts[1] ?? '..'
      const x = xy.charAt(0) || '.'
      const y = xy.charAt(1) || '.'
      const path = parts.slice(9).join(' ')
      const origPath = tokens[index + 1]
      if (origPath !== undefined) index += 1
      if (!path) continue
      files.push({
        path,
        ...(origPath ? { origPath } : {}),
        index: x === '.' ? '' : x,
        worktree: y === '.' ? '' : y,
        state: mapState(x, y),
        staged: x !== '.',
        unstaged: y !== '.',
      })
      continue
    }

    if (kind === 'u ') {
      const parts = token.split(' ')
      const xy = parts[1] ?? 'UU'
      const path = parts.slice(10).join(' ')
      if (!path) continue
      files.push({
        path,
        index: xy.charAt(0) || 'U',
        worktree: xy.charAt(1) || 'U',
        state: 'conflicted',
        staged: false,
        unstaged: true,
      })
      continue
    }

    if (kind === '? ') {
      const path = token.slice(2)
      if (!path) continue
      files.push({
        path,
        index: '',
        worktree: '?',
        state: 'untracked',
        staged: false,
        unstaged: true,
      })
    }
  }

  return { branch, upstream, detached, ahead, behind, files }
}

export function countChanges(files: GitFileChange[]): GitChangeCounts {
  return {
    staged: files.filter((file) => file.staged).length,
    unstaged: files.filter((file) => file.unstaged && file.state !== 'untracked' && file.state !== 'conflicted').length,
    untracked: files.filter((file) => file.state === 'untracked').length,
    conflicted: files.filter((file) => file.state === 'conflicted').length,
  }
}

/** 统计补丁里的增删行；`+++` / `---` 文件头不算。 */
export function summarizePatch(patch: string): { additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    else if (line.startsWith('-')) deletions += 1
  }
  return { additions, deletions }
}

/** 解析 `for-each-ref` 输出；字段用 0x1f 分隔，避免标题里出现相同字符。 */
export function parseBranchOutput(output: string): GitBranch[] {
  const branches: GitBranch[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const [name, head, upstream, subject, date, hash] = line.split('\x1f')
    if (!name) continue
    const at = date && Number.isFinite(Number(date)) ? Number(date) * 1000 : undefined
    branches.push({
      name,
      current: head === '*',
      ...(hash ? { hash } : {}),
      ...(upstream ? { upstream } : {}),
      ...(subject ? { subject } : {}),
      ...(at !== undefined ? { at } : {}),
    })
  }
  return branches
}

/** 解析 `git log` 的一行式输出。 */
export function parseLogOutput(output: string): GitLogEntry[] {
  const entries: GitLogEntry[] = []
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    const [hash, short, subject, author, email, iso, refs, parents] = line.split('\x1f')
    if (!hash) continue
    const at = iso ? Date.parse(iso) : Number.NaN
    entries.push({
      hash,
      parents: parents?.trim().split(/\s+/).filter(Boolean) ?? [],
      short: short ?? hash.slice(0, 7),
      subject: subject ?? '',
      author: author ?? '',
      email: email ?? '',
      at: Number.isFinite(at) ? at : 0,
      refs: (refs ?? '')
        .split(',')
        .map((ref) => ref.trim())
        .filter(Boolean),
    })
  }
  return entries
}

function isBinaryPatch(patch: string): boolean {
  return /^Binary files .* differ$/m.test(patch) || patch.includes('GIT binary patch')
}

function truncatePatch(patch: string): { patch: string; truncated: boolean } {
  if (patch.length <= MAX_PATCH_CHARS) return { patch, truncated: false }
  return { patch: `${patch.slice(0, MAX_PATCH_CHARS)}\n…（diff 过长，已截断）`, truncated: true }
}

/** 看起来是二进制的内容：含 NUL 字节。 */
function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000)
  return sample.includes(0)
}

/** 只读文件头部至多 maxBytes 字节，避免未跟踪大文件整份读入内存。 */
function readPrefixSync(path: string, maxBytes: number): Buffer {
  if (maxBytes <= 0) return Buffer.alloc(0)
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(maxBytes)
    let offset = 0
    while (offset < maxBytes) {
      const count = readSync(fd, buffer, offset, maxBytes - offset, null)
      if (count <= 0) break
      offset += count
    }
    return offset === maxBytes ? buffer : buffer.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

/** 字节截断可能落在 UTF-8 多字节字符中间：丢弃尾部不完整序列。 */
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  if (buffer.length === 0) return buffer
  let lead = buffer.length - 1
  let continuation = 0
  while (lead >= 0 && continuation < 3 && (buffer[lead]! & 0xc0) === 0x80) {
    lead -= 1
    continuation += 1
  }
  if (lead < 0) return buffer
  const byte = buffer[lead]!
  const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1
  return buffer.length - lead < expected ? buffer.subarray(0, lead) : buffer
}

// 只拆分普通文件的单文件文本补丁，避免把模式、重命名或创建/删除语义带进单段。
function textHunks(patch: string): string[] | null {
  if (patch.includes('\uFFFD') || patch.includes('\0')) return null
  const [header, ...parts] = patch.split(/(?=^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/m)
  if (!header || !parts.length || !/^diff --git [^\n]+\nindex [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)\n--- [^\n]+\n\+\+\+ [^\n]+\n$/.test(header)) return null
  if (parts.some((part) => /^diff --git /m.test(part))) return null
  return parts.map((part) => header + part)
}

/**
 * 项目 Git 服务。
 *
 * 每个方法都接收项目根绝对路径（由 IPC 层从项目记录里取），命令的 cwd 始终是
 * 项目根：porcelain 路径因此也相对项目根，面板不需要做二次换算。
 */
export class GitService {
  async isWorkTree(directory: string): Promise<boolean> {
    const result = await runGit(directory, ['rev-parse', '--is-inside-work-tree'])
    return result.code === 0 && result.stdout.trim() === 'true'
  }

  /** 判断项目是否在仓库里，并尽量给出仓库根。 */
  async inspect(projectRoot: string): Promise<GitRepoState> {
    return (await this.status(projectRoot)).repo
  }

  async status(projectRoot: string): Promise<GitStatus> {
    const top = await runGit(projectRoot, ['rev-parse', '--show-toplevel'])
    const root = top.stdout.trim()
    if (top.code !== 0) {
      return {
        repo: { isRepo: false, detached: false, ahead: 0, behind: 0, hasRemote: false },
        files: [],
        counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
        clean: true,
      }
    }

    const prefix = await this.projectPrefix(projectRoot)
    const parsed = await this.readStatus(projectRoot, prefix)
    const remotes = await runGit(projectRoot, ['remote'])
    const names = remotes.code === 0 ? remotes.stdout.trim().split(/\r?\n/).filter(Boolean) : []
    const pushRemote = preferredRemote(names)
    return {
      repo: {
        ...parsed.repo,
        ...(root ? { root } : {}),
        hasRemote: !!pushRemote,
        ...(pushRemote ? { pushRemote } : {}),
        ...(prefix ? { scoped: true } : {}),
      },
      files: parsed.files,
      counts: countChanges(parsed.files),
      clean: parsed.files.length === 0,
    }
  }

  private async projectPrefix(projectRoot: string): Promise<string> {
    const result = await runGit(projectRoot, ['rev-parse', '--show-prefix'])
    if (result.code !== 0) fail(result)
    return result.stdout.replace(/\r?\n$/, '')
  }

  // commit 总是提交整个索引。项目只覆盖子目录时，不能顺带提交面板看不到的文件。
  private async checkIndexScope(projectRoot: string): Promise<void> {
    const prefix = await this.projectPrefix(projectRoot)
    if (!prefix) return
    const result = await runGit(projectRoot, [
      'diff', '--cached', '--quiet', '--', ':(top,glob)**', ':(exclude,literal).',
    ])
    if (result.code === 1) {
      throw new Error(describeError('GIT_COMMAND_FAILED', '项目目录外还有已暂存的改动，请从仓库根目录审阅后提交'))
    }
    if (result.code !== 0) fail(result)
  }

  private async readStatus(
    projectRoot: string,
    prefix = '',
  ): Promise<{ repo: GitRepoState; files: GitFileChange[] }> {
    const result = await runGit(projectRoot, gitStatusArgs(!!prefix))
    if (result.code !== 0) fail(result)
    const parsed = parseStatusOutput(result.stdout)
    // porcelain v2 始终输出相对于仓库根的路径，面板与文件命令使用项目相对路径。
    if (prefix) {
      parsed.files = parsed.files.filter((file) => file.path.startsWith(prefix)).map((file) => ({
        ...file,
        path: file.path.slice(prefix.length),
        origPath: file.origPath?.startsWith(prefix) ? file.origPath.slice(prefix.length) : undefined,
      }))
    }
    const operation = await this.readOperation(projectRoot)
    return {
      repo: {
        isRepo: true,
        ...(parsed.branch ? { branch: parsed.branch } : {}),
        detached: parsed.detached,
        ...(parsed.upstream ? { upstream: parsed.upstream } : {}),
        ahead: parsed.ahead,
        behind: parsed.behind,
        hasRemote: false,
        ...(operation ? { operation } : {}),
      },
      files: parsed.files,
    }
  }

  private async readOperation(projectRoot: string): Promise<GitOperation | undefined> {
    const gitDir = await runGit(projectRoot, ['rev-parse', '--git-dir'])
    if (gitDir.code !== 0) return undefined
    const dir = gitDir.stdout.trim()
    if (!dir) return undefined
    const absolute = isAbsolute(dir) ? dir : join(projectRoot, dir)
    const probes: Array<[GitOperation, string[]]> = [
      ['merge', ['MERGE_HEAD']],
      ['rebase', ['rebase-merge', 'rebase-apply']],
      ['cherry-pick', ['CHERRY_PICK_HEAD']],
      ['revert', ['REVERT_HEAD']],
      ['bisect', ['BISECT_LOG']],
    ]
    for (const [operation, names] of probes) {
      if (names.some((name) => existsSync(join(absolute, name)))) return operation
    }
    return undefined
  }

  async diff(projectRoot: string, rawPath: string, staged: boolean): Promise<GitFileDiff> {
    const path = assertSafeRepoPath(rawPath)
    const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--patch',
      '--src-prefix=a/', '--dst-prefix=b/', '--no-relative', '--unified=3']
    if (staged) args.push('--cached')
    args.push('--', ':(literal)' + path)
    const result = await runGit(projectRoot, args)
    if (result.code !== 0) fail(result)

    if (result.stdout.trim()) {
      const summary = summarizePatch(result.stdout)
      const cut = truncatePatch(result.stdout)
      const truncated = cut.truncated || result.stdout.length >= MAX_COMMAND_OUTPUT
      const revision = !truncated && textHunks(cut.patch)
        ? createHash('sha256').update(JSON.stringify([path, staged, cut.patch])).digest('hex')
        : undefined
      return {
        revision,
        path,
        staged,
        patch: cut.patch,
        truncated,
        binary: isBinaryPatch(result.stdout),
        ...summary,
      }
    }

    // 未跟踪文件没有 diff：直接按「新增文件」合成一份，先保证看得见内容。
    if (!staged && (await this.isUntracked(projectRoot, path))) {
      return this.synthesizeUntracked(projectRoot, path)
    }

    return { path, staged, patch: '', truncated: false, binary: false, additions: 0, deletions: 0 }
  }

  async applyHunk(projectRoot: string, input: GitHunkInput): Promise<GitCommandResult> {
    const { action, index } = input
    const current = await this.diff(projectRoot, input.path, action === 'unstage')
    if (!current.revision || current.revision !== input.revision) throw new Error(describeError('GIT_STALE_DIFF'))
    const patch = textHunks(current.patch)?.[index]
    if (!patch) throw new Error(describeError('GIT_HUNK_UNSUPPORTED'))
    const args = ['apply', '--whitespace=nowarn']
    if (action !== 'discard') args.push('--cached')
    if (action !== 'stage') args.push('--reverse')
    const result = await runGit(projectRoot, args, { input: patch })
    if (result.code !== 0) fail(result)
    const labels = { stage: '已暂存此段', unstage: '已取消暂存此段', discard: '已丢弃此段' }
    return { ok: true, output: result.stdout, message: labels[action] }
  }

  private async isUntracked(projectRoot: string, path: string): Promise<boolean> {
    const tracked = await runGit(projectRoot, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path])
    if (tracked.code === 0) return false
    try {
      return statSync(join(projectRoot, path)).isFile()
    } catch {
      return false
    }
  }

  private synthesizeUntracked(projectRoot: string, path: string): GitFileDiff {
    const absolute = join(projectRoot, path)
    let buffer: Buffer
    let truncated: boolean
    try {
      const stat = statSync(absolute)
      truncated = stat.size > MAX_UNTRACKED_BYTES
      buffer = readPrefixSync(absolute, Math.min(stat.size, MAX_UNTRACKED_BYTES))
    } catch {
      return { path, staged: false, patch: '', truncated: false, binary: false, additions: 0, deletions: 0 }
    }
    if (looksBinary(buffer)) {
      return {
        path,
        staged: false,
        patch: `Binary file ${path} (未跟踪)\n`,
        truncated: false,
        binary: true,
        additions: 0,
        deletions: 0,
      }
    }
    const text = (truncated ? trimIncompleteUtf8Tail(buffer) : buffer).toString('utf8')
    const lines = text.split('\n')
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const body = lines.map((line) => `+${line}`).join('\n')
    const patch = [
      `diff --git a/${path} b/${path}`,
      'new file mode 100644',
      '--- /dev/null',
      `+++ b/${path}`,
      `@@ -0,0 +1,${lines.length} @@`,
      body,
      ...(truncated ? ['…（文件过大，只显示前 256 KB）'] : []),
    ].join('\n')
    return {
      path,
      staged: false,
      patch,
      truncated,
      binary: false,
      additions: lines.length,
      deletions: 0,
    }
  }

  /**
   * 取一段合并后的补丁，供提交信息生成使用。
   *
   * 与逐文件 `diff` 分开：生成信息只关心整体改了什么，一次命令比 N 次便宜，
   * 也不需要渲染层逐个文件点开。上限比面板展示更小，避免提示词被大文件吃掉。
   */
  async combinedPatch(
    projectRoot: string,
    staged: boolean,
    maxChars = 60_000,
  ): Promise<{ patch: string; truncated: boolean }> {
    const args = ['diff', '--no-color', '--no-ext-diff', '--patch']
    if (staged) args.push('--cached')
    else if (await this.hasCommits(projectRoot)) args.push('HEAD')
    else {
      // 首次提交没有 HEAD，使用当前仓库对象格式对应的空树。
      const empty = await runGit(projectRoot, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })
      if (empty.code !== 0) fail(empty)
      args.push(empty.stdout.trim())
    }
    args.push('--', '.')
    const result = await runGit(projectRoot, args)
    if (result.code !== 0) fail(result)
    if (result.stdout.length <= maxChars) return { patch: result.stdout, truncated: false }
    return {
      patch: `${result.stdout.slice(0, maxChars)}\n…（diff 过长，已截断）`,
      truncated: true,
    }
  }

  async stage(projectRoot: string, rawPaths: string[]): Promise<GitCommandResult> {
    const paths = rawPaths.map(assertSafeRepoPath)
    const result = await runGit(projectRoot, ['--literal-pathspecs', 'add', '--', ...paths])
    if (result.code !== 0) fail(result)
    return { ok: true, output: result.stdout, message: `已暂存 ${paths.length} 个文件` }
  }

  async unstage(projectRoot: string, rawPaths: string[]): Promise<GitCommandResult> {
    const paths = rawPaths.map(assertSafeRepoPath)
    let result = await runGit(projectRoot, ['--literal-pathspecs', 'restore', '--staged', '--', ...paths])
    if (result.code !== 0 && !(await this.hasCommits(projectRoot))) {
      // 还没有任何提交时没有 HEAD 可恢复，只能把索引条目删掉。
      result = await runGit(projectRoot, ['--literal-pathspecs', 'rm', '-r', '--cached', '--ignore-unmatch', '--', ...paths])
    }
    if (result.code !== 0) fail(result)
    return { ok: true, output: result.stdout, message: `已取消暂存 ${paths.length} 个文件` }
  }

  async stageAll(projectRoot: string): Promise<GitCommandResult> {
    // 限定 `.`：项目是外层仓库的子目录时，不要把仓库里其它目录的改动一起暂存。
    const result = await runGit(projectRoot, ['add', '-A', '--', '.'])
    if (result.code !== 0) fail(result)
    return { ok: true, output: result.stdout, message: '已暂存全部改动' }
  }

  async unstageAll(projectRoot: string): Promise<GitCommandResult> {
    let result = await runGit(projectRoot, ['restore', '--staged', '.'])
    if (result.code !== 0 && !(await this.hasCommits(projectRoot))) {
      result = await runGit(projectRoot, ['rm', '-r', '--cached', '--ignore-unmatch', '.'])
    }
    if (result.code !== 0) fail(result)
    return { ok: true, output: result.stdout, message: '已取消全部暂存' }
  }

  /** 丢弃一个文件的工作区改动；未跟踪文件直接从磁盘删除（界面负责确认）。 */
  async discard(projectRoot: string, rawPath: string): Promise<GitCommandResult> {
    const path = assertSafeRepoPath(rawPath)
    const untracked = await this.isUntracked(projectRoot, path)
    const result = untracked
      ? await runGit(projectRoot, ['--literal-pathspecs', 'clean', '-f', '-d', '--', path])
      : await runGit(projectRoot, ['--literal-pathspecs', 'restore', '--', path])
    if (result.code !== 0) fail(result)
    return { ok: true, output: result.stdout, message: untracked ? `已删除 ${path}` : `已还原 ${path}` }
  }

  async commit(
    projectRoot: string,
    input: GitCommitInput,
    prefs: GitPreferences,
  ): Promise<GitCommandResult> {
    const message = input.message.trim()
    if (!message) throw new Error(describeError('GIT_EMPTY_MESSAGE'))
    if (input.amend && !(await this.hasCommits(projectRoot))) {
      throw new Error(describeError('GIT_COMMAND_FAILED', '还没有提交可以修补'))
    }

    await this.checkIndexScope(projectRoot)
    if (input.stageAll === true) {
      const staged = await runGit(projectRoot, ['add', '-A', '--', '.'])
      if (staged.code !== 0) fail(staged)
    }

    // 先拦住空提交：git 自己的报错会夹带一大段提示，界面直接说清楚更好。
    // `--amend` 例外：没有新改动时它只改提交信息，这是合法用法。
    if (!input.amend && !(await this.hasStagedChanges(projectRoot))) {
      throw new Error(describeError('GIT_NOTHING_TO_COMMIT'))
    }

    const args = ['commit', '-F', '-', '--cleanup=strip']
    if (input.amend) args.push('--amend')
    if (input.signOff ?? prefs.signOff) args.push('--signoff')
    if (!prefs.runHooks) args.push('--no-verify')

    const result = await runGit(projectRoot, args, { input: message })
    if (result.code !== 0) {
      const text = `${result.stderr}\n${result.stdout}`
      if (/nothing added to commit|no changes added to commit/i.test(text)) {
        throw new Error(describeError('GIT_NOTHING_TO_COMMIT'))
      }
      if (/fix conflicts|unmerged files|needs merge/i.test(text)) {
        throw new Error(describeError('GIT_CONFLICT', firstLines(text)))
      }
      fail(result)
    }

    const short = /\[[^\]]*?([0-9a-f]{7,40})\]/.exec(`${result.stdout}\n${result.stderr}`)?.[1]
    return {
      ok: true,
      output: `${result.stdout}${result.stderr}`.trim(),
      message: short ? `已提交 ${short}` : '已提交',
    }
  }

  private async hasCommits(projectRoot: string): Promise<boolean> {
    const head = await runGit(projectRoot, ['rev-parse', '--verify', 'HEAD'])
    return head.code === 0
  }

  private async hasStagedChanges(projectRoot: string): Promise<boolean> {
    const result = await runGit(projectRoot, ['diff', '--cached', '--quiet'])
    // --quiet 有差异时退出码是 1，无差异是 0；其它退出码是真实错误。
    if (result.code !== 0 && result.code !== 1) fail(result)
    return result.code === 1
  }

  async createWorktree(root: string, branchName: string, parent: string): Promise<string> {
    const branch = assertSafeBranchName(branchName)
    if (await this.projectPrefix(root)) throw new Error(describeError('GIT_WORKTREE_FAILED', '请从仓库根目录创建'))
    if (!(await this.hasCommits(root))) throw new Error(describeError('GIT_WORKTREE_FAILED', '请先完成首次提交'))
    await this.mustRun(root, ['check-ref-format', '--branch', branch])
    const base = realpathSync(parent)
    const rel = relative(realpathSync(root), base)
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new Error(describeError('GIT_WORKTREE_FAILED', '请选择当前仓库外的目录'))
    }
    const target = mkdtempSync(join(base, 'nioma-' + branch.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) + '-'))
    try {
      await this.mustRun(root, ['worktree', 'add', '-b', branch, '--', target, 'HEAD'])
      return target
    } catch (cause) {
      // 只回收本次创建的空目录，Git 已写入内容时保留现场。
      try { rmdirSync(target) } catch { /* Git 可能已清理 */ }
      throw cause
    }
  }

  async splitSnapshot(root: string) {
    if (await this.projectPrefix(root)) throw new Error(describeError('GIT_INVALID_SPLIT', '请从仓库根目录拆分'))
    if (await this.readOperation(root)) throw new Error(describeError('GIT_INVALID_SPLIT', '请先结束当前 Git 操作'))
    if (!(await this.hasCommits(root))) throw new Error(describeError('GIT_INVALID_SPLIT', '请先完成首次提交'))
    const head = (await this.mustRun(root, ['rev-parse', 'HEAD'])).stdout.trim()
    const branch = (await this.mustRun(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
    const tree = (await this.mustRun(root, ['write-tree'])).stdout.trim()
    const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--find-renames']
    const names = await this.mustRun(root, [...diffArgs, '--name-status', '-z', head, tree, '--'])
    if (names.stdout.length >= MAX_COMMAND_OUTPUT || names.stdout.includes('\uFFFD')) {
      throw new Error(describeError('GIT_INVALID_SPLIT', '文件清单过长或文件名编码不受支持'))
    }
    const tokens = names.stdout.split('\0')
    const entries = new Map<string, string[]>()
    for (let i = 0; i < tokens.length && tokens[i];) {
      const code = tokens[i++]!
      const from = tokens[i++]!
      const to = code.startsWith('R') ? tokens[i++]! : from
      entries.set(to, to === from ? [to] : [from, to])
    }
    if (entries.size < 2) throw new Error(describeError('GIT_INVALID_SPLIT', '至少暂存两个文件'))
    const revision = createHash('sha256').update(JSON.stringify([branch, head, tree, [...entries]])).digest('hex')
    return { head, branch, tree, entries, revision }
  }

  async splitPatch(root: string, head: string, tree: string): Promise<string> {
    const { stdout } = await this.mustRun(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', head, tree, '--'])
    return stdout.slice(0, 60000)
  }

  /** 临时索引只从已审阅的树取内容。真实索引保留原样，HEAD 前移后剩余分组自然仍为已暂存。 */
  async commitSplit(root: string, plan: GitSplitPlan, prefs: GitPreferences): Promise<GitCommandResult> {
    const snapshot = await this.splitSnapshot(root)
    if (plan?.revision !== snapshot.revision) throw new Error(describeError('GIT_STALE_DIFF'))
    validateSplit(plan.groups, [...snapshot.entries.keys()])
    const directory = mkdtempSync(join(tmpdir(), 'nioma-split-'))
    const indexFile = join(directory, 'index')
    const completed: string[] = []
    let head = snapshot.head
    try {
      for (const group of plan.groups) {
        const paths = group.paths.flatMap((path) => snapshot.entries.get(path)!)
        await this.mustRun(root, ['read-tree', head], { indexFile })
        await this.mustRun(root, ['--literal-pathspecs', 'restore', '--staged', '--source=' + snapshot.tree, '--', ...paths], { indexFile })
        const expected = (await this.mustRun(root, ['write-tree'], { indexFile })).stdout.trim()
        const current = (await this.mustRun(root, ['rev-parse', 'HEAD'])).stdout.trim()
        const branch = (await this.mustRun(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()
        const tree = (await this.mustRun(root, ['write-tree'])).stdout.trim()
        if (current !== head || branch !== snapshot.branch || tree !== snapshot.tree || await this.readOperation(root)) {
          throw new Error(describeError('GIT_STALE_DIFF'))
        }
        const args = ['commit', '-F', '-', '--cleanup=strip']
        if (prefs.signOff) args.push('--signoff')
        if (!prefs.runHooks) args.push('--no-verify')
        const result = await this.mustRun(root, args, { indexFile, input: group.message.trim() })
        completed.push(result.stdout.trim())
        const info = (await this.mustRun(root, ['log', '-1', '--format=%H %T %P'])).stdout.trim().split(' ')
        if (info[1] !== expected || info[2] !== head || info.length !== 3) {
          throw new Error(describeError('GIT_STALE_DIFF', '提交结果与预览不一致，请核对钩子或并发操作'))
        }
        head = info[0]!
      }
      return { ok: true, message: `已完成 ${completed.length} 次提交`, output: completed.join('\n') }
    } catch (cause) {
      throw new Error(describeError('GIT_SPLIT_STOPPED',
        `已完成 ${completed.length}/${plan.groups.length} 次，请核对历史与剩余暂存内容。${cause instanceof Error ? cause.message : ''}`))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  async log(projectRoot: string, limit = LOG_LIMIT, allBranches = false): Promise<GitLogEntry[]> {
    const result = await runGit(projectRoot, [
      'log',
      ...(allBranches ? ['--topo-order', '--branches', '--remotes', 'HEAD'] : []),
      `-n`,
      String(Math.min(Math.max(Math.round(limit), 1), 200)),
      '--date=iso-strict',
      '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%P',
    ])
    if (result.code !== 0) {
      // 空仓库没有 HEAD，不是错误，只是还没有历史。
      if (/does not have any commits yet|unknown revision|bad revision/i.test(result.stderr)) return []
      fail(result)
    }
    return parseLogOutput(result.stdout)
  }

  async commitDetail(projectRoot: string, hash: string): Promise<GitCommitDetail> {
    if (!/^[0-9a-f]{4,40}$/i.test(hash)) throw new Error('无效的提交号')
    const entry = parseLogOutput(
      (
        await this.mustRun(projectRoot, [
          'show',
          '-s',
          '--date=iso-strict',
          '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%P',
          hash,
        ])
      ).stdout,
    )[0]
    if (!entry) throw new Error('找不到这次提交')

    const nameStatus = await this.mustRun(projectRoot, [
      'show',
      '--name-status',
      '--format=',
      '--no-renames',
      hash,
    ])
    // 每个文件的新增/删除行数：让详情里的文件列表本身就能看出改动量，
    // 不必先滚到对应的 diff 片段。
    const numstat = await this.mustRun(projectRoot, [
      'show',
      '--numstat',
      '--format=',
      '--no-renames',
      hash,
    ])
    const stats = new Map<string, { additions: number; deletions: number }>()
    for (const line of numstat.stdout.split('\n')) {
      if (!line.trim()) continue
      const parts = line.split('\t')
      const [added, removed, ...rest] = parts
      const path = rest.join('\t')
      if (!added || !removed || !path) continue
      stats.set(path, {
        // 二进制文件的 numstat 是 `-`，按 0 处理。
        additions: Number(added) || 0,
        deletions: Number(removed) || 0,
      })
    }

    const files: GitCommitFile[] = []
    for (const line of nameStatus.stdout.split('\n')) {
      if (!line.trim()) continue
      const [code, ...rest] = line.split('\t')
      const path = rest.join('\t')
      if (!code || !path) continue
      const stat = stats.get(path)
      files.push({
        path,
        state: mapState(code.charAt(0), '.'),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
      })
    }

    const patchResult = await this.mustRun(projectRoot, [
      'show',
      '--no-color',
      '--no-ext-diff',
      '--patch',
      '--format=',
      hash,
    ])
    const summary = summarizePatch(patchResult.stdout)
    const cut = truncatePatch(patchResult.stdout)

    return { entry, files, patch: cut.patch, truncated: cut.truncated }
  }

  private async mustRun(projectRoot: string, args: string[], options?: RunOptions): Promise<GitRunResult> {
    const result = await runGit(projectRoot, args, options)
    if (result.code !== 0) fail(result)
    return result
  }

  async branches(projectRoot: string): Promise<GitBranches> {
    // for-each-ref 不解释 `%x1f` 这类十六进制转义，分隔符直接写进格式串，
    // 这样标题里的空格不会把字段切错。
    const sep = '\x1f'
    const format = ['%(refname:short)', '%(HEAD)', '%(upstream:short)', '%(contents:subject)', '%(committerdate:unix)', '%(objectname)'].join(sep)
    const result = await this.mustRun(projectRoot, [
      'for-each-ref',
      `--format=${format}`,
      'refs/heads',
    ])
    const local = parseBranchOutput(result.stdout)
    const status = await this.readStatus(projectRoot)
    return {
      local,
      detached: status.repo.detached,
      ...(status.repo.branch ? { current: status.repo.branch } : {}),
    }
  }

  async checkout(projectRoot: string, input: GitCheckoutInput): Promise<GitCommandResult> {
    if ('create' in input) {
      const name = assertSafeBranchName(input.create)
      const args = ['checkout', '-b', name]
      if (input.from) args.push(assertSafeBranchName(input.from))
      const result = await runGit(projectRoot, args)
      if (result.code !== 0) fail(result)
      return { ok: true, output: `${result.stdout}${result.stderr}`.trim(), message: `已切换到新分支 ${name}` }
    }
    const name = assertSafeBranchName(input.branch)
    const result = await runGit(projectRoot, ['checkout', name])
    if (result.code !== 0) fail(result)
    return { ok: true, output: `${result.stdout}${result.stderr}`.trim(), message: `已切换到 ${name}` }
  }

  async remotes(projectRoot: string): Promise<GitRemote[]> {
    const result = await this.mustRun(projectRoot, ['remote', '-v'])
    const map = new Map<string, GitRemote>()
    for (const line of result.stdout.split('\n')) {
      const match = /^(\S+)\t(.+)\s\((fetch|push)\)$/.exec(line.trim())
      if (!match) continue
      const [, name, url, kind] = match
      if (!name || !url) continue
      const existing = map.get(name) ?? { name, url }
      if (kind === 'push') existing.pushUrl = url
      else existing.url = url
      map.set(name, existing)
    }
    return [...map.values()]
  }

  async fetch(projectRoot: string): Promise<GitCommandResult> {
    const result = await runGit(projectRoot, [...GIT_FETCH_ARGS], {
      timeoutMs: NETWORK_TIMEOUT_MS,
    })
    if (result.code !== 0) networkFailure(result)
    return { ok: true, output: `${result.stdout}${result.stderr}`.trim(), message: '已获取远端更新' }
  }

  async pull(projectRoot: string, input: GitPullInput, prefs: GitPreferences): Promise<GitCommandResult> {
    const strategy: GitPullStrategy = input.strategy ?? prefs.pullStrategy
    const args = ['pull', GIT_PULL_FLAGS[strategy]]
    const result = await runGit(projectRoot, args, { timeoutMs: NETWORK_TIMEOUT_MS })
    if (result.code !== 0) networkFailure(result)
    return {
      ok: true,
      output: `${result.stdout}${result.stderr}`.trim(),
      message: result.stdout.includes('Already up to date') ? '已经是最新' : '已拉取远端更新',
    }
  }

  async push(projectRoot: string, input: GitPushInput, prefs: GitPreferences): Promise<GitCommandResult> {
    const status = await this.readStatus(projectRoot)
    if (status.repo.detached || !status.repo.branch) {
      throw new Error(describeError('GIT_COMMAND_FAILED', 'detached HEAD 没有可推送的分支'))
    }
    const branch = status.repo.branch
    const args = ['push']
    if (input.force === true) {
      if (!prefs.allowForcePush) throw new Error('偏好里未允许强制推送')
      args.push('--force-with-lease')
    }
    if (!status.repo.upstream) {
      if (!(input.setUpstream ?? prefs.pushSetUpstream)) {
        throw new Error(describeError('GIT_COMMAND_FAILED', '当前分支没有上游，先在偏好里允许自动设置'))
      }
      const remotes = await this.remotes(projectRoot)
      const remote = preferredRemote(remotes.map((item) => item.name))
      if (!remote) throw new Error(describeError('GIT_NETWORK', '仓库没有配置远端'))
      args.push('-u', remote, branch)
    }
    const result = await runGit(projectRoot, args, { timeoutMs: NETWORK_TIMEOUT_MS })
    if (result.code !== 0) networkFailure(result)
    return {
      ok: true,
      output: `${result.stdout}${result.stderr}`.trim(),
      message: `已推送 ${branch}`,
    }
  }

  async init(projectRoot: string): Promise<GitStatus> {
    const result = await runGit(projectRoot, ['init'])
    if (result.code !== 0) fail(result)
    return this.status(projectRoot)
  }
}
