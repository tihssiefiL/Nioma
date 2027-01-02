import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { isFilesystemRoot, isInsideBase, toReal, type WorkspaceGrant } from './workspace'
import { workspaceGrants } from './project-workspace'
import {
  isWorkspacePending,
  normalizeProjectWorkspaceBinding,
  validateBindableWorkspaceRoot,
  workspaceRootOf,
} from './workspace-authorization'
import { describeError, normalizeMcpSessionChoice, sanitizeWorkerSourceLabel } from '@nioma/protocol'
import type {
  ChildWriteScope,
  McpSessionChoice,
  ProjectLinkedRoot,
  ProjectWorkspaceBinding,
  SessionFlow,
  SessionInfo,
  SessionMode,
  SessionOrigin,
  SessionScope,
  SessionToolMode,
  StoreHealth,
  StoreRebuildCandidate,
  StoreRecoveryStatus,
} from '@nioma/protocol'

export interface ProjectRecord {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
  /** 引用的库技能名（激活层，不复制实体）；悬空名运行时跳过、UI 标缺失。 */
  skillRefs?: string[]
  /** 项目引用的外部工作区（不复制内容）；mode 决定只读或已人工授权读写。 */
  linkedRoots?: ProjectLinkedRoot[]
  /** 手动归档标记；缺省等同未归档（项目不走自动归档规则）。 */
  archived?: boolean
  /** 当前安装的工作区绑定与授权状态（缺省按同安装旧记录 active 兼容）。 */
  workspaceBinding?: ProjectWorkspaceBinding
}

export interface SessionRecord {
  id: string
  projectId: string
  mode: SessionMode
  /** 会话的项目范围；缺省按 mode 兼容推导（chat→general，agent→project）。 */
  scope?: SessionScope
  /** 通用会话的工具开关（仅 general + agent）；缺省 auto。 */
  tools?: SessionToolMode
  title: string
  channelId: string
  modelId: string
  status: 'idle' | 'running'
  createdAt: number
  updatedAt: number
  /** 手动归档标记（三态）：true 归档 / false 已取消归档 / 缺省按 30 天规则自动。 */
  archived?: boolean
  /** 星标：纯标记，不影响顺序与归档；缺省 / false 为未星标。 */
  starred?: boolean
  /** How this session uses MCP; absent on records written before MCP existed. */
  mcp?: McpSessionChoice
  /** 对话显式指定的库技能名（强信号，非白名单）；仅 Agent 会话。 */
  skillPins?: string[]
  /** 对话显式指定的插件 id（本会话生效）；仅 Agent 会话。 */
  plugins?: string[]
  /** 分叉来源：父会话 id；缺省表示顶层会话。 */
  parentSessionId?: string
  /** root = 普通新建；fork = 从某会话某一轮复制而来。 */
  origin?: SessionOrigin
  /** 分叉点：历史复制到这一轮（含）为止。 */
  forkedFromTurnId?: string
  /** 本会话的业务流程；缺省是普通对话（见 `SessionFlow`）。 */
  flow?: SessionFlow
  /** 子会话的授权档位；派发时写入，之后所有轮次沿用。 */
  childWriteScope?: ChildWriteScope
  /** 会话级顾问：每轮先由这位专家给出建议，实施仍由主 Agent 做。 */
  expertId?: string
  /** 外部接管任务创建的会话：对应任务 id。 */
  workerTaskId?: string
  /** 外部控制端自报的来源名/缩写；缺省回退「外部」。 */
  workerLabel?: string
  /** 加密会话日志是否已成功落盘过首条事件（仅用于存在性证据，不参与排序）。 */
  logInitialized?: boolean
}

interface StoreShape {
  /** 1：v1 之后手动排序已移除，旧的 `order` 键在读取时被丢弃（见 load）。 */
  version: 1
  /** One-shot latch for the legacy 'default' session materialization.
   *  Once set, the default conversation never auto-creates again, so the
   *  user can delete it for good (its log file stays on disk). */
  legacyMigrated: boolean
  projects: ProjectRecord[]
  sessions: SessionRecord[]
}

/**
 * 持久化后端的结构化读取结果。
 *
 * `fresh` 只允许用于「确认是真正的新安装 / 尚未写入过元数据」；
 * 已有存储但元数据文件缺失必须是 `missing`，不能当作 `fresh`。
 */
export type PersistenceReadState =
  | { kind: 'ok'; text: string }
  | { kind: 'fresh' }
  | { kind: 'missing'; message?: string }
  | {
      kind: 'unavailable'
      code?: string
      message?: string
      retryable?: boolean
      recoveryRequired?: boolean
    }
  | { kind: 'unsupported'; message?: string }
  | { kind: 'corrupt'; message?: string }

/** 可选：项目/会话索引的持久化后端抽象（缺省沿用明文 projects.json）。 */
export interface ProjectSessionStorePersistence {
  read(): string | null
  write(text: string): void
  /** 结构化状态读取（加密元数据适配器必须提供）；缺省回退旧的 read() 语义。 */
  readState?(): PersistenceReadState
}

export class ProjectSessionStore {
  private _data!: StoreShape
  /** 会话/项目索引与排序缓存：随 data 替换统一重建，避免重复 O(n) 查找与排序。 */
  private sessionIndex = new Map<string, SessionRecord>()
  private projectIndex = new Map<string, ProjectRecord>()
  private sessionsByProject = new Map<string, SessionRecord[]>()
  private sortedSessionsCache: SessionRecord[] | null = null
  private readonly storePath: string
  /** 上一次成功写入的副本；损坏时可据此恢复。 */
  private readonly backupPath: string
  private readonly sessionsDir: string
  private readonly persistence: ProjectSessionStorePersistence | undefined
  /** 加密实验安装实例 id；用于把项目工作区授权绑定到当前安装（跨安装恢复后不继承）。 */
  private readonly installationId: string | undefined
  private health: StoreHealth = 'ok'
  private corruptPath: string | undefined
  private loadError: string | undefined
  private stateCode: string | undefined
  private recoveryRequired = false
  private retryable = false

