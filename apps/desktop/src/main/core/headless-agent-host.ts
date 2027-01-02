/**
 * H2-2：Headless Core 的 Agent HostRequest 适配起点。
 *
 * 第一版只开放不依赖交互弹层/浏览器/系统命令的纯数据能力：
 * memory / todo / task。审批、提问、页面工具、系统操作、子代理委派、
 * 项目交接等仍需要交互协议或桌面能力，统一返回明确的不支持错误。
 */
import type { HostRequest } from '@nioma/protocol'
import type { MemoryStore } from '../services/memory-store'
import type { ProjectSessionStore } from '../services/project-session-store'
import type { ProjectTodoStore } from '../services/project-todo-store'
import type { SessionTaskStore } from '../services/session-task-store'
import { createMemoryHostHandler } from '../services/memory-host'
import { createTaskHostHandler } from '../services/task-host'
import { workspaceGrants } from '../services/project-workspace'
import { assertInsideGrant } from '../services/workspace'
import type { InteractionBroker } from '../services/interaction-broker'

export interface HeadlessAgentHostDeps {
  store: ProjectSessionStore
  memoryStore: MemoryStore
  todoStore: ProjectTodoStore
  taskStore: SessionTaskStore
  onMemoryChanged?: (id: string) => void
  onTodosChanged?: (sessionId: string) => void
  onTasksChanged?: (sessionId: string) => void
  /** 可选交互 broker：提供后开放 approval/askUser/planApproval。 */
  interactions?: Pick<InteractionBroker, 'handleHostRequest'>
}

export function createHeadlessAgentHostHandler(
  deps: HeadlessAgentHostDeps,
): (request: HostRequest) => unknown {
  const sessionScope = (sessionId: string): string | undefined => {
    const session = deps.store.getSession(sessionId)
    return session?.mode === 'agent' ? session.projectId || undefined : undefined
  }

  const handleMemory = createMemoryHostHandler({
    memory: deps.memoryStore,
    session: (sessionId) => deps.store.getSession(sessionId),
    notify: (id) => deps.onMemoryChanged?.(id),
    // Headless host 第一版不接受带 runId 的模型写入（没有运行级上限登记），
    // 只允许不带 runId 的兼容路径（永不写全局）。
  })

  const handleTasks = createTaskHostHandler({
    projectStore: deps.store,
    taskStore: deps.taskStore,
    notify: (sessionId) => deps.onTasksChanged?.(sessionId),
  })

  return (request) => {
    switch (request.method) {
      case 'memoryList':
      case 'memoryAdd':
      case 'memoryUpdate':
      case 'memoryRemove':
        return handleMemory(request)

      case 'todoList':
      case 'todoAdd':
      case 'todoToggle':
      case 'todoRemove': {
        const { sessionId } = request.payload
        const scope = sessionScope(sessionId)
        const changed = (): void => deps.onTodosChanged?.(sessionId)
        switch (request.method) {
          case 'todoList':
            deps.todoStore.migrateSession(sessionId, scope)
            return {
              items: deps.todoStore.list(scope).map((item) => ({
                id: item.id,
                text: item.text,
                done: item.done,
                ...(item.projectId ? { projectId: item.projectId } : {}),
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
              })),
            }
          case 'todoAdd': {
            const text = request.payload.text.trim()
            if (!text) throw new Error('待办内容不能为空')
            const item = deps.todoStore.add(scope, text)
            changed()
            return { item }
          }
          case 'todoToggle': {
            const item = deps.todoStore.toggle(scope, request.payload.id)
            changed()
            return { item }
          }
          case 'todoRemove': {
            deps.todoStore.remove(scope, request.payload.id)
            changed()
            return { removed: true }
          }
        }
      }

      case 'taskList':
      case 'taskPlan':
      case 'taskSetStatus':
      case 'taskClear':
        return handleTasks(request)

      case 'projectWriteCheck': {
        const { sessionId, paths } = request.payload
        const session = deps.store.getSession(sessionId)
        const project = session?.mode === 'agent' ? deps.store.getProject(session.projectId) : undefined
        if (!session || !project) {
          return { allowed: false, message: '会话不存在或未绑定项目，拒绝写入' }
        }
        const writeGrants = workspaceGrants(project).filter((grant) => grant.mode === 'write')
        if (writeGrants.length === 0) {
          return { allowed: false, message: '项目工作区没有写授权，拒绝写入' }
        }
        try {
          for (const path of Array.isArray(paths) ? paths : []) {
            assertInsideGrant(path, writeGrants)
          }
          return { allowed: true }
        } catch {
          return { allowed: false, message: '目标不在当前项目写授权范围内，拒绝写入' }
        }
      }

      case 'approval':
      case 'askUser':
      case 'planApproval':
        if (deps.interactions) return deps.interactions.handleHostRequest(request)
        throw new Error(`Headless 模式暂不支持 Host 方法：${request.method}`)

      default:
        throw new Error(`Headless 模式暂不支持 Host 方法：${request.method}`)
    }
  }
}
