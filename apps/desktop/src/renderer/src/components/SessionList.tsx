import { useEffect, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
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
import { formatRelativeTime, isArchivedSession } from '../lib/relative-time'
import { countChildrenByParent, groupSessions, visibleSessionRows } from '../lib/session-order'
import { SESSION_STATUS_LABELS } from '../lib/session-status'
import { sessionIndicatorAtom, sessionStatusStyleAtom } from '../atoms/session-status-atoms'
import { Tooltip, confirm, notify } from '../ui'
import {
  ArchiveIcon,
  BranchIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChildSessionIcon,
  StarIcon,
  TrashIcon,
  UnarchiveIcon,
} from '../ui/icons'
import { AnalysisStartModal } from './AnalysisStartModal'

/** 单个分析会话的任务进度与最新时间；由 SessionList 顶层统一拉取。 */
interface AnalysisSessionMeta {
  running: number
  total: number
  updatedAt: number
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
          const running = tasks.filter(
            (task) =>
              task.status === 'running' || task.status === 'verifying' || task.status === 'queued',
          ).length
          patch(id, { running, total: tasks.length, updatedAt: state.updatedAt })
        })
        .catch(() => undefined)
    }
    const unsubscribe = window.nioma.analysis.onChanged((push) => {
      if (!ids.includes(push.sessionId)) return
      void window.nioma.analysis
        .state(push.sessionId)
        .then((state) => {
          const tasks = state.plan?.plan.tasks ?? []
          const running = tasks.filter(
            (task) =>
              task.status === 'running' || task.status === 'verifying' || task.status === 'queued',
          ).length
          patch(push.sessionId, { running, total: tasks.length, updatedAt: state.updatedAt })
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
  const mode = useAtomValue(modeAtom)
  const hint = useAtomValue(sessionHintAtom)
  const createSession = useSetAtom(createSessionAtom)
  const dropComposerDraft = useSetAtom(dropComposerDraftAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [analysisOpen, setAnalysisOpen] = useState(false)
  // 子会话默认收起，这里记的是用户主动展开过的父会话（持久化到 localStorage）。
  const [expandedParents, setExpandedParents] = useAtom(expandedSessionParentsAtom)
  const expandedParentSet = new Set(expandedParents)
  // 启动时如果「新对话」里还留有没发出去的草稿，就停在这个空状态：那份输入
  // 必须出现在用户能看见的输入框里，而不是被自动选中的最新会话盖住。只在挂载
  // 时算一次；之后用户点什么会话就听用户的。草稿在模块初始化时就由主进程的
  // bootstrap 水合好了，这里读到的是磁盘上的真实内容。
  const drafts = useAtomValue(draftsAtom)
  const [startupNewDraft, setStartupNewDraft] = useState(() =>
    Boolean(drafts[newDraftKey('agent')]),
  )
  // 一旦有会话被选中（用户点的、或刚创建的），这次启动的意图就结束了：
  // 之后删会话仍回到常规的「选中最新一个」行为。
  useEffect(() => {
    if (activeId) setStartupNewDraft(false)
  }, [activeId])
  const indicators = useAtomValue(sessionIndicatorAtom)
  const statusStyle = useAtomValue(sessionStatusStyleAtom)
  // Relative stamps age while the app sits open; re-render once a minute.
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  // Agent sessions live inside their project: switching the project switches
  // the list. Chat sessions never bind one. 顺序只有一种：最近活动在前
  // （见 lib/session-order），星标只是标记、不参与排序。
  const { visible, recent, archived: archivedList } = groupSessions(
    sessions,
    { mode, projectId: activeProjectId },
    now,
  )
  const activeIsArchived = activeId !== null && archivedList.some((item) => item.id === activeId)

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
    if (!activeId && startupNewDraft && mode === 'agent') return
    setActiveId(visible[0]?.id ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, activeProjectId, sessions])

  async function create(): Promise<void> {
    await createSession()
  }

  // 归档组默认折叠；当前会话一旦落进归档（手动归档、或打开了一个旧对话），
  // 就把它展开，否则高亮的那一行会藏在折起来的组里。
  useEffect(() => {
    if (activeIsArchived) setArchiveOpen(true)
  }, [activeIsArchived])

  /** 归档 / 取消归档：可逆、无二次确认，只把行在列表与归档组之间搬家。 */
  async function toggleArchive(session: SessionInfo, archived: boolean): Promise<void> {
    try {
      await window.nioma.session.setArchived(session.id, archived)
      const list = await window.nioma.session.list()
      setSessions(list)
      // 归档就是把行收起来，不是关掉对话：当前会话保持选中，归档组同时展开。
      if (archived) setArchiveOpen(true)
    } catch (cause) {
      console.error(cause)
    }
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
    const ok = await confirm({
      title: '移除会话？',
      content: `「${target?.title ?? '该会话'}」会从会话列表移除；对话记录文件仍保留在磁盘上，附件也不会被删除。`,
      okText: '移除',
      tone: 'danger',
    })
    if (!ok) return
    try {
      await window.nioma.session.remove(id)
      // Drop the cached per-session chat state too — the id is gone for good,
      // and a stale cache would resurrect ghost messages if it ever returns.
      evictSessionChat(id)
      // Same for the composer draft: a removed conversation must not restore
      // its half-written prompt on the next launch.
      dropComposerDraft(id)
      const list = await window.nioma.session.list()
      setSessions(list)
      if (activeId === id) {
        const next = list.filter(
          (session) =>
            session.mode === mode && (mode === 'chat' || session.projectId === activeProjectId),
        )[0]
        setActiveId(next?.id ?? null)
      }
    } catch (cause) {
      console.error(cause)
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
  const childCounts = countChildrenByParent([...recent, ...archivedList])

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

  /** 一行里除 `<li>` 外的内容。 */
  function renderRowContent(session: SessionInfo): React.JSX.Element {
    const status = indicators.get(session.id)
    const archived = isArchivedSession(session, now)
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
            {collapsed && childCount > 0 ? (
              // 收起时把数量摆在这里：子会话被藏起来了，得让用户知道它们存在。
              <span className="session-child-count" title={`${childCount} 个子会话已收起`}>
                {childCount}
              </span>
            ) : null}
            {(() => {
              const meta = session.flow === 'analysis' ? analysisMeta.get(session.id) : undefined
              if (!meta || meta.total === 0) return null
              return (
                <span
                  className="session-child-count analysis-progress-badge"
                  title={`需求分析：${meta.running} 项进行中 / 共 ${meta.total} 项任务`}
                >
                  {meta.running}/{meta.total}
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
        <Tooltip label={isStarred ? '取消星标 · 只是标记，不影响顺序' : '星标 · 只是标记，不影响顺序'}>
          <button
            type="button"
            className={`row-action session-star${isStarred ? ' is-starred' : ''}`}
            aria-label={isStarred ? `取消星标：${session.title}` : `星标会话：${session.title}`}
            aria-pressed={isStarred}
            onClick={() => void toggleStar(session)}
          >
            <StarIcon filled={isStarred} />
          </button>
        </Tooltip>
        <Tooltip label={archived ? '取消归档 · 放回最近列表' : '归档 · 收进下方归档组'}>
          <button
            type="button"
            className="row-action session-archive"
            aria-label={archived ? `取消归档：${session.title}` : `归档会话：${session.title}`}
            onClick={() => void toggleArchive(session, !archived)}
          >
            {archived ? <UnarchiveIcon /> : <ArchiveIcon />}
          </button>
        </Tooltip>
        <Tooltip label="移除 · 记录仍留在磁盘">
          <button
            type="button"
            className="row-action project-remove"
            aria-label={`移除会话：${session.title}`}
            onClick={() => void remove(session.id)}
          >
            <TrashIcon />
          </button>
        </Tooltip>
      </>
    )
  }

  const emptyText =
    mode === 'agent' && projects.length === 0
      ? '还没有项目：在上方「项目」区点 + 导入目录。'
      : mode === 'agent'
        ? '这个项目还没有会话。'
        : '还没有会话。'

  return (
    <section className="projects">
      <header className="projects-header">
        <span>{mode === 'agent' ? 'Agent 会话' : 'Chat 会话'}</span>
        <div className="projects-header-actions">
          {mode === 'agent' ? (
            <Tooltip label="需求分析：多位专家评估后汇总成实施计划">
              <button
                type="button"
                className="ghost"
                onClick={() => setAnalysisOpen(true)}
                aria-label="新建需求分析"
                title="新建需求分析"
              >
                <ChildSessionIcon />
              </button>
            </Tooltip>
          ) : null}
          <button type="button" className="ghost" onClick={() => void create()} title="新建会话 (⌘N)">
            +
          </button>
        </div>
      </header>
      <AnalysisStartModal open={analysisOpen} onClose={() => setAnalysisOpen(false)} />

      {hint ? <p className="muted projects-empty">{hint}</p> : null}

      {visible.length === 0 ? (
        <p className="muted projects-empty">{emptyText}</p>
      ) : (
        <div className="session-groups">
          {recent.length === 0 ? (
            <p className="muted projects-empty">
              {archivedList.length > 0
                ? '最近列表是空的，旧对话收在下方「归档」里。'
                : '还没有可以显示的会话。'}
            </p>
          ) : (
            <ul className="project-list">
              {visibleRows(recent).map((session) => (
                <li key={session.id} className={rowClassName(session)}>
                  {renderRowContent(session)}
                </li>
              ))}
            </ul>
          )}

          {archivedList.length > 0 ? (
            <div className="archive-group">
              <button
                type="button"
                className="archive-toggle"
                aria-expanded={archiveOpen}
                onClick={() => setArchiveOpen((open) => !open)}
              >
                <span className="archive-caret" aria-hidden="true">
                  {archiveOpen ? '▾' : '▸'}
                </span>
                归档 · {archivedList.length}
              </button>
              {archiveOpen ? (
                <ul className="project-list">
                  {visibleRows(archivedList).map((session) => (
                    <li key={session.id} className={rowClassName(session)}>
                      {renderRowContent(session)}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
