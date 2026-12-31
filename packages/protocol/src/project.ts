import type { ChildWriteScope } from './agent'
import type { McpSessionChoice } from './mcp'

/** 每个项目最多引用的外部工作区数量；主进程与渲染层共用同一上限。 */
export const MAX_LINKED_ROOTS = 20

export type LinkedRootMode = 'read' | 'write'
export type LinkedRootKind = 'dir' | 'file'

/**
 * 当前安装对项目工作区的绑定与授权状态（第二十五轮）。
 *
 * - `active`：当前安装已明确绑定项目根并按 rootMode 授权；
 * - `requires-rebind`：跨安装恢复后保留历史项目记录，但项目根与引用工作区都
 *   需要用户在**当前安装**重新绑定/重新授权，未授权前不产生任何 WorkspaceGrant。
 */
export type ProjectWorkspaceBindingStatus = 'active' | 'requires-rebind'

export interface ProjectWorkspaceBinding {
  status: ProjectWorkspaceBindingStatus
  /** 绑定所属安装实例标识（与当前安装密钥提供器对齐，仅用于校验，不是授权凭据）。 */
  installationId?: string
  /** 当前设备上绑定的项目根真实路径（realpath）；仅 active 时有效。 */
  boundRoot?: string
  /** 项目根授权级别；缺省按 write 兼容旧记录。 */
  rootMode?: LinkedRootMode
  /** 最近一次明确绑定/授权时间。 */
  boundAt?: number
  /** 历史恢复前的原始项目路径（仅供展示/提示，绝不作为授权依据）。 */
  originalRoot?: string
}

/**
 * 项目引用工作区：外部文件/文件夹以引用方式加入项目，不复制内容。
 *
 * `mode === 'write'` 表示用户已人工授权读写（`authorizedAt` 记录授权时间），
 * 缺省或 `'read'` 只给只读授权。授权只能由用户在确认框里显式选择产生。
 */
export interface ProjectLinkedRoot {
  id: string
  /** realpath 归一化后的绝对路径；渲染层只用于展示，访问判定由主进程重新校验。 */
  path: string
  name: string
  kind: LinkedRootKind
  mode: LinkedRootMode
  addedAt: number
  /** 最近一次人工授权读写的时间；mode === 'write' 时必有。 */
  authorizedAt?: number
  /**
   * 待重新授权：跨安装恢复后默认 true。为 true 时不产生任何授权（即使历史
   * mode 为 read/write），直到用户在当前安装逐项明确重新授权。
   */
  authorizationPending?: boolean
  /** 授权所属安装实例标识；与当前安装不一致时不产生授权。 */
  authorizedInstallationId?: string
}

/** `projects:inspectLinks` 的候选状态。 */
export type LinkedRootCandidateStatus =
  | 'ok'
  | 'inside-project'
  | 'forbidden'
  | 'duplicate'
  | 'nested'
  | 'missing'
  | 'invalid'
  | 'limit'

/** 待确认的引用候选；只用于授权确认框展示，不落盘。 */
export interface LinkedRootCandidate {
  /** realpath 归一化后的绝对路径（不存在时保留原输入）。 */
  path: string
  name: string
  kind: LinkedRootKind | null
  status: LinkedRootCandidateStatus
  /** 面向用户的原因说明（status !== 'ok' 时有值）。 */
  message?: string
}

export interface ProjectInfo {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
  /** 项目引用的外部工作区；缺省 = 未引用任何外部路径。 */
  linkedRoots?: ProjectLinkedRoot[]
  /**
   * 项目引用的库技能名（激活层，不复制实体）。进入该项目所有 Agent 会话的
   * 技能目录；悬空名（技能已删/改名）运行时跳过、UI 标缺失。
   */
  skillRefs?: string[]
  /** 当前设备上的工作区绑定与授权状态；缺省按同一安装旧记录兼容为 active。 */
  workspaceBinding?: ProjectWorkspaceBinding
  /**
   * Manual archive flag: `true` means the row lives in the sidebar's collapsed
   * archive group. There is deliberately no automatic rule and no third state
   * (`false`) — unlike sessions, a project has no reliable "last activity"
   * stamp to race against, so the user's click is the only thing that moves it.
   * Archiving never unbinds the directory: grants, file watching and session
   * history all stay exactly as they were.
   */
  archived?: boolean
}

/** Agent sessions get tools; Chat sessions are pure conversation with no tools.
 *  是否绑定项目不再由 mode 决定，而是由 `SessionScope` 决定，两者正交。 */
export type SessionMode = 'agent' | 'chat'

