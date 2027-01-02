import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_GIT_PREFERENCES } from '@nioma/protocol'
import {
  GitService,
  assertSafeBranchName,
  assertSafeRepoPath,
  countChanges,
  parseLogOutput,
  parseStatusOutput,
  summarizePatch,
} from './git-service'

function gitAvailable(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const hasGit = gitAvailable()
let root: string | null = null

function run(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function initRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-git-'))
  root = dir
  run(dir, 'init', '-q')
  run(dir, 'config', 'user.email', 'nioma@example.com')
  run(dir, 'config', 'user.name', 'Nioma Test')
  run(dir, 'config', 'commit.gpgsign', 'false')
  // 测试用例按 LF 写断言：Windows CI 的全局 autocrlf 会在 discard/checkout
  // 时把 LF 转成 CRLF，这里钉死换行行为，不随环境变。
  run(dir, 'config', 'core.autocrlf', 'false')
  writeFileSync(join(dir, 'app.txt'), 'one\n')
  run(dir, 'add', '-A')
  run(dir, 'commit', '-q', '-m', 'chore: init')
  return dir
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('path and ref guards', () => {
  it('accepts project-relative paths and rejects escapes', () => {
    expect(assertSafeRepoPath('src/a.ts')).toBe('src/a.ts')
    expect(assertSafeRepoPath('src\\a.ts')).toBe('src/a.ts')
    expect(() => assertSafeRepoPath('/etc/passwd')).toThrow('相对路径')
    expect(() => assertSafeRepoPath('../outside')).toThrow('不能离开项目目录')
    expect(() => assertSafeRepoPath('src/../../x')).toThrow('不能离开项目目录')
    expect(() => assertSafeRepoPath('')).toThrow('不能为空')
  })

  it('rejects option-like or malformed branch names', () => {
    expect(assertSafeBranchName('feature/git-panel')).toBe('feature/git-panel')
    expect(() => assertSafeBranchName('-f')).toThrow('不合法')
    expect(() => assertSafeBranchName('a b')).toThrow('不合法')
    expect(() => assertSafeBranchName('a..b')).toThrow('不合法')
  })
})

describe('parseStatusOutput', () => {
  it('parses branch headers and ordinary changes', () => {
    const parsed = parseStatusOutput(
      [
        '# branch.oid abc',
        '# branch.head main',
        '# branch.upstream origin/main',
        '# branch.ab +2 -1',
        '1 .M N... 100644 100644 100644 abc abc src/a.ts',
        '? notes.md',
        '',
      ].join('\0'),
    )
    expect(parsed.branch).toBe('main')
    expect(parsed.upstream).toBe('origin/main')
    expect(parsed.ahead).toBe(2)
    expect(parsed.behind).toBe(1)
    expect(parsed.files).toHaveLength(2)
    expect(parsed.files[0]).toMatchObject({ path: 'src/a.ts', worktree: 'M', staged: false })
    expect(parsed.files[1]).toMatchObject({ path: 'notes.md', state: 'untracked' })
  })

  it('consumes the extra NUL after a rename record', () => {
    const parsed = parseStatusOutput(
      [
        '# branch.head main',
        '2 R. N... 100644 100644 100644 abc abc R100 new/name.ts',
        'old/name.ts',
        '? after.md',
        '',
      ].join('\0'),
    )
    expect(parsed.files).toHaveLength(2)
    expect(parsed.files[0]).toMatchObject({
      path: 'new/name.ts',
      origPath: 'old/name.ts',
      state: 'renamed',
      staged: true,
    })
    // 原路径后面的记录没有被错位吃掉。
    expect(parsed.files[1]?.path).toBe('after.md')
  })

  it('marks unmerged records as conflicted', () => {
    const parsed = parseStatusOutput(
      [
        '# branch.head main',
        'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
        '',
      ].join('\0'),
    )
    expect(parsed.files[0]).toMatchObject({ path: 'conflict.ts', state: 'conflicted' })
    expect(countChanges(parsed.files).conflicted).toBe(1)
  })

  it('detects detached HEAD', () => {
    const parsed = parseStatusOutput('# branch.head (detached)\0')
    expect(parsed.detached).toBe(true)
    expect(parsed.branch).toBeUndefined()
  })
})

describe('summarizePatch', () => {
  it('counts only body lines', () => {
    const patch = ['--- a/x', '+++ b/x', '@@ -1 +1 @@', '-old', '+new', ' context'].join('\n')
    expect(summarizePatch(patch)).toEqual({ additions: 1, deletions: 1 })
  })
})

describe('parseLogOutput', () => {
  it('splits fields on the unit separator and parses dates', () => {
    const entries = parseLogOutput(
      'abc123\x1fabc123\x1ffeat: x\x1fAnn\x1fann@example.com\x1f2024-01-02T03:04:05+08:00\x1fHEAD -> main',
    )
    expect(entries[0]).toMatchObject({ hash: 'abc123', subject: 'feat: x', author: 'Ann' })
    expect(entries[0]?.refs).toEqual(['HEAD -> main'])
    expect(entries[0]?.at).toBe(Date.parse('2024-01-02T03:04:05+08:00'))
  })
})

describe.skipIf(!hasGit)('GitService', () => {
  beforeAll(() => {
    if (!hasGit) throw new Error('git is required for these tests')
  })

  it('reports a non-repository without throwing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-not-git-'))
    root = dir
    const status = await new GitService().status(dir)
    expect(status.repo.isRepo).toBe(false)
    expect(status.files).toHaveLength(0)
    expect(status.clean).toBe(true)
  })

  it('lists modified and untracked files', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\ntwo\n')
    writeFileSync(join(dir, 'new.txt'), 'hello\n')

    const status = await new GitService().status(dir)
    expect(status.repo.isRepo).toBe(true)
    expect(status.repo.branch).toBeTruthy()
    expect(status.clean).toBe(false)
    expect(status.counts.unstaged).toBe(1)
    expect(status.counts.untracked).toBe(1)
    expect(status.files.find((file) => file.path === 'new.txt')?.state).toBe('untracked')
    expect(status.files.find((file) => file.path === 'app.txt')?.state).toBe('modified')
  })

  it('keeps partially staged files separate through review, generation and commit', async () => {
    const dir = initRepo()
    const service = new GitService()
    writeFileSync(join(dir, 'app.txt'), 'selected\n')
    await service.stage(dir, ['app.txt'])
    writeFileSync(join(dir, 'app.txt'), 'later\n')
    expect((await service.diff(dir, 'app.txt', true)).patch).toContain('+selected')
    expect((await service.diff(dir, 'app.txt', false)).patch).toContain('+later')
    expect((await service.combinedPatch(dir, true)).patch).not.toContain('later')
    const all = await service.combinedPatch(dir, false)
    expect(all.patch).toContain('-one')
    expect(all.patch).toContain('+later')
    expect(all.patch).not.toContain('selected')
    await service.commit(dir, { message: 'selected only' }, DEFAULT_GIT_PREFERENCES)
    expect(run(dir, 'show', 'HEAD:app.txt')).toBe('selected\n')
    expect(readFileSync(join(dir, 'app.txt'), 'utf8')).toBe('later\n')
  })

  it('uses literal filenames when selecting a file', async () => {
    const dir = initRepo()
    const service = new GitService()
    for (const name of ['a[1].ts', 'a1.ts']) writeFileSync(join(dir, name), name)
    await service.stage(dir, ['a[1].ts'])
    expect(run(dir, 'diff', '--cached', '--name-only').trim()).toBe('a[1].ts')
  })

  it('scopes subproject paths and refuses a commit with outside staged files', async () => {
    const dir = initRepo()
    const sub = join(dir, 'nested')
    mkdirSync(sub)
    const service = new GitService()
    writeFileSync(join(sub, 'inside.txt'), 'inside')
    writeFileSync(join(dir, 'app.txt'), 'outside')
    await service.stage(dir, ['app.txt'])
    expect((await service.status(sub)).files.map((file) => file.path)).toEqual(['inside.txt'])
    const input = { message: 'inside', stageAll: true }
    await expect(service.commit(sub, input, DEFAULT_GIT_PREFERENCES)).rejects.toThrow('项目目录外')
    expect(run(dir, 'diff', '--cached', '--name-only').trim()).toBe('app.txt')
    await service.unstage(dir, ['app.txt'])
    await service.stage(sub, ['inside.txt'])
    expect((await service.commit(sub, input, DEFAULT_GIT_PREFERENCES)).ok).toBe(true)
    expect(run(dir, 'show', 'HEAD:app.txt')).toBe('one\n')
  })

  it('applies only the requested hunk and rejects a stale discard', async () => {
    const dir = initRepo()
    const service = new GitService()
    const path = '中文 with spaces.txt'
    const base = Array.from({ length: 30 }, (_, i) => 'row ' + i).join('\n')
    writeFileSync(join(dir, path), base)
    run(dir, 'add', '--', path)
    run(dir, 'commit', '-qm', 'base')
    const first = base.replace('row 1\n', 'first\nextra\n')
    const both = first.replace('row 29', 'second')
    writeFileSync(join(dir, path), both)
    const { revision } = await service.diff(dir, path, false)
    expect(revision).toBeTruthy()
    await service.applyHunk(dir, { path, action: 'stage', index: 1, revision: revision! })
    expect(run(dir, 'show', ':' + path)).toBe(base.replace('row 29', 'second'))
    await expect(service.applyHunk(dir, { path, action: 'discard', index: 0, revision: revision! }))
      .rejects.toThrow('GIT_STALE_DIFF')
    expect(readFileSync(join(dir, path), 'utf8')).toBe(both)
    const staged = await service.diff(dir, path, true)
    await service.applyHunk(dir, { path, action: 'unstage', index: 0, revision: staged.revision! })
    expect(run(dir, 'show', ':' + path)).toBe(base)
    await service.applyHunk(dir, { path, action: 'discard', index: 1, revision: revision! })
    expect(readFileSync(join(dir, path), 'utf8')).toBe(first)
  })

  it('limits hunk actions to regular complete patches and validates the index', async () => {
    const dir = initRepo()
    const service = new GitService()
    const path = 'app.txt'
    writeFileSync(join(dir, 'new.txt'), 'new\n')
    expect((await service.diff(dir, 'new.txt', false)).revision).toBeUndefined()
    writeFileSync(join(dir, path), 'two\n')
    const { revision } = await service.diff(dir, path, false)
    await expect(service.applyHunk(dir, { path, action: 'stage', index: 5, revision: revision! }))
      .rejects.toThrow('GIT_HUNK_UNSUPPORTED')
    writeFileSync(join(dir, path), 'large\n'.repeat(50000))
    expect(await service.diff(dir, path, false)).toMatchObject({ truncated: true, revision: undefined })
  })

  it('creates an independent branch checkout and reads both tips in topological history', async () => {
    const dir = initRepo()
    const service = new GitService()
    const original = run(dir, 'branch', '--show-current')
    writeFileSync(join(dir, 'app.txt'), 'uncommitted\n')
    await expect(service.createWorktree(dir, 'nested', dir)).rejects.toThrow('GIT_WORKTREE_FAILED')
    const worktree = await service.createWorktree(dir, 'feature/isolated', tmpdir())
    try {
      expect(readFileSync(join(worktree, 'app.txt'), 'utf8')).toBe('one\n')
      expect(run(worktree, 'branch', '--show-current').trim()).toBe('feature/isolated')
      writeFileSync(join(worktree, 'app.txt'), 'isolated\n')
      run(worktree, 'commit', '-am', 'independent')
      expect(run(dir, 'branch', '--show-current')).toBe(original)
      expect(readFileSync(join(dir, 'app.txt'), 'utf8')).toBe('uncommitted\n')
      const graph = await service.log(dir, 10, true)
      expect(graph[0]?.refs).toContain('feature/isolated')
      expect(graph[0]?.parents).toEqual([graph[1]?.hash])
      expect((await service.log(dir))[0]?.subject).toBe('chore: init')
    } finally {
      rmSync(worktree, { force: true, recursive: true })
    }
  })

  it('splits a staged snapshot without consuming later edits, including a rename', async () => {
    const dir = initRepo()
    const service = new GitService()
    run(dir, 'mv', 'app.txt', 'renamed file.txt')
    writeFileSync(join(dir, 'docs.md'), 'staged version\n')
    await service.stage(dir, ['docs.md'])
    writeFileSync(join(dir, 'docs.md'), 'working version\n')
    const { revision } = await service.splitSnapshot(dir)
    const groups = [
      { message: 'rename', paths: ['renamed file.txt'] },
      { message: 'docs', paths: ['docs.md'] },
    ]
    await expect(service.commitSplit(dir, { revision, groups: [groups[0]!, groups[0]!] }, DEFAULT_GIT_PREFERENCES))
      .rejects.toThrow('GIT_INVALID_SPLIT')
    await service.commitSplit(dir, { revision, groups }, DEFAULT_GIT_PREFERENCES)
    expect(run(dir, 'ls-tree', '--name-only', 'HEAD~1').trim()).toBe('renamed file.txt')
    expect(run(dir, 'show', 'HEAD:docs.md')).toBe('staged version\n')
    expect(readFileSync(join(dir, 'docs.md'), 'utf8')).toBe('working version\n')
    expect(run(dir, 'diff', '--cached', '--name-only')).toBe('')
  })

  it('keeps the remaining group staged if a later commit is rejected by a hook', async () => {
    const dir = initRepo()
    const service = new GitService()
    for (const name of ['first.txt', 'second.txt']) writeFileSync(join(dir, name), 'content')
    await service.stageAll(dir)
    const hooks = join(dir, '.git', 'hooks')
    run(dir, 'config', 'core.hooksPath', hooks)
    writeFileSync(join(hooks, 'commit-msg'), '#!/bin/sh\n! grep -q reject "$1"\n', { mode: 0o755 })
    const { revision } = await service.splitSnapshot(dir)
    const groups = [
      { message: 'accepted', paths: ['first.txt'] },
      { message: 'reject', paths: ['second.txt'] },
    ]
    await expect(service.commitSplit(dir, { revision, groups }, DEFAULT_GIT_PREFERENCES))
      .rejects.toThrow('已完成 1/2')
    expect(run(dir, 'log', '-1', '--format=%s').trim()).toBe('accepted')
    expect(run(dir, 'diff', '--cached', '--name-only').trim()).toBe('second.txt')
  })

  it('rejects a stale split before creating a commit', async () => {
    const dir = initRepo()
    const service = new GitService()
    const groups = ['one.txt', 'two.txt'].map((path) => ({ message: path, paths: [path] }))
    for (const group of groups) writeFileSync(join(dir, group.message), 'one')
    await service.stageAll(dir)
    const { revision } = await service.splitSnapshot(dir)
    writeFileSync(join(dir, 'two.txt'), 'modified')
    await service.stageAll(dir)
    await expect(service.commitSplit(dir, { revision, groups }, DEFAULT_GIT_PREFERENCES)).rejects.toThrow('GIT_STALE_DIFF')
    expect(run(dir, 'rev-list', '--count', 'HEAD').trim()).toBe('1')
  })

  it('stages and unstages one file', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\nchanged\n')
    const service = new GitService()

    await service.stage(dir, ['app.txt'])
    let status = await service.status(dir)
    expect(status.counts.staged).toBe(1)
    expect(status.files[0]).toMatchObject({ path: 'app.txt', staged: true })

    await service.unstage(dir, ['app.txt'])
    status = await service.status(dir)
    expect(status.counts.staged).toBe(0)
    expect(status.files[0]).toMatchObject({ path: 'app.txt', unstaged: true })
  })

  it('stages everything with stageAll and unstages everything again', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\nchanged\n')
    writeFileSync(join(dir, 'new.txt'), 'hello\n')
    const service = new GitService()

    await service.stageAll(dir)
    expect((await service.status(dir)).counts.staged).toBe(2)

    await service.unstageAll(dir)
    const status = await service.status(dir)
    expect(status.counts.staged).toBe(0)
    expect(status.counts.untracked).toBe(1)
  })

  it('commits staged changes and reports the new head', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\ntwo\n')
    const service = new GitService()

    const result = await service.commit(
      dir,
      { message: 'feat: 增加第二行', stageAll: true },
      DEFAULT_GIT_PREFERENCES,
    )
    expect(result.ok).toBe(true)
    expect(result.message).toContain('已提交')

    const log = await service.log(dir)
    expect(log[0]?.subject).toBe('feat: 增加第二行')
    expect((await service.status(dir)).clean).toBe(true)
  })

  it('amends the message without new staged changes', async () => {
    const dir = initRepo()
    const service = new GitService()
    const result = await service.commit(
      dir,
      { message: 'chore: init（修正说明）', amend: true },
      DEFAULT_GIT_PREFERENCES,
    )
    expect(result.ok).toBe(true)
    const log = await service.log(dir)
    expect(log).toHaveLength(1)
    expect(log[0]?.subject).toBe('chore: init（修正说明）')
  })

  it('rejects empty messages and empty staging areas', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\ntwo\n')
    const service = new GitService()

    await expect(
      service.commit(dir, { message: '   ' }, DEFAULT_GIT_PREFERENCES),
    ).rejects.toThrow('提交信息不能为空')
    await expect(
      service.commit(dir, { message: 'feat: x' }, DEFAULT_GIT_PREFERENCES),
    ).rejects.toThrow('没有可提交的改动')
  })

  it('honours --no-verify when hooks are disabled', async () => {
    const dir = initRepo()
    const hook = join(dir, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    writeFileSync(join(dir, 'app.txt'), 'one\nhook\n')
    const service = new GitService()

    await expect(
      service.commit(dir, { message: 'feat: blocked', stageAll: true }, DEFAULT_GIT_PREFERENCES),
    ).rejects.toThrow('Git 命令执行失败')

    const allowed = await service.commit(
      dir,
      { message: 'feat: allowed', stageAll: true },
      { ...DEFAULT_GIT_PREFERENCES, runHooks: false },
    )
    expect(allowed.ok).toBe(true)
  })

  it('diffs unstaged and untracked files', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\ntwo\n')
    writeFileSync(join(dir, 'new.txt'), 'hello\nthere\n')
    const service = new GitService()

    const modified = await service.diff(dir, 'app.txt', false)
    expect(modified.patch).toContain('+two')
    expect(modified.additions).toBe(1)
    // 追加一行不会产生删除行。
    expect(modified.deletions).toBe(0)

    const untracked = await service.diff(dir, 'new.txt', false)
    expect(untracked.patch).toContain('new file mode')
    expect(untracked.patch).toContain('+hello')
    expect(untracked.additions).toBe(2)
  })

  it('truncates large untracked files at the byte limit and keeps UTF-8 intact', async () => {
    const dir = initRepo()
    const service = new GitService()
    writeFileSync(join(dir, 'huge.log'), 'line\n'.repeat(100_000) + '中文结尾')
    const diff = await service.diff(dir, 'huge.log', false)
    expect(diff.truncated).toBe(true)
    expect(diff.binary).toBe(false)
    expect(diff.patch).toContain('文件过大')
    expect(diff.patch.length).toBeLessThan(350_000)
    expect(diff.patch.includes('\uFFFD')).toBe(false)

    writeFileSync(join(dir, 'huge.bin'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(1024 * 1024, 1)]))
    const binary = await service.diff(dir, 'huge.bin', false)
    expect(binary).toMatchObject({ binary: true, truncated: false })
  })

  it('diffs the staged version separately from the worktree', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\nstaged\n')
    const service = new GitService()
    await service.stage(dir, ['app.txt'])
    writeFileSync(join(dir, 'app.txt'), 'one\nstaged\nworktree\n')

    expect((await service.diff(dir, 'app.txt', true)).patch).toContain('+staged')
    const worktree = await service.diff(dir, 'app.txt', false)
    expect(worktree.patch).toContain('+worktree')
    // 工作区只显示暂存之后新增的那一行，不重复暂存内容。
    expect(worktree.patch).not.toContain('+staged')
  })

  it('discards tracked changes and deletes untracked files', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\nbroken\n')
    writeFileSync(join(dir, 'new.txt'), 'temp\n')
    const service = new GitService()

    await service.discard(dir, 'app.txt')
    expect(readFileSync(join(dir, 'app.txt'), 'utf8')).toBe('one\n')

    await service.discard(dir, 'new.txt')
    expect(existsSync(join(dir, 'new.txt'))).toBe(false)
  })

  it('lists branches and creates/switches a new one', async () => {
    const dir = initRepo()
    const service = new GitService()
    const before = await service.branches(dir)
    expect(before.local.length).toBeGreaterThan(0)
    expect(before.local.some((branch) => branch.current)).toBe(true)

    await service.checkout(dir, { create: 'feature/git-panel' })
    const after = await service.branches(dir)
    expect(after.current).toBe('feature/git-panel')
  })

  it('reads commit detail with file list and patch', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'app.txt'), 'one\ndetail\n')
    const service = new GitService()
    await service.commit(dir, { message: 'fix: detail', stageAll: true }, DEFAULT_GIT_PREFERENCES)

    const [entry] = await service.log(dir)
    const detail = await service.commitDetail(dir, entry!.hash)
    expect(detail.entry.subject).toBe('fix: detail')
    const changed = detail.files.find((file) => file.path === 'app.txt')
    expect(changed).toBeTruthy()
    // 文件列表带增删行数，详情不必先滚到 diff 才知道改了多少。
    expect(changed && changed.additions).toBe(1)
    expect(changed && changed.deletions).toBe(0)
    expect(detail.patch).toContain('+detail')
  })

  it('reports a rename through status', async () => {
    const dir = initRepo()
    writeFileSync(join(dir, 'renamed.txt'), readFileSync(join(dir, 'app.txt')))
    // 内容一致才检测成重命名；先删旧文件，再让 git 比较索引与工作区。
    rmSync(join(dir, 'app.txt'))
    const service = new GitService()
    await service.stageAll(dir)
    const status = await service.status(dir)
    const renamed = status.files.find((file) => file.state === 'renamed')
    expect(renamed?.origPath ?? renamed?.path).toBeTruthy()
  })
})