  constructor(
    storePath: string = join(getConfigDir(), 'projects.json'),
    options: {
      sessionsDir?: string
      persistence?: ProjectSessionStorePersistence
      installationId?: string
    } = {},
  ) {
    this.storePath = storePath
    this.backupPath = `${storePath}.bak`
    this.sessionsDir = options.sessionsDir ?? join(dirname(storePath), 'sessions')
    this.persistence = options.persistence
    this.installationId = options.installationId
    this.data = this.load()
  }

  private get data(): StoreShape {
    return this._data
  }

  private set data(value: StoreShape) {
    this._data = value
    this.rebuildIndexes()
  }

  private rebuildIndexes(): void {
    const sessionIndex = new Map<string, SessionRecord>()
    const sessionsByProject = new Map<string, SessionRecord[]>()
    for (const session of this._data.sessions) {
      sessionIndex.set(session.id, session)
      const list = sessionsByProject.get(session.projectId)
      if (list) list.push(session)
      else sessionsByProject.set(session.projectId, [session])
    }
    this.sessionIndex = sessionIndex
    this.sessionsByProject = sessionsByProject
    this.projectIndex = new Map(this._data.projects.map((project) => [project.id, project]))
    this.sortedSessionsCache = null
  }

  /** 索引是否处于只读（不可写）状态；缺失/不可用/不支持/损坏都拒绝写入。 */
  isReadOnly(): boolean {
    return this.health !== 'ok' && this.health !== 'recovered'
  }

  /** 索引是否处于损坏只读状态（此时任何写入都会被拒绝）。 */
  isCorrupt(): boolean {
    return this.health === 'corrupt'
  }

