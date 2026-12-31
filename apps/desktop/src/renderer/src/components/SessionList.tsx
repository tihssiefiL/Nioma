import { useEffect, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai'
import { collectChildSessionIds, sessionScopeOf, type SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, addProjectAtom, projectsAtom } from '../atoms/project-atoms'
import { analysisStartOpenAtom } from '../atoms/app-view-atoms'
import { evictSessionChat } from '../atoms/chat-atoms'
import { dropComposerDraftAtom, draftsAtom } from '../atoms/ui-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  expandedSessionParentsAtom,
  modeAtom,
  sessionHintAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
import { newDraftKey } from '../lib/composer-drafts'
import { scopeOfTab } from '../lib/session-tab'
import { formatRelativeTime } from '../lib/relative-time'
import {
  countChildrenByParent,
  groupSessions,
  parentsWithBusyChildren,
  sessionInScope,
  visibleSessionRows,
} from '../lib/session-order'
import { resolveRestoredSession } from '../lib/startup-restore'
import { selectionMemoryAtom } from '../atoms/selection-atoms'
import { SESSION_STATUS_LABELS } from '../lib/session-status'
import { sessionIndicatorAtom, sessionStatusStyleAtom } from '../atoms/session-status-atoms'
import { Tooltip, Menu, confirm, notify } from '../ui'
import {
  ActionMenuIcon, ArchiveIcon,
  BranchIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChildSessionIcon,
  ExpertsIcon,
  PencilIcon,
  StarIcon,
  TrashIcon,
  UnarchiveIcon,
} from '../ui/icons'
import { AnalysisStartModal } from './AnalysisStartModal'
import { RenameDialog } from './RenameDialog'
import { ArchiveNotice, type ArchiveNoticeData } from './ArchiveNotice'
import { useDismissLayer } from '../ui/hooks'

/** 超过该行数启用行级虚拟化（小列表保持原有完整 DOM 与交互）。 */
export const VIRTUAL_SESSION_THRESHOLD = 150
/** 虚拟行的统一高度（px）：与 `.project-item` 两行布局匹配。 */
export const SESSION_ROW_HEIGHT = 46

/** 单个分析会话的任务进度与最新时间；由 SessionList 顶层统一拉取。 */
interface AnalysisSessionMeta {
  /** running/verifying/queued 的任务数；0 表示当前没有在推进的任务。 */
  running: number
  /** 已到 succeeded 终态的任务数，用作侧栏完成度展示。 */
  succeeded: number
  total: number
  updatedAt: number
}

function analysisTaskCounts(tasks: Array<{ status: string }>): Omit<AnalysisSessionMeta, 'updatedAt'> {
  return {
    running: tasks.filter(
      (task) =>
        task.status === 'running' || task.status === 'verifying' || task.status === 'queued',
    ).length,
    succeeded: tasks.filter((task) => task.status === 'succeeded').length,
    total: tasks.length,
  }
}

/**
 * 拉取并订阅一批分析会话的状态。
 *
 * 会话列表只需要两个数（进行中/总数、最新时间），不值得每个行挂一个 IPC 订阅；
 * 这里一次拉全部 analysis 会话，阶段推送来了只重拉变化的那一个。
 */
function useAnalysisMeta(
  sessions: SessionInfo[],
): Map<string, AnalysisSessionMeta> {
  const [meta, setMeta] = useState<Map<string, AnalysisSessionMeta>>(new Map())
  const analysisIds = sessions
    .filter((item) => item.flow === 'analysis')
    .map((item) => item.id)
    .join(',')

  useEffect(() => {
    let cancelled = false
    const ids = analysisIds.split(',').filter(Boolean)
    const patch = (id: string, next: AnalysisSessionMeta): void => {
      if (cancelled) return
      setMeta((current) => {
        const merged = new Map(current)
        merged.set(id, next)
        return merged
      })
    }
    for (const id of ids) {
      void window.nioma.analysis
        .state(id)
        .then((state) => {
          const tasks = state.plan?.plan.tasks ?? []
          patch(id, { ...analysisTaskCounts(tasks), updatedAt: state.updatedAt })
        })
        .catch(() => undefined)
    }
    const unsubscribe = window.nioma.analysis.onChanged((push) => {
      if (!ids.includes(push.sessionId)) return
      void window.nioma.analysis
        .state(push.sessionId)
        .then((state) => {
          const tasks = state.plan?.plan.tasks ?? []
          patch(push.sessionId, { ...analysisTaskCounts(tasks), updatedAt: state.updatedAt })
        })
        .catch(() => undefined)
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
    // ids 由 analysisIds 派生，字符串化后作为依赖即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analysisIds])

  return meta
}

export function SessionList(): React.JSX.Element {
  const [sessions, setSessions] = useAtom(sessionsAtom)
  const analysisMeta = useAnalysisMeta(sessions)
  const activeId = useAtomValue(activeSessionIdAtom)
  const setActiveId = useSetAtom(activeSessionIdAtom)
  const selectionMemory = useAtomValue(selectionMemoryAtom)
  const mode = useAtomValue(modeAtom)
  const setMode = useSetAtom(modeAtom)
  const hint = useAtomValue(sessionHintAtom)
  const createSession = useSetAtom(createSessionAtom)
  const addProject = useSetAtom(addProjectAtom)
  const dropComposerDraft = useSetAtom(dropComposerDraftAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const activeProject = projects.find((item) => item.id === activeProjectId) ?? null
  /** 是否在“归档视图”：归档列表铺满整个会话区，带返回入口。 */
  const [archiveView, setArchiveView] = useState(false)
  /** 侧栏会话滚动容器状态（虚拟化窗口计算用）。 */
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const [listScroll, setListScroll] = useState({ top: 0, height: 0 })
  const [analysisOpen, setAnalysisOpen] = useAtom(analysisStartOpenAtom)
  /**
   * 刚刚发生的归档操作，在列表顶部留一条说明。
   *
   * 归档会把行从最近组挪进归档组、并收起它的子会话，行会“消失”一下；不告知去向
   * 的话，用户很容易以为会话被删了。带撤销把这一步变成可逆的顺手操作。
   *
   * `at` 只用于 `key`：重复归档时让元素重挂一次，入场动画与倒计时从头开始。
   */
  const [archiveNotice, setArchiveNotice] = useState<ArchiveNoticeData | null>(null)
  /** 正在改名的会话；null 表示对话框关着。 */
  const [renaming, setRenaming] = useState<SessionInfo | null>(null)
  // 子会话默认收起，这里记的是用户主动展开过的父会话（持久化到 localStorage）。
  const [expandedParents, setExpandedParents] = useAtom(expandedSessionParentsAtom)
  const expandedParentSet = new Set(expandedParents)
  // 启动时如果「新对话」里还留有没发出去的草稿，就停在这个空状态：那份输入
  // 必须出现在用户能看见的输入框里，而不是被自动选中的最新会话盖住。
  // 按当前标签的空白草稿桶（通用 / 项目）各算一次。
  const store = useStore()
  const [startup] = useState(() => {
    const tab = store.get(modeAtom)
    const projectId = store.get(activeProjectIdAtom)
    return {
      tab,
      hasDraft: Boolean(store.get(draftsAtom)[newDraftKey(scopeOfTab(tab), projectId)]),
    }
  })
  const startupNewDraft = startup.hasDraft
  // 一旦有会话被选中（用户点的、或刚创建的），这次启动的意图就结束了：
  // 之后删会话仍回到常规的「选中最新一个」行为。
  const [startupDraftDone, setStartupDraftDone] = useState(false)
  useEffect(() => {
    if (activeId) setStartupDraftDone(true)
  }, [activeId])
  const indicators = useAtomValue(sessionIndicatorAtom)
  const statusStyle = useAtomValue(sessionStatusStyleAtom)
  // Relative stamps age while the app sits open; re-render once a minute.
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  // 列表按标签作用域过滤：Chat 标签列所有通用会话，Agent 标签只列当前项目会话。
  const { visible, recent, archived: archivedList } = groupSessions(
    sessions,
    { mode, projectId: activeProjectId },
    now,
  )

  // 侧栏滚动只更新窗口起止（rAF 节流），不触发整棵侧栏的重排。
  useEffect(() => {
    const element = listScrollRef.current
    if (!element) return
    let frame = 0
    const update = (): void => {
      if (frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        setListScroll((current) => {
          const next = { top: element.scrollTop, height: element.clientHeight }
          return current.top === next.top && current.height === next.height ? current : next
        })
      })
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(update)
      observer.observe(element)
    }
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      element.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [archiveView, visible.length, recent.length, archivedList.length])


  async function refresh(): Promise<void> {
    try {
      const list = await window.nioma.session.list()
      setSessions(list)
      setActiveId((current) => current ?? (startupNewDraft ? null : (list[0]?.id ?? null)))
    } catch {
      setSessions([])
    }
  }

  useEffect(() => {
    void refresh()
    // Titles auto-update after the first turn; keep the list in sync.
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished' || event.type === 'run.started') void refresh()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The active session must always belong to the current mode + project
  // scope, so switching projects re-selects that project's newest session.
  useEffect(() => {
    if (activeId && visible.some((session) => session.id === activeId)) return
    // 启动草稿待发：保持空的新对话，不自动选会话（用户自己点会话时 activeId 已非空）。
    if (!activeId && startupNewDraft && !startupDraftDone && mode === startup.tab) return
    // 启动时优先恢复上次看的会话；记忆失效（会话被删/不属当前作用域）时
    // 回落到最新一条，与之前的行为一致。
    const project = activeProjectId
      ? (projects.find((item) => item.id === activeProjectId) ?? undefined)
      : undefined
    const restored = resolveRestoredSession({
      selection: selectionMemory,
      sessions: visible,
      scope: { mode, projectId: activeProjectId },
      // `lastSessionId` 只在有项目时存在，它记的是该项目最后一次新建的会话。
      lastSessionId: mode === 'agent' ? project?.lastSessionId : undefined,
    })
    setActiveId(restored ?? visible[0]?.id ?? null)
    // `projects` 只用于 lastSessionId 兜底：项目列表比会话列表晚到时也需要再算一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, activeProjectId, sessions, projects, selectionMemory])

  async function create(): Promise<void> {
    // 顶部「＋ 新对话」、菜单与 ⌘N 共用一个创建动作：Chat 下建通用助手，
    // Agent 下建当前选中项目的会话；无有效项目时只给提示，不静默选首个项目。
    await createSession()
  }

  // 归档列表现在是一个独立视图（铺满会话区），不再在最近列表尾巴上展开——
  // 那样一展开就得往下翻很久。这效果只负责“当前会话换了”时切到正确的视图：
  // 打开一条归档会话就切进去，否则高亮的那一行在最近列表里根本不存在；
  // 反之，归档当前会话本身不会把用户从最近列表拽走（activeId 没变）。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    setArchiveView(activeId !== null && archivedList.some((item) => item.id === activeId))
  }, [activeId, mode, activeProjectId])

  // 切项目 / 切模式后提示里的「下方『归档』」不再成立，直接收回。
  // （自己退场由 ArchiveNotice 负责，它手里有准确的剩余时长。）
  useEffect(() => {
    setArchiveNotice(null)
  }, [mode, activeProjectId])

  // 子会话默认收起，但正在看的父会话名下有一个在跑的子会话时（`#专家` 咨询、
  // 需求分析派发、Agent 自己 delegate），这一层必须展开：否则父会话那边还没
  // 起跑、子会话被藏在箭头后面，屏幕上看起来像什么都没发生。
  useEffect(() => {
    if (!activeId) return
    const busy = parentsWithBusyChildren(recent, (sessionId) => {
      const status = indicators.get(sessionId)
      return status === 'running' || status === 'blocked'
    })
    if (!busy.has(activeId)) return
    setExpandedParents((current) =>
      current.includes(activeId) ? current : [...current, activeId],
    )
  }, [activeId, recent, indicators, setExpandedParents])

  // 归档视图可以用 Esc 返回。走共用的层级栈：弹窗 / 菜单开着时它们在上面，
  // Esc 先关它们；只有在归档视图本身是最上层时才会退回去。
  useDismissLayer(archiveView, () => setArchiveView(false))

  // 主进程（桌面其它窗口或已配对手机）改动会话：改名 / 星标 / 归档直接替掉那一行
  // （updatedAt 未变，顺序不动）；移除则抹掉行与会话缓存，与桌面自己删除时同一套清理。
  useEffect(() => {
    const offUpdated = window.nioma.session.onUpdated((updated) => {
      setSessions((list) => list.map((item) => (item.id === updated.id ? updated : item)))
    })
    const offRemoved = window.nioma.session.onRemoved(({ removed }) => {
      if (removed.length === 0) return
      const gone = new Set(removed)
      setSessions((list) => list.filter((item) => !gone.has(item.id)))
      for (const id of removed) {
        evictSessionChat(id)
        dropComposerDraft(id)
      }
    })
    return () => {
      offUpdated()
      offRemoved()
    }
  }, [setSessions, dropComposerDraft])

  /** 归档 / 取消归档：可逆、无二次确认，只把行在列表与归档组之间搬家。 */
  async function toggleArchive(
    session: Pick<SessionInfo, 'id' | 'title'>,
    archived: boolean,
  ): Promise<void> {
    try {
      await window.nioma.session.setArchived(session.id, archived)
      const list = await window.nioma.session.list()
      setSessions(list)
      // 归档和取消归档都收起这个父会话的子会话：子会话会跟着父会话换组（归档时进
      // 归档组、取消时回最近组），展开状态一路带着走，列表就被拽成一长串，
      // “收起来 / 放回来”这个动作本身也就看不出来了。
      setExpandedParents((current) => current.filter((id) => id !== session.id))
      setArchiveNotice({ id: session.id, title: session.title, archived, at: Date.now() })
    } catch (cause) {
      console.error(cause)
    }
  }

  /** 提示里的「撤销」：把刚归档的会话放回最近列表。 */
  async function undoArchive(target: ArchiveNoticeData): Promise<void> {
    await toggleArchive({ id: target.id, title: target.title }, false)
  }

  /**
   * 星标 / 取消星标：纯标记。先改本地再交给主进程，失败时拉回磁盘真相。
   * 顺序、归档、`updatedAt` 都不受影响——想置顶就拖动。
   */
  async function toggleStar(session: SessionInfo): Promise<void> {
    const next = session.starred !== true
    setSessions((list) =>
      list.map((item) => (item.id === session.id ? { ...item, starred: next } : item)),
    )
    try {
      const updated = await window.nioma.session.setStarred(session.id, next)
      setSessions((list) => list.map((item) => (item.id === updated.id ? updated : item)))
    } catch (cause) {
      notify.error({
        title: next ? '星标没有保存' : '取消星标没有保存',
        description: cause instanceof Error ? cause.message : undefined,
      })
      setSessions(await window.nioma.session.list())
    }
  }

  async function remove(id: string): Promise<void> {
    const target = sessions.find((session) => session.id === id)
    const title = target?.title ?? '该会话'
    // 级联范围与主进程同一套判定（`collectChildSessionIds`）：弹窗说的数量必须
    // 就是实际会删掉的数量。
    const children = collectChildSessionIds(sessions, id)
    // 通用会话的产物目录（workspaces/general/<id>/）只属于它自己，删除时会一并清理；
    // 用户授权过的目录永远不会被删除。
    const removedSessions = sessions.filter(
      (session) => session.id === id || children.includes(session.id),
    )
    const hasGeneralArtifacts = removedSessions.some(
      (session) => sessionScopeOf(session) === 'general',
    )
    const artifactNote = hasGeneralArtifacts
      ? ' 通用会话自己的产物目录（报告等，workspaces/general/<id>/）会一并清理；不会动你授权过的任何目录。'
      : ''
    const ok = await confirm({
      title: children.length > 0 ? `移除会话和它的 ${children.length} 个子会话？` : '移除会话？',
      content:
        children.length > 0
          ? `「${title}」会从会话列表移除，它名下的 ${children.length} 个子会话（专家评估与任务执行记录）也一并移除；子会话不能单独留下，它们脱离了主会话就只是看不出归属的孤儿行。对话记录文件仍保留在磁盘上，附件和已经改过的项目文件不会被删除，也不会被撤销。${artifactNote}`
          : `「${title}」会从会话列表移除；对话记录文件仍保留在磁盘上，附件也不会被删除。${artifactNote}`,
      okText: children.length > 0 ? `移除 ${children.length + 1} 个会话` : '移除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      const { removed } = await window.nioma.session.remove(id)
      // Drop the cached per-session chat state too — those ids are gone for good,
      // and a stale cache would resurrect ghost messages if one ever returns.
      for (const removedId of removed) {
        evictSessionChat(removedId)
        // Same for the composer draft: a removed conversation must not restore
        // its half-written prompt on the next launch.
        dropComposerDraft(removedId)
      }
      const list = await window.nioma.session.list()
      setSessions(list)
      // 主会话被删时，当前打开的可能正是它的某个子会话：一并挑下一条会话。
      if (activeId && removed.includes(activeId)) {
        const next = list.filter((session) =>
          sessionInScope(session, { mode, projectId: activeProjectId }),
        )[0]
        setActiveId(next?.id ?? null)
      }
    } catch (cause) {
      // 主进程会拒绝正在运行/还在生成计划的级联删除，理由要说给用户看见，
      // 否则点了「移除」什么都不发生。
      notify.error({
        title: '会话没有移除',
        description: cause instanceof Error ? cause.message : undefined,
      })
    }
  }

  /** 行外层类名：选中、需要处理的状态着色；拖动排序不改这套视觉。 */
  function rowClassName(session: SessionInfo): string {
    const status = indicators.get(session.id)
    const classes = ['project-item']
    if (session.id === activeId) classes.push('active')
    // 子会话缩进挂在主会话下面：它不是并列的一条对话，而是主会话派生出来的。
    if (session.origin === 'child') classes.push('is-child')
    // A blocked row is the one that needs the user, so it also gets a tint;
    // the accent carries meaning beyond colour alone there.
    if (status === 'blocked' && statusStyle !== 'off') classes.push('needs-attention')
    return classes.join(' ')
  }

  /** 父会话 → 子会话数量（只在同一组内统计，跨组不嵌套）。 */
  const childCounts = countChildrenByParent(archiveView ? archivedList : recent)

  function toggleChildren(parentId: string): void {
    setExpandedParents((current) =>
      current.includes(parentId)
        ? current.filter((id) => id !== parentId)
        : [...current, parentId],
    )
  }

  function visibleRows(list: SessionInfo[]): SessionInfo[] {
    return visibleSessionRows(list, expandedParentSet, activeId)
  }

  /** 一行里除 `<li>` 外的内容。
   *
   * `inArchive` 由外层列表传入，而不是再按自己的标记算一遍：子会话没有明确标记
   * 时会跟着父会话进归档组，这时行内按钮必须与它所在的组一致，否则会显示成
   * 「归档」（实际已经在归档组里）。 */
  function renderRowContent(session: SessionInfo, inArchive: boolean): React.JSX.Element {
    const status = indicators.get(session.id)
    const archived = inArchive
    const isStarred = session.starred === true
    // 来源会话可能已被移除（只删索引），那就只剩标题后缀这一条线索。
    const parent = session.parentSessionId
      ? sessions.find((item) => item.id === session.parentSessionId)
      : undefined
    const isChild = session.origin === 'child'
    // Two ways to say the same thing: a left accent bar (no horizontal room),
    // or a trailing tag (readable without relying on colour). 'off' keeps the
    // row exactly as it was — relative time only.
    const showBar = statusStyle === 'bar' && status !== undefined
    const showTag = statusStyle === 'tag' && status !== undefined
    const childCount = childCounts.get(session.id) ?? 0
    const collapsed = !expandedParentSet.has(session.id)

    return (
      <>
        {showBar ? <span className={`session-accent is-${status}`} aria-hidden="true" /> : null}
        {childCount > 0 ? (
          <Tooltip label={collapsed ? `展开 ${childCount} 个子会话` : `收起 ${childCount} 个子会话`}>
            <button
              type="button"
              className="session-caret"
              aria-expanded={!collapsed}
              aria-label={
                collapsed
                  ? `展开子会话：${session.title}（${childCount} 个）`
                  : `收起子会话：${session.title}（${childCount} 个）`
              }
              onClick={() => toggleChildren(session.id)}
            >
              {collapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
            </button>
          </Tooltip>
        ) : null}
        {parent ? (
          <Tooltip
            label={
              isChild
                ? `子会话 · 来源「${parent.title}」`
                : `分叉自「${parent.title}」· 点击回到来源会话`
            }
          >
            <button
              type="button"
              className="session-fork"
              aria-label={
                isChild
                  ? `子会话，来源「${parent.title}」，回到主会话`
                  : `分叉自「${parent.title}」，回到来源会话`
              }
              onClick={() => setActiveId(parent.id)}
            >
              {isChild ? <ChildSessionIcon /> : <BranchIcon />}
            </button>
          </Tooltip>
        ) : null}
        <button
          type="button"
          className="project-name session-name"
          onClick={() => setActiveId(session.id)}
          title={status ? `${session.title} · ${SESSION_STATUS_LABELS[status]}` : session.title}
        >
          <span className="session-head">
            <span className="session-title">{session.title}</span>
            {session.workerTaskId ? (
              <span
                className="worker-session-tag"
                title={`由外部控制端「${session.workerLabel || '外部'}」通过 MCP 下发，记录在「设置 → 外部接管」`}
              >
                {session.workerLabel || '外部'}
              </span>
            ) : null}
            {collapsed && childCount > 0 ? (
              // 收起时把数量摆在这里：子会话被藏起来了，得让用户知道它们存在。
              <span className="session-child-count" title={`${childCount} 个子会话已收起`}>
                {childCount}
              </span>
            ) : null}
            {(() => {
              const meta = session.flow === 'analysis' ? analysisMeta.get(session.id) : undefined
              if (!meta || meta.total === 0) return null
              // 语义是完成度：成功数/总数。进行中时优先报进行中，别让全绿计划
              // 显示成 0/9 被误读成「9 项全没做」。
              const label =
                meta.running > 0 ? `${meta.running} 项进行中` : `${meta.succeeded}/${meta.total}`
              return (
                <span
                  className="session-child-count analysis-progress-badge"
                  title={
                    meta.running > 0
                      ? `需求分析：${meta.running} 项任务进行中（共 ${meta.total} 项）`
                      : `需求分析：${meta.succeeded}/${meta.total} 项任务已完成`
                  }
                >
                  {label}
                </span>
              )
            })()}
            {showTag ? (
              <span className={`session-tag is-${status}`}>{SESSION_STATUS_LABELS[status]}</span>
            ) : null}
          </span>
          {/* 星标画在第二行：它不占标题宽度，也不需要一直显示在行尾。 */}
          <span className="session-time">
            {isStarred ? <StarIcon filled className="session-star-mark" /> : null}
            {formatRelativeTime(
              session.flow === 'analysis' ? (analysisMeta.get(session.id)?.updatedAt ?? session.updatedAt) : session.updatedAt,
              now,
            )}
          </span>
        </button>
        <Menu
          label={`会话更多操作：${session.title}`}
          openOnHover
          side="right"
          triggerClassName="row-more"
          triggerContent={<ActionMenuIcon />}
          items={[
            {
              id: 'star', label: isStarred ? '取消星标' : '星标会话',
              icon: <StarIcon filled={isStarred} />, onSelect: () => void toggleStar(session),
            },
            { id: 'rename', label: '重命名', icon: <PencilIcon />, onSelect: () => setRenaming(session) },
            {
              id: 'archive', label: archived ? '取消归档' : '归档',
              icon: archived ? <UnarchiveIcon /> : <ArchiveIcon />,
              onSelect: () => void toggleArchive(session, !archived),
            },
            {
              id: 'remove', label: '移除会话', icon: <TrashIcon />, danger: true,
              onSelect: () => void remove(session.id),
            },
          ]}
        />
      </>
    )
  }

  /** 一组会话行（调用方已决定它属于哪段）：子会话折叠与行视觉一致。 */
  function renderList(list: SessionInfo[], inArchive: boolean): React.JSX.Element {
    const rows = visibleRows(list)
    const virtual = rows.length > VIRTUAL_SESSION_THRESHOLD
    const viewportHeight = listScroll.height || 640
    const scrollTop = Math.max(0, listScroll.top - (mode === 'agent' ? 24 : 0))
    const windowStart = virtual
      ? Math.max(0, Math.floor(scrollTop / SESSION_ROW_HEIGHT) - 8)
      : 0
    const windowEnd = virtual
      ? Math.min(rows.length, Math.ceil((scrollTop + viewportHeight) / SESSION_ROW_HEIGHT) + 8)
      : rows.length
    // 组内连接：子会话行紧跟父行（nestChildren 保证顺序）。只给同一组里的
    // 子会话画树线，孤立子项（父行不在本段）不跨组连线。
    const connectedChildIds = new Set<string>()
    const lastChildIds = new Set<string>()
    const groupLastIds = new Set<string>()
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (!row || row.origin === 'child' || (childCounts.get(row.id) ?? 0) === 0) continue
      const children: SessionInfo[] = []
      for (let next = index + 1; next < rows.length; next += 1) {
        const candidate = rows[next]
        if (candidate?.origin === 'child' && candidate.parentSessionId === row.id) {
          children.push(candidate)
        } else {
          break
        }
      }
      const last = children.at(-1)
      if (!last) {
        // 折叠（或子会话不在此段）：主行自己就是组尾，分割线在主行下方。
        groupLastIds.add(row.id)
        continue
      }
      for (const child of children) connectedChildIds.add(child.id)
      lastChildIds.add(last.id)
      groupLastIds.add(last.id)
    }

    const renderedRows = virtual ? rows.slice(windowStart, windowEnd) : rows
    return (
      <ul
        className="project-list"
        style={
          virtual
            ? { position: 'relative', height: rows.length * SESSION_ROW_HEIGHT, overflow: 'visible' }
            : undefined
        }
      >
        {renderedRows.map((session, offset) => {
          const index = virtual ? windowStart + offset : offset
          const classes = [rowClassName(session)]
          if (connectedChildIds.has(session.id)) classes.push('tree-child')
          if (lastChildIds.has(session.id)) classes.push('is-last-child')
          if (groupLastIds.has(session.id)) classes.push('group-last')
          return (
            <li
              key={session.id}
              className={classes.join(' ')}
              style={
                virtual
                  ? {
                      position: 'absolute',
                      top: index * SESSION_ROW_HEIGHT,
                      left: 0,
                      right: 0,
                      height: SESSION_ROW_HEIGHT - 2,
                    }
                  : undefined
              }
            >
              {renderRowContent(session, inArchive)}
              {/* 有子会话的组只画一条更清楚的底部分割线。 */}
              {groupLastIds.has(session.id) ? (
                <span className="session-group-divider" aria-hidden="true" />
              ) : null}
            </li>
          )
        })}
      </ul>
    )
  }

  const emptyText =
    mode === 'chat'
      ? '还没有会话。点右上角 + 新建通用对话，无需导入项目。'
      : projects.length === 0
        ? '还没有项目。导入一个本地项目开始，或者切到 Chat 直接提问。'
        : '这个项目还没有会话。点右上角 + 新建项目会话。'

  return (
    <section className="projects">
      <header className="projects-header">
        <span>{mode === 'agent' ? '项目会话' : '通用会话'}</span>
        <div className="projects-header-actions">
          {mode === 'agent' && projects.length > 0 ? (
            <Tooltip label="需求分析：多位专家评估后汇总成实施计划">
              <button
                type="button"
                className="ghost analysis-entry"
                onClick={() => setAnalysisOpen(true)}
                aria-label="新建需求分析"
                title="新建需求分析"
              >
                <ExpertsIcon />
                <span>需求分析</span>
              </button>
            </Tooltip>
          ) : null}
          <button
            type="button"
            className="ghost"
            onClick={() => void create()}
            title="新建对话 (⌘N)"
            aria-label="新建对话"
          >
            +
          </button>
        </div>
      </header>
      <AnalysisStartModal open={analysisOpen} onClose={() => setAnalysisOpen(false)} />
      <RenameDialog
        open={renaming !== null}
        title="重命名会话"
        description="只改显示名，不影响对话内容、顺序与归档。"
        label="会话名称"
        initialValue={renaming?.title ?? ''}
        onClose={() => setRenaming(null)}
        onRename={async (value) => {
          if (!renaming) return
          const updated = await window.nioma.session.rename(renaming.id, value)
          setSessions((list) => list.map((item) => (item.id === updated.id ? updated : item)))
        }}
      />

      <ArchiveNotice
        notice={archiveNotice}
        onDismiss={() => setArchiveNotice(null)}
        onUndo={(target) => void undoArchive(target)}
      />

      {hint ? <p className="muted projects-empty">{hint}</p> : null}

      {archiveView ? (
        <>
          {/* 归档视图：头部一行返回 + 计数，下面铺满整个会话区。 */}
          <div className="archive-view-head">
            <button
              type="button"
              className="ghost archive-view-back"
              title="返回最近列表 (Esc)"
              onClick={() => setArchiveView(false)}
            >
              ← 返回
            </button>
            <span className="muted archive-view-count">已归档对话 · {archivedList.length}</span>
          </div>
          <div className="session-groups" ref={listScrollRef}>
            {archivedList.length === 0 ? (
              <p className="muted projects-empty">暂无已归档对话。</p>
            ) : (
              renderList(archivedList, true)
            )}
          </div>
        </>
      ) : visible.length === 0 ? (
        <div className="projects-empty">
          <p className="muted">{emptyText}</p>
          {/* 空项目是发现功能的最好时机：直接给一个发起入口。 */}
          {mode === 'agent' && projects.length > 0 ? (
            <button type="button" className="link-button" onClick={() => setAnalysisOpen(true)}>
              或者，发起一次需求分析
            </button>
          ) : null}
          {mode === 'agent' && projects.length === 0 ? (
            <div className="empty-actions">
              <button type="button" className="link-button" onClick={() => void addProject()}>
                导入项目
              </button>
              <button type="button" className="link-button" onClick={() => setMode('chat')}>
                切到 Chat
              </button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="session-groups" ref={listScrollRef}>
          {recent.length === 0 ? (
            <p className="muted projects-empty">
              {archivedList.length > 0
                ? '最近列表是空的，旧对话收在下方「已归档对话」里。'
                : '还没有可以显示的会话。'}
            </p>
          ) : mode === 'agent' ? (
            <section className="session-scope-group" role="group" aria-label="项目会话">
              <div className="session-scope-title">
                {activeProject ? `项目 · ${activeProject.name}` : '项目会话'}
              </div>
              {renderList(recent, false)}
            </section>
          ) : (
            renderList(recent, false)
          )}
        </div>
      )}

      {/* 归档入口吸底：最近列表再长也不用往下翻去找它。有归档才显示。 */}
      {!archiveView && archivedList.length > 0 ? (
        <button type="button" className="archive-entry" onClick={() => setArchiveView(true)}>
          <ChevronRightIcon />
          <span>已归档对话 · {archivedList.length}</span>
        </button>
      ) : null}
    </section>
  )
}