/**
 * 会话的项目范围。
 *
 * - `general`：通用助手，不绑定项目（projectId 为空串），按能力注册工具；
 * - `project`：项目 Agent，绑定一个已登记项目（projectId 为有效项目 ID）。
 *
 * 兼容读取：旧 chat 恢复为 `general` + chat，旧 agent 恢复为 `project` + agent；
 * 项目缺失的旧 agent 仍按 `project` 恢复并阻止执行，绝不自动转成通用助手。
 */
export type SessionScope = 'general' | 'project'

/**
 * 通用会话的工具开关：
 * - `auto`：按能力自动注册允许的工具（默认）；
 * - `off`：纯对话，一个工具都不注册（不能通过提示词或快捷指令重新打开）。
 *
 * 只对 `general` + agent 有意义；项目会话恒为 `auto`，chat 恒为 `off`。
 */
export type SessionToolMode = 'auto' | 'off'

/** 读取会话范围：新记录写入了 `scope`，旧记录按 mode 推导（chat→general，agent→project）。 */
export function sessionScopeOf(session: { scope?: SessionScope; mode: SessionMode }): SessionScope {
  return session.scope ?? (session.mode === 'chat' ? 'general' : 'project')
}

/** 任务中心沿用项目 ID，只有显式 null 表示所有通用会话。 */
export type TaskCenterScope = string | null

export function inTaskCenterScope(
  session: Pick<SessionInfo, 'scope' | 'mode' | 'projectId'>,
  projectId: TaskCenterScope,
): boolean {
  return projectId === null
    ? sessionScopeOf(session) === 'general'
    : !!projectId && sessionScopeOf(session) === 'project' && session.projectId === projectId
}

/**
 * 会话的业务流程。与 `SessionMode` 正交：一个分析会话仍然是 Agent 会话。
 */
export type SessionFlow = 'analysis'

/**
 * Where a conversation came from.
 *
 * `root` — created by the user (or by the legacy migration).
 * `fork` — copied out of another conversation up to a chosen turn; the source
 *          keeps evolving on its own and knows nothing about the copy.
 * `child` — spawned by another session's `delegate_agent` tool to run one
 *          sub-task in its own context, then report a summary back.
 */
export type SessionOrigin = 'root' | 'fork' | 'child'

export interface SessionCreateInput {
  mode: SessionMode
  /**
   * 会话范围。显式传 `general` 才会创建不绑定项目的 agent 会话；
   * 省略时保留旧行为（agent 绑定项目并回退到首个项目，chat 恒为 general）。
   */
  scope?: SessionScope
  /** Required for `project` agent mode; ignored (stored empty) for general sessions. */
  projectId?: string
  /** Model channel chosen before the first message; falls back to the first one. */
  channelId?: string
  /** Model inside that channel; falls back to the channel's first model. */
  modelId?: string
  /** MCP usage chosen before the first message; defaults to `auto` for agent
   *  sessions and `off` for chat sessions. */
  mcp?: McpSessionChoice
  /** 首轮前在输入框指定的技能；仅 agent 会话有意义，chat 忽略。 */
  skillPins?: string[]
  /** 首轮前在输入框指定的插件 id；仅 agent 会话有意义，chat 忽略。 */
  plugins?: string[]
  /**
   * 首轮前在输入框选中的顾问；仅 agent 会话有意义，chat 忽略。
   *
   * 新项目还没有会话时，输入框就已经能选顾问了；选择必须能带进创建请求，
   * 否则那一下点击只能石沉大海，用户发送后才发现专家没生效。
   */
  expertId?: string
  /** 外部接管任务创建的会话：记录任务 id，用于侧栏标注与历史区分。 */
  workerTaskId?: string
  /** 创建该会话的外部控制端显示名/缩写；缺省回退「外部」。 */
  workerLabel?: string
}

