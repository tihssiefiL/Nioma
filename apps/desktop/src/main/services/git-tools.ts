import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeError } from '@nioma/protocol'
import type { GitAction, GitCommandResult, GitConflict, GitInspection, GitOverview, GitWorkspace } from '@nioma/protocol'
import { assertSafeBranchName, assertSafeRepoPath, fail, GitService, runGit } from './git-service'

export interface LinkedProject {
  id: string
  root: string
  running: boolean
  sessionId?: string
}

function validHash(hash: string): string {
  if (typeof hash !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) throw new Error('提交号无效')
  return hash
}

async function read(root: string, ...args: string[]): Promise<string> {
  const result = await runGit(root, args)
  if (result.code !== 0) fail(result)
  return result.stdout
}

function stale(): never { throw new Error(describeError('GIT_STALE_DIFF')) }

async function atRoot(root: string) {
  if ((await read(root, 'rev-parse', '--show-prefix')).trim()) throw new Error('请从仓库根目录执行此操作')
}

async function identity(root: string) {
  const [head, branch] = await Promise.all([
    runGit(root, ['rev-parse', '--verify', 'HEAD']),
    runGit(root, ['symbolic-ref', '-q', '--short', 'HEAD']),
  ])
  return { head: head.code === 0 ? head.stdout.trim() : '', branch: branch.stdout.trim() }
}

async function stashes(root: string) {
  const text = await read(root, 'stash', 'list', '--format=%H%x1f%gd%x1f%gs')
  return text.split('\n').filter(Boolean).map((line) => {
    const [hash, ref, subject] = line.split('\x1f')
    return { hash: hash!, ref: ref!, subject: subject ?? '' }
  })
}

function canonical(path: string): string | undefined {
  try {
    // Windows 原生 API 会展开临时目录的 8.3 短名。
    return process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path)
  } catch { return undefined }
}

export class GitTools {
  constructor(private readonly git: GitService) {}

