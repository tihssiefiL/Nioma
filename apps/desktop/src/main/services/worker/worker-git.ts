import { DEFAULT_GIT_PREFERENCES } from '@nioma/protocol'
import { assertSafeBranchName, assertSafeRepoPath, GitService, runGit } from '../git-service'

function validHash(hash: unknown): string {
  if (typeof hash !== 'string' || !/^[a-f0-9]{4,64}$/.test(hash)) throw new Error('提交号无效')
  return hash
}

/**
 * 受控 Git 操作：复用 GitService 与安全校验，不暴露任意 git 参数。
 *
 * - 提交只接受显式 paths（先校验并暂存这些路径），禁止默认提交整个工作区；
 * - 不自动 push；
 * - 恢复/回退需要显式 paths，并由上层记录审计与确认。
 */
export class WorkerGitTools {
  constructor(private readonly git: GitService) {}

  private paths(value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0) throw new Error('WORKER_INVALID_INPUT: 需要非空的 paths')
    return [...new Set(value.filter((item): item is string => typeof item === 'string').map(assertSafeRepoPath))]
  }

  async status(root: string) {
    return this.git.status(root)
  }

  async diff(root: string, input: { path: string; staged?: boolean }) {
    return this.git.diff(root, assertSafeRepoPath(input.path), input.staged === true)
  }

  async log(root: string, limit = 20, allBranches = false) {
    const safe = Math.min(Math.max(Math.floor(limit), 1), 100)
    return this.git.log(root, safe, allBranches)
  }

  async show(root: string, hash: string) {
    return this.git.commitDetail(root, validHash(hash))
  }

  async branches(root: string) {
    return this.git.branches(root)
  }

  async createBranch(root: string, name: string, from?: string) {
    const branch = assertSafeBranchName(name)
    const result = await this.git.checkout(
      root,
      from ? { create: branch, from: assertSafeBranchName(from) } : { create: branch },
    )
    return result
  }

  async switchBranch(root: string, name: string) {
    return this.git.checkout(root, { branch: assertSafeBranchName(name) })
  }

  async stage(root: string, rawPaths: unknown) {
    return this.git.stage(root, this.paths(rawPaths))
  }

  async unstage(root: string, rawPaths: unknown) {
    return this.git.unstage(root, this.paths(rawPaths))
  }

  async commit(root: string, input: { message: string; paths: unknown; amend?: boolean; signOff?: boolean }) {
    const message = typeof input.message === 'string' ? input.message.trim() : ''
    if (!message) throw new Error('WORKER_INVALID_INPUT: commit message 不能为空')
    if (message.length > 5000) throw new Error('WORKER_INVALID_INPUT: commit message 过长')
    const paths = this.paths(input.paths)
    // 只暂存调用方显式指定的文件；绝不隐式 add -A 整个工作区。
    await this.git.stage(root, paths)
    return this.git.commit(
      root,
      {
        message,
        ...(input.amend === true ? { amend: true } : {}),
        ...(input.signOff === true ? { signOff: true } : {}),
      },
      DEFAULT_GIT_PREFERENCES,
    )
  }

  /** 还原工作区改动（显式 paths）。破坏性操作，由上层要求确认。 */
  async restore(root: string, rawPaths: unknown, staged = false) {
    const paths = this.paths(rawPaths)
    const results = []
    for (const path of paths) {
      results.push(staged ? await this.git.unstage(root, [path]) : await this.git.discard(root, path))
    }
    return {
      ok: results.every((item) => item.ok),
      paths,
      output: results.map((item) => item.output).filter(Boolean).join('\n').slice(0, 4000),
      message: staged ? `已取消暂存 ${paths.length} 个文件` : `已还原 ${paths.length} 个文件`,
    }
  }

  /** 将指定文件回退到某个提交的版本（显式 paths + 校验后的提交号）。 */
  async revert(root: string, input: { commit: string; paths: unknown }) {
    const hash = validHash(input.commit)
    const paths = this.paths(input.paths)
    const result = await runGit(root, ['--literal-pathspecs', 'checkout', hash, '--', ...paths])
    if (result.code !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || '回退失败')
    return {
      ok: true,
      commit: hash,
      paths,
      output: `${result.stdout}${result.stderr}`.trim(),
      message: `已将 ${paths.length} 个文件回退到 ${hash.slice(0, 8)}`,
    }
  }
}
