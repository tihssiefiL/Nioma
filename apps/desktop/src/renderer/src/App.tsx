import { useEffect, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { ChannelPublic } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom } from './atoms/session-atoms'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  clampSidePanelWidth,
  sidebarWidthAtom,
  sidePanelWidthAtom,
  themeModeAtom,
} from './atoms/ui-atoms'
import { isTaskCueEnabled, taskAlertsMutedAtom, taskSoundSettingsAtom } from './atoms/task-sound-atoms'
import {
  addInteraction,
  bumpGrantsRevision,
  mergeInteractions,
  removeInteraction,
} from './atoms/interaction-atoms'
import { markSessionUnviewed, markSessionViewed } from './atoms/session-status-atoms'
import { ChatView } from './components/ChatView'
import { InteractionOverlay } from './components/InteractionOverlay'
import { SearchDialog } from './components/SearchDialog'
import { MessageHost } from './components/MessageHost'
import { OnboardingView } from './components/OnboardingView'
import { ProjectList } from './components/ProjectList'
import { QuitExitGuard } from './components/QuitExitGuard'
import { SessionList } from './components/SessionList'
import { SettingsView } from './components/SettingsView'
import { SidePanel } from './components/SidePanel'
import { ResizeHandle } from './components/ResizeHandle'
import { useAppCommands } from './lib/app-commands'
import { subscribeAgentEvents } from './lib/agent-events'
import { applyTheme, watchSystemTheme } from './lib/theme'
import { ConfirmHost, NotificationHost } from './ui'
import { playTaskCue, type TaskCue } from './lib/task-sound'

type View = 'chat' | 'settings'
type PingState = 'checking' | 'ok' | 'failed'

function BellIcon({ muted }: { muted: boolean }): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
      <path d="M10 21h4" />
      {muted ? <path d="M3 3l18 18" /> : null}
    </svg>
  )
}

