import { useEffect, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { SessionInfo } from '@nioma/protocol'
import { activeProjectIdAtom, projectsAtom } from '../atoms/project-atoms'
import { evictSessionChat } from '../atoms/chat-atoms'
import {
  activeSessionIdAtom,
  createSessionAtom,
  modeAtom,
  sessionHintAtom,
  sessionsAtom,
} from '../atoms/session-atoms'
import { subscribeAgentEvents } from '../lib/agent-events'
import { formatRelativeTime, isArchivedSession } from '../lib/relative-time'

export function SessionList(): React.JSX.Element {
  const [sessions, setSessions] = useAtom(sessionsAtom)
  const activeId = useAtomValue(activeSessionIdAtom)
  const setActiveId = useSetAtom(activeSessionIdAtom)
  const mode = useAtomValue(modeAtom)
  const hint = useAtomValue(sessionHintAtom)
  const createSession = useSetAtom(createSessionAtom)
  const activeProjectId = useAtomValue(activeProjectIdAtom)
  const projects = useAtomValue(projectsAtom)
  const [archiveOpen, setArchiveOpen] = useState(false)
  // Relative stamps age while the app sits open; re-render once a minute.
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  // Agent sessions live inside their project: switching the project switches
  // the list. Chat sessions never bind one.
  const visible = sessions.filter((session) =>
    mode === 'agent'
      ? session.mode === 'agent' && session.projectId === activeProjectId
      : session.mode === 'chat',
  )
  const recent = visible.filter((session) => !isArchivedSession(session.updatedAt, now))
  const archived = visible.filter((session) => isArchivedSession(session.updatedAt, now))

  async function refresh(): Promise<void> {
    try {
      const list = await window.nioma.session.list()
      setSessions(list)
      setActiveId((current) => current ?? list[0]?.id ?? null)
    } catch {
      setSessions([])
    }
  }

  useEffect(() => {
    void refresh()
    // Titles auto-update after the first turn; keep the list in sync.
    return subscribeAgentEvents((event) => {
      if (event.type === 'run.finished') void refresh()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The active session must always belong to the current mode + project
  // scope, so switching projects re-selects that project's newest session.
  useEffect(() => {
    if (activeId && visible.some((session) => session.id === activeId)) return
    setActiveId(visible[0]?.id ?? null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, activeProjectId, sessions])

  async function create(): Promise<void> {
    await createSession()
  }

  async function remove(id: string): Promise<void> {
    if (!window.confirm('删除这个会话？对话记录文件会保留在磁盘上。')) return
    try {
      await window.nioma.session.remove(id)
      // Drop the cached per-session chat state too — the id is gone for good,
      // and a stale cache would resurrect ghost messages if it ever returns.
      evictSessionChat(id)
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

  function renderRow(session: SessionInfo): React.JSX.Element {
    return (
      <li
        key={session.id}
        className={session.id === activeId ? 'project-item active' : 'project-item'}
      >
        <button
          type="button"
          className="project-name session-name"
          onClick={() => setActiveId(session.id)}
          title={session.title}
        >
          <span className="session-title">{session.title}</span>
          <span className="session-time">{formatRelativeTime(session.updatedAt, now)}</span>
        </button>
        <button
          type="button"
          className="ghost project-remove"
          onClick={() => void remove(session.id)}
        >
          ×
        </button>
      </li>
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
        <button type="button" className="ghost" onClick={() => void create()} title="新建会话 (⌘N)">
          +
        </button>
      </header>

      {hint ? <p className="muted projects-empty">{hint}</p> : null}

      {visible.length === 0 ? (
        <p className="muted projects-empty">{emptyText}</p>
      ) : (
        <div className="session-groups">
          {recent.length === 0 ? (
            <p className="muted projects-empty">近 30 天没有活跃会话，旧对话收进了归档。</p>
          ) : (
            <ul className="project-list">{recent.map(renderRow)}</ul>
          )}

          {archived.length > 0 ? (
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
                归档 · {archived.length}
              </button>
              {archiveOpen ? <ul className="project-list">{archived.map(renderRow)}</ul> : null}
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
