import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  FileNode,
  MemoryItem,
  ReferenceTreeEntry,
  SessionReference,
  TodoItem,
  TurnRecord,
} from '@nioma/protocol'
import { MAX_REFERENCES, sessionScopeOf } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  modeAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import {
  activatePreviewTabAtom,
  activePreviewIdAtom,
  attachmentPreviewTab,
  clearActivePreviewAtom,
  closePreviewTabAtom,
  collectFilePaths,
  generatedPreviewTab,
  openPreviewTabAtom,
  previewActiveByContextAtom,
  previewContextKey,
  previewTabsAtom,
  projectPreviewTab,
  prunePreviewTabsAtom,
  referencePreviewTab,
  serializePreviewTabs,
  visiblePreviewTabs,
  type PreviewScope,
} from '../atoms/preview-atoms'
import {
  DEFAULT_SIDE_PANEL_WIDTH,
  MAX_SIDE_PANEL_WIDTH,
  MIN_SIDE_PANEL_WIDTH,
  clampSidePanelWidth,
  composerReferenceAtom,
  fileRevealAtom,
  sidePanelCollapsedAtom,
  savedSidePanelCollapsedAtom,
  compactPanelAtom,
  sidePanelTabAtom,
  pageViewStateAtom,
  setPageViewStateAtom,
  filesSourceViewAtom,
  clampFilesSourceView,
  sidePanelWidthAtom,
  sidebarWidthAtom,
  type SidePanelTab,
} from '../atoms/ui-atoms'
import { PreviewPane, PreviewTabStrip, useRevalidatePreviews } from './PreviewTabs'
import { ResizeHandle } from './ResizeHandle'
import { subscribeAgentEvents } from '../lib/agent-events'
import { notifyAttachmentsChanged, MAX_ATTACHMENT_BYTES, readFileAsBase64, subscribeAttachmentsChanged } from '../lib/attachments'
import { planDrop, type DropCandidate } from '../lib/reference-drop'
import { formatIpcError } from '../lib/ipc-error'
import { centerTabInStrip } from '../lib/tab-strip'
import { resolvePagePanelFocus } from '../lib/page-panel-focus'
import { fileManagerLabel, fileManagerName } from '../lib/file-manager'
import { ChangesTab } from './ChangesTab'
import { GitTab } from './GitTab'
import { TodoTab } from './TodoTab'
import { MemoryTab } from './MemoryTab'
import { FilesTab } from './FilesTab'
import { FilesSourceSwitch } from './FilesSourceSwitch'
import { ProjectSkills } from './ProjectSkills'
import { ShellPanel } from './ShellPanel'
import { ExecutionDetailsPanel } from './ExecutionDetailsPanel'
import { PagePanel } from './PagePanel'
import { ConversationFiles } from './ConversationFiles'
import { FileIcon } from './FileIcon'
import { usePrefsSync } from '../lib/use-prefs-sync'
import { Checkbox, Input, Menu, Modal, Select, Textarea, confirm, notify } from '../ui'

/* ------------------------------------------------------------------ */
/* Tab: changes across all turns, with per-file revert                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Tab: project-scoped + global memory                                 */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Tab: project todos                                                  */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Panel shell: tabs + collapse                                        */
/* ------------------------------------------------------------------ */

const TABS: Array<{ id: SidePanelTab; label: string }> = [
  { id: 'files', label: '文件' },
  { id: 'changes', label: '改动' },
  { id: 'git', label: 'Git' },
  { id: 'memory', label: '记忆' },
  { id: 'todos', label: '任务库' },
  /** 页面：内置浏览器，Chat 也能看网页；原生视图在 DOM 之上，这里只挖洞。 */
  { id: 'page', label: '页面' },
  /** 执行详情：本会话各轮执行记录的索引，点开看详情或定位回对应对话消息。 */
  { id: 'execution', label: '执行详情' },
]

