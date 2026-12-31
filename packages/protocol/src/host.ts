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
  PageActResult,
  PageExtractInput,
  PageExtractResult,
  PageFindQuery,
  PageObservation,
  PageOpenInput,
  PageOpenResult,
  PageScreenshotResult,
  PageState,
  PageViewState,
  PageWaitCondition,
  PageWaitResult,
} from './page'
import type { MemoryItem } from './memory'
import type { SessionTaskItem, TodoItem } from './session'
import type { DelegationOutcome, DelegationTask } from './agent'
import type {
  DirectoryGrantInfo,
  DirectoryGrantMode,
  DirectoryGrantScope,
  ProtectedWriteOperation,
} from './grant'
import type { SystemCapabilities, SystemOperationRequest, SystemOperationResult } from './system'
import type { DependencyScanRequest, DependencyScanResult } from './dependency'
import type { ProjectHandoffInput, ProjectHandoffRecordResult } from './handoff'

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
  /** 临时目录授权：模型只能发起请求，真正授权由用户在弹层里选择。 */
  'requestDirectoryGrant',
  /** 跨平台受控系统操作（查询 / 安装 / 启动服务），经审执行。 */
  'systemOperation',
  /** 依赖清单 / 锁文件的只读解析与报告写入。 */
  'dependencyScan',
  /** 记录一份项目转交数据（项目 ID 由主进程按登记表补全，模型不能自行填写）。 */
  'projectHandoff',
  /**
   * 写入前按最新项目登记表复核（B1.1 项目保护）。
   *
   * 写工具在真正落盘前调用，裁决留在主进程：目录先获写授权、之后才被导入为
   * 项目时，下一次写入会立刻被挡住。
   */
  'projectWriteCheck',
  /** utilityProcess 侧日志上报（加密模式经主进程写密文，runtime 不直接落盘）。 */
  'auditLog',
  'terminalLog',
  /** 加密附件受控读取：按虚拟路径只返回当前会话内附件内容，不暴露物理路径。 */
  'attachmentRead',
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
  /**
   * `runId` 由运行时注入（模型工具参数里拿不到），主进程据此取本轮写入上限；
   * 可选以保持对旧调用方 / 单元测试的兼容。
   */
  memoryList: { sessionId: string; runId?: string }
  memoryAdd: { sessionId: string; runId?: string; text: string }
  memoryUpdate: { sessionId: string; runId?: string; id: string; text: string }
  memoryRemove: { sessionId: string; runId?: string; id: string }
  todoList: { sessionId: string }
  todoAdd: { sessionId: string; text: string }
  todoToggle: { sessionId: string; id: string }
  todoRemove: { sessionId: string; id: string }
  /**
   * 会话任务进度。作用域就是会话本身（不像待办要落到项目桶），
   * 所以这里带 sessionId 是真实的归属，不是用来换算作用域的键。
   */
  /**
   * mode='resume' 才把旧计划绑定到本轮；缺省 view 只读查看，不接管旧任务。
   * history=true 列出同项目其他会话的可继续任务摘要（仅用户明确要求继续历史任务时调用）；
   * resumeFrom=源会话 ID 把那份旧计划显式接入当前会话并绑定本轮（第十九轮）。
   */
  taskList: {
    sessionId: string
    runId?: string
    mode?: 'view' | 'resume'
    history?: boolean
    resumeFrom?: string
    goal?: string
  }
  taskPlan: { sessionId: string; steps: string[]; runId?: string; goal?: string }
  taskSetStatus: {
    sessionId: string
    id: string
    status:
      | 'pending'
      | 'in_progress'
      | 'completed'
      | 'blocked'
      | 'cancelled'
      | 'skipped'
      | 'not_applicable'
    blockReason?: string
    turnId?: string
    runId?: string
  }
  taskClear: { sessionId: string; runId?: string }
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
  /**
   * 请求临时目录授权。模型只能给出用途与希望的文件集合/模式，用户从已登记
   * 项目多选或原生选择器添加后才产生有效授权（绑定会话 / 轮次 / 权限 / 有效期）。
   */
  requestDirectoryGrant: {
    sessionId: string
    runId: string
    purpose: string
    mode?: DirectoryGrantMode
    scope?: DirectoryGrantScope
    files?: string[]
  }
  systemOperation: SystemOperationRequest & { sessionId: string; runId: string }
  dependencyScan: DependencyScanRequest & { sessionId: string; runId: string }
  /** 记录一份项目转交内容：`projectRoot` 决定项目归属（主进程解析 ID），内容由模型给出。 */
  projectHandoff: ProjectHandoffInput & { sessionId: string }
  /**
   * 写入 / 删除 / 移动前的项目保护复核。
   *
   * `paths` 是本次操作涉及的全部路径（移动 / 重命名同时包含源与目标）；
   * `sessionId` 由宿主的运行时上下文确定，模型不能伪造（模型看不见这个字段）。
   * `operation` 只是给主进程提示，裁决只看路径与项目登记表的位置关系。
   */
  projectWriteCheck: {
    sessionId: string
    operation: ProtectedWriteOperation
    paths: string[]
  }
  auditLog: { entry: Record<string, unknown> }
  terminalLog: { issue: Record<string, unknown> }
  attachmentRead: { sessionId: string; attachmentId: string }
}

