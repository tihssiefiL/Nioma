/**
 * Round 24.3.7：页面进展与剩余预算协调（轻量、可解释的剩余事项提醒）。
 *
 * 输入只来自：
 * - 用户目标里明确要求的动作/结果（24.3.5 detectBrowserRequirements）；
 * - 真实工具调用结果（24.3.5 BrowserProgressTracker 快照）；
 * - 当前剩余模型请求数（收尾控制器预算）。
 *
 * 不读取验证器隐藏目标、标准答案或评分结果，也不改变任何权限语义。
 * 提醒按「未完成事项签名」去重：状态没变化不重复提醒；预算紧张时即使状态未变也提醒一次。
 */
import {
  UNFINISHED_GOAL_LABELS,
  type BrowserProgressSnapshot,
  type BrowserUnfinishedGoal,
} from '../round24.3.5/browser-progress'

export interface BrowserRemainingInput {
  snapshot: BrowserProgressSnapshot
  /** 剩余模型请求次数（含本轮）。 */
  remainingRequests: number
  /** 上一次提醒的状态签名；null/undefined 表示尚未提醒。 */
  previousSignature?: string | null
}

export interface BrowserRemainingReminder {
  emit: boolean
  /** 提醒文本（有界、可解释）。 */
  text: string
  signature: string
  items: string[]
  urgency: 'normal' | 'tight'
}

const GOAL_HINTS: Record<BrowserUnfinishedGoal, string> = {
  page_not_opened: '有明确入口时直接用页面工具打开目标页面，不必先探索项目文件。',
  action_not_completed: '使用当前代际的元素引用执行目标操作；先看最新快照里的 ref。',
  async_result_not_ready: '操作已触发时用 page_wait 等待结果出现，不要重复点击同一按钮。',
  result_not_extracted: '结果出现后读取页面内容，确认与页面显示一致。',
  screenshot_not_taken: '在结果出现后再截图（可用提取工具带截图参数一次完成）。',
}

/**
 * 生成/去重剩余事项提醒。
 * - 没有未完成事项：不提醒；
 * - 签名未变且预算不紧张：不提醒（避免刷屏）；
 * - 预算紧张（remainingRequests <= 2 或不足以完成剩余事项 + 1 次回复）：提醒一次。
 */
export function buildBrowserRemainingReminder(input: BrowserRemainingInput): BrowserRemainingReminder {
  const unfinished = input.snapshot.unfinished
  const items = unfinished.map((goal) => UNFINISHED_GOAL_LABELS[goal])
  const tight =
    unfinished.length > 0 &&
    (input.remainingRequests <= 2 || input.remainingRequests <= unfinished.length + 1)
  const urgency: 'normal' | 'tight' = tight ? 'tight' : 'normal'
  const signature = `${unfinished.join(',')}#${urgency}`
  if (unfinished.length === 0) {
    return { emit: false, text: '', signature, items, urgency }
  }
  // 页面还没打开、也没有任何工具失败时先不打扰：此时提醒「打开页面」没有新信息量。
  if (!input.snapshot.pageOpened && input.snapshot.toolFailureCount === 0) {
    return { emit: false, text: '', signature, items, urgency }
  }
  if (input.previousSignature === signature) {
    return { emit: false, text: '', signature, items, urgency }
  }
  const lines = [
    `剩余事项提醒（剩余模型请求约 ${Math.max(0, input.remainingRequests)} 次${tight ? '，预算紧张' : ''}）：`,
    ...unfinished.map((goal) => `- ${UNFINISHED_GOAL_LABELS[goal]}：${GOAL_HINTS[goal]}`),
    tight ? '优先完成关键交付物，并保留一次请求用于最终回复。' : '按当前页面状态继续推进即可。',
  ]
  return { emit: true, text: lines.join('\n'), signature, items, urgency }
}
