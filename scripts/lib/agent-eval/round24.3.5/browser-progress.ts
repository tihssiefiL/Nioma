/**
 * Round 24.3.5：浏览器任务可观察进展跟踪（复用 24.3.3 的收尾机制）。
 *
 * 只使用「用户目标文本中明确要求的动作/结果」与「真实工具调用结果」：
 * - 不读取标准答案、场景 ID、验证器结果、分数或正确调用序列；
 * - 不把「页面已打开」当作任务完成，也不把「按钮点击成功」当作异步操作完成；
 * - 用户要求截图/提取时，缺少对应工具结果会被列为未完成目标；
 * - 页面仍在处理中时允许 page_wait 合理等待，不重复点击惩罚。
 */

export type BrowserRequirementKind =
  | 'page_open'
  | 'page_action'
  | 'async_result'
  | 'extraction'
  | 'screenshot'

export type BrowserUnfinishedGoal =
  | 'page_not_opened'
  | 'action_not_completed'
  | 'async_result_not_ready'
  | 'result_not_extracted'
  | 'screenshot_not_taken'

export interface BrowserRequirements {
  pageOpen: boolean
  pageAction: boolean
  asyncWait: boolean
  extraction: boolean
  screenshot: boolean
}

export interface BrowserObservation {
  name: string
  args?: Record<string, unknown> | undefined
  ok: boolean
  error?: string | null
  result?: unknown
}

export interface BrowserProgressSnapshot {
  requirements: BrowserRequirements
  pageOpened: boolean
  pageNavigationObserved: boolean
  pageActionObserved: boolean
  pageActionSuccessCount: number
  waitAttempts: number
  waitMatched: boolean
  asyncPendingObserved: boolean
  resultObserved: boolean
  extractionObserved: boolean
  screenshotObserved: boolean
  screenshotAfterActionResult: boolean
  toolFailureCount: number
  unfinished: BrowserUnfinishedGoal[]
  /** 是否具备「继续操作」所需信息（页面已打开或有工具失败可恢复）。 */
  actionable: boolean
}

const SCREENSHOT_PATTERN = /(截图|截屏|抓图|screenshot|capture\s+screen|capture\s+the\s+page)/i
const EXTRACTION_PATTERN =
  /(读取|提取|获取|汇总|列出|统计|提取结果|读取结果|读取导出|extract|read\s+(the\s+)?(result|data|page)|collect|list\s+the)/i
const PAGE_ACTION_PATTERN =
  /(点击|填写|输入|提交|选择|勾选|滚动|切换|click|fill|submit|select|press|scroll)/i
const ASYNC_WAIT_PATTERN =
  /(等待|完成后|直到|结束后|异步|wait|until|after\s+.{0,12}(complet|finish|done)|when\s+done)/i

