/**
 * Reverse RPC: runtime (utilityProcess) → main (host).
 * Some capabilities only exist in the main process (e.g. hidden BrowserWindow
 * for web search, or dialogs that need the renderer). The runtime sends a
 * HostRequest over the same MessagePort and the host answers with a
 * RuntimeResponse-shaped message.
 */

import type { ApprovalPayload, AskUserPayload, PlanPayload } from './interaction'
import type { MemoryItem } from './memory'
import type { SessionTaskItem, TodoItem } from './session'
import type { DelegationOutcome, DelegationTask } from './agent'

export const HOST_METHODS = [
  'webSearch',
  'approval',
  'askUser',
  'planApproval',
  'memoryList',
  'memoryAdd',
  'memoryUpdate',
  'memoryRemove',
  'todoList',
  'todoAdd',
  'todoToggle',
  'todoRemove',
  'taskList',
  'taskPlan',
  'taskSetStatus',
  'taskClear',
  'delegateAgents',
] as const
export type HostMethod = (typeof HOST_METHODS)[number]

export interface HostPayloadMap {
  webSearch: { query: string; maxResults?: number }
  approval: ApprovalPayload
  askUser: AskUserPayload
  /** 执行方案审批：与 approval 共用弹层，但面向“整件事怎么做”。 */
  planApproval: PlanPayload
  /**
   * Memory and todo tools carry the session id instead of a project id: the
   * host resolves the scope from the session, so an agent session writes into
   * its project bucket and a chat session stays global. The model never picks
   * a scope of its own.
   */
  memoryList: { sessionId: string }
  memoryAdd: { sessionId: string; text: string }
  memoryUpdate: { sessionId: string; id: string; text: string }
  memoryRemove: { sessionId: string; id: string }
  todoList: { sessionId: string }
  todoAdd: { sessionId: string; text: string }
  todoToggle: { sessionId: string; id: string }
  todoRemove: { sessionId: string; id: string }
  /**
   * 会话任务进度。作用域就是会话本身（不像待办要落到项目桶），
   * 所以这里带 sessionId 是真实的归属，不是用来换算作用域的键。
   */
  taskList: { sessionId: string }
  taskPlan: { sessionId: string; steps: string[] }
  taskSetStatus: {
    sessionId: string
    id: string
    status: 'pending' | 'in_progress' | 'completed' | 'blocked'
    blockReason?: string
    turnId?: string
  }
  taskClear: { sessionId: string }
  /**
   * Spawn child sessions for these sub-tasks and wait until every one of them
   * finishes. The host owns child creation, permissions and cancellation; the
   * runtime only blocks on the answer, so the parent's turn resumes with real
   * results instead of guesses.
   */
  delegateAgents: {
    sessionId: string
    /** Parent run, so stopping the parent can stop its children too. */
    runId: string
    items: DelegationTask[]
    /** Whole-batch deadline; children still running are cancelled on expiry. */
    timeoutMs?: number
  }
}

/** Return shapes for the host-only tools, kept next to their payloads. */
export interface HostResultMap {
  memoryList: { items: MemoryItem[] }
  memoryAdd: { item: MemoryItem; duplicated?: boolean }
  memoryUpdate: { item: MemoryItem }
  memoryRemove: { removed: boolean }
  todoList: { items: TodoItem[] }
  todoAdd: { item: TodoItem }
  todoToggle: { item: TodoItem }
  todoRemove: { removed: boolean }
  taskList: { items: SessionTaskItem[] }
  taskPlan: { items: SessionTaskItem[] }
  taskSetStatus: { item: SessionTaskItem }
  taskClear: { removed: number }
  delegateAgents: { results: DelegationOutcome[] }
}


export type HostRequest = {
  [M in HostMethod]: {
    kind: 'request'
    id: string
    method: M
    payload: HostPayloadMap[M]
  }
}[HostMethod]

/** One normalized web search hit. */
export interface WebSearchResult {
  title: string
  url: string
  snippet: string
}

export function createHostRequest<M extends HostMethod>(
  id: string,
  method: M,
  payload: HostPayloadMap[M],
): HostRequest {
  return { kind: 'request', id, method, payload } as HostRequest
}

export function isHostRequest(value: unknown): value is HostRequest {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    record.kind === 'request' &&
    typeof record.id === 'string' &&
    typeof record.method === 'string' &&
    (HOST_METHODS as readonly string[]).includes(record.method)
  )
}