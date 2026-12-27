/**
 * Git 面板的线协议。
 *
 * 面板只认相对路径与语义化状态：主进程负责在项目根里跑 `git`，渲染层不拼命令、
 * 也不接触绝对路径。这样同一份协议以后可以拿去支撑别的 Git 界面（项目级状态、
 * 变更视图、提交历史），而不必把面板和 `git` CLI 绑死。
 */

/** 文件在两棵树里的状态码：与 `git status --porcelain=v2` 的 XY 对齐。 */
export type GitChangeCode = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U'

/** 归一化后的文件状态，界面按它选颜色和文案。 */
export type GitFileState =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'typechange'
  | 'conflicted'
  | 'untracked'

export interface GitFileChange {
  /** 项目内相对路径（posix 风格，重命名时是新路径）。 */
  path: string
  /** 重命名 / 复制前的原路径。 */
  origPath?: string
  /** 暂存区状态码；没有变化为空串。 */
  index: string
  /** 工作区状态码；没有变化为空串。 */
  worktree: string
  state: GitFileState
  /** 暂存区有这份改动（`git add` 过）。 */
  staged: boolean
  /** 工作区有未暂存的改动（含未跟踪文件）。 */
  unstaged: boolean
}

export interface GitChangeCounts {
  staged: number
  unstaged: number
  untracked: number
  conflicted: number
}

/** 进行中的多步操作；界面据此显示「正在合并 / 正在变基」。 */
export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect'

export interface GitRepoState {
  isRepo: boolean
  /** 仓库根绝对路径；不在仓库里时缺省。 */
  root?: string
  /** 当前分支名；detached HEAD 时缺省。 */
  branch?: string
  detached: boolean
  /** 上游分支（如 `origin/main`）；未设置时缺省。 */
  upstream?: string
  /** 相对上游领先 / 落后的提交数。 */
  ahead: number
  behind: number
  /** 是否配置了任何远端。 */
  hasRemote: boolean
  /** 首次推送时优先选择 origin，否则使用第一个远端。 */
  pushRemote?: string
  /** 项目位于仓库子目录时，状态只统计当前目录。 */
  scoped?: boolean
  operation?: GitOperation
}

export interface GitStatus {
  repo: GitRepoState
  files: GitFileChange[]
  counts: GitChangeCounts
  /** 工作区与暂存区都没有改动。 */
  clean: boolean
}

export interface GitBranch {
  hash?: string
  name: string
  current: boolean
  upstream?: string
  /** 分支上最后一次提交的说明，帮助辨认。 */
  subject?: string
  /** 最后一次提交时间（Unix 毫秒）。 */
  at?: number
}

export interface GitBranches {
  local: GitBranch[]
  detached: boolean
  current?: string
}

export interface GitSplitGroup {
  message: string
  paths: string[]
}

export interface GitSplitPlan {
  revision: string
  groups: GitSplitGroup[]
  model?: string
  note?: string
}

export interface GitLogEntry {
  parents?: string[]
  hash: string
  short: string
  subject: string
  author: string
  email: string
  /** 提交时间（Unix 毫秒）。 */
  at: number
  /** 装饰引用（HEAD、标签、远端分支）。 */
  refs: string[]
}

export interface GitHunkInput {
  path: string
  action: 'stage' | 'unstage' | 'discard'
  /** 主进程生成的补丁摘要和段序号，写入前重新核对。 */
  revision: string
  index: number
}

export interface GitReviewResult {
  model: string
  text: string
  truncated: boolean
}

export interface GitFileDiff {
  /** 只对可安全拆分的完整文本补丁提供。 */
  revision?: string
  path: string
  staged: boolean
  /** 统一 diff 文本；二进制或未跟踪文件由主进程合成可读说明。 */
  patch: string
  truncated: boolean
  binary: boolean
  /** 新增 / 删除行数（统计用）。 */
  additions: number
  deletions: number
}

export interface GitCommitFile {
  path: string
  state: GitFileState
  additions: number
  deletions: number
}

export interface GitCommitDetail {
  entry: GitLogEntry
  files: GitCommitFile[]
  patch: string
  truncated: boolean
}

export interface GitRemote {
  name: string
  url: string
  pushUrl?: string
}

