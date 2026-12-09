import { ipcMain } from 'electron'
import { GIT_IPC } from '@nioma/protocol'
import type {
  GitCheckoutInput,
  GitCommitInput,
  GitGenerateMessageInput,
  GitPreferences,
  GitPullInput,
  GitPushInput,
} from '@nioma/protocol'
import type { GitMessageService } from '../services/git-message'
import type { GitPrefsStore } from '../services/git-prefs-store'
import type { GitService } from '../services/git-service'
import type { ProjectSessionStore } from '../services/project-session-store'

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
): void {
  function projectRoot(projectId: unknown): string {
    if (typeof projectId !== 'string' || !projectId) throw new Error('参数错误')
    const project = store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return project.root
  }

  function pathsArg(value: unknown): string[] {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
      throw new Error('参数错误')
    }
    return value as string[]
  }

  ipcMain.handle(GIT_IPC.STATUS, (_event, projectId: unknown) => git.status(projectRoot(projectId)))

  ipcMain.handle(GIT_IPC.DIFF, (_event, projectId: unknown, path: unknown, staged: unknown) =>
    git.diff(projectRoot(projectId), assertText(path, '路径'), staged === true),
  )

  ipcMain.handle(GIT_IPC.STAGE, (_event, projectId: unknown, paths: unknown) =>
    git.stage(projectRoot(projectId), pathsArg(paths)),
  )

  ipcMain.handle(GIT_IPC.UNSTAGE, (_event, projectId: unknown, paths: unknown) =>
    git.unstage(projectRoot(projectId), pathsArg(paths)),
  )

  ipcMain.handle(GIT_IPC.STAGE_ALL, (_event, projectId: unknown) => git.stageAll(projectRoot(projectId)))

  ipcMain.handle(GIT_IPC.UNSTAGE_ALL, (_event, projectId: unknown) =>
    git.unstageAll(projectRoot(projectId)),
  )

  ipcMain.handle(GIT_IPC.DISCARD, (_event, projectId: unknown, path: unknown) =>
    git.discard(projectRoot(projectId), assertText(path, '路径')),
  )

  ipcMain.handle(GIT_IPC.COMMIT, (_event, projectId: unknown, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const value = input as GitCommitInput
    assertText(value.message, '提交信息')
    return git.commit(projectRoot(projectId), value, prefs.get())
  })

  ipcMain.handle(GIT_IPC.LOG, (_event, projectId: unknown, limit: unknown) =>
    git.log(projectRoot(projectId), typeof limit === 'number' ? limit : undefined),
  )

  ipcMain.handle(GIT_IPC.COMMIT_DETAIL, (_event, projectId: unknown, hash: unknown) =>
    git.commitDetail(projectRoot(projectId), assertText(hash, '提交号')),
  )

  ipcMain.handle(GIT_IPC.BRANCHES, (_event, projectId: unknown) =>
    git.branches(projectRoot(projectId)),
  )

  ipcMain.handle(GIT_IPC.CHECKOUT, (_event, projectId: unknown, input: unknown) => {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    return git.checkout(projectRoot(projectId), input as GitCheckoutInput)
  })

  ipcMain.handle(GIT_IPC.REMOTES, (_event, projectId: unknown) => git.remotes(projectRoot(projectId)))

  ipcMain.handle(GIT_IPC.FETCH, (_event, projectId: unknown) => git.fetch(projectRoot(projectId)))

  ipcMain.handle(GIT_IPC.PULL, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitPullInput
    return git.pull(projectRoot(projectId), value, prefs.get())
  })

  ipcMain.handle(GIT_IPC.PUSH, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitPushInput
    return git.push(projectRoot(projectId), value, prefs.get())
  })

  ipcMain.handle(GIT_IPC.INIT, (_event, projectId: unknown) => git.init(projectRoot(projectId)))

  ipcMain.handle(GIT_IPC.GENERATE_MESSAGE, (_event, projectId: unknown, input: unknown) => {
    const value = (typeof input === 'object' && input !== null ? input : {}) as GitGenerateMessageInput
    return messages.suggest(projectRoot(projectId), value.scope ?? 'auto', prefs.get())
  })

  ipcMain.handle(GIT_IPC.PREFS_GET, (): GitPreferences => prefs.get())

  ipcMain.handle(GIT_IPC.PREFS_SET, (_event, patch: unknown): GitPreferences => {
    if (typeof patch !== 'object' || patch === null) throw new Error('参数错误')
    return prefs.set(patch as Partial<GitPreferences>)
  })
}
