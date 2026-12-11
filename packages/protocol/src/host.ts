/**
 * Reverse RPC: runtime (utilityProcess) → main (host).
 * Some capabilities only exist in the main process (e.g. hidden BrowserWindow
 * for web search, or dialogs that need the renderer). The runtime sends a
 * HostRequest over the same MessagePort and the host answers with a
 * RuntimeResponse-shaped message.
 */

import type { ApprovalPayload, AskUserPayload, PlanPayload } from './interaction'
import type {
  PageActInput,
  PageExtractInput,
  PageExtractResult,
  PageFindQuery,
  PageObservation,
  PageOpenInput,
  PageScreenshotResult,
  PageState,
  PageViewState,
  PageWaitCondition,
  PageWaitResult,
} from './page'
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
  /**
   * 页面能力：需要 BrowserWindow/WebContents，只能在主进程实现。
   * 判据是「是否需要窗口」——`web_fetch` 不需要，所以它跑在 runtime 而不在这里。
   */
  'pageOpen',
  'pageObserve',
  'pageAct',
  'pageExtract',
  'pageScreenshot',
  'pageFind',
  'pageWait',
  'pageEvaluate',
  'pageClose',
  'pageTabs',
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
  pageOpen: { sessionId: string } & PageOpenInput
  pageObserve: { sessionId: string; maxElements?: number }
  pageAct: { sessionId: string } & PageActInput
  pageExtract: { sessionId: string } & PageExtractInput
  pageScreenshot: { sessionId: string; fullPage?: boolean }
  pageFind: { sessionId: string } & PageFindQuery
  pageWait: { sessionId: string; condition: PageWaitCondition; timeoutMs?: number }
  pageEvaluate: { sessionId: string; script: string }
  pageClose: { sessionId: string }
  /** 标签管理：list / select / close。 */
  pageTabs: { sessionId: string; action: 'list' | 'select' | 'close'; pageId?: string }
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
  pageOpen: PageState
  pageObserve: PageObservation
  pageAct: PageState
  pageExtract: PageExtractResult
  pageScreenshot: PageScreenshotResult
  pageFind: PageObservation
  pageWait: PageWaitResult
  pageEvaluate: { pageId: string; url: string; result: unknown }
  pageClose: { closed: boolean }
  pageTabs: PageViewState | null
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