/** 所有写操作统一返回：成功与否 + 原始输出，界面负责折叠展示。 */
export interface GitCommandResult {
  ok: boolean
  /** `git` 的 stdout / stderr（已裁剪到上限）。 */
  output: string
  /** 可直接展示的一句话结果（如「已推送到 origin/main」）。 */
  message: string
}

export interface GitCommitInput {
  message: string
  /** 提交前先 `git add -A`，把未暂存与未跟踪文件一起带上。 */
  stageAll?: boolean
  /** 修补上一次提交。 */
  amend?: boolean
  /** 追加 Signed-off-by。 */
  signOff?: boolean
}

export type GitPullStrategy = 'ff-only' | 'merge' | 'rebase'

export const GIT_PULL_FLAGS: Record<GitPullStrategy, string> = {
  'ff-only': '--ff-only',
  rebase: '--rebase',
  merge: '--no-rebase',
}
export const GIT_FETCH_ARGS = ['fetch', '--all', '--prune'] as const
export function gitStatusArgs(scoped = false): string[] {
  return ['status', '--porcelain=v2', '-z', '--branch', '--untracked-files=all', ...(scoped ? ['--', '.'] : [])]
}

export interface GitPullInput {
  strategy?: GitPullStrategy
}

export interface GitPushInput {
  /** 没有上游时 `--set-upstream`；默认按偏好。 */
  setUpstream?: boolean
  /** 使用 `--force-with-lease`，仅在偏好允许时可用。 */
  force?: boolean
}

export type GitCheckoutInput =
  | { branch: string }
  | { create: string; from?: string }

export type GitMessageScope = 'auto' | 'staged' | 'all'

export interface GitGenerateMessageInput {
  /** `staged` 只看暂存区；`all` 看全部；`auto` 优先暂存区，其次全部。 */
  scope?: GitMessageScope
}

/** 提交信息生成结果。`template` 表示模型不可用时的本地兜底。 */
export interface GitMessageSuggestion {
  message: string
  source: 'model' | 'template'
  /** 使用的渠道 / 模型名，便于界面说明来源。 */
  model?: string
  /** 模型调用失败时的原因（此时 message 来自模板）。 */
  note?: string
}

export type GitMessageLanguage = 'zh' | 'en'

/**
 * Git 偏好：提交规范、同步策略与提交信息生成用的模型。
 *
 * 存在独立的 `git.json` 而不是塞进 `ui.json`：这些是行为规则，不是界面状态，
 * 以后单独做 Git 管理界面时可以直接复用同一份偏好。
 */
export interface GitPreferences {
  /** 遵循 Conventional Commits（`feat(scope): ...`）。 */
  conventional: boolean
  /** 提交信息语言。 */
  language: GitMessageLanguage
  /** 生成时要求带 scope。 */
  scopeRequired: boolean
  /** 标题最大字符数（含 type/scope 前缀）。 */
  subjectLimit: number
  /** 生成正文（变更要点）。 */
  includeBody: boolean
  /** 提交时追加 Signed-off-by。 */
  signOff: boolean
  /** 运行仓库的提交钩子（pre-commit 等）。关闭则 `--no-verify`。 */
  runHooks: boolean
  /** 提交前自动暂存全部改动（含未跟踪文件）。 */
  commitStageAll: boolean
  /** 拉取策略。 */
  pullStrategy: GitPullStrategy
  /** 首次推送自动设置上游。 */
  pushSetUpstream: boolean
  /** 允许强制推送（`--force-with-lease`）。 */
  allowForcePush: boolean
  /** 额外提交规范，原样拼进提示词。 */
  customInstructions: string
  /** 生成提交信息用的渠道；缺省则用第一个可用渠道。 */
  messageChannelId?: string
  /** 渠道内的模型；缺省用渠道的第一个模型。 */
  messageModelId?: string
}

export const DEFAULT_GIT_PREFERENCES: GitPreferences = {
  conventional: true,
  language: 'zh',
  scopeRequired: false,
  subjectLimit: 72,
  includeBody: true,
  signOff: false,
  runHooks: true,
  commitStageAll: false,
  pullStrategy: 'ff-only',
  pushSetUpstream: true,
  allowForcePush: false,
  customInstructions: '',
}