function GearIcon(): React.JSX.Element {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export function App(): React.JSX.Element {
  const [view, setView] = useState<View>('chat')
  const [state, setState] = useState<PingState>('checking')
  const [runtime, setRuntime] = useState('checking')
  // null = still loading; empty = first run, show the onboarding wizard.
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [themeMode] = useAtom(themeModeAtom)
  const [sidePanelWidth, setSidePanelWidth] = useAtom(sidePanelWidthAtom)
  const [sidebarWidth, setSidebarWidth] = useAtom(sidebarWidthAtom)
  const [mode, setMode] = useAtom(modeAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const taskSoundSettings = useAtomValue(taskSoundSettingsAtom)
  const [taskAlertsMuted, setTaskAlertsMuted] = useAtom(taskAlertsMutedAtom)
  // Event subscriptions live outside React's render cycle; refs keep the
  // callback reading the *current* session and view instead of the ones
  // captured when the subscription was created.
  const activeSessionRef = useRef(activeSessionId)
  activeSessionRef.current = activeSessionId
  const viewRef = useRef(view)
  viewRef.current = view
  const taskSoundSettingsRef = useRef(taskSoundSettings)
  taskSoundSettingsRef.current = taskSoundSettings
  const taskAlertsMutedRef = useRef(taskAlertsMuted)
  taskAlertsMutedRef.current = taskAlertsMuted

  async function refreshChannels(): Promise<void> {
    try {
      setChannels(await window.nioma.channels.list())
    } catch {
      setChannels([])
    }
  }

  useEffect(() => {
    void refreshChannels()
  }, [])

  // Keep the static HTML boot screen above the renderer until the first
  // workspace view is ready, then fade it away without a blank frame.
  useEffect(() => {
    if (channels === null) return
    const screen = document.getElementById('boot-screen')
    if (!screen) return
    const bootStartedAt = (window as Window & { __niomaBootStartedAt?: number }).__niomaBootStartedAt
    const elapsed = bootStartedAt === undefined ? 0 : performance.now() - bootStartedAt
    const wait = Math.max(0, 1_200 - elapsed)
    let removeTimer = 0
    const hideTimer = window.setTimeout(() => {
      screen.classList.add('is-leaving')
      removeTimer = window.setTimeout(() => screen.remove(), 460)
    }, wait)
    return () => {
      window.clearTimeout(hideTimer)
      window.clearTimeout(removeTimer)
    }
  }, [channels])

  // 两块侧栏宽度都是用户设定的持久值：窗口变小时收窄到仍能给对话区留出空间，
  // 窗口再变大时保留用户原意（不主动拉回默认宽度）。
  useEffect(() => {
    function clampToViewport(): void {
      setSidebarWidth((current) => {
        const next = clampSidebarWidth(current, window.innerWidth)
        return next === current ? current : next
      })
      setSidePanelWidth((current) => {
        // 右侧栏还要扣除左侧栏已占的宽度，避免两边同时变宽把对话区挤没。
        const next = clampSidePanelWidth(current, window.innerWidth - sidebarWidth)
        return next === current ? current : next
      })
    }

    clampToViewport()
    window.addEventListener('resize', clampToViewport)
    return () => window.removeEventListener('resize', clampToViewport)
  }, [setSidebarWidth, setSidePanelWidth, sidebarWidth])

  // 列宽改动写回主进程偏好。防抖：拖动期间只落一次盘，窗口变化引起的夹取也能合并。
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void window.nioma.ui.set({ sidebarWidth, sidePanelWidth }).catch(() => undefined)
    }, 250)
    return () => window.clearTimeout(timer)
  }, [sidebarWidth, sidePanelWidth])

  // Human-in-the-loop dialogs: approvals and ask-user questions are delivered
  // as runtime events. Keep the subscription at app level (not inside chat) so
  // the modal still shows while the user is in settings.
  useEffect(() => {
    const notifyTaskCue = (cue: TaskCue): void => {
      if (taskAlertsMutedRef.current || !isTaskCueEnabled(taskSoundSettingsRef.current, cue)) return
      void playTaskCue(cue, taskSoundSettingsRef.current.tones?.[cue])
      if (taskSoundSettingsRef.current.systemNotification && !document.hasFocus()) {
        void window.nioma.notifications.taskFinished(cue)
      }
    }

    const unsubscribe = subscribeAgentEvents((event) => {
      if (event.type === 'interaction.requested') {
        addInteraction(event.interaction)
        notifyTaskCue('waiting')
        return
      }
      if (event.type === 'interaction.resolved') {
        removeInteraction(event.interactionId)
        // 一次审批结案可能新增一条“本会话”授权，已挂载的授权列表要重拉。
        bumpGrantsRevision()
        return
      }
      if (event.type === 'run.started') {
        // A new turn supersedes whatever the previous one left behind.
        markSessionViewed(event.sessionId)
        return
      }
      if (event.type === 'run.finished') {
        if (event.status === 'done' || event.status === 'failed' || event.status === 'stopped') {
          notifyTaskCue(event.status)
        }
        // Unread means "finished where the user cannot see it": another
        // session, an unfocused window, or the settings page covering the
        // conversation. A stopped turn is user-initiated, so it never raises
        // a badge.
        const visible =
          document.hasFocus() &&
          viewRef.current === 'chat' &&
          event.sessionId === activeSessionRef.current
        if (event.status !== 'stopped' && !visible) markSessionUnviewed(event.sessionId)
        else markSessionViewed(event.sessionId)
      }
    })
    void window.nioma.agent
      .pending()
      .then(mergeInteractions)
      .catch(() => undefined)
    return unsubscribe
  }, [])

  // Opening a conversation (or coming back to a focused window) is what clears
  // the unread mark, mirroring how the badge was raised in the first place.
  useEffect(() => {
    const clearActive = (): void => {
      if (!document.hasFocus() || viewRef.current !== 'chat') return
      const sessionId = activeSessionRef.current
      if (sessionId) markSessionViewed(sessionId)
    }
    clearActive()
    window.addEventListener('focus', clearActive)
    document.addEventListener('visibilitychange', clearActive)
    return () => {
      window.removeEventListener('focus', clearActive)
      document.removeEventListener('visibilitychange', clearActive)
    }
  }, [activeSessionId, view])

  // Apply the selected theme; in system mode follow OS appearance changes.
  useEffect(() => {
    applyTheme(themeMode)
    if (themeMode !== 'system') return
    return watchSystemTheme(() => applyTheme('system'))
  }, [themeMode])

  // Without this guard, dropping a file outside a handled zone would
  // navigate the whole window to file:// and lose the app state.
  useEffect(() => {
    const prevent = (event: DragEvent): void => event.preventDefault()
    window.addEventListener('dragover', prevent)
    window.addEventListener('drop', prevent)
    return () => {
      window.removeEventListener('dragover', prevent)
      window.removeEventListener('drop', prevent)
    }
  }, [])

  // 菜单栏快捷键（新建会话/关闭预览/设置/侧栏/聚焦输入框）由主进程转发过来，
  // 这里统一执行；Esc 停止仍在渲染层本地处理，因为它只在对话页有意义。
  useAppCommands({ view, setView: (next) => setView(next) })

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.isComposing) return
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && view === 'chat') {
        // No-op when idle; the runtime ignores cancel without an active run.
        void window.nioma.agent.stop().catch(() => undefined)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [view])

  useEffect(() => {
    let cancelled = false

    window.nioma
      .ping()
      .then((value) => {
        if (!cancelled) setState(value === 'pong' ? 'ok' : 'failed')
      })
      .catch(() => {
        if (!cancelled) setState('failed')
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    window.nioma
      .runtimeState()
      .then((value) => {
        if (!cancelled) setRuntime(value.status)
      })
      .catch(() => {
        if (!cancelled) setRuntime('failed')
      })

    return () => {
      cancelled = true
    }
  }, [])

  // Settings is a dedicated full-window page with its own navigation.
  if (view === 'settings') {
    return (
      <>
        <SettingsView onBack={() => setView('chat')} />
        <InteractionOverlay />
        <MessageHost />
        <NotificationHost />
        <ConfirmHost />
        <QuitExitGuard />
      </>
    )
  }

  return (
    <div
      className="app"
      style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
      <aside className="sidebar">
        <ResizeHandle
          edge="right"
          width={sidebarWidth}
          min={MIN_SIDEBAR_WIDTH}
          max={MAX_SIDEBAR_WIDTH}
          defaultWidth={DEFAULT_SIDEBAR_WIDTH}
          label="调整会话列表宽度"
          clamp={(next) => clampSidebarWidth(next, window.innerWidth)}
          onChange={setSidebarWidth}
        />
        <div className="titlebar-drag" aria-hidden="true" />
        <div className="brand-row">
          <div className="brand">
            <span className={`dot ${state}`} />
            <span>Nioma</span>
          </div>
          <div className="mode-switch" role="group" aria-label="模式切换" data-mode={mode}>
            <span className="mode-thumb" aria-hidden="true" />
            <button
              type="button"
              className={mode === 'agent' ? 'mode active' : 'mode'}
              aria-pressed={mode === 'agent'}
              title="Agent：绑定项目，可读写文件与执行命令"
              onClick={() => setMode('agent')}
            >
              Agent
            </button>
            <button
              type="button"
              className={mode === 'chat' ? 'mode active' : 'mode'}
              aria-pressed={mode === 'chat'}
              title="Chat：纯对话，不执行文件与命令"
              onClick={() => setMode('chat')}
            >
              Chat
            </button>
          </div>
        </div>

        {mode === 'agent' ? <ProjectList /> : null}

        <SessionList />

        <div className="sidebar-footer">
          <button
            type="button"
            className="icon-button"
            aria-label="设置"
            title="设置 (⌘,)"
            onClick={() => setView('settings')}
          >
            <GearIcon />
          </button>
          <button
            type="button"
            className={`icon-button task-alert-bell${taskAlertsMuted ? ' is-muted' : ''}`}
            aria-label={taskAlertsMuted ? '恢复任务提醒' : '静音任务提醒'}
            aria-pressed={taskAlertsMuted}
            title={taskAlertsMuted ? '任务提醒已静音，点击恢复' : '点击静音任务提醒'}
            onClick={() => setTaskAlertsMuted((muted) => !muted)}
          >
            <BellIcon muted={taskAlertsMuted} />
          </button>
          <div className="sidebar-status">
            <div className="runtime">runtime: {runtime}</div>
          </div>
        </div>
      </aside>

      <main className="content">
        {channels !== null && channels.length === 0 ? (
          <OnboardingView onDone={() => void refreshChannels()} />
        ) : (
          <div
            className="workspace"
            style={{ '--side-panel-width': `${sidePanelWidth}px` } as React.CSSProperties}
          >
            <ChatView />
            <SidePanel />
          </div>
        )}
      </main>

      <InteractionOverlay />
      <SearchDialog />
      <MessageHost />
      <NotificationHost />
      <ConfirmHost />
      <QuitExitGuard />
    </div>
  )
}