/** 同一项目里可继续的历史任务摘要（不包含完整消息正文）。 */
export interface TaskHistorySummary {
  sessionId: string
  title?: string
  goal?: string
  total: number
  completed: number
  open: number
  updatedAt: number
}

/** 跨会话恢复的结构化结果（第二十轮）：成功或拒绝都带机器可读 code。 */
export interface TaskResumeOutcome {
  ok: boolean
  code?: string
  message?: string
  sourceSessionId?: string
  resumed?: boolean
  /** 目标计划已由同一来源恢复过：幂等返回现有计划，不覆盖进度。 */
  alreadyResumed?: boolean
  /** 源计划在首次恢复后发生了变化（仍不静默覆盖目标进度）。 */
  sourceChanged?: boolean
  conflict?: {
    kind: 'target-open-plan' | 'target-completed-plan'
    total: number
    open: number
    completed: number
  }
  source?: {
    total: number
    completed: number
    open: number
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
  taskList: { items: SessionTaskItem[]; projectHistory?: TaskHistorySummary[]; resume?: TaskResumeOutcome }
  taskPlan: { items: SessionTaskItem[] }
  taskSetStatus: { item: SessionTaskItem; items?: SessionTaskItem[] }
  taskClear: { removed: number }
  delegateAgents: { results: DelegationOutcome[] }
  pageOpen: PageOpenResult
  pageObserve: PageObservation
  pageAct: PageActResult
  pageExtract: PageExtractResult
  pageScreenshot: PageScreenshotResult
  pageFind: PageObservation
  pageWait: PageWaitResult
  pageEvaluate: { pageId: string; url: string; result: unknown }
  pageClose: { closed: boolean }
  pageTabs: PageViewState | null
  requestDirectoryGrant: {
    decision: 'approved' | 'denied' | 'cancelled' | 'timeout'
    /** 实际创建的授权（approved 时非空）。 */
    grants: DirectoryGrantInfo[]
    /** 会话当前可用平台能力（无授权时也返回，便于模型说明缺什么）。 */
    message?: string
  }
  systemOperation: SystemOperationResult
  dependencyScan: DependencyScanResult
  projectHandoff: ProjectHandoffRecordResult
  projectWriteCheck: {
    allowed: boolean
    /** 拒绝时的中文说明（含命中的项目与真实路径）。 */
    message?: string
    /** 命中的受保护项目（用于界面与模型展示）。 */
    projects?: Array<{ id: string; name: string; root: string; relation: 'root' | 'child' | 'ancestor' }>
  }
  auditLog: { ok: true }
  terminalLog: { ok: true }
  attachmentRead: { data: string; size: number; name: string; mimeType: string }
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