  // 只读取已登记项目内的文件，不跟随 Git 元数据中任意的外部工作区路径。
  private async workspaces(root: string, projects: LinkedProject[], head: string): Promise<GitWorkspace[]> {
    if (!head || !projects.length) return []
    const source = canonical(root)
    const registered = projects.map((project) => ({ project, path: canonical(project.root) }))
    const records = (await read(root, 'worktree', 'list', '--porcelain', '-z')).split('\0\0')
    const result: GitWorkspace[] = []
    for (const [position, record] of records.entries()) {
      const fields = record.split('\0')
      const gitPath = fields[0]?.slice('worktree '.length)
      if (!gitPath || !fields[0]?.startsWith('worktree ')) continue
      // 只访问登记过的目录。Git for Windows 的盘符大小写和分隔符可能不同。
      const entry = registered.find(({ path }) => path && path !== source && (
        process.platform === 'win32'
          ? path.toLowerCase() === gitPath.replaceAll('/', '\\').toLowerCase()
          : path === gitPath
      ))
      if (!entry?.path) continue
      const { project, path } = entry
      const hash = fields.find((line) => line.startsWith('HEAD '))?.slice(5)
      const branch = fields.find((line) => line.startsWith('branch refs/heads/'))?.slice(18) ?? ''
      if (!hash || !branch || !/^[a-f0-9]{40,64}$/.test(hash)) continue
      const [status, counts, ignored] = await Promise.all([
        this.git.status(path),
        read(root, 'rev-list', '--left-right', '--count', head + '...' + hash),
        read(path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'),
      ])
      const [behind, ahead] = counts.trim().split(/\s+/).map(Number)
      const merged = ahead === 0
      const cleanupReason = [
        !position && '主工作区不可清理',
        !merged && '尚未合入当前分支',
        !status.clean && '还有未提交的文件',
        status.repo.operation && '正在进行 ' + status.repo.operation,
        ignored && '目录含被忽略的文件，请先检查并移走需要保留的内容',
        project.running && 'Agent 正在运行',
        fields.some((s) => s.startsWith('locked') || s.startsWith('prunable')) && '工作区已锁定或登记已失效',
      ].filter(Boolean).join(' · ')
      result.push({ id: project.id, path, branch, head: hash, sessionId: project.sessionId,
        running: project.running, dirty: status.files.length, ahead: ahead!, behind: behind!, merged, removable: !cleanupReason, cleanupReason })
    }
    return result
  }

  async overview(root: string, projects: LinkedProject[]): Promise<GitOverview> {
    const current = await identity(root)
    const [items, remotes, tracking, workspaces] = await Promise.all([
      stashes(root), this.git.remotes(root),
      read(root, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/remotes'),
      this.workspaces(root, projects, current.head),
    ])
    return { ...current, stashes: items, remotes, workspaces,
      tracking: tracking.split('\n').filter((s) => s && !s.endsWith('/HEAD')) }
  }

  async inspect(root: string, input: GitInspection): Promise<string> {
    let output: string
    switch (input.kind) {
      case 'stash': {
        const item = (await stashes(root)).find((s) => s.hash === validHash(input.hash))
        if (!item) stale()
        output = await read(root, 'stash', 'show', '--include-untracked', '-p', '--no-color', '--no-ext-diff', item.hash)
        break
      }
      case 'compare':
        output = await read(root, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--stat', '--patch',
          validHash(input.from) + (input.mergeBase ? '...' : '..') + validHash(input.to), '--', '.')
        break
      case 'blame':
        output = await read(root, '--literal-pathspecs', 'blame', '--date=short', '--', assertSafeRepoPath(input.path))
        break
      default: throw new Error('无效的查看操作')
    }
    return output.length >= 200000 ? output.slice(0, 200000) + '\n…（已截断）' : output
  }

  async conflict(root: string, raw: string): Promise<GitConflict> {
    await atRoot(root)
    const path = assertSafeRepoPath(raw)
    const file = join(realpathSync(root), path)
    const invalid = () => new Error(describeError('GIT_UNSUPPORTED_CONFLICT'))
    const index = await read(root, '--literal-pathspecs', 'ls-files', '-u', '-z', '--', path)
    const stages = new Map<number, string>()
    for (const line of index.split('\0').filter(Boolean)) {
      const m = /^100(?:644|755) ([0-9a-f]+) ([123])\t([\s\S]+)$/.exec(line)
      if (!m || m[3] !== path) throw invalid()
      stages.set(Number(m[2]), validHash(m[1]!))
    }
    if (!stages.has(2) || !stages.has(3) || realpathSync(file) !== file) throw invalid()
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 160000) throw invalid()
    const working = readFileSync(file, 'utf8')
    const blob = (n: number) => stages.has(n) ? read(root, 'cat-file', 'blob', stages.get(n)!) : Promise.resolve('')
    const [base, ours, theirs] = await Promise.all([blob(1), blob(2), blob(3)])
    if ([base, ours, theirs, working].some((text) => text.length > 160000 || /[\0\uFFFD]/.test(text))) throw invalid()
    const revision = createHash('sha256').update(index).update(working).digest('hex')
    return { path, revision, base, ours, theirs, working }
  }

  async action(root: string, input: GitAction, head: string, branch: string, projects: () => LinkedProject[]): Promise<GitCommandResult> {
    await atRoot(root)
    const snapshot = await identity(root)
    if (snapshot.head !== head || snapshot.branch !== branch) stale()
    const state = await this.git.status(root)
    if (state.repo.operation && !['resolve', 'continue', 'abort'].includes(input.kind)) throw new Error('请先结束当前 Git 操作')
    const clean = () => {
      if (!state.clean) throw new Error(describeError('GIT_DIRTY_WORKSPACE'))
    }
    const execute = async (message: string, ...args: string[]) => {
      const result = await runGit(root, args)
      if (result.code !== 0) {
        if ((await this.git.status(root)).counts.conflicted) throw new Error(describeError('GIT_CONFLICT', '请在工作区点击冲突文件逐个解决'))
        fail(result)
      }
      return { ok: true, output: (result.stdout + result.stderr).trim(), message }
    }
    switch (input.kind) {
      case 'undo':
        if (!branch || validHash(input.head) !== head) stale()
        if ((await runGit(root, ['rev-parse', '--verify', 'HEAD^1'])).code !== 0) throw new Error('首次提交没有父提交')
        return execute('已撤销提交，改动保留在暂存区', 'reset', '--soft', 'HEAD^1')
      case 'stash':
        if (state.clean || !head) throw new Error('请先完成首次提交并确认工作区有改动')
        return execute('已贮藏工作区与未跟踪文件', 'stash', 'push', '--include-untracked', '-m', String(input.message || 'Nioma'))
      case 'apply':
      case 'drop': {
        const stash = (await stashes(root)).find((s) => s.hash === validHash(input.hash))
        if (!stash) stale()
        if (input.kind === 'drop') return execute('已删除贮藏', 'stash', 'drop', stash.ref)
        clean()
        return execute('已恢复改动，贮藏仍保留', 'stash', 'apply', '--index', stash.hash)
      }
      case 'rename':
        return execute('已重命名分支', 'branch', '-m', assertSafeBranchName(input.branch), assertSafeBranchName(input.name))
      case 'merge':
      case 'delete': {
        const ref = 'refs/heads/' + assertSafeBranchName(input.branch)
        if ((await read(root, 'rev-parse', '--verify', ref)).trim() !== validHash(input.hash)) stale()
        if (input.kind === 'delete') {
          if ((await runGit(root, ['merge-base', '--is-ancestor', input.hash, 'HEAD'])).code !== 0) throw new Error('该分支仍有未合并提交')
          return execute('已删除本地分支', 'branch', '-d', input.branch)
        }
        clean()
        return execute('已合并分支', 'merge', '--no-edit', ref)
      }
      case 'track':
        clean()
        return execute('已检出远端分支', 'checkout', '-b', assertSafeBranchName(input.name), '--track', 'refs/remotes/' + assertSafeBranchName(input.remoteRef))
      case 'remote-add':
      case 'remote-set': {
        const name = assertSafeBranchName(input.name)
        const url = input.url.trim()
        if (!url || /[\r\n\0]/.test(url) || url.startsWith('-') || /^[a-z][a-z0-9+.-]*::/i.test(url)) throw new Error('远端地址无效')
        return execute('已保存远端', 'remote', input.kind === 'remote-add' ? 'add' : 'set-url', name, url)
      }
      case 'remote-remove': return execute('已移除远端', 'remote', 'remove', assertSafeBranchName(input.name))
      case 'revert':
      case 'cherry-pick':
        clean()
        return input.kind === 'revert'
          ? execute('已创建反向提交', 'revert', '--no-edit', validHash(input.hash))
          : execute('已摘取提交', 'cherry-pick', validHash(input.hash))
      case 'continue':
      case 'abort': {
        const op = state.repo.operation
        if (!op || input.operation !== op || op === 'bisect') stale()
        if (input.kind === 'continue' && state.counts.conflicted) throw new Error(describeError('GIT_CONFLICT'))
        return execute(input.kind === 'abort' ? '已中止操作' : '已继续操作', op, '--' + input.kind)
      }
      case 'resolve': {
        const file = await this.conflict(root, input.path)
        if (file.revision !== input.revision) stale()
        if (typeof input.text !== 'string' || input.text.length > 480000 || input.text.includes('\0') ||
          /^(?:<{7,}|>{7,}|={7,}|\|{7,})(?: |\r?$)/m.test(input.text)) throw new Error('请移除全部冲突标记并检查合并结果')
        const target = join(realpathSync(root), file.path)
        if (realpathSync(target) !== target || readFileSync(target, 'utf8') !== file.working) stale()
        writeFileSync(target, input.text)
        try {
          return await execute('已解决并暂存文件', '--literal-pathspecs', 'add', '--', file.path)
        } catch (cause) {
          if (readFileSync(target, 'utf8') === input.text) writeFileSync(target, file.working)
          throw cause
        }
      }
      case 'integrate':
      case 'cleanup': {
        const work = (await this.workspaces(root, projects(), head)).find((w) => w.id === input.id)
        const project = projects().find((p) => p.id === input.id)
        if (!work || !project || canonical(project.root) !== work.path || work.head !== input.hash) stale()
        if (project.running || work.running) throw new Error('独立工作区有任务正在运行，请等待任务结束')
        if (work.dirty) throw new Error(describeError('GIT_DIRTY_WORKSPACE'))
        if (input.kind === 'cleanup') {
          if (!work.removable) throw new Error(describeError('GIT_UNSAFE_CLEANUP', work.cleanupReason))
          return execute('已清理独立工作区，分支和会话保留', 'worktree', 'remove', '--', work.path)
        }
        clean()
        if (!branch) throw new Error('请先切换到接收改动的分支')
        return execute('已合入独立工作区', 'merge', '--no-edit', validHash(work.head))
      }
      default: throw new Error('无效的 Git 操作')
    }
  }
}
