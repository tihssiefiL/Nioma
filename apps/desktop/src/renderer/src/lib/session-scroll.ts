import type { ScrollAnchorRecord } from '@nioma/protocol'

/**
 * 会话阅读位置的读写（第十四轮：消息锚点恢复，兼容旧像素数据）。
 *
 * 渲染层手里留一张 `sessionId → 阅读锚点` 的内存表：切会话时要立刻读到，等一次
 * IPC 就会先闪一下顶部再跳回去。这张表刻意**不放 atom**——滚动时每一帧都在变，
 * 让 ChatView 订阅它等于给最长的那个组件加上了逐帧重渲染。
 *
 * 新锚点 = 消息 id + 该消息顶部相对滚动容器顶部的偏移 + 是否贴底 + 布局版本；
 * 恢复时优先挂载锚点附近消息再还原相对偏移，不再依赖完整 DOM 高度。旧格式的
 * 像素 `scrollPositions` 仍可读取作为回退（消息锚点缺失时按平均行高近似定位）。
 *
 * 容量：内存表与落盘表都限制 MAX_ANCHOR_SESSIONS（100）个会话，最近的排后面。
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

/** 内存表容量上限（与落盘一致）。 */
export const MAX_ANCHOR_SESSIONS = 100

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

type AnchorTable = Record<string, ScrollAnchorRecord>

let anchors: AnchorTable | null = null
let legacyPositions: Record<string, number> | null = null

function bootstrap() {
  if (typeof window === 'undefined') return undefined
  return window.nioma?.ui?.bootstrap?.()
}

function anchorTable(): AnchorTable {
  if (!anchors) {
    anchors = { ...(bootstrap()?.scrollAnchors ?? {}) }
  }
  return anchors
}

function legacyTable(): Record<string, number> {
  if (!legacyPositions) {
    legacyPositions = { ...(bootstrap()?.scrollPositions ?? {}) }
  }
  return legacyPositions
}

function trimAnchorTable(table: AnchorTable): void {
  const ids = Object.keys(table)
  for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_ANCHOR_SESSIONS))) {
    delete table[stale]
  }
}

/** 某个会话的阅读锚点（消息 id + 视口偏移）。 */
export function scrollAnchorFor(sessionId: string): ScrollAnchorRecord | undefined {
  return anchorTable()[sessionId]
}

/**
 * 旧格式像素位置（没有锚点时作为回退）。
 *
 * 若该会话已有锚点，旧像素位置只作为回退字段（anchor.scrollTop）读出。
 */
export function scrollPositionFor(sessionId: string): number | undefined {
  const anchor = anchorTable()[sessionId]
  if (anchor) return anchor.scrollTop
  const legacy = legacyTable()[sessionId]
  return typeof legacy === 'number' ? legacy : undefined
}

/** 是否只有旧格式像素记录（无消息锚点）。 */
export function hasLegacyScrollPosition(sessionId: string): boolean {
  return !(sessionId in anchorTable()) && typeof legacyTable()[sessionId] === 'number'
}

export type ScrollAnchorInput = Omit<ScrollAnchorRecord, 'updatedAt'>

/**
 * 记下某个会话的阅读锚点；`null` 表示忘掉它（用户停在底部）。
 *
 * “忘掉”是对“使用者本来就贴着底部”的表达：贴底不需要记位置，下次打开本来就
 * 回到底部。非贴底时写入锚点并清除旧像素记录，避免两套数据互相覆盖。
 */
export function rememberScrollAnchor(sessionId: string, anchor: ScrollAnchorInput | null): void {
  const table = anchorTable()
  if (anchor === null) {
    delete legacyTable()[sessionId]
    if (!(sessionId in table)) {
      mainProcessWriter()?.rememberAnchor(sessionId, null)
      return
    }
    delete table[sessionId]
    mainProcessWriter()?.rememberAnchor(sessionId, null)
    return
  }
  const record: ScrollAnchorRecord = {
    ...anchor,
    offset: Math.round(anchor.offset),
    scrollTop: Math.max(0, Math.round(anchor.scrollTop)),
    updatedAt: Date.now(),
  }
  delete table[sessionId]
  table[sessionId] = record
  trimAnchorTable(table)
  delete legacyTable()[sessionId]
  mainProcessWriter()?.rememberAnchor(sessionId, record)
}

/**
 * 旧接口：记录像素位置。保留给兼容路径；新代码应使用 rememberScrollAnchor。
 * `null` 表示忘掉该会话的位置。
 */