export interface SessionInfo {
  /** 会话级顾问：`#专家` 之外的默认身份，每轮先由它给建议。 */
  expertId?: string
  id: string
  projectId: string
  mode: SessionMode
  /** 会话的项目范围；读取方用 `sessionScopeOf()` 兜底旧记录的缺失值。 */
  scope?: SessionScope
  /** 通用会话的工具开关；缺省按 `auto`（旧记录同样）。 */
  tools?: SessionToolMode
  title: string
  channelId: string
  modelId: string
  /** Turn state only; archiving is separate, see `archived`. */
  status: 'idle' | 'running'
  createdAt: number
  updatedAt: number
  /**
   * Three-state archive flag:
   * - `true` — the user archived it by hand, so it stays in the archive group
   *   even after new messages bump `updatedAt`;
   * - `false` — the user unarchived it, which pins the row to the recent list
   *   for good instead of letting the 30-day rule snap it straight back;
   * - absent — nothing was decided, so the 30-day rule applies.
   */
  archived?: boolean
  /**
   * 星标：纯标记，不影响顺序也不影响归档——用户自己贴的一个「这条重要」的记号。
   * 缺省 / `false` 都是未星标。侧栏顺序始终按最近活动（`updatedAt`）。
   */
  starred?: boolean
  /** How this session uses MCP; absent means the mode default. */
  mcp?: McpSessionChoice
  /**
   * 对话显式指定的库技能名（强信号）：注入目录时排前并提示模型优先采纳，
   * 不是白名单。指定未全局启用/未被项目引用的技能等于本会话临时激活。
   * 仅 Agent 会话；缺省无指定。
   */
  skillPins?: string[]
  /**
   * 对话显式指定的插件 id：这些插件在本次会话中生效（即使全局/项目未启用）。
   * 仅 Agent 会话；悬空 id 解析时跳过。
   */
  plugins?: string[]
  /**
   * Session this one was forked from. Absent on ordinary conversations and on
   * records written before forking existed, which readers must treat the same
   * way (a root session).
   */
  parentSessionId?: string
  /** `root` when absent, so older records need no rewrite. */
  origin?: SessionOrigin
  /** Fork point: history was copied up to and including this turn. */
  forkedFromTurnId?: string
  /**
   * 子会话的授权档位（派发时决定，之后跟着会话走）。
   *
   * 存在会话上而不是只存在那一轮里，是因为用户可以在子会话里继续发言：那条
   * 路径会重新计算授权，只靠「派发时传 readonly」挡不住提权。
   */
  childWriteScope?: ChildWriteScope
  /**
   * 本会话走的业务流程；缺省是普通对话。
   *
   * 刻意不做成 `SessionMode` 的第三个值：模式回答的是「有没有工具、绑不绑项目」，
   * 而需求分析本质上就是一个 Agent 会话（有项目、有工具）。流程是另一层语义，
   * 侧栏排序、草稿、MCP 默认值等 12 处按 mode 分支的代码都不该被迫变三分支。
   */
  flow?: SessionFlow
  /** 外部接管任务创建的会话：记录任务 id，侧栏据此标出「外部任务」。 */
  workerTaskId?: string
  /** 创建该会话的外部控制端显示名/缩写；缺省回退「外部」。 */
  workerLabel?: string
}

/**
 * 一个会话名下的全部子会话 id（逐层展开，不含它自己）。
 *
 * 只认 `origin === 'child'`：分叉（`fork`）同样记着 `parentSessionId`，但它是
 * 一份独立对话，删掉来源不能把它一起带走。
 *
 * 主进程用它决定级联删除的范围，渲染层用它提前把「会一并删掉几个会话」写进
 * 确认文案——两边必须是同一套判定，否则弹窗说删 3 个、实际删了 5 个。
 *
 * 返回顺序沿用传入列表的相对顺序（会话列表是最新在前），调用方不应把它当
 * 稳定排序。
 */
export function collectChildSessionIds(
  sessions: ReadonlyArray<Pick<SessionInfo, 'id' | 'parentSessionId' | 'origin'>>,
  rootId: string,
): string[] {
  const childrenOf = new Map<string, string[]>()
  for (const session of sessions) {
    if (session.origin !== 'child' || !session.parentSessionId) continue
    const bucket = childrenOf.get(session.parentSessionId)
    if (bucket) bucket.push(session.id)
    else childrenOf.set(session.parentSessionId, [session.id])
  }

  const collected: string[] = []
  // `seen` 同时挡住脏数据里的环（两个会话互相当父），不让一次删除无限展开。
  const seen = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length > 0) {
    const current = queue.shift() as string
    for (const childId of childrenOf.get(current) ?? []) {
      if (seen.has(childId)) continue
      seen.add(childId)
      collected.push(childId)
      queue.push(childId)
    }
  }
  return collected
}

/**
 * 「创建空白项目」选中的项目文件夹。
 *
 * 绝对路径只用于渲染层展示；真正登记项目时只认 `token`（主进程内存句柄），
 * 与文件 IPC 不接受渲染层绝对路径的约定保持一致。
 */
export interface ProjectParentPick {
  token: string
  path: string
}

/**
 * 创建空白项目的请求：名称必填；位置可选。
 *
 * 带 `token` 时直接使用所选文件夹作为项目目录（名称仅作显示名）；不带时在默认
 * 位置（应用配置目录下的 `projects`）新建同名文件夹，用户不必为了开一个空项目
 * 先去选文件夹。token 一次性、有有效期，失败后保留以便换个名称重试。
 */
export interface ProjectCreateInput {
  name: string
  token?: string
}

