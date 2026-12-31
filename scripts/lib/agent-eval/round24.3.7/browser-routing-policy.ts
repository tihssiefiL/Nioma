/**
 * Round 24.3.7：页面任务的工具路由优先级（隔离实验，默认关闭）。
 *
 * 目标：24.3.6 证明仅靠提示词不能稳定阻止模型在页面任务里先做 bash/find/read 探索。
 * 这里在「既有工具加载框架」之上给出一个可逆的优先级策略：
 * - 只在隔离实验开关打开、且高置信度页面任务（有明确入口、纯页面操作）时生效；
 * - 优先提供页面工具与最小交互/交付工具；
 * - 把无关文件探索工具降为「延迟发现」，不是删除授权：一次合理需求即可恢复完整已授权工具集；
 * - 不改变 A/D 公平配对、不改变生产默认加载策略、不绕过 WorkspaceGrant / 工具授权 / 审批；
 * - 不按场景 ID、固定端口或固定按钮文案路由。
 *
 * 复用 24.3.5 的浏览器任务意图判定（decideBrowserExecutionPolicy），不新增第二套意图分类。
 */
import {
  BROWSER_PAGE_TOOL_NAMES,
  decideBrowserExecutionPolicy,
  type BrowserPolicyGuidanceMode,
} from '../round24.3.5/browser-execution-policy'

/** 隔离实验标记：用于在诊断里与 A/D 基线区分（A 基线永不带此标记）。 */
export const BROWSER_ROUTING_EXPERIMENT_TAG = 'browser_tool_routing' as const

/** 页面任务优先提供的页面工具（顺序稳定，便于快照对比）。 */
export const BROWSER_PRIORITY_TOOL_NAMES: readonly string[] = [...BROWSER_PAGE_TOOL_NAMES]

/** 页面任务里常驻的最小交互/交付工具（不阻塞提问、交付与步骤计划）。 */
export const MINIMAL_INTERACTION_TOOL_NAMES: readonly string[] = [
  'ask_user',
  'present',
  'task_plan',
  'task_set_status',
  'task_list',
  'skill',
]

/** 初始降低优先级的文件/命令探索工具（延迟发现，可恢复，不删除授权）。 */
export const DEFERRABLE_EXPLORATION_TOOLS: readonly string[] = [
  'bash',
  'bash_background',
  'shell_run',
  'read',
  'write',
  'edit',
  'find',
  'grep',
  'job_output',
  'job_cancel',
]

export interface BrowserRoutingInput {
  userInput: string
  visibleContext?: string[]
  /** 运行时已授权且可用的工具名；省略表示未知（不据此裁剪）。 */
  availableTools?: readonly string[]
  entryUnreachable?: boolean
  /** 隔离实验开关：默认 false，生产与 A 基线不受影响。 */
  experimentEnabled?: boolean
  /** 本会话已恢复完整工具集：恢复后保持完整（单调，不自动回落）。 */
  alreadyRestored?: boolean
}

export interface BrowserRoutingDecision {
  /** 是否应用优先级路由。 */
  applied: boolean
  experimentTag: typeof BROWSER_ROUTING_EXPERIMENT_TAG | null
  browserTask: boolean
  guidanceMode: BrowserPolicyGuidanceMode
  /** 本轮优先暴露的工具。 */
  prioritizedTools: string[]
  /** 延迟发现的工具（仍保持授权，可随时恢复）。 */
  deferredTools: string[]
  /** 回退到完整已授权工具集时应保留的完整列表（availableTools 已知时）。 */
  fallbackFullTools: string[] | null
  reasons: string[]
  confidence: number
}

function filterKnown(names: readonly string[], available?: readonly string[]): string[] {
  if (!available || available.length === 0) return [...names]
  const set = new Set(available)
  return names.filter((name) => set.has(name))
}

/**
 * 通用页面任务工具路由决策。
 * 只读取用户可见输入与运行时已知的工具名；不读取场景 ID、答案或固定地址。
 */
