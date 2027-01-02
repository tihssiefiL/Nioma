import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectSessionStore } from '../services/project-session-store'
import { SessionLog } from '../services/session-log'
import { FileService } from '../services/file-service'
import { GitService } from '../services/git-service'
import { exportSessionJson, exportSessionMarkdown, searchSessions } from '../services/session-search'
import { resolveWorkspacePath } from '../services/project-workspace'
import { assertWorkspaceReadable, workspaceRootOf } from '../services/workspace-authorization'
import { MemoryStore } from '../services/memory-store'
import { ScheduleStore } from '../services/schedule-store'
import { ProjectTodoStore } from '../services/project-todo-store'
import { SessionTaskStore } from '../services/session-task-store'
import { isSessionTaskStatus, type AgentChannel, type HostRequest, type ScheduleInput } from '@nioma/protocol'
import { createHeadlessPlatform, type CorePlatform } from './platform'
import { CoreEventBus } from './event-bus'
import { createHeadlessAgentHostHandler } from './headless-agent-host'
import { HeadlessAgentService, type AgentRuntimeLike } from './agent-service'
import { InteractionBroker } from '../services/interaction-broker'

const EVENT_METHODS = new Set([
  'projects.add',
  'projects.remove',
  'projects.rename',
  'projects.setArchived',
  'sessions.create',
  'sessions.remove',
  'sessions.rename',
  'sessions.setArchived',
  'sessions.setStarred',
  'sessions.plan',
  'sessions.taskStatus',
  'sessions.taskClear',
  'files.create',
  'files.write',
  'files.delete',
  'files.move',
  'memory.add',
  'memory.remove',
  'memory.setEnabled',
  'schedules.create',
  'schedules.update',
  'schedules.remove',
  'todos.add',
  'todos.toggle',
  'todos.remove',
])

export interface CoreAppOptions {
  platform?: CorePlatform
  configDir?: string
  version?: string
  /** Headless Agent 运行时（Node transport 或测试替身）；不传时 agent.* 端点返回未启用。 */
  agentRuntime?: AgentRuntimeLike
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('参数必须是对象')
  }
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, key: string, max = 512): string {
  const value = record[key]
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`参数 ${key} 无效`)
  }
  return value
}

function optionalNumber(record: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`参数 ${key} 无效`)
  return Math.max(min, Math.min(max, Math.trunc(value)))
}

/**
 * H1 Core 组合根：只组合纯 TS 核心服务与平台信息，不 import Electron。
 * Headless（HTTP/stdio/UDS）与后续独立 Core 共用；桌面壳 Tiếp着走自己的 Electron 适配层。
 */
export class CoreApp {
  readonly platform: CorePlatform
  readonly configDir: string
  readonly store: ProjectSessionStore
  readonly sessionLog: SessionLog
  readonly fileService: FileService
  readonly gitService: GitService
  readonly memoryStore: MemoryStore
  readonly scheduleStore: ScheduleStore
  readonly todoStore: ProjectTodoStore
  readonly taskStore: SessionTaskStore
  readonly events = new CoreEventBus()
  readonly agentHostHandler: (request: HostRequest) => unknown
  readonly agentService: HeadlessAgentService | null
  readonly interactions: InteractionBroker | null

  constructor(options: CoreAppOptions = {}) {
    this.platform =
      options.platform ??
      createHeadlessPlatform({
        ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
        ...(options.version !== undefined ? { version: options.version } : {}),
      })
    this.configDir = this.platform.paths.configDir
    this.store = new ProjectSessionStore(join(this.configDir, 'projects.json'))
    this.sessionLog = new SessionLog(join(this.configDir, 'sessions'))
    this.fileService = new FileService()
    this.gitService = new GitService()
    this.memoryStore = new MemoryStore(join(this.configDir, 'memory.json'))
    this.scheduleStore = new ScheduleStore(join(this.configDir, 'schedules.json'))
    this.todoStore = new ProjectTodoStore(join(this.configDir, 'todos.json'), join(this.configDir, 'sessions'))
    this.taskStore = new SessionTaskStore(join(this.configDir, 'sessions'))
    const interactions = options.agentRuntime
      ? new InteractionBroker({
          emit: (event) => this.events.emit('agent.event', event),
        })
      : null
    this.interactions = interactions
    this.agentHostHandler = createHeadlessAgentHostHandler({
      store: this.store,
      memoryStore: this.memoryStore,
      todoStore: this.todoStore,
      taskStore: this.taskStore,
      ...(interactions ? { interactions } : {}),
    })
    this.agentService = options.agentRuntime
      ? new HeadlessAgentService({
          store: this.store,
          sessionLog: this.sessionLog,
          events: this.events,
          runtime: options.agentRuntime,
          hostHandler: (request) => this.agentHostHandler(request),
          ...(interactions ? { interactions } : {}),
          todoStore: this.todoStore,
          taskStore: this.taskStore,
        })
      : null
  }