/**
 * 项目/会话索引（projects.json）的健康状态。
 *
 * - ok / recovered：正常可读写；
 * - corrupt：格式损坏或解密校验失败，保留原件并只读；
 * - missing：存储已初始化但项目元数据缺失（只读，需显式恢复）；
 * - unavailable：密钥不可用、权限不足或状态文件缺失（只读/可重试）；
 * - unsupported：元数据格式版本不支持（只读）。
 */
export type StoreHealth =
  | 'ok'
  | 'recovered'
  | 'corrupt'
  | 'missing'
  | 'unavailable'
  | 'unsupported'

export interface StoreRecoveryStatus {
  health: StoreHealth
  /** 损坏时保留的原件路径（projects.json.corrupt-*）。 */
  corruptPath?: string
  /** 上一次正常写入的副本路径（projects.json.bak）。 */
  backupPath?: string
  /** 副本的写入时间（毫秒）。 */
  backupAt?: number
  message?: string
  /** 明确错误码（如 STORE_METADATA_MISSING / KEY_UNAVAILABLE）。 */
  code?: string
  /** 是否必须经显式恢复流程才能继续写入。 */
  recoveryRequired?: boolean
  /** 暂时性错误（例如系统密钥暂不可用）是否可重试。 */
  retryable?: boolean
  /** 当前索引是否处于只读状态（任何业务写入都会被拒绝）。 */
  readOnly?: boolean
}

/** 从会话日志重建索引的候选结果，应用前由用户确认。 */
export interface StoreRebuildCandidate {
  projects: ProjectInfo[]
  sessions: SessionInfo[]
  /** 无法确定归属的会话 id，界面需提示用户确认。 */
  unresolvedSessionIds: string[]
}

export const STORE_RECOVERY_IPC = {
  STATUS: 'storeRecovery:status',
  RESTORE_BACKUP: 'storeRecovery:restoreBackup',
  PREVIEW_REBUILD: 'storeRecovery:previewRebuild',
  APPLY_REBUILD: 'storeRecovery:applyRebuild',
  /** 恢复后广播：项目与会话列表需要刷新。 */
  CHANGED: 'storeRecovery:changed',
} as const

export const PROJECT_IPC = {
  LIST: 'projects:list',
  /** 选择已有文件夹作为项目根（原生目录选择框）。 */
  ADD: 'projects:add',
  /** 不选位置时的默认父目录（只读展示）。 */
  DEFAULT_PARENT: 'projects:defaultParent',
  /** 「创建空白项目」第一步：选择项目文件夹，回传展示用路径与一次性 token。 */
  PICK_PARENT: 'projects:pickParent',
  /** 「创建空白项目」第二步：按所选文件夹（或默认位置）登记项目。 */
  CREATE: 'projects:create',
  REMOVE: 'projects:remove',
  /** 改项目显示名：只改显示名，目录、授权与会话不变；改名后手机端也同步看到。 */
  RENAME: 'projects:rename',
  /** 在系统文件管理器里打开项目根目录（托管项目默认位置的入口）。 */
  OPEN_IN_FILE_MANAGER: 'projects:openInFileManager',
  /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
  SET_SKILL_REFS: 'projects:setSkillRefs',
  /** 手动归档 / 取消归档；不碰 updatedAt，侧栏顺序不是用户操作顺序。 */
  SET_ARCHIVED: 'projects:setArchived',
  /** 校验待引用的外部路径，返回候选清单（不落盘）。 */
  INSPECT_LINKS: 'projects:inspectLinks',
  /** 原生选择器：选文件或文件夹作为引用候选（不经渲染层传路径）。 */
  PICK_LINKS: 'projects:pickLinks',
  /** 用户确认后把外部路径加入项目引用；mode 决定只读或读写。 */
  ADD_LINKS: 'projects:addLinks',
  /** 切换某条引用的权限：只读 / 授权读写。 */
  SET_LINK_MODE: 'projects:setLinkMode',
  /** 移除引用（不删除磁盘文件）。 */
  REMOVE_LINK: 'projects:removeLink',
  /** 选择用于重新绑定的项目目录（原生选择框，返回一次性 token）。 */
  PICK_WORKSPACE: 'projects:pickWorkspace',
  /** 在当前安装重新绑定项目根并授予只读或读写权限。 */
  REBIND_WORKSPACE: 'projects:rebindWorkspace',
  /** 对恢复后的外部引用逐项重新授权（或拒绝，保持待授权）。 */
  AUTHORIZE_LINK: 'projects:authorizeLink',
  /** 拒绝某条待重新授权的外部引用（保留记录但不授予访问）。 */
  DENY_LINK: 'projects:denyLink',
} as const

/** main → renderer 推送：项目列表在别处被改动（例如已配对手机改名）。 */
export const PROJECT_PUSH = {
  /** 项目改名：带上更新后的项目记录。 */
  RENAMED: 'projects:renamed',
} as const
