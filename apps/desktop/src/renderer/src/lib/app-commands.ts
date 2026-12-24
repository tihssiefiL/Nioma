import { useEffect, useRef } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { ShortcutId } from '@nioma/protocol'
import { activePreviewIdAtom, closePreviewTabAtom } from '../atoms/preview-atoms'
import { createSessionAtom } from '../atoms/session-atoms'
import { searchOpenAtom, sidePanelCollapsedAtom } from '../atoms/ui-atoms'
import { analysisStartOpenAtom } from '../atoms/app-view-atoms'

export type AppView = 'chat' | 'settings'

/**
 * 执行菜单栏/快捷键发来的命令。
 *
 * 主进程只负责加速键与转发：预览标签、侧栏折叠、输入焦点都是渲染层内存状态，
 * 主进程看不见也不该看见。所有命令都在这一处落地，新增动作只改这个 switch。
 *
 * 订阅与窗口同寿（只注册一次），分发函数放进 ref 每次渲染更新，读到的永远是
 * 当前视图、当前激活预览、当前会话，而不是挂载那一刻的快照。
 */
export function useAppCommands({
  view,
  setView,
}: {
  view: AppView
  setView: (next: AppView) => void
}): void {
  const activePreviewId = useAtomValue(activePreviewIdAtom)
  const closePreviewTab = useSetAtom(closePreviewTabAtom)
  const collapsed = useAtomValue(sidePanelCollapsedAtom)
  const setCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const createSession = useSetAtom(createSessionAtom)
  const setSearchOpen = useSetAtom(searchOpenAtom)
  const setAnalysisStartOpen = useSetAtom(analysisStartOpenAtom)

  const dispatch = useRef<(id: ShortcutId) => void>(() => {})
  dispatch.current = (id: ShortcutId): void => {
    switch (id) {
      case 'new-session':
        // 与侧栏「＋ 新对话」同一个创建动作：Chat 下建通用助手，Agent 下绑定当前选中项目。
        void createSession()
        setView('chat')
        return
      case 'new-analysis':
        setView('chat')
        setAnalysisStartOpen(true)
        return
      case 'close-preview':
        // 逐层退出：设置页开着就先回对话，再关预览。
        // 没有可关的东西时什么都不做——⌘W 不再用来关窗口（关窗口是 ⇧⌘W）。
        if (view === 'settings') {
          setView('chat')
          return
        }
        if (activePreviewId) {
          closePreviewTab(activePreviewId)
        }
        return
      case 'search-sessions':
        setView('chat')
        setSearchOpen(true)
        return
      case 'close-window':
        void window.nioma.ui.closeWindow()
        return
      case 'open-settings':
        setView(view === 'settings' ? 'chat' : 'settings')
        return
      case 'toggle-side-panel':
        setCollapsed(!collapsed)
        return
      case 'focus-composer':
        setView('chat')
        focusComposer()
        return
      default:
        return
    }
  }

  useEffect(() => {
    return window.nioma.ui.onCommand((id: ShortcutId) => dispatch.current(id))
  }, [])
}

/**
 * 聚焦对话输入框。
 *
 * 从设置页回来时输入框还没挂载，所以两帧都试：rAF 处理同一次提交内已经在
 * DOM 里的情况，setTimeout 兜住切换视图后的下一帧。
 */
export function focusComposer(): void {
  const focus = (): void => {
    const input = document.querySelector<HTMLTextAreaElement>('[data-composer-input]')
    if (!input) return
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }
  requestAnimationFrame(focus)
  window.setTimeout(focus, 40)
}
