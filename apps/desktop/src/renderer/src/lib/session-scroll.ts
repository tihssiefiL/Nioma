/**
 * 会话阅读位置的读写。
 *
 * 渲染层手里留一张 `sessionId → scrollTop` 的内存表：切会话时要立刻读到，等一次
 * IPC 就会先闪一下顶部再跳回去。这张表刻意**不放 atom**——滚动时每一帧都在变，
 * 让 ChatView 订阅它等于给最长的那个组件加上了逐帧重渲染。
 *
 * 内存表初值来自 preload 首帧带下来的 ui.json；写盘走单独通道并且按会话合并、
 * 防抖：流式输出时滚动位置一直在变，逐帧写盘只是磁盘抖动。
 */

/**
 * 距底部多少像素以内算“贴着最新输出”。
 *
 * 与消息列表判断是否跟随新消息用同一个阈值：恢复位置时若落在这个范围内，
 * 就继续跟底，而不是把用户钉在距底部 79px 的地方。
 */
export const NEAR_BOTTOM_THRESHOLD = 80

/** 停手多久之后才落盘：连续滚动只写一次。 */
export const SCROLL_FLUSH_DELAY_MS = 400

/**
 * 把记住的位置夹到容器的合法范围。
 *
 * 容器内容可能比上次短（会话被压缩、窗口变高、渲染还没完成）：直接赋值会被浏览器
 * 静默夹取，但这里先夹一次，后面“是否贴底”的判断才基于真实值。
 */
export function clampScrollTop(top: number, scrollHeight: number, clientHeight: number): number {
  if (!Number.isFinite(top) || top <= 0) return 0
  const max = Math.max(0, scrollHeight - clientHeight)
  return Math.min(Math.round(top), max)
}

/** 当前是否贴着底部（跟随新输出）。 */
export function isNearBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold: number = NEAR_BOTTOM_THRESHOLD,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold
}

/* --- 内存表 ----------------------------------------------------------- */

let positions: Record<string, number> | null = null

/** 首帧带下来的阅读位置；没有 preload（测试、浏览器预览）时是空表。 */
function scrollTable(): Record<string, number> {
  if (positions) return positions
  const bootstrap = typeof window === 'undefined' ? undefined : window.nioma?.ui?.bootstrap?.()
  positions = { ...(bootstrap?.scrollPositions ?? {}) }
  return positions
}

/** 某个会话上次读到哪一行；没记过时返回 undefined（调用方按“贴底”处理）。 */
export function scrollPositionFor(sessionId: string): number | undefined {
  return scrollTable()[sessionId]
}

/**
 * 记下某个会话的阅读位置；`null` 表示忘掉它。
 *
 * “忘掉”是对“使用者本来就贴着底部”的表达：贴底不需要记位置，下次启动本来就
 * 回到底部。反过来如果硬存一个很大的 scrollTop，下次打开时新消息一多，用户会
 * 停在旧内容中间，看起来就像“没跳到最新”。
 */
export function rememberScrollPosition(sessionId: string, top: number | null): void {
  const table = scrollTable()
  if (top === null) {
    if (!(sessionId in table)) return
    delete table[sessionId]
    mainProcessWriter()?.remember(sessionId, null)
    return
  }
  const rounded = Math.max(0, Math.round(top))
  if (table[sessionId] === rounded) return
  table[sessionId] = rounded
  mainProcessWriter()?.remember(sessionId, rounded)
}

/** 会话被移除时忘掉它的阅读位置。 */
export function forgetScrollPosition(sessionId: string): void {
  rememberScrollPosition(sessionId, null)
}

/* --- 写盘队列 --------------------------------------------------------- */

export interface ScrollWriter {
  /** 记录某个会话的最新位置，到点后写主进程；`null` 表示删除这个会话的记录。 */
  remember(sessionId: string, top: number | null): void
  /** 立刻写出待写项；切会话、卸载、退出前调用。 */
  flush(): void
}

/**
 * 按会话合并的防抖写盘队列。
 *
 * 同一会话连续滚动只保留最后一个值；一次 flush 里不同会话各写一条——主进程那边
 * 是按会话单桶写入，不需要整张表。
 */
export function createScrollWriter(
  save: (sessionId: string, top: number | null) => void,
  delayMs: number = SCROLL_FLUSH_DELAY_MS,
): ScrollWriter {
  const pending = new Map<string, number | null>()
  let timer: ReturnType<typeof setTimeout> | null = null

  function flush(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (pending.size === 0) return
    for (const [sessionId, top] of pending) save(sessionId, top)
    pending.clear()
  }

  function remember(sessionId: string, top: number | null): void {
    pending.set(sessionId, top === null ? null : Math.max(0, Math.round(top)))
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(flush, delayMs)
  }

  return { remember, flush }
}

let writer: ScrollWriter | null = null

/** 主进程通道；没有 preload（测试、浏览器预览）时是 null。 */
function mainProcessWriter(): ScrollWriter | null {
  if (writer) return writer
  if (typeof window === 'undefined') return null
  const setScroll = window.nioma?.ui?.setScroll
  if (!setScroll) return null
  writer = createScrollWriter((sessionId, top) => {
    // 写盘尽力而为：失败只影响下次打开时从哪里开始读。
    void setScroll(sessionId, top).catch(() => {})
  })
  return writer
}

/** 把待写项刷出去：切会话或即将卸载时调用，避免丢掉最后一段滚动。 */
export function flushScroll(): void {
  mainProcessWriter()?.flush()
}