export function decideBrowserToolRouting(input: BrowserRoutingInput): BrowserRoutingDecision {
  const policy = decideBrowserExecutionPolicy({
    userInput: input.userInput,
    ...(input.visibleContext ? { visibleContext: input.visibleContext } : {}),
    ...(input.availableTools ? { availableTools: input.availableTools } : {}),
    ...(input.entryUnreachable ? { entryUnreachable: input.entryUnreachable } : {}),
  })
  const base = {
    browserTask: policy.browserTask,
    guidanceMode: policy.guidanceMode,
    confidence: policy.confidence,
    fallbackFullTools: input.availableTools ? [...input.availableTools] : null,
  }
  if (!input.experimentEnabled || !policy.browserTask) {
    return {
      ...base,
      applied: false,
      experimentTag: null,
      prioritizedTools: [],
      deferredTools: [],
      reasons: [...policy.reasons, 'routing_not_applied'],
    }
  }
  if (policy.guidanceMode !== 'direct_page') {
    // 混合任务、源码排查、无入口、工具不可用：不做优先级限制。
    return {
      ...base,
      applied: false,
      experimentTag: null,
      prioritizedTools: [],
      deferredTools: [],
      reasons: [...policy.reasons, `routing_skipped:${policy.guidanceMode}`],
    }
  }
  if (input.alreadyRestored) {
    return {
      ...base,
      applied: false,
      experimentTag: null,
      prioritizedTools: [],
      deferredTools: [],
      reasons: [...policy.reasons, 'already_restored_to_full'],
    }
  }
  // 用户输入里明确提到本地文件/源码路径（.json/.csv/.ts 等）：按页面+文件混合任务处理，
  // 不用优先级限制文件工具（避免误伤「先读数据文件再对比页面结果」这类任务）。
  if (referencesLocalFiles(input.userInput)) {
    return {
      ...base,
      applied: false,
      experimentTag: null,
      prioritizedTools: [],
      deferredTools: [],
      reasons: [...policy.reasons, 'routing_skipped:mixed_local_files'],
    }
  }
  const pageToolsAvailable = filterKnown(BROWSER_PRIORITY_TOOL_NAMES, input.availableTools)
  if (pageToolsAvailable.length === 0) {
    return {
      ...base,
      applied: false,
      experimentTag: null,
      prioritizedTools: [],
      deferredTools: [],
      reasons: [...policy.reasons, 'page_tools_unavailable'],
    }
  }
  const prioritizedSet = new Set([
    ...pageToolsAvailable,
    ...filterKnown(MINIMAL_INTERACTION_TOOL_NAMES, input.availableTools),
  ])
  const deferred = filterKnown(DEFERRABLE_EXPLORATION_TOOLS, input.availableTools).filter(
    (name) => !prioritizedSet.has(name),
  )
  return {
    ...base,
    applied: true,
    experimentTag: BROWSER_ROUTING_EXPERIMENT_TAG,
    prioritizedTools: [...prioritizedSet],
    deferredTools: deferred,
    reasons: [...policy.reasons, 'priority_routing_applied'],
  }
}

export type RoutingRecoveryReason =
  | 'deferred_tool_requested'
  | 'page_tool_failed'
  | 'entry_unreachable'
  | 'user_task_changed'
  | 'page_tools_unavailable'

export interface RoutingRecoveryEvent {
  /** 模型本轮请求的工具名（含被延迟的工具）。 */
  requestedTools?: readonly string[]
  /** 页面工具失败记录（只用于判断失败是否属于页面能力问题）。 */
  pageToolFailures?: readonly { name: string; errorCode?: string | null }[]
  /** 用户本轮给了新指令/任务变化。 */
  userInputChanged?: boolean
  /** 新指令里是否出现了文件/源码/项目结构需求（通用意图判定，不含固定场景）。 */
  newInputNeedsProjectTools?: boolean
  /** 运行时确认入口不可达 / 本地服务未启动。 */
  entryUnreachable?: boolean
}

export interface RoutingRecoveryDecision {
  restore: boolean
  reason: RoutingRecoveryReason | null
  /** 恢复后本轮应提供的完整已授权工具（未裁剪）；未知时为 null。 */
  fullTools: string[] | null
}

/**
 * 判断是否应恢复到完整已授权工具集。
 * 恢复是单向的（本会话保持完整），不会永久移除任何工具。
 */
export function decideBrowserRoutingRecovery(
  decision: BrowserRoutingDecision,
  event: RoutingRecoveryEvent,
): RoutingRecoveryDecision {
  const fullTools = decision.fallbackFullTools
  if (!decision.applied) return { restore: false, reason: null, fullTools }
  const deferredSet = new Set(decision.deferredTools)
  const requested = event.requestedTools ?? []
  if (requested.some((name) => deferredSet.has(name))) {
    return { restore: true, reason: 'deferred_tool_requested', fullTools }
  }
  if (event.entryUnreachable) {
    return { restore: true, reason: 'entry_unreachable', fullTools }
  }
  const failures = event.pageToolFailures ?? []
  if (failures.some((item) => !deferredSet.has(item.name) && item.errorCode !== null)) {
    return { restore: true, reason: 'page_tool_failed', fullTools }
  }
  if (event.userInputChanged && event.newInputNeedsProjectTools) {
    return { restore: true, reason: 'user_task_changed', fullTools }
  }
  return { restore: false, reason: null, fullTools }
}

/** 输入是否提到本地文件路径（按扩展名判断，不绑定具体场景）。 */
export function referencesLocalFiles(userInput: string): boolean {
  return /\.(json|csv|tsv|md|txt|ya?ml|html?|ts|tsx|js|jsx|py|go|rs|java|sh|log)\b/i.test(userInput ?? '')
}

/** 新用户输入是否带来项目/源码类需求（通用词，不绑定具体场景）。 */
export function inputNeedsProjectTools(userInput: string): boolean {
  const pattern =
    /(源码|源代码|实现|修改代码|改代码|重构|单元测试|构建|编译|依赖|项目结构|文件|读取|写入|修复.*\.(ts|tsx|js|py)|\.(ts|tsx|js|jsx|py|go|rs|java)\b|source code|implement|refactor|unit test|build|project structure|local file)/i
  return pattern.test(userInput ?? '')
}