  async dispose(): Promise<void> {
    await this.agentService?.dispose()
    this.interactions?.cancelAll()
  }

  private projectOf(params: Record<string, unknown>) {
    const projectId = requireString(params, 'projectId', 128)
    const project = this.store.getProject(projectId)
    if (!project) throw new Error('项目不存在')
    return project
  }

  private agentChannelOf(params: Record<string, unknown>): AgentChannel {
    const rawChannel = asRecord(params.channel)
    const channel: AgentChannel = {
      provider: requireString(rawChannel, 'provider', 128),
      baseUrl: requireString(rawChannel, 'baseUrl', 2048),
      modelId: requireString(rawChannel, 'modelId', 256),
      apiKey: requireString(rawChannel, 'apiKey', 4096),
    }
    if (!/^https?:\/\//i.test(channel.baseUrl)) throw new Error('参数 channel.baseUrl 无效')
    return channel
  }

  private todoScope(params: Record<string, unknown>): string | undefined {
    if (params.projectId === undefined || params.projectId === null || params.projectId === '') return undefined
    const projectId = requireString(params, 'projectId', 128)
    if (!this.store.getProject(projectId)) throw new Error('项目不存在')
    return projectId
  }

  async dispatch(method: string, rawParams?: unknown): Promise<unknown> {
    const result = await this.dispatchCore(method, rawParams)
    if (EVENT_METHODS.has(method)) this.events.emit(method, result)
    return result
  }

  private async dispatchCore(method: string, rawParams?: unknown): Promise<unknown> {
    const params = rawParams === undefined ? {} : asRecord(rawParams)
    switch (method) {
      case 'health':
        return {
          ok: true,
          mode: 'headless',
          version: this.platform.appInfo.version,
          pid: process.pid,
          platform: this.platform.appInfo.platform,
          arch: this.platform.appInfo.arch,
        }
      case 'projects.list':
        return this.store.listProjects()
      case 'projects.add': {
        const root = requireString(params, 'root', 4096)
        if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error('项目目录不存在')
        const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined
        return this.store.createProject({ name: name ?? root, root })
      }
      case 'sessions.list': {
        const projectId = typeof params.projectId === 'string' ? params.projectId : undefined
        if (projectId !== undefined) {
          if (!this.store.getProject(projectId)) throw new Error('项目不存在')
          return this.store.listSessions(projectId)
        }
        return this.store.listAllSessions()
      }
      case 'sessions.create': {
        const project = this.projectOf(params)
        const title = typeof params.title === 'string' && params.title.trim() ? params.title.trim().slice(0, 120) : '新会话'
        const mode = params.mode === 'chat' ? 'chat' : 'agent'
        return this.store.createSession({
          projectId: project.id,
          title,
          mode,
          channelId: typeof params.channelId === 'string' ? params.channelId : '',
          modelId: typeof params.modelId === 'string' ? params.modelId : '',
        })
      }
      case 'sessions.history': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        const limit = optionalNumber(params, 'limit', 1, 200) ?? 80
        const beforeTurnId = typeof params.beforeTurnId === 'string' && params.beforeTurnId ? params.beforeTurnId : undefined
        return beforeTurnId
          ? await this.sessionLog.readTurnsBeforeAsync(sessionId, beforeTurnId, limit)
          : await this.sessionLog.readRecentTurnsAsync(sessionId, limit)
      }
      case 'sessions.export': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        const format = params.format === 'json' ? 'json' : 'markdown'
        const deps = { store: this.store, log: this.sessionLog }
        const content = format === 'json'
          ? exportSessionJson(deps, sessionId)
          : exportSessionMarkdown(deps, sessionId)
        return { format, content }
      }
      case 'todos.list': {
        const scope = this.todoScope(params)
        return this.todoStore.list(scope)
      }
      case 'todos.add': {
        const scope = this.todoScope(params)
        return this.todoStore.add(scope, requireString(params, 'text', 4000))
      }
      case 'todos.toggle': {
        const scope = this.todoScope(params)
        return this.todoStore.toggle(scope, requireString(params, 'id', 128))
      }
      case 'todos.remove': {
        const scope = this.todoScope(params)
        const id = requireString(params, 'id', 128)
        this.todoStore.remove(scope, id)
        return { removed: id }
      }
      case 'sessions.tasks': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        return this.taskStore.list(sessionId)
      }
      case 'sessions.plan': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        if (!Array.isArray(params.steps) || params.steps.some((item) => typeof item !== 'string')) {
          throw new Error('参数 steps 无效')
        }
        const goal = typeof params.goal === 'string' && params.goal.trim() ? params.goal.trim() : undefined
        return this.taskStore.plan(sessionId, params.steps as string[], goal ? { goal } : {})
      }
      case 'sessions.taskStatus': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        const taskId = requireString(params, 'taskId', 128)
        if (!isSessionTaskStatus(params.status)) throw new Error('任务状态无效')
        const blockReason = typeof params.blockReason === 'string' ? params.blockReason : undefined
        return this.taskStore.setStatus(sessionId, taskId, params.status, blockReason ? { blockReason } : {})
      }
      case 'sessions.taskClear': {
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        return { removed: this.taskStore.clear(sessionId) }
      }
      case 'sessions.remove': {
        if (!Array.isArray(params.sessionIds) || params.sessionIds.some((id) => typeof id !== 'string' || !id)) {
          throw new Error('参数 sessionIds 无效')
        }
        const ids = params.sessionIds as string[]
        this.store.removeSessions(ids)
        return { removed: ids.length }
      }
      case 'agent.send': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const sessionId = requireString(params, 'sessionId', 128)
        const input = requireString(params, 'input', 200_000)
        const channel = this.agentChannelOf(params)
        const tools = params.tools === 'auto' ? 'auto' : 'off'
        return this.agentService.send({ sessionId, input, channel, tools })
      }
      case 'agent.context': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        return this.agentService.context(sessionId, this.agentChannelOf(params))
      }
      case 'agent.compact': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const sessionId = requireString(params, 'sessionId', 128)
        if (!this.store.getSession(sessionId)) throw new Error('会话不存在')
        return this.agentService.compact(sessionId, this.agentChannelOf(params))
      }
      case 'agent.stop': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const sessionId = requireString(params, 'sessionId', 128)
        return this.agentService.stop(sessionId)
      }
      case 'agent.status': {
        const pid = this.agentService?.runtimePid()
        return {
          enabled: this.agentService !== null,
          runs: this.agentService?.activeRuns() ?? [],
          ...(typeof pid === 'number' ? { runtimePid: pid } : {}),
        }
      }
      case 'agent.interactions': {
        return { pending: this.agentService?.listInteractions() ?? [] }
      }
      case 'agent.activate': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const interactionId = requireString(params, 'interactionId', 128)
        return this.agentService.activateInteraction(interactionId)
      }
      case 'agent.respond': {
        if (!this.agentService) throw new Error('Headless Agent 运行时未启用')
        const interactionId = requireString(params, 'interactionId', 128)
        return this.agentService.respondInteraction(
          interactionId,
          params.payload,
          params.source === 'controller' ? 'controller' : 'user',
        )
      }
      case 'sessions.search': {
        const query = requireString(params, 'query', 200)
        const options: { projectId?: string; mode?: 'agent' | 'chat'; limit?: number; perSessionLimit?: number } = {}
        if (typeof params.projectId === 'string' && params.projectId) options.projectId = params.projectId
        if (params.mode === 'agent' || params.mode === 'chat') options.mode = params.mode
        const limit = optionalNumber(params, 'limit', 1, 500)
        if (limit !== undefined) options.limit = limit
        const perSessionLimit = optionalNumber(params, 'perSessionLimit', 1, 100)
        if (perSessionLimit !== undefined) options.perSessionLimit = perSessionLimit
        return searchSessions({ store: this.store, log: this.sessionLog }, query, options)
      }
      case 'files.tree': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '读取项目文件')
        return this.fileService.list(workspaceRootOf(project))
      }
      case 'files.read': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        const target = resolveWorkspacePath(project, requested, 'read')
        return this.fileService.read(target.root, target.rel)
      }
      case 'files.create': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        const target = resolveWorkspacePath(project, requested, 'write')
        return this.fileService.create(target.root, target.rel)
      }
      case 'files.write': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        if (typeof params.content !== 'string') throw new Error('参数 content 无效')
        if (params.expectedSha256 !== undefined && typeof params.expectedSha256 !== 'string') {
          throw new Error('参数 expectedSha256 无效')
        }
        const target = resolveWorkspacePath(project, requested, 'write')
        return this.fileService.write(
          target.root,
          target.rel,
          params.content,
          params.expectedSha256 !== undefined ? { expectedSha256: params.expectedSha256 } : {},
        )
      }
      case 'files.stat': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        const target = resolveWorkspacePath(project, requested, 'read')
        return this.fileService.stat(target.root, target.rel)
      }
      case 'files.delete': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        const target = resolveWorkspacePath(project, requested, 'write')
        this.fileService.delete(target.root, target.rel)
        return { deleted: true }
      }
      case 'files.move': {
        const project = this.projectOf(params)
        const from = resolveWorkspacePath(project, requireString(params, 'from', 4096), 'write')
        const to = resolveWorkspacePath(project, requireString(params, 'to', 4096), 'write')
        if (from.link !== to.link) throw new Error('不支持跨工作区移动文件')
        return { path: this.fileService.move(from.root, from.rel, to.rel) }
      }
      case 'projects.remove': {
        const project = this.projectOf(params)
        this.store.removeProject(project.id)
        return { removed: project.id }
      }
      case 'projects.rename': {
        const project = this.projectOf(params)
        return this.store.renameProject(project.id, requireString(params, 'name', 200))
      }
      case 'projects.setArchived': {
        const project = this.projectOf(params)
        if (typeof params.archived !== 'boolean') throw new Error('参数 archived 无效')
        return this.store.setProjectArchived(project.id, params.archived)
      }
      case 'sessions.rename': {
        const id = requireString(params, 'id', 128)
        return this.store.renameSession(id, requireString(params, 'title', 500))
      }
      case 'sessions.setArchived': {
        const id = requireString(params, 'id', 128)
        if (typeof params.archived !== 'boolean') throw new Error('参数 archived 无效')
        return this.store.setSessionArchived(id, params.archived)
      }
      case 'sessions.setStarred': {
        const id = requireString(params, 'id', 128)
        if (typeof params.starred !== 'boolean') throw new Error('参数 starred 无效')
        return this.store.setSessionStarred(id, params.starred)
      }
      case 'memory.status':
        return this.memoryStore.getStatus()
      case 'memory.list':
        return this.memoryStore.all()
      case 'memory.add': {
        const text = requireString(params, 'text', 4000)
        const scope = params.scope === 'project' || params.scope === 'session' ? params.scope : 'global'
        return this.memoryStore.add({
          text,
          ...(scope !== 'global' ? { scope } : {}),
          ...(typeof params.projectId === 'string' && params.projectId ? { projectId: params.projectId } : {}),
          ...(typeof params.sessionId === 'string' && params.sessionId ? { sessionId: params.sessionId } : {}),
        })
      }
      case 'memory.remove': {
        const id = requireString(params, 'id', 128)
        this.memoryStore.remove(id)
        return { removed: id }
      }
      case 'memory.setEnabled': {
        if (typeof params.enabled !== 'boolean') throw new Error('参数 enabled 无效')
        this.memoryStore.setEnabled(params.enabled)
        return { enabled: this.memoryStore.isEnabled() }
      }
      case 'schedules.list':
        return this.scheduleStore.list()
      case 'schedules.create': {
        const input = asRecord(params.input ?? params)
        return this.scheduleStore.create(input as unknown as ScheduleInput)
      }
      case 'schedules.update': {
        const id = requireString(params, 'id', 128)
        const patch = asRecord(params.patch ?? {})
        return this.scheduleStore.update(id, patch as Partial<ScheduleInput> & { enabled?: boolean })
      }
      case 'schedules.remove': {
        const id = requireString(params, 'id', 128)
        this.scheduleStore.remove(id)
        return { removed: id }
      }
      case 'git.status': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '读取 Git 状态')
        return this.gitService.status(workspaceRootOf(project))
      }
      case 'git.diff': {
        const project = this.projectOf(params)
        const requested = requireString(params, 'path', 4096)
        const target = resolveWorkspacePath(project, requested, 'read')
        if (target.link) throw new Error('Git diff 仅支持项目根内路径')
        return this.gitService.diff(workspaceRootOf(project), target.rel, params.staged === true)
      }
      case 'git.inspect': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '查看 Git 信息')
        return this.gitService.inspect(workspaceRootOf(project))
      }
      case 'git.log': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '查看 Git 信息')
        const limit = optionalNumber(params, 'limit', 1, 500) ?? 50
        return this.gitService.log(workspaceRootOf(project), limit, params.allBranches === true)
      }
      case 'git.commitDetail': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '查看 Git 信息')
        return this.gitService.commitDetail(workspaceRootOf(project), requireString(params, 'hash', 128))
      }
      case 'git.branches': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '查看 Git 信息')
        return this.gitService.branches(workspaceRootOf(project))
      }
      case 'git.remotes': {
        const project = this.projectOf(params)
        assertWorkspaceReadable(project, '查看 Git 信息')
        return this.gitService.remotes(workspaceRootOf(project))
      }
      default:
        throw new Error(`未知方法：${method}`)
    }
  }
}
