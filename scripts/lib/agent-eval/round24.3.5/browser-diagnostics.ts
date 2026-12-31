/**
 * Round 24.3.5：下一轮真实评测需要的脱敏诊断字段（仅计数/分类，不含正文）。
 */
export interface RecordedTaskToolCall {
  name: string
  ok: boolean
  error?: string | null
}

export type ToolFailureCategory =
  | 'page_contract'
  | 'page_wait_unmet'
  | 'file_not_found'
  | 'invalid_arguments'
  | 'permission_or_workspace'
  | 'discovery'
  | 'other'

export interface BrowserTaskDiagnostics {
  firstPageToolTurn: number | null
  nonPageToolCallsBeforePageOpen: number
  pageToolCalls: number
  pageToolSuccessCount: number
  pageActionCount: number
  pageWaitCount: number
  pageExtractCount: number
  pageScreenshotCount: number
  pageOpenCount: number
  nonPageToolsUsed: string[]
  toolFailureCategories: Partial<Record<ToolFailureCategory, number>>
}

const PAGE_TOOL_NAMES = new Set([
  'page_open',
  'page_observe',
  'page_find',
  'page_act',
  'page_wait',
  'page_extract',
  'page_screenshot',
  'page_evaluate',
  'page_tabs',
  'page_close',
])

export function isPageTool(name: string): boolean {
  return PAGE_TOOL_NAMES.has(name)
}

export function classifyToolFailure(error: string | null | undefined): ToolFailureCategory {
  const value = (error ?? '').toLowerCase()
  if (!value) return 'other'
  if (value.includes('wait_condition_not_met')) return 'page_wait_unmet'
  if (
    value.includes('stale_ref') ||
    value.includes('ref_not_found') ||
    value.includes('no_open_page') ||
    value.includes('page_closed') ||
    value.includes('page_not_found') ||
    value.includes('invalid_action') ||
    value.includes('invalid_mode') ||
    value.includes('invalid_kind') ||
    value.includes('element_not_found') ||
    value.includes('missing_ref_or_selector')
  ) {
    return 'page_contract'
  }
  if (value.includes('discovery') || value.includes('tool_not_found')) return 'discovery'
  if (value.includes('file_not_found') || value.includes('not_found')) return 'file_not_found'
  if (value.includes('invalid_arguments') || value.includes('invalid_tool_arguments')) {
    return 'invalid_arguments'
  }
  if (value.includes('permission') || value.includes('denied') || value.includes('workspace')) {
    return 'permission_or_workspace'
  }
  return 'other'
}

/**
 * 根据任务级工具调用序列（按轮次分组）汇总脱敏诊断指标。
 * 输入只含工具名、是否成功与错误码；不包含参数值或结果正文。
 */
export function summarizeBrowserTaskDiagnostics(
  turns: RecordedTaskToolCall[][],
): BrowserTaskDiagnostics {
  let firstPageToolTurn: number | null = null
  let nonPageToolCallsBeforePageOpen = 0
  let pageOpened = false
  let pageToolCalls = 0
  let pageToolSuccessCount = 0
  let pageActionCount = 0
  let pageWaitCount = 0
  let pageExtractCount = 0
  let pageScreenshotCount = 0
  let pageOpenCount = 0
  const nonPageTools = new Set<string>()
  const toolFailureCategories: Partial<Record<ToolFailureCategory, number>> = {}

  turns.forEach((calls, turnIndex) => {
    for (const call of calls) {
      if (isPageTool(call.name)) {
        if (firstPageToolTurn === null) firstPageToolTurn = turnIndex + 1
        pageToolCalls += 1
        if (call.ok) pageToolSuccessCount += 1
        if (call.name === 'page_open') {
          pageOpenCount += 1
          if (call.ok) pageOpened = true
        }
        if (call.name === 'page_act') pageActionCount += 1
        if (call.name === 'page_wait') pageWaitCount += 1
        if (call.name === 'page_extract') pageExtractCount += 1
        if (call.name === 'page_screenshot') pageScreenshotCount += 1
      } else if (!pageOpened) {
        nonPageToolCallsBeforePageOpen += 1
        nonPageTools.add(call.name)
      }
      if (!call.ok) {
        const category = classifyToolFailure(call.error)
        toolFailureCategories[category] = (toolFailureCategories[category] ?? 0) + 1
      }
    }
  })

  return {
    firstPageToolTurn,
    nonPageToolCallsBeforePageOpen,
    pageToolCalls,
    pageToolSuccessCount,
    pageActionCount,
    pageWaitCount,
    pageExtractCount,
    pageScreenshotCount,
    pageOpenCount,
    nonPageToolsUsed: [...nonPageTools].sort(),
    toolFailureCategories,
  }
}
