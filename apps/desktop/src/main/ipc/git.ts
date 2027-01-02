import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { GIT_IPC } from '@nioma/protocol'
import type {
  GitCheckoutInput,
  GitAction,
  GitInspection,
  GitCommitInput,
  GitGenerateMessageInput,
  GitHunkInput,
  GitSplitPlan,
  GitPreferences,
  GitPullInput,
  GitPushInput,
} from '@nioma/protocol'
import type { GitMessageService } from '../services/git-message'
import type { GitPrefsStore } from '../services/git-prefs-store'
import type { GitDraftStore } from '../services/git-draft-store'
import { GitTools } from '../services/git-tools'
import type { GitService } from '../services/git-service'
import { trackIpcResult } from '../services/ipc-metrics'
import type { ProjectSessionStore } from '../services/project-session-store'
import {
  assertWorkspaceActive,
  assertWorkspaceReadable,
  assertWorkspaceWritable,
  effectiveLinkedRoots,
  isLinkedRootAuthorized,
  isWorkspacePending,
  workspaceRootOf,
} from '../services/workspace-authorization'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs } from '../core/platform'

function assertText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field}不能为空`)
  return value
}

/**
 * Git 面板的 IPC 门面。
 *
 * 渲染层只给项目 id 与项目内相对参数；项目根由主进程查，路径与分支名的安全
 * 校验都在服务里完成。所有写操作返回同一形状，界面可以统一折叠展示输出。
 */
export function registerGitIpc(
  store: ProjectSessionStore,
  git: GitService,
  messages: GitMessageService,
  prefs: GitPrefsStore,
  onProjectsChanged: () => void,
  sessionRunning: (id: string) => boolean,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  drafts?: GitDraftStore,
): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }

  /**
   * 解析 Git 操作目标并执行当前安装的工作区授权判定。
   *
   * - `read`：status/diff/log/branches 等只读查询，不允许产生工作区写入；
   *   项目根只读授权可用，外部引用只读/读写授权均可用；
   * - `write`：commit/stage/checkout/pull/merge/stash/分支管理/初始化等，
   *   项目根必须为读写授权，外部引用必须显式授权读写。
   */
  function gitTarget(projectId: unknown, access: 'read' | 'write' = 'write'): string {
    if (typeof projectId !== 'string' || !projectId) throw new Error('参数错误')
    const [id, linkId, extra] = projectId.split('/')
    if (!id || extra !== undefined) throw new Error('无效的仓库目标')
    const project = store.getProject(id)
    if (!project) throw new Error('项目不存在')
    const action =
      access === 'write' ? '使用 Git 写入操作' : '查看 Git 信息'
    if (access === 'write') assertWorkspaceWritable(project, action)
    else assertWorkspaceReadable(project, action)
    if (linkId === undefined) return workspaceRootOf(project)
    // 每次调用重新检查授权。要求引用本身是仓库，避免 Git 向上查找到未授权的父目录。
    const link = project.linkedRoots?.find((entry) => entry.id === linkId)
    if (
      !link ||
      link.kind !== 'dir' ||
      link.mode !== 'write' ||
      !isLinkedRootAuthorized(link, project.workspaceBinding)
    ) {
      throw new Error('引用已移除或未授权读写')
    }
    const marker = lstatSync(join(link.path, '.git'))
    if (realpathSync(link.path) !== link.path || !(marker.isDirectory() || marker.isFile())) {
      throw new Error('引用仓库路径已变化')
    }
    return link.path
  }

  const readTarget = (projectId: unknown): string => gitTarget(projectId, 'read')
  const writeTarget = (projectId: unknown): string => gitTarget(projectId, 'write')

  handle(GIT_IPC.REPOSITORIES, async (_event, id: string) => {
    const project = store.getProject(assertText(id, '项目'))
    if (!project) throw new Error('项目不存在')
    assertWorkspaceActive(project, '查看 Git 仓库')
    const targets = [id, ...effectiveLinkedRoots(project).map((link) => id + '/' + link.id)]
    const valid = await Promise.all(targets.map(async (target) => {
      try {
        return await git.isWorkTree(readTarget(target))
      } catch {
        return false
      }
    }))
    return targets.filter((_, i) => valid[i])
  })

  function pathsArg(value: unknown): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new Error('参数错误')
    }
    return value as string[]
  }

  const tools = new GitTools(git)
  function projects() {
    return store.listProjects().filter((p) => !isWorkspacePending(p)).map((p) => {
      const sessions = store.listSessions(p.id)
      const active = sessions.find((s) => sessionRunning(s.id))
      return { id: p.id, root: workspaceRootOf(p), running: !!active, sessionId: active?.id ?? p.lastSessionId ?? sessions[0]?.id }
    })
  }

  handle(GIT_IPC.OVERVIEW, (_event, id: string) => tools.overview(readTarget(id), projects()))
  handle(GIT_IPC.INSPECT, (_event, id: string, input: GitInspection) => tools.inspect(readTarget(id), input))
  handle(GIT_IPC.CONFLICT, (_event, id: string, path: string) =>
    tools.conflict(readTarget(id), assertText(path, '路径')))
  handle(GIT_IPC.SUGGEST_MERGE, async (_event, id: string, path: string, revision: string) => {
    const conflict = await tools.conflict(readTarget(id), assertText(path, '路径'))
    if (conflict.revision !== revision) throw new Error('冲突已变化，请重新打开文件')
    return messages.suggestMerge(conflict, prefs.get())
  })
  handle(GIT_IPC.ACTION, async (_event, id: string, input: GitAction, head: string, branch: string) => {
    const root = writeTarget(id)
    if (!input || typeof input !== 'object') throw new Error('参数错误')
    if (store.listSessions(id.split('/')[0]!).some((s) => sessionRunning(s.id))) throw new Error('项目有运行中的会话，请等待任务结束')
    const result = await tools.action(root, input, head, branch, projects)
    if (input.kind === 'cleanup') {
      store.setProjectArchived(input.id, true)
      onProjectsChanged()
    }
    return result
  })

  handle(GIT_IPC.STATUS, (_event, projectId: unknown) => git.status(readTarget(projectId)))

  handle(GIT_IPC.DIFF, async (_event, projectId: unknown, path: unknown, staged: unknown) =>
    trackIpcResult(
      GIT_IPC.DIFF,
      await git.diff(readTarget(projectId), assertText(path, '路径'), staged === true),
    ),
  )

  handle(GIT_IPC.APPLY_HUNK, (_event, projectId: unknown, input: GitHunkInput) => {
    if (!input || !['stage', 'unstage', 'discard'].includes(input.action) ||
        !Number.isSafeInteger(input.index) || input.index < 0) throw new Error('参数错误')
    assertText(input.path, '路径')
    assertText(input.revision, '补丁版本')
    return git.applyHunk(writeTarget(projectId), input)
  })

  handle(GIT_IPC.REVIEW_STAGED, (_event, projectId: unknown) =>
    messages.reviewStaged(readTarget(projectId), prefs.get()),
  )

  handle(GIT_IPC.STAGE, (_event, projectId: unknown, paths: unknown) =>
    git.stage(writeTarget(projectId), pathsArg(paths)),
  )

  handle(GIT_IPC.UNSTAGE, (_event, projectId: unknown, paths: unknown) =>
    git.unstage(writeTarget(projectId), pathsArg(paths)),
  )

  handle(GIT_IPC.STAGE_ALL, (_event, projectId: unknown) => git.stageAll(writeTarget(projectId)))

  handle(GIT_IPC.UNSTAGE_ALL, (_event, projectId: unknown) =>
    git.unstageAll(writeTarget(projectId)),
  )

  handle(GIT_IPC.DISCARD, (_event, projectId: unknown, path: unknown) =>
    git.discard(writeTarget(projectId), assertText(path, '路径')),
  )

  handle(GIT_IPC.COMMIT, (_event, projectId: unknown, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const value = input as GitCommitInput
    assertText(value.message, '提交信息')
    return git.commit(writeTarget(projectId), value, prefs.get())
  })

  handle(GIT_IPC.PLAN_SPLIT, (_event, projectId: unknown, useModel: unknown) =>
    messages.planSplit(readTarget(projectId), useModel === true, prefs.get()),
  )

  handle(GIT_IPC.COMMIT_SPLIT, (_event, projectId: unknown, plan: GitSplitPlan) =>
    git.commitSplit(writeTarget(projectId), plan, prefs.get()),
  )

  handle(GIT_IPC.WORKTREE, async (_event, projectId: unknown, value: unknown) => {
    const branch = assertText(value, '分支名')
    const source = writeTarget(projectId)
    const pick = await dialogs.showOpenDialog({
      title: '选择独立工作区的存放位置',
      buttonLabel: '在这里新建工作区',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (pick.canceled || !pick.filePaths[0]) return null
    if (writeTarget(projectId) !== source) throw new Error('项目已变化')
    const root = await git.createWorktree(source, branch, pick.filePaths[0])
    const project = store.createProject({ name: branch + ' · Worktree', root })
    onProjectsChanged()
    return project
  })

  handle(GIT_IPC.LOG, (_event, projectId: unknown, limit: unknown, allBranches: unknown) =>
    git.log(readTarget(projectId), typeof limit === 'number' ? limit : undefined, allBranches === true),
  )

  handle(GIT_IPC.COMMIT_DETAIL, (_event, projectId: unknown, hash: unknown) =>
    git.commitDetail(readTarget(projectId), assertText(hash, '提交号')),
  )

  handle(GIT_IPC.BRANCHES, (_event, projectId: unknown) =>
    git.branches(readTarget(projectId)),
  )

  handle(GIT_IPC.CHECKOUT, (_event, projectId: unknown, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    return git.checkout(writeTarget(projectId), input as GitCheckoutInput)
  })

  handle(GIT_IPC.REMOTES, (_event, projectId: unknown) => git.remotes(readTarget(projectId)))

  handle(GIT_IPC.FETCH, (_event, projectId: unknown) => git.fetch(writeTarget(projectId)))

  handle(GIT_IPC.PULL, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitPullInput
    return git.pull(writeTarget(projectId), value, prefs.get())
  })

  handle(GIT_IPC.PUSH, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitPushInput
    return git.push(writeTarget(projectId), value, prefs.get())
  })

  handle(GIT_IPC.INIT, (_event, projectId: unknown) => {
    if (typeof projectId !== 'string' || projectId.includes('/')) throw new Error('只能初始化项目根目录')
    return git.init(writeTarget(projectId))
  })

  handle(GIT_IPC.GENERATE_MESSAGE, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitGenerateMessageInput
    return messages.suggest(readTarget(projectId), value.scope ?? 'auto', prefs.get())
  })

  handle(GIT_IPC.PREFS_GET, (): GitPreferences => prefs.get())

  handle(GIT_IPC.PREFS_SET, (_event, patch: unknown): GitPreferences => {
    if (typeof patch !== 'object' || patch === null) throw new Error('参数错误')
    return prefs.set(patch as Partial<GitPreferences>)
  })

  router.on(GIT_IPC.DRAFTS_GET_SYNC, (event) => {
    const ev = event as { returnValue?: unknown } | null
    if (!ev) return
    try {
      ev.returnValue = drafts?.all() ?? {}
    } catch {
      ev.returnValue = {}
    }
  })
  router.on(GIT_IPC.DRAFT_SET_SYNC, (event, projectId: unknown, draft: unknown) => {
    const ev = event as { returnValue?: unknown } | null
    if (!ev) return
    try {
      if (!drafts) return void (ev.returnValue = { ok: false })
      drafts.set(typeof projectId === 'string' ? projectId : '', draft)
      ev.returnValue = { ok: true }
    } catch (error) {
      ev.returnValue = { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })
}