/**
 * 只在 Agent 模式出现的 Tab。
 *
 * 技能：Chat 不注入技能目录，项目技能配置只对 Agent 会话有意义。
 * 命令记录：按命令分条展示 Agent 跑过什么（只读，不接受输入，
 * 叫成终端会让人以为能跑 vim；叫「命令记录」以区别于设置里的「执行详情」）。
 */
const AGENT_TABS: Array<{ id: SidePanelTab; label: string }> = [
  { id: 'skills', label: '技能' },
  { id: 'shell', label: '命令记录' },
]

export function SidePanel(): React.JSX.Element | null {
  const mode = useAtomValue(modeAtom)
  const sessions = useAtomValue(sessionsAtom)
  const sessionId = useAtomValue(activeSessionIdAtom)
  const projectId = useAtomValue(activeProjectIdAtom)
  const activeSession = sessions.find((item) => item.id === sessionId) ?? null
  /**
   * 不走项目上下文的会话：通用助手（Agent + general，不绑项目）与 Chat（旧 chat
   * 会话的 scope 也是 general）；还没有会话且没有活动项目时同样按无项目展示。
   * 隐藏 Git、项目技能、项目文件等依赖项目的入口。
   */
  const projectFree =
    mode === 'chat' ||
    (activeSession !== null
      ? sessionScopeOf(activeSession) === 'general'
      : projectId === null)
  const compact = useAtomValue(compactPanelAtom)
  const savedCollapsed = useAtomValue(savedSidePanelCollapsedAtom)
  const [collapsed, setCollapsed] = useAtom(sidePanelCollapsedAtom)
  const [tab, setTab] = useAtom(sidePanelTabAtom)
  // 文件面板来源：项目文件或对话文件。存储值可能被改坏，读取时夹到合法区间。
  const [filesSourceViewStored, setFilesSourceView] = useAtom(filesSourceViewAtom)
  const filesSourceView = clampFilesSourceView(filesSourceViewStored)
  // 标签 / 折叠 / 打开的预览标签都写回 ui.json；首帧跳过（值刚读回来）。
  usePrefsSync(tab, (value) => {
    void window.nioma.ui.set({ sidePanelTab: value }).catch(() => undefined)
  })
  usePrefsSync(savedCollapsed, (value) => {
    void window.nioma.ui.set({ sidePanelCollapsed: value }).catch(() => undefined)
  })
  // Chat 会话没有 shell 与技能 Tab；通用助手再隐去依赖项目的 Git / 项目技能。
  // 停在被隐藏的 Tab 上时回到「文件」，不要停在空 Tab 上。
  const baseTabs = mode === 'agent' ? [...TABS, ...AGENT_TABS] : TABS
  const hiddenForGeneral = new Set<SidePanelTab>(['git', 'skills'])
  const tabs = projectFree
    ? baseTabs.filter((entry) => !hiddenForGeneral.has(entry.id))
    : baseTabs
  const activeTab: SidePanelTab = tabs.some((entry) => entry.id === tab) ? tab : 'files'
  const sidebarWidth = useAtomValue(sidebarWidthAtom)
  const [width, setWidth] = useAtom(sidePanelWidthAtom)
  const reveal = useAtomValue(fileRevealAtom)

  const previewTabs = useAtomValue(previewTabsAtom)
  const activePreviewId = useAtomValue(activePreviewIdAtom)
  // 打开着的文件预览标签写回 ui.json：重启后回到同一排标签。只存文件型标签，
  // 附件/引用标签的 id 是会话内瞬时句柄（恢复出来只会是死标签）。
  // 恢复后仍然走下面的存活剪枝，项目文件找不到、项目/会话被删都会自动消失。
  const persistedPreviewRecords = useMemo(() => serializePreviewTabs(previewTabs), [previewTabs])
  usePrefsSync(persistedPreviewRecords, (records) => {
    void window.nioma.ui.set({ previewTabs: records }).catch(() => undefined)
  })
  const activatePreview = useSetAtom(activatePreviewTabAtom)
  const closePreview = useSetAtom(closePreviewTabAtom)
  const clearActivePreview = useSetAtom(clearActivePreviewAtom)
  const prunePreviews = useSetAtom(prunePreviewTabsAtom)
  const [activeByContext, setActiveByContext] = useAtom(previewActiveByContextAtom)

  const setActive = useSetAtom(activePreviewIdAtom)
  const scope = useMemo<PreviewScope>(
    // 通用助手不绑定项目：不展示当前项目的预览标签。
    () => ({ mode, projectId: projectFree ? null : projectId, sessionId }),
    [mode, projectId, sessionId, projectFree],
  )
  // 只显示当前项目 + 当前会话的标签；其它作用域的标签保留但不显示。
  const visibleTabs = useMemo(() => visiblePreviewTabs(previewTabs, scope), [previewTabs, scope])
  const activePreview = visibleTabs.find((entry) => entry.id === activePreviewId) ?? null

  const pageState = useAtomValue(pageViewStateAtom)
  const setPageState = useSetAtom(setPageViewStateAtom)
  /**
   * 每个会话最近一次看到的页面事实（激活标签 + 聚焦信号）。
   *
   * 自动切换只在「新页面打开」或 page_open 成功（focusToken 递增）时做一次。
   * 之前是每收到一次状态推送就切，结果用户切到 Shell 之后，页面只要刷新/加载完
   * 推一次状态就被强行拽回「页面」Tab —— 看起来就是「切换 tab 被覆盖」。
   */
  const pageFocusRef = useRef<{ pages: Map<string, string | null>; tokens: Map<string, number> }>({
    pages: new Map(),
    tokens: new Map(),
  })
  const clearPreview = useSetAtom(clearActivePreviewAtom)

  // 切会话时主动拉一次：主进程只在页面变化时推送，不会替我们推新会话的状态。
  // 少了这一步，从「有页面的会话」切到「也有页面的会话」会看不到后者。
  useEffect(() => {
    const api = window.nioma?.page
    if (!api || typeof api.state !== 'function' || !sessionId) return
    let cancelled = false
    void api
      .state(sessionId)
      .then((next) => {
        if (cancelled || !next) return
        setPageState(next)
        // 只是切会话回来，不是新 page_open：记录基线，不触发自动展开。
        pageFocusRef.current.pages.set(next.sessionId, next.open ? next.activePageId : null)
        pageFocusRef.current.tokens.set(next.sessionId, next.open ? (next.focusToken ?? 0) : 0)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [sessionId, setPageState])

  // 主进程推送页面状态；同时把「打开即切过去」做掉 —— 用户不该自己去找标签。
  useEffect(() => {
    const subscribe = window.nioma?.page?.onState
    if (typeof subscribe !== 'function') return
    const unsubscribe = subscribe((next) => {
      setPageState(next)
      const tracker = pageFocusRef.current
      const previousPageId = tracker.pages.get(next.sessionId) ?? null
      const previousToken = tracker.tokens.get(next.sessionId) ?? 0
      const decision = resolvePagePanelFocus({
        next,
        activeSessionId: sessionId,
        previousPageId,
        previousToken,
      })
      tracker.pages.set(next.sessionId, decision.pageId)
      tracker.tokens.set(next.sessionId, decision.token)
      if (decision.focus) {
        // 预览标签会占满正文，不先清掉的话即使切到「页面」也看不到内置浏览器。
        clearPreview()
        setCollapsed(false)
        setTab('page')
      }
    })
    return unsubscribe
  }, [sessionId, setPageState, clearPreview, setCollapsed, setTab])

  // Opening a referenced file from the composer must be visible: unfold the
  // panel and land on the files tab before FilesTab consumes the request.
  useEffect(() => {
    if (!reveal) return
    setCollapsed(false)
    setTab('files')
  }, [reveal, setCollapsed, setTab])

  // 顶栏整行横向滚动（固定 Tab 与预览标签一起滚）：鼠标滚轮竖着滚时转成横向，
  // 触控板横滑保持原生行为。
  const tabStripRef = useRef<HTMLDivElement | null>(null)
  // 状态栏、快捷键和页面自动切换也要把当前标签滚进视野。
  useEffect(() => {
    const strip = tabStripRef.current
    const selected = strip?.querySelector<HTMLElement>('.side-tab[aria-selected="true"]')
    if (strip && selected) centerTabInStrip(strip, selected)
  }, [activeTab, activePreview, collapsed, mode])

  useEffect(() => {
    const strip = tabStripRef.current
    if (!strip) return
    const onWheel = (event: WheelEvent): void => {
      if (event.shiftKey) return
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      if (delta === 0) return
      if (strip.scrollWidth <= strip.clientWidth) return
      // React 的 onWheel 是 passive 的，这里用原生监听才能阻止页面跟着滚。
      event.preventDefault()
      strip.scrollLeft += delta
    }
    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => strip.removeEventListener('wheel', onWheel)
  }, [collapsed])

  // 项目或会话被删除后，它那些标签不会再有作用域显示出来，随列表清理掉。
  const projects = useAtomValue(projectsAtom)
  const activeProject = projects.find((item) => item.id === projectId) ?? null
  useEffect(() => {
    const projectIds = new Set(projects.map((item) => item.id))
    const sessionIds = new Set(sessions.map((item) => item.id))
    prunePreviews((entry) => {
      if (entry.kind === 'project') return projectIds.has(entry.projectId ?? '')
      return sessionIds.has(entry.sessionId ?? '')
    })
  }, [projects, sessions, prunePreviews])

  // 切换项目/会话：先把离开时的激活标签记到旧作用域，再恢复新作用域上次看的那一个。
  const contextKey = previewContextKey(scope)
  const previousContext = useRef(contextKey)
  const activeNow = useRef<string | null>(activePreviewId)
  activeNow.current = activePreviewId

  useEffect(() => {
    if (previousContext.current === contextKey) return
    const leaving = previousContext.current
    const leavingActive = activeNow.current
    previousContext.current = contextKey

    setActiveByContext((map) => {
      if ((map.get(leaving) ?? null) === leavingActive) return map
      const next = new Map(map)
      next.set(leaving, leavingActive)
      return next
    })

    const remembered = activeByContext.get(contextKey) ?? null
    setActive(remembered && visibleTabs.some((entry) => entry.id === remembered) ? remembered : null)
  }, [contextKey, visibleTabs, activeByContext, setActiveByContext, setActive])

  if (collapsed) {
    return (
      <aside className="file-panel side-panel collapsed" aria-label="侧栏已收起">
        <button
          type="button"
          className="side-expand"
          aria-label="展开侧栏"
          title="展开侧栏（文件 / 改动 / Git / 记忆 / 待办）"
          onClick={() => setCollapsed(false)}
        >
          ‹
        </button>
      </aside>
    )
  }

  return (
    <aside className="file-panel side-panel">
      {!compact && <ResizeHandle
        edge="left"
        width={width}
        min={MIN_SIDE_PANEL_WIDTH}
        max={MAX_SIDE_PANEL_WIDTH}
        defaultWidth={DEFAULT_SIDE_PANEL_WIDTH}
        label="调整侧栏宽度"
        clamp={(next) => clampSidePanelWidth(next, window.innerWidth - sidebarWidth)}
        onChange={setWidth}
      />}
      <header className="side-panel-header">
        {/* 整行一起横向滚：固定 Tab 与预览标签共用同一个滚动容器，
            窄宽度或标签多时整行可以滚过去，而不是只剩一小条能滚。 */}
        <div className="side-tabbar" ref={tabStripRef}>
          <div className="side-tabs" role="tablist" aria-label="侧栏面板">
            {tabs.map((entry) => (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={!activePreview && activeTab === entry.id}
                className={`side-tab${!activePreview && activeTab === entry.id ? ' active' : ''}`}
                onClick={(event) => {
                  setTab(entry.id)
                  // 切回固定 Tab 时正文让给目录/改动/记忆/待办，预览标签仍留在顶栏。
                  clearActivePreview()
                  // 点击就把它滚到标签条中间：窄面板或标签很多时，
                  // 只「滚进视野」会贴在边缘，看不出当前在整条里的位置。
                  centerTabInStrip(tabStripRef.current, event.currentTarget)
                }}
              >
                {entry.label}
              </button>
            ))}
          </div>
          {visibleTabs.length > 0 ? (
            <div className="side-preview-strip" role="tablist" aria-label="文件预览">
              <PreviewTabStrip
                tabs={visibleTabs}
                activeId={activePreview?.id ?? null}
                onActivate={activatePreview}
                onClose={closePreview}
                stripRef={tabStripRef}
              />
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="side-collapse"
          aria-label="收起侧栏"
          title="收起侧栏"
          onClick={() => setCollapsed(true)}
        >
          ›
        </button>
      </header>

      <div className="side-panel-body" role="tabpanel">
        {activePreview ? (
          <PreviewPane
            key={activePreview.id}
            tab={activePreview}
            onClose={() => closePreview(activePreview.id)}
          />
        ) : null}

        {/* 文件 Tab 常驻挂载：预览占据正文时不丢目录展开状态，也让附件/目录的
            刷新订阅继续生效，从而能收掉被删除或被撤销的预览标签。 */}
        <div
          className="side-pane files-pane"
          hidden={activePreview !== null || activeTab !== 'files'}
        >
          <div className="side-files">
            {mode === 'agent' && !projectFree ? (
              <>
                <FilesSourceSwitch value={filesSourceView} onChange={setFilesSourceView} />
                {/* 两个 section 都保持常驻挂载：切走再切回来不丢目录展开/附件加载状态。 */}
                <div className="side-file-slot" hidden={filesSourceView !== 'project'}>
                  <FilesTab />
                </div>
                <div className="side-file-slot" hidden={filesSourceView !== 'conversation'}>
                  <ConversationFiles />
                </div>
              </>
            ) : (
              <ConversationFiles />
            )}
          </div>
        </div>

        {!activePreview && activeTab === 'changes' ? (
          <div className="side-pane">
            <ChangesTab />
          </div>
        ) : null}
        {!activePreview && activeTab === 'git' ? (
          <div className="side-pane">
            <GitTab />
          </div>
        ) : null}
        {!activePreview && activeTab === 'memory' ? (
          <div className="side-pane">
            <MemoryTab
              key={JSON.stringify([sessionId, projectFree ? null : projectId])}
              sessionId={sessionId}
              projectId={projectFree ? null : projectId}
            />
          </div>
        ) : null}
        {!activePreview && activeTab === 'todos' ? (
          <div className="side-pane">
            <TodoTab />
          </div>
        ) : null}
        {!activePreview && activeTab === 'skills' ? (
          <div className="side-pane">
            {activeProject ? (
              <ProjectSkills project={activeProject} />
            ) : (
              <p className="muted skills-empty">未选择项目</p>
            )}
          </div>
        ) : null}
        {!activePreview && activeTab === 'shell' ? (
          <div className="side-pane">
            <ShellPanel />
          </div>
        ) : null}
        {!activePreview && activeTab === 'execution' ? (
          <div className="side-pane">
            <ExecutionDetailsPanel />
          </div>
        ) : null}
        {/* 只在激活时挂载：原生视图不认 CSS，切走必须卸载才能隐藏。 */}
        {!activePreview && activeTab === 'page' ? (
          <div className="side-pane">
            <PagePanel />
          </div>
        ) : null}
      </div>
    </aside>
  )
}
