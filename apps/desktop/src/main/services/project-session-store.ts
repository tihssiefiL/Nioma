import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import { toReal, isFilesystemRoot, type WorkspaceGrant } from './workspace'
import { normalizeMcpSessionChoice } from '@nioma/protocol'
import type {
  ChildWriteScope,
  McpSessionChoice,
  SessionFlow,
  SessionMode,
  SessionOrigin,
} from '@nioma/protocol'

export interface ProjectRecord {
  id: string
  name: string
  root: string
  createdAt: number
  updatedAt: number
  lastSessionId?: string
  /** Relative paths injected as reference context on every agent turn. */
  contextFiles?: string[]
  /** 引用的库技能名（激活层，不复制实体）；悬空名运行时跳过、UI 标缺失。 */
  skillRefs?: string[]
  /** 手动归档标记；缺省等同未归档（项目不走自动归档规则）。 */
  archived?: boolean
}

export interface SessionRecord {
  id: string
  projectId: string
  mode: SessionMode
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

export class ProjectSessionStore {
  private data: StoreShape
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'projects.json')) {
    this.storePath = storePath
    this.data = this.load()
  }

  listProjects(): ProjectRecord[] {
    return [...this.data.projects]
  }

  listSessions(projectId: string): SessionRecord[] {
    return this.data.sessions.filter((session) => session.projectId === projectId)
  }

  /** All sessions across projects, most recently updated first. */
  listAllSessions(): SessionRecord[] {
    // Reverse first so equal timestamps (same-ms creation) keep newest-first.
    return [...this.data.sessions].reverse().sort((a, b) => b.updatedAt - a.updatedAt)
  }

  getProject(id: string): ProjectRecord | undefined {
    return this.data.projects.find((project) => project.id === id)
  }

  isLegacyMigrated(): boolean {
    return this.data.legacyMigrated
  }

  /** Latch the one-shot legacy migration; idempotent and persisted. */
  markLegacyMigrated(): void {
    if (this.data.legacyMigrated) return
    this.data = { ...this.data, legacyMigrated: true }
    this.flush()
  }

  getSession(id: string): SessionRecord | undefined {
    return this.data.sessions.find((session) => session.id === id)
  }

  createProject(input: { name: string; root: string }): ProjectRecord {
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
    /** Fixed id for migrating the legacy 'default' session, or a fork target. */
    id?: string
    /** MCP usage chosen in the composer before the first message. */
    mcp?: McpSessionChoice
    /** 首轮前指定的技能；chat 会话不存。 */
    skillPins?: string[]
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
  }): SessionRecord {
    const project = this.getProject(input.projectId)
    if (input.projectId && !project) throw new Error('项目不存在')
    if (input.id && this.getSession(input.id)) return this.getSession(input.id) as SessionRecord

    const now = Date.now()
    const mode = input.mode ?? 'agent'
    const record: SessionRecord = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      mode,
      title: input.title.trim() || '新会话',
      channelId: input.channelId,
      modelId: input.modelId,
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      // Chat sessions have no tools at all, so MCP starts off there.
      mcp: input.mcp ?? defaultMcpChoice(mode),
      ...(mode === 'agent' && input.skillPins?.length
        ? { skillPins: sanitizeNameList(input.skillPins) }
        : {}),
      // 顾问只有 Agent 会话用得上；空字符串等同于没选。
      ...(mode === 'agent' && input.expertId ? { expertId: input.expertId } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.forkedFromTurnId ? { forkedFromTurnId: input.forkedFromTurnId } : {}),
      ...(input.flow ? { flow: input.flow } : {}),
      ...(input.childWriteScope ? { childWriteScope: input.childWriteScope } : {}),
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
    if (ids.length === 0) return
    const drop = new Set(ids)
    this.data = {
      ...this.data,
      sessions: this.data.sessions.filter((session) => !drop.has(session.id)),
    }
    this.flush()
  }

  /** 手动归档 / 取消归档项目。只改标记，不碰 updatedAt：项目的活跃时间
   *  记的是会话活动与常驻上下文，不是最后一次点按钮。归档也不解除目录绑定，
   *  目录监听、文件授权、会话索引全部保持原样。 */
  setProjectArchived(id: string, archived: boolean): ProjectRecord {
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

  updateSession(
    id: string,
    patch: Partial<
      Pick<SessionRecord, 'title' | 'status' | 'channelId' | 'modelId' | 'mcp' | 'skillPins' | 'expertId'>
    >,
  ): SessionRecord {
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

  /** 手动归档 / 取消归档。只改标记，不碰 updatedAt：侧栏时间和顺序记的是
   *  最后一次对话活动，不是最后一次点按钮。星标是纯标记，归档不动它。 */
  setSessionArchived(id: string, archived: boolean): SessionRecord {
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

  /** Replace the project's persistent reference-file list (relative paths). */
  setContextFiles(projectId: string, files: string[]): ProjectRecord {
    const project = this.getProject(projectId)
    if (!project) throw new Error('项目不存在')

    // Dedup, drop empties, sort for stable diffs and prompt output.
    const next = [...new Set(files.map((file) => file.trim()).filter(Boolean))].sort()
    const record: ProjectRecord = { ...project, contextFiles: next, updatedAt: Date.now() }
    this.data = {
      ...this.data,
      projects: this.data.projects.map((item) => (item.id === projectId ? record : item)),
    }
    this.flush()
    return record
  }

  /** 替换项目的库技能引用列表（按名引用，不复制实体）。 */
  setSkillRefs(projectId: string, names: string[]): ProjectRecord {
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

  load(): StoreShape {
    if (!existsSync(this.storePath)) return { version: 1, legacyMigrated: false, projects: [], sessions: [] }

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) {
        return { version: 1, legacyMigrated: false, projects: [], sessions: [] }
      }

      const record = parsed as Partial<StoreShape>
      return {
        version: 1,
        // Files written before the latch existed upgrade to "not migrated";
        // the boot IPC latches it as soon as the store holds sessions.
        legacyMigrated: record.legacyMigrated === true,
        projects: Array.isArray(record.projects)
          ? record.projects.map((project) => ({
              ...project,
              // 增量字段：旧记录没有引用列表；脏值（非字符串数组）一律当没写过。
              skillRefs: sanitizeNameList((project as ProjectRecord).skillRefs),
            }))
          : [],
        // Sessions written before mode switching existed default to agent.
        sessions: (Array.isArray(record.sessions) ? record.sessions : []).map((session) => {
          const mode: SessionMode = session.mode === 'chat' ? 'chat' : 'agent'
          // 手动排序已移除：早期版本写下的 `order` 在读取时丢掉，不要让一个没人读的
          // 字段继续在文件里传下去。
          const legacy = session as SessionRecord & { order?: unknown }
          delete legacy.order
          return {
            ...legacy,
            mode,
            // 星标是增量字段：旧记录读出来就是 undefined，脏值（非布尔）一律当作
            // 没写过，不让磁盘上的手误变成一个奇怪的标记。
            starred: session.starred === true ? true : undefined,
            // 分叉/派发字段是增量字段：旧记录读出来没有这一层，就当作普通
            // （顶层）会话，不让一个无法识别的 origin 或脏 id 变成列表里的幽灵分支。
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
            // Unknown/absent choices fall back to the mode default; recorded
            // names are kept as-is here and pruned against the live catalog on
            // every send.
            mcp:
              session.mcp === undefined
                ? defaultMcpChoice(mode)
                : normalizeMcpSessionChoice(session.mcp),
            // 对话指定技能是增量字段；脏值清洗同项目引用。
            skillPins: sanitizeNameList(session.skillPins),
            // 子会话档位是增量字段：只认两个合法值，其它一律当没写过（按
            // 「普通会话」处理），不让磁盘手误变成一条奇怪的授权规则。
            childWriteScope:
              session.childWriteScope === 'readonly' || session.childWriteScope === 'project-write'
                ? session.childWriteScope
                : undefined,
            // 会话级顾问是增量字段：只认非空字符串，脏值当没写过。
            expertId:
              typeof session.expertId === 'string' && session.expertId
                ? session.expertId
                : undefined,
          }
        }),
      }
    } catch {
      return { version: 1, legacyMigrated: false, projects: [], sessions: [] }
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.data)
  }
}

/** MCP default for a session that never chose one. */
export function defaultMcpChoice(mode: SessionMode): McpSessionChoice {
  return mode === 'chat' ? { mode: 'off' } : { mode: 'auto' }
}

/** 技能引用/指定列表的读取清洗：只留非空字符串，去重；非法输入当没写过。 */
function sanitizeNameList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const names = [...new Set(value.filter((item): item is string => typeof item === 'string' && item.trim() !== ''))]
  return names.length > 0 ? names : undefined
}

export function projectGrants(project: ProjectRecord): WorkspaceGrant[] {
  return [
    {
      root: toReal(project.root),
      mode: 'write',
      source: 'project',
      grantedAt: project.createdAt,
    },
  ]
}

/** Auto-title a fresh session from its first user input. */
export function deriveSessionTitle(currentTitle: string, input: string): string | null {
  if (currentTitle !== '新会话' && currentTitle !== '默认会话') return null
  const trimmed = input.trim().replace(/\s+/g, ' ')
  if (!trimmed) return null
  return trimmed.length > 30 ? `${trimmed.slice(0, 30)}…` : trimmed
}
