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
import { useAtomValue, useSetAtom } from 'jotai'
import type { PageViewState } from '@nioma/protocol'
import {
  addSessionPickedElementAtom,
  sessionPickedDraftsAtom,
} from '../atoms/picked-drafts'
import {
  nextPageLayoutRevision,
  pageViewStateAtom,
  setPageViewStateAtom,
} from '../atoms/ui-atoms'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { getBlockingOverlayCount, subscribeBlockingOverlays } from '../ui/hooks'

/**
 * 是否允许显示原生页面视图。
 *
 * 三个否决条件各自对应一次真实翻车：矩形太小会闪一下；阻塞浮层打开时
 * 视图会压在对话框上面；启动页还在时视图会盖住开机画面。
 */
/** 会话已无页面时的状态；用于关掉最后一个标签后把面板复位。 */
export function emptyPageState(sessionId: string): PageViewState {
  return {
    sessionId,
    activePageId: null,
    tabs: [],
    url: '',
    title: '',
    loading: false,
    open: false,
  }
}

export function shouldShowPageView(input: {
  requested: boolean
  blocked: boolean
  booting: boolean
  width: number
  height: number
}): boolean {
  if (!input.requested) return false
  if (input.blocked) return false
  if (input.booting) return false
  return input.width > 8 && input.height > 8
}

