import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { realpathSync, mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GitAction } from '@nioma/protocol'
import { GitService } from './git-service'
import { GitTools, type LinkedProject } from './git-tools'

const git = new GitService()
const tools = new GitTools(git)
let home: string
let root: string
let projects: LinkedProject[]
function run(...args: string[]) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim() }
async function action(input: GitAction) {
  return tools.action(root, input, run('rev-parse', 'HEAD'), run('branch', '--show-current'), () => projects)
}
function change(text: string) { writeFileSync(join(root, 'a.txt'), text) }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'nioma-management-'))
  root = home
  projects = []
  run('init', '-q', '-b', 'main', 'repo')
  root = join(home, 'repo')
  run('config', 'user.name', 'Test')
  run('config', 'user.email', 'test@example.com')
  run('config', 'commit.gpgsign', 'false')
  run('config', 'core.autocrlf', 'false')
  change('base\n')
  run('add', 'a.txt')
  run('commit', '-qm', 'base')
})
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

describe('Git operations', () => {
  it('retains staged, unstaged and untracked edits through undo and stash', async () => {
    change('committed\n')
    run('commit', '-qam', 'new')
    const head = run('rev-parse', 'HEAD')
    change('later\n')
    writeFileSync(join(root, 'new.txt'), 'untracked')
    await action({ kind: 'undo', head })
    expect(run('show', ':a.txt')).toBe('committed')
    await action({ kind: 'stash', message: 'test' })
    const { stashes } = await tools.overview(root, [])
    const hash = stashes[0]!.hash
    expect(await tools.inspect(root, { kind: 'stash', hash })).toContain('untracked')
    expect(run('status', '--porcelain')).toBe('')
    await action({ kind: 'apply', hash })
    expect(run('show', ':a.txt')).toBe('committed')
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('later\n')
    expect(existsSync(join(root, 'new.txt'))).toBe(true)
    await action({ kind: 'drop', hash })
    expect(run('stash', 'list')).toBe('')
  })

  it('manages branch lifecycle and history operations', async () => {
    const from = run('rev-parse', 'HEAD')
    run('checkout', '-qb', 'before')
    change('topic\n')
    run('commit', '-qam', 'topic')
    const hash = run('rev-parse', 'HEAD')
    run('checkout', '-q', 'main')
    await action({ kind: 'rename', branch: 'before', name: 'topic' })
    await expect(action({ kind: 'delete', branch: 'topic', hash })).rejects.toThrow('未合并')
    await action({ kind: 'merge', branch: 'topic', hash })
    await action({ kind: 'delete', branch: 'topic', hash })
    expect(await tools.inspect(root, { kind: 'compare', from, to: hash })).toContain('+topic')
    expect(await tools.inspect(root, { kind: 'blame', path: 'a.txt' })).toContain('Test')
    await action({ kind: 'revert', hash })
    expect(run('show', 'HEAD:a.txt')).toBe('base')
    await action({ kind: 'cherry-pick', hash })
    expect(run('show', 'HEAD:a.txt')).toBe('topic')
  })

  it('supports local remotes and tracking checkout', async () => {
    const url = join(home, 'remote.git')
    run('init', '--bare', '-q', url)
    await action({ kind: 'remote-add', name: 'up', url })
    await action({ kind: 'remote-set', name: 'up', url })
    run('push', '-q', 'up', 'HEAD:refs/heads/test')
    expect((await tools.overview(root, [])).tracking).toContain('up/test')
    await action({ kind: 'track', remoteRef: 'up/test', name: 'local' })
    expect(run('rev-parse', '--abbrev-ref', '@{u}')).toBe('up/test')
    await action({ kind: 'remote-remove', name: 'up' })
    expect(run('remote')).toBe('')
  })

  it('only removes a registered, merged, idle worktree without ignored files', async () => {
    const path = await git.createWorktree(root, 'feature', home)
    projects = [{ id: 'p', root: path, running: false }]
    writeFileSync(join(path, 'a.txt'), 'feature\n')
    run('-C', path, 'commit', '-qam', 'feature')
    const hash = run('-C', path, 'rev-parse', 'HEAD')
    const remove = () => action({ kind: 'cleanup', id: 'p', hash })
    expect((await tools.overview(root, [])).workspaces).toEqual([])
    const { workspaces } = await tools.overview(root, projects)
    expect(workspaces[0], JSON.stringify({
      registered: path, native: realpathSync.native(path), git: run('worktree', 'list', '--porcelain', '-z'),
    })).toMatchObject({ ahead: 1, branch: 'feature' })
    await expect(remove()).rejects.toThrow()
    await action({ kind: 'integrate', id: 'p', hash })
    projects[0]!.running = true
    await expect(remove()).rejects.toThrow()
    projects[0]!.running = false
    writeFileSync(join(root, '.git/info/exclude'), 'local.config\n')
    writeFileSync(join(path, 'local.config'), 'keep')
    await expect(remove()).rejects.toThrow()
    unlinkSync(join(path, 'local.config'))
    await remove()
    expect(existsSync(path)).toBe(false)
    expect(run('rev-parse', 'feature')).toBe(hash)
  })

  it('checks conflict revisions, stages a reviewed result and completes a merge', async () => {
    run('checkout', '-qb', 'topic')
    change('topic\n')
    run('commit', '-qam', 'topic')
    const hash = run('rev-parse', 'HEAD')
    run('checkout', '-q', 'main')
    change('main\n')
    run('commit', '-qam', 'main')
    await expect(action({ kind: 'merge', branch: 'topic', hash })).rejects.toThrow('GIT_CONFLICT')
    const file = await tools.conflict(root, 'a.txt')
    expect(file).toMatchObject({ base: 'base\n', ours: 'main\n', theirs: 'topic\n' })
    change('later')
    const input = { kind: 'resolve' as const, path: file.path, revision: file.revision, text: 'merged\n' }
    await expect(action(input)).rejects.toThrow('GIT_STALE_DIFF')
    change(file.working)
    await expect(action({ ...input, text: file.working })).rejects.toThrow('冲突标记')
    await action(input)
    await action({ kind: 'continue', operation: 'merge' })
    expect(run('show', 'HEAD:a.txt')).toBe('merged')
    expect(run('rev-parse', 'HEAD^2')).toBe(hash)
  })
})
