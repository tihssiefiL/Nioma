import { flushSync } from 'react-dom'
import { settleLibraryRun } from './lib/library-run-tracker'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import { resolveTaskResult, type ChannelPublic, type SelectionRestore } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom, sessionsAtom } from './atoms/session-atoms'
import { activeProjectIdAtom, projectsAtom } from './atoms/project-atoms'
import { selectionMemoryAtom } from './atoms/selection-atoms'
import { tabOfSession } from './lib/session-tab'
import { appViewAtom, settingsSectionAtom } from './atoms/app-view-atoms'
import { startupUpdateAtom, updateBadgeAtom } from './atoms/update-atoms'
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
import {
  isTaskCueEnabled,
  taskAlertsMutedAtom,
  taskSoundSettingsAtom,
  volumePercentToMultiplier,
} from './atoms/task-sound-atoms'
import {
  addInteraction,
  bumpGrantsRevision,
  mergeInteractions,
  removeInteraction,
} from './atoms/interaction-atoms'
import {
  markSessionUnviewed,
  markSessionViewed,
  setAnalysisAttention,
} from './atoms/session-status-atoms'
import { ChatView } from './components/ChatView'
import { AnalysisFlow } from './components/AnalysisFlow'
import {
  pruneSessionChatsOutsideProject,
  pushRuntimeEvents,
  sessionChatCacheSnapshot,
  trimSessionChatCache,
} from './atoms/chat-atoms'
import { highlightCacheSize } from './lib/syntax-highlight'
import { InteractionOverlay } from './components/InteractionOverlay'
import { DirectoryGrantDialog } from './components/DirectoryGrantDialog'
import { SearchDialog } from './components/SearchDialog'
import { RecoveryWizard } from './components/RecoveryWizard'
import { MessageHost } from './components/MessageHost'
import { OnboardingView } from './components/OnboardingView'
import { ProjectList } from './components/ProjectList'
import { QuitExitGuard } from './components/QuitExitGuard'
import { TaskCenter } from './components/TaskCenter'
import { SessionList } from './components/SessionList'
import { TaskAlertBell } from './components/TaskAlertBell'
import { SettingsView } from './components/SettingsView'
import { SidePanel } from './components/SidePanel'
import { WorkspaceStatusBar } from './components/WorkspaceStatusBar'
import { TerminalDock } from './components/TerminalDock'
import { TerminalConfirmHost } from './components/TerminalConfirmHost'
import { ResizeHandle } from './components/ResizeHandle'
import { useAppCommands } from './lib/app-commands'
import { startupUpdateTarget, useStartupUpdateCheck } from './lib/startup-update'
import { subscribeAgentEventBatches, subscribeAgentEvents } from './lib/agent-events'
import { applyTheme, resolveTheme, systemPrefersDark, watchSystemTheme } from './lib/theme'
import { ConfirmHost, NotificationHost, Tooltip } from './ui'
import { finishedTaskCue, playTaskCue, type TaskCue } from './lib/task-sound'

type PingState = 'checking' | 'ok' | 'failed'