export function rememberScrollPosition(sessionId: string, top: number | null): void {
  if (top === null) {
    forgetScrollPosition(sessionId)
    return
  }
  const legacy = legacyTable()
  delete legacy[sessionId]
  legacy[sessionId] = Math.max(0, Math.round(top))
  const ids = Object.keys(legacy)
  for (const stale of ids.slice(0, Math.max(0, ids.length - MAX_ANCHOR_SESSIONS))) {
    delete legacy[stale]
  }
  mainProcessWriter()?.remember(sessionId, Math.round(top))
}

/** 会话被移除时忘掉它的阅读位置（锚点 + 旧像素一起清）。 */
export function forgetScrollPosition(sessionId: string): void {
  delete anchorTable()[sessionId]
  delete legacyTable()[sessionId]
  mainProcessWriter()?.rememberAnchor(sessionId, null)
}

/** 仅测试用：重置内存表，下一次从 bootstrap 重新加载。 */
export function resetScrollTablesForTests(): void {
  anchors = null
  legacyPositions = null
  writer = null
}

/* --- 写盘队列 --------------------------------------------------------- */

export interface ScrollWriter {
  /** 记录某个会话的最新像素位置，到点后写主进程；`null` 表示删除。 */
  remember(sessionId: string, top: number | null): void
  /** 记录某个会话的最新阅读锚点；`null` 表示删除。 */
  rememberAnchor(sessionId: string, anchor: ScrollAnchorRecord | null): void
  /** 立刻写出待写项；切会话、卸载、退出前调用。 */
  flush(): void
}

/**
 * 按会话合并的防抖写盘队列：同一会话连续滚动只保留最后一条，一次 flush 里
 * 不同会话各写一条——主进程那边是按会话单桶写入，不需要整张表。
 */
export function createScrollWriter(
  save: (sessionId: string, top: number | null) => void,
  delayMs: number = SCROLL_FLUSH_DELAY_MS,
  saveAnchor?: (sessionId: string, anchor: ScrollAnchorRecord | null) => void,
): ScrollWriter {
  const pendingPositions = new Map<string, number | null>()
  const pendingAnchors = new Map<string, ScrollAnchorRecord | null>()
  let timer: ReturnType<typeof setTimeout> | null = null

  function flush(): void {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (pendingPositions.size > 0) {
      for (const [sessionId, top] of pendingPositions) save(sessionId, top)
      pendingPositions.clear()
    }
    if (pendingAnchors.size > 0) {
      for (const [sessionId, anchor] of pendingAnchors) {
        if (saveAnchor) saveAnchor(sessionId, anchor)
        else save(sessionId, anchor ? anchor.scrollTop : null)
      }
      pendingAnchors.clear()
    }
  }

  function arm(): void {
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(flush, delayMs)
  }

  function remember(sessionId: string, top: number | null): void {
    pendingPositions.set(sessionId, top === null ? null : Math.max(0, Math.round(top)))
    if (!saveAnchor) pendingAnchors.delete(sessionId)
    arm()
  }

  function rememberAnchor(sessionId: string, anchor: ScrollAnchorRecord | null): void {
    pendingPositions.delete(sessionId)
    pendingAnchors.set(sessionId, anchor)
    arm()
  }

  return { remember, rememberAnchor, flush }
}

let writer: ScrollWriter | null = null

/** 主进程通道；没有 preload（测试、浏览器预览）时是 null。 */
function mainProcessWriter(): ScrollWriter | null {
  if (writer) return writer
  if (typeof window === 'undefined') return null
  const setScroll = window.nioma?.ui?.setScroll
  const setScrollAnchor = window.nioma?.ui?.setScrollAnchor
  if (!setScroll && !setScrollAnchor) return null
  writer = createScrollWriter(
    (sessionId, top) => {
      // 写盘尽力而为：失败只影响下次打开时从哪里开始读。
      if (setScroll) void setScroll(sessionId, top).catch(() => {})
    },
    SCROLL_FLUSH_DELAY_MS,
    setScrollAnchor
      ? (sessionId, anchor) => {
          void setScrollAnchor(sessionId, anchor).catch(() => {})
          // 锚点删除（贴底/清空）时同步清掉旧像素记录，避免重启后旧像素复活。
          if (anchor === null && setScroll) void setScroll(sessionId, null).catch(() => {})
        }
      : undefined,
  )
  return writer
}

/** 把待写项刷出去：切会话或即将卸载时调用，避免丢掉最后一段滚动。 */
export function flushScroll(): void {
  mainProcessWriter()?.flush()
}