export function PagePanel(): React.JSX.Element {
  const state = useAtomValue(pageViewStateAtom)
  const setPageState = useSetAtom(setPageViewStateAtom)
  const addPicked = useSetAtom(addSessionPickedElementAtom)
  const drafts = useAtomValue(sessionPickedDraftsAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const hostRef = React.useRef<HTMLDivElement>(null)
  const [picking, setPicking] = React.useState(false)
  /** 连续点选会话开关：true 期间点选循环会一直跑，直到 Esc/完成/超时。 */
  const pickingRef = React.useRef(false)

  const [error, setError] = React.useState<string | null>(null)

  const selectTab = React.useCallback(
    async (pageId: string): Promise<void> => {
      const api = window.nioma?.page
      if (!api || typeof api.selectTab !== 'function' || !activeSessionId) return
      try {
        const next = await api.selectTab(activeSessionId, pageId)
        if (next) setPageState(next)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '切换标签失败')
      }
    },
    [activeSessionId, setPageState],
  )

  const closeTab = React.useCallback(
    async (pageId: string): Promise<void> => {
      const api = window.nioma?.page
      if (!api || typeof api.closeTab !== 'function' || !activeSessionId) return
      try {
        const next = await api.closeTab(activeSessionId, pageId)
        setPageState(next ?? emptyPageState(activeSessionId))
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '关闭标签失败')
      }
    },
    [activeSessionId, setPageState],
  )

  /**
   * 连续点选会话：一次进入，点一个元素立刻入列并继续等下一次点选，
   * Esc（返回 null）或「完成」结束。点选脚本可重复注入，页面序号标注
   * （独立覆盖层）不受影响。
   *
   * 超时不算错误：用户可能已经去干别的了，安静结束会话即可。
   */
  const startPick = React.useCallback(
    async (): Promise<void> => {
      const api = window.nioma?.page
      if (!api || typeof api.pick !== 'function') {
        setError('当前版本不支持选元素')
        return
      }
      const sessionId = state?.sessionId || activeSessionId
      if (!sessionId) {
        setError('还没有选中会话')
        return
      }
      if (pickingRef.current) {
        // 正在点选时再点按钮 = 完成：停掉循环并取消页面上的拾取覆盖层。
        pickingRef.current = false
        setPicking(false)
        if (typeof api.cancelPick === 'function') {
          await api.cancelPick(sessionId).catch(() => undefined)
        }
        return
      }
      setError(null)
      setPicking(true)
      pickingRef.current = true
      try {
        while (pickingRef.current) {
          let result
          try {
            result = await api.pick(sessionId)
          } catch (cause) {
            // 会话已被用户/切换标签关掉时不再报错；超时按正常结束处理。
            if (!pickingRef.current) break
            const message = cause instanceof Error ? cause.message : '选元素失败'
            if (/超时/.test(message)) break
            setError(message)
            break
          }
          // null = 用户按了 Esc：结束会话，已点选的草稿保留。
          if (!result || !pickingRef.current) break
          addPicked(result)
        }
      } finally {
        pickingRef.current = false
        setPicking(false)
      }
    },
    [state?.sessionId, activeSessionId, addPicked],
  )

  /** 卸载/切标签时必须取消页面上的拾取模式，否则覆盖层留在页面里。 */
  React.useEffect(() => {
    return () => {
      if (!pickingRef.current) return
      pickingRef.current = false
      const api = window.nioma?.page
      const sessionId = state?.sessionId || activeSessionId
      if (api && typeof api.cancelPick === 'function' && sessionId) {
        void api.cancelPick(sessionId).catch(() => undefined)
      }
    }
  }, [state?.sessionId, activeSessionId])

  /**
   * 阻塞型浮层计数 + 启动页存在时，页面视图必须隐藏。
   *
   * 原生 `WebContentsView` 永远绘制在 DOM 之上：不隐藏就会出现「模态框/启动页
   * 被页面压住半边」。启动页是 index.html 里的静态节点，不是 React 组件，
   * 所以这里直接查 DOM。
   */
  const [blocked, setBlocked] = React.useState(() => getBlockingOverlayCount() > 0)

  React.useEffect(() => subscribeBlockingOverlays((count) => setBlocked(count > 0)), [])

  React.useLayoutEffect(() => {
    const element = hostRef.current
    const setLayout = window.nioma?.page?.setLayout
    if (!element || typeof setLayout !== 'function') return

    let frame = 0
    /** 发布一次布局；visible 由调用方决定（卸载时必须显式隐藏）。 */
    const publish = (visible: boolean): void => {
      const rect = element.getBoundingClientRect()
      // 侧栏左缘的宽度拖拽手柄是 DOM 绝对定位的 6px 条：原生视图若从槽位左缘
      // 开始贴，会把它和原生 tooltip 一起盖住，指针也落不到手柄上。左侧按手柄
      // 宽度让出一条缝（紧凑布局没有手柄时即为 0），页面视口只让出这几像素。
      const handle = element.closest('.side-panel')?.querySelector<HTMLElement>('.resize-handle')
      const handleRight = handle?.getBoundingClientRect().right ?? 0
      const gutter = Math.max(0, Math.min(handleRight - rect.left, rect.width))
      const width = Math.max(0, rect.width - gutter)
      const booting = document.getElementById('boot-screen') !== null
      const next = {
        sessionId: state?.sessionId ?? '',
        // 带上标签 id：主进程据此只贴这一张，并把同会话其他标签摘掉。
        ...(state?.activePageId ? { pageId: state.activePageId } : {}),
        revision: nextPageLayoutRevision(),
        // 浮层打开或启动页还在时一律隐藏：原生视图盖不到它们的前提是它不存在。
        visible: shouldShowPageView({
          requested: visible,
          blocked,
          booting,
          width,
          height: rect.height,
        }),
        bounds: {
          x: Math.round(rect.x + gutter),
          y: Math.round(rect.y),
          width: Math.round(width),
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
  }, [state?.sessionId, state?.activePageId, blocked])

  if (!state?.open) {
    return (
      <div className="page-panel">
        <AddressBar
          sessionId={activeSessionId ?? ''}
          value=""
          canGoBack={false}
          canGoForward={false}
          canCloseTab={false}
          onNavigate={async (url) => {
            const api = window.nioma?.page
            if (!api || typeof api.navigate !== 'function') {
              setError('当前版本不支持地址栏')
              return
            }
            if (!activeSessionId) {
              setError('还没有选中会话')
              return
            }
            try {
              const next = await api.navigate(activeSessionId, url)
              if (next) {
                setPageState(next)
                setError(null)
              }
            } catch (cause) {
              setError(cause instanceof Error ? cause.message : '打开失败')
            }
          }}
        />
        {/* 空状态也要能报错：用户第一次输入地址就失败时，如果这里不显示原因，
            看起来就是「点了没反应」。 */}
        {error ? <p className="page-panel-error">{error}</p> : null}
        <p className="muted page-panel-empty">
          还没有打开的页面。在上面输入地址，或让 Agent「打开某个网址看看」。
        </p>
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
        {/* 连续点选：一次进入点多个，每个元素带序号标注；再点一次或 Esc 结束。 */}
        <button
          type="button"
          className={`page-panel-pick${picking ? ' active' : ''}`}
          onClick={() => void startPick()}
          title={
            picking
              ? '点选进行中：继续点可加选，再点一次或按 Esc 结束'
              : '连续点选元素：点一个入列一个，每个元素可加批注'
          }
        >
          {picking ? '完成点选' : drafts.length > 0 ? `选元素 · ${drafts.length}` : '选元素'}
        </button>
      </div>
      {/* 加载失败时把原因摆出来：开发服务器没起来是最常见的一种，
          用户看到「连接被拒绝」就知道该先启动服务，而不是以为功能坏了。 */}
      {state.error ? <p className="page-panel-error">{state.error}</p> : null}
      {error ? <p className="page-panel-error">{error}</p> : null}

      <AddressBar
        sessionId={state.sessionId}
        value={state.url}
        canGoBack={state.canGoBack === true}
        canGoForward={state.canGoForward === true}
        canCloseTab={state.tabs.length > 0}
        onBack={async () => {
          const api = window.nioma?.page
          if (!api) return
          try {
            const next = await api.back(state.sessionId)
            if (next) setPageState(next)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '后退失败')
          }
        }}
        onForward={async () => {
          const api = window.nioma?.page
          if (!api) return
          try {
            const next = await api.forward(state.sessionId)
            if (next) setPageState(next)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '前进失败')
          }
        }}
        onNewTab={async () => {
          const api = window.nioma?.page
          if (!api || !activeSessionId) return
          try {
            const next = await api.newTab(activeSessionId)
            setPageState(next)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '新建标签失败')
          }
        }}
        onCloseTab={async () => {
          const api = window.nioma?.page
          if (!api || !state.activePageId) return
          try {
            const next = await api.closeTab(state.sessionId, state.activePageId)
            // null 表示这个会话已经没有页面了：必须写成空状态，
            // 否则面板会保留旧标签、视图也不会卸载。
            setPageState(next ?? emptyPageState(state.sessionId))
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '关闭标签失败')
          }
        }}
        onNavigate={async (url) => {
          const api = window.nioma?.page
          if (!api) return
          try {
            const next = await api.navigate(state.sessionId, url)
            if (next) {
              setPageState(next)
              setError(null)
            }
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '打开失败')
          }
        }}
        onReload={async () => {
          const api = window.nioma?.page
          if (!api || typeof api.reload !== 'function') return
          try {
            const next = await api.reload(state.sessionId)
            if (next) setPageState(next)
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : '刷新失败')
          }
        }}
      />
      {state.tabs.length > 1 ? (
        <div className="page-panel-tabs" role="tablist" aria-label="页面标签">
          {state.tabs.map((tab) => (
            <div
              key={tab.pageId}
              className={`page-panel-tab${tab.active ? ' active' : ''}`}
              role="tab"
              aria-selected={tab.active}
            >
              <button
                type="button"
                className="page-panel-tab-label"
                title={tab.url}
                onClick={() => void selectTab(tab.pageId)}
              >
                {tab.title || tab.url || '新标签页'}
              </button>
              <button
                type="button"
                className="page-panel-tab-close"
                aria-label={`关闭 ${tab.title || tab.url}`}
                onClick={() => void closeTab(tab.pageId)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}
      {/* 这个 div 就是"洞"：它的矩形就是原生视图的位置。不要给它加背景与内边距，
          否则会有一圈露在视图边缘外面。 */}
      <div ref={hostRef} className="page-panel-slot" aria-label="Agent 正在操作的页面" />
    </div>
  )
}

/**
 * 地址栏工具条：后退 / 前进 / 刷新 / 地址 / 新建标签 / 关闭当前标签。
 *
 * 图标用内联 SVG 而不是 `⟳` `↵` 这类字形 —— 字形在不同字体下基线不同，
 * 放进固定尺寸的按钮里会被裁掉一角（用户报过「刷新按钮样式有问题」）。
 */
function AddressBar({
  value,
  canGoBack,
  canGoForward,
  onNavigate,
  onReload,
  onBack,
  onForward,
  onNewTab,
  onCloseTab,
  canCloseTab,
}: {
  sessionId: string
  value: string
  canGoBack: boolean
  canGoForward: boolean
  onNavigate: (url: string) => Promise<void>
  onReload?: () => Promise<void>
  onBack?: () => Promise<void>
  onForward?: () => Promise<void>
  onNewTab?: () => Promise<void>
  onCloseTab?: () => Promise<void>
  canCloseTab: boolean
}): React.JSX.Element {
  const [draft, setDraft] = React.useState(value)
  const [busy, setBusy] = React.useState(false)

  // 页面自己导航（点了链接）时同步回输入框，但不要覆盖用户正在编辑的内容。
  React.useEffect(() => {
    setDraft((current) =>
      current === '' || document.activeElement?.tagName !== 'INPUT' ? value : current,
    )
  }, [value])

  const submit = async (): Promise<void> => {
    const url = draft.trim()
    if (!url || busy) return
    setBusy(true)
    try {
      await onNavigate(url)
    } finally {
      setBusy(false)
    }
  }

  const action = (
    label: string,
    icon: React.ReactNode,
    handler: (() => Promise<void>) | undefined,
    disabled = false,
  ): React.ReactElement => (
    <button
      type="button"
      className="page-tool"
      title={label}
      aria-label={label}
      onClick={() => void handler?.()}
      disabled={disabled || !handler}
    >
      {icon}
    </button>
  )

  return (
    <div className="page-toolbar">
      <div className="page-toolbar-nav">
        {action('后退', <ChevronIcon direction="left" />, onBack, !canGoBack)}
        {action('前进', <ChevronIcon direction="right" />, onForward, !canGoForward)}
        {action('刷新页面', <ReloadIcon />, onReload)}
      </div>
      <input
        className="page-toolbar-input"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            void submit()
          }
          if (event.key === 'Escape') setDraft(value)
        }}
        placeholder="输入地址后回车打开"
        spellCheck={false}
        aria-label="页面地址"
        disabled={busy}
      />
      <div className="page-toolbar-nav">
        {action('新建标签', <PlusIcon />, onNewTab)}
        {action('关闭当前标签', <CloseIcon />, onCloseTab, !canCloseTab)}
      </div>
    </div>
  )
}

/* 图标：16px 线条，stroke 跟随 currentColor，避免字形字体差异。 */
function ChevronIcon({ direction }: { direction: 'left' | 'right' }): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d={direction === 'left' ? 'M10 3L5 8l5 5' : 'M6 3l5 5-5 5'}
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function ReloadIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M13 8a5 5 0 1 1-1.6-3.7M13 3v3.2h-3.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function PlusIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M8 3v10M3 8h10" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function CloseIcon(): React.JSX.Element {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}
