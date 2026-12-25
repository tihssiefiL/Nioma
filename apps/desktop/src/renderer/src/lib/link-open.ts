import { useCallback, useMemo } from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import type { LinkOpenMode } from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { linkOpenModeAtom, sidePanelCollapsedAtom, sidePanelTabAtom } from '../atoms/ui-atoms'
import { clearActivePreviewAtom } from '../atoms/preview-atoms'

/**
 * 一条链接在当前偏好与上下文下的打开计划。
 *
 * - `defaultMethod`：普通点击走的方式。设为 Nioma 浏览器但当前用不了
 *   （没有会话、mailto）时自动退回系统浏览器，不让点击静默失败。
 * - `alternateMethod`：悬停时显示的另一种方式；两种都可用时才给，避免展示
 *   一个点了没反应的入口。
 */
export interface LinkOpenPlan {
  defaultMethod: LinkOpenMode
  alternateMethod: LinkOpenMode | null
  alternateLabel: string | null
}

const SYSTEM_LABEL = '通过系统默认浏览器打开'
const IN_APP_LABEL = '在 Nioma 浏览器中打开'

/** 内置浏览器只能加载 http(s)，mailto 之类永远交给系统。 */
export function isHttpLink(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

export function resolveLinkOpen(
  url: string,
  preferred: LinkOpenMode,
  canUseInApp: boolean,
): LinkOpenPlan {
  const inAppAvailable = canUseInApp && isHttpLink(url)
  if (!inAppAvailable) {
    return { defaultMethod: 'system', alternateMethod: null, alternateLabel: null }
  }
  if (preferred === 'in-app') {
    return { defaultMethod: 'in-app', alternateMethod: 'system', alternateLabel: SYSTEM_LABEL }
  }
  return { defaultMethod: 'system', alternateMethod: 'in-app', alternateLabel: IN_APP_LABEL }
}

export interface LinkOpener {
  /** 给定链接的打开计划；随偏好、会话与模式变化。 */
  plan: (url: string) => LinkOpenPlan
  /** 按指定方式打开；方式在当前上下文不可用时退回系统浏览器。 */
  open: (url: string, method?: LinkOpenMode) => void
}

function openInSystemBrowser(url: string): void {
  if (typeof window === 'undefined') return
  if (typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/**
 * Markdown 链接的打开入口。
 *
 * Nioma 浏览器指的是右侧「页面」面板：它按会话持有原生视图，所以必须带上
 * 当前会话 id；打开后把侧栏展开、清掉盖在上面的预览标签并切到「页面」，
 * 否则新页面会被预览遮住，看起来像什么也没发生。
 */
export function useLinkOpener(): LinkOpener {
  const preferred = useAtomValue(linkOpenModeAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const setTab = useSetAtom(sidePanelTabAtom)
  const setCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const clearPreview = useSetAtom(clearActivePreviewAtom)
  const store = useStore()

  // 页面面板按会话存在，Chat 与 Agent 都能用；没有会话时没有可挂载的页面。
  const canUseInApp = activeSessionId !== null

  const plan = useCallback(
    (url: string) => resolveLinkOpen(url, preferred, canUseInApp),
    [preferred, canUseInApp],
  )

  const openInInApp = useCallback(
    (url: string): boolean => {
      const sessionId = store.get(activeSessionIdAtom)
      const page = window.nioma?.page
      if (!sessionId || !page || typeof page.navigate !== 'function') return false
      void page
        .navigate(sessionId, url)
        .then(() => {
          clearPreview()
          setCollapsed(false)
          setTab('page')
        })
        .catch(() => {
          // 面板拒绝地址或加载失败时退到系统浏览器，链接点击总要有结果。
          openInSystemBrowser(url)
        })
      return true
    },
    [clearPreview, setCollapsed, setTab, store],
  )

  const open = useCallback(
    (url: string, method?: LinkOpenMode): void => {
      const requested = method ?? resolveLinkOpen(url, preferred, canUseInApp).defaultMethod
      if (requested === 'in-app' && isHttpLink(url) && openInInApp(url)) return
      openInSystemBrowser(url)
    },
    [openInInApp, preferred, canUseInApp],
  )

  return useMemo(() => ({ plan, open }), [plan, open])
}