export const GIT_SUBJECT_LIMIT_MIN = 20
export const GIT_SUBJECT_LIMIT_MAX = 120
/** 自定义规范的存盘上限，防止把整篇文档塞进提示词。 */
export const GIT_CUSTOM_INSTRUCTIONS_LIMIT = 2000

export const GIT_PULL_STRATEGIES: readonly GitPullStrategy[] = ['ff-only', 'merge', 'rebase']
export const GIT_MESSAGE_LANGUAGES: readonly GitMessageLanguage[] = ['zh', 'en']

export function isGitPullStrategy(value: unknown): value is GitPullStrategy {
  return typeof value === 'string' && (GIT_PULL_STRATEGIES as readonly string[]).includes(value)
}

export function isGitMessageLanguage(value: unknown): value is GitMessageLanguage {
  return typeof value === 'string' && (GIT_MESSAGE_LANGUAGES as readonly string[]).includes(value)
}

/**
 * 把任意输入清洗成一份完整偏好。
 *
 * 越界值回落到默认值而不是报错：设置文件可能被手改或来自旧版本，读偏好不该
 * 因此让整个面板打不开；写偏好时另由 `assertGitPreferences` 严格校验。
 */
export function sanitizeGitPreferences(value: unknown): GitPreferences {
  const input = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const prefs: GitPreferences = { ...DEFAULT_GIT_PREFERENCES }

  if (typeof input.conventional === 'boolean') prefs.conventional = input.conventional
  if (isGitMessageLanguage(input.language)) prefs.language = input.language
  if (typeof input.scopeRequired === 'boolean') prefs.scopeRequired = input.scopeRequired
  if (
    typeof input.subjectLimit === 'number' &&
    Number.isFinite(input.subjectLimit) &&
    input.subjectLimit >= GIT_SUBJECT_LIMIT_MIN &&
    input.subjectLimit <= GIT_SUBJECT_LIMIT_MAX
  ) {
    prefs.subjectLimit = Math.round(input.subjectLimit)
  }
  if (typeof input.includeBody === 'boolean') prefs.includeBody = input.includeBody
  if (typeof input.signOff === 'boolean') prefs.signOff = input.signOff
  if (typeof input.runHooks === 'boolean') prefs.runHooks = input.runHooks
  if (typeof input.commitStageAll === 'boolean') prefs.commitStageAll = input.commitStageAll
  if (isGitPullStrategy(input.pullStrategy)) prefs.pullStrategy = input.pullStrategy
  if (typeof input.pushSetUpstream === 'boolean') prefs.pushSetUpstream = input.pushSetUpstream
  if (typeof input.allowForcePush === 'boolean') prefs.allowForcePush = input.allowForcePush
  if (typeof input.customInstructions === 'string') {
    prefs.customInstructions = input.customInstructions.slice(0, GIT_CUSTOM_INSTRUCTIONS_LIMIT)
  }
  if (typeof input.messageChannelId === 'string' && input.messageChannelId) {
    prefs.messageChannelId = input.messageChannelId
  }
  if (typeof input.messageModelId === 'string' && input.messageModelId) {
    prefs.messageModelId = input.messageModelId
  }
  return prefs
}

/** 写偏好的严格校验：非法值直接报错，避免把坏配置落盘。 */
export function assertGitPreferences(value: unknown): GitPreferences {
  if (typeof value !== 'object' || value === null) throw new Error('无效的 Git 偏好')
  const input = value as Record<string, unknown>
  if (input.conventional !== undefined && typeof input.conventional !== 'boolean') {
    throw new Error('无效的提交规范开关')
  }
  if (input.language !== undefined && !isGitMessageLanguage(input.language)) {
    throw new Error('无效的提交信息语言')
  }
  if (input.subjectLimit !== undefined) {
    if (
      typeof input.subjectLimit !== 'number' ||
      !Number.isInteger(input.subjectLimit) ||
      input.subjectLimit < GIT_SUBJECT_LIMIT_MIN ||
      input.subjectLimit > GIT_SUBJECT_LIMIT_MAX
    ) {
      throw new Error(`标题长度需要在 ${GIT_SUBJECT_LIMIT_MIN}–${GIT_SUBJECT_LIMIT_MAX} 之间`)
    }
  }
  if (input.pullStrategy !== undefined && !isGitPullStrategy(input.pullStrategy)) {
    throw new Error('无效的拉取策略')
  }
  if (input.customInstructions !== undefined) {
    if (typeof input.customInstructions !== 'string') throw new Error('无效的补充规范')
    if (input.customInstructions.length > GIT_CUSTOM_INSTRUCTIONS_LIMIT) {
      throw new Error(`补充规范不能超过 ${GIT_CUSTOM_INSTRUCTIONS_LIMIT} 字`)
    }
  }
  return sanitizeGitPreferences(value)
}