export function detectBrowserRequirements(userGoal: string): BrowserRequirements {
  const text = userGoal ?? ''
  const pageOpen = true
  const screenshot = SCREENSHOT_PATTERN.test(text)
  const extraction = EXTRACTION_PATTERN.test(text)
  const pageAction = PAGE_ACTION_PATTERN.test(text)
  const asyncWait = ASYNC_WAIT_PATTERN.test(text)
  return { pageOpen, pageAction, asyncWait, extraction, screenshot }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function resultState(result: unknown): string {
  const record = asRecord(result)
  const state = record?.state
  return typeof state === 'string' ? state : ''
}

function resultText(result: unknown): string {
  const record = asRecord(result)
  if (typeof record?.text === 'string') return record.text
  if (typeof record?.content === 'string') return record.content
  return ''
}

export function createBrowserProgressTracker(userGoal: string): BrowserProgressTracker {
  return new BrowserProgressTracker(detectBrowserRequirements(userGoal))
}

export class BrowserProgressTracker {
  readonly requirements: BrowserRequirements
  private pageOpened = false
  private pageNavigationObserved = false
  private pageActionObserved = false
  private pageActionSuccessCount = 0
  private waitAttempts = 0
  private waitMatched = false
  private asyncPendingObserved = false
  private resultObserved = false
  private extractionObserved = false
  private screenshotObserved = false
  private screenshotAfterActionResult = false
  private toolFailureCount = 0
  private actionSeenBeforeScreenshot = false

  constructor(requirements: BrowserRequirements) {
    this.requirements = requirements
  }

  /** 记录一轮工具调用结果（全部来自真实工具结果）。 */
  observe(calls: BrowserObservation[]): void {
    for (const call of calls) {
      if (!call.ok) {
        this.toolFailureCount += 1
        continue
      }
      switch (call.name) {
        case 'page_open': {
          this.pageOpened = true
          const result = asRecord(call.result)
          const summary = asRecord(result?.summary)
          const elements = Array.isArray(summary?.elements)
            ? summary.elements
            : Array.isArray(result?.elements)
              ? result.elements
              : []
          if (elements.length > 0) {
            this.pageNavigationObserved = true
          }
          if (summary?.loading === true || result?.loading === true) {
            this.asyncPendingObserved = true
          }
          break
        }
        case 'page_act': {
          this.pageActionObserved = true
          this.pageActionSuccessCount += 1
          const action = typeof call.args?.action === 'string' ? call.args.action : ''
          if (action === 'click' || action === 'press' || action === 'select' || action === 'fill') {
            this.actionSeenBeforeScreenshot = true
          }
          const result = asRecord(call.result)
          const state = resultState(call.result)
          if (result?.pending === true || /loading|pending|in_progress|running/i.test(state)) {
            this.asyncPendingObserved = true
          } else if (/done|complete|success|finished/i.test(state)) {
            this.resultObserved = true
          }
          const change = asRecord(result?.change)
          if (change?.navigated === true) this.pageNavigationObserved = true
          break
        }
        case 'page_wait': {
          this.waitAttempts += 1
          const result = asRecord(call.result)
          if (result?.matched === true) {
            this.waitMatched = true
            this.resultObserved = true
          } else {
            this.asyncPendingObserved = true
          }
          break
        }
        case 'page_observe':
        case 'page_find': {
          const result = asRecord(call.result)
          if (typeof result?.pending === 'string' || /loading|pending/i.test(resultState(call.result))) {
            this.asyncPendingObserved = true
          }
          break
        }
        case 'page_extract': {
          this.extractionObserved = true
          const result = asRecord(call.result)
          const text = resultText(call.result)
          if (text.length > 0 && /complete|done|完成/i.test(text)) {
            this.resultObserved = true
          } else if (text.length > 0 && this.actionSeenBeforeScreenshot) {
            // 动作之后提取到非空页面内容：视为已观察到操作结果（不依赖具体页面文案）。
            this.resultObserved = true
          }
          // 组合提取里的截图（仅一致性校验通过的截图才算数）。
          if (result?.consistency === 'same_state' && result?.screenshot) {
            this.screenshotObserved = true
            if (this.actionSeenBeforeScreenshot || this.resultObserved || this.waitMatched) {
              this.screenshotAfterActionResult = true
            }
          }
          break
        }
        case 'page_screenshot': {
          this.screenshotObserved = true
          if (this.actionSeenBeforeScreenshot || this.resultObserved || this.waitMatched) {
            this.screenshotAfterActionResult = true
          }
          break
        }
        default:
          break
      }
    }
  }

  snapshot(): BrowserProgressSnapshot {
    const requirements = this.requirements
    const unfinished: BrowserUnfinishedGoal[] = []
    if (requirements.pageOpen && !this.pageOpened) unfinished.push('page_not_opened')
    if (requirements.pageAction && !this.pageActionObserved) unfinished.push('action_not_completed')
    if (
      requirements.asyncWait &&
      !this.waitMatched &&
      !this.resultObserved &&
      !(this.asyncPendingObserved && this.extractionObserved && this.pageActionObserved)
    ) {
      unfinished.push('async_result_not_ready')
    }
    if (requirements.extraction && !this.extractionObserved) unfinished.push('result_not_extracted')
    if (requirements.screenshot && !this.screenshotAfterActionResult) {
      unfinished.push('screenshot_not_taken')
    }
    return {
      requirements,
      pageOpened: this.pageOpened,
      pageNavigationObserved: this.pageNavigationObserved,
      pageActionObserved: this.pageActionObserved,
      pageActionSuccessCount: this.pageActionSuccessCount,
      waitAttempts: this.waitAttempts,
      waitMatched: this.waitMatched,
      asyncPendingObserved: this.asyncPendingObserved,
      resultObserved: this.resultObserved,
      extractionObserved: this.extractionObserved,
      screenshotObserved: this.screenshotObserved,
      screenshotAfterActionResult: this.screenshotAfterActionResult,
      toolFailureCount: this.toolFailureCount,
      unfinished,
      actionable: this.pageOpened || this.toolFailureCount > 0,
    }
  }
}

export const UNFINISHED_GOAL_LABELS: Record<BrowserUnfinishedGoal, string> = {
  page_not_opened: '尚未用页面工具打开目标页面',
  action_not_completed: '用户要求的页面操作尚未成功执行',
  async_result_not_ready: '页面异步结果尚未出现/尚未等待到完成状态',
  result_not_extracted: '用户要求读取/提取的结果尚未通过页面工具取得',
  screenshot_not_taken: '用户要求的截图尚未在操作完成后取得',
}
