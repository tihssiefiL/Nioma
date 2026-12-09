/**
 * 页面面板：把 Agent 正在操作的页面显示在侧栏里。
 *
 * 原生 `WebContentsView` 盖在 DOM 之上，CSS 管不了它的位置与层级。所以这里的
 * 全部职责就是：量出一个矩形，交给主进程贴视图。
 *
 * 四个必须做对的细节：
 * 1. 每次发布都带**全局单调递增**的 revision —— 折叠、切 Tab、拖分隔条会连续
 *    发布，旧布局晚到时主进程必须丢弃，否则视图会停在上一处。
 * 2. 隐藏要显式发布 `visible: false`：卸载 DOM 不会自动让原生视图消失。
 * 3. 用 rAF 合并 resize 抖动；拖分隔条时每帧一发布会让主进程忙于 setBounds。
 * 4. 非激活 Tab 不能留在 DOM 里"隐藏"——原生视图不看 CSS，面板切走必须卸载。
 */

import * as React from 'react'
import { useAtomValue } from 'jotai'
import { nextPageLayoutRevision, pageViewStateAtom } from '../atoms/ui-atoms'

export function PagePanel(): React.JSX.Element {
  const state = useAtomValue(pageViewStateAtom)
  const hostRef = React.useRef<HTMLDivElement>(null)

  React.useLayoutEffect(() => {
    const element = hostRef.current
    const setLayout = window.nioma?.page?.setLayout
    if (!element || typeof setLayout !== 'function') return

    let frame = 0
    /** 发布一次布局；visible 由调用方决定（卸载时必须显式隐藏）。 */
    const publish = (visible: boolean): void => {
      const rect = element.getBoundingClientRect()
      const next = {
        sessionId: state?.sessionId ?? '',
        revision: nextPageLayoutRevision(),
        visible: visible && rect.width > 8 && rect.height > 8,
        bounds: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      }
      void setLayout(next)
    }
    const publishSoon = (visible: boolean): void => {
      if (frame) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        frame = 0
        publish(visible)
      })
    }

    // 首帧立刻发：等一帧会让视图先闪在旧位置。
    publish(true)

    const observer = new ResizeObserver(() => publishSoon(true))
    observer.observe(element)
    const onWindowResize = (): void => publishSoon(true)
    window.addEventListener('resize', onWindowResize)

    return () => {
      observer.disconnect()
      window.removeEventListener('resize', onWindowResize)
      if (frame) cancelAnimationFrame(frame)
      // 卸载 / 切 Tab / 折叠：显式隐藏，原生视图不会跟着 DOM 消失。
      publish(false)
    }
  }, [state?.sessionId])

  if (!state?.open) {
    return (
      <div className="page-panel">
        <p className="muted page-panel-empty">Agent 还没有打开页面。让它「打开某个网址看看」就行。</p>
      </div>
    )
  }

  return (
    <div className="page-panel">
      <div className="page-panel-bar">
        <span className={`page-panel-dot${state.loading ? ' loading' : ''}`} aria-hidden="true" />
        <span className="page-panel-title" title={state.title || state.url}>
          {state.title || state.url || '空白页'}
        </span>
      </div>
      <div className="page-panel-url" title={state.url}>
        {state.url}
      </div>
      {/* 这个 div 就是"洞"：它的矩形就是原生视图的位置。不要给它加背景与内边距，
          否则会有一圈露在视图边缘外面。 */}
      <div ref={hostRef} className="page-panel-slot" aria-label="Agent 正在操作的页面" />
    </div>
  )
}