export interface GitWorkspace {
  id: string
  branch: string
  head: string
  path: string
  sessionId?: string
  running: boolean
  dirty: number
  ahead: number
  behind: number
  merged: boolean
  removable: boolean
  cleanupReason?: string
}

export interface GitOverview {
  head: string
  branch: string
  stashes: { hash: string; ref: string; subject: string }[]
  remotes: GitRemote[]
  tracking: string[]
  workspaces: GitWorkspace[]
}

export type GitAction =
  | { kind: 'undo'; head: string }
  | { kind: 'stash'; message: string }
  | { kind: 'apply' | 'drop'; hash: string }
  | { kind: 'rename'; branch: string; name: string }
  | { kind: 'delete' | 'merge'; branch: string; hash: string }
  | { kind: 'track'; remoteRef: string; name: string }
  | { kind: 'remote-add' | 'remote-set'; name: string; url: string }
  | { kind: 'remote-remove'; name: string }
  | { kind: 'revert' | 'cherry-pick'; hash: string }
  | { kind: 'continue' | 'abort'; operation: GitOperation }
  | { kind: 'resolve'; path: string; revision: string; text: string }
  | { kind: 'cleanup' | 'integrate'; id: string; hash: string }

export type GitInspection =
  | { kind: 'stash'; hash: string }
  | { kind: 'compare'; from: string; to: string; mergeBase?: boolean }
  | { kind: 'blame'; path: string }

export interface GitConflict {
  path: string
  revision: string
  base: string
  ours: string
  theirs: string
  working: string
}

export const GIT_IPC = {
  /** 返回项目根或引用仓库的目标 ID。引用目标为 项目ID/引用ID，禁止传路径。 */
  REPOSITORIES: 'git:repositories',
  OVERVIEW: 'git:overview',
  ACTION: 'git:action',
  INSPECT: 'git:inspect',
  CONFLICT: 'git:conflict',
  SUGGEST_MERGE: 'git:suggest-merge',
  /** 仓库状态 + 改动列表。 */
  STATUS: 'git:status',
  /** 单个文件的 diff（暂存 / 未暂存）。 */
  DIFF: 'git:diff',
  APPLY_HUNK: 'git:apply-hunk',
  REVIEW_STAGED: 'git:review-staged',
  STAGE: 'git:stage',
  UNSTAGE: 'git:unstage',
  STAGE_ALL: 'git:stage-all',
  UNSTAGE_ALL: 'git:unstage-all',
  /** 丢弃工作区改动（不能撤回，渲染层先二次确认）。 */
  DISCARD: 'git:discard',
  COMMIT: 'git:commit',
  LOG: 'git:log',
  PLAN_SPLIT: 'git:plan-split',
  COMMIT_SPLIT: 'git:commit-split',
  WORKTREE: 'git:worktree',
  COMMIT_DETAIL: 'git:commit-detail',
  BRANCHES: 'git:branches',
  CHECKOUT: 'git:checkout',
  REMOTES: 'git:remotes',
  FETCH: 'git:fetch',
  PULL: 'git:pull',
  PUSH: 'git:push',
  /** 在项目根初始化仓库。 */
  INIT: 'git:init',
  GENERATE_MESSAGE: 'git:generate-message',
  PREFS_GET: 'git:prefs-get',
  PREFS_SET: 'git:prefs-set',
  /** Git 提交信息草稿：主进程统一存储（替换 renderer localStorage）。 */
  DRAFTS_GET_SYNC: 'git:drafts-get-sync',
  DRAFT_SET_SYNC: 'git:draft-set-sync',
} as const

export type GitIpcChannel = (typeof GIT_IPC)[keyof typeof GIT_IPC]