function GearIcon(): React.JSX.Element {
  return (
    <svg className="footer-gear"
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

function SunIcon(): React.JSX.Element {
  return (
    <svg className="footer-sun"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </svg>
  )
}

function sameSessionMemory(
  a: SelectionRestore['sessionByMode'],
  b: SelectionRestore['sessionByMode'],
): boolean {
  return (a?.agent ?? null) === (b?.agent ?? null) && (a?.chat ?? null) === (b?.chat ?? null)
}

function MoonIcon(): React.JSX.Element {
  return (
    <svg className="footer-moon"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z" />
    </svg>
  )
}

export function App(): React.JSX.Element {
  const [view, setView] = useAtom(appViewAtom)
  const [state, setState] = useState<PingState>('checking')
  // null = still loading; empty = first run, show the onboarding wizard.
  const [channels, setChannels] = useState<ChannelPublic[] | null>(null)
  const [themeMode, setThemeMode] = useAtom(themeModeAtom)
  // system 模式下图标要跟着系统外观走：media query 变化不触发 React 重绘，
  // 所以把“系统当前是不是深色”提成 state，在下面的监听里同步。
  const [systemDark, setSystemDark] = useState(() => systemPrefersDark())
  const [sidePanelWidth, setSidePanelWidth] = useAtom(sidePanelWidthAtom)
  const [sidebarWidth, setSidebarWidth] = useAtom(sidebarWidthAtom)
  const [mode, setMode] = useAtom(modeAtom)
  const activeSessionId = useAtomValue(activeSessionIdAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const sessions = useAtomValue(sessionsAtom)
  // 需求分析会话走专用面板：它的「消息」是提案与计划版本，不是普通对话。
  const activeSession = sessions.find((item) => item.id === activeSessionId) ?? null
  // 模式切换时会话选择稍后才同步，任务中心直接跟随模式和当前项目。
  const taskProjectId = mode === 'chat' ? null : activeProjectId
  const taskSoundSettings = useAtomValue(taskSoundSettingsAtom)
  const [taskAlertsMuted, setTaskAlertsMuted] = useAtom(taskAlertsMutedAtom)
  // Event subscriptions live outside React's render cycle; refs keep the
  // callback reading the *current* session and view instead of the ones
  // captured when the subscription was created.
  const activeSessionRef = useRef(activeSessionId)
  activeSessionRef.current = activeSessionId
  const [selectionMemory, setSelectionMemory] = useAtom(selectionMemoryAtom)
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

  // D1：低频上报渲染层缓存/DOM 纯数字统计给主进程诊断摘要（不含任何内容）。
  useEffect(() => {
    const report = (): void => {
      const api = window.nioma?.diagnostics?.reportRendererStats
      if (typeof api !== 'function') return
      const snapshot = sessionChatCacheSnapshot()
      void api({
        chatCacheSize: snapshot.size,
        chatCacheWeight: snapshot.totalWeight,
        highlightEntries: highlightCacheSize(),
        heightCacheEntries: snapshot.heightCache.heights,
        heightCacheSessions: snapshot.heightCache.sessions,
        domNodes: document.querySelectorAll('*').length,
        visibleMessages: document.querySelectorAll('.message').length,
      }).catch(() => undefined)
    }
    // 首次上报延后到首屏 load 之后，避免在 did-finish-load 前遍历 DOM / 触发 IPC。
    const initial = window.setTimeout(report, 1200)
    const timer = window.setInterval(report, 5000)
    return () => {
      window.clearTimeout(initial)
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    void refreshChannels()
  }, [])

  // 临时目录授权变化（新增 / 撤销 / 过期）时刷新授权清单：会话头部与目录授权弹层
  // 共用同一个 revision 信号。
  useEffect(() => {
    const grants = window.nioma?.grants
    if (!grants) return
    return grants.onChanged(() => bumpGrantsRevision())
  }, [])

  // 会话级授权（含完全自动模式）被另一端（手机）切换后，桌面输入栏徽标同步刷新。
  useEffect(() => {
    const agent = window.nioma?.agent
    if (!agent?.onGrantsChanged) return
    return agent.onGrantsChanged(() => bumpGrantsRevision())
  }, [])

  // 每次打开应用查一次新版本；有的话直接带到「设置 → 关于」——安装包就在那一页，
  // 让用户自己找到「关于」反而多两步。结论另存进 atom，关于面板不用再发一次请求。
  // 首次安装（还没配渠道、正停在引导页）不跳：那时该先配 Key，不是先升级。
  const setSettingsSection = useSetAtom(settingsSectionAtom)
  const setStartupUpdate = useSetAtom(startupUpdateAtom)
  useStartupUpdateCheck({
    channels,
    onResult: (result) => {
      setStartupUpdate(result)
      if (startupUpdateTarget(result) !== 'about') return
      setSettingsSection('about')
      setView('settings')
    },
  })

  // Keep the static HTML boot screen above the renderer until the first
  // workspace view is ready, then fade it away without a blank frame.
  useEffect(() => {
    if (channels === null) return
    const screen = document.getElementById('boot-screen')
    if (!screen) return
    const bootStartedAt = (window as Window & { __niomaBootStartedAt?: number }).__niomaBootStartedAt
    // 真实界面已经就绪：只保留极短的启动动画过渡，不再人为等待满 1.2s，
    // 让用户更早获得可交互窗口（不是提前标记就绪，React 首屏已经挂载完成）。
    const elapsed = bootStartedAt === undefined ? 0 : performance.now() - bootStartedAt
    const wait = Math.max(0, 160 - elapsed)
    let removeTimer = 0
    const hideTimer = window.setTimeout(() => {
      screen.classList.add('is-leaving')
      removeTimer = window.setTimeout(() => screen.remove(), 180)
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

  // 视图记忆：标签、当前项目、当前会话变了就写回主进程，下次启动据此恢复。
  useEffect(() => {
    const previous = selectionMemory
    // 空值不覆盖已有记忆：「新对话」空状态、Chat 模式（没有项目）都只是“这次没看它”，
    // 并不意味着用户把上次的目标忘了；写成 null 会让下次启动再也回不去。
    // 两个标签各自记住会话（sessionByMode）：切到 Chat 不会把 Agent 记住的项目会话洗掉。
    const remembered = { ...(previous?.sessionByMode ?? {}) }
    if (activeSessionId && (!activeSession || tabOfSession(activeSession) === mode)) {
      remembered[mode] = activeSessionId
    }
    const next: SelectionRestore = {
      mode,
      projectId: activeProjectId ?? previous?.projectId ?? null,
      sessionId: activeSessionId ?? previous?.sessionId ?? null,
      sessionByMode: remembered,
    }
    if (
      previous &&
      previous.mode === next.mode &&
      previous.projectId === next.projectId &&
      previous.sessionId === next.sessionId &&
      sameSessionMemory(previous.sessionByMode, next.sessionByMode)
    ) {
      return
    }
    setSelectionMemory(next)
    // 写盘只是尽力而为：失败只影响下次启动能否恢复，不该打断切会话。
    void window.nioma.ui.set({ selection: next }).catch(() => undefined)
  }, [mode, activeProjectId, activeSessionId, activeSession, selectionMemory, setSelectionMemory])

  // 需求分析进入「等你看」的阶段时，侧栏要亮起来：它不走 run.finished，
  // 不注册就完全没有注意力信号。completed 只在没被看到时登记。
  useEffect(() => {
    return window.nioma.analysis.onChanged((push) => {
      // completed 的绿色只在「完成后还没被看到」时亮：用户正盯着这个会话
      // 就不用登记，打开过的会话由 AnalysisFlow.load 清除，避免常驻绿。
      const visibleNow =
        document.hasFocus() && viewRef.current === 'chat' && push.sessionId === activeSessionRef.current
      const attention =
        push.stage === 'awaiting_approval' ||
        push.stage === 'verifying' ||
        push.stage === 'failed' ||
        (push.stage === 'completed' && !visibleNow)
          ? push.stage
          : null
      setAnalysisAttention(push.sessionId, attention)
    })
  }, [])

  // Human-in-the-loop dialogs: approvals and ask-user questions are delivered
  // as runtime events. Keep the subscription at app level (not inside chat) so
  // the modal still shows while the user is in settings.
  useEffect(() => {
    const notifyTaskCue = (cue: TaskCue): void => {
      if (taskAlertsMutedRef.current || !isTaskCueEnabled(taskSoundSettingsRef.current, cue)) return
      void playTaskCue(
        cue,
        taskSoundSettingsRef.current.tones?.[cue],
        volumePercentToMultiplier(taskSoundSettingsRef.current.volume),
      )
      if (taskSoundSettingsRef.current.systemNotification && !document.hasFocus()) {
        void window.nioma.notifications.taskFinished(cue)
      }
    }

    const unsubscribeBatch = subscribeAgentEventBatches((events) => {
      // 聊天缓存是应用级状态：路由必须挂在常驻的 App 上，而不是某个视图里。
      // 放在 ChatView 时，一旦打开的是需求分析面板（ChatView 未挂载），子会话
      // 的 run.finished 就没人消费，侧栏会永远显示「执行中」。
      pushRuntimeEvents(events)
    })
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
        // 后台任务完成：延迟一小段合并多次完成，再按容量/预算回收旧会话缓存。
        if (trimTimerRef.current === null) {
          trimTimerRef.current = setTimeout(() => {
            trimTimerRef.current = null
            trimSessionChatCache(activeSessionRef.current ?? null)
          }, 250)
        }
        // 任务库发起的执行在这一轮结束时回写结果（与业务完成勾选无关）。
        // 第十五轮：统一用结构化结果判定，运行结束但任务未成功时不能写为已结束。
        const taskResult = resolveTaskResult({
          status: event.status,
          ...(event.outcome ? { outcome: event.outcome } : {}),
          text: event.text ?? '',
          changes: event.changes ?? [],
          ...(event.deliverables ? { deliverables: event.deliverables } : {}),
        })
        void settleLibraryRun({
          sessionId: event.sessionId,
          runId: event.runId,
          status: event.status === 'running' ? 'done' : event.status,
          result: taskResult,
        })
        const cue = finishedTaskCue(event, taskResult.succeeded)
        if (cue) notifyTaskCue(cue)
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
    return () => {
      unsubscribeBatch()
      unsubscribe()
    }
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
    return watchSystemTheme(() => {
      setSystemDark(systemPrefersDark())
      applyTheme('system')
    })
  }, [themeMode])

  // 侧栏底部的主题按钮：一按就在深/浅之间切，system 模式下先落到“与当前观感相反”的
  // 显式主题——三档（深色/浅色/跟随系统）的完整选择仍在设置里。
  const resolvedTheme = resolveTheme(themeMode, systemDark)
  const nextTheme = resolvedTheme === 'dark' ? 'light' : 'dark'
  function toggleTheme(): void {
    setThemeMode(nextTheme)
    // 立刻生效，不等 effect：切主题是即时观感动作，不能慢一帧。
    applyTheme(nextTheme)
    setSystemDark(systemPrefersDark())
    void window.nioma.ui.set({ theme: nextTheme }).catch(() => undefined)
  }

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

  // 会话聊天缓存有界：切换会话时按真实访问时间 LRU + 体量预算清理旧的非活动会话。
  useEffect(() => {
    trimSessionChatCache(activeSessionId ?? null)
  }, [activeSessionId])
  // 切换/关闭项目时释放其他项目已加载的空闲会话缓存（通用会话与运行中会话保留）。
  useEffect(() => {
    const projectBySession = new Map(sessions.map((session) => [session.id, session.projectId]))
    pruneSessionChatsOutsideProject(
      activeProjectId ?? null,
      (sessionId) => projectBySession.get(sessionId),
      activeSessionId ?? null,
    )
  }, [activeProjectId, sessions, activeSessionId])
  // 后台任务结束后重新评估缓存容量（合并同一批完成的多个任务，避免逐条事件全量遍历）。
  const trimTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (trimTimerRef.current !== null) clearTimeout(trimTimerRef.current)
    },
    [],
  )

  // 红点角标：有新版时「设置」齿轮亮红点，进过一次关于页即熄灭（见 SettingsView）。
  const showUpdateBadge = useAtomValue(updateBadgeAtom)

  // 设置页是整页视图：隐藏侧栏与主内容区，但保留终端 xterm 实例和
  // 事件订阅，返回对话时仍可操作原来的标签。
  // 所有入口共用同一次视图切换。只延后页面渲染，命令仍读取最新的 atom。
  const [settingsOpen, showSettings] = useState(view === 'settings')
  useLayoutEffect(() => {
    const next = view === 'settings'
    if (next === settingsOpen) return
    if (!document.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      showSettings(next)
      return
    }

    // 快速返回时，跳过的过渡仍会调用回调，不能重新打开已关闭的页面。
    let stale = false
    document.startViewTransition(() => {
      if (!stale) flushSync(() => showSettings(next))
    })
    return () => { stale = true }
  }, [view, settingsOpen])
  const fullViewOpen = settingsOpen
  return (
    <div
      className="app"
      style={{ '--sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
      {settingsOpen ? (
        <SettingsView onBack={() => setView('chat')} />
      ) : (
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
        <div className="titlebar-drag">
          {(mode === 'chat' || taskProjectId) && (
            <TaskCenter
              projectId={taskProjectId}
              sessions={sessions}
              name={taskProjectId ? projects.find(item => item.id === taskProjectId)?.name ?? '当前项目' : 'Chat'}
            />
          )}
        </div>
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
              title="Chat：通用助手，不绑定项目，可直接提问"
              onClick={() => setMode('chat')}
            >
              Chat
            </button>
          </div>
        </div>

        {mode === 'agent' ? <ProjectList /> : null}

        <SessionList />

        <div className="sidebar-footer">
          <Tooltip label="设置 (⌘,)">
            <button
              type="button"
              className="icon-button"
              aria-label="设置"
              onClick={() => setView('settings')}
            >
              <GearIcon />
              {showUpdateBadge ? <span className="update-badge-dot" aria-hidden="true" /> : null}
            </button>
          </Tooltip>
          <Tooltip label={nextTheme === 'light' ? '切换到浅色模式' : '切换到深色模式'}>
            <button
              type="button"
              className="icon-button"
              aria-label={nextTheme === 'light' ? '切换到浅色模式' : '切换到深色模式'}
              onClick={toggleTheme}
            >
              {/* 图标画的是“当前生效的主题”，点击去另一半：月亮=现在是深色。 */}
              {resolvedTheme === 'dark' ? <MoonIcon /> : <SunIcon />}
            </button>
          </Tooltip>
          <TaskAlertBell
            settings={taskSoundSettings}
            muted={taskAlertsMuted}
            onMuteChange={setTaskAlertsMuted}
            onAdjustVolume={() => {
              setSettingsSection('sound')
              setView('settings')
            }}
          />
        </div>
        </aside>
      )}

      <main className="content" hidden={fullViewOpen}>
        {channels !== null && channels.length === 0 ? (
          !fullViewOpen && <OnboardingView onDone={() => void refreshChannels()} />
        ) : (
          <div className="content-column">
            {!fullViewOpen && <div
              className="workspace"
              style={{ '--side-panel-width': `${sidePanelWidth}px` } as React.CSSProperties}
            >
              {activeSession?.flow === 'analysis' ? (
                <AnalysisFlow session={activeSession} />
              ) : (
                <ChatView />
              )}
              <SidePanel />
              <div id="git-review-host" />
            </div>}
            <TerminalDock />
            {!fullViewOpen && <WorkspaceStatusBar />}
          </div>
        )}
      </main>

      <RecoveryWizard />
      <InteractionOverlay />
      <DirectoryGrantDialog />
      {!fullViewOpen && <SearchDialog />}
      <MessageHost />
      <NotificationHost />
      <ConfirmHost />
      <TerminalConfirmHost />
      <QuitExitGuard />
    </div>
  )
}