  getRecoveryStatus(): StoreRecoveryStatus {
    const backup = this.backupInfo()
    const readOnly = this.isReadOnly()
    return {
      health: this.health,
      ...(this.corruptPath ? { corruptPath: this.corruptPath } : {}),
      ...(backup ? { backupPath: this.backupPath, backupAt: backup } : {}),
      ...(this.loadError ? { message: this.loadError } : {}),
      ...(this.stateCode ? { code: this.stateCode } : {}),
      ...(this.recoveryRequired ? { recoveryRequired: true } : {}),
      ...(this.retryable ? { retryable: true } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    }
  }

  /** 用上一次正常副本覆盖当前索引；原损坏文件已另存，不会被删。 */
  restoreFromBackup(): StoreRecoveryStatus {
    if (this.persistence) {
      // 加密元数据模式绝不混用明文 projects.json.bak 恢复入口。
      throw new Error('加密存储模式不支持从明文备份副本恢复，请使用加密恢复流程')
    }
    if (!existsSync(this.backupPath)) throw new Error('没有可用的上次正常副本')
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.backupPath, 'utf8'))
    } catch {
      throw new Error('上次正常副本也已损坏，无法恢复')
    }
    const data = this.sanitize(parsed)
    if (!data) throw new Error('上次正常副本格式异常，无法恢复')
    this.data = data
    this.health = 'ok'
    this.corruptPath = undefined
    this.loadError = undefined
    this.stateCode = undefined
    this.recoveryRequired = false
    this.retryable = false
    this.writeDirect()
    return this.getRecoveryStatus()
  }

  /** 从会话目录与 Pi transcript 的 cwd 重建项目/会话索引（仅预览，不写盘）。 */
  previewRebuild(): StoreRebuildCandidate {
    if (this.persistence) {
      // 加密模式下 sessionsDir 中是密文而非 events.jsonl；按明文扫描会得到空候选
      // 并在应用时覆盖旧关联，因此在错误/未知状态下明确拒绝直接重建。
      throw new Error(
        this.isReadOnly()
          ? '项目索引处于只读异常状态，禁止直接重建索引（请先恢复元数据或密钥）'
          : '加密存储模式尚未支持从明文会话目录重建项目索引',
      )
    }
    const projects = new Map<string, ProjectRecord>()
    const sessions: SessionRecord[] = []
    const unresolvedSessionIds: string[] = []
    if (!existsSync(this.sessionsDir)) return { projects: [], sessions: [], unresolvedSessionIds }

    for (const entry of readdirSync(this.sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const sessionId = entry.name
      const dir = join(this.sessionsDir, sessionId)
      const eventsPath = join(dir, 'events.jsonl')
      if (!existsSync(eventsPath)) continue

      const info = readSessionSummary(eventsPath)
      const firstAt = info.firstAt ?? safeMtime(eventsPath)
      const lastAt = info.lastAt ?? firstAt
      const cwd = readSessionCwd(dir)
      // 通用助手的工作目录在 `<configDir>/workspaces/general/<sessionId>`：它不是一个项目，
      // 重建时按 general 恢复，不能将会话 ID 当项目名抱回项目列表。
      const generalRoot = join(getConfigDir(), 'workspaces', 'general')
      const isGeneral = cwd ? isInsideBase(toReal(cwd), toReal(generalRoot)) : false

      let projectId = ''
      if (cwd && !isGeneral) {
        const existing = projects.get(cwd)
        if (existing) {
          projectId = existing.id
          existing.createdAt = Math.min(existing.createdAt, firstAt)
          existing.updatedAt = Math.max(existing.updatedAt, lastAt)
        } else {
          const record: ProjectRecord = {
            id: randomUUID(),
            name: basename(cwd) || cwd,
            root: cwd,
            createdAt: firstAt,
            updatedAt: lastAt,
          }
          projects.set(cwd, record)
          projectId = record.id
        }
      }
      if (!projectId && !isGeneral) unresolvedSessionIds.push(sessionId)

      sessions.push({
        id: sessionId,
        projectId,
        mode: 'agent',
        ...(isGeneral ? { scope: 'general' as const, tools: 'auto' as const } : {}),
        title: info.title || '恢复的会话',
        channelId: '',
        modelId: info.modelId ?? '',
        status: 'idle',
        createdAt: firstAt,
        updatedAt: Math.max(lastAt, firstAt),
      })
    }

    return {
      projects: [...projects.values()],
      sessions,
      unresolvedSessionIds,
    }
  }

  /** 应用用户确认的重建结果。 */
  applyRebuild(candidate: StoreRebuildCandidate): StoreRecoveryStatus {
    if (this.persistence) {
      throw new Error(
        this.isReadOnly()
          ? '项目索引处于只读异常状态，禁止应用重建结果覆盖旧关联'
          : '加密存储模式尚未支持应用明文重建结果',
      )
    }
    this.data = {
      version: 1,
      legacyMigrated: true,
      projects: candidate.projects.map((project) => ({ ...project })),
      sessions: candidate.sessions.map((session) => ({ ...session })),
    }
    this.health = 'ok'
    this.corruptPath = undefined
    this.loadError = undefined
    this.stateCode = undefined
    this.recoveryRequired = false
    this.retryable = false
    this.writeDirect()
    return this.getRecoveryStatus()
  }

  private backupInfo(): number | undefined {
    if (this.persistence) return undefined
    try {
      if (!existsSync(this.backupPath)) return undefined
      return statSync(this.backupPath).mtimeMs
    } catch {
      return undefined
    }
  }

  listProjects(): ProjectRecord[] {
    return [...this.data.projects]
  }

  listSessions(projectId: string): SessionRecord[] {
    // 返回副本：调用方修改结果数组不得污染内部索引。
    return [...(this.sessionsByProject.get(projectId) ?? [])]
  }

  /** 旧版 MCP 复用会话未记活动时间。启动时按实际开跑时间补齐，随下次保存落盘。 */
  restoreWorkerActivity(tasks: readonly { id: string; sessionId?: string; startedAt?: number }[]): void {
    const byTask = new Map(tasks.map(task => [task.id, task]))
    const sessions = this.data.sessions.map(session => {
      const task = session.workerTaskId && byTask.get(session.workerTaskId)
      if (!task || task.sessionId !== session.id || !task.startedAt || task.startedAt <= session.updatedAt) {
        return session
      }
      return { ...session, updatedAt: task.startedAt }
    })
    // 通过 setter 更新，确保索引与排序缓存失效（不落盘，随下次保存写入）。
    this.data = { ...this.data, sessions }
  }

  /** All sessions across projects, most recently updated first. */
  listAllSessions(): SessionRecord[] {
    if (!this.sortedSessionsCache) {
      // Reverse first so equal timestamps (same-ms creation) keep newest-first.
      this.sortedSessionsCache = [...this.data.sessions].reverse().sort((a, b) => b.updatedAt - a.updatedAt)
    }
    // 返回副本：调用方排序/裁剪结果数组不能破坏缓存顺序或内部数据。
    return this.sortedSessionsCache.slice()
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.projectIndex.get(id)
  }

  isLegacyMigrated(): boolean {
    return this.data.legacyMigrated
  }

  /** Latch the one-shot legacy migration; idempotent and persisted. */
  markLegacyMigrated(): void {
    this.assertWritable()
    if (this.data.legacyMigrated) return
    this.data = { ...this.data, legacyMigrated: true }
    this.flush()
  }

  getSession(id: string): SessionRecord | undefined {
    return this.sessionIndex.get(id)
  }

  /**
   * 记录该会话的加密日志已成功落盘过（第十九轮存在性证据）。
   * 不修改 updatedAt（避免影响侧栏排序），只落一个布尔标记；只读状态下安全忽略。
   */
  markSessionLogInitialized(id: string): void {
    if (this.isReadOnly()) return
    const session = this.getSession(id)
    if (!session || session.logInitialized === true) return
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) =>
        item.id === id ? { ...item, logInitialized: true } : item,
      ),
    }
    this.flush()
  }

  createProject(input: { name: string; root: string }): ProjectRecord {
    this.assertWritable()
    const name = input.name.trim() || input.root.split('/').pop() || '未命名项目'
    // 盘符根/文件系统根不是项目：整盘扫描会撞上读不了的系统目录，整盘写授权也超出
    // 项目边界。与会话引用（REFERENCE_ROOT_FORBIDDEN）保持同一口径。
    if (isFilesystemRoot(input.root)) {
      throw new Error('不能把盘符根或文件系统根直接作为项目，请选择里面的文件夹')
    }
    if (!existsSync(input.root)) throw new Error('项目目录不存在')

    const existing = this.data.projects.find((project) => project.root === input.root)
    if (existing) return existing

    const now = Date.now()
    const record: ProjectRecord = {
      id: randomUUID(),
      name,
      root: input.root,
      createdAt: now,
      updatedAt: now,
      workspaceBinding: {
        status: 'active',
        ...(this.installationId ? { installationId: this.installationId } : {}),
        boundRoot: input.root,
        rootMode: 'write',
        boundAt: now,
      },
    }

    this.data = { ...this.data, projects: [...this.data.projects, record] }
    this.flush()
    return record
  }

  createSession(input: {
    projectId: string
    title: string
    channelId: string
    modelId: string
    mode?: SessionMode
    /** 会话范围；显式传 general 才允许不绑项目的 agent 会话。 */
    scope?: SessionScope
    /** 通用会话的工具开关；缺省 auto。 */
    tools?: SessionToolMode
    /** Fixed id for migrating the legacy 'default' session, or a fork target. */
    id?: string
    /** MCP usage chosen in the composer before the first message. */
    mcp?: McpSessionChoice
    /** 首轮前指定的技能；chat 会话不存。 */
    skillPins?: string[]
    /** 首轮前指定的插件 id；chat 会话不存。 */
    plugins?: string[]
    /** 首轮前选中的顾问；chat 会话不存。 */
    expertId?: string
    /** 分叉出来的会话指向它的来源；普通新建不传。 */
    parentSessionId?: string
    origin?: SessionOrigin
    forkedFromTurnId?: string
    /** 业务流程标记；普通会话不传。 */
    flow?: SessionFlow
    /** 子会话的授权档位；只有派发出来的会话才带。 */
    childWriteScope?: ChildWriteScope
    /** 外部接管任务创建的会话。 */
    workerTaskId?: string
    /** 创建该会话的外部控制端显示名/缩写；缺省回退「外部」。 */
    workerLabel?: string
  }): SessionRecord {
    this.assertWritable()
    const project = this.getProject(input.projectId)
    if (input.projectId && !project) throw new Error('项目不存在')
    if (input.id && this.getSession(input.id)) return this.getSession(input.id) as SessionRecord

    const now = Date.now()
    const mode = input.mode ?? 'agent'
    const scope = resolveCreateScope(mode, input.scope, input.projectId)
    const workerLabel = sanitizeWorkerSourceLabel(input.workerLabel)
    const record: SessionRecord = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      mode,
      scope,
      title: input.title.trim() || '新会话',
      channelId: input.channelId,
      modelId: input.modelId,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      // Chat sessions have no tools at all, so MCP starts off there.
      mcp: input.mcp ?? defaultMcpChoice(mode),
      // 通用 + agent 会话默认按能力自动注册工具；关闭是显式选择（tools: 'off'）。
      ...(scope === 'general' && mode === 'agent' ? { tools: input.tools ?? 'auto' } : {}),
      ...(mode === 'agent' && input.skillPins?.length
        ? { skillPins: sanitizeNameList(input.skillPins) }
        : {}),
      ...(mode === 'agent' && input.plugins?.length
        ? { plugins: sanitizeNameList(input.plugins) }
        : {}),
      // 顾问只有 Agent 会话用得上；空字符串等同于没选。
      ...(mode === 'agent' && input.expertId ? { expertId: input.expertId } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.forkedFromTurnId ? { forkedFromTurnId: input.forkedFromTurnId } : {}),
      ...(input.flow ? { flow: input.flow } : {}),
      ...(input.childWriteScope ? { childWriteScope: input.childWriteScope } : {}),
      ...(input.workerTaskId ? { workerTaskId: input.workerTaskId } : {}),
      ...(workerLabel ? { workerLabel } : {}),
    }

    this.data = {
      ...this.data,
      sessions: [...this.data.sessions, record],
      projects: this.data.projects.map((project) =>
        project.id === input.projectId
          ? { ...project, lastSessionId: record.id, updatedAt: now }
          : project,
      ),
    }

    this.flush()
    return record
  }

  removeProject(id: string): void {
    this.assertWritable()
    const project = this.getProject(id)
    if (!project) return

    // Remove index only; the project directory itself is never touched.
    this.data = {
      ...this.data,
      projects: this.data.projects.filter((item) => item.id !== id),
      sessions: this.data.sessions.filter((session) => session.projectId !== id),
    }
    this.flush()
  }

  removeSession(id: string): void {
    this.removeSessions([id])
  }

  /**
   * 批量移除会话索引（级联删一个主会话连同它的子会话时用）。
   *
   * 一次调用只 flush 一次：逐个删会让磁盘上的 projects.json 被写多遍，中途
   * 崩溃就只剩半棵树，下次启动还会把孤儿当正常会话列出来。
   */
  removeSessions(ids: readonly string[]): void {
    this.assertWritable()
    if (ids.length === 0) return
    const drop = new Set(ids)
    this.data = {
      ...this.data,
      sessions: this.data.sessions.filter((session) => !drop.has(session.id)),
    }
    this.flush()
  }

  /** 手动归档 / 取消归档项目。只改标记，不碰 updatedAt：项目的活跃时间
   *  记的是会话活动与项目配置，不是最后一次点按钮。归档也不解除目录绑定，
   *  目录监听、文件授权、会话索引全部保持原样。 */
  setProjectArchived(id: string, archived: boolean): ProjectRecord {
    this.assertWritable()
    const project = this.getProject(id)
    if (!project) throw new Error('项目不存在')

    const next: ProjectRecord = { ...project, archived }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  /**
   * 改项目显示名：只动名字，不碰 root，也不碰 updatedAt。
   *
   * 目录、授权、会话都跟着项目 id 走，改名不影响它们；项目侧的时间记的是
   * 「最后一次真实活动」（决定默认选中哪个项目），改个名字不该让它变新。
   */
  renameProject(id: string, name: string): ProjectRecord {
    this.assertWritable()
    const project = this.getProject(id)
    if (!project) throw new Error('项目不存在')
    const next: ProjectRecord = { ...project, name: normalizeDisplayName(name, PROJECT_NAME_MAX, '项目名称') }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  updateSession(
    id: string,
    patch: Partial<
      Pick<
        SessionRecord,
        | 'title'
        | 'status'
        | 'channelId'
        | 'modelId'
        | 'mcp'
        | 'skillPins'
        | 'plugins'
        | 'expertId'
        | 'tools'
        | 'mode'
        | 'workerLabel'
      >
    >,
  ): SessionRecord {
    this.assertWritable()
    const session = this.getSession(id)
    if (!session) throw new Error('会话不存在')

    const now = Date.now()
    const next: SessionRecord = { ...session, ...patch, updatedAt: now }
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) => (item.id === id ? next : item)),
      // 项目侧的 updatedAt 记的是“这个项目最后一次真实活动”：会话每动一次
      // （首轮开跑、改名、换模型、回到空闲）都算。侧栏在没有视图记忆时用它
      // 决定默认选中哪个项目（见 lib/project-groups 的 pickActiveProject）。
      // chat 会话的 projectId 是空串，不会命中任何项目。
      projects: this.data.projects.map((project) =>
        project.id === session.projectId ? { ...project, updatedAt: now } : project,
      ),
    }
    this.flush()
    return next
  }

  /**
   * 改会话名称：只改标签，不碰 updatedAt。
   *
   * 侧栏顺序和相对时间读的是 updatedAt（「最后一次对话活动」）；改名如果把它
   * 推到当下，行会跳到最前并显示「刚刚」，用户改个名就把记录顶到最新是假信息。
   * 分叉出来的分支改名后不再自动带序号，下次分叉按已有标题编号（见 session-fork）。
   */
  renameSession(id: string, title: string): SessionRecord {
    this.assertWritable()
    const session = this.getSession(id)
    if (!session) throw new Error('会话不存在')
    const next: SessionRecord = {
      ...session,
      title: normalizeDisplayName(title, SESSION_TITLE_MAX, '会话名称'),
    }
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  /** 手动归档 / 取消归档。只改标记，不碰 updatedAt：侧栏时间和顺序记的是
   *  最后一次对话活动，不是最后一次点按钮。星标是纯标记，归档不动它。 */
  setSessionArchived(id: string, archived: boolean): SessionRecord {
    this.assertWritable()
    const session = this.getSession(id)
    if (!session) throw new Error('会话不存在')

    const next: SessionRecord = { ...session, archived }
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  /**
   * 星标 / 取消星标。纯标记：不改顺序、不改归档，也不碰 `updatedAt`。
   * 用户拿它当「这条我要回头看」的记号，没有置顶含义：列表始终按最近活动排。
   */
  setSessionStarred(id: string, starred: boolean): SessionRecord {
    this.assertWritable()
    const session = this.getSession(id)
    if (!session) throw new Error('会话不存在')

    const next: SessionRecord = { ...session, starred }
    this.data = {
      ...this.data,
      sessions: this.data.sessions.map((item) => (item.id === id ? next : item)),
    }
    this.flush()
    return next
  }

  /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
  setSkillRefs(projectId: string, names: string[]): ProjectRecord {
    this.assertWritable()
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')

    const next = [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort()
    const record: ProjectRecord = { ...project, skillRefs: next, updatedAt: Date.now() }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /** 替换项目引用工作区列表（只改引用记录，不碰磁盘文件）。 */
  setLinkedRoots(projectId: string, linkedRoots: ProjectLinkedRoot[]): ProjectRecord {
    this.assertWritable()
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')

    const normalizedLinks = linkedRoots.map((link) =>
      link.authorizationPending === true
        ? link
        : {
            ...link,
            ...(this.installationId && !link.authorizedInstallationId
              ? { authorizedInstallationId: this.installationId }
              : {}),
          },
    )
    const record: ProjectRecord = {
      ...project,
      ...(normalizedLinks.length > 0
        ? { linkedRoots: normalizedLinks }
        : { linkedRoots: undefined }),
      updatedAt: Date.now(),
    }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /**
   * 当前安装重新绑定项目根并授予只读/读写权限。
   *
   * 只有用户在当前安装明确选择目录后才会调用；路径按真实路径规范化并校验。
   * 传入 `original: true` 时复用历史原始路径（同样必须真实存在且通过校验）。
   */
  rebindWorkspace(
    projectId: string,
    input: { root?: string; useOriginal?: boolean; mode: 'read' | 'write' },
  ): ProjectRecord {
    this.assertWritable()
    if (input.mode !== 'read' && input.mode !== 'write') throw new Error('无效的权限参数')
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    const candidate = input.useOriginal
      ? (project.workspaceBinding?.originalRoot ?? project.root)
      : input.root
    if (typeof candidate !== 'string' || !candidate) {
      throw new Error('请选择要绑定的项目目录')
    }
    const { real } = validateBindableWorkspaceRoot(candidate)
    const now = Date.now()
    const originalRoot =
      project.workspaceBinding?.originalRoot ??
      (project.workspaceBinding?.status === 'requires-rebind' ? project.root : undefined) ??
      project.root
    const record: ProjectRecord = {
      ...project,
      root: real,
      updatedAt: now,
      workspaceBinding: {
        status: 'active',
        ...(this.installationId ? { installationId: this.installationId } : {}),
        boundRoot: real,
        rootMode: input.mode,
        boundAt: now,
        originalRoot,
      },
      // 重新绑定项目根不会顺带授权历史外部引用：它们仍需逐项重新授权。
      linkedRoots: (project.linkedRoots ?? []).map((link) =>
        link.authorizationPending === true
          ? link
          : link.authorizedInstallationId === this.installationId || !this.installationId
            ? link
            : { ...link, authorizationPending: true, authorizedAt: undefined },
      ),
    }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /** 对恢复后的外部引用逐项明确授权（只读或读写）；项目本身需已绑定。 */
  authorizeLinkedRoot(
    projectId: string,
    linkId: string,
    mode: 'read' | 'write',
  ): ProjectRecord {
    this.assertWritable()
    if (mode !== 'read' && mode !== 'write') throw new Error('无效的权限参数')
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    if (isWorkspacePending(project)) {
      throw new Error('WORKSPACE_REAUTH_REQUIRED: 请先重新绑定项目工作区，再授权外部引用')
    }
    const target = (project.linkedRoots ?? []).find((link) => link.id === linkId)
    if (!target) throw new Error('引用不存在')
    const { real } = validateBindableWorkspaceRoot(target.path)
    if (real !== toReal(target.path)) throw new Error('引用路径校验失败')
    const now = Date.now()
    const linkedRoots = (project.linkedRoots ?? []).map((link) => {
      if (link.id !== linkId) return link
      const next: ProjectLinkedRoot = {
        ...link,
        path: real,
        mode,
        addedAt: link.addedAt,
        ...(this.installationId ? { authorizedInstallationId: this.installationId } : {}),
        ...(mode === 'write' ? { authorizedAt: now } : {}),
      }
      delete next.authorizationPending
      if (mode === 'read') delete next.authorizedAt
      return next
    })
    const record: ProjectRecord = {
      ...project,
      linkedRoots,
      updatedAt: now,
    }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /** 记录某条外部引用被用户拒绝重新授权（保持不可用，但不删引用记录）。 */
  denyRestoredLinkedRoot(projectId: string, linkId: string): ProjectRecord {
    this.assertWritable()
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    const target = (project.linkedRoots ?? []).find((link) => link.id === linkId)
    if (!target) throw new Error('引用不存在')
    const linkedRoots = (project.linkedRoots ?? []).map((link) => {
      if (link.id !== linkId) return link
      const next: ProjectLinkedRoot = { ...link, authorizationPending: true }
      delete next.authorizedAt
      delete next.authorizedInstallationId
      return next
    })
    const record: ProjectRecord = { ...project, linkedRoots, updatedAt: Date.now() }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /** 当前绑定根（pending 时回退历史路径，仅用于展示；授权判定走 projectGrants）。 */
  workspaceRoot(projectId: string): string | undefined {
    const project = this.getProject(projectId)
    return project ? workspaceRootOf(project) : undefined
  }

  load(): StoreShape {
    const empty = (): StoreShape => ({ version: 1, legacyMigrated: false, projects: [], sessions: [] })
    if (this.persistence) {
      let raw: string | null
      if (this.persistence.readState) {
        let result: PersistenceReadState
        try {
          result = this.persistence.readState()
        } catch (error) {
          // 适配器自身异常：按不可用处理，绝不当成新安装。
          this.markStateError('unavailable', 'STORE_READ_FAILED', error, { retryable: true })
          return empty()
        }
        if (result.kind === 'fresh') return empty()
        if (result.kind === 'missing') {
          this.markStateError('missing', 'STORE_METADATA_MISSING', result.message ?? '项目元数据文件缺失')
          return empty()
        }
        if (result.kind === 'unsupported') {
          this.markStateError(
            'unsupported',
            'STORE_FORMAT_UNSUPPORTED',
            result.message ?? '项目元数据格式版本不支持',
          )
          return empty()
        }
        if (result.kind === 'unavailable') {
          this.markStateError('unavailable', result.code ?? 'STORE_UNAVAILABLE', result.message ?? '项目元数据读取不可用', {
            retryable: result.retryable,
            recoveryRequired: result.recoveryRequired,
          })
          return empty()
        }
        if (result.kind === 'corrupt') {
          this.markStateError('corrupt', 'STORE_CORRUPT', result.message ?? '项目元数据损坏')
          return empty()
        }
        raw = result.text
      } else {
        try {
          raw = this.persistence.read()
        } catch (error) {
          this.markStateError('unavailable', 'STORE_READ_FAILED', error, { retryable: true })
          return empty()
        }
        if (raw === null) {
          return empty()
        }
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        const unknownVersion = unsupportedStoreVersion(parsed)
        if (unknownVersion !== null) {
          this.markStateError(
            'unsupported',
            'STORE_FORMAT_UNSUPPORTED',
            `项目索引格式版本不支持：${unknownVersion}`,
          )
          return empty()
        }
        const data = this.sanitize(parsed)
        if (!data) {
          this.markStateError('corrupt', 'STORE_CORRUPT', '项目索引格式异常')
          return empty()
        }
        return data
      } catch (error) {
        this.markStateError('corrupt', 'STORE_CORRUPT', error)
        return empty()
      }
    }
    if (!existsSync(this.storePath)) return { version: 1, legacyMigrated: false, projects: [], sessions: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      const unknownVersion = unsupportedStoreVersion(parsed)
      if (unknownVersion !== null) {
        this.markStateError(
          'unsupported',
          'STORE_FORMAT_UNSUPPORTED',
          `项目索引格式版本不支持：${unknownVersion}`,
        )
        return empty()
      }
      const data = this.sanitize(parsed)
      if (!data) {
        this.markCorrupt(new Error('项目索引格式异常'))
        return { version: 1, legacyMigrated: false, projects: [], sessions: [] }
      }
      return data
    } catch (error) {
      this.markCorrupt(error)
      return { version: 1, legacyMigrated: false, projects: [], sessions: [] }
    }
  }

  /** 解析失败：保留原件副本并进入只读降级，绝不用空数据覆盖。 */
  private markCorrupt(error: unknown): void {
    this.markStateError('corrupt', 'STORE_CORRUPT', error)
    if (this.persistence) {
      this.corruptPath = this.storePath
      return
    }
    try {
      const preserved = `${this.storePath}.corrupt-${Date.now()}`
      copyFileSync(this.storePath, preserved)
      this.corruptPath = preserved
      // 兜底再留一份同名后缀：即使后续有代码误写，也有独立副本。
    } catch {
      this.corruptPath = this.storePath
    }
  }

  /** 进入明确的只读异常状态（不回退明文、不用空数据覆盖旧文件）。 */
  private markStateError(
    health: StoreHealth,
    code: string,
    error: unknown,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ): void {
    this.health = health
    this.stateCode = code
    this.loadError = error instanceof Error ? error.message : String(error)
    this.recoveryRequired = options.recoveryRequired ?? health !== 'unavailable'
    this.retryable = options.retryable ?? health === 'unavailable'
    if (health === 'corrupt' && this.persistence) this.corruptPath = this.storePath
  }

  private assertWritable(): void {
    if (this.isReadOnly()) {
      const code = this.stateCode ?? 'STORE_READ_ONLY'
      const prefix = this.health === 'corrupt' ? '项目索引已损坏' : '项目索引处于只读状态'
      throw new Error(`${prefix}（${this.health}/${code}），拒绝写入：${this.loadError ?? ''}`.trim())
    }
  }

  /** 校验并清洗解析结果；结构性异常返回 null。 */
  private sanitize(parsed: unknown): StoreShape | null {
    if (typeof parsed !== 'object' || parsed === null) return null
    const record = parsed as Partial<StoreShape>
    if (record.projects !== undefined && !Array.isArray(record.projects)) return null
    if (record.sessions !== undefined && !Array.isArray(record.sessions)) return null
    const raw = record as StoreShape
    return {
      version: 1,
      legacyMigrated: record.legacyMigrated === true,
      projects: Array.isArray(raw.projects)
        ? raw.projects.map((project) =>
            normalizeProjectWorkspaceBinding(
              {
                ...project,
                skillRefs: sanitizeNameList((project as ProjectRecord).skillRefs),
                linkedRoots: sanitizeLinkedRoots((project as ProjectRecord).linkedRoots),
              },
              { installationId: this.installationId ?? null },
            ),
          )
        : [],
      sessions: (Array.isArray(raw.sessions) ? raw.sessions : []).map((session) => {
        const mode: SessionMode = session.mode === 'chat' ? 'chat' : 'agent'
        const legacy = session as SessionRecord & { order?: unknown }
        delete legacy.order
        // 兼容读取旧记录（幂等，不落盘重写）：未写 scope 时按 mode 推导；
        // 项目缺失的旧 agent 仍归 project，不自动转成通用助手。
        const scope: SessionScope =
          session.scope === 'general'
            ? 'general'
            : session.mode === 'chat'
              ? 'general'
              : 'project'
        const tools: SessionToolMode | undefined =
          scope === 'general' && mode === 'agent'
            ? session.tools === 'off'
              ? 'off'
              : 'auto'
            : undefined
        return {
          ...legacy,
          mode,
          scope,
          tools,
          starred: session.starred === true ? true : undefined,
          origin:
            session.origin === 'fork'
              ? 'fork'
              : session.origin === 'child'
                ? 'child'
                : undefined,
          parentSessionId:
            typeof session.parentSessionId === 'string' && session.parentSessionId
              ? session.parentSessionId
              : undefined,
          forkedFromTurnId:
            typeof session.forkedFromTurnId === 'string' && session.forkedFromTurnId
              ? session.forkedFromTurnId
              : undefined,
          mcp:
            session.mcp === undefined
              ? defaultMcpChoice(mode)
              : normalizeMcpSessionChoice(session.mcp),
          skillPins: sanitizeNameList(session.skillPins),
          plugins: sanitizeNameList(session.plugins),
          childWriteScope:
            session.childWriteScope === 'readonly' || session.childWriteScope === 'project-write'
              ? session.childWriteScope
              : undefined,
          expertId:
            typeof session.expertId === 'string' && session.expertId
              ? session.expertId
              : undefined,
          workerTaskId:
            typeof session.workerTaskId === 'string' && session.workerTaskId
              ? session.workerTaskId
              : undefined,
          workerLabel:
            typeof session.workerLabel === 'string' && session.workerLabel
              ? sanitizeWorkerSourceLabel(session.workerLabel)
              : undefined,
          ...(session.logInitialized === true ? { logInitialized: true } : {}),
        }
      }),
    }
  }

  private flush(): void {
    this.assertWritable()
    if (this.persistence) {
      this.persistence.write(`${JSON.stringify(this.data, null, 2)}\n`)
      return
    }
    mkdirSync(dirname(this.storePath), { recursive: true })
    // 保留上一次成功内容作为副本：先备份上一份，再原子写入新内容。
    if (existsSync(this.storePath)) {
      try {
        copyFileSync(this.storePath, this.backupPath)
      } catch {
        // 备份失败不阻断正常写入；恢复入口会如实报告没有可用副本。
      }
    }
    writeJsonFileAtomic(this.storePath, this.data)
  }

  /** 恢复流程专用：直接把给定内容写回索引，不给损坏文件生成备份。 */
  private writeDirect(): void {
    this.assertWritable()
    if (this.persistence) {
      this.persistence.write(`${JSON.stringify(this.data, null, 2)}\n`)
      return
    }
    mkdirSync(dirname(this.storePath), { recursive: true })
    writeJsonFileAtomic(this.storePath, this.data)
  }
}

/** 未知格式版本：只有缺省或 version=1 可读，其余明确返回 unsupported。 */
function unsupportedStoreVersion(parsed: unknown): number | null {
  if (typeof parsed !== 'object' || parsed === null) return null
  const version = (parsed as { version?: unknown }).version
  if (version === undefined) return null
  if (typeof version !== 'number') return Number.NaN
  return version === 1 ? null : version
}

function safeMtime(path: string): number {
  try {
    return statSync(path).mtimeMs
  } catch {
    return Date.now()
  }
}

/** 从事件日志提取标题/模型/起止时间，不依赖 SessionLog 的完整分支逻辑。 */
function readSessionSummary(eventsPath: string): {
  title?: string
  modelId?: string
  firstAt?: number
  lastAt?: number
} {
  let title: string | undefined
  let modelId: string | undefined
  let firstAt: number | undefined
  let lastAt: number | undefined
  let text: string
  try {
    text = readFileSync(eventsPath, 'utf8')
  } catch {
    return {}
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let event: Record<string, unknown>
    try {
      event = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const at = typeof event.at === 'number' ? event.at : undefined
    if (at !== undefined) {
      if (firstAt === undefined || at < firstAt) firstAt = at
      if (lastAt === undefined || at > lastAt) lastAt = at
    }
    if (event.type === 'turn/start' && typeof event.input === 'string' && !title) {
      const trimmed = event.input.trim().replace(/\s+/g, ' ')
      if (trimmed) title = trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed
    }
    if (typeof event.modelId === 'string' && event.modelId) modelId = event.modelId
  }
  return {
    ...(title ? { title } : {}),
    ...(modelId ? { modelId } : {}),
    ...(firstAt !== undefined ? { firstAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
  }
}

/** Pi transcript 头部记录着会话的工作目录，用它把会话重新挂回项目。 */
function readSessionCwd(sessionDir: string): string | undefined {
  const piDir = join(sessionDir, 'pi')
  if (!existsSync(piDir)) return undefined
  const candidates: string[] = []
  try {
    const pointer = JSON.parse(readFileSync(join(piDir, 'current.json'), 'utf8')) as { path?: unknown }
    if (typeof pointer.path === 'string' && existsSync(pointer.path)) candidates.push(pointer.path)
  } catch {
    // 没有指针时退回扫描目录里的 transcript 文件。
  }
  try {
    for (const name of readdirSync(piDir)) {
      if (name.endsWith('.jsonl')) candidates.push(join(piDir, name))
    }
  } catch {
    // 忽略不可读的 pi 目录。
  }
  for (const file of candidates) {
    try {
      const firstLine = readFileSync(file, 'utf8').split('\n')[0]
      if (!firstLine) continue
      const header = JSON.parse(firstLine) as { cwd?: unknown }
      if (typeof header.cwd === 'string' && header.cwd) return header.cwd
    } catch {
      continue
    }
  }
  return undefined
}

export type { StoreRebuildCandidate }
export type { SessionInfo }


/** MCP default for a session that never chose one. */
export function defaultMcpChoice(mode: SessionMode): McpSessionChoice {
  return mode === 'chat' ? { mode: 'off' } : { mode: 'auto' }
}

/**
 * 校验并推导新建会话的范围。
 *
 * 显式 `general`：不绑项目，projectId 必须为空；
 * 显式 `project`：必须绑项目且只能是 agent；
 * 省略（旧调用）：保留原行为——chat 恒为 general，agent 恒为 project。
 */
function resolveCreateScope(
  mode: SessionMode,
  requested: SessionScope | undefined,
  projectId: string,
): SessionScope {
  if (requested === 'general') {
    if (projectId) throw new Error(describeError('SCOPE_INVALID', '通用会话不能绑定项目'))
    return 'general'
  }
  if (requested === 'project') {
    if (mode !== 'agent') throw new Error(describeError('SCOPE_INVALID', '纯对话会话不能绑定项目'))
    return 'project'
  }
  if (requested !== undefined) throw new Error(describeError('SCOPE_INVALID', String(requested)))
  return mode === 'chat' ? 'general' : 'project'
}

/** 技能引用/指定列表的读取清洗：只留非空字符串，去重；非法输入当没写过。 */
function sanitizeNameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim() !== ''))]
  return names.length > 0 ? names : undefined
}

/** 会话标题与项目名称的长度上限：侧栏一行放不下更长的名字，也不该让它撑破布局。 */
const SESSION_TITLE_MAX = 60
const PROJECT_NAME_MAX = 60

/**
 * 用户手输的显示名（会话标题 / 项目名称）：压空白、去首尾、限长。
 *
 * 空名字直接拒绝而不是默默回退：这是用户主动提交的对话框，静默改成别的名字
 * 比报错更让人摸不着头脑。
 */
function normalizeDisplayName(value: unknown, max: number, field: string): string {
  const collapsed = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  if (!collapsed) throw new Error(`${field}不能为空`)
  if (collapsed.length > max) throw new Error(`${field}不能超过 ${max} 个字符`)
  return collapsed
}

/** 引用工作区列表的读取清洗：逐项校验字段、去重；非法输入当没写过。 */
function sanitizeLinkedRoots(value: unknown): ProjectLinkedRoot[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: ProjectLinkedRoot[] = []
  const seen = new Set<string>()

  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const raw = item as Partial<ProjectLinkedRoot>
    if (typeof raw.id !== 'string' || !raw.id) continue
    if (typeof raw.path !== 'string' || !raw.path) continue
    if (typeof raw.name !== 'string' || !raw.name) continue
    if (raw.kind !== 'dir' && raw.kind !== 'file') continue
    if (raw.mode !== 'read' && raw.mode !== 'write') continue
    if (typeof raw.addedAt !== 'number' || !Number.isFinite(raw.addedAt)) continue
    if (
      raw.authorizedAt !== undefined &&
      (typeof raw.authorizedAt !== 'number' || !Number.isFinite(raw.authorizedAt))
    ) {
      continue
    }
    if (seen.has(raw.path)) continue
    seen.add(raw.path)
    result.push({
      id: raw.id,
      path: raw.path,
      name: raw.name,
      kind: raw.kind,
      mode: raw.mode,
      addedAt: raw.addedAt,
      ...(raw.authorizedAt !== undefined ? { authorizedAt: raw.authorizedAt } : {}),
      ...(raw.authorizationPending === true ? { authorizationPending: true } : {}),
      ...(typeof raw.authorizedInstallationId === 'string' && raw.authorizedInstallationId
        ? { authorizedInstallationId: raw.authorizedInstallationId }
        : {}),
    })
  }

  return result.length > 0 ? result : undefined
}

export function projectGrants(project: ProjectRecord): WorkspaceGrant[] {
  return workspaceGrants(project)
}

/** Auto-title a fresh session from its first user input. */
export function deriveSessionTitle(currentTitle: string, input: string): string | null {
  if (currentTitle !== '新会话' && currentTitle !== '默认会话') return null
  const trimmed = input.trim().replace(/\s+/g, ' ')
  if (!trimmed) return null
  return trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed
}
