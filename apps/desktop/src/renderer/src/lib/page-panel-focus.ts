import type { PageViewState } from '@nioma/protocol'

export interface PagePanelFocusDecision {
  /** 是否展开右侧栏并切到「页面」标签。 */
  focus: boolean
  /** 该会话最新看到的激活标签。 */
  pageId: string | null
  /** 该会话最新看到的聚焦信号。 */
  token: number
}

/**
 * 页面状态推送 → 是否自动展开内置浏览器。
 *
 * 两个触发条件：新页面出现（activePageId 变化），或 page_open 成功带来的
 * focusToken 递增（同地址复用已有标签时 activePageId 不变，必须靠它再聚焦）。
 * 只对当前激活会话生效，避免别的会话开页面把用户当前面板拽走。
 */
export function resolvePagePanelFocus(input: {
  next: Pick<PageViewState, 'open' | 'sessionId' | 'activePageId' | 'focusToken'>
  activeSessionId: string | null
  previousPageId: string | null
  previousToken: number
}): PagePanelFocusDecision {
  const token = typeof input.next.focusToken === 'number' ? input.next.focusToken : 0
  if (!input.next.open) {
    return { focus: false, pageId: null, token: 0 }
  }
  const isNewPage = input.next.activePageId !== input.previousPageId
  const tokenChanged = token > input.previousToken
  return {
    focus:
      input.next.sessionId === input.activeSessionId &&
      input.next.activePageId !== null &&
      (isNewPage || tokenChanged),
    pageId: input.next.activePageId,
    token,
  